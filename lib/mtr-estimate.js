// Extracted from https://github.com/keithligh/hk-traffic-intelligence
// src/lib/mtr-estimate.ts — MIT (c) 2026 Keith Li. See NOTICE.md.
//
// MTR publishes the minutes until a train reaches a station. It does not publish
// where that train is. A position is the countdown walked back along the station
// spacing: a short hop is about 43 km/h, a longer one about 65 km/h. Where two
// branches share a trunk and the board never says which branch, the walk stops
// at the junction instead of picking one.
//
// NOTE (TML scope): the Tuen Ma Line has no branches, so `hold`/`clamp` never
// engages in practice. The branch machinery is kept verbatim so the module stays
// a faithful port; it is dead weight for TML and is a candidate for removal.

const URBAN_METRES = 1500
const URBAN_SPEED_MPS = 12
const OPEN_SPEED_MPS = 18
const MIN_SEGMENT_MIN = 0.8
const MAX_SEGMENT_MIN = 8
// One hop may be a minute off the spacing model. A wider match glues the
// following Tsuen Wan train, about two minutes behind, onto the one in front.
const HOP_TOLERANCE_MS = 75_000
// The arrival board does not say when the train leaves. Half a minute is the stop
// after a 0-minute reading, then the train runs the next spacing. A published
// departure time is the leave time, so that one does not add a stop.
const ARRIVAL_DWELL_MIN = 0.5

// mtr-traffic: an optional hop-model hook (lib/tml-model.js). When set, chaining and the walk
// back use the model's arrival-to-arrival gap (dwell + run) for a hop
// instead of the two-speed spacing guess. Returns minutes, or null to fall back.
let hopModel = null
// mtr-traffic: optional per-hop chaining tolerance (ms), tightened during peak
// headways so adjacent trains ~2.7 min apart are never glued together.
let chainToleranceMs = 65_000

export function setHopModel(fn) {
  hopModel = typeof fn === "function" ? fn : null
}

export function setChainToleranceMs(ms) {
  chainToleranceMs = Number.isFinite(ms) && ms > 0 ? ms : 65_000
}

function toleranceForGap(gap) {
  return chainToleranceMs * Math.sqrt(Math.max(1, gap))
}

function normDueMs(item) {
  if (Number.isFinite(item?.pinnedDueAt)) return item.pinnedDueAt
  const due = Number.isFinite(item?.dueAt) ? item.dueAt : (item?.observedAt ?? 0) + (item?.ttnt ?? 0) * 60_000
  return due - (item?.source === "+" || item?.timeType === "D" || item?.ttnt === 0 ? 0 : 30_000)
}

function hopMinutes(from, to, start, end) {
  const modelled = hopModel ? hopModel(from, to) : null
  if (Number.isFinite(modelled)) return modelled
  return segmentMinutes(metresBetween(start, end))
}

export function metresBetween(a, b) {
  const radius = 6_371_000
  const lat1 = (a.lat * Math.PI) / 180
  const lat2 = (b.lat * Math.PI) / 180
  const dLat = ((b.lat - a.lat) * Math.PI) / 180
  const dLng = ((b.lng - a.lng) * Math.PI) / 180
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
  return 2 * radius * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function segmentMinutes(metres) {
  const speed = metres < URBAN_METRES ? URBAN_SPEED_MPS : OPEN_SPEED_MPS
  return Math.min(MAX_SEGMENT_MIN, Math.max(MIN_SEGMENT_MIN, metres / speed / 60))
}

export function pathsToward(routes, line, dest) {
  if (line === "EAL" && dest === "RAC") return racecoursePaths(routes)
  const found = []
  const seen = new Set()
  for (const route of routes) {
    if (route.line !== line) continue
    const destIndex = route.stations.indexOf(dest)
    if (destIndex < 0) continue
    const path = route.stations.slice(0, destIndex + 1)
    const key = path.join(">")
    if (seen.has(key)) continue
    seen.add(key)
    found.push(path)
  }
  return dropSuffixPaths(found)
}

export function viaRacecourse(path) {
  const next = path.slice()
  const foTan = next.indexOf("FOT")
  if (foTan < 0) return next
  const previous = next[foTan - 1]
  const follow = next[foTan + 1]
  const betweenShaTinAndUniversity =
    (previous === "SHT" && follow === "UNI") || (previous === "UNI" && follow === "SHT")
  if (!betweenShaTinAndUniversity) return next
  next[foTan] = "RAC"
  return next
}

export function estimateTrains(routes, observations, locate) {
  const groups = new Map()
  for (const item of dedupe(observations)) {
    if (!locate(item.station)) continue
    const key = `${item.line}|${item.dest}|${item.viaRacecourse ? "1" : "0"}`
    const list = groups.get(key) ?? []
    list.push(item)
    groups.set(key, list)
  }

  const trains = []
  let serial = 0
  for (const [key, items] of groups) {
    const [line, dest, viaFlag] = key.split("|")
    if (!line || !dest) continue
    let paths = pathsToward(routes, line, dest)
    if (viaFlag === "1") paths = uniquePaths(paths.map(viaRacecourse))
    paths = dropSuffixPaths(paths)
    if (paths.length === 0) continue
    const shared = intersection(paths)
    for (const chain of chainObservations(paths, items, locate)) {
      const anchor = pickAnchor(chain, shared, locate)
      if (!anchor) continue
      const branched = chain.items.some((item) => !shared.has(item.station))
      const hold = branched ? [...new Set(chain.path)] : [...shared]
      if (!hold.includes(anchor.station)) hold.push(anchor.station)
      trains.push({
        id: `${line}-${dest}-${anchor.station}-${serial}`,
        line,
        dest,
        plat: anchor.plat,
        seq: anchor.seq ?? "",
        ttnt: anchor.ttnt,
        observedAt: anchor.observedAt,
        fetchedAt: anchor.fetchedAt ?? null,
        dueAt: anchor.dueAt,
        // isdelay is an envelope field, so a train is "late" only when the
        // feed said so explicitly; unknown (null) is not late.
        delay: chain.items.some((item) => item.delay === true),
        timeType: anchor.timeType,
        source: anchor.source ?? "",
        scheduled: Boolean(anchor.scheduled),
        exactTime: anchor.exactTime ?? "",
        dueAtExact: Boolean(anchor.dueAtExact),
        arrivalAt: anchor.arrivalAt ?? null,
        anchor: anchor.station,
        path: chain.path,
        hold,
        // mtr-traffic: every board reading chained into this train, so the
        // running-time model can fit the train against all of them, not one.
        obs: chain.items.map((item) => ({
          station: item.station,
          plat: item.plat ?? "",
          dueAt: item.dueAt,
          observedAt: item.observedAt,
          fetchedAt: item.fetchedAt ?? null,
          seq: item.seq ?? "",
          ttnt: item.ttnt,
          timeType: item.timeType,
          source: item.source ?? "",
          scheduled: Boolean(item.scheduled),
          exactTime: item.exactTime ?? "",
          dueAtExact: Boolean(item.dueAtExact),
          arrivalAt: item.arrivalAt ?? null,
          ...(Number.isFinite(item.pinnedDueAt) ? { pinnedDueAt: item.pinnedDueAt } : {}),
        })),
      })
      serial += 1
    }
  }
  return enteredService(trains, locate)
}

export function projectTrain(train, locate, atMs) {
  const fallbackDue = Number.isFinite(train.observedAt) ? train.observedAt + train.ttnt * 60_000 : NaN
  const rawDue = Number.isFinite(train.dueAt) ? train.dueAt : fallbackDue
  const due = rawDue - (train.source === "+" || train.timeType === "D" || train.ttnt === 0 ? 0 : 30_000)
  const untilEvent = (due - atMs) / 60_000
  const anchorPoint = locate(train.anchor)
  if (!anchorPoint) return null
  if (train.timeType === "D") {
    if (untilEvent > 0) return atPoint(anchorPoint, train.anchor, untilEvent)
    return rideForward(train, locate, -untilEvent) ?? atPoint(anchorPoint, train.anchor, 0)
  }
  if (untilEvent > 0) return approachStation(train, locate, untilEvent, anchorPoint)
  const sinceArrival = -untilEvent
  if (sinceArrival < ARRIVAL_DWELL_MIN) return atPoint(anchorPoint, train.anchor, 0)
  return rideForward(train, locate, sinceArrival - ARRIVAL_DWELL_MIN) ?? atPoint(anchorPoint, train.anchor, 0)
}

function approachStation(train, locate, minutes, anchorPoint) {
  const hold = new Set(train.hold)
  let at = train.path.indexOf(train.anchor)
  if (at < 0) return { ...atPoint(anchorPoint, train.anchor, minutes), clamp: "junction" }
  let remain = minutes
  while (at > 0) {
    const previous = train.path[at - 1]
    const here = train.path[at]
    if (!previous || !here || !hold.has(previous)) break
    const start = locate(previous)
    const end = locate(here)
    if (!start || !end) break
    const segment = hopMinutes(previous, here, start, end)
    if (remain <= segment) {
      const mix = segment <= 0 ? 1 : 1 - remain / segment
      return {
        lng: start.lng + (end.lng - start.lng) * mix,
        lat: start.lat + (end.lat - start.lat) * mix,
        from: previous,
        to: here,
        clamp: "none",
        minutes: remain,
      }
    }
    remain -= segment
    at -= 1
  }
  const code = train.path[at] ?? train.anchor
  const point = locate(code) ?? anchorPoint
  const clamp = remain > 0.05 ? (code === train.path[0] ? "origin" : "junction") : "none"
  return { lng: point.lng, lat: point.lat, from: code, to: code, clamp, minutes: Math.max(0, minutes) }
}

function rideForward(train, locate, travelMin) {
  const hold = new Set(train.hold)
  let index = train.path.indexOf(train.anchor)
  const anchorPoint = locate(train.anchor)
  if (index < 0 || !anchorPoint || travelMin <= 0) return null
  let remain = travelMin
  while (index < train.path.length - 1) {
    const here = train.path[index]
    const next = train.path[index + 1]
    if (!here || !next || !hold.has(next)) break
    const start = locate(here)
    const end = locate(next)
    if (!start || !end) break
    const segment = hopMinutes(here, next, start, end)
    if (remain <= segment) {
      const mix = segment <= 0 ? 1 : remain / segment
      return {
        lng: start.lng + (end.lng - start.lng) * mix,
        lat: start.lat + (end.lat - start.lat) * mix,
        from: here,
        to: next,
        clamp: "none",
        minutes: Math.max(0, segment - remain),
      }
    }
    remain -= segment
    index += 1
  }
  const code = train.path[index] ?? train.anchor
  const point = locate(code)
  if (!point) return null
  const held = index < train.path.length - 1
  return { lng: point.lng, lat: point.lat, from: code, to: code, clamp: held ? "junction" : "none", minutes: 0 }
}

function atPoint(point, code, minutes) {
  return { lng: point.lng, lat: point.lat, from: code, to: code, clamp: "none", minutes: Math.max(0, minutes) }
}

function enteredService(trains, locate) {
  const visible = []
  const queued = new Map()
  for (const train of trains) {
    const spot = projectTrain(train, locate, train.observedAt)
    const origin = train.path[0]
    const waitingToEnter = Boolean(spot && origin && spot.clamp === "origin" && spot.from === origin)
    const laterDeparture = train.timeType === "D"
    if (!waitingToEnter && !laterDeparture) {
      visible.push(train)
      continue
    }
    const key = laterDeparture
      ? `${train.line}|${train.dest}|${train.anchor}|D`
      : `${train.line}|${train.dest}|${origin}|${train.path.join(">")}`
    const current = queued.get(key)
    if (!current || train.ttnt < current.ttnt) queued.set(key, train)
  }
  return [...visible, ...queued.values()]
}

function racecoursePaths(routes) {
  const found = []
  const seen = new Set()
  for (const route of routes) {
    if (route.line !== "EAL") continue
    const shaTin = route.stations.indexOf("SHT")
    const university = route.stations.indexOf("UNI")
    if (shaTin < 0 || university < 0) continue
    const end = shaTin < university ? shaTin : university
    const path = [...route.stations.slice(0, end + 1), "RAC"]
    const key = path.join(">")
    if (seen.has(key)) continue
    seen.add(key)
    found.push(path)
  }
  return found
}

function chainObservations(paths, observations, locate) {
  const rows = observations.flatMap((item) => {
    const hits = paths.flatMap((path) => {
      const index = path.indexOf(item.station)
      return index < 0 ? [] : [{ path, index }]
    })
    return hits.length > 0 ? [{ item, hits }] : []
  })
  const exclusive = rows.filter((row) => row.hits.length === 1)
  const shared = rows.filter((row) => row.hits.length > 1)
  shared.sort((a, b) => {
    const aIndex = Math.min(...a.hits.map((hit) => hit.index))
    const bIndex = Math.min(...b.hits.map((hit) => hit.index))
    return aIndex - bIndex || normDueMs(a.item) - normDueMs(b.item)
  })

  // mtr-traffic: group exclusive observations by (path, stationIndex) and
  // advance station-by-station with order-preserving 1-to-1 matching on
  // normalized dueMs. This prevents peak-hour trains from crossing/stealing
  // each other's downstream readings while still allowing mid-line pull-outs
  // (e.g. HUH, TAW, DIH) to start new chains cleanly.
  const byPath = new Map()
  for (const row of exclusive) {
    const hit = row.hits[0]
    if (!hit) continue
    let stations = byPath.get(hit.path)
    if (!stations) {
      stations = new Map()
      byPath.set(hit.path, stations)
    }
    const list = stations.get(hit.index) ?? []
    list.push({ ...row.item, index: hit.index })
    stations.set(hit.index, list)
  }

  const chains = []
  for (const [path, stations] of byPath) {
    const indices = [...stations.keys()].sort((a, b) => a - b)
    const pathChains = []
    for (const stationIndex of indices) {
      const obsList = stations.get(stationIndex).sort((a, b) => normDueMs(a) - normDueMs(b))
      const active = pathChains
        .map((chain) => {
          const last = chain.items[chain.items.length - 1]
          const travelMs = pathTravelMs(path, last.index, stationIndex, locate)
          return {
            chain,
            gap: stationIndex - last.index,
            predDue: normDueMs(last) + travelMs,
          }
        })
        .sort((a, b) => a.predDue - b.predDue)

      const matchedObs = new Set()
      for (const [cIdx, oIdx] of matchMonotonic(active, obsList)) {
        active[cIdx].chain.items.push(obsList[oIdx])
        matchedObs.add(oIdx)
      }
      obsList.forEach((item, oIdx) => {
        if (!matchedObs.has(oIdx)) {
          const created = { path, items: [item] }
          pathChains.push(created)
          chains.push(created)
        }
      })
    }
  }

  for (const row of shared) {
    let best = null
    for (const hit of row.hits) {
      for (const chain of chains) {
        if (chain.path !== hit.path) continue
        const last = chain.items[chain.items.length - 1]
        if (!last || last.index >= hit.index) continue
        const err = dueError(chain.path, last, hit.index, row.item, locate)
        const gap = hit.index - last.index
        if (err <= toleranceForGap(gap) && (best === null || err < best.err)) {
          best = { chain, index: hit.index, err }
        }
      }
    }
    if (best) {
      best.chain.items.push({ ...row.item, index: best.index })
      continue
    }
    const chosen = preferredPath(row.hits)
    if (!chosen) continue
    chains.push({ path: chosen.path, items: [{ ...row.item, index: chosen.index }] })
  }
  return chains
}

// mtr-traffic: optimal non-crossing 1-to-1 matching between active chains
// (sorted by predicted arrival time) and a station's observations (sorted by
// normalized dueMs). Maximises matched count, breaking ties by minimum total
// timing error. Unmatched observations become new chains (mid-line pull-outs).
function matchMonotonic(active, obsList) {
  const C = active.length
  const M = obsList.length
  if (C === 0 || M === 0) return []
  const obsDue = obsList.map(normDueMs)
  const count = Array.from({ length: C + 1 }, () => new Int32Array(M + 1))
  const errSum = Array.from({ length: C + 1 }, () => new Float64Array(M + 1))
  const choice = Array.from({ length: C + 1 }, () => new Uint8Array(M + 1))

  for (let i = 1; i <= C; i += 1) {
    const cand = active[i - 1]
    const tol = toleranceForGap(cand.gap)
    for (let j = 1; j <= M; j += 1) {
      // Option 0: skip candidate i-1
      let bestC = count[i - 1][j]
      let bestE = errSum[i - 1][j]
      let bestK = 0
      // Option 1: skip observation j-1
      if (count[i][j - 1] > bestC || (count[i][j - 1] === bestC && errSum[i][j - 1] < bestE)) {
        bestC = count[i][j - 1]
        bestE = errSum[i][j - 1]
        bestK = 1
      }
      // Option 2: match (i-1, j-1) if within sub-linear gap tolerance
      const err = Math.abs(obsDue[j - 1] - cand.predDue)
      if (err <= tol) {
        const mc = count[i - 1][j - 1] + 1
        const me = errSum[i - 1][j - 1] + err
        if (mc > bestC || (mc === bestC && me < bestE)) {
          bestC = mc
          bestE = me
          bestK = 2
        }
      }
      count[i][j] = bestC
      errSum[i][j] = bestE
      choice[i][j] = bestK
    }
  }

  const pairs = []
  let i = C
  let j = M
  while (i > 0 && j > 0) {
    const k = choice[i][j]
    if (k === 2) {
      pairs.push([i - 1, j - 1])
      i -= 1
      j -= 1
    } else if (k === 0) {
      i -= 1
    } else {
      j -= 1
    }
  }
  return pairs.reverse()
}

function pickAnchor(chain, shared, locate) {
  const arrivals = chain.items.filter((item) => item.timeType !== "D")
  const departures = chain.items.filter((item) => item.timeType === "D")
  const soonestArrival = arrivals.reduce((min, item) => Math.min(min, item.ttnt), Infinity)
  const soonestDeparture = departures.reduce(
    (best, item) => (!best || item.ttnt < best.ttnt ? item : best),
    null,
  )
  if (soonestDeparture && soonestDeparture.ttnt <= soonestArrival) return soonestDeparture

  const branched = chain.items.some((item) => !shared.has(item.station))
  const hold = branched ? [...new Set(chain.path)] : [...shared]
  let best = null
  let bestRank = -1
  for (const item of arrivals) {
    const probeHold = hold.includes(item.station) ? hold : [...hold, item.station]
    const rank = placementRank(chain.path, probeHold, item, locate)
    if (
      !best ||
      rank > bestRank ||
      (rank === bestRank && (item.ttnt < best.ttnt || (item.ttnt === best.ttnt && item.index > best.index)))
    ) {
      best = item
      bestRank = rank
    }
  }
  return best ?? soonestDeparture
}

function placementRank(path, hold, item, locate) {
  const spot = projectTrain(
    {
      id: "probe",
      line: item.line,
      dest: item.dest,
      plat: item.plat,
      ttnt: item.ttnt,
      observedAt: item.observedAt,
      dueAt: item.dueAt,
      delay: item.delay,
      timeType: item.timeType,
      source: item.source ?? "",
      anchor: item.station,
      path,
      hold,
    },
    locate,
    item.observedAt,
  )
  if (!spot) return 0
  if (spot.from !== spot.to) return 2
  if (spot.clamp === "none") return 1
  return 0
}

function pathTravelMs(path, fromIndex, toIndex, locate) {
  let travelMs = 0
  for (let cursor = fromIndex; cursor < toIndex; cursor += 1) {
    const from = path[cursor]
    const to = path[cursor + 1]
    const start = from ? locate(from) : null
    const end = to ? locate(to) : null
    const minutes = start && end ? hopMinutes(from, to, start, end) : 2
    travelMs += minutes * 60_000
  }
  return travelMs
}

function dueError(path, last, index, item, locate) {
  const travelMs = pathTravelMs(path, last.index, index, locate)
  const targetDue = typeof item === "number" ? item : normDueMs(item)
  return Math.abs(targetDue - (normDueMs(last) + travelMs))
}

function preferredPath(hits) {
  const first = hits[0]
  if (!first) return null
  const shared = intersection(hits.map((hit) => hit.path))
  let best = first
  let bestScore = scorePath(first, shared)
  for (const hit of hits.slice(1)) {
    const score = scorePath(hit, shared)
    const shorter = hit.path.length < best.path.length
    if (score > bestScore || (score === bestScore && shorter)) {
      best = hit
      bestScore = score
    }
  }
  return best
}

function scorePath(hit, shared) {
  let score = 0
  for (let index = 0; index <= hit.index; index += 1) {
    const code = hit.path[index]
    if (code && shared.has(code)) score += 1
  }
  return score
}

function compareHits(a, aItem, b, bItem) {
  const aKey = a?.path.join(">") ?? ""
  const bKey = b?.path.join(">") ?? ""
  if (aKey !== bKey) return aKey < bKey ? -1 : 1
  return (a?.index ?? 0) - (b?.index ?? 0) || aItem.dueAt - bItem.dueAt
}

function intersection(paths) {
  const first = paths[0]
  if (!first) return new Set()
  const set = new Set(first)
  for (const path of paths.slice(1)) {
    for (const code of [...set]) {
      if (!path.includes(code)) set.delete(code)
    }
  }
  return set
}

function dropSuffixPaths(paths) {
  return uniquePaths(paths).filter((path) => !paths.some((other) => other !== path && isSuffix(path, other)))
}

function uniquePaths(paths) {
  const seen = new Set()
  const unique = []
  for (const path of paths) {
    const key = path.join(">")
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(path)
  }
  return unique
}

function isSuffix(short, long) {
  if (short.length === 0 || short.length >= long.length) return false
  const start = long.length - short.length
  for (let index = 0; index < short.length; index += 1) {
    if (long[start + index] !== short[index]) return false
  }
  return true
}

function dedupe(observations) {
  const seen = new Set()
  const unique = []
  for (const item of observations) {
    const key = `${item.line}|${item.station}|${item.dest}|${item.viaRacecourse ? "1" : "0"}|${Math.round(item.dueAt / 30_000)}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  return unique
}

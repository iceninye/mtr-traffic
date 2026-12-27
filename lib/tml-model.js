// Tuen Ma Line running-time model — open data only.
//
// There is no timetable here. A hop's run time starts from open rapid-transit
// kinematics (acceleration, distance-graded cruise speed, station approach
// overhead) applied to the OpenStreetMap track distance, plus a fixed 30 s
// station dwell. Per-direction corrections are then learned online from the
// public arrival feed itself (adjacent stations' fresh ttnt >= 1 due times),
// bounded by physical speed limits so mis-chained or stale boards can never
// collapse end-to-end trip time. See docs/DECISIONS.md (D1, D4, D7).
//
// Everything here is a pure function of (train observation, clock), so the
// position of a train is fully determined between feed snapshots; the
// animation layer only has to smooth the step when a new snapshot lands.

import { metresBetween } from "./mtr-estimate.js"

// Assumed service acceleration and braking (m/s^2); see profile().
const ACCEL = 1.0
const BRAKE = 1.0
// Kinematic prior parameters (standard metro dynamics, no MTR internal data).
const PRIOR_ACCEL = 0.9
const PRIOR_OVERHEAD_SEC = 20
// How long a train is kept at its destination platform before leaving service:
// termini hold through turn-around; short-turn destinations clear sooner.
export const TERMINAL_HOLD_SEC = 180
export const SHORT_TERMINAL_HOLD_SEC = 90
const DEFAULT_TERMINI = new Set(["TUM", "WKS"])
const DEFAULT_PHYSICS = {
  speedCapKmh: 124,
  auditSpeedCapKmh: 130,
  dwellSec: 30,
  mintHorizonMin: 12,
  blindMaxMs: 360_000,
  showWaitTerminusSec: 360,
}
// Stop at every intermediate station.
export const DWELL_SEC = 30

// Pure kinematic run time (seconds) from OSM track distance in metres.
// Urban spacing (<2.5 km) cruises ~65 km/h (18 m/s), medium spacing (2.5-6 km)
// ~81 km/h (22.5 m/s), long tunnel (>=6 km) ~103 km/h (28.5 m/s), with 0.9 m/s^2
// accel/brake and 20 s per-hop approach/door-cycle overhead. End-to-end across
// 27 TML stations (with 25 x 30 s dwell) lands at ~75.3 min.
export function kinematicRunSec(distM) {
  if (!(distM > 0)) return 40
  const vmax = distM < 2500 ? 18.0 : distM < 6000 ? 22.5 : 28.5
  const raw = distM >= (vmax * vmax) / PRIOR_ACCEL
    ? distM / vmax + vmax / PRIOR_ACCEL
    : 2 * Math.sqrt(distM / PRIOR_ACCEL)
  return Math.max(40, Math.round(raw + PRIOR_OVERHEAD_SEC))
}

function defaultDirOfRoute(route) {
  if (route?.dir === "UP" || route?.dir === "DOWN") return route.dir
  if (/-UT\b/i.test(route?.id ?? "")) return "UP"
  return "DOWN"
}

export function createModel(network, track) {
  const routes = (network.routes ?? []).map((r) => ({ ...r, dir: defaultDirOfRoute(r) }))
  const physics = { ...DEFAULT_PHYSICS, ...(network.physics ?? {}) }
  const dwellConstant = physics.dwellSec ?? DWELL_SEC

  const directions = network.directions ?? {
    DOWN: { dirSign: 1, origins: [routes.find((r) => r.dir === "DOWN")?.stations?.[0] ?? "TUM"], primaryDest: routes.find((r) => r.dir === "DOWN")?.stations?.at(-1) ?? "WKS" },
    UP: { dirSign: -1, origins: [routes.find((r) => r.dir === "UP")?.stations?.[0] ?? "WKS"], primaryDest: routes.find((r) => r.dir === "UP")?.stations?.at(-1) ?? "TUM" },
  }
  const posDir = directions.DOWN?.dirSign === 1 ? "DOWN" : "UP"
  const negDir = posDir === "DOWN" ? "UP" : "DOWN"

  const termini = network.termini ?? Object.fromEntries(
    [...DEFAULT_TERMINI].filter((code) => network.stations?.[code]).map((code) => [
      code,
      { platforms: 2, inDir: code === "WKS" ? "DOWN" : "UP", outDir: code === "WKS" ? "UP" : "DOWN" },
    ]),
  )
  const terminiSet = new Set(Object.keys(termini).length ? Object.keys(termini) : DEFAULT_TERMINI)

  const primaryRoute = routes.find((r) => r.id === "TML-DT")
    ?? routes.find((r) => r.dir === posDir && !r.routeTag)
    ?? routes[0]
  const order = [...primaryRoute.stations]

  // Directed edge priors and distances from config when available.
  const edgeMap = new Map()
  for (const e of network.edges ?? []) {
    if (!e?.from || !e?.to || !Number.isFinite(e.km)) continue
    edgeMap.set(`${e.from}>${e.to}`, { km: e.km, priorSec: Number.isFinite(e.priorSec) ? e.priorSec : null })
    edgeMap.set(`${e.to}>${e.from}`, { km: e.km, priorSec: Number.isFinite(e.priorSecRev) ? e.priorSecRev : (Number.isFinite(e.priorSec) ? e.priorSec : null) })
  }

  // Kilometres along the line. The OSM track gives the rail distance for TML;
  // multi-line configs supply edge km; without either, haversine spacing is summed.
  const stationKm = new Map()
  if (routes.length <= 2 && order.every((code) => Number.isFinite(track?.stations?.[code]?.along))) {
    const origin = track.stations[order[0]].along
    for (const code of order) stationKm.set(code, (track.stations[code].along - origin) / 1000)
  } else {
    const edgeKm = (a, b) => edgeMap.get(`${a}>${b}`)?.km ?? (metresBetween(network.stations[a], network.stations[b]) / 1000)
    // Walk non-RAC forward routes first, then remaining routes, propagating from any known station.
    const sorted = [...routes].sort((a, b) => (a.routeTag ? 1 : 0) - (b.routeTag ? 1 : 0) || (directions[a.dir]?.dirSign === 1 ? -1 : 1) - (directions[b.dir]?.dirSign === 1 ? -1 : 1))
    stationKm.set(order[0], 0)
    for (let i = 1; i < order.length; i += 1) {
      stationKm.set(order[i], stationKm.get(order[i - 1]) + edgeKm(order[i - 1], order[i]))
    }
    let progressed = true
    while (progressed) {
      progressed = false
      for (const r of sorted) {
        const sign = directions[r.dir]?.dirSign ?? 1
        for (let i = 1; i < r.stations.length; i += 1) {
          const a = r.stations[i - 1], b = r.stations[i]
          if (stationKm.has(a) && !stationKm.has(b)) {
            stationKm.set(b, stationKm.get(a) + sign * edgeKm(a, b))
            progressed = true
          } else if (stationKm.has(b) && !stationKm.has(a)) {
            stationKm.set(a, stationKm.get(b) - sign * edgeKm(a, b))
            progressed = true
          }
        }
      }
    }
  }
  const totalKm = Math.max(...stationKm.values())

  // Precompute branch groups so parallel/forking tracks never block or fold each other.
  const branchGroup = new Map()
  const dirRoutes = (dir) => routes.filter((r) => r.dir === dir)
  const nonRacPos = dirRoutes(posDir).filter((r) => !r.routeTag)
  const commonPos = nonRacPos.length ? new Set(nonRacPos[0].stations) : new Set(order)
  for (const r of nonRacPos.slice(1)) {
    const s = new Set(r.stations)
    for (const code of [...commonPos]) if (!s.has(code)) commonPos.delete(code)
  }
  for (const code of commonPos) branchGroup.set(code, "trunk")
  for (const r of routes) {
    if (r.dir !== posDir) continue
    const tag = r.routeTag === "RAC" ? "RAC" : (r.stations.at(-1) ?? "branch")
    for (const code of r.stations) {
      if (branchGroup.has(code)) continue
      branchGroup.set(code, r.routeTag === "RAC" ? "RAC" : tag)
    }
  }
  // FOT shares the SHT-UNI parallel bypass with RAC.
  if (branchGroup.get("RAC") === "RAC" && network.stations?.FOT) {
    branchGroup.set("FOT", "FOT")
  }

  // ------------------------------------------------------------- geometry

  const km = (code) => stationKm.get(code) ?? null
  // Distance between two stations in km, or null when either is unknown.
  function hop(from, to) {
    const direct = edgeMap.get(`${from}>${to}`)
    if (direct) return { km: direct.km }
    const a = km(from)
    const b = km(to)
    return a == null || b == null ? null : { km: Math.abs(b - a) }
  }

  const baseRunSec = (from, to) => {
    const direct = edgeMap.get(`${from}>${to}`)
    if (direct && Number.isFinite(direct.priorSec)) return direct.priorSec
    const h = hop(from, to)
    return h ? kinematicRunSec(h.km * 1000) : null
  }
  const dwellSec = () => dwellConstant
  const runSec = (from, to) => {
    const base = baseRunSec(from, to)
    if (base == null) return null
    const minRun = Math.max(40, base * 0.75)
    return Math.max(minRun, base + correction(from, to))
  }

  const dirSign = (dir) => directions[dir]?.dirSign ?? (dir === "DOWN" ? 1 : -1)
  const progressKmFn = (dir, kmVal) => dirSign(dir) * kmVal
  const isTerminus = (code) => terminiSet.has(code)
  const terminusPlatforms = (code) => termini[code]?.platforms ?? 2
  const origins = (dir) => directions[dir]?.origins ?? (dir === posDir ? [order[0]] : [order.at(-1)])

  function dirOf(from, to) {
    if (!from || !to || from === to) return null
    for (const r of routes) {
      const i = r.stations.indexOf(from)
      const j = r.stations.indexOf(to)
      if (i >= 0 && j > i) return r.dir
    }
    const a = km(from)
    const b = km(to)
    if (a == null || b == null || a === b) return null
    return b > a ? posDir : negDir
  }

  function pathFor(dir, dest, viaRacecourse = false, fromStation = null) {
    const list = dirRoutes(dir)
    const matchesTag = (r) => Boolean(r.routeTag === "RAC") === Boolean(viaRacecourse)
    const pick = (pool) => {
      for (const r of pool) {
        const di = r.stations.indexOf(dest)
        if (di < 0) continue
        if (fromStation) {
          const fi = r.stations.indexOf(fromStation)
          if (fi < 0 || fi > di) continue
        }
        return r.stations.slice(0, di + 1)
      }
      return null
    }
    const tagged = list.filter(matchesTag)
    const fallback = list.filter((r) => !matchesTag(r))
    return pick(tagged) ?? pick(fallback) ?? (list[0] ? [...list[0].stations] : [...order])
  }

  // ------------------------------------------------------ live calibration
  //
  // Each board rounds to whole minutes, so one sample is noisy, but every
  // snapshot has ~20 per hop. A decaying average shrunk toward the kinematic
  // prior settles within minutes. Residuals beyond half a peak headway (75 s)
  // indicate a mis-chained pair and are rejected; corrections are also clamped
  // to ±25% of the prior (max ±75 s) so closed-loop drift can never collapse
  // end-to-end trip time.
  const LEARN_DECAY = 0.985
  const LEARN_PRIOR = 8
  const LEARN_CLAMP_MAX = 75
  const LEARN_CLAMP_RATIO = 0.25
  const LEARN_RESIDUAL_MAX = 75
  const LEARN_SYNC_MAX_MS = 25_000
  const LEARN_N_MAX = Math.ceil(1 / (1 - LEARN_DECAY))
  const learned = new Map()
  // Every correction that changes a hop time changes the meaning of a trip second
  // downstream, so anything that lays a journey out from `runSec` has to rebuild.
  // `revision()` is that single signal: derived tables cache against it instead of
  // freezing a snapshot that quietly goes out of date as the line learns.
  let revision = 0
  const learnKey = (from, to) => `${from}>${to}`

  function clampFor(from, to) {
    const base = baseRunSec(from, to)
    if (base == null) return LEARN_CLAMP_MAX
    return Math.min(LEARN_CLAMP_MAX, base * LEARN_CLAMP_RATIO)
  }

  function correction(from, to) {
    const entry = learned.get(learnKey(from, to))
    if (!entry) return 0
    const limit = clampFor(from, to)
    return Math.max(-limit, Math.min(limit, entry.sum / (entry.n + LEARN_PRIOR)))
  }

  // Realtime ttnt is rounded up to whole minutes. When a sub-minute edge pin
  // is present (pinnedDueAt), it supersedes the coarse whole-minute dueAt.
  // Exact scheduled rows (source "+", timeType D) are already second-accurate.
  function boardDueMs(row) {
    if (Number.isFinite(row?.pinnedDueAt)) return row.pinnedDueAt
    const due = Number.isFinite(row?.dueAt) ? row.dueAt : row?.observedAt + (row?.ttnt ?? 0) * 60_000
    return due - (row?.source === "+" || row?.timeType === "D" || row?.ttnt === 0 ? 0 : 30_000)
  }

  function learn(trains) {
    let samples = 0
    for (const train of trains) {
      const rows = (train.obs ?? [])
        .filter((o) =>
          o.timeType !== "D" &&
          o.source !== "+" &&
          Number.isFinite(o.dueAt) &&
          (o.ttnt ?? 0) >= 1,
        )
        .map((o) => ({ i: train.path.indexOf(o.station), dueAt: boardDueMs(o), observedAt: o.observedAt }))
        .filter((o) => o.i >= 0)
        .sort((a, b) => a.i - b.i)
      for (let k = 1; k < rows.length; k += 1) {
        const a = rows[k - 1]
        const b = rows[k]
        if (b.i !== a.i + 1) continue
        // Reject pairs from boards read far apart (e.g. one cached after a timeout).
        if (Number.isFinite(a.observedAt) && Number.isFinite(b.observedAt) &&
            Math.abs(b.observedAt - a.observedAt) > LEARN_SYNC_MAX_MS) continue
        const from = train.path[a.i]
        const to = train.path[b.i]
        const base = baseRunSec(from, to)
        if (base == null) continue
        const observed = (b.dueAt - a.dueAt) / 1000 - (a.i > 0 ? DWELL_SEC : 0)
        const residual = observed - base
        if (Math.abs(residual) > LEARN_RESIDUAL_MAX) continue
        const key = learnKey(from, to)
        const entry = learned.get(key) ?? { sum: 0, n: 0 }
        entry.sum = entry.sum * LEARN_DECAY + residual
        entry.n = entry.n * LEARN_DECAY + 1
        learned.set(key, entry)
        samples += 1
      }
    }
    if (samples) revision += 1
    return samples
  }

  function exportLearned() {
    return Object.fromEntries([...learned].map(([k, v]) => [k, { sum: Math.round(v.sum * 10) / 10, n: Math.round(v.n * 100) / 100 }]))
  }

  function importLearned(data) {
    if (!data || typeof data !== "object") return
    for (const [k, v] of Object.entries(data)) {
      if (!Number.isFinite(v?.sum) || !Number.isFinite(v?.n) || v.n < 0) continue
      const scale = v.n > LEARN_N_MAX ? LEARN_N_MAX / v.n : 1
      learned.set(k, { sum: v.sum * scale, n: v.n * scale })
      revision += 1
    }
  }

  // Minutes from arriving at `from` to arriving at `to`: the stop at `from`,
  // then the run. This is what the estimator chains board readings with.
  function arrivalGapMinutes(from, to) {
    const run = runSec(from, to)
    if (run == null) return null
    return (run + DWELL_SEC) / 60
  }

  // Speed profile within one hop: accelerate at ACCEL, cruise, brake at
  // BRAKE, solved so the hop takes exactly its run time. The cruise speed
  // follows from distance and time; it is never assumed.
  function profile(f, distM, runSecs) {
    const x = Math.min(1, Math.max(0, f))
    if (!(distM > 0) || !(runSecs > 0)) return { frac: x, speed: 0 }
    const t = x * runSecs
    const k = 1 / (2 * ACCEL) + 1 / (2 * BRAKE)
    const disc = runSecs * runSecs - 4 * distM * k
    if (disc < 0) {
      const a = (4 * distM) / (runSecs * runSecs)
      const h = runSecs / 2
      if (t <= h) return { frac: (0.5 * a * t * t) / distM, speed: a * t }
      const r = runSecs - t
      return { frac: 1 - (0.5 * a * r * r) / distM, speed: a * r }
    }
    const v = (runSecs - Math.sqrt(disc)) / (2 * k)
    const ta = v / ACCEL
    const tb = v / BRAKE
    if (t < ta) return { frac: (0.5 * ACCEL * t * t) / distM, speed: ACCEL * t }
    if (t <= runSecs - tb) return { frac: (0.5 * ACCEL * ta * ta + v * (t - ta)) / distM, speed: v }
    const r = runSecs - t
    return { frac: 1 - (0.5 * BRAKE * r * r) / distM, speed: BRAKE * r }
  }

  // The fastest the train moves inside a hop, in km/h. `profile` spends part of the
  // hop accelerating and braking, so this cruise sits above the hop's average speed.
  // A promise about maximum speed has to be measured against the peak: bounding the
  // average instead lets the drawn kilometres per frame exceed it on the long hops.
  function peakSpeedKmh(from, to) {
    const h = hop(from, to)
    const run = runSec(from, to)
    if (!h || !(run > 0)) return null
    const distM = h.km * 1000
    if (!(distM > 0)) return null
    const k = 1 / (2 * ACCEL) + 1 / (2 * BRAKE)
    const disc = run * run - 4 * distM * k
    // Same two branches as `profile`: no cruise plateau means a triangle, whose
    // apex is twice the average.
    const peak = disc < 0 ? (4 * distM) / (run * run) * (run / 2) : (run - Math.sqrt(disc)) / (2 * k)
    return peak * 3.6
  }

  function onHop(from, to, f) {
    const a = km(from)
    const b = km(to)
    const h = hop(from, to)
    const run = runSec(from, to)
    const p = profile(f, (h ? h.km : Math.abs(b - a)) * 1000, run)
    return { km: a + (b - a) * p.frac, from, to, phase: "run", secsToNext: (1 - f) * run, speedKmh: p.speed * 3.6 }
  }

  function atStation(code, phase, secsToNext = 0, arrivedSec = 0) {
    return { km: km(code), from: code, to: code, phase, secsToNext, speedKmh: 0, arrivedSec }
  }

  // Seconds from leaving path[0] to arriving at each station on the path.
  function cumArrival(path) {
    const out = [0]
    for (let i = 1; i < path.length; i += 1) {
      const run = runSec(path[i - 1], path[i]) ?? 0
      const dwell = i - 1 > 0 ? dwellConstant : 0
      out.push(out[i - 1] + dwell + run)
    }
    return out
  }

  // Offset (seconds) aligning a branch route's path origin onto the primary
  // reference route for `dir` so trains on the shared trunk compare on one clock.
  function routeOffsetSec(dir, path) {
    if (routes.length <= 2 || !path?.length) return 0
    const ref = dirRoutes(dir).find((r) => !r.routeTag && r.stations[0] === origins(dir)[0])
      ?? dirRoutes(dir).find((r) => !r.routeTag)
    if (!ref || ref.stations[0] === path[0]) return 0
    const refSet = new Set(ref.stations)
    const merge = path.find((code) => refSet.has(code))
    if (!merge) return 0
    const refIdx = ref.stations.indexOf(merge)
    const pathIdx = path.indexOf(merge)
    const refCum = cumArrival(ref.stations)
    const pathCum = cumArrival(path)
    return refCum[refIdx] - pathCum[pathIdx]
  }

  // Cached directed graph per direction for DAG differential occupancy and motion.
  const dagCache = new Map()
  function buildDag(dir) {
    const list = dirRoutes(dir)
    const ref = list.find((r) => !r.routeTag && r.stations[0] === origins(dir)[0])
      ?? list.find((r) => !r.routeTag)
      ?? list[0]
    const nodeSet = new Set()
    const outEdges = new Map()
    const inEdges = new Map()
    const edgeByKey = new Map()

    for (const r of list) {
      const tag = r.routeTag ?? null
      for (const s of r.stations) {
        nodeSet.add(s)
        if (!outEdges.has(s)) outEdges.set(s, [])
        if (!inEdges.has(s)) inEdges.set(s, [])
      }
      for (let i = 1; i < r.stations.length; i += 1) {
        const from = r.stations[i - 1]
        const to = r.stations[i]
        const ek = `${from}>${to}`
        let e = edgeByKey.get(ek)
        if (!e) {
          e = {
            from,
            to,
            reachableDests: new Set(),
            routeTags: new Set(),
            onlyRac: false,
            onlyNonRac: false,
          }
          edgeByKey.set(ek, e)
          outEdges.get(from).push(e)
          inEdges.get(to).push(e)
        }
        e.routeTags.add(tag ?? "")
        for (let k = i; k < r.stations.length; k += 1) e.reachableDests.add(r.stations[k])
      }
    }

    for (const e of edgeByKey.values()) {
      e.onlyRac = e.routeTags.size === 1 && e.routeTags.has("RAC")
      e.onlyNonRac = e.routeTags.size === 1 && e.routeTags.has("")
      e.isTrunk = outEdges.get(e.from).length === 1 && inEdges.get(e.to).length === 1
      e.isFork = outEdges.get(e.from).length > 1
      e.isMerge = inEdges.get(e.to).length > 1
      // Tag edges adjacent to RAC/FOT parallel bypass.
      const hasParallel = e.onlyRac || (list.some((r) => r.routeTag === "RAC") && (e.from === "FOT" || e.to === "FOT"))
      e.isParallel = hasParallel
    }

    // Topological sort (Kahn's algorithm), tie-broken by primary route order.
    const refPos = new Map(ref.stations.map((s, i) => [s, i]))
    const indeg = new Map()
    for (const s of nodeSet) indeg.set(s, inEdges.get(s).length)
    const nodes = []
    const ready = [...nodeSet].filter((s) => indeg.get(s) === 0)
    while (ready.length) {
      ready.sort((a, b) => (refPos.get(a) ?? 999) - (refPos.get(b) ?? 999) || (progressKmFn(dir, km(a) ?? 0) - progressKmFn(dir, km(b) ?? 0)))
      const u = ready.shift()
      nodes.push(u)
      for (const e of outEdges.get(u)) {
        const next = indeg.get(e.to) - 1
        indeg.set(e.to, next)
        if (next === 0) ready.push(e.to)
      }
    }
    const topoIndex = new Map(nodes.map((s, i) => [s, i]))
    const isLinear = [...edgeByKey.values()].every((e) => e.isTrunk) && nodes.length === ref.stations.length

    // Precompute reachability sets per node (with and without RAC).
    const reachAny = new Map()
    const reachStrict = new Map()
    for (const s of nodes) {
      const seen = new Set([s])
      const stack = [s]
      while (stack.length) {
        const u = stack.pop()
        for (const e of outEdges.get(u) ?? []) {
          if (!seen.has(e.to)) { seen.add(e.to); stack.push(e.to) }
        }
      }
      seen.delete(s)
      reachAny.set(s, seen)

      const mapByTag = { rac: new Set(), main: new Set() }
      for (const mode of ["rac", "main"]) {
        const rset = new Set([s])
        const stk = [s]
        while (stk.length) {
          const u = stk.pop()
          for (const e of outEdges.get(u) ?? []) {
            if (mode === "rac" && (e.from === "FOT" || e.to === "FOT")) continue
            if (mode === "main" && (e.from === "RAC" || e.to === "RAC")) continue
            if (!rset.has(e.to)) { rset.add(e.to); stk.push(e.to) }
          }
        }
        rset.delete(s)
        mapByTag[mode] = rset
      }
      reachStrict.set(s, mapByTag)
    }

    function canReach(from, to, viaRac = null) {
      if (from === to) return false
      if (viaRac === true) return reachStrict.get(from)?.rac.has(to) ?? false
      if (viaRac === false) return reachStrict.get(from)?.main.has(to) ?? false
      return reachAny.get(from)?.has(to) ?? false
    }

    function travelMsBetween(from, to, timeType = "A", viaRac = false) {
      if (from === to) return 0
      const r = list.find((rt) => {
        if (Boolean(rt.routeTag === "RAC") !== Boolean(viaRac)) return false
        const i = rt.stations.indexOf(from)
        const j = rt.stations.indexOf(to)
        return i >= 0 && j > i
      }) ?? list.find((rt) => {
        const i = rt.stations.indexOf(from)
        const j = rt.stations.indexOf(to)
        return i >= 0 && j > i
      })
      if (!r) return null
      const i = r.stations.indexOf(from)
      const j = r.stations.indexOf(to)
      let total = 0
      for (let k = i + 1; k <= j; k += 1) {
        total += (runSec(r.stations[k - 1], r.stations[k]) ?? 0) * 1000
        if (k - 1 > i) total += dwellConstant * 1000
        else if (i > 0 && timeType !== "D") total += dwellConstant * 1000
      }
      return total
    }

    function hasParallelEdge(from, to) {
      const e = edgeByKey.get(`${from}>${to}`)
      return Boolean(e?.isParallel)
    }

    const res = {
      dir,
      nodes,
      topoIndex,
      edges: [...edgeByKey.values()],
      edgeByKey,
      outEdges,
      inEdges,
      isLinear,
      canReach,
      travelMsBetween,
      hasParallelEdge,
      refStations: ref.stations,
    }
    return res
  }

  function dag(dir) {
    if (!dagCache.has(dir)) dagCache.set(dir, buildDag(dir))
    return dagCache.get(dir)
  }

  function branchOf(code) {
    return branchGroup.get(code) ?? "trunk"
  }

  function sameTrack(posA, posB) {
    if (!posA || !posB) return true
    if (routes.length <= 2) return true
    const gA = [branchOf(posA.from), branchOf(posA.to)].filter((g) => g && g !== "trunk")
    const gB = [branchOf(posB.from), branchOf(posB.to)].filter((g) => g && g !== "trunk")
    if (!gA.length || !gB.length) return true
    return gA.some((a) => gB.includes(a))
  }

  // Fit one train against every board reading chained to it.
  // Edge-pinned readings (sub-minute precision) carry extra weight.
  function fitOrigin(train) {
    const path = train.path
    const cum = cumArrival(path)
    const rows = []
    for (const o of train.obs ?? []) {
      const i = path.indexOf(o.station)
      if (i < 0 || !Number.isFinite(o.dueAt)) continue
      const due = boardDueMs(o)
      const offset = o.timeType === "D" ? cum[i] + (i > 0 ? dwellConstant : 0) : cum[i]
      rows.push({ i, t0: due - offset * 1000, ttnt: o.ttnt, pinned: Number.isFinite(o.pinnedDueAt) })
    }
    if (rows.length === 0) return null
    rows.sort((a, b) => a.i - b.i)
    const first = rows[0].i
    for (const row of rows) {
      row.w = (1 / (1 + 0.6 * (row.i - first))) * (row.pinned ? 1.8 : row.ttnt === 0 ? 1.3 : 1)
    }
    const mid = weightedMedian(rows)
    const kept = rows.filter((row) => Math.abs(row.t0 - mid) <= 90_000)
    const use = kept.length ? kept : rows
    const wsum = use.reduce((sum, row) => sum + row.w, 0)
    const t0 = use.reduce((sum, row) => sum + row.t0 * row.w, 0) / wsum
    const far = use.filter((row) => row.i > first)
    let apiSlowSec = 0
    if (far.length) {
      const diffs = far.map((row) => (row.t0 - use[0].t0) / 1000).sort((a, b) => a - b)
      apiSlowSec = Math.max(0, diffs[diffs.length >> 1] - 30)
    }
    return { t0, readings: rows.length, used: use.length, apiSlowSec }
  }

  // Where a train is at `ms`. With `t0Ms` (fitted departure from the path
  // origin) the whole trip is laid out from that one clock; otherwise from the
  // estimator's single anchor reading.
  function position(train, ms) {
    const path = train.path
    if (Number.isFinite(train.t0Ms)) {
      const since = (ms - train.t0Ms) / 1000
      if (since < 0) return atStation(path[0], "wait", -since)
      return rideForward(path, 0, since, false)
    }
    const at = path.indexOf(train.anchor)
    if (at < 0 || km(train.anchor) == null) return null
    const due = Number.isFinite(train.dueAtMs)
      ? boardDueMs({ ...train, dueAt: train.dueAtMs })
      : boardDueMs({ ...train, dueAt: train.observedAtMs + train.ttnt * 60_000 })
    const until = (due - ms) / 1000

    if (train.timeType === "D") {
      if (until > 0) return atStation(train.anchor, "wait", until)
      return rideForward(path, at, -until, false)
    }
    if (until > 0) return walkBack(path, at, until)
    return rideForward(path, at, -until, true)
  }

  function walkBack(path, at, secs) {
    let remain = secs
    let index = at
    while (index > 0) {
      const prev = path[index - 1]
      const here = path[index]
      const run = runSec(prev, here)
      if (run == null) break
      if (remain <= run) return onHop(prev, here, 1 - remain / run)
      remain -= run
      index -= 1
      if (index === 0) break
      if (remain <= dwellConstant) return atStation(prev, "dwell", remain)
      remain -= dwellConstant
    }
    return atStation(path[index], "wait", remain)
  }

  function rideForward(path, at, secs, dwellFirst) {
    let remain = secs
    let index = at
    if (dwellFirst && index < path.length - 1) {
      if (remain <= dwellConstant) return atStation(path[index], "dwell", dwellConstant - remain)
      remain -= dwellConstant
    }
    while (index < path.length - 1) {
      const here = path[index]
      const next = path[index + 1]
      const run = runSec(here, next)
      if (run == null) break
      if (remain <= run) return onHop(here, next, remain / run)
      remain -= run
      index += 1
      if (index === path.length - 1) break
      if (remain <= dwellConstant) return atStation(next, "dwell", dwellConstant - remain)
      remain -= dwellConstant
    }
    const last = path[index]
    const holdSec = terminiSet.has(last) ? TERMINAL_HOLD_SEC : SHORT_TERMINAL_HOLD_SEC
    return atStation(last, remain > holdSec ? "done" : "arrived", 0, remain)
  }

  return {
    line: network.line ?? "TML",
    routes,
    physics,
    termini,
    directions,
    order,
    totalKm,
    km,
    hop,
    baseRunSec,
    runSec,
    dwellSec,
    arrivalGapMinutes,
    peakSpeedKmh,
    cumArrival,
    routeOffsetSec,
    dirSign,
    progressKm: progressKmFn,
    dirOf,
    pathFor,
    isTerminus,
    terminusPlatforms,
    origins,
    dag,
    branchOf,
    sameTrack,
    revision: () => revision,
    fitOrigin,
    boardDueMs,
    learn,
    correction,
    exportLearned,
    importLearned,
    position,
    profile,
  }
}

// Direction of a train from its path (delegates to model.dirOf when available).
export function directionOf(path, model) {
  if (!path?.length) return "DOWN"
  if (model.dirOf) {
    const d = model.dirOf(path[0], path[path.length - 1])
    if (d) return d
  }
  const a = model.km(path[0])
  const b = model.km(path[path.length - 1])
  return b >= a ? "DOWN" : "UP"
}

// Robust headway in seconds per direction, measured from the open feed alone.
//
// Whole-minute ttnt makes a single 4-train board take only discrete average
// values (120, 140, 160, 180 s), so a plain median across stations jumps
// abruptly to 120 s (2.0 min) during peak whenever a handful of inner stations
// bunch or receive short-turn insertions. Instead we:
//   1. exclude origin terminus boards (dual-platform interleaved departures)
//      when intermediate stations are present;
//   2. prefer boards with >= 3 trains; when the leading train is at ttnt=0,
//      compute the span over the remaining ttnt >= 1 trains (if >= 2 remain)
//      to eliminate the ttnt=0 truncation bias directly;
//   3. take the 25% interquartile trimmed mean across stations so local
//      bunching and isolated large gaps both drop out.
const HEADWAY_MIN_SEC = 90
const HEADWAY_MAX_SEC = 1800

export function measuredHeadways(readings, opts = {}) {
  const boards = new Map()
  for (const r of readings) {
    if (!Number.isFinite(r.dueAt)) continue
    const key = `${r.station}|${r.dir}`
    const list = boards.get(key) ?? []
    list.push({ dueAt: r.dueAt, ttnt: r.ttnt })
    boards.set(key, list)
  }
  const defaultOrigins = { DOWN: ["TUM"], UP: ["WKS"] }
  const out = {}
  for (const dir of ["UP", "DOWN"]) {
    const originList = opts.origins?.[dir] ?? defaultOrigins[dir]
    const originSet = new Set(Array.isArray(originList) ? originList : [originList])
    const full = []
    const all = []
    for (const [key, rawList] of boards) {
      if (!key.endsWith(`|${dir}`) || rawList.length < 2) continue
      const station = key.slice(0, key.indexOf("|"))
      const sorted = [...rawList].sort((a, b) => a.dueAt - b.dueAt)
      // Deduplicate identical-minute double-entries (e.g. dual-platform same minute).
      const list = []
      for (const item of sorted) {
        if (!list.length || item.dueAt - list[list.length - 1].dueAt >= 5_000) list.push(item)
      }
      if (list.length < 2) continue
      let eff = list
      if (list[0].ttnt === 0) {
        const rest = list.filter((item) => (item.ttnt ?? 1) >= 1)
        if (rest.length >= 2) eff = rest
      }
      const span = (eff[eff.length - 1].dueAt - eff[0].dueAt) / 1000 / (eff.length - 1)
      if (span < HEADWAY_MIN_SEC || span > HEADWAY_MAX_SEC) continue
      const entry = { span, origin: originSet.has(station) }
      all.push(entry)
      if (list.length >= 3) full.push(entry)
    }
    const nonOriginFull = full.filter((e) => !e.origin)
    const nonOriginAll = all.filter((e) => !e.origin)
    const pool = nonOriginFull.length >= 3
      ? nonOriginFull
      : full.length >= 3
        ? full
        : nonOriginAll.length
          ? nonOriginAll
          : all
    if (!pool.length) {
      out[dir] = null
      continue
    }
    const spans = pool.map((e) => e.span).sort((a, b) => a - b)
    if (spans.length >= 4) {
      const q25 = spans[Math.floor(spans.length * 0.25)]
      const q75 = spans[Math.floor(spans.length * 0.75)]
      // During rapid ramp-up/down transitions (e.g. 06:30-07:00), half the line
      // already runs tight 3-min intervals while the far end still carries the
      // earlier 6-min wave (IQR > 75s). Track the active tighter band [15%..55%]
      // so the indicator responds promptly without letting isolated bunching pull
      // steady-state peak below 2.7 min.
      if (q75 - q25 > 75) {
        const lo = Math.floor(spans.length * 0.15)
        const hi = Math.max(lo + 1, Math.floor(spans.length * 0.55))
        const active = spans.slice(lo, hi)
        out[dir] = active.reduce((sum, v) => sum + v, 0) / active.length
      } else {
        const cut = Math.floor(spans.length * 0.25)
        const mid = spans.slice(cut, spans.length - cut)
        out[dir] = mid.reduce((sum, v) => sum + v, 0) / mid.length
      }
    } else {
      out[dir] = spans[spans.length >> 1]
    }
  }
  return out
}

// Adaptive EMA for live headway: smooth in steady state (alpha=0.35), responsive
// during morning/evening ramp-up shifts (alpha=0.65 when delta >= 25s or >= 12%).
export function smoothHeadway(prev, next) {
  if (!Number.isFinite(next)) return null
  if (!Number.isFinite(prev)) return next
  const diff = Math.abs(next - prev)
  const alpha = diff >= Math.max(25, prev * 0.12) ? 0.65 : 0.35
  return prev + alpha * (next - prev)
}

function weightedMedian(rows) {
  const sorted = [...rows].sort((a, b) => a.t0 - b.t0)
  const half = sorted.reduce((sum, row) => sum + row.w, 0) / 2
  let acc = 0
  for (const row of sorted) {
    acc += row.w
    if (acc >= half) return row.t0
  }
  return sorted[sorted.length - 1].t0
}

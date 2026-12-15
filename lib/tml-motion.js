// Train tracker, sub-minute edge pinner, and animation clock.
//
// Every run is placed by the running-time model (lib/tml-model.js) from the
// order-preserving chain of arrival-board readings (lib/mtr-estimate.js).
// There is no timetable, so identity is the estimator's chain, followed from
// snapshot to snapshot by direction, destination and distance.
//
// A run is driven by a clock offset (its fitted departure time from the path
// origin) rather than a distance. When a snapshot moves the estimate, the
// displayed offset follows it like a critically damped spring: no sudden
// change of pace, no overshoot, never backwards. Between snapshots the
// position is a pure function of the clock, so frame rate does not matter.

import { directionOf, TERMINAL_HOLD_SEC, SHORT_TERMINAL_HOLD_SEC } from "./tml-model.js"

// Show a train at its first platform only this close to departure.
const SHOW_WAIT_TERMINUS_SEC = 300
const SHOW_WAIT_SEC = 120
const TERMINI = new Set(["TUM", "WKS"])
const MATCH_KM = 2.6
const COAST_MS = 45_000
// Same-direction minimum safe spacing on the mainline (km); prevents overlap/overtaking.
export const SAFE_SPACING_KM = 0.25
// Last-hop coasting covers every destination (termini and short-turns alike)
// because MTR boards never publish arrivals at a train's own destination.
const TERMINAL_MODEL_COAST_MAX_MS = 360_000
const T0_RESET_MS = 180_000
const HEADWAY_SANE = 2.5
// Same direction and closer than this are one train.
const SAME_SPOT_KM = 0.25
// No board evidence for half an hour: stop ghost-running after feed loss.
const BLIND_RUN_MAX_MS = 30 * 60_000
// How fast the displayed clock may close on the estimate while running (s/s).
const CATCH_UP = 0.3
// Fresh board evidence window for approach cushion and platform hold.
const FRESH_EVIDENCE_MS = 35_000
// Maximum extra platform hold at an intermediate station while ttnt=0 persists.
const MAX_DWELL_HOLD_SEC = 75
// Terminus FIFO capacity & minimum hold protection (seconds).
const TERMINUS_MAX_ARRIVED = 2
export const TERMINAL_MIN_HOLD_SEC = 75
// Edge pinning: live API polls confirm ttnt decrements m -> m-1 at each train's
// own sub-minute threshold; offset aligns the pinned edge to arrival clock.
const EDGE_POLL_MAX_MS = 45_000
const EDGE_MATCH_MS = 75_000
const EDGE_OFFSET_MS = 15_000
const EDGE_CARRY_DRIFT_MS = 55_000

// Sub-minute ttnt transition tracker, immune to seq shifts when the front train
// departs. Keyed by (station, dir, dest, plat) and matched by dueAt proximity.
export function createEdgeTracker(model) {
  const prevBuckets = new Map()

  function pin(observations) {
    const grouped = new Map()
    const out = observations.map((o) => ({ ...o }))
    out.forEach((o, idx) => {
      if (o.timeType === "D" || o.source === "+" || !Number.isFinite(o.dueAt) || !Number.isFinite(o.observedAt)) return
      const ks = model.km(o.station)
      const kd = model.km(o.dest)
      if (ks == null || kd == null || ks === kd) return
      const dir = kd > ks ? "DOWN" : "UP"
      const key = `${o.station}|${dir}|${o.dest}|${o.plat ?? ""}`
      const list = grouped.get(key) ?? []
      list.push({ idx, o })
      grouped.set(key, list)
    })

    for (const [key, entries] of grouped) {
      entries.sort((a, b) => a.o.dueAt - b.o.dueAt)
      const prev = prevBuckets.get(key)
      const currObsAt = entries[0].o.observedAt
      if (prev && currObsAt > prev.observedAt && currObsAt - prev.observedAt <= EDGE_POLL_MAX_MS) {
        const usedPrev = new Set()
        for (const entry of entries) {
          const cur = entry.o
          let bestIdx = -1
          let bestScore = Infinity
          prev.rows.forEach((p, pIdx) => {
            if (usedPrev.has(pIdx)) return
            const diff = Math.abs(cur.dueAt - p.dueAt)
            if (diff > EDGE_MATCH_MS) return
            // Prefer exact decrement (ttnt = prev - 1), then same ttnt.
            const delta = p.ttnt - cur.ttnt
            if (delta !== 0 && delta !== 1) return
            const score = diff + (delta === 1 ? 0 : 15_000)
            if (score < bestScore) {
              bestScore = score
              bestIdx = pIdx
            }
          })
          if (bestIdx >= 0) {
            usedPrev.add(bestIdx)
            const p = prev.rows[bestIdx]
            if (cur.ttnt === p.ttnt - 1) {
              const tEdge = (prev.observedAt + cur.observedAt) / 2
              cur.pinnedDueAt = tEdge + cur.ttnt * 60_000 + EDGE_OFFSET_MS
            } else if (cur.ttnt === p.ttnt && Number.isFinite(p.pinnedDueAt) &&
                       Math.abs(p.pinnedDueAt - cur.dueAt) <= EDGE_CARRY_DRIFT_MS) {
              cur.pinnedDueAt = p.pinnedDueAt
            }
          }
        }
      }
      prevBuckets.set(key, {
        observedAt: currObsAt,
        rows: entries.map((e) => ({
          ttnt: e.o.ttnt,
          dueAt: e.o.dueAt,
          pinnedDueAt: e.o.pinnedDueAt,
        })),
      })
    }
    return out
  }

  return {
    pin,
    clear() {
      prevBuckets.clear()
    },
  }
}

// Whether a run is drawn: not before it starts or after it ends, and a
// waiting train only shortly before it leaves.
export function visibleRun(run) {
  const phase = run.pos.phase
  if (phase === "before" || phase === "done") return false
  if (phase === "wait") {
    const origin = run.train.path[0]
    return run.pos.secsToNext <= (TERMINI.has(origin) ? SHOW_WAIT_TERMINUS_SEC : SHOW_WAIT_SEC)
  }
  return true
}

export function createTracker(model) {
  let nextId = 1
  let runs = []
  let lastFrame = 0
  let activePickId = null
  const lastHeadway = { UP: null, DOWN: null }
  const revOrder = [...model.order].reverse()
  const fullCum = {
    DOWN: model.cumArrival(model.order),
    UP: model.cumArrival(revOrder),
  }

  function normClock(run, rawT0) {
    if (!Number.isFinite(rawT0)) return null
    const full = run.dir === "DOWN" ? model.order : revOrder
    const idx0 = full.indexOf(run.train.path[0])
    return idx0 >= 0 ? rawT0 - fullCum[run.dir][idx0] * 1000 : null
  }

  // Shared ghost verdict (frame veto + duplicate winner selection): a freshly-polled
  // board is ground truth for platform OCCUPANCY, so a marker PARKED (dwell/wait/
  // arrived) at an intermediate station the board proves empty (next train >= 3 min)
  // is a phantom stop.
  //
  // A train still RUNNING toward a station is only a phantom while nothing fresh
  // backs it: if its own board rows were read this cycle it is a real train that
  // simply has not been published on the forward board yet (MTR lists a train at a
  // station within a couple of minutes of arrival), and vetoing it deletes a live
  // identity that then re-mints beside itself — the entire mid-line disappearance
  // signal. So the running case fires only for a chain we sustain by coasting alone,
  // once its evidence has gone stale past the fresh-board window.
  function isGhostRun(run, pos, evNb, evSta, atMs) {
    if (!pos || !evNb || !evSta) return false
    if (
      (pos.phase === "dwell" || pos.phase === "wait" || pos.phase === "arrived") &&
      pos.from !== run.dest && !TERMINI.has(pos.from) && evSta.has(pos.from)
    ) {
      const nearest = evNb.get(`${pos.from}|${run.dir}`)
      if (nearest != null && nearest >= 3) return true
    } else if (
      pos.phase === "run" &&
      pos.to !== run.dest && !TERMINI.has(pos.to) && evSta.has(pos.to) &&
      Number.isFinite(pos.secsToNext) &&
      atMs - run.seenAt > FRESH_EVIDENCE_MS
    ) {
      // Whole-minute boards round up, so only fire when the forward board is
      // at least 90 s (and more than one whole minute) behind our claim.
      const nearest = evNb.get(`${pos.to}|${run.dir}`)
      if (nearest != null && nearest >= 3 && nearest * 60 - pos.secsToNext >= 90) return true
    }
    return false
  }

  // Two fresh runs from the same poll with observations at a shared station
  // separated by >= 45 s are proven distinct physical trains.
  function distinctBoardProof(a, b) {
    if (a.seenAt !== b.seenAt) return false
    const obsA = a.train?.obs
    const obsB = b.train?.obs
    if (!obsA?.length || !obsB?.length) return false
    for (const oa of obsA) {
      if (!Number.isFinite(oa.dueAt)) continue
      for (const ob of obsB) {
        if (ob.station === oa.station && Number.isFinite(ob.dueAt) && Math.abs(oa.dueAt - ob.dueAt) >= 45_000) {
          return true
        }
      }
    }
    return false
  }

  // Any destination (terminus or short-turn) loses board coverage after the
  // penultimate station, because boards never list arrivals at a train's own
  // destination. Coast all the way to the platform for every destination.
  function terminalApproach(run) {
    if (!run.pos) return false
    if (run.pos.phase === "arrived") return true
    const path = run.train.path
    const to = path.indexOf(run.pos.to)
    return to >= 0 && to >= path.length - 2
  }
  function terminalSingleReading(raw) {
    if ((raw.obs?.length ?? 0) !== 1) return false
    const path = raw.path
    const station = raw.obs[0].station
    return path.indexOf(station) === path.length - 2
  }

  function buildEvidence(train, dir, freshBoardZero, ms) {
    const nextFloor = new Map()
    const zeroAt = new Map()
    const obsByStation = new Map()
    for (const o of train.obs ?? []) {
      const obsAt = Number.isFinite(o.observedAt) ? o.observedAt : ms
      if (ms - obsAt > FRESH_EVIDENCE_MS) continue
      obsByStation.set(o.station, o)
      const expiresAt = obsAt + FRESH_EVIDENCE_MS
      if (o.ttnt >= 1) {
        const minRemSec = o.ttnt === 1 ? 18 : (o.ttnt - 0.8) * 60
        nextFloor.set(o.station, { observedAt: obsAt, minRemSec, expiresAt, ttnt: o.ttnt })
      } else if (o.ttnt === 0) {
        zeroAt.set(o.station, { observedAt: obsAt, expiresAt })
      }
    }
    return { nextFloor, zeroAt, obsByStation, freshBoardZero, dir, dest: train.dest }
  }

  // Deduplicate same-direction mainline trains that are unreasonably close in
  // time or track distance (e.g. a coasting old chain alongside a freshly
  // fitted chain for the same train, or split chains when a station board
  // clearly shows a wider gap between the first two trains).
  function dedupeRuns(list, { ms, headwayOf, freshBoardGap, freshBoardNearest, freshBoardStations }) {
    const active = []
    const exempt = []
    for (const r of list) {
      const posDisp = model.position(Number.isFinite(r.t0Disp) ? { ...r.train, t0Ms: r.t0Disp } : r.train, ms) ?? r.pos
      const posFresh = model.position(Number.isFinite(r.t0) ? { ...r.train, t0Ms: r.t0 } : r.train, ms) ?? posDisp
      const pos = posDisp ?? posFresh
      if (!pos || pos.phase === "arrived" || pos.phase === "before" || pos.phase === "done" || (pos.phase === "wait" && TERMINI.has(pos.from))) {
        exempt.push(r)
        continue
      }
      const ghost = isGhostRun(r, pos, freshBoardNearest, freshBoardStations, ms) ? 1 : 0
      active.push({ run: r, pos, posFresh, ghost })
    }
    if (active.length < 2) return list

    active.sort((a, b) => {
      if (a.ghost !== b.ghost) return a.ghost - b.ghost
      const freshA = a.run.seenAt === ms ? 1 : 0
      const freshB = b.run.seenAt === ms ? 1 : 0
      if (freshA !== freshB) return freshB - freshA
      const pickA = a.run.id === activePickId ? 1 : 0
      const pickB = b.run.id === activePickId ? 1 : 0
      if (pickA !== pickB) return pickB - pickA
      const readA = a.run.readings ?? a.run.train?.obs?.length ?? 0
      const readB = b.run.readings ?? b.run.train?.obs?.length ?? 0
      if (readA !== readB) return readB - readA
      const crA = a.run.createdAt ?? a.run.seenAt ?? 0
      const crB = b.run.createdAt ?? b.run.seenAt ?? 0
      if (crA !== crB) return crA - crB
      return a.run.id < b.run.id ? -1 : a.run.id > b.run.id ? 1 : 0
    })

    const winners = []
    for (const cand of active) {
      const c = cand.run
      let dupOf = null
      for (const win of winners) {
        const w = win.run
        if (w.dir !== c.dir) continue
        const wClk = normClock(w, w.t0)
        const cClk = normClock(c, c.t0)
        const tGapFresh = wClk != null && cClk != null ? Math.abs(wClk - cClk) / 1000 : Infinity
        const wDispClk = normClock(w, w.t0Disp)
        const cDispClk = normClock(c, c.t0Disp)
        const tGapDisp = wDispClk != null && cDispClk != null ? Math.abs(wDispClk - cDispClk) / 1000 : Infinity
        const effTimeGapSec = Math.min(tGapFresh, tGapDisp)
        const minKmGap = Math.min(Math.abs(win.pos.km - cand.pos.km), Math.abs(win.posFresh.km - cand.posFresh.km))
        const hw = headwayOf?.(w.dir) ?? lastHeadway[w.dir] ?? null
        const timeThresholdSec = Number.isFinite(hw) && hw > 0 ? Math.min(90, hw * 0.45) : 75

        let nearbyBoardGapSec = null
        for (const sta of [win.pos.to, win.pos.from, cand.pos.to, cand.pos.from]) {
          if (!sta || TERMINI.has(sta) || sta === w.dest || sta === c.dest) continue
          const g = freshBoardGap.get(`${sta}|${w.dir}`)
          if (Number.isFinite(g) && (nearbyBoardGapSec == null || g < nearbyBoardGapSec)) nearbyBoardGapSec = g
        }

        const boardContradictsTwo = nearbyBoardGapSec != null && nearbyBoardGapSec >= 150 &&
          (effTimeGapSec < Math.min(120, nearbyBoardGapSec * 0.45) || (minKmGap < 1.2 && effTimeGapSec < nearbyBoardGapSec * 0.5))
        const closeUnproven = !distinctBoardProof(w, c) && (effTimeGapSec < timeThresholdSec || minKmGap < 0.45)
        if (boardContradictsTwo || closeUnproven) {
          dupOf = w
          break
        }
      }
      if (dupOf) {
        if (c.passes && dupOf.passes) {
          for (const [sta, at] of c.passes) {
            if (!dupOf.passes.has(sta)) dupOf.passes.set(sta, at)
          }
        }
        // Preserve the more established identity, not the freshest chain: when one
        // physical train momentarily splits into two chains, the survivor adopts the
        // older-created (or actively picked) run's id, so a visible train never
        // vanishes and re-mints beside itself purely because the fit re-keyed.
        if (c.id !== dupOf.id && (c.id === activePickId || (c.createdAt ?? Infinity) < (dupOf.createdAt ?? Infinity))) {
          dupOf.id = c.id
        }
      } else {
        winners.push(cand)
      }
    }

    return [...exempt, ...winners.map((x) => x.run)]
  }

  // fallback: the estimator's trains built from this snapshot's readings.
  // boards: optional array of fresh station boards for platform hold release.
  function update({ fallback, headwayOf, boards = [], pickId = undefined }, ms) {
    if (pickId !== undefined) activePickId = pickId
    for (const dir of ["UP", "DOWN"]) {
      const h = headwayOf?.(dir)
      if (Number.isFinite(h) && h > 0) lastHeadway[dir] = h
    }
    // Track which (station|dir|dest) currently have a fresh ttnt===0 row on the
    // board, which stations had a fresh board read at all, and (per station|dir)
    // the nearest ttnt plus the first-to-second gap on that fresh read.
    const freshBoardZero = new Set()
    const freshBoardStations = new Set()
    const freshBoardNearest = new Map()
    const freshBoardTimes = new Map()
    for (const board of boards) {
      if (!board || !Number.isFinite(board.observedAt) || ms - board.observedAt > FRESH_EVIDENCE_MS) continue
      freshBoardStations.add(board.station)
      const ks = model.km(board.station)
      if (ks == null) continue
      for (const tr of board.trains ?? []) {
        const kd = model.km(tr.dest)
        if (kd == null || kd === ks) continue
        const dir = kd > ks ? "DOWN" : "UP"
        const nk = `${board.station}|${dir}`
        if (!Number.isFinite(tr.ttnt)) continue
        const cur = freshBoardNearest.get(nk)
        if (cur == null || tr.ttnt < cur) freshBoardNearest.set(nk, tr.ttnt)
        const dueMs = Number.isFinite(tr.dueAt) ? tr.dueAt : board.observedAt + tr.ttnt * 60_000
        const tList = freshBoardTimes.get(nk) ?? []
        tList.push(dueMs)
        freshBoardTimes.set(nk, tList)
        if (tr.ttnt > 0) continue
        freshBoardZero.add(`${board.station}|${dir}|${tr.dest}`)
      }
    }
    const freshBoardGap = new Map()
    for (const [nk, times] of freshBoardTimes) {
      times.sort((a, b) => a - b)
      const uniq = []
      for (const t of times) {
        if (!uniq.length || t - uniq[uniq.length - 1] >= 5_000) uniq.push(t)
      }
      if (uniq.length >= 2) freshBoardGap.set(nk, (uniq[1] - uniq[0]) / 1000)
    }

    const incoming = []
    const orderedFallback = [...fallback].sort((a, b) => (b.obs?.length ?? 0) - (a.obs?.length ?? 0))
    for (const raw of orderedFallback) {
      const obsCount = raw.obs?.length ?? 0
      if (obsCount === 0) continue
      const single = obsCount === 1
      const allowNew = !single || terminalSingleReading(raw)
      const fit = model.fitOrigin(raw)
      const train = fit ? { ...raw, t0Ms: fit.t0 } : raw
      const pos = model.position(train, ms)
      if (!pos || pos.phase === "done") continue
      const dir = directionOf(train.path, model)
      if (incoming.some((o) => o.dir === dir && Math.abs(o.pos.km - pos.km) < SAME_SPOT_KM)) continue
      incoming.push({ train, fit, pos, dir, single, allowNew })
    }
    const next = []
    const used = new Set()
    const olds = [...runs].sort((a, b) => progressOf(b) - progressOf(a))
    for (const run of olds) {
      let best = -1
      let bestGap = MATCH_KM
      incoming.forEach((item, index) => {
        if (used.has(index) || item.dir !== run.dir || item.train.dest !== run.dest) return
        if (item.single && !item.allowNew && !terminalApproach(run)) return
        const gap = Math.abs(item.pos.km - run.km)
        if (gap < bestGap) {
          best = index
          bestGap = gap
        }
      })
      if (best < 0) {
        const trainNow = Number.isFinite(run.t0Disp) ? { ...run.train, t0Ms: run.t0Disp } : run.train
        const posNow = model.position(trainNow, ms)
        if (!posNow || posNow.phase === "done") continue
        const coasting = ms - run.seenAt < COAST_MS
          || (terminalApproach({ ...run, pos: posNow }) && ms - run.seenAt <= TERMINAL_MODEL_COAST_MAX_MS)
        if (coasting) {
          // Update board freshness so a held platform can release if the fresh
          // board dropped ttnt=0 while the train coasted, and so the frame-time
          // ghost-stop veto can see this station's live board verdict.
          const ev = run.evidence ? { ...run.evidence, freshBoardZero, freshBoardStations, freshBoardNearest } : null
          next.push({ ...run, pos: posNow, km: posNow.km, evidence: ev })
        }
        continue
      }
      used.add(best)
      const item = incoming[best]
      const fresh = item.fit?.t0
      let t0First = run.t0First
      if (Number.isFinite(fresh) && Number.isFinite(run.t0) && Math.abs(fresh - run.t0) > T0_RESET_MS) t0First = fresh
      if (run.passes && (item.pos.phase === "arrived" || item.pos.phase === "dwell")) {
        run.passes.set(item.pos.from, ms)
      }
      const ev = buildEvidence(item.train, item.dir, freshBoardZero, ms)
      ev.freshBoardStations = freshBoardStations
      ev.freshBoardNearest = freshBoardNearest
      next.push({
        ...run,
        train: item.train,
        plat: item.train.plat,
        t0: fresh ?? run.t0,
        t0First: Number.isFinite(t0First) ? t0First : fresh,
        apiSlowSec: item.fit?.apiSlowSec ?? 0,
        readings: item.fit?.readings ?? 0,
        delay: item.train.delay,
        evidence: ev,
        seenAt: ms,
      })
    }
    incoming.forEach((item, index) => {
      if (used.has(index) || (item.single && !item.allowNew)) return
      const ev = buildEvidence(item.train, item.dir, freshBoardZero, ms)
      ev.freshBoardStations = freshBoardStations
      ev.freshBoardNearest = freshBoardNearest
      next.push({
        id: `m${nextId++}`,
        dir: item.dir,
        dest: item.train.dest,
        train: item.train,
        plat: item.train.plat,
        t0: item.fit?.t0,
        t0First: item.fit?.t0,
        t0Disp: item.fit?.t0,
        t0Vel: 0,
        apiSlowSec: item.fit?.apiSlowSec ?? 0,
        readings: item.fit?.readings ?? 0,
        km: item.pos.km,
        pos: item.pos,
        passes: new Map(item.pos.phase === "arrived" || item.pos.phase === "dwell" ? [[item.pos.from, ms]] : []),
        evidence: ev,
        dwellHold: null,
        arrivedAt: item.pos.phase === "arrived" ? ms : null,
        createdAt: ms,
        seenAt: ms,
        delay: item.train.delay,
      })
    })
    const deduped = dedupeRuns(next, { ms, headwayOf, freshBoardGap, freshBoardNearest, freshBoardStations })
    runs = withSpacing(deduped, headwayOf)
    return runs
  }

  // No timetable behind these trains, so no "late": only how much longer the
  // gap to the train in front is than the line's measured headway.
  function withSpacing(list, headwayOf) {
    const groups = new Map()
    for (const run of list) {
      if (!Number.isFinite(run.t0)) continue
      const key = `${run.dir}|${run.train.path[0]}`
      const group = groups.get(key) ?? []
      group.push(run)
      groups.set(key, group)
    }
    const headwayLate = new Map()
    for (const group of groups.values()) {
      group.sort((a, b) => a.t0 - b.t0)
      for (let i = 1; i < group.length; i += 1) {
        const gap = (group[i].t0 - group[i - 1].t0) / 1000
        const headway = headwayOf?.(group[i].dir, group[i].t0)
        if (!headway) continue
        const excess = gap - headway
        if (excess > 0 && gap < headway * HEADWAY_SANE) headwayLate.set(group[i].id, excess)
      }
    }
    return list.map((run) => {
      const gap = headwayLate.get(run.id) ?? 0
      return { ...run, late: { sec: Math.round(gap / 5) * 5, source: "spacing", parts: { spacing: gap } } }
    })
  }

  // Advance every run to `ms`. Returns the runs to draw.
  function frame(ms, pickId = undefined) {
    if (pickId !== undefined) activePickId = pickId
    const dt = lastFrame ? Math.min(5, Math.max(0, (ms - lastFrame) / 1000)) : 0
    lastFrame = ms
    const kept = []
    for (const run of runs) {
      if (ms - run.seenAt > BLIND_RUN_MAX_MS) continue
      const path = run.train.path
      const cum = model.cumArrival(path)
      const prevPos = run.pos
      let disp = run.t0Disp
      let vel = run.t0Vel ?? 0
      let dwellHold = run.dwellHold ?? null

      if (Number.isFinite(run.t0)) {
        let target = run.t0
        let holdingAtPlatform = false

        // 1. Origin wait: respect fresh origin board ttnt >= 1 floor.
        if (prevPos?.phase === "wait") {
          const origin = path[0]
          const floor = run.evidence?.nextFloor?.get(origin)
          if (floor && ms <= floor.expiresAt) {
            target = Math.max(target, floor.observedAt + floor.minRemSec * 1000)
          }
        }

        // 2. Running toward next station: smooth approach cushion so a train
        //    never enters a station whose fresh board still shows ttnt >= 1.
        if (prevPos?.phase === "run") {
          const toIdx = path.indexOf(prevPos.to)
          const floor = toIdx > 0 ? run.evidence?.nextFloor?.get(prevPos.to) : null
          if (floor && ms <= floor.expiresAt) {
            const minArrMs = floor.observedAt + floor.minRemSec * 1000
            const t0Floor = minArrMs - cum[toIdx] * 1000
            if (t0Floor > target) target = t0Floor
          }
        }

        // 3. Intermediate platform hold with downstream override:
        //    hold while fresh board still shows ttnt=0 at S, unless:
        //      (a) S's fresh board no longer lists ttnt=0 for this train, OR
        //      (b) the next station's fresh board already shows the train
        //          advancing past departure, OR
        //      (c) MAX_DWELL_HOLD_SEC (75 s) has elapsed.
        if (prevPos?.phase === "dwell") {
          const sta = prevPos.from
          const idx = path.indexOf(sta)
          const isIntermediate = idx > 0 && idx < path.length - 1
          if (isIntermediate) {
            const zero = run.evidence?.zeroAt?.get(sta)
            const boardFreshAtS = run.evidence?.freshBoardStations?.has(sta)
            const boardStillZero = !boardFreshAtS || run.evidence?.freshBoardZero?.has(`${sta}|${run.dir}|${run.dest}`)
            let downstreamAdvanced = false
            const nextSta = path[idx + 1]
            const nextObs = run.evidence?.obsByStation?.get(nextSta)
            if (nextObs) {
              const hopRun = model.runSec(sta, nextSta) ?? 90
              const nextRemSec = (model.boardDueMs(nextObs) - ms) / 1000
              if (nextRemSec < hopRun - 15) downstreamAdvanced = true
            }
            if (zero && ms <= zero.expiresAt && boardStillZero && !downstreamAdvanced) {
              if (!dwellHold || dwellHold.station !== sta) {
                dwellHold = { station: sta, enteredAt: ms }
              }
              if ((ms - dwellHold.enteredAt) / 1000 < MAX_DWELL_HOLD_SEC) {
                holdingAtPlatform = true
              }
            } else {
              dwellHold = null
            }
          }
        } else {
          dwellHold = null
        }

        if (holdingAtPlatform && Number.isFinite(disp)) {
          // Advance t0Disp at wall-clock speed (1.0 s/s) while held so
          // (ms - t0Disp) stays frozen at the platform without reversing.
          disp += dt * 1000
          vel = 0
        } else if (Number.isFinite(disp)) {
          const followed = follow(disp / 1000, vel, target / 1000, dt)
          disp = followed[0] * 1000
          vel = followed[1]
        } else {
          disp = target
          vel = 0
        }
      }

      const train = Number.isFinite(disp) ? { ...run.train, t0Ms: disp } : run.train
      const pos = model.position(train, ms)
      if (!pos || pos.phase === "done") continue
      if (isGhostRun(run, pos, run.evidence?.freshBoardNearest, run.evidence?.freshBoardStations, ms)) continue
      const arrivedAt = pos.phase === "arrived" ? (run.arrivedAt ?? ms) : null
      // Enforce explicit hold limit from arrivedAt (180 s terminus, 90 s short).
      if (arrivedAt != null) {
        const limitSec = TERMINI.has(pos.from) ? TERMINAL_HOLD_SEC : SHORT_TERMINAL_HOLD_SEC
        if ((ms - arrivedAt) / 1000 > limitSec) continue
      }
      if (run.passes && (pos.phase === "arrived" || pos.phase === "dwell")) {
        if (!run.passes.has(pos.from)) run.passes.set(pos.from, ms)
      }
      kept.push({ ...run, t0Disp: disp, t0Vel: vel, pos, km: pos.km, dwellHold, arrivedAt })
    }

    // Terminus FIFO capacity guard: each terminus has 2 platforms. Never evict
    // an arrived train just because an opposite-direction train is waiting;
    // only evict (oldest-first) when > 2 arrived trains occupy the same
    // terminus, respecting TERMINAL_MIN_HOLD_SEC and protecting activePickId.
    const evicted = new Set()
    for (const term of TERMINI) {
      const arrived = kept
        .filter((r) => r.pos.phase === "arrived" && r.pos.from === term)
        .sort((a, b) => (a.arrivedAt ?? 0) - (b.arrivedAt ?? 0))
      let excess = arrived.length - TERMINUS_MAX_ARRIVED
      if (excess <= 0) continue
      // First pass: evict oldest non-picked runs past TERMINAL_MIN_HOLD_SEC.
      for (const r of arrived) {
        if (excess <= 0) break
        if (r.id === activePickId) continue
        if ((ms - (r.arrivedAt ?? ms)) / 1000 >= TERMINAL_MIN_HOLD_SEC) {
          evicted.add(r.id)
          excess -= 1
        }
      }
      // Second pass (if still > 2): evict oldest non-picked regardless of min hold.
      for (const r of arrived) {
        if (excess <= 0) break
        if (r.id === activePickId || evicted.has(r.id)) continue
        evicted.add(r.id)
        excess -= 1
      }
    }

    runs = evicted.size ? kept.filter((r) => !evicted.has(r.id)) : kept
    const visible = runs.filter(visibleRun)
    const adjusted = new Map()
    for (const dir of ["UP", "DOWN"]) {
      const inc = dir === "DOWN"
      const line = visible
        .filter((r) => r.dir === dir && r.pos.phase !== "arrived" && !(r.pos.phase === "wait" && TERMINI.has(r.pos.from)))
        .sort((a, b) => (inc ? b.km - a.km : a.km - b.km) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      let frontKm = null
      for (const r of line) {
        const origKm = r.km
        let finalKm = origKm
        let clamped = false
        if (frontKm != null) {
          const gap = inc ? frontKm - origKm : origKm - frontKm
          if (gap < SAFE_SPACING_KM) {
            const targetKm = inc ? frontKm - SAFE_SPACING_KM : frontKm + SAFE_SPACING_KM
            const guarded = inc
              ? Math.max(r.prevRenderedKm ?? -Infinity, targetKm)
              : Math.min(r.prevRenderedKm ?? Infinity, targetKm)
            if (inc ? guarded < origKm : guarded > origKm) {
              finalKm = guarded
              clamped = true
            }
          }
        }
        const prevKm = r.prevRenderedKm
        r.prevRenderedKm = finalKm
        frontKm = finalKm
        if (clamped) {
          let pos = { ...r.pos, km: finalKm, speedKmh: prevKm != null && Math.abs(finalKm - prevKm) < 1e-6 ? 0 : Math.min(r.pos.speedKmh ?? 0, 15) }
          if (pos.phase === "dwell" || pos.phase === "arrived") {
            const path = r.train?.path ?? []
            const idx = path.indexOf(pos.from)
            pos = {
              ...pos,
              phase: "run",
              from: idx > 0 ? path[idx - 1] : pos.from,
              to: pos.from,
            }
          }
          adjusted.set(r.id, { ...r, km: finalKm, pos })
        }
      }
    }
    for (const r of visible) {
      if (!adjusted.has(r.id)) r.prevRenderedKm = r.km
    }
    return visible.map((r) => adjusted.get(r.id) ?? r)
  }

  return {
    update,
    frame,
    setPickId(id) {
      activePickId = id ?? null
    },
    clear() {
      runs = []
      lastFrame = 0
      lastHeadway.UP = null
      lastHeadway.DOWN = null
    },
    get runs() {
      return runs
    },
  }

  function progressOf(run) {
    return run.dir === "DOWN" ? run.km : model.totalKm - run.km
  }
}

// Move a displayed clock offset toward its estimate like a critically
// damped spring: no sudden change of pace, no overshoot. Its rate is capped
// at `cap` s/s so a running train's own clock stays between 0.7x and 1.3x.
// Large estimate changes are followed at the same capped rate rather than
// snapped: snapping would teleport the train.
const SPRING = 0.6
const SPRING_STEP_SEC = 1 / 120
export function follow(disp, vel, target, dt, cap = CATCH_UP) {
  if (!Number.isFinite(disp)) return [target, 0]
  if (!Number.isFinite(target) || dt <= 0) return [disp, Number.isFinite(vel) ? vel : 0]
  let x = disp
  let v = Number.isFinite(vel) ? vel : 0
  for (let left = dt; left > 1e-9; left -= SPRING_STEP_SEC) {
    const h = Math.min(SPRING_STEP_SEC, left)
    v += (SPRING * SPRING * (target - x) - 2 * SPRING * v) * h
    v = Math.max(-cap, Math.min(cap, v))
    x += v * h
  }
  return [x, v]
}

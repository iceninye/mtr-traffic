// Train tracker and animation clock.
//
// Every run is placed by the running-time model (lib/tml-model.js) from the
// chain of arrival-board readings the estimator builds (lib/mtr-estimate.js).
// There is no timetable, so identity is the estimator's chain, followed from
// snapshot to snapshot by direction, destination and distance.
//
// A run is driven by a clock offset (its fitted departure time from the path
// origin) rather than a distance. When a snapshot moves the estimate, the
// displayed offset follows it like a critically damped spring: no sudden
// change of pace, no overshoot, never backwards. Between snapshots the
// position is a pure function of the clock, so frame rate does not matter.

import { directionOf } from "./tml-model.js"

// Show a train at its first platform only this close to departure: a
// terminus holds the train through its layover (a few minutes); a pull-out
// reaches the platform shortly before leaving.
const SHOW_WAIT_TERMINUS_SEC = 300
const SHOW_WAIT_SEC = 120
const TERMINI = new Set(["TUM", "WKS"])
const MATCH_KM = 2.6
const COAST_MS = 25_000
const TERMINAL_MODEL_COAST_MAX_MS = 300_000
const T0_RESET_MS = 180_000
const HEADWAY_SANE = 2.5
// Same direction and closer than this are one train: one train length plus a
// queueing gap, closer than two trains on one track ever get.
const SAME_SPOT_KM = 0.25
// No board evidence for half an hour: do not let a train ghost-run to the
// end of the line after the feed has disappeared.
const BLIND_RUN_MAX_MS = 30 * 60_000
// How fast the displayed clock may close on the estimate (s per s).
const CATCH_UP = 0.3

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

  function terminalApproach(run) {
    if (!TERMINI.has(run.dest) || !run.pos) return false
    const path = run.train.path
    const to = path.indexOf(run.pos.to)
    return to >= 0 && to >= path.length - 2
  }
  function terminalSingleReading(raw) {
    if (!TERMINI.has(raw.dest) || (raw.obs?.length ?? 0) !== 1) return false
    const path = raw.path
    const station = raw.obs[0].station
    return path.indexOf(station) === path.length - 2
  }

  // fallback: the estimator's trains built from this snapshot's readings.
  function update({ fallback, headwayOf }, ms) {
    const incoming = []
    for (const raw of fallback) {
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
        if (coasting) next.push({ ...run, pos: posNow, km: posNow.km })
        continue
      }
      used.add(best)
      const item = incoming[best]
      const fresh = item.fit?.t0
      let t0First = run.t0First
      if (Number.isFinite(fresh) && Number.isFinite(run.t0) && Math.abs(fresh - run.t0) > T0_RESET_MS) t0First = fresh
      // Remember the clock time this train was drawn at a platform: the
      // per-train arrival readout prefers what this page actually saw over
      // anything the model back-fills. { ...run } shares the Map on purpose.
      if (run.passes && (item.pos.phase === "arrived" || item.pos.phase === "dwell")) {
        run.passes.set(item.pos.from, ms)
      }
      next.push({
        ...run,
        train: item.train,
        plat: item.train.plat,
        t0: fresh ?? run.t0,
        t0First: Number.isFinite(t0First) ? t0First : fresh,
        apiSlowSec: item.fit?.apiSlowSec ?? 0,
        readings: item.fit?.readings ?? 0,
        delay: item.train.delay,
        seenAt: ms,
      })
    }
    incoming.forEach((item, index) => {
      if (used.has(index) || (item.single && !item.allowNew)) return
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
        seenAt: ms,
        delay: item.train.delay,
      })
    })
    runs = withSpacing(next, headwayOf)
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
  function frame(ms) {
    const dt = lastFrame ? Math.min(5, Math.max(0, (ms - lastFrame) / 1000)) : 0
    lastFrame = ms
    const kept = []
    for (const run of runs) {
      if (ms - run.seenAt > BLIND_RUN_MAX_MS) continue
      let disp
      let vel = 0
      if (Number.isFinite(run.t0)) {
        const followed = Number.isFinite(run.t0Disp)
          ? follow(run.t0Disp / 1000, run.t0Vel ?? 0, run.t0 / 1000, dt)
          : [run.t0 / 1000, 0]
        disp = followed[0] * 1000
        vel = followed[1]
      }
      const train = Number.isFinite(disp) ? { ...run.train, t0Ms: disp } : run.train
      const pos = model.position(train, ms)
      if (!pos || pos.phase === "done") continue
      kept.push({ ...run, t0Disp: disp, t0Vel: vel, pos, km: pos.km })
    }
    runs = kept
    return kept.filter(visibleRun)
  }

  return {
    update,
    frame,
    clear() {
      runs = []
      lastFrame = 0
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
  // Fixed internal steps make the result independent of 60/120 Hz rendering;
  // the final partial step only handles frame timestamps that do not divide
  // evenly into the simulation step.
  for (let left = dt; left > 1e-9; left -= SPRING_STEP_SEC) {
    const h = Math.min(SPRING_STEP_SEC, left)
    v += (SPRING * SPRING * (target - x) - 2 * SPRING * v) * h
    v = Math.max(-cap, Math.min(cap, v))
    x += v * h
  }
  return [x, v]
}

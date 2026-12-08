// Tuen Ma Line running-time model — open data only.
//
// There is no timetable here. A hop's run time starts from the open-source
// estimator's two-speed rule (lib/mtr-estimate.js segmentMinutes) applied to
// the OpenStreetMap track distance, a fixed dwell, and is then corrected per
// direction from the public arrival feed itself: a train chained across
// stations k and k+1 is due at both, so due(k+1) - due(k) - dwell is the
// feed's own run time for that hop. See docs/DECISIONS.md (D1).
//
// Everything here is a pure function of (train observation, clock), so the
// position of a train is fully determined between feed snapshots; the
// animation layer only has to smooth the step when a new snapshot lands.

import { segmentMinutes, metresBetween } from "./mtr-estimate.js"

// Assumed service acceleration and braking (m/s^2); see profile().
const ACCEL = 1.0
const BRAKE = 1.0
// How long a train is kept on screen after reaching its last stop.
const TERMINAL_HOLD_SEC = 40
// Stop at every station. The estimator itself assumes half a minute.
const DWELL_SEC = 30

export function createModel(network, track) {
  const route = network.routes.find((r) => r.id === "TML-DT") ?? network.routes[0]
  const order = [...route.stations]

  // Kilometres along the line. The OSM track gives the rail distance; without
  // it the straight-line spacing between stations is summed instead.
  const stationKm = new Map()
  if (order.every((code) => Number.isFinite(track?.stations?.[code]?.along))) {
    const origin = track.stations[order[0]].along
    for (const code of order) stationKm.set(code, (track.stations[code].along - origin) / 1000)
  } else {
    let acc = 0
    order.forEach((code, i) => {
      if (i > 0) acc += metresBetween(network.stations[order[i - 1]], network.stations[code]) / 1000
      stationKm.set(code, acc)
    })
  }
  const totalKm = stationKm.get(order.at(-1))

  // ------------------------------------------------------------- geometry

  const km = (code) => stationKm.get(code) ?? null
  // Distance between two stations in km, or null when either is unknown.
  function hop(from, to) {
    const a = km(from)
    const b = km(to)
    return a == null || b == null ? null : { km: Math.abs(b - a) }
  }

  const baseRunSec = (from, to) => {
    const h = hop(from, to)
    return h ? segmentMinutes(h.km * 1000) * 60 : null
  }
  const dwellSec = () => DWELL_SEC
  const runSec = (from, to) => {
    const base = baseRunSec(from, to)
    if (base == null) return null
    return Math.max(30, base + correction(from, to))
  }

  // ------------------------------------------------------ live calibration
  //
  // Each board rounds to whole minutes, so one sample is noisy (±60 s), but
  // every snapshot has ~20 per hop; a decaying average shrunk toward the
  // prior settles to a few seconds within a couple of minutes. The prior can
  // be a long way off on the open stretches (the two-speed rule caps a hop at
  // 8 minutes), hence the wide clamp.
  const LEARN_DECAY = 0.985
  const LEARN_PRIOR = 8
  const LEARN_CLAMP = 180
  const LEARN_RESIDUAL_MAX = 240
  // learn() drives n toward 1 / (1 - LEARN_DECAY) and never past it, so a saved n
  // above that ceiling cannot have come from the feed: it is a hand-edited or
  // corrupted localStorage value. Scaling sum with n keeps sum / n, which bounds
  // the correction instead of trusting an unbounded count.
  const LEARN_N_MAX = Math.ceil(1 / (1 - LEARN_DECAY))
  const learned = new Map()
  const learnKey = (from, to) => `${from}>${to}`

  function correction(from, to) {
    const entry = learned.get(learnKey(from, to))
    if (!entry) return 0
    return Math.max(-LEARN_CLAMP, Math.min(LEARN_CLAMP, entry.sum / (entry.n + LEARN_PRIOR)))
  }

  // Realtime ttnt is rounded up to whole minutes. Exact scheduled rows
  // (source "+", timeType D) are already second-accurate and must not move.
  function boardDueMs(row) {
    const due = Number.isFinite(row?.dueAt) ? row.dueAt : row?.observedAt + (row?.ttnt ?? 0) * 60_000
    return due - (row?.source === "+" || row?.timeType === "D" || row?.ttnt === 0 ? 0 : 30_000)
  }

  function learn(trains) {
    let samples = 0
    for (const train of trains) {
      const rows = (train.obs ?? [])
        .filter((o) => o.timeType !== "D" && o.source !== "+" && Number.isFinite(o.dueAt))
        .map((o) => ({ i: train.path.indexOf(o.station), dueAt: boardDueMs(o) }))
        .filter((o) => o.i >= 0)
        .sort((a, b) => a.i - b.i)
      for (let k = 1; k < rows.length; k += 1) {
        const a = rows[k - 1]
        const b = rows[k]
        if (b.i !== a.i + 1) continue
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
    return samples
  }

  function exportLearned() {
    return Object.fromEntries([...learned].map(([k, v]) => [k, { sum: Math.round(v.sum * 10) / 10, n: Math.round(v.n * 100) / 100 }]))
  }

  function importLearned(data) {
    if (!data || typeof data !== "object") return
    for (const [k, v] of Object.entries(data)) {
      // n < 0 would make the n + LEARN_PRIOR divisor <= 0; capping n alone
      // would also inflate the mean, so sum is scaled with it.
      if (!Number.isFinite(v?.sum) || !Number.isFinite(v?.n) || v.n < 0) continue
      const scale = v.n > LEARN_N_MAX ? LEARN_N_MAX / v.n : 1
      learned.set(k, { sum: v.sum * scale, n: v.n * scale })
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
  // follows from distance and time; it is never assumed. MTR does not publish
  // ATO rates; 1.0 m/s^2 is assumed, and anywhere in 0.8-1.2 m/s^2 moves a
  // train by at most ~60 m on the longest hop. A run too short for those
  // rates becomes a symmetric triangle.
  // Returns the share of distance covered and the speed (m/s) at time
  // share f.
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

  function onHop(from, to, f) {
    const a = km(from)
    const b = km(to)
    const run = runSec(from, to)
    const p = profile(f, Math.abs(b - a) * 1000, run)
    return { km: a + (b - a) * p.frac, from, to, phase: "run", secsToNext: (1 - f) * run, speedKmh: p.speed * 3.6 }
  }

  function atStation(code, phase, secsToNext = 0) {
    return { km: km(code), from: code, to: code, phase, secsToNext, speedKmh: 0 }
  }

  // Seconds from leaving path[0] to arriving at each station on the path.
  function cumArrival(path) {
    const out = [0]
    for (let i = 1; i < path.length; i += 1) {
      const run = runSec(path[i - 1], path[i]) ?? 0
      const dwell = i - 1 > 0 ? DWELL_SEC : 0
      out.push(out[i - 1] + dwell + run)
    }
    return out
  }

  // Fit one train against every board reading chained to it.
  //
  // Each reading "due at station k at time d" implies the train left the path
  // origin at t0 = d - cumArrival[k]. Readings are whole minutes, so each t0
  // carries up to ±30 s of rounding; readings at different stations round
  // differently, so combining them cancels much of it. Nearer stations are
  // trusted more because model error grows with every hop in between.
  // Outliers (a reading glued onto the wrong train) are dropped first.
  function fitOrigin(train) {
    const path = train.path
    const cum = cumArrival(path)
    const rows = []
    for (const o of train.obs ?? []) {
      const i = path.indexOf(o.station)
      if (i < 0 || !Number.isFinite(o.dueAt)) continue
      const due = boardDueMs(o)
      const offset = o.timeType === "D" ? cum[i] + (i > 0 ? DWELL_SEC : 0) : cum[i]
      rows.push({ i, t0: due - offset * 1000, ttnt: o.ttnt })
    }
    if (rows.length === 0) return null
    rows.sort((a, b) => a.i - b.i)
    const first = rows[0].i
    for (const row of rows) row.w = (1 / (1 + 0.6 * (row.i - first))) * (row.ttnt === 0 ? 1.5 : 1)
    const mid = weightedMedian(rows)
    const kept = rows.filter((row) => Math.abs(row.t0 - mid) <= 90_000)
    const use = kept.length ? kept : rows
    const wsum = use.reduce((sum, row) => sum + row.w, 0)
    const t0 = use.reduce((sum, row) => sum + row.t0 * row.w, 0) / wsum
    // The feed itself expecting the train to lose time further down the line:
    // far readings imply a later t0 than the nearest one. Rounding alone can
    // account for up to a minute of that, so 30 s is taken off as margin.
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
      if (remain <= DWELL_SEC) return atStation(prev, "dwell", remain)
      remain -= DWELL_SEC
    }
    // Still before the origin: the train is waiting to enter service there.
    return atStation(path[index], "wait", remain)
  }

  function rideForward(path, at, secs, dwellFirst) {
    let remain = secs
    let index = at
    if (dwellFirst && index < path.length - 1) {
      if (remain <= DWELL_SEC) return atStation(path[index], "dwell", DWELL_SEC - remain)
      remain -= DWELL_SEC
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
      if (remain <= DWELL_SEC) return atStation(next, "dwell", DWELL_SEC - remain)
      remain -= DWELL_SEC
    }
    const last = path[index]
    return atStation(last, remain > TERMINAL_HOLD_SEC ? "done" : "arrived", 0)
  }

  return {
    order,
    totalKm,
    km,
    hop,
    runSec,
    dwellSec,
    arrivalGapMinutes,
    cumArrival,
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

// Direction of a train from its path: DOWN runs toward Wu Kai Sha (km rising).
export function directionOf(path, model) {
  const a = model.km(path[0])
  const b = model.km(path[path.length - 1])
  return b >= a ? "DOWN" : "UP"
}

// Median headway in seconds per direction, measured from the open feed alone:
// at each station the span between the first and last due times on its board,
// divided by the gaps in between; then the median over stations. Readings need
// `station`, `dir` ("UP"/"DOWN") and `dueAt` (epoch ms).
export function measuredHeadways(readings) {
  const boards = new Map()
  for (const r of readings) {
    if (!Number.isFinite(r.dueAt)) continue
    const key = `${r.station}|${r.dir}`
    const list = boards.get(key) ?? []
    list.push(r.dueAt)
    boards.set(key, list)
  }
  const out = {}
  for (const dir of ["UP", "DOWN"]) {
    const spans = []
    for (const [key, list] of boards) {
      if (!key.endsWith(`|${dir}`) || list.length < 2) continue
      list.sort((a, b) => a - b)
      spans.push((list[list.length - 1] - list[0]) / 1000 / (list.length - 1))
    }
    spans.sort((a, b) => a - b)
    out[dir] = spans.length ? spans[spans.length >> 1] : null
  }
  return out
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

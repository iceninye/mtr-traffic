// Train tracker, sub-minute edge pinner, and animation clock.
//
// The tracker is a physics state engine over the public arrival boards, not a
// chain fitter with patches. Every run carries exactly one physical quantity —
// `el`, the milliseconds of modelled trip (run time plus station dwells) it has
// covered along its lane since that lane's origin platform — and a plan that
// advances it forward at a non-negative, speed-capped rate. The picture is drawn
// from `el` through the running-time model, so a train can never be seen going
// backwards, never be placed in a section the boards prove empty, and never
// depend on the frame rate.
//
// Three layers, in the order the data flows:
//   observation  lib/mtr-occupancy.js — adjacent-board differentials give each
//                car its own row history, a line clock, and the interval of trip
//                time the boards actually prove (docs/ALGORITHM.md §4a).
//   identity     a monotone dynamic program pairs this round's cars with the runs
//                already on screen; nothing overtakes, so an identity may only
//                slide forward in the queue (docs/ALGORITHM.md §4b / D14).
//   motion       a rate-limited, never-reversing plan per run, clamped by the
//                ceilings the boards impose: its own proven interval, the platform
//                it is still listed on, an empty section ahead, a queue published
//                ahead of it, and the train in front (docs/ALGORITHM.md §4c / D14).

import { directionOf, DWELL_SEC, TERMINAL_HOLD_SEC, SHORT_TERMINAL_HOLD_SEC } from "./tml-model.js"
import { clockOfRow, createOccupancy, monotoneMatch } from "./mtr-occupancy.js"

// Show a train at its first platform only this close to departure.
const SHOW_WAIT_TERMINUS_SEC = 360
const SHOW_WAIT_SEC = 120
const DEFAULT_TERMINI = new Set(["TUM", "WKS"])
// Same-direction minimum safe spacing on the mainline (km); prevents overlap/overtaking.
export const SAFE_SPACING_KM = 0.25
// Upstream visual stand-off distance (km) when an intermediate station's fresh
// board still announces nearest >= 2 min (prevents pressing onto empty capsules).
const APPROACH_STANDOFF_KM = 0.28

// Board evidence younger than this still carries identity: which car is which, its
// proven interval, and its platform. One dropped poll must not fork an identity.
const EVIDENCE_MS = 200_000
// Board evidence younger than this is the only kind allowed to forbid a position.
// A station that has not been re-read says nothing about this second, so nothing in
// the state engine may stop, hold or delete a train on a stale board.
const PROHIBIT_MS = 35_000
const DELAYED_PROHIBIT_MS = 75_000
// How far apart two cars may be and still be told apart by the alignment walk when
// it has to bridge stations that published nothing this round.
const IDENTITY_CAP_MS = 150_000
// Identity across polls: a run and a car this round are the same train when their
// trip positions agree to within this much. Anything wider is a new service.
const IDENTITY_TOL_MS = 170_000
// Cost of pairing two readings whose destinations disagree, in milliseconds of trip
// position: enough that a same-destination train is always preferred, never enough to
// stop a mislabelled short turn from being recognised as the service the board names.
const DEST_PENALTY_MS = 40_000
// How closely a board minute has to match our own projected arrival before that row is
// treated as this train rather than as the train standing in its way.
const SELF_TOL_MS = 90_000
// Clock window inside which two candidates are the same service read at two stations:
// half the line's own headway, clamped to what whole-minute boards can resolve.
const MERGE_CLOCK_MAX_MS = 120_000
const MERGE_CLOCK_MIN_MS = 45_000
// Two rows of one platform further apart than this are two arrivals, not one reading.
const MERGE_SAME_ROW_MS = 5_000
// How far apart two markers may be and still be checked as one train drawn twice (km).
const TWIN_REACH_KM = 0.6
// Rows this close in wall-clock terms came from one board refresh, so they name the
// platform's queue at the same instant. Anything wider is two polls of that platform, and
// a whole-minute row read 20 s later implies an arrival instant up to a minute earlier.
const MERGE_POLL_MS = 8_000
const MERGE_CROSS_POLL_MS = 95_000
// Fitted chain minutes disagree with a board by the model's own error, not by a second train.
const MERGE_CHAIN_ROW_MS = 45_000
// How fast a displayed plan may close on the evidence it disagrees with (s/s), and
// the track speed cap that fraction is further limited by (km/h).
const CATCH_UP = 0.3
const RATE_MAX = 1.35
const SPEED_CAP_KMH = 124
// Trip milliseconds of disagreement smoothed out per second of real time.
const CATCH_SEC = 120_000
// A whole-minute board may overstate how soon a train arrives by this much before
// the picture is allowed to claim it reaches a platform.
const ARRIVE_MARGIN_MS = 60_000
// Arriving this much sooner than the earliest train a fresh board publishes is not
// a rounding error, it is a car that is not on the line.
const DENY_MARGIN_MS = 120_000
// A fresh ttnt=0 row parks a car on that platform for its dwell; the release
// arrives either when a downstream row contradicts it or this long after the minute.
const PLAT_HOLD_MS = 45_000
// Slack on every "may not move backwards" guard, in milliseconds of trip time.
const REVERSE_TOL_MS = 8_000
// How far from the minute a platform publishes the picture still counts that reading as
// describing the train standing on it. Wider than whole-minute rounding, narrower than the
// gap a real held service leaves.
const RELEASE_TOL_MS = 120_000

// The horizon the open feed uses for a service that is physically on the line, in minutes.
const MINT_HORIZON_MIN = 12
// No board evidence at all for this long: the train left service (or the feed
// died) and the picture stops inventing mileage for it.
const BLIND_MAX_MS = 360_000
// A run that has finished its destination hold is dropped this long after `done`.
const FINISH_LINGER_MS = 1_000
// Terminus platform capacity: at most this many trains stand at one terminus,
// oldest first out, and a train is never removed inside its own turn-around.
const TERMINUS_MAX_ARRIVED = 2
export const TERMINAL_MIN_HOLD_SEC = 75
// Edge pinning: live API polls confirm ttnt decrements m -> m-1 at each train's
// own sub-minute threshold; offset aligns the pinned edge to arrival clock.
const EDGE_POLL_MAX_MS = 45_000
const EDGE_MATCH_MS = 75_000
const EDGE_OFFSET_MS = 15_000
const EDGE_CARRY_DRIFT_MS = 55_000

// Sub-minute ttnt transition tracker, immune to seq shifts when the front train
// departs. Keyed by (station, dir, dest, plat, route) and matched by dueAt proximity.
export function createEdgeTracker(model) {
  const prevBuckets = new Map()

  function pin(observations) {
    const grouped = new Map()
    const out = observations.map((o) => ({ ...o }))
    out.forEach((o, idx) => {
      if (o.timeType === "D" || o.source === "+" || !Number.isFinite(o.dueAt) || !Number.isFinite(o.observedAt)) return
      if (!o.dest || o.dest === o.station) return
      const ks = model.km(o.station)
      const kd = model.km(o.dest)
      if (ks == null || kd == null) return
      const dir = o.dir ?? (model.dirOf ? model.dirOf(o.station, o.dest) : (kd > ks ? "DOWN" : "UP"))
      if (!dir) return
      const key = `${o.station}|${dir}|${o.dest}|${o.plat ?? ""}|${o.viaRacecourse ? "R" : ""}`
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
export function visibleRun(run, model = null) {
  const phase = run.pos.phase
  if (phase === "before" || phase === "done") return false
  if (phase === "wait") {
    const origin = run.train.path[0]
    const isTerm = model?.isTerminus ? model.isTerminus(origin) : DEFAULT_TERMINI.has(origin)
    const waitSec = model?.physics?.showWaitTerminusSec ?? SHOW_WAIT_TERMINUS_SEC
    return run.pos.secsToNext <= (isTerm ? waitSec : SHOW_WAIT_SEC)
  }
  return true
}

/* ------------------------------------------------------------------ tracker */

export function createTracker(model) {
  const occWide = createOccupancy(model, { freshMs: EVIDENCE_MS })
  const occFresh = createOccupancy(model, { freshMs: PROHIBIT_MS })
  const occDelayed = createOccupancy(model, { freshMs: DELAYED_PROHIBIT_MS })
  const lanes = occWide.lanes
  const DIRS = ["DOWN", "UP"]

  const speedCapKmh = model.physics?.speedCapKmh ?? SPEED_CAP_KMH
  const mintHorizonMin = model.physics?.mintHorizonMin ?? MINT_HORIZON_MIN
  const blindMaxMs = model.physics?.blindMaxMs ?? BLIND_MAX_MS
  const showWaitTerminusSec = model.physics?.showWaitTerminusSec ?? SHOW_WAIT_TERMINUS_SEC
  const dwellSec = model.physics?.dwellSec ?? DWELL_SEC
  const isTerm = (code) => model.isTerminus ? model.isTerminus(code) : DEFAULT_TERMINI.has(code)
  const termPlatforms = (code) => model.terminusPlatforms ? model.terminusPlatforms(code) : 2
  const dirSign = (dir) => model.dirSign ? model.dirSign(dir) : (dir === "DOWN" ? 1 : -1)
  const progKm = (dir, km) => model.progressKm ? model.progressKm(dir, km) : (dir === "DOWN" ? km : -km)
  const isLinearLine = !model.dag || (model.dag("DOWN").isLinear && model.dag("UP").isLinear)

  let prohibitMs = PROHIBIT_MS
  let nextId = 1
  let runs = []
  let activePickId = null
  const lastHeadway = { UP: null, DOWN: null }
  let roundBoards = null

  // Per-path lane cache (linear lines always hit lanes[dir]).
  const pathLaneCache = new Map()
  let pathLaneRev = -1
  function laneFor(dir, path) {
    if (isLinearLine || !path?.length) return lanes[dir]
    const rev = model.revision()
    if (rev !== pathLaneRev) { pathLaneCache.clear(); pathLaneRev = rev }
    const key = `${dir}|${path.join(",")}`
    let lane = pathLaneCache.get(key)
    if (!lane) {
      const cum = model.cumArrival(path)
      lane = { dir, order: path, cum, index: new Map(path.map((s, i) => [s, i])) }
      pathLaneCache.set(key, lane)
    }
    return lane
  }

  function sameTrackPos(posA, posB) {
    if (isLinearLine || !model.sameTrack) return true
    return model.sameTrack(posA, posB)
  }

  function standoffKmFor(from, to) {
    const hopKm = model.hop(from, to)?.km ?? 1
    return Math.min(APPROACH_STANDOFF_KM, Math.max(0.22, hopKm * 0.40))
  }

  /* --------------------------------------------------------------- geometry */

  // The last platform whose arrival instant the trip position has passed.
  function reachedIdx(cum, el) {
    let i = 0
    while (i + 1 < cum.length && cum[i + 1] * 1000 <= el) i += 1
    return i
  }

  function hopAhead(dir, el, path = null) {
    const lane = path ? laneFor(dir, path) : lanes[dir]
    const i = reachedIdx(lane.cum, el)
    const idx = i + 1
    if (idx >= lane.order.length) return null
    const from = lane.order[i]
    const to = lane.order[idx]
    const km = model.hop(from, to)?.km ?? Math.abs(model.km(to) - model.km(from))
    const runMs = (lane.cum[idx] - lane.cum[idx - 1]) * 1000 - (idx > 1 ? dwellSec * 1000 : 0)
    if (!(km > 0) || !(runMs > 0)) return null
    const peak = model.peakSpeedKmh(from, to) ?? (3_600_000 * km / runMs)
    return { from, to, km, runMs, msPerKm: runMs / km, peakKmh: peak, idx }
  }

  function rateCapFor(dir, el, spanMs = 30_000, path = null) {
    const lane = path ? laneFor(dir, path) : lanes[dir]
    const i0 = reachedIdx(lane.cum, el)
    const i1 = reachedIdx(lane.cum, el + Math.max(0, spanMs) * RATE_MAX)
    let maxPeak = 0
    for (let i = i0; i <= i1 && i + 1 < lane.order.length; i += 1) {
      const from = lane.order[i]
      const to = lane.order[i + 1]
      const km = model.hop(from, to)?.km ?? Math.abs(model.km(to) - model.km(from))
      const runMs = (lane.cum[i + 1] - lane.cum[i]) * 1000 - (i > 0 ? dwellSec * 1000 : 0)
      if (!(km > 0) || !(runMs > 0)) continue
      const peak = model.peakSpeedKmh(from, to) ?? (3_600_000 * km / runMs)
      if (peak > maxPeak) maxPeak = peak
    }
    if (!(maxPeak > 0)) return RATE_MAX
    return Math.max(1, Math.min(RATE_MAX, speedCapKmh / maxPeak))
  }

  function laneKm(dir, el, path = null) {
    if (!Number.isFinite(el)) return 0
    const order = path?.length ? path : lanes[dir].order
    const pos = model.position({ path: order, t0Ms: -Math.max(0, el) - 1 }, 0)
    if (!pos) return 0
    const originKm = model.km(order[0]) ?? 0
    return dirSign(dir) * (pos.km - originKm)
  }

  function elBehindKm(dir, el, wantKm, path = null) {
    const target = laneKm(dir, el, path) - wantKm
    if (target <= 0) return 0
    let lo = 0
    let hi = el
    for (let k = 0; k < 30 && hi - lo > 60; k += 1) {
      const mid = (lo + hi) / 2
      if (laneKm(dir, mid, path) < target) lo = mid
      else hi = mid
    }
    return lo
  }

  function targetIdx(dir, el, path = null) {
    if (!Number.isFinite(el)) return null
    const lane = path ? laneFor(dir, path) : lanes[dir]
    const pos = model.position({ path: lane.order, t0Ms: -el - 1 }, 0)
    if (!pos) return null
    return lane.index.get(pos.to) ?? null
  }

  // Segment conservation as a constraint, not a wish: the fresh adjacent boards prove an
  // integer number of trains inside each hop (plus the one-car slack a platform departure
  // between two polls allows), so the picture may not put another car into a hop that is
  // already full. A hop the boards cannot settle imposes no cap, because nothing has been
  // proven either way; a hop measured across a station with no board this round allows one
  // more, because the missing board is the reason the count is short.
  function spanCaps(spansFresh, dir) {
    const caps = new Map()
    for (const span of spansFresh) {
      if (span.dir !== dir) continue
      if (span.proven == null || span.ambiguous) continue
      const key = isLinearLine ? span.i : `${span.lo}>${span.hi}`
      caps.set(key, span.proven + span.slack + (span.bridged > 0 ? 1 : 0))
    }
    return caps
  }

  function intervalTop(lane, rows, ms) {
    const last = rows[rows.length - 1]
    if (!last) return Infinity
    return lane.cum[last.at] * 1000 + Math.max(last.at > 0 ? dwellSec * 1000 : 0, ms - last.dueMs)
  }

  /* -------------------------------------------------------------- projection */

  function elAt(run, ms) {
    if (!Number.isFinite(run.into) || !Number.isFinite(run.planAt)) return null
    const delta = Math.max(0, ms - run.planAt)
    let cap = Math.max(run.into, Number.isFinite(run.up) ? run.up : Infinity)
    if (Number.isFinite(run.obsEl)) cap = Math.min(cap, run.obsEl + delta)
    return Math.min(run.into + delta * (run.rate ?? 1), cap)
  }

  function platformPublishes(run, station, el, ms) {
    const lane = laneFor(run.dir, run.path)
    const board = roundBoards?.get(station)
    if (!board || Math.abs(ms - board.observedAt) > prohibitMs) return true
    const idx = lane.index.get(station)
    if (idx == null) return true
    const announced = ms - (el - lane.cum[idx] * 1000)
    return (board.rows ?? []).some((r) => r.dir === run.dir && r.dest === run.dest &&
      Math.abs(r.dueMs - announced) <= SELF_TOL_MS)
  }

  function place(run, ms) {
    if (run._at === ms) return run._pos
    const el = elAt(run, ms)
    if (!Number.isFinite(el) || (run.path?.length ?? 0) < 2) return null
    let pos = model.position({ path: run.path, t0Ms: ms - el - 1 }, ms)
    if (pos && givesGround(run, pos)) pos = holdAtGround(run, pos)
    else if (pos && exceedsSpeed(run, pos, ms)) pos = capForwardGround(run, pos, ms)
    if (pos && pos.phase === "run" && !isTerm(pos.to) && pos.to !== run.dest) {
      const board = roundBoards?.get(pos.to)
      if (board && Math.abs(ms - board.observedAt) <= prohibitMs) {
        const dirRows = (board.rows ?? []).filter((r) => r.dir === run.dir &&
          (!run.viaRacecourse || r.viaRacecourse || pos.to !== "UNI" && pos.to !== "SHT"))
        if (dirRows.length && Math.min(...dirRows.map((r) => r.ttnt ?? 0)) >= 2) {
          const standoffKm = standoffKmFor(pos.from, pos.to)
          const toKm = model.km(pos.to)
          const fromKm = model.km(pos.from)
          const sign = dirSign(run.dir)
          const distTo = sign * (toKm - pos.km)
          if (distTo >= 0 && distTo < standoffKm) {
            const clampedKm = sign > 0
              ? Math.max(fromKm + 1e-4, toKm - standoffKm)
              : Math.min(fromKm - 1e-4, toKm + standoffKm)
            const safeKm = Number.isFinite(run.prevRenderedKm) && run.prevRenderedDir === run.dir
              ? (sign > 0 ? Math.max(run.prevRenderedKm, clampedKm) : Math.min(run.prevRenderedKm, clampedKm))
              : clampedKm
            pos = { ...pos, km: safeKm }
          }
        }
      }
    }
    if (pos && pos.phase === "dwell" && pos.from !== run.dest &&
        !platformPublishes(run, pos.from, el, ms)) {
      const lane = laneFor(run.dir, run.path)
      const g = hopAhead(run.dir, el, run.path)
      if (g) {
        pos = {
          ...pos,
          phase: "run",
          from: g.from,
          to: g.to,
          km: pos.km,
          secsToNext: Math.max(1, (lane.cum[g.idx] * 1000 - el) / 1000),
        }
      }
    }
    run._at = ms
    run._el = el
    run._pos = pos
    return pos
  }

  function givesGround(run, pos) {
    const last = run.prevRenderedKm
    if (!Number.isFinite(last) || run.prevRenderedDir !== run.dir) return false
    return dirSign(run.dir) * (pos.km - last) < -1e-6
  }

  function exceedsSpeed(run, pos, ms) {
    const last = run.prevRenderedKm
    const lastAt = run.prevRenderedAt
    if (!Number.isFinite(last) || !Number.isFinite(lastAt) || run.prevRenderedDir !== run.dir) return false
    const dtSec = (ms - lastAt) / 1000
    if (!(dtSec > 0) || dtSec > 120) return false
    const dKm = dirSign(run.dir) * (pos.km - last)
    return dKm > (speedCapKmh / 3600) * dtSec + 1e-6
  }

  function capForwardGround(run, pos, ms) {
    const dtSec = (ms - run.prevRenderedAt) / 1000
    const step = (speedCapKmh / 3600) * dtSec
    const targetKm = run.prevRenderedKm + dirSign(run.dir) * step
    return groundAt(run.dir, targetKm, run.path) ?? { ...pos, km: targetKm }
  }

  function holdAtGround(run, pos) {
    const held = groundAt(run.dir, run.prevRenderedKm, run.path)
    return held ?? pos
  }

  function groundAt(dir, km, path = null) {
    const order = path?.length ? path : lanes[dir].order
    for (let i = 1; i < order.length; i += 1) {
      const a = model.km(order[i - 1])
      const b = model.km(order[i])
      if (a == null || b == null) continue
      const lo = Math.min(a, b)
      const hi = Math.max(a, b)
      if (!(km > lo + 1e-9 && km < hi - 1e-9)) continue
      const from = order[i - 1]
      const to = order[i]
      const secs = model.runSec(from, to)
      if (!(secs > 0)) return null
      const f = (km - a) / (b - a)
      const distM = (model.hop(from, to)?.km ?? Math.abs(b - a)) * 1000
      const p = model.profile(f, distM, secs)
      return {
        km, from, to, phase: "run",
        secsToNext: (1 - f) * secs, speedKmh: p.speed * 3.6, arrivedSec: 0,
      }
    }
    return null
  }

  function projection(lane, row, ms) {
    return ms - clockOfRow(lane, row)
  }

  // Trip milliseconds a row history says the car has covered at `ms`: the middle state of
  // every platform that names it. Rows of one train disagree by whole-minute rounding and
  // the running-time model's hop error, both symmetric, so the middle is the unbiased read.
  // The furthest row is still what the picture may claim — it is the bound `intoMaxMs`
  // carries — but aiming at it every round leans the whole line downstream.
  function medianProjection(lane, rows, ms) {
    if (!rows.length) return null
    const els = rows.map((r) => projection(lane, r, ms)).sort((a, b) => a - b)
    const mid = (els.length - 1) / 2
    const lo = Math.floor(mid)
    return lo === mid ? els[lo] : (els[lo] + els[lo + 1]) / 2
  }

  // The furthest any single row places the car. This is not an estimate of where the train
  // is, it is what one platform has actually proven: a train that a downstream board puts
  // past a platform has left that platform, whatever the upstream reading of the same
  // minute says. Release tests use it; the position aim does not.
  function maxProjection(lane, rows, ms) {
    if (!rows.length) return null
    let best = -Infinity
    for (const r of rows) best = Math.max(best, projection(lane, r, ms))
    return best
  }

  // The car's line clock, read the way a queue is read: every platform that names this
  // train states the same origin crossing, and the states differ by whole-minute rounding
  // plus the running-time model's own hop error. The middle state is the estimate; the
  // furthest one is not, and taking it would lean the whole picture downstream by a
  // couple of minutes on a train the boards list at ten platforms — which is precisely a
  // marker drawn inside a section the differentials prove empty.
  // The nearest platform that announced this train is where it is: that row states the
  // arrival instant at a platform the train has not yet left, and the span convention puts
  // a car in the hop it arrives by. Rows further down the line state the same train only by
  // carrying it across hops whose modelled time is not exact, so their spread grows with
  // distance and their bias is the model's, not the boards'. They belong to the release test
  // (a downstream platform that reads the train past a platform proves it left) and to the
  // proven interval top, never to the aim.
  function nearProjection(lane, rows, ms) {
    let best = null
    for (const r of rows) {
      if (r.origin) continue
      if (best == null || (r.ttnt ?? 0) < (best.ttnt ?? 0)) best = r
    }
    if (!best) return medianProjection(lane, rows, ms)
    return projection(lane, best, ms)
  }

  // The aim is what the nearest platform the boards still read this service on says about it,
  // which is the only placement the open feed states without a model assumption behind it.
  function aimProjection(lane, rows, ms) {
    return nearProjection(lane, rows, ms)
  }

  function carPosition(car, ms) {
    return aimProjection(laneFor(car.dir, car.path), car.rows, ms)
  }

  /* ------------------------------------------------------------ observation */

  function listedAt(rowsFresh, station, dir, dest) {
    const board = rowsFresh.get(station)
    if (!board) return null
    return (board.rows ?? []).filter((r) => r.dir === dir && r.dest === dest)
  }

  function rivalsAt(rowsFresh, lane, i, dir, run, projArr) {
    const board = rowsFresh.get(lane.order[i])
    if (!board) return null
    const rows = (board.rows ?? []).filter((r) => r.dir === dir && Number.isFinite(r.dueMs) &&
      !(r.dest === run.dest && Math.abs(r.dueMs - projArr) <= SELF_TOL_MS))
    return rows.length ? rows : null
  }

  function chainCars(fallback, ms, rowsFresh) {
    const out = { DOWN: [], UP: [] }
    for (const chain of fallback ?? []) {
      const path = chain.path ?? []
      if (path.length < 2) continue
      const dir = directionOf(path, model)
      const lane = isLinearLine ? lanes[dir] : laneFor(dir, path)
      const destIdx = lane.index.get(chain.dest)
      if (destIdx == null) continue
      const viaRac = Boolean(path.includes("RAC") || (chain.obs ?? []).some((o) => o.viaRacecourse))
      const rows = []
      const seen = new Set()
      for (const o of chain.obs ?? []) {
        const i = lane.index.get(o.station)
        if (i == null || i > destIdx || seen.has(i)) continue
        const observedAt = Number.isFinite(o.observedAt) ? o.observedAt : ms
        if (ms - observedAt > blindMaxMs) continue
        const dueMs = model.boardDueMs({ ...o, observedAt })
        if (!Number.isFinite(dueMs)) continue
        const listed = listedAt(rowsFresh, o.station, dir, o.dest ?? chain.dest)
        if (listed?.length && !listed.some((r) => Math.abs(r.dueMs - dueMs) <= 90_000)) continue
        seen.add(i)
        rows.push({
          station: o.station, dest: o.dest ?? chain.dest, dir, ttnt: o.ttnt, origin: "chain",
          plat: o.plat ?? chain.plat ?? "", timeType: o.timeType ?? "A", source: o.source,
          delay: o.delay, viaRacecourse: Boolean(o.viaRacecourse || viaRac),
          dueAt: o.dueAt, observedAt, pinnedDueAt: o.pinnedDueAt, dueMs, at: i,
        })
      }
      if (!rows.length) continue
      rows.sort((a, b) => a.at - b.at)
      const last = rows[rows.length - 1]
      const carPath = isLinearLine ? lane.order.slice(0, destIdx + 1) : path.slice(0, destIdx + 1)
      const offsetMs = (model.routeOffsetSec?.(dir, carPath) ?? 0) * 1000
      const intoMs = carPosition({ dir, path: carPath, rows }, ms)
      out[dir].push({
        dir, dest: last.dest, destIdx, path: carPath, routeOffsetMs: offsetMs, viaRacecourse: viaRac,
        rows, readings: rows.length, unseen: 0,
        intoMs, trunkIntoMs: intoMs + offsetMs,
        intoMaxMs: intervalTop(lane, rows, ms),
        loIdx: null, hiIdx: last.at,
        loStation: null, hiStation: last.station,
        lastRow: last, lastStation: last.station, firstStation: rows[0].station,
        destsSeen: [last.dest], chain: true,
        plat: chain.plat ?? last.plat, delay: last.delay,
      })
    }
    return out
  }

  function mergeCars(dir, wide, chained, ms, rowsFresh) {
    const cars = wide.map((car) => ({
      ...car, dir, chain: false, plat: car.lastRow?.plat ?? "", delay: car.lastRow?.delay,
      intoMs: carPosition(car, ms),
    }))
    if (!chained.length) return cars
    const clocks = new Map()
    for (const car of [...cars, ...chained]) {
      const l = laneFor(car.dir, car.path)
      const per = new Map()
      for (const r of car.rows ?? []) per.set(r.station, clockOfRow(l, r) - (car.routeOffsetMs ?? 0))
      clocks.set(car, per)
    }
    const pairs = monotoneMatch(cars, chained, (car, ch) => {
      if (!isLinearLine && Boolean(car.viaRacecourse) !== Boolean(ch.viaRacecourse) &&
          ((car.path?.includes("RAC") || ch.path?.includes("RAC")))) return null
      if (!isLinearLine && !sameTrackPos(
        { from: car.firstStation ?? car.lastStation, to: car.lastStation ?? car.dest },
        { from: ch.firstStation ?? ch.lastStation, to: ch.lastStation ?? ch.dest },
      )) return null
      const a = clocks.get(car)
      const b = clocks.get(ch)
      let d = null
      for (const [sta, t] of a) {
        if (!b.has(sta)) continue
        const e = Math.abs(t - b.get(sta))
        d = d == null ? e : Math.max(d, e)
      }
      if (d == null) d = Math.abs((car.intoMs + (car.routeOffsetMs ?? 0)) - (ch.intoMs + (ch.routeOffsetMs ?? 0)))
      if (car.dest !== ch.dest) d += DEST_PENALTY_MS
      return d <= IDENTITY_TOL_MS + DEST_PENALTY_MS ? d : null
    })
    const hit = new Map(pairs.map(([i, j]) => [i, chained[j]]))
    const used = new Set(pairs.map(([, j]) => j))
    const out = cars.map((car, i) => {
      const ch = hit.get(i)
      if (!ch) return car
      const lane = laneFor(dir, car.path)
      const have = new Set(car.rows.map((r) => r.station))
      const extra = ch.rows.filter((r) => !have.has(r.station) && lane.index.has(r.station))
        .map((r) => ({ ...r, at: lane.index.get(r.station) }))
      if (!extra.length) return car
      const rows = [...car.rows, ...extra].sort((a, b) => a.at - b.at)
      const intoMs = carPosition({ dir, path: car.path, rows }, ms)
      return {
        ...car, rows, readings: rows.length, lastRow: rows[rows.length - 1], hiIdx: rows[rows.length - 1].at,
        intoMs, trunkIntoMs: intoMs + (car.routeOffsetMs ?? 0),
        intoMaxMs: intervalTop(lane, rows, ms),
      }
    })
    for (let j = 0; j < chained.length; j += 1) {
      if (used.has(j)) continue
      if (chained[j].rows.every((r) => rowsFresh.has(r.station))) continue
      out.push(chained[j])
    }
    return out.sort((a, b) => (b.trunkIntoMs ?? b.intoMs) - (a.trunkIntoMs ?? a.intoMs))
  }

  function dedupeCars(dir, list, ms, hw) {
    const headway = hw(dir)
    const allowed = Number.isFinite(headway) && headway > 0
      ? Math.min(MERGE_CLOCK_MAX_MS, Math.max(MERGE_CLOCK_MIN_MS, headway * 500))
      : MERGE_CLOCK_MAX_MS
    const byStation = (car) => new Map((car.rows ?? []).map((r) => [r.station, r]))
    const twoServices = (a, b) => {
      if (!isLinearLine && Boolean(a.viaRacecourse) !== Boolean(b.viaRacecourse) &&
          (a.path?.includes("RAC") || b.path?.includes("RAC"))) return true
      if (!isLinearLine && !sameTrackPos(
        { from: a.firstStation ?? a.lastStation, to: a.lastStation ?? a.dest },
        { from: b.firstStation ?? b.lastStation, to: b.lastStation ?? b.dest },
      )) return true
      const ra = byStation(a)
      const rb = byStation(b)
      for (const [sta, x] of ra) {
        const y = rb.get(sta)
        if (!y) continue
        const sameRefresh = Math.abs(x.observedAt - y.observedAt) <= MERGE_POLL_MS
        const limit = sameRefresh ? MERGE_SAME_ROW_MS : MERGE_CROSS_POLL_MS
        if (Math.abs(x.dueMs - y.dueMs) > limit) return true
      }
      return false
    }
    const out = []
    for (const car of [...list].sort((a, b) => (b.trunkIntoMs ?? b.intoMs) - (a.trunkIntoMs ?? a.intoMs))) {
      const twin = out.find((o) =>
        Math.abs((o.trunkIntoMs ?? o.intoMs) - (car.trunkIntoMs ?? car.intoMs)) <= allowed && !twoServices(o, car))
      if (!twin) {
        out.push(car)
        continue
      }
      const keep = (twin.rows?.length ?? 0) >= (car.rows?.length ?? 0) ? twin : car
      const drop = keep === twin ? car : twin
      const lane = laneFor(dir, keep.path)
      const seen = new Set((keep.rows ?? []).map((r) => r.station))
      for (const r of drop.rows ?? []) {
        if (!seen.has(r.station) && lane.index.has(r.station)) {
          keep.rows.push({ ...r, at: lane.index.get(r.station) })
        }
      }
      keep.rows.sort((a, b) => a.at - b.at)
      const last = keep.rows[keep.rows.length - 1]
      keep.readings = keep.rows.length
      keep.hiIdx = last.at
      keep.lastRow = last
      keep.lastStation = last.station
      keep.hiStation = last.station
      keep.lastAt = last.at
      keep.intoMaxMs = Math.max(keep.intoMaxMs ?? -Infinity, intervalTop(lane, keep.rows, ms))
      keep.intoMs = carPosition({ dir, path: keep.path, rows: keep.rows }, ms)
      keep.trunkIntoMs = keep.intoMs + (keep.routeOffsetMs ?? 0)
      if (keep.loIdx == null) { keep.loIdx = drop.loIdx; keep.loStation = drop.loStation }
      keep.destsSeen = [...new Set([...(keep.destsSeen ?? []), ...(drop.destsSeen ?? [])])]
      keep.unseen = Math.min(keep.unseen ?? 0, drop.unseen ?? 0)
      if (drop.chain && !keep.chain) keep.chain = true
      const at = out.indexOf(drop)
      if (at >= 0) out.splice(at, 1)
      if (!out.includes(keep)) out.push(keep)
    }
    return out.sort((a, b) => (b.trunkIntoMs ?? b.intoMs) - (a.trunkIntoMs ?? a.intoMs))
  }

  /* ------------------------------------------------------------- constraints */

  // Every ceiling this round's boards impose on one run, plus the verdict that the
  // boards contradict the run's presence outright. `obs` is the furthest trip position
  // the run's own surviving rows imply; `null` means no evidence this round, which
  // coasts on its own clock instead of being pinned to a board that has gone stale.
  function limits(run, car, disp, ms, rowsFresh, spansFresh, fresh, space) {
    const bind = (v) => (fresh ? v : Math.max(v, disp))
    const dir = run.dir
    const lane = laneFor(dir, run.path)
    const cum = lane.cum
    const rows = car?.rows ?? []
    let obs = aimProjection(lane, rows, ms)
    const gone = maxProjection(lane, rows, ms) ?? disp
    const freshHere = new Set(rows.filter((r) => !r.origin && Math.abs(ms - r.observedAt) <= prohibitMs).map((r) => r.at))
    const here = targetIdx(dir, Math.max(disp, gone), run.path)
    const front = Math.max(here ?? 0, car?.loIdx ?? 0)
    let ceil = Infinity
    let voids = false

    // 1. Platform holds from fresh rows.
    const firstOrigin = run.path[0]
    const firstHopNext = run.path[1]
    const firstHopProven = spansFresh.some((s) => s.dir === dir &&
      (isLinearLine ? s.i === 1 : (s.lo === firstOrigin && s.hi === firstHopNext)) && (s.proven ?? 0) >= 1)
    const isTwoStation = run.path.length === 2
    for (const r of rows) {
      if (Math.abs(ms - r.observedAt) > prohibitMs) continue
      if (r.at === 0 && !r.origin) {
        const board = rowsFresh.get(r.station)
        if (board && board.observedAt > r.observedAt &&
            !board.rows.some((x) => x.dir === dir && x.dest === r.dest &&
              Math.abs(x.dueMs - r.dueMs) <= SELF_TOL_MS)) continue
        if ((r.ttnt ?? 1) >= 1) {
          ceil = Math.min(ceil, bind(-1_000))
        } else if (ms - Math.max(r.dueMs, r.observedAt) <= PLAT_HOLD_MS &&
                   gone <= cum[1] * 1000) {
          if (firstHopProven || (isTwoStation && ms >= r.dueMs)) {
            ceil = Math.min(ceil, bind(10_000))
            if (obs == null || obs < 5_000) obs = 5_000
          } else {
            ceil = Math.min(ceil, bind(-500))
          }
        }
        continue
      }
      if ((r.ttnt ?? 1) !== 0 || r.at === 0) continue
      const cap = cum[r.at] * 1000 + (r.timeType === "D" ? dwellSec * 1000 : 0)
      if (ms - Math.max(r.dueMs, r.observedAt) > PLAT_HOLD_MS) continue
      const board = rowsFresh.get(r.station)
      if (board && board.observedAt > r.observedAt &&
          !board.rows.some((x) => x.dir === dir && x.dest === r.dest &&
            Math.abs(x.dueMs - r.dueMs) <= SELF_TOL_MS)) continue
      if (gone > cap + dwellSec * 1000) continue
      if (disp - cap > PLAT_HOLD_MS) {
        voids = true
        continue
      }
      ceil = Math.min(ceil, bind(cap))
    }

    // 2. Empty sections proven by adjacent fresh boards.
    for (const span of spansFresh) {
      if (span.dir !== dir || span.proven !== 0 || span.slack > 0) continue
      const hiIdx = lane.index.get(span.hi)
      if (hiIdx == null || hiIdx > run.destIdx) continue
      if (!isLinearLine && span.viaRac != null && Boolean(run.viaRacecourse) !== Boolean(span.viaRac)) continue
      if (!isLinearLine && span.reachableDests && !span.reachableDests.includes(run.dest)) continue
      if (hiIdx <= front || freshHere.has(hiIdx)) continue
      if (car?.loIdx != null && car.loIdx >= hiIdx) continue
      const loIdx = isLinearLine ? span.j : (span.loStations?.length === 1 ? lane.index.get(span.loStations[0]) : hiIdx - 1)
      if (loIdx == null || loIdx < 0) continue
      const entry = cum[loIdx] * 1000 + (loIdx > 0 ? dwellSec * 1000 : 0)
      if (disp >= cum[hiIdx] * 1000 - REVERSE_TOL_MS) continue
      if (disp - entry > PLAT_HOLD_MS) {
        voids = true
        continue
      }
      ceil = Math.min(ceil, bind(entry))
    }

    // 3. Fresh station queue ahead this car is not part of.
    let queueDeny = -1
    const standing = rows.some((r) => !r.origin && (r.ttnt ?? 1) <= 1 &&
      Math.abs(ms - r.observedAt) <= prohibitMs && disp <= cum[r.at] * 1000 + 1)
    for (let i = front; i < run.destIdx; i += 1) {
      if (freshHere.has(i)) continue
      const aheadNow = Math.max(disp, gone)
      const projArr = ms + (cum[i] * 1000 - aheadNow)
      const rivals = rivalsAt(rowsFresh, lane, i, dir, run, projArr)
      if (!rivals) continue
      const first = Math.min(...rivals.map((r) => r.dueMs))
      const short = Math.max(0, first + ARRIVE_MARGIN_MS - ms)
      const hold = cum[i] * 1000 - short
      const behind = reachedIdx(cum, hold)
      const mouth = behind == null ? hold : cum[behind] * 1000 + (behind > 0 ? dwellSec * 1000 : 0) + 1
      ceil = Math.min(ceil, bind(Math.max(hold, mouth)))
      if (projArr < first - DENY_MARGIN_MS) { queueDeny = i; break }
    }
    if (queueDeny >= 0) {
      run.denyRounds = (run.denyRounds ?? 0) + 1
      if (standing) run.denyRounds = 0
      else if (fresh || (run.denyIdx === queueDeny && run.denyRounds >= 2)) { voids = true }
    } else {
      run.denyRounds = 0
    }
    run.denyIdx = queueDeny

    // 3b. Visual approach stand-off for upcoming intermediate stations.
    let standoffCap = null
    const startApproach = targetIdx(dir, Math.max(0, disp), run.path) ?? 1
    for (let i = Math.max(1, startApproach); i < run.destIdx; i += 1) {
      if (cum[i] * 1000 > disp + 90_000 && i > startApproach) break
      const st = lane.order[i]
      if (isTerm(st) || disp >= cum[i] * 1000) continue
      const board = rowsFresh.get(st)
      if (!board) continue
      const dirRows = (board.rows ?? []).filter((r) => r.dir === dir &&
        (!run.viaRacecourse || r.viaRacecourse || st !== "UNI" && st !== "SHT"))
      if (!dirRows.length) continue
      const nearest = Math.min(...dirRows.map((r) => r.ttnt ?? 0))
      if (nearest >= 2) {
        const skm = standoffKmFor(lane.order[i - 1], st)
        const standoffEl = elBehindKm(dir, cum[i] * 1000, skm, run.path)
        const mouth = cum[i - 1] * 1000 + (i - 1 > 0 ? dwellSec * 1000 : 0) + 1
        const cap = bind(Math.max(mouth, standoffEl))
        standoffCap = standoffCap == null ? cap : Math.min(standoffCap, cap)
        ceil = Math.min(ceil, cap)
      }
    }

    // 4. Car's own proven interval.
    if (car && Number.isFinite(car.intoMaxMs)) {
      ceil = Math.min(ceil, bind(car.intoMaxMs))
    }
    {
      const dtMs = Math.max(0, ms - (run.planAt ?? ms))
      const reach = (obs ?? disp) + dtMs * rateCapFor(dir, Math.max(0, disp), 30_000, run.path)
      const i = reachedIdx(cum, disp)
      for (const j of [i, targetIdx(dir, reach, run.path) ?? i + 1]) {
        if (j < 1 || j >= run.destIdx) continue
        const end = cum[j] * 1000 + dwellSec * 1000 + 1000
        if (Math.max(reach, disp) >= cum[j] * 1000 && !(obs != null && obs >= end)) {
          const board = rowsFresh.get(lane.order[j])
          const announced = (car?.rows ?? []).some((r) => r.at === j && !r.origin && (r.ttnt ?? 1) <= 1 &&
            Math.abs(ms - r.observedAt) <= prohibitMs)
          const ref = Math.max(obs ?? 0, disp)
          const listed = board
            ? (board.rows ?? []).some((r) => r.dir === dir && r.dest === run.dest &&
              Math.abs(r.dueMs - (ms + Math.max(0, cum[j] * 1000 - ref))) <= RELEASE_TOL_MS)
            : announced
          if (!listed) obs = Math.max(obs ?? 0, Math.min(end, ceil))
        }
      }
    }
    // 4b. Safe spacing behind leader.
    if (Number.isFinite(space)) {
      const v = bind(space)
      if (v < ceil) ceil = v
    }
    let release = null
    {
      const i = reachedIdx(cum, disp)
      if (i >= 1 && i === run.destIdx - 1) {
        const end = cum[i] * 1000 + dwellSec * 1000 + 2
        if (disp < end) {
          const board = rowsFresh.get(lane.order[i])
          if (board && !(board.rows ?? []).some((r) => r.dir === dir && r.dest === run.dest &&
            Math.abs(r.dueMs - (ms + (cum[i] * 1000 - disp))) <= RELEASE_TOL_MS)) release = end
        }
      }
    }
    if (car?.loIdx === 0) {
      if (obs == null || obs < 1) obs = 1
      if (ceil < 1 && (!Number.isFinite(space) || space >= 1)) ceil = 1
    } else if (car?.loIdx != null && car.loIdx >= 1) {
      const cleared = cum[car.loIdx] * 1000 + dwellSec * 1000 + 1000
      if (cleared > ceil) ceil = cleared
    }
    return { ceil, obs, voids, front, release }
  }

  // The end of the dwell window the position `el` is standing inside, or null when the train
  // is running between platforms.
  function parkedDwellEnd(dir, el, path = null) {
    const cum = laneFor(dir, path).cum
    const i = reachedIdx(cum, el)
    if (i < 1 || i >= cum.length) return null
    const end = cum[i] * 1000 + dwellSec * 1000
    return el <= end ? end : null
  }

  function commit(run, ms, disp, obs, ceil, fresh, car = null) {
    let room = disp + (fresh ? 0 : Math.max(0, ms - (run.planAt ?? ms)) * rateCapFor(run.dir, Math.max(0, disp), 30_000, run.path))
    const dwellEnd = parkedDwellEnd(run.dir, disp, run.path)
    if (dwellEnd != null) {
      room = Math.max(room, dwellEnd + Math.max(0, ms - (run.planAt ?? ms)) * rateCapFor(run.dir, dwellEnd, 30_000, run.path))
    } else if (disp < 0) {
      const heldRow = car ? originBoardRow(car, ms) : null
      if (!heldRow || (heldRow.ttnt ?? 0) <= 0) room = Math.max(room, 1_000)
    }
    const want = Math.min(obs ?? disp, Math.min(ceil, room))
    const minFresh = run.path?.[0] && isTerm(run.path[0]) ? -showWaitTerminusSec * 1000 : 0
    const into = fresh ? Math.max(minFresh, want) : Math.max(disp, want)
    const gap = Number.isFinite(obs) ? obs - into : 0
    run.into = into
    run.planAt = ms
    run.rate = Number.isFinite(obs)
      ? Math.max(0, Math.min(rateCapFor(run.dir, Math.max(0, into), 30_000, run.path), 1 + gap / CATCH_SEC))
      : 1
    run.up = Math.max(into, ceil)
    run.obsEl = Number.isFinite(obs)
      ? Math.max(into, obs)
      : Number.isFinite(run.obsEl) ? Math.max(into, run.obsEl + Math.max(0, ms - (run.planAt ?? ms))) : into
    run._at = null
  }

  /* ----------------------------------------------------------------- update */

  function update({ fallback, headwayOf, boards = [], pickId = undefined }, ms) {
    if (!Number.isFinite(ms)) return runs
    if (pickId !== undefined) activePickId = pickId ?? null
    const hw = (dir) => {
      const live = headwayOf?.(dir) ?? lastHeadway[dir]
      return Number.isFinite(live) && live > 0 ? live : null
    }
    for (const dir of DIRS) if (hw(dir)) lastHeadway[dir] = hw(dir)

    // Relax prohibition window when the feed explicitly flags isdelay="Y".
    const lineDelayed = boards.some((b) => (b?.trains ?? []).some((t) => t?.delay === true))
    prohibitMs = lineDelayed ? DELAYED_PROHIBIT_MS : PROHIBIT_MS
    const occP = lineDelayed ? occDelayed : occFresh

    const wide = occWide.tracks(boards, ms, IDENTITY_CAP_MS)
    const rowsFresh = occP.rowsByStation(boards, ms)
    roundBoards = rowsFresh
    const spansFresh = occP.spans(boards, ms)
    const chained = chainCars(fallback, ms, rowsFresh)
    const merged = {
      DOWN: mergeCars("DOWN", wide.DOWN, chained.DOWN, ms, rowsFresh),
      UP: mergeCars("UP", wide.UP, chained.UP, ms, rowsFresh),
    }
    const cars = {
      DOWN: dedupeCars("DOWN", merged.DOWN, ms, hw),
      UP: dedupeCars("UP", merged.UP, ms, hw),
    }

    const next = []
    for (const dir of DIRS) next.push(...step(dir, cars[dir], ms, rowsFresh, spansFresh, hw))

    const population = next.filter(Boolean)
    applySpacing(population, ms)
    applyLate(population, ms, hw)
    turnaroundTermini(population, ms, activePickId)
    applyTerminusCapacity(population, ms, activePickId)
    runs = population
    return runs
  }

  function step(dir, carList, ms, rowsFresh, spansFresh, hw) {
    const old = runs
      .filter((run) => run.dir === dir)
      .sort((a, b) => ((elAt(b, ms) ?? -Infinity) + (b.routeOffsetMs ?? 0)) - ((elAt(a, ms) ?? -Infinity) + (a.routeOffsetMs ?? 0)))
    const pairs = monotoneMatch(old, carList, (run, car) => {
      const el = elAt(run, ms)
      if (!Number.isFinite(el)) return null
      if (!isLinearLine && Boolean(run.viaRacecourse) !== Boolean(car.viaRacecourse) &&
          (run.path?.includes("RAC") || car.path?.includes("RAC"))) return null
      if (!isLinearLine && !sameTrackPos(
        run.pos ?? { from: run.path[0], to: run.dest },
        { from: car.firstStation ?? car.lastStation, to: car.lastStation ?? car.dest },
      )) return null
      if (!isLinearLine && run.path[0] !== car.path[0] &&
          model.branchOf && model.branchOf(run.pos?.from ?? run.path[0]) !== "trunk") return null
      const originRow = originBoardRow(car, ms)
      if (originRow && (originRow.ttnt ?? 0) >= 1 && el > 30_000 &&
          (isLinearLine || originRow.station === run.path[0])) return null
      const lane = laneFor(run.dir, run.path)
      let d = Infinity
      for (const r of car.rows ?? []) {
        if (!lane.index.has(r.station)) continue
        d = Math.min(d, Math.abs(el - projection(lane, r, ms)))
      }
      if (!Number.isFinite(d)) {
        if (car.routeOffsetMs != null && run.routeOffsetMs != null) {
          d = Math.abs((el + run.routeOffsetMs) - (car.intoMs + car.routeOffsetMs))
        } else return null
      }
      let need = IDENTITY_TOL_MS
      if (car.dest !== run.dest && !(car.destsSeen ?? []).includes(run.dest)) {
        d += DEST_PENALTY_MS
        need += DEST_PENALTY_MS
      }
      return d <= need ? d : null
    })
    const carOf = new Map(pairs.map(([i, j]) => [old[i].id, carList[j]]))

    const matched = new Set(pairs.map(([, j]) => j))
    const kept = []

    let leaderInfo = null
    for (const run of [...old].sort((a, b) => ((elAt(b, ms) ?? -Infinity) + (b.routeOffsetMs ?? 0)) - ((elAt(a, ms) ?? -Infinity) + (a.routeOffsetMs ?? 0)))) {
      const car = carOf.get(run.id) ?? null
      let disp = elAt(run, ms)
      if (!Number.isFinite(disp)) continue
      const rLane = laneFor(dir, run.path)
      const destEl = rLane.cum[run.destIdx] * 1000
      let space = Infinity
      if (leaderInfo && leaderInfo.el < leaderInfo.destEl && sameTrackPos(run.pos, leaderInfo.pos)) {
        const shiftedLead = leaderInfo.el - leaderInfo.offsetMs + (run.routeOffsetMs ?? 0)
        space = disp <= 0 && laneKm(dir, shiftedLead, run.path) <= SAFE_SPACING_KM
          ? -500
          : elBehindKm(dir, shiftedLead, SAFE_SPACING_KM, run.path)
      }
      if (run.finishAt != null && ms - run.finishAt > FINISH_LINGER_MS) continue
      const state = carry(run, car, ms)
      let releasedTwoSta = false
      if (!car && state.path.length === 2 && disp <= 0 &&
          (run.lastOriginTtnt ?? 99) <= 1 && ms - run.seenAt <= 75_000) {
        // DRL 2-station closed loop: origin jumped after ttnt=0/1; coast smoothly across the single hop.
        disp = Math.max(1_000, ms - (run.lastOriginDueMs ?? ms))
        state.into = disp
        state.coasting = 0
        releasedTwoSta = true
      }
      if (!car && !releasedTwoSta) {
        const onFinalHop = disp > 0 && reachedIdx(rLane.cum, disp) >= state.path.length - 2
        const finalHopMs = state.path.length >= 2
          ? (rLane.cum.at(-1) - rLane.cum.at(-2)) * 1000
          : 0
        const maxBlind = onFinalHop ? Math.max(blindMaxMs, finalHopMs + TERMINAL_HOLD_SEC * 1000) : blindMaxMs
        if (onFinalHop) {
          if (ms - run.seenAt > maxBlind) continue
        } else if (state.unseen >= 2 || ms - run.seenAt > blindMaxMs) {
          continue
        }
      }
      const { ceil, obs, voids, front, release } = limits(state, car, disp, ms, rowsFresh, spansFresh, false, space)
      if (voids && !(car && platformPublishing(car, ms))) continue
      state.lastIdx = front
      const bounded = release != null && Number.isFinite(space) ? Math.min(release, space) : release
      commit(state, ms, Math.max(disp, bounded ?? -Infinity), obs, ceil, false, car)
      if (!leaderInfo || (state.into + (state.routeOffsetMs ?? 0)) > (leaderInfo.el + leaderInfo.offsetMs)) {
        leaderInfo = { el: state.into, destEl, offsetMs: state.routeOffsetMs ?? 0, pos: state.pos }
      }
      if (advance(state, ms, car)) kept.push(state)
    }

    const caps = spanCaps(spansFresh, dir)
    const claim = new Map()
    const seated = []
    const seatKey = (run, idx) => (isLinearLine ? idx : `${run.path[idx - 1]}>${run.path[idx]}`)
    const seat = (run) => {
      const idx = targetIdx(dir, run.into, run.path)
      if (idx == null || idx < 1 || run.into < 0 || run.destIdx <= idx) return null
      const key = seatKey(run, idx)
      claim.set(key, (claim.get(key) ?? 0) + 1)
      seated.push({ run, idx, key })
      return key
    }
    for (const run of kept) seat(run)

    for (let j = 0; j < carList.length; j += 1) {
      if (matched.has(j)) continue
      const car = carList[j]
      const stage = originStaging(car, ms, hw(dir))
      if (!mintable(car, ms, kept, dir, hw(dir))) continue
      const want = targetIdx(dir, car.intoMs, car.path)
      const wantKey = want != null && want >= 1 ? (isLinearLine ? want : `${car.path[want - 1]}>${car.path[want]}`) : null
      if (car.intoMs >= 0 && want != null && wantKey != null && car.destIdx > want && caps.has(wantKey) &&
          (claim.get(wantKey) ?? 0) >= caps.get(wantKey)) continue
      let space = Infinity
      for (const other of kept) {
        if (other.dir !== dir || !Number.isFinite(other.into)) continue
        if (!sameTrackPos(other.pos, { from: car.firstStation ?? car.lastStation, to: car.lastStation ?? car.dest })) continue
        const otherTrunk = other.into + (other.routeOffsetMs ?? 0)
        const carTrunk = car.intoMs + (car.routeOffsetMs ?? 0)
        if (otherTrunk <= carTrunk + 1) continue
        if (stage && car.intoMs < 0) continue
        space = Math.min(space, elBehindKm(dir, other.into - (other.routeOffsetMs ?? 0) + (car.routeOffsetMs ?? 0), SAFE_SPACING_KM, car.path))
      }
      const state = carry(null, car, ms)
      const { ceil, obs, voids, front } = limits(state, car, state.into, ms, rowsFresh, spansFresh, true, space)
      if (voids && !platformPublishing(car, ms) && !stage) continue
      state.lastIdx = front
      commit(state, ms, state.into, obs, ceil, true, car)
      if (!advance(state, ms, car)) continue
      kept.push(state)
      seat(state)
    }

    const survivors = foldTwins(kept, ms, hw)
    if (survivors !== kept) {
      for (const gone of kept) {
        if (survivors.includes(gone)) continue
        const idx = targetIdx(dir, gone.into, gone.path)
        const key = idx != null && idx >= 1 ? seatKey(gone, idx) : null
        if (key != null && claim.has(key)) claim.set(key, Math.max(0, (claim.get(key) ?? 1) - 1))
      }
      kept.length = 0
      kept.push(...survivors)
    }

    for (const [key, cap] of caps) {
      let excess = (claim.get(key) ?? 0) - cap
      if (excess <= 0) continue
      const group = seated.filter((s) => s.key === key)
      group.sort((a, b) => (a.run.unseen ?? 0) - (b.run.unseen ?? 0) ||
        (a.run.readings ?? 0) - (b.run.readings ?? 0) || a.run.createdAt - b.run.createdAt)
      for (const s of group) {
        if (excess <= 0) break
        if (s.run.id === activePickId) continue
        if (s.run.seenAt === ms && (s.run.lastIdx ?? -1) >= s.idx - 1) continue
        const at = kept.indexOf(s.run)
        if (at >= 0) kept.splice(at, 1)
        excess -= 1
      }
    }

    return kept.sort((a, b) => (b.into + (b.routeOffsetMs ?? 0)) - (a.into + (a.routeOffsetMs ?? 0)))
  }

  function foldTwins(list, ms, hw) {
    const dead = new Set()
    for (const dir of DIRS) {
      const headway = hw?.(dir)
      const allowed = Number.isFinite(headway) && headway > 0
        ? Math.min(MERGE_CLOCK_MAX_MS, Math.max(MERGE_CLOCK_MIN_MS, headway * 500))
        : MERGE_CLOCK_MAX_MS
      const queue = list.filter((r) => r.dir === dir)
        .sort((a, b) => ((elAt(b, ms) ?? b.into) + (b.routeOffsetMs ?? 0)) - ((elAt(a, ms) ?? a.into) + (a.routeOffsetMs ?? 0)))
      for (let i = 0; i < queue.length; i += 1) {
        if (dead.has(queue[i])) continue
        for (let j = i + 1; j < queue.length; j += 1) {
          if (dead.has(queue[j])) continue
          const a = queue[i]
          const b = queue[j]
          if (!sameTrackPos(a.pos, b.pos)) continue
          if (!isLinearLine && Boolean(a.viaRacecourse) !== Boolean(b.viaRacecourse) &&
              (a.path?.includes("RAC") || b.path?.includes("RAC"))) continue
          const aKm = a.pos?.km ?? model.km(a.path[0])
          const bKm = b.pos?.km ?? model.km(b.path[0])
          if (Math.abs(progKm(dir, aKm) - progKm(dir, bKm)) >= TWIN_REACH_KM) break
          if (!sameService(a, b, allowed)) continue
          const keep = (a.seenAt === ms) !== (b.seenAt === ms)
            ? (a.seenAt === ms ? a : b)
            : (a.readings ?? 0) >= (b.readings ?? 0) ? a : b
          const gone = keep === a ? b : a
          if ((gone.createdAt ?? 0) < (keep.createdAt ?? 0) &&
              ((elAt(keep, ms) ?? keep.into) + (keep.routeOffsetMs ?? 0)) >= ((elAt(gone, ms) ?? gone.into) + (gone.routeOffsetMs ?? 0)) &&
              keep.id !== activePickId && gone.id !== activePickId) {
            keep.id = gone.id
            keep.train.id = gone.id
            if (Number.isFinite(gone.prevRenderedKm) && gone.prevRenderedDir === keep.dir) {
              keep.prevRenderedKm = gone.prevRenderedKm
              keep.prevRenderedDir = gone.prevRenderedDir
              keep.prevRenderedAt = gone.prevRenderedAt
            }
            if (Number.isFinite(gone.drawnEl)) keep.drawnEl = gone.drawnEl
          }
          dead.add(gone)
        }
      }
    }
    return dead.size ? list.filter((r) => !dead.has(r)) : list
  }

  function sameService(a, b, allowedMs) {
    if (!Number.isFinite(a.into) || !Number.isFinite(b.into)) return false
    if (Math.abs((a.into + (a.routeOffsetMs ?? 0)) - (b.into + (b.routeOffsetMs ?? 0))) > allowedMs) return false
    const rowsOf = (run) => run.train?.obs ?? []
    const byStation = new Map(rowsOf(a).map((r) => [r.station, r]))
    for (const r of rowsOf(b)) {
      const o = byStation.get(r.station)
      if (!o || !Number.isFinite(r.dueMs) || !Number.isFinite(o.dueMs)) continue
      if (Math.abs((r.observedAt ?? 0) - (o.observedAt ?? 0)) > MERGE_POLL_MS) continue
      const limit = r.origin || o.origin ? MERGE_CHAIN_ROW_MS : MERGE_SAME_ROW_MS
      if (Math.abs(r.dueMs - o.dueMs) > limit) return false
    }
    return true
  }

  function carry(run, car, ms) {
    const dir = run?.dir ?? car?.dir ?? "DOWN"
    const defaultDest = model.directions?.[dir]?.primaryDest ?? (dir === "DOWN" ? "WKS" : "TUM")
    const dest = car?.dest ?? run?.dest ?? defaultDest
    const viaRacecourse = Boolean(car?.viaRacecourse ?? run?.viaRacecourse)
    const path = car?.path?.length
      ? car.path
      : run?.path?.length
        ? run.path
        : (model.pathFor ? model.pathFor(dir, dest, viaRacecourse, car?.firstStation) : lanes[dir].order.slice(0, (lanes[dir].index.get(dest) ?? lanes[dir].order.length - 1) + 1))
    const lane = laneFor(dir, path)
    const destIdx = lane.index.get(dest) ?? path.length - 1
    const effPath = path.slice(0, destIdx + 1)
    const routeOffsetMs = car?.routeOffsetMs ?? run?.routeOffsetMs ?? ((model.routeOffsetSec?.(dir, effPath) ?? 0) * 1000)
    const rows = car?.rows ?? run?.train?.obs ?? []
    const last = rows[rows.length - 1]
    const id = run?.id ?? `m${nextId++}`
    const oRow = car ? originBoardRow(car, ms) : null
    return {
      ...(run ?? {}),
      id,
      dir,
      dest,
      destIdx,
      path: effPath,
      routeOffsetMs,
      viaRacecourse,
      plat: car?.plat ?? last?.plat ?? run?.plat ?? "",
      delay: car?.delay ?? last?.delay ?? run?.delay ?? false,
      readings: car?.readings ?? run?.readings ?? rows.length,
      unseen: car ? 0 : (run?.unseen ?? 0) + 1,
      lastOriginTtnt: oRow ? oRow.ttnt : run?.lastOriginTtnt,
      lastOriginDueMs: oRow ? oRow.dueMs : run?.lastOriginDueMs,
      train: {
        id,
        path: effPath,
        dest,
        plat: car?.plat ?? last?.plat ?? run?.plat ?? "",
        dir,
        viaRacecourse,
        anchor: last?.station ?? effPath[effPath.length - 1],
        dueAt: last?.dueAt,
        ttnt: last?.ttnt,
        observedAt: last?.observedAt ?? ms,
        timeType: last?.timeType ?? "A",
        source: last?.source ?? "",
        delay: last?.delay ?? run?.delay,
        t0Ms: ms - (run?.into ?? car?.intoMs ?? 0),
        obs: rows.map((r) => ({
          station: r.station, dest: r.dest, plat: r.plat, ttnt: r.ttnt, dueAt: r.dueAt,
          observedAt: r.observedAt, pinnedDueAt: r.pinnedDueAt, timeType: r.timeType,
          source: r.source, delay: r.delay, dueMs: r.dueMs, origin: r.origin,
          viaRacecourse: r.viaRacecourse,
        })),
      },
      lastIdx: Math.max(car?.loIdx ?? -1, run?.lastIdx ?? -1),
      seenAt: car ? ms : run?.seenAt ?? ms,
      createdAt: run?.createdAt ?? ms,
      firstSeenMs: run?.firstSeenMs ?? ms,
      coasting: car ? 0 : (run?.coasting ?? 0) + 1,
      into: run?.into ?? car?.intoMs ?? 0,
      planAt: car ? ms : run?.planAt ?? ms,
      rate: run?.rate ?? 1,
      up: run?.up ?? Infinity,
      passes: run?.passes ?? new Map(),
      arrivedAt: run?.arrivedAt ?? null,
      finishAt: run?.finishAt ?? null,
      prevRenderedKm: run?.prevRenderedKm,
      prevRenderedDir: run?.prevRenderedDir,
      prevRenderedAt: run?.prevRenderedAt,
      t0First: run?.t0First,
    }
  }

  function platformPublishing(car, ms) {
    return (car.rows ?? []).some((r) => !r.origin &&
      (r.ttnt ?? 1) <= 1 && Math.abs(ms - r.observedAt) <= prohibitMs)
  }

  function originBoardRow(car, ms) {
    return (car.rows ?? []).find((r) => r.at === 0 && !r.origin &&
      Math.abs(ms - r.observedAt) <= prohibitMs) ?? null
  }

  function originStageMin(hwSec) {
    const hwMin = Number.isFinite(hwSec) && hwSec > 0 ? Math.round(hwSec / 60) : 5
    return Math.max(3, Math.min(5, hwMin))
  }

  function originStaging(car, ms, hwSec) {
    const row = originBoardRow(car, ms)
    if (!row) return false
    return (row.ttnt ?? 99) <= originStageMin(hwSec)
  }

  function mintable(car, ms, list, dir, hwSec) {
    if (car.unseen >= 2) return false
    if (!Number.isFinite(car.intoMs)) return false
    const staged = originStaging(car, ms, hwSec)
    const originRow = staged ? originBoardRow(car, ms) : null
    if (car.intoMs < 0 && !platformPublishing(car, ms) && !staged) return false
    const heard = (car.rows ?? []).filter((r) => Math.abs(ms - r.observedAt) <= EVIDENCE_MS)
    if (!platformPublishing(car, ms) && !staged && (!heard.length || Math.min(...heard.map((r) => r.ttnt ?? 0)) > mintHorizonMin)) return false
    const fresh = car.rows.filter((r) => Math.abs(ms - r.observedAt) <= prohibitMs)
    if (car.chain) {
      if (!car.rows.some((r) => Math.abs(ms - r.observedAt) <= EVIDENCE_MS)) return false
    } else if (!(fresh.length >= 2 || car.loIdx != null || (car.lastRow?.ttnt ?? 1) === 0 ||
                 car.hiIdx === 0 || car.destIdx - car.hiIdx <= 3)) {
      return false
    }
    const isOriginWait = staged && car.intoMs < 0
    for (const other of list) {
      if (other.dir !== dir || !Number.isFinite(other.into) || !Number.isFinite(car.intoMs)) continue
      if (isOriginWait) {
        if (other.path?.[0] !== car.path?.[0]) continue
        if (other.into >= 0) continue
        if (termPlatforms(originRow.station) <= 1) return false
        const samePlat = !originRow?.plat || !other.plat || other.plat === originRow.plat
        if (samePlat || Math.abs(other.into - car.intoMs) < 30_000 || (originRow?.ttnt ?? 99) > 2) return false
        continue
      }
      if (!sameTrackPos(other.pos, { from: car.firstStation ?? car.lastStation, to: car.lastStation ?? car.dest })) continue
      if (!isLinearLine && Boolean(other.viaRacecourse) !== Boolean(car.viaRacecourse) &&
          (other.path?.includes("RAC") || car.path?.includes("RAC"))) continue
      const oPos = other.pos?.km ?? model.km(other.path?.[0])
      const cPos = model.position({ path: car.path, t0Ms: ms - Math.max(0, car.intoMs) - 1 }, ms)?.km ?? model.km(car.lastStation)
      if (Math.abs(progKm(dir, oPos) - progKm(dir, cPos)) < SAFE_SPACING_KM) return false
    }
    return true
  }

  function advance(run, ms, car) {
    const pos = place(run, ms)
    if (!pos) return false
    run.km = pos.km
    run.pos = pos
    run.t0 = ms - run.into
    run.train.t0Ms = run.t0
    if (run.t0First == null) run.t0First = run.t0
    if (car) run.lastRow = car.lastRow
    if (pos.phase !== "done") run.passes.set(pos.from, ms)
    if (pos.phase === "arrived") {
      if (run.arrivedAt == null) run.arrivedAt = ms
      run.finishAt = null
      return true
    }
    if (pos.phase !== "done") run.arrivedAt = null
    if (pos.phase === "done") {
      run.finishAt = run.finishAt ?? ms
      if (ms - run.finishAt > FINISH_LINGER_MS) return false
    }
    return true
  }

  /* ----------------------------------------------------------- shared limits */

  function applySpacing(list, ms) {
    for (const dir of DIRS) {
      const queue = list.filter((r) => r.dir === dir)
        .sort((a, b) => ((elAt(b, ms) ?? b.into) + (b.routeOffsetMs ?? 0)) - ((elAt(a, ms) ?? a.into) + (a.routeOffsetMs ?? 0)))
      for (let i = 1; i < queue.length; i += 1) {
        const leader = queue[i - 1]
        const follower = queue[i]
        if (!sameTrackPos(leader.pos, follower.pos)) continue
        const leadEl = elAt(leader, ms) ?? leader.into
        const el = elAt(follower, ms) ?? follower.into
        if (leadEl <= 0 || el < 0) continue
        const leadLane = laneFor(dir, leader.path)
        if (leadEl >= leadLane.cum[leader.destIdx] * 1000) continue
        const shiftedLeadEl = leadEl - (leader.routeOffsetMs ?? 0) + (follower.routeOffsetMs ?? 0)
        const behind = elBehindKm(dir, shiftedLeadEl, SAFE_SPACING_KM, follower.path)
        follower.up = Math.max(el, Math.min(follower.up ?? Infinity, behind))
        follower._at = null
      }
    }
  }

  function applyLate(list, ms, hw) {
    for (const dir of DIRS) {
      const queue = list.filter((r) => r.dir === dir)
        .sort((a, b) => ((elAt(a, ms) ?? a.into) + (a.routeOffsetMs ?? 0)) - ((elAt(b, ms) ?? b.into) + (b.routeOffsetMs ?? 0)))
      for (let i = 0; i < queue.length; i += 1) {
        const run = queue[i]
        const headway = hw(dir)
        const gap = i > 0 && Number.isFinite(headway)
          ? (((elAt(run, ms) ?? run.into) + (run.routeOffsetMs ?? 0)) - ((elAt(queue[i - 1], ms) ?? queue[i - 1].into) + (queue[i - 1].routeOffsetMs ?? 0))) / 1000
          : null
        const excess = gap != null && gap > headway && gap < headway * 2.5 ? gap - headway : 0
        run.late = { sec: Math.round(excess / 5) * 5, source: "spacing", parts: { spacing: excess } }
      }
    }
  }

  function turnaroundTermini(list, ms, pickId) {
    const entries = model.termini
      ? Object.entries(model.termini).map(([term, cfg]) => ({ term, inDir: cfg.inDir, outDir: cfg.outDir }))
      : [
          { term: "TUM", inDir: "UP", outDir: "DOWN" },
          { term: "WKS", inDir: "DOWN", outDir: "UP" },
        ]
    const consumed = new Set()
    for (const { term, inDir, outDir } of entries) {
      const waiting = list
        .filter((r) => r.dir === outDir && r.pos?.phase === "wait" && r.pos.from === term && !r.turnedFrom)
        .sort((a, b) => (a.pos.secsToNext ?? 0) - (b.pos.secsToNext ?? 0))
      if (!waiting.length) continue
      const arrived = list
        .filter((r) => r.dir === inDir && r.pos?.phase === "arrived" && r.pos.from === term &&
          r.id !== pickId && r.arrivedAt != null && !consumed.has(r.id))
        .sort((a, b) => (a.arrivedAt ?? ms) - (b.arrivedAt ?? ms))
      for (const w of waiting) {
        if (!arrived.length) break
        let idx = w.plat ? arrived.findIndex((a) => a.plat && a.plat === w.plat) : -1
        if (idx < 0) idx = arrived.findIndex((a) => ms - (a.arrivedAt ?? ms) >= 30_000)
        if (idx < 0) continue
        const src = arrived.splice(idx, 1)[0]
        w.turnedFrom = src.id
        consumed.add(src.id)
      }
    }
    if (consumed.size) {
      for (let i = list.length - 1; i >= 0; i -= 1) if (consumed.has(list[i].id)) list.splice(i, 1)
    }
  }

  function applyTerminusCapacity(list, ms, pickId) {
    const parked = new Map()
    for (const run of list) {
      const at = run.pos?.from
      if (!at || (run.pos.phase !== "arrived" && run.pos.phase !== "wait")) continue
      if (!isTerm(at) && run.dest !== at) continue
      const hold = isTerm(at) ? TERMINAL_MIN_HOLD_SEC : SHORT_TERMINAL_HOLD_SEC
      const age = (ms - (run.arrivedAt ?? ms)) / 1000
      const key = `${at}|${run.plat ?? ""}`
      const group = parked.get(key) ?? []
      group.push({ run, age, evictable: age >= hold && run.id !== pickId })
      parked.set(key, group)
    }
    for (const group of parked.values()) {
      const at = group[0].run.pos.from
      const cap = isTerm(at) ? Math.min(TERMINUS_MAX_ARRIVED, Math.max(1, termPlatforms(at))) : 1
      if (group.length <= cap) continue
      group.sort((a, b) => (a.evictable === b.evictable ? b.age - a.age : a.evictable ? -1 : 1))
      const drop = new Set(group.slice(0, group.length - cap).filter((g) => g.evictable).map((g) => g.run.id))
      for (let i = list.length - 1; i >= 0; i -= 1) if (drop.has(list[i].id)) list.splice(i, 1)
    }
  }

  /* ------------------------------------------------------------------ public */

  return {
    update,
    frame,
    setPickId(id) {
      activePickId = id ?? null
    },
    clear() {
      runs = []
      lastHeadway.UP = null
      lastHeadway.DOWN = null
    },
    get runs() {
      return runs
    },
  }

  function frame(ms, pickId = undefined) {
    if (pickId !== undefined) activePickId = pickId ?? null
    if (!Number.isFinite(ms)) return []
    const visible = []
    for (const run of runs) {
      if (run.finishAt != null && ms - run.finishAt > FINISH_LINGER_MS) continue
      const pos = place(run, ms)
      if (!pos || !visibleRun({ ...run, pos }, model)) continue
      visible.push({ run, pos, el: run._el, km: pos.km, prog: progKm(run.dir, pos.km) })
    }
    const out = []
    for (const dir of DIRS) {
      const queue = visible
        .filter((item) => item.run.dir === dir)
        .sort((a, b) => b.prog - a.prog)
      const leads = []
      for (const item of queue) {
        const { run } = item
        let el = item.el
        let km = item.km
        let placed = item.pos
        let held = false
        const lead = leads.find((l) => l.el > 0 && sameTrackPos(l.pos, placed))
        if (lead && el >= 0 && placed.phase !== "wait") {
          const shiftedLead = lead.el - lead.offsetMs + (run.routeOffsetMs ?? 0)
          const behind = el <= 0 && laneKm(dir, shiftedLead, run.path) <= SAFE_SPACING_KM
            ? -500
            : elBehindKm(dir, shiftedLead, SAFE_SPACING_KM, run.path)
          const cap = behind < 0 && el <= 0 ? behind : Math.max(behind, run.into)
          if (Number.isFinite(cap) && cap < el - 1 &&
              (!Number.isFinite(run.drawnEl) || cap >= run.drawnEl - 1)) {
            run.up = cap
            run._at = null
            if (place(run, ms)) {
              el = run._el
              km = run._pos.km
              placed = run._pos
              held = true
            }
          }
        }
        if (held && placed.phase !== "run" && placed.from !== run.dest) {
          const lane = laneFor(dir, run.path)
          const g = hopAhead(dir, el, run.path)
          if (g) {
            placed = {
              ...placed,
              phase: "run",
              from: g.from,
              to: g.to,
              km,
              secsToNext: Math.max(1, (lane.cum[g.idx] * 1000 - el) / 1000),
            }
          }
        }
        if (el > 0 && placed.phase !== "wait") {
          leads.unshift({ el, offsetMs: run.routeOffsetMs ?? 0, pos: placed })
        }
        run.drawnEl = el
        run.prevRenderedKm = km
        run.prevRenderedDir = dir
        run.prevRenderedAt = ms
        out.push({ ...run, pos: placed, km, t0: ms - el, t0Disp: ms - el })
      }
    }
    return out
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

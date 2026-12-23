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
const TERMINI = new Set(["TUM", "WKS"])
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

/* ------------------------------------------------------------------ tracker */

// One state engine, three layers, no patches. A run is a physical object with a
// position along its lane (`el`, milliseconds of modelled trip covered since that
// lane's origin platform), a plan that moves the position forward at a capped,
// non-negative rate, and a ceiling no rate may carry it past. Everything the boards
// prove becomes a ceiling; everything the boards contradict retires the run. There is
// no retreat, no slot-grabbing and no blind coast around a contradiction, because the
// state cannot express one: position only moves forward, and only where open data
// allows it.
export function createTracker(model) {
  // Two windows over the same differential observation. The wide one carries
  // identity, rows and intervals across a single dropped poll; the tight one is the
  // only window allowed to forbid a position, because a station that has not been
  // re-read says nothing about this second.
  const occWide = createOccupancy(model, { freshMs: EVIDENCE_MS })
  const occFresh = createOccupancy(model, { freshMs: PROHIBIT_MS })
  const lanes = occWide.lanes
  const DIRS = ["DOWN", "UP"]

  let nextId = 1
  let runs = []
  let activePickId = null
  const lastHeadway = { UP: null, DOWN: null }
  // The tight board window from the last settled round, kept for the picture: whether a
  // platform the marker is standing on is still publishing this service.
  let roundBoards = null

  /* --------------------------------------------------------------- geometry */

  // The last platform whose arrival instant the trip position has passed.
  function reachedIdx(cum, el) {
    let i = 0
    while (i + 1 < cum.length && cum[i + 1] * 1000 <= el) i += 1
    return i
  }

  // The hop a car at `el` is working towards: the next platform out, plus that
  // section's own pace in `msPerKm`, so distance rules and speed rules can both be
  // stated in trip milliseconds without assuming anything about the line's average.
  function hopAhead(dir, el) {
    const lane = lanes[dir]
    const i = reachedIdx(lane.cum, el)
    const idx = i + 1
    if (idx >= lane.order.length) return null
    const from = lane.order[i]
    const to = lane.order[idx]
    const km = Math.abs(model.km(to) - model.km(from))
    const runMs = (lane.cum[idx] - lane.cum[idx - 1]) * 1000 - (idx > 1 ? DWELL_SEC * 1000 : 0)
    if (!(km > 0) || !(runMs > 0)) return null
    const peak = model.peakSpeedKmh(from, to) ?? (3_600_000 * km / runMs)
    return { from, to, km, runMs, msPerKm: runMs / km, peakKmh: peak, idx }
  }

  // Catch-up is bounded by the line's own speed limit across every hop this step
  // can touch: a short urban hop approaching the Tai Lam Tunnel (KSR <-> TWW) must
  // already respect the tunnel's higher cruise speed before crossing into it.
  function rateCapFor(dir, el, spanMs = 30_000) {
    const lane = lanes[dir]
    const i0 = reachedIdx(lane.cum, el)
    const i1 = reachedIdx(lane.cum, el + Math.max(0, spanMs) * RATE_MAX)
    let maxPeak = 0
    for (let i = i0; i <= i1 && i + 1 < lane.order.length; i += 1) {
      const from = lane.order[i]
      const to = lane.order[i + 1]
      const km = Math.abs(model.km(to) - model.km(from))
      const runMs = (lane.cum[i + 1] - lane.cum[i]) * 1000 - (i > 0 ? DWELL_SEC * 1000 : 0)
      if (!(km > 0) || !(runMs > 0)) continue
      const peak = model.peakSpeedKmh(from, to) ?? (3_600_000 * km / runMs)
      if (peak > maxPeak) maxPeak = peak
    }
    if (!(maxPeak > 0)) return RATE_MAX
    return Math.max(1, Math.min(RATE_MAX, SPEED_CAP_KMH / maxPeak))
  }

  // Kilometres of track the picture draws at trip position `el`: the model's own
  // acceleration profile runs inside every hop, so this asks the model instead of
  // interpolating linearly, and both lanes are measured as distance travelled from
  // their own origin.
  function laneKm(dir, el) {
    if (!Number.isFinite(el)) return 0
    const pos = model.position({ path: lanes[dir].order, t0Ms: -Math.max(0, el) - 1 }, 0)
    return pos ? (dir === "DOWN" ? pos.km : model.totalKm - pos.km) : 0
  }

  // The trip position that sits `wantKm` of track behind `el`, by bisection on the
  // model's own placement. Distance is what a safe interval means here: time is not,
  // because a platform dwell spends seconds without spending any track at all.
  function elBehindKm(dir, el, wantKm) {
    const target = laneKm(dir, el) - wantKm
    if (target <= 0) return 0
    let lo = 0
    let hi = el
    for (let k = 0; k < 30 && hi - lo > 60; k += 1) {
      const mid = (lo + hi) / 2
      if (laneKm(dir, mid) < target) lo = mid
      else hi = mid
    }
    // The far side of the last uncertainty: a hold may be generous by milliseconds of
    // trip time, never stingy, or the interval it exists to protect comes out short.
    return lo
  }

  // Which hop a trip position sits in, on the boards' own convention: the station the
  // train is still heading into. A car standing on a platform belongs to the hop it
  // arrived by, which is how the adjacent boards count it too, so the placement is read
  // from the model's own phase rather than from a station index arithmetic that would
  // call a dwell one hop ahead of where the picture draws it.
  function targetIdx(dir, el) {
    if (!Number.isFinite(el)) return null
    const lane = lanes[dir]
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
      caps.set(span.i, span.proven + span.slack + (span.bridged > 0 ? 1 : 0))
    }
    return caps
  }

  // The interval top the differential walk would publish for these rows: a car the
  // board still names at a platform is capped on that platform for its own dwell, and
  // real time past the announced minute releases it into the next hop by that much.
  function intervalTop(lane, rows, ms) {
    const last = rows[rows.length - 1]
    if (!last) return Infinity
    return lane.cum[last.at] * 1000 + Math.max(last.at > 0 ? DWELL_SEC * 1000 : 0, ms - last.dueMs)
  }

  /* -------------------------------------------------------------- projection */

  // Where the committed plan puts this run at `ms`: forward from `into` at `rate`,
  // never past the ceiling `up`, never before `into`.
  function elAt(run, ms) {
    if (!Number.isFinite(run.into) || !Number.isFinite(run.planAt)) return null
    const delta = Math.max(0, ms - run.planAt)
    // Two ceilings, both physical. The boards' own limits say where a train may be; the
    // line clock of the evidence it was last read at says how far that evidence can have
    // carried it since, at one second of trip per second of real time. Without the second
    // one a catch-up rate set last round keeps compounding past what any board proved,
    // which is what puts a marker inside a section the differentials show empty.
    let cap = Math.max(run.into, Number.isFinite(run.up) ? run.up : Infinity)
    if (Number.isFinite(run.obsEl)) cap = Math.min(cap, run.obsEl + delta)
    return Math.min(run.into + delta * (run.rate ?? 1), cap)
  }

  // A platform stop is a claim about a platform, so only that platform may grant it. The
  // dwell window is a model constant, never a reading: when the station's own board has been
  // read and does not expect this service at the minute the train's position implies, the
  // train has left it, and drawing a marker parked there is the picture claiming a stop on an
  // empty platform. The marker is then placed on the stretch it actually reached. A board
  // nobody refreshed refuses nothing, so silence from a stale station keeps the stop.
  function platformPublishes(run, station, el, ms) {
    const lane = lanes[run.dir]
    const board = roundBoards?.get(station)
    if (!board || Math.abs(ms - board.observedAt) > PROHIBIT_MS) return true
    const idx = lane.index.get(station)
    if (idx == null) return true
    // The arrival instant the boards would publish for a train this far along its trip.
    const announced = ms - (el - lane.cum[idx] * 1000)
    return (board.rows ?? []).some((r) => r.dir === run.dir && r.dest === run.dest &&
      Math.abs(r.dueMs - announced) <= SELF_TOL_MS)
  }

  // The whole picture is a pure function of that position, so the animation frame
  // rate cannot change it and a reversal cannot be expressed.
  function place(run, ms) {
    if (run._at === ms) return run._pos
    const el = elAt(run, ms)
    if (!Number.isFinite(el) || (run.path?.length ?? 0) < 2) return null
    // One millisecond past `el`: the arrival instant of a platform belongs to that
    // platform, not to the section that led to it.
    let pos = model.position({ path: run.path, t0Ms: ms - el - 1 }, ms)
    if (pos && givesGround(run, pos)) pos = holdAtGround(run, pos)
    else if (pos && exceedsSpeed(run, pos, ms)) pos = capForwardGround(run, pos, ms)
    // Visual approach stand-off at render time: even if model.learn() shortens
    // upstream hops between update() and frame(), a running train approaching an
    // intermediate station whose fresh board reads nearest >= 2 may not press
    // inside APPROACH_STANDOFF_KM of that capsule (never retreating past prevRenderedKm).
    if (pos && pos.phase === "run" && !TERMINI.has(pos.to) && pos.to !== run.dest) {
      const board = roundBoards?.get(pos.to)
      if (board && Math.abs(ms - board.observedAt) <= PROHIBIT_MS) {
        const dirRows = (board.rows ?? []).filter((r) => r.dir === run.dir)
        if (dirRows.length && Math.min(...dirRows.map((r) => r.ttnt ?? 0)) >= 2) {
          const toKm = model.km(pos.to)
          const fromKm = model.km(pos.from)
          const distTo = run.dir === "DOWN" ? toKm - pos.km : pos.km - toKm
          if (distTo >= 0 && distTo < APPROACH_STANDOFF_KM) {
            const clampedKm = run.dir === "DOWN"
              ? Math.max(fromKm + 1e-4, toKm - APPROACH_STANDOFF_KM)
              : Math.min(fromKm - 1e-4, toKm + APPROACH_STANDOFF_KM)
            const safeKm = Number.isFinite(run.prevRenderedKm) && run.prevRenderedDir === run.dir
              ? (run.dir === "DOWN" ? Math.max(run.prevRenderedKm, clampedKm) : Math.min(run.prevRenderedKm, clampedKm))
              : clampedKm
            pos = { ...pos, km: safeKm }
          }
        }
      }
    }
    // A stop the platform itself denies is not a stop.
    if (pos && pos.phase === "dwell" && pos.from !== run.dest &&
        !platformPublishes(run, pos.from, el, ms)) {
      const g = hopAhead(run.dir, el)
      if (g) {
        pos = {
          ...pos,
          phase: "run",
          from: g.from,
          to: g.to,
          km: pos.km,
          secsToNext: Math.max(1, (lanes[run.dir].cum[g.idx] * 1000 - el) / 1000),
        }
      }
    }
    run._at = ms
    run._el = el
    run._pos = pos
    return pos
  }

  // Whether this frame would draw the train behind where the last one put it.
  function givesGround(run, pos) {
    const last = run.prevRenderedKm
    if (!Number.isFinite(last) || run.prevRenderedDir !== run.dir) return false
    return run.dir === "DOWN" ? pos.km < last - 1e-6 : pos.km > last + 1e-6
  }

  // Symmetric upper bound to givesGround: when online learning shortens upstream
  // hop times between frames, the same trip clock `el` maps further down the
  // line. Cap the rendered forward displacement to SPEED_CAP_KMH so the marker
  // catches up smoothly at physical speed instead of teleporting.
  function exceedsSpeed(run, pos, ms) {
    const last = run.prevRenderedKm
    const lastAt = run.prevRenderedAt
    if (!Number.isFinite(last) || !Number.isFinite(lastAt) || run.prevRenderedDir !== run.dir) return false
    const dtSec = (ms - lastAt) / 1000
    if (!(dtSec > 0) || dtSec > 120) return false
    const dKm = run.dir === "DOWN" ? pos.km - last : last - pos.km
    return dKm > (SPEED_CAP_KMH / 3600) * dtSec + 1e-6
  }

  function capForwardGround(run, pos, ms) {
    const dtSec = (ms - run.prevRenderedAt) / 1000
    const step = (SPEED_CAP_KMH / 3600) * dtSec
    const targetKm = run.dir === "DOWN" ? run.prevRenderedKm + step : run.prevRenderedKm - step
    return groundAt(run.dir, targetKm) ?? { ...pos, km: targetKm }
  }

  // Trip time may only ever grow, and the picture may only ever gain ground — the second
  // half of that has to be enforced, not assumed, because the kilometre a trip second
  // covers is laid out on a ruler the line is still calibrating. When a hop learns to be a
  // second slower, the same trip second sits slightly upstream and the marker creeps
  // towards the platform behind it: the reversal the phone caught. So a frame that would
  // lose ground is redrawn on the stretch it already reached, at the speed its own profile
  // gives that point. A station is never un-passed.
  function holdAtGround(run, pos) {
    const held = groundAt(run.dir, run.prevRenderedKm)
    return held ?? pos
  }

  // The running state at a fixed kilometre, from the static station mileage: which two
  // platforms this point lies between, and how the hop's own profile moves through it.
  function groundAt(dir, km) {
    const order = lanes[dir].order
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
      const p = model.profile(f, Math.abs(b - a) * 1000, secs)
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
    return aimProjection(lanes[car.dir], car.rows, ms)
  }

  /* ------------------------------------------------------------ observation */

  // Rows the fresh board at this station publishes for a train bound as ours is.
  function listedAt(rowsFresh, station, dir, dest) {
    const board = rowsFresh.get(station)
    if (!board) return null
    return (board.rows ?? []).filter((r) => r.dir === dir && r.dest === dest)
  }

  // The other trains the fresh board at this platform published this round. A row is
  // ours only when it carries our destination AND the minute it announces is the minute
  // we would arrive; anything else occupies that platform before we get there.
  function rivalsAt(rowsFresh, lane, i, dir, run, projArr) {
    const board = rowsFresh.get(lane.order[i])
    if (!board) return null
    const rows = (board.rows ?? []).filter((r) => r.dir === dir && Number.isFinite(r.dueMs) &&
      !(r.dest === run.dest && Math.abs(r.dueMs - projArr) <= SELF_TOL_MS))
    return rows.length ? rows : null
  }

  // A car of a chain the differential walk did not build. Chains still supply the row
  // history (which is what the pick panel reads), but a station read this round belongs
  // to its board: a minute the board did not publish there is not evidence.
  function chainCars(fallback, ms, rowsFresh) {
    const out = { DOWN: [], UP: [] }
    for (const chain of fallback ?? []) {
      const path = chain.path ?? []
      if (path.length < 2) continue
      const dir = directionOf(path, model)
      const lane = lanes[dir]
      const destIdx = lane.index.get(chain.dest)
      if (destIdx == null) continue
      const rows = []
      const seen = new Set()
      for (const o of chain.obs ?? []) {
        const i = lane.index.get(o.station)
        if (i == null || i > destIdx || seen.has(i)) continue
        const observedAt = Number.isFinite(o.observedAt) ? o.observedAt : ms
        if (ms - observedAt > BLIND_MAX_MS) continue
        const dueMs = model.boardDueMs({ ...o, observedAt })
        if (!Number.isFinite(dueMs)) continue
        const listed = listedAt(rowsFresh, o.station, dir, o.dest ?? chain.dest)
        if (listed?.length && !listed.some((r) => Math.abs(r.dueMs - dueMs) <= 90_000)) continue
        seen.add(i)
        rows.push({
          // Chain rows describe the train; they are never evidence about a platform.
          station: o.station, dest: o.dest ?? chain.dest, dir, ttnt: o.ttnt, origin: "chain",
          plat: o.plat ?? chain.plat ?? "", timeType: o.timeType ?? "A", source: o.source,
          delay: o.delay, dueAt: o.dueAt, observedAt, pinnedDueAt: o.pinnedDueAt, dueMs, at: i,
        })
      }
      if (!rows.length) continue
      rows.sort((a, b) => a.at - b.at)
      const last = rows[rows.length - 1]
      out[dir].push({
        dir, dest: last.dest, destIdx, rows, readings: rows.length, unseen: 0,
        intoMs: carPosition({ dir, rows }, ms), intoMaxMs: intervalTop(lane, rows, ms),
        loIdx: null, hiIdx: last.at,
        lastRow: last, destsSeen: [last.dest], chain: true,
        plat: chain.plat ?? last.plat, delay: last.delay,
      })
    }
    return out
  }

  // Fold the chains into the cars the boards already built. A chain that lands on a
  // board-built car only enriches its rows (stations that published nothing this
  // round); one that lands nowhere is its own candidate and identity decides.
  function mergeCars(dir, wide, chained, ms, rowsFresh) {
    const lane = lanes[dir]
    const cars = wide.map((car) => ({
      ...car, dir, chain: false, plat: car.lastRow?.plat ?? "", delay: car.lastRow?.delay,
      intoMs: carPosition(car, ms),
    }))
    if (!chained.length) return cars
    // Identity between a board-built car and a chain is a LINE-CLOCK question, not a
    // position question: every row of one train implies the same origin crossing, while
    // their trip positions differ by exactly the distance between those platforms. Two
    // rows of the same station that disagree by more than the model's own error are two
    // trains, whichever end of the line each of them happens to be read at.
    const clocks = new Map()
    for (const car of [...cars, ...chained]) {
      const per = new Map()
      for (const r of car.rows ?? []) per.set(r.at, clockOfRow(lanes[car.dir], r))
      clocks.set(car, per)
    }
    const pairs = monotoneMatch(cars, chained, (car, ch) => {
      const a = clocks.get(car)
      const b = clocks.get(ch)
      let d = null
      for (const [idx, t] of a) {
        if (!b.has(idx)) continue
        const e = Math.abs(t - b.get(idx))
        d = d == null ? e : Math.max(d, e)
      }
      if (d == null) d = Math.abs(car.intoMs - ch.intoMs)
      // A chain the estimator labelled for a short turn, against a board that publishes
      // the through service at the same crossing, is one train read two ways: the open
      // board is the authority on where it is going, so the pairing is legal. It is
      // charged a penalty so a same-destination train is always preferred first.
      if (car.dest !== ch.dest) d += DEST_PENALTY_MS
      return d <= IDENTITY_TOL_MS + DEST_PENALTY_MS ? d : null
    })
    const hit = new Map(pairs.map(([i, j]) => [i, chained[j]]))
    const used = new Set(pairs.map(([, j]) => j))
    const out = cars.map((car, i) => {
      const ch = hit.get(i)
      if (!ch) return car
      const have = new Set(car.rows.map((r) => r.at))
      const extra = ch.rows.filter((r) => !have.has(r.at))
      if (!extra.length) return car
      const rows = [...car.rows, ...extra].sort((a, b) => a.at - b.at)
      return {
        ...car, rows, readings: rows.length, lastRow: rows[rows.length - 1], hiIdx: rows[rows.length - 1].at,
        intoMs: carPosition({ dir, rows }, ms), intoMaxMs: intervalTop(lanes[dir], rows, ms),
      }
    })
    // A chain whose every station the boards also read this round carries no information
    // the differential walk did not already use: if it matched no car, it is a second
    // label on a train already on the picture, and drawing it would duplicate the marker.
    for (let j = 0; j < chained.length; j += 1) {
      if (used.has(j)) continue
      if (chained[j].rows.every((r) => rowsFresh.has(r.station))) continue
      out.push(chained[j])
    }
    return out.sort((a, b) => b.intoMs - a.intoMs)
  }

  // One train, one marker. The whole-minute board and the walk down the line leave
  // fragments behind: a service published at 錦上路 06:26, 天水圍 06:29 and 兆康 06:33 is one
  // train read at three platforms — those minutes are the hop run times themselves — and the
  // differential walk that cannot bridge a station whose board went stale hands back three
  // candidates for it. Two candidates are the same service when their clocks fall inside the
  // line's own spacing window and no platform ever named them both: a board lists each
  // arriving train once, so two rows of that platform a few seconds apart are two trains, and
  // that is the only disproof the open data offers.
  function dedupeCars(dir, list, ms, hw) {
    const lane = lanes[dir]
    const headway = hw(dir)
    const allowed = Number.isFinite(headway) && headway > 0
      ? Math.min(MERGE_CLOCK_MAX_MS, Math.max(MERGE_CLOCK_MIN_MS, headway * 500))
      : MERGE_CLOCK_MAX_MS
    const byStation = (car) => new Map((car.rows ?? []).map((r) => [r.at, r]))
    const twoServices = (a, b) => {
      const ra = byStation(a)
      const rb = byStation(b)
      for (const [i, x] of ra) {
        const y = rb.get(i)
        if (!y) continue
        // One board lists each arriving train once, so two rows of the same refresh a few
        // seconds apart are two services. Two *polls* of that platform are not: a whole-minute
        // row read twenty seconds later implies an arrival instant up to a minute earlier, and
        // treating that as a second train is what leaves one physical car as two markers.
        const sameRefresh = Math.abs(x.observedAt - y.observedAt) <= MERGE_POLL_MS
        const limit = sameRefresh ? MERGE_SAME_ROW_MS : MERGE_CROSS_POLL_MS
        if (Math.abs(x.dueMs - y.dueMs) > limit) return true
      }
      return false
    }
    const out = []
    for (const car of [...list].sort((a, b) => b.intoMs - a.intoMs)) {
      const twin = out.find((o) => Math.abs(o.intoMs - car.intoMs) <= allowed && !twoServices(o, car))
      if (!twin) {
        out.push(car)
        continue
      }
      const keep = (twin.rows?.length ?? 0) >= (car.rows?.length ?? 0) ? twin : car
      const drop = keep === twin ? car : twin
      const seen = new Set((keep.rows ?? []).map((r) => r.at))
      for (const r of drop.rows ?? []) if (!seen.has(r.at)) keep.rows.push(r)
      keep.rows.sort((a, b) => a.at - b.at)
      const last = keep.rows[keep.rows.length - 1]
      keep.readings = keep.rows.length
      keep.hiIdx = last.at
      keep.lastRow = last
      keep.lastStation = last.station
      keep.lastAt = last.at
      keep.intoMaxMs = Math.max(keep.intoMaxMs ?? -Infinity, intervalTop(lane, keep.rows, ms))
      // Absorbing a fragment means absorbing what it saw: the merged car's position is
      // the furthest its whole row history proves, not the survivor's own last reading.
      // Leaving this stale mints the train a hop behind the boards that prove it.
      keep.intoMs = carPosition({ dir, rows: keep.rows }, ms)
      if (keep.loIdx == null) keep.loIdx = drop.loIdx
      keep.destsSeen = [...new Set([...(keep.destsSeen ?? []), ...(drop.destsSeen ?? [])])]
      keep.unseen = Math.min(keep.unseen ?? 0, drop.unseen ?? 0)
      if (drop.chain && !keep.chain) keep.chain = true
      const at = out.indexOf(drop)
      if (at >= 0) out.splice(at, 1)
      if (!out.includes(keep)) out.push(keep)
    }
    return out.sort((a, b) => b.intoMs - a.intoMs)
  }

  /* ------------------------------------------------------------- constraints */

  // Every ceiling this round's boards impose on one run, plus the verdict that the
  // boards contradict the run's presence outright. `obs` is the furthest trip position
  // the run's own surviving rows imply; `null` means no evidence this round, which
  // coasts on its own clock instead of being pinned to a board that has gone stale.
  function limits(run, car, disp, ms, rowsFresh, spansFresh, fresh, space) {
    // A continued run may not be pulled backwards by a ceiling it has already passed:
    // the plan stops there instead. A train appearing for the first time has no
    // position to defend, so the ceiling binds it from the moment it is drawn.
    const bind = (v) => (fresh ? v : Math.max(v, disp))
    const dir = run.dir
    const lane = lanes[dir]
    const cum = lane.cum
    const rows = car?.rows ?? []
    let obs = aimProjection(lane, rows, ms)
    // What a single platform has proven, as opposed to where the middle of the row history
    // puts the train: a downstream board that reads the train past a platform means it left
    // that platform, and the aim must not be allowed to argue with a proven departure.
    const gone = maxProjection(lane, rows, ms) ?? disp
    // A chain row is the estimator's own bookkeeping, not a fresh reading of that
    // platform, so only rows the boards published exempt a station from rule 3.
    const freshHere = new Set(rows.filter((r) => !r.origin && Math.abs(ms - r.observedAt) <= PROHIBIT_MS).map((r) => r.at))
    // Where this train actually stands, not how far down the line it is still listed: a
    // through service is named on the next ten platforms, and every one of those boards
    // is a queue it may not jump. Taking the furthest listing as the front handed rule 3
    // an empty range, which is what let cars race boards that read the next train minutes
    // out and sit inside sections the differentials prove empty.
    const here = targetIdx(dir, Math.max(disp, gone))
    // The window opens where the car stands, and at the furthest platform the
    // differentials prove it has cleared. It must not open at the nearest *listing*: a
    // through service is announced on platforms it has not reached, and when the near
    // boards stop naming a train while a distant one still does, that listing jumps the
    // window past exactly the platforms refusing it. The phone's ghost sat in a section no
    // board admitted because the rule testing that section had been skipped.
    const front = Math.max(here ?? 0, car?.loIdx ?? 0)
    let ceil = Infinity
    let voids = false

    // 1. A platform the fresh board still names this car on holds it there:
    //    - At the origin terminus (r.at === 0): while the fresh origin board still
    //      announces departure (ttnt >= 1), keep the train staged on the origin
    //      platform (el < 0, phase = "wait"). At ttnt === 0, hold in wait while
    //      the first hop is unproven, or release into the first ~0.08 km (el <= 10s)
    //      once the first hop is proven occupied so both terminus presence and
    //      first-hop conservation hold simultaneously.
    //    - At an intermediate platform (r.at > 0): ttnt = 0 holds it for one dwell.
    const firstHopProven = spansFresh.some((s) => s.dir === dir && s.i === 1 && (s.proven ?? 0) >= 1)
    for (const r of rows) {
      if (Math.abs(ms - r.observedAt) > PROHIBIT_MS) continue
      if (r.at === 0 && !r.origin) {
        const board = rowsFresh.get(r.station)
        if (board && board.observedAt > r.observedAt &&
            !board.rows.some((x) => x.dir === dir && x.dest === r.dest &&
              Math.abs(x.dueMs - r.dueMs) <= SELF_TOL_MS)) continue
        if ((r.ttnt ?? 1) >= 1) {
          ceil = Math.min(ceil, bind(-1_000))
        } else if (ms - Math.max(r.dueMs, r.observedAt) <= PLAT_HOLD_MS &&
                   gone <= cum[1] * 1000) {
          if (firstHopProven) {
            ceil = Math.min(ceil, bind(10_000))
            if (obs == null || obs < 5_000) obs = 5_000
          } else {
            ceil = Math.min(ceil, bind(-500))
          }
        }
        continue
      }
      if ((r.ttnt ?? 1) !== 0 || r.at === 0) continue
      const cap = cum[r.at] * 1000 + (r.timeType === "D" ? DWELL_SEC * 1000 : 0)
      if (ms - Math.max(r.dueMs, r.observedAt) > PLAT_HOLD_MS) continue
      // The platform that named the train is also the one that un-names it. Once that
      // station's board has been read again without this service in its queue, the hold is
      // over: keeping a marker parked against a reading the platform itself withdrew is a
      // dot standing at an empty platform, which is the picture's one unforgivable lie.
      const board = rowsFresh.get(r.station)
      if (board && board.observedAt > r.observedAt &&
          !board.rows.some((x) => x.dir === dir && x.dest === r.dest &&
            Math.abs(x.dueMs - r.dueMs) <= SELF_TOL_MS)) continue
      if (gone > cap + DWELL_SEC * 1000) continue
      if (disp - cap > PLAT_HOLD_MS) {
        voids = true
        continue
      }
      ceil = Math.min(ceil, bind(cap))
    }

    // 2. Two adjacent boards that prove a section empty: no car may be inside it. A car
    //    the differentials already place past the far end, or that a fresh board inside
    //    the section names, is exempt. A car the picture has already pushed inside one,
    //    with no way back, is the moving ghost the phone caught: it is not on the line.
    for (const span of spansFresh) {
      if (span.dir !== dir || span.proven !== 0 || span.slack > 0 || span.i > run.destIdx) continue
      if (span.i <= front || freshHere.has(span.i)) continue
      if (car?.loIdx != null && car.loIdx >= span.i) continue
      const entry = cum[span.j] * 1000 + (span.j > 0 ? DWELL_SEC * 1000 : 0)
      if (disp >= cum[span.i] * 1000 - REVERSE_TOL_MS) continue
      if (disp - entry > PLAT_HOLD_MS) {
        voids = true
        continue
      }
      ceil = Math.min(ceil, bind(entry))
    }

    // 3. A fresh station ahead that published a queue this car is not part of. The
    //    first arrival on that board is the earliest platform occupation the open data
    //    admits, so the car waits the same distance short of it instead of being drawn
    //    onto an empty platform; reaching it far earlier than anything published there
    //    is not whole-minute rounding, it is a train the line does not have.
    //    A board caught mid-refresh omits a train that is genuinely running, so the first
    //    refusal only stops the car: the denial has to survive a whole poll cycle before it
    //    is strong enough to take a train off the line, and a car the boards name again in
    //    the meantime never disappears. A car appearing for the first time has nothing to
    //    defend itself with, so a refusal keeps it off the picture immediately.
    let queueDeny = -1
    // Standing on a platform the board is looking at, with nothing carrying it past that
    // platform: the state the open feed gives a service that has not started its run.
    const standing = rows.some((r) => !r.origin && (r.ttnt ?? 1) <= 1 &&
      Math.abs(ms - r.observedAt) <= PROHIBIT_MS && disp <= cum[r.at] * 1000 + 1)
    for (let i = front; i < run.destIdx; i += 1) {
      if (freshHere.has(i)) continue
      // A queue ahead is a claim about arriving. A platform this train is already standing on
      // has said everything it has to say about it: when the board behind the terminus drops a
      // service it is releasing, treating that list as a refusal pins the train on the last
      // platform before its destination instead of letting it finish the run.
      const aheadNow = Math.max(disp, gone)
      const projArr = ms + (cum[i] * 1000 - aheadNow)
      const rivals = rivalsAt(rowsFresh, lane, i, dir, run, projArr)
      if (!rivals) continue
      const first = Math.min(...rivals.map((r) => r.dueMs))
      const short = Math.max(0, first + ARRIVE_MARGIN_MS - ms)
      // A refusal from ahead is a claim about the *section*, not about the platform behind
      // the train. Clamping inside that platform's dwell window draws a marker stopping at a
      // station whose fresh board no longer names the service, which is the picture's one
      // unforgivable lie. So a refusal holds the train at the mouth of the section instead:
      // waiting for a path is exactly what the open data shows, and a platform that still
      // announces the train keeps its own tighter hold from rule 1.
      const hold = cum[i] * 1000 - short
      const behind = reachedIdx(cum, hold)
      const mouth = behind == null ? hold : cum[behind] * 1000 + (behind > 0 ? DWELL_SEC * 1000 : 0) + 1
      ceil = Math.min(ceil, bind(Math.max(hold, mouth)))
      if (projArr < first - DENY_MARGIN_MS) { queueDeny = i; break }
    }
    if (queueDeny >= 0) {
      run.denyRounds = (run.denyRounds ?? 0) + 1
      // The exception is a platform that is looking at the train right now. The queue the
      // next station publishes is made of services already on the run, so a train standing
      // at its own platform with nothing ahead of it — announced at zero minutes this poll —
      // is not contradicted by not yet being named downstream. Holding it there is what the
      // reading says; erasing it is what the boards prove false.
      if (standing) run.denyRounds = 0
      else if (fresh || (run.denyIdx === queueDeny && run.denyRounds >= 2)) { voids = true }
    } else {
      run.denyRounds = 0
    }
    run.denyIdx = queueDeny

    // 3b. Visual approach stand-off: check upcoming intermediate stations reachable
    //     within the next poll horizon (starting from disp, not downstream gone).
    //     When an upcoming station's fresh board still announces nearest >= 2 min,
    //     hold approaching trains at least APPROACH_STANDOFF_KM upstream (bind()
    //     guarantees zero backward movement).
    let standoffCap = null
    const startApproach = targetIdx(dir, Math.max(0, disp)) ?? 1
    for (let i = Math.max(1, startApproach); i < run.destIdx; i += 1) {
      if (cum[i] * 1000 > disp + 90_000 && i > startApproach) break
      const st = lane.order[i]
      if (TERMINI.has(st) || disp >= cum[i] * 1000) continue
      const board = rowsFresh.get(st)
      if (!board) continue
      const dirRows = (board.rows ?? []).filter((r) => r.dir === dir)
      if (!dirRows.length) continue
      const nearest = Math.min(...dirRows.map((r) => r.ttnt ?? 0))
      if (nearest >= 2) {
        const standoffEl = elBehindKm(dir, cum[i] * 1000, APPROACH_STANDOFF_KM)
        const mouth = cum[i - 1] * 1000 + (i - 1 > 0 ? DWELL_SEC * 1000 : 0) + 1
        const cap = bind(Math.max(mouth, standoffEl))
        standoffCap = standoffCap == null ? cap : Math.min(standoffCap, cap)
        ceil = Math.min(ceil, cap)
      }
    }

    // 4. The car's own proven interval, from the differential walk down the line.
    if (car && Number.isFinite(car.intoMaxMs)) {
      ceil = Math.min(ceil, bind(car.intoMaxMs))
    }
    // A platform whose board has been read this round and does not expect this service at this
    // minute is not a platform the train is stopping at. The dwell after an arrival is the
    // model's assumption about the stop, never a reading, so the reading outranks it: the
    // service runs through. Aiming short of that is what draws a train standing at an empty
    // platform while the line has already moved on without it.
    {
      const dtMs = Math.max(0, ms - (run.planAt ?? ms))
      const reach = (obs ?? disp) + dtMs * rateCapFor(dir, Math.max(0, disp))
      const i = reachedIdx(cum, disp)
      for (const j of [i, targetIdx(dir, reach) ?? i + 1]) {
        if (j < 1 || j >= run.destIdx) continue
        const end = cum[j] * 1000 + DWELL_SEC * 1000 + 1000
        if (Math.max(reach, disp) >= cum[j] * 1000 && !(obs != null && obs >= end)) {
          const board = rowsFresh.get(lane.order[j])
          // Either the platform is publishing this service now, or no platform reading is
          // available and the car's own announcement still covers the dwell. Silence from a
          // board that has been read is a refusal; a board nobody refreshed says nothing, and
          // in that case only a positive reading may hold a marker on a platform.
          const announced = (car?.rows ?? []).some((r) => r.at === j && !r.origin && (r.ttnt ?? 1) <= 1 &&
            Math.abs(ms - r.observedAt) <= PROHIBIT_MS)
          // The minute the platform would be reading this service at is measured from wherever
          // the picture actually has it, not from the plan behind it: a marker standing on the
          // platform is announced by the board *now* or not at all.
          const ref = Math.max(obs ?? 0, disp)
          const listed = board
            ? (board.rows ?? []).some((r) => r.dir === dir && r.dest === run.dest &&
              Math.abs(r.dueMs - (ms + Math.max(0, cum[j] * 1000 - ref))) <= RELEASE_TOL_MS)
            : announced
          if (!listed) obs = Math.max(obs ?? 0, Math.min(end, ceil))
        }
      }
    }
    // 4b. The gap the train ahead occupies, in the same ruler. Spacing is a property of the
    //     state, not of the picture: a follower that is allowed to drive into the leader's gap
    //     cannot be pulled back later without moving it backwards, so the gap is a ceiling here
    //     and the two markers can never be drawn inside one train length of each other.
    if (Number.isFinite(space)) {
      const v = bind(space)
      if (v < ceil) ceil = v
    }
    // A platform that has been read again and no longer expects this service at this minute has
    // finished saying what it says. The dwell that follows an arrival is a model constant, never
    // an observation, so it cannot outlive the reading that granted it: holding the marker in the
    // window draws a train standing at a platform the line has already released it from.
    let release = null
    {
      const i = reachedIdx(cum, disp)
      if (i >= 1 && i === run.destIdx - 1) {
        const end = cum[i] * 1000 + DWELL_SEC * 1000 + 2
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
      const cleared = cum[car.loIdx] * 1000 + DWELL_SEC * 1000 + 1000
      if (cleared > ceil) ceil = cleared
    }
    return { ceil, obs, voids, front, release }
  }

  // The end of the dwell window the position `el` is standing inside, or null when the train
  // is running between platforms.
  function parkedDwellEnd(dir, el) {
    const cum = lanes[dir].cum
    const i = reachedIdx(cum, el)
    if (i < 1 || i >= cum.length) return null
    const end = cum[i] * 1000 + DWELL_SEC * 1000
    return el <= end ? end : null
  }

  // Commit a run to its next plan. The position may only move forward; it may be
  // pulled forward only as far as the evidence and one round of capped running
  // allow; and a disagreement is closed at a bounded rate rather than snapped to.
  function commit(run, ms, disp, obs, ceil, fresh, car = null) {
    let room = disp + (fresh ? 0 : Math.max(0, ms - (run.planAt ?? ms)) * rateCapFor(run.dir, Math.max(0, disp)))
    // A plan parked inside a platform's own dwell window is released to its evidence without
    // the catch-up bound, because leaving a station earlier than the model assumed spends no
    // speed at all: the ground it was waiting over is the platform itself.
    const dwellEnd = parkedDwellEnd(run.dir, disp)
    if (dwellEnd != null) {
      // A platform stop spends trip seconds without spending any track, so the window itself
      // is not part of the speed budget: a train the boards have finished with leaves it at the
      // instant the dwell ends and then runs at a speed-capped rate. Restating the catch-up
      // allowance from the far side of the stop (without snapping straight to `obs`) lets the
      // picture honour a departure without ever drawing a train faster than the line lets it go.
      room = Math.max(room, dwellEnd + Math.max(0, ms - (run.planAt ?? ms)) * rateCapFor(run.dir, dwellEnd))
    } else if (disp < 0) {
      // Waiting at the origin terminus spends zero track: once the origin board releases
      // the train (ceil >= 0, obs >= 0), let it enter the first hop immediately instead of
      // staying frozen at disp < 0 for an extra poll cycle.
      // Except while the origin board is still looking at it: a fresh row announcing this
      // service at one minute or more is a platform reading that says the train has not
      // left yet, and the picture may enter the hop when that reading turns to zero or
      // goes silent, never ahead of it.
      const heldRow = car ? originBoardRow(car, ms) : null
      if (!heldRow || (heldRow.ttnt ?? 0) <= 0) room = Math.max(room, 1_000)
    }
    const want = Math.min(obs ?? disp, Math.min(ceil, room))
    const minFresh = run.path?.[0] && TERMINI.has(run.path[0]) ? -SHOW_WAIT_TERMINUS_SEC * 1000 : 0
    const into = fresh ? Math.max(minFresh, want) : Math.max(disp, want)
    const gap = Number.isFinite(obs) ? obs - into : 0
    run.into = into
    run.planAt = ms
    // Asymmetric, because the two directions of disagreement are not the same fact.
    // Evidence ahead of the plan means the boards saw the train go further than the
    // picture has drawn it: close that gap at a capped over-speed, never in one jump.
    // Evidence behind it means the picture is running ahead of what is published, and a
    // train cannot be drawn further than the line admits: slow to a crawl instead of
    // reversing, because reversing is not a thing a train does. With no evidence at all
    // this round the plan holds line speed, since nothing has contradicted it.
    run.rate = Number.isFinite(obs)
      ? Math.max(0, Math.min(rateCapFor(run.dir, Math.max(0, into)), 1 + gap / CATCH_SEC))
      : 1
    // Between two polls the train keeps running at line speed: the boards bound where
    // it may be, they do not hold it still. `up` is therefore the ceiling itself, and
    // it is only ever a ceiling — a plan can stop a train, never push one back.
    run.up = Math.max(into, ceil)
    // A train with no reading this round is not frozen where the last one left it: the
    // line clock of its own evidence keeps running, so the ceiling advances with real
    // time too. Only a board limit may hold a coasting train back.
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

    // Candidates come from the wide window: a station whose board simply has not been
    // re-read yet still published a train, and that train must stay on the picture. The
    // tight window below is what forbids a position, never this one.
    const wide = occWide.tracks(boards, ms, IDENTITY_CAP_MS)
    const rowsFresh = occFresh.rowsByStation(boards, ms)
    roundBoards = rowsFresh
    const spansFresh = occFresh.spans(boards, ms)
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

    // Order first, then spacing: a follower's ceiling is the leader's position, so it
    // is computed last and it may only ever stop a train, never push one back.
    const population = next.filter(Boolean)
    applySpacing(population, ms)
    applyLate(population, ms, hw)
    turnaroundTermini(population, ms, activePickId)
    applyTerminusCapacity(population, ms, activePickId)
    runs = population
    return runs
  }

  // One direction's whole queue: pair this round's cars with the runs already on
  // screen (monotone, because nothing overtakes anything on this line), move each one,
  // mint what the boards prove but nothing represents, retire what the boards deny.
  function step(dir, carList, ms, rowsFresh, spansFresh, hw) {
    const old = runs
      .filter((run) => run.dir === dir)
      .sort((a, b) => (elAt(b, ms) ?? -Infinity) - (elAt(a, ms) ?? -Infinity))
    const pairs = monotoneMatch(old, carList, (run, car) => {
      const el = elAt(run, ms)
      if (!Number.isFinite(el)) return null
      // A train already well down the first hop cannot be the next service still
      // waiting at the origin terminus platform.
      const originRow = originBoardRow(car, ms)
      if (originRow && (originRow.ttnt ?? 0) >= 1 && el > 30_000) return null
      // Identity is answered by the row that is closest to the train already on screen,
      // because one row that matches is that train; the furthest row is what placement
      // obeys. A cross-destination pairing is charged the penalty on both sides of the
      // comparison, so a same-destination train never gets the distance for free.
      const lane = lanes[run.dir]
      let d = Infinity
      for (const r of car.rows ?? []) d = Math.min(d, Math.abs(el - projection(lane, r, ms)))
      if (!Number.isFinite(d)) return null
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

    let leaderEl = null
    let leaderDestEl = Infinity
    // Leaders are resolved first so a follower's ceiling is built from where the train in
    // front of it has actually got to this round.
    for (const run of [...old].sort((a, b) => (elAt(b, ms) ?? -Infinity) - (elAt(a, ms) ?? -Infinity))) {
      const car = carOf.get(run.id) ?? null
      const disp = elAt(run, ms)
      if (!Number.isFinite(disp)) continue
      const space = leaderEl != null && leaderEl < leaderDestEl ? elBehindKm(dir, leaderEl, SAFE_SPACING_KM) : Infinity
      if (run.finishAt != null && ms - run.finishAt > FINISH_LINGER_MS) continue
      const state = carry(run, car, ms)
      // Two silent polls and the service is over: the boards had the chance to name it
      // twice. One silent poll is a dropped request and coasting covers it.
      if (!car && (state.unseen >= 2 || ms - run.seenAt > BLIND_MAX_MS)) continue
      const { ceil, obs, voids, front, release } = limits(state, car, disp, ms, rowsFresh, spansFresh, false, space)
      if (voids && !(car && platformPublishing(car, ms))) continue
      state.lastIdx = front
      // The release that ends an unannounced stop is bounded by the same gap the train ahead
      // occupies: leaving a platform must not mean arriving on another service's tail.
      const bounded = release != null && Number.isFinite(space) ? Math.min(release, space) : release
      commit(state, ms, Math.max(disp, bounded ?? -Infinity), obs, ceil, false, car)
      leaderEl = Math.max(leaderEl ?? -Infinity, state.into)
      leaderDestEl = Math.min(leaderDestEl, lanes[dir].cum[state.destIdx] * 1000)
      if (advance(state, ms, car)) kept.push(state)
    }

    const caps = spanCaps(spansFresh, dir)
    // Every hop already occupied by a train this round's boards corroborate. A train
    // whose destination *is* the far platform does not occupy that hop: it is the queue the
    // boards of that station publish, and the differential never counts it inside the hop.
    const claim = new Map()
    const seated = []
    const seat = (run) => {
      const idx = targetIdx(dir, run.into)
      // Before its departure minute a train holds its platform, not the section ahead.
      if (idx == null || run.into < 0 || run.destIdx <= idx) return null
      claim.set(idx, (claim.get(idx) ?? 0) + 1)
      seated.push({ run, idx })
      return idx
    }
    for (const run of kept) seat(run)

    for (let j = 0; j < carList.length; j += 1) {
      if (matched.has(j)) continue
      const car = carList[j]
      const stage = originStaging(car, ms, hw(dir))
      if (!mintable(car, ms, kept, dir, hw(dir))) continue
      const want = targetIdx(dir, car.intoMs)
      if (car.intoMs >= 0 && want != null && car.destIdx > want && caps.has(want) &&
          (claim.get(want) ?? 0) >= caps.get(want)) continue
      let space = Infinity
      for (const other of kept) {
        if (other.dir !== dir || !Number.isFinite(other.into) || other.into <= car.intoMs + 1) continue
        if (stage && car.intoMs < 0) continue
        space = Math.min(space, elBehindKm(dir, other.into, SAFE_SPACING_KM))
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

    // One train, one marker: fold any twin whose minutes are the same minutes before the
    // occupancy cleanup counts the hop again.
    const survivors = foldTwins(kept, ms, hw)
    if (survivors !== kept) {
      for (const gone of kept) {
        if (survivors.includes(gone)) continue
        const idx = targetIdx(dir, gone.into)
        if (idx != null && claim.has(idx)) claim.set(idx, Math.max(0, (claim.get(idx) ?? 1) - 1))
      }
      kept.length = 0
      kept.push(...survivors)
    }

    // A hop the differentials have just emptied cannot go on holding the cars the
    // picture ran into it. Least-corroborated first, and never a train a board inside
    // that hop still names: that one is evidence against the differential, not for it.
    for (const [idx, cap] of caps) {
      let excess = (claim.get(idx) ?? 0) - cap
      if (excess <= 0) continue
      const group = seated.filter((s) => s.idx === idx)
      group.sort((a, b) => (a.run.unseen ?? 0) - (b.run.unseen ?? 0) ||
        (a.run.readings ?? 0) - (b.run.readings ?? 0) || a.run.createdAt - b.run.createdAt)
      for (const s of group) {
        if (excess <= 0) break
        if (s.run.id === activePickId) continue
        if (s.run.seenAt === ms && (s.run.lastIdx ?? -1) >= idx - 1) continue
        const at = kept.indexOf(s.run)
        if (at >= 0) kept.splice(at, 1)
        excess -= 1
      }
    }

    return kept.sort((a, b) => b.into - a.into)
  }

  // One train, one marker. The differential walk and the estimator's chain can each hand
  // identity a candidate for the same physical service, and the pairing then keeps two runs
  // whose minutes are the same minutes. Two markers inside one train length are never the
  // railway, and pulling one back would be the reversal the picture may not draw, so the
  // duplicate leaves instead: the marker the boards corroborate this round stays, and the
  // senior identity moves onto it so the rider keeps watching one train, not two.
  function foldTwins(list, ms, hw) {
    const dead = new Set()
    for (const dir of DIRS) {
      const headway = hw?.(dir)
      const allowed = Number.isFinite(headway) && headway > 0
        ? Math.min(MERGE_CLOCK_MAX_MS, Math.max(MERGE_CLOCK_MIN_MS, headway * 500))
        : MERGE_CLOCK_MAX_MS
      const queue = list.filter((r) => r.dir === dir)
        .sort((a, b) => (elAt(b, ms) ?? b.into) - (elAt(a, ms) ?? a.into))
      for (let i = 0; i < queue.length; i += 1) {
        if (dead.has(queue[i])) continue
        for (let j = i + 1; j < queue.length; j += 1) {
          if (dead.has(queue[j])) continue
          const a = queue[i]
          const b = queue[j]
          // Sorted front-first on a ruler that maps monotonically to track, so once the
          // queue is further apart than a headway's worth of line there is nothing left to
          // fold against `a`. The window is deliberately wider than the spacing cap: two
          // markers half a kilometre apart while the boards read minutes between them are one
          // train drawn twice, and the cap alone cannot say so.
          if (Math.abs(laneKm(dir, a.into) - laneKm(dir, b.into)) >= TWIN_REACH_KM) break
          if (!sameService(a, b, allowed)) continue
          const keep = (a.seenAt === ms) !== (b.seenAt === ms)
            ? (a.seenAt === ms ? a : b)
            : (a.readings ?? 0) >= (b.readings ?? 0) ? a : b
          const gone = keep === a ? b : a
          // The senior number moves only onto the marker that is further along, so the
          // transfer never reads as a train giving ground back.
          if ((gone.createdAt ?? 0) < (keep.createdAt ?? 0) &&
              (elAt(keep, ms) ?? keep.into) >= (elAt(gone, ms) ?? gone.into) &&
              keep.id !== activePickId && gone.id !== activePickId) {
            keep.id = gone.id
            keep.train.id = gone.id
          }
          dead.add(gone)
        }
      }
    }
    return dead.size ? list.filter((r) => !dead.has(r)) : list
  }

  // Whether two runs are one service: the same line clock, and no platform that named both
  // inside one refresh. A board lists each arriving train once, so two minutes of the same
  // station read in the same poll are two trains — while the same station read two polls
  // apart is the whole point of a line clock and never disproof.
  function sameService(a, b, allowedMs) {
    if (!Number.isFinite(a.into) || !Number.isFinite(b.into)) return false
    if (Math.abs(a.into - b.into) > allowedMs) return false
    const rowsOf = (run) => run.train?.obs ?? []
    const byStation = new Map(rowsOf(a).map((r) => [r.station, r]))
    for (const r of rowsOf(b)) {
      const o = byStation.get(r.station)
      if (!o || !Number.isFinite(r.dueMs) || !Number.isFinite(o.dueMs)) continue
      if (Math.abs((r.observedAt ?? 0) - (o.observedAt ?? 0)) > MERGE_POLL_MS) continue
      // A platform read in one refresh lists each arrival once, so two board minutes of that
      // station seconds apart are two trains. An estimator row is a fitted anchor, not a
      // listing, so it only disproves at the scale of a whole headway.
      const limit = r.origin || o.origin ? MERGE_CHAIN_ROW_MS : MERGE_SAME_ROW_MS
      if (Math.abs(r.dueMs - o.dueMs) > limit) return false
    }
    return true
  }

  // The shape shared by a continued run and a minted one. The row history is the  // train, so destination, platform, delay and board rows all follow the car it
  // matched; a run whose car is absent this round keeps its own.
  function carry(run, car, ms) {
    const dir = run?.dir ?? car?.dir ?? "DOWN"
    const lane = lanes[dir]
    const dest = car?.dest ?? run?.dest ?? (dir === "DOWN" ? "WKS" : "TUM")
    const destIdx = lane.index.get(dest) ?? run?.destIdx ?? lane.order.length - 1
    const path = lane.order.slice(0, destIdx + 1)
    const rows = car?.rows ?? run?.train?.obs ?? []
    const last = rows[rows.length - 1]
    const id = run?.id ?? `m${nextId++}`
    return {
      ...(run ?? {}),
      id,
      dir,
      dest,
      destIdx,
      path,
      plat: car?.plat ?? last?.plat ?? run?.plat ?? "",
      delay: car?.delay ?? last?.delay ?? run?.delay ?? false,
      readings: car?.readings ?? run?.readings ?? rows.length,
      // Rounds without a car of our own: one silent poll is a dropped request, two is a
      // train that left service or a chain that was never real.
      unseen: car ? 0 : (run?.unseen ?? 0) + 1,
      train: {
        id,
        path,
        dest,
        plat: car?.plat ?? last?.plat ?? run?.plat ?? "",
        dir,
        anchor: last?.station ?? path[path.length - 1],
        dueAt: last?.dueAt,
        ttnt: last?.ttnt,
        observedAt: last?.observedAt ?? ms,
        timeType: last?.timeType ?? "A",
        source: last?.source ?? "",
        delay: last?.delay ?? run?.delay,
        t0Ms: ms - (run?.into ?? car?.intoMs ?? 0),
        // The published instant and the row's own provenance travel with it: identity needs
        // to know whether two markers are reading one platform minute or two different ones.
        obs: rows.map((r) => ({
          station: r.station, dest: r.dest, plat: r.plat, ttnt: r.ttnt, dueAt: r.dueAt,
          observedAt: r.observedAt, pinnedDueAt: r.pinnedDueAt, timeType: r.timeType,
          source: r.source, delay: r.delay, dueMs: r.dueMs, origin: r.origin,
        })),
      },
      // Where the boards last proved this car had reached, and whether it was named at
      // all this round: two silent rounds end a service, one does not end a poll.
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

  // A new run appears only where the open data supports one: the differentials place
  // it, or two of its own platforms agree on it, or a board is naming it on a platform
  // this minute, or it sits where no downstream board could ever corroborate it.
  // Whether a platform is publishing this service right now. Only a platform reading
  // counts, never a chain row: a row describes where a train is going, while a board that
  // announces it at zero minutes is looking at the train standing on it. That reading is the
  // strongest placement the open feed gives, and it is what says a trip has begun even when
  // the line clock, still calibrating, would place the departure minutes in the future.
  function platformPublishing(car, ms) {
    return (car.rows ?? []).some((r) => !r.origin &&
      (r.ttnt ?? 1) <= 1 && Math.abs(ms - r.observedAt) <= PROHIBIT_MS)
  }

  // Fresh origin terminus board row (TUM DOWN or WKS UP) for a car, if any.
  function originBoardRow(car, ms) {
    return (car.rows ?? []).find((r) => r.at === 0 && !r.origin &&
      Math.abs(ms - r.observedAt) <= PROHIBIT_MS) ?? null
  }

  // Origin staging window in minutes: min(current headway, 5), floored at 3 min
  // so every origin departure is staged smoothly before ttnt reaches 2 -> 1 -> 0.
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
    // A car whose own clock puts it before its departure has no trip to draw yet: the
    // boards list it minutes ahead, which is a future service, not a train on the line.
    // The lane origin is where that reading inverts: a departure row within the origin
    // staging window (ttnt <= min(headway, 5), unconditionally <= 3) is staged at the
    // origin platform as a `wait` train so it never pops in at ttnt = 1.
    if (car.intoMs < 0 && !platformPublishing(car, ms) && !staged) return false
    // A birth needs a train, not a preview. The open feed only lists a service on the line
    // within the next few minutes, so a car whose every announcement is beyond that horizon is
    // a schedule the boards are showing early: drawing it puts a train on an empty railway.
    const heard = (car.rows ?? []).filter((r) => Math.abs(ms - r.observedAt) <= EVIDENCE_MS)
    if (!platformPublishing(car, ms) && !staged && (!heard.length || Math.min(...heard.map((r) => r.ttnt ?? 0)) > MINT_HORIZON_MIN)) return false
    const fresh = car.rows.filter((r) => Math.abs(ms - r.observedAt) <= PROHIBIT_MS)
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
        // An already-departed train does not block staging the next waiting train at origin.
        if (other.into >= 0) continue
        // Allow dual-platform staging only on distinct platforms when the second train is
        // within 2 min of departure; never duplicate the same waiting train.
        const samePlat = !originRow?.plat || !other.plat || other.plat === originRow.plat
        if (samePlat || Math.abs(other.into - car.intoMs) < 30_000 || (originRow?.ttnt ?? 99) > 2) return false
        continue
      }
      // A birth may not overlap a marker the picture is already drawing, even one that has
      // reached its own destination: it is still on the platform this minute, and a second dot
      // on top of it is the duplicate the phone test showed.
      if (Math.abs(laneKm(dir, other.into) - laneKm(dir, car.intoMs)) < SAFE_SPACING_KM) return false
    }
    return true
  }

  // Position, phase and the derived readouts, once the plan is committed. False means
  // this train has finished its service and leaves the picture.
  function advance(run, ms, car) {
    const pos = place(run, ms)
    if (!pos) return false
    run.km = pos.km
    run.pos = pos
    run.t0 = ms - run.into
    run.train.t0Ms = run.t0
    if (run.t0First == null) run.t0First = run.t0
    if (car) run.lastRow = car.lastRow
    // A platform is passed the moment the train leaves it, whether it stopped there on the
    // boards' word or was only ever drawn running through.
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

  // Same-direction spacing, stated in trip time: a follower may not draw closer than
  // the train ahead of it by a train length. It is a ceiling on the plan, so it can
  // stop a train but never push one backwards.
  function applySpacing(list, ms) {
    for (const dir of DIRS) {
      const queue = list.filter((r) => r.dir === dir).sort((a, b) => (elAt(b, ms) ?? b.into) - (elAt(a, ms) ?? a.into))
      for (let i = 1; i < queue.length; i += 1) {
        const leader = queue[i - 1]
        const follower = queue[i]
        const leadEl = elAt(leader, ms) ?? leader.into
        const el = elAt(follower, ms) ?? follower.into
        // Origin waiting trains and leaders standing on their destination platform do not hold the line.
        if (leadEl <= 0 || el < 0) continue
        if (leadEl >= lanes[dir].cum[leader.destIdx] * 1000) continue
        const behind = elBehindKm(dir, leadEl, SAFE_SPACING_KM)
        follower.up = Math.max(el, Math.min(follower.up ?? Infinity, behind))
        follower._at = null
      }
    }
  }

  // No timetable behind these trains, so no "late": only how much longer the gap to
  // the train in front is than the line's measured headway.
  function applyLate(list, ms, hw) {
    for (const dir of DIRS) {
      const queue = list.filter((r) => r.dir === dir).sort((a, b) => (elAt(a, ms) ?? a.into) - (elAt(b, ms) ?? b.into))
      for (let i = 0; i < queue.length; i += 1) {
        const run = queue[i]
        const headway = hw(dir)
        const gap = i > 0 && Number.isFinite(headway)
          ? ((elAt(run, ms) ?? run.into) - (elAt(queue[i - 1], ms) ?? queue[i - 1].into)) / 1000
          : null
        const excess = gap != null && gap > headway && gap < headway * 2.5 ? gap - headway : 0
        run.late = { sec: Math.round(excess / 5) * 5, source: "spacing", parts: { spacing: excess } }
      }
    }
  }

  // Dual-terminus physical turnaround handoff (TUM: UP -> DOWN, WKS: DOWN -> UP):
  // when an incoming train has arrived at a terminus and an opposite-direction wait
  // train is staged there without a prior turnaround link, hand off the physical
  // train (preferring matching platform, then oldest arrived) so the arrived train
  // smoothly becomes the next departure instead of lingering and vanishing.
  function turnaroundTermini(list, ms, pickId) {
    const pairs = [
      { term: "TUM", inDir: "UP", outDir: "DOWN" },
      { term: "WKS", inDir: "DOWN", outDir: "UP" },
    ]
    const consumed = new Set()
    for (const { term, inDir, outDir } of pairs) {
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

  // A terminus platform stands two trains; a third means one has been sitting there
  // past a turn-around without ever turning, which the picture cannot show. Oldest
  // first out, never the train the rider is watching, never one still inside its own
  // minimum hold.
  function applyTerminusCapacity(list, ms, pickId) {
    const parked = new Map()
    for (const run of list) {
      const at = run.pos?.from
      if (!at || (run.pos.phase !== "arrived" && run.pos.phase !== "wait")) continue
      if (!TERMINI.has(at) && run.dest !== at) continue
      const hold = TERMINI.has(at) ? TERMINAL_MIN_HOLD_SEC : SHORT_TERMINAL_HOLD_SEC
      const age = (ms - (run.arrivedAt ?? ms)) / 1000
      const key = `${at}|${run.plat ?? ""}`
      const group = parked.get(key) ?? []
      group.push({ run, age, evictable: age >= hold && run.id !== pickId })
      parked.set(key, group)
    }
    for (const group of parked.values()) {
      const cap = TERMINI.has(group[0].run.pos.from) ? TERMINUS_MAX_ARRIVED : 1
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

  // Advance every run to `ms` and hand back what is drawable. Positions come from the
  // plan, never from a per-frame target, so any frame rate traces the same path; the
  // only frame-time adjustment left is the cosmetic one that keeps chips apart, and
  // even that may not undo a kilometre.
  function frame(ms, pickId = undefined) {
    if (pickId !== undefined) activePickId = pickId ?? null
    if (!Number.isFinite(ms)) return []
    const visible = []
    for (const run of runs) {
      if (run.finishAt != null && ms - run.finishAt > FINISH_LINGER_MS) continue
      const pos = place(run, ms)
      if (!pos || !visibleRun({ ...run, pos })) continue
      visible.push({ run, pos, el: run._el, km: pos.km })
    }
    const out = []
    for (const dir of DIRS) {
      // Front-first: DOWN runs towards the large end of the mileage, UP towards zero.
      const queue = visible
        .filter((item) => item.run.dir === dir)
        .sort((a, b) => (dir === "DOWN" ? b.km - a.km : a.km - b.km))
      let leadEl = null
      for (const item of queue) {
        const { run } = item
        let el = item.el
        let km = item.km
        let placed = item.pos
        // The train further from its destination is the one a hold belongs to, and a hold
        // is a ceiling: `into` stays where the plan committed, so the drawing can be
        // pinned without ever being made to give ground back. The next poll re-anchors the
        // plan from the held position, which is why a released train continues from here
        // instead of owing back the trip time it spent waiting.
        let held = false
        if (leadEl != null && leadEl > 0 && el >= 0 && placed.phase !== "wait") {
          const behind = elBehindKm(dir, leadEl, SAFE_SPACING_KM)
          const cap = Math.max(behind, run.into)
          // Never below what this frame already drew either: a hold that could only be
          // applied by undoing ground is not a hold, it is the reversal the phone caught.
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
        // A marker held behind another is, physically, still making the run it was drawn
        // stopping out of: a chip parked outside a station is what the phone showed.
        if (held && placed.phase !== "run" && placed.from !== run.dest) {
          const g = hopAhead(dir, el)
          if (g) {
            placed = {
              ...placed,
              phase: "run",
              from: g.from,
              to: g.to,
              km,
              secsToNext: Math.max(1, (lanes[dir].cum[g.idx] * 1000 - el) / 1000),
            }
          }
        }
        if (el > 0 && placed.phase !== "wait") leadEl = el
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

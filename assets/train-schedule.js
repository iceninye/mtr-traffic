// One train's arrival times along the whole line, in clock hours.
//
// Everything here is derived from what the page already knows from the public
// arrival boards, in three levels of confidence, so a time is never invented
// when the open feed states one:
//
//   seen    the train was drawn passing that station during this page session
//   board   a published board reading is chained to this train (the feed's own
//           arrival minute for it)
//   model   neither of those: back-filled or forward-projected from the train's
//           fitted departure time through lib/tml-model.js, whose per-hop run
//           times are learned from those same public boards
//
// Past the terminus the train reverses. MTR publishes no turn duration, so the
// first departure on the opposite platform is chosen from public data alone, in
// tiers (see returnLeg): a published board time at that platform, else the
// cadence measured there, else the fixed engineering buffer below. Those times
// are estimates and are shown with a "~" so they can never be read as published.
//
// Pure functions: no DOM and no app state, so tools/validate_model.mjs can
// assert them offline.

// Driver change of end plus walking the platform: our own engineering estimate,
// used only as a floor. Not an MTR-published figure (docs/ALGORITHM.md).
export const TURN_MIN_SEC = 120
// A board only shows a few minutes ahead, and lib/mtr-feed.js drops readings
// older than 180 s, so nothing published can be trusted beyond this window.
export const SCHED_HORIZON_MS = 300_000
// A station-to-station gap smaller than this dwell is physically impossible.
export const DWELL_SEC = 30
// Headways outside this range are not a service cadence: 60 s is tighter than
// the line ever runs, 900 s is a gap between trains rather than a beat.
const CADENCE_MIN_SEC = 60
const CADENCE_MAX_SEC = 900
// The last published departure may be this many headways before the wanted
// time; beyond that the platform has moved on to something else.
const CADENCE_STALE = 3

// Millisecond clock -> "HH:MM" in Hong Kong time (the whole app is HKT).
export function hhmm(ms) {
  if (!Number.isFinite(ms)) return "—"
  return new Date(ms + 8 * 3_600_000).toISOString().slice(11, 16)
}

function isFiniteAt(value) {
  return Number.isFinite(value?.at)
}

// Force a leg forward in time: each station at least one dwell after the one
// before. Only ever nudges a value that measurement made impossible.
function monotonic(rows) {
  const out = []
  rows.forEach((row, i) => {
    const floor = i === 0 ? -Infinity : out[i - 1].at + DWELL_SEC * 1000
    out.push(isFiniteAt(row) ? { ...row, at: Math.max(row.at, floor) } : row)
  })
  return out
}

// Which platform face a destination belongs to: the direction the train runs.
function sideOf(model, from, dest) {
  const a = model.km(from)
  const b = model.km(dest)
  if (a == null || b == null) return null
  return b > a ? "DOWN" : "UP"
}

// The outward leg. Board readings (obs) are the feed's own minutes and win over
// the model; times seen passing during this session win over both, because they
// are what the diagram actually drew.
function outwardLeg(run, ctx) {
  const path = run.train?.path ?? []
  const cum = ctx.model.cumArrival(path)
  const t0 = Number.isFinite(run.t0) ? run.t0 : Number.isFinite(run.train?.t0Ms) ? run.train.t0Ms : null
  const rows = path.map((code, i) => ({
    code,
    at: Number.isFinite(t0) ? t0 + cum[i] * 1000 : null,
    kind: "model",
    tilde: false,
  }))

  for (const o of run.train?.obs ?? []) {
    const i = path.indexOf(o.station)
    if (i < 0 || !Number.isFinite(o.dueAt)) continue
    const extra = o.timeType === "D" && i > 0 ? DWELL_SEC * 1000 : 0
    rows[i] = { code: path[i], at: ctx.model.boardDueMs(o) + extra, kind: "board", tilde: false }
  }

  for (const [code, ms] of run.passes ?? []) {
    const i = path.indexOf(code)
    if (i < 0 || !Number.isFinite(ms)) continue
    rows[i] = { code: path[i], at: ms, kind: "seen", tilde: false }
  }

  return monotonic(rows)
}

function median(values) {
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  return sorted.length ? sorted[sorted.length >> 1] : null
}

// The first departure on the opposite platform after the train has turned round,
// allocated 1-to-1 in FIFO arrival order at the terminus so earlier-arrived
// and earlier-approaching trains (plus trains already waiting on the opposite
// platform) claim earlier slots and two trains never collide on one departure.
//
// tier 1 (board):   a published board time at that platform at or after the
//                   earliest possible release; the feed says when it leaves.
// tier 2 (cadence): the platform's own measured spacing between published
//                   departures, stepped forward from its last one.
// tier 3 (model):   no usable train on that platform (last service has gone, or
//                   the board is withheld) — the buffer alone, or nothing.
function returnLeg(run, term, arriveTerm, ctx, now) {
  const opp = sideOf(ctx.model, term, term === "WKS" ? "TUM" : "WKS")
  // Only a reading from the current pass can anchor a departure: a board older
  // than its own horizon no longer says anything about what leaves next.
  const horizon = Math.max(ctx.newestAt ?? 0, now - 20_000) + SCHED_HORIZON_MS
  const rows = (ctx.observations ?? []).filter((o) => {
    if (o.station !== term || !Number.isFinite(o.dueAt)) return false
    return sideOf(ctx.model, term, o.dest) === opp
  })

  // Deduplicate opposite-platform departures within 5 s.
  const rawDeps = rows.map((o) => ctx.model.boardDueMs(o)).filter(Number.isFinite).sort((a, b) => a - b)
  const deps = []
  for (const ms of rawDeps) {
    if (!deps.length || ms - deps[deps.length - 1] >= 5_000) deps.push(ms)
  }

  // Opposite-platform trains already in "wait" at this terminus already occupy
  // their own departure slots; incoming trains must not steal them.
  const usedSlots = new Set()
  for (const r of ctx.runs ?? []) {
    if (r.pos?.phase === "wait" && r.pos.from === term && r.dir === opp) {
      const depMs = now + (r.pos.secsToNext ?? 0) * 1000
      let bestIdx = -1
      let bestDiff = 45_000
      deps.forEach((ms, i) => {
        if (usedSlots.has(i)) return
        const diff = Math.abs(ms - depMs)
        if (diff <= bestDiff) {
          bestDiff = diff
          bestIdx = i
        }
      })
      if (bestIdx >= 0) usedSlots.add(bestIdx)
    }
  }

  // Build FIFO arrival queue for this terminus: all arrived trains at term
  // (excluding trains already in "wait" there) and all trains heading to term.
  const queue = []
  const seenIds = new Set()
  const addCandidate = (r, arrMs) => {
    if (!Number.isFinite(arrMs) || seenIds.has(r.id)) return
    seenIds.add(r.id)
    queue.push({ id: r.id, arr: arrMs })
  }
  addCandidate(run, arriveTerm)
  for (const r of ctx.runs ?? []) {
    if (r.id === run.id || r.dest !== term) continue
    if (r.pos?.phase === "wait" && r.pos.from === term) continue
    if (r.pos?.phase === "arrived" && r.pos.from === term) {
      addCandidate(r, Number.isFinite(r.arrivedAt) ? r.arrivedAt : now)
      continue
    }
    const leg = outwardLeg(r, ctx)
    const last = leg[leg.length - 1]
    if (last && Number.isFinite(last.at)) addCandidate(r, last.at)
  }
  queue.sort((a, b) => (a.arr - b.arr) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0))

  const gaps = deps.slice(1).map((v, i) => (v - deps[i]) / 1000)
  let step = median(gaps)
  if (!step || step < CADENCE_MIN_SEC || step > CADENCE_MAX_SEC) step = ctx.measured?.[opp] ?? null
  const validStep = step && step >= CADENCE_MIN_SEC && step <= CADENCE_MAX_SEC ? step : null

  let lastAssigned = -Infinity
  for (const q of queue) {
    const want = q.arr + TURN_MIN_SEC * 1000
    let leave = null
    let returnSource = "none"

    const boardIdx = deps.findIndex((ms, i) => !usedSlots.has(i) && ms >= want && ms <= horizon && ms > lastAssigned + 30_000)
    if (boardIdx >= 0) {
      usedSlots.add(boardIdx)
      leave = deps[boardIdx]
      returnSource = "board"
    } else if (validStep && deps.length) {
      const anchor = Math.max(lastAssigned > 0 ? lastAssigned : -Infinity, deps[deps.length - 1])
      const minNeeded = Math.max(want, lastAssigned > 0 ? lastAssigned + validStep * 1000 : want)
      const hops = Math.max(1, Math.ceil((minNeeded - anchor) / 1000 / validStep))
      if (hops <= CADENCE_STALE || lastAssigned > 0) {
        leave = Math.max(minNeeded, anchor + hops * validStep * 1000)
        returnSource = "cadence"
      }
    } else if (validStep) {
      leave = Math.max(want, lastAssigned > 0 ? lastAssigned + validStep * 1000 : want)
      returnSource = "model"
    }

    if (leave != null) lastAssigned = leave
    if (q.id === run.id) {
      return {
        leave,
        returnSource,
        turnSec: leave != null ? (leave - q.arr) / 1000 : null,
      }
    }
  }
  return { leave: null, returnSource: "none", turnSec: null }
}

// The reverse path from the terminus, from the public route list.
function reversePath(ctx, term) {
  const route = (ctx.routes ?? []).find((r) => r.stations?.[0] === term)
  return route ? [...route.stations] : null
}

/**
 * Build one train's full-line arrival times.
 *
 * @param run tracker run ({ id, dir, dest, t0, pos, train, passes })
 * @param ctx { model, network, routes, observations, measured, newestAt, now, runs }
 * @returns { leg, return, term, shortTrip, returnSource, turnSec, arriveTerm, leave }
 */
export function buildSchedule(run, ctx) {
  const now = ctx.now ?? Date.now()
  const downDir = run.dir === "UP" ? "DOWN" : "UP"
  const leg = outwardLeg(run, ctx)
  const term = run.dest
  const last = leg[leg.length - 1]
  const arriveTerm = last && Number.isFinite(last.at) ? last.at : null
  const out = {
    leg,
    return: null,
    term,
    shortTrip: term !== "TUM" && term !== "WKS",
    returnSource: "none",
    turnSec: null,
    arriveTerm,
    leave: null,
    downDir,
  }
  // A trip that stops short of a terminus has no published evidence of what it
  // does next, so there is no return leg to estimate at all.
  if (out.shortTrip || arriveTerm == null) return out

  const turn = returnLeg(run, term, arriveTerm, ctx, now)
  out.leave = turn.leave
  out.turnSec = turn.turnSec
  out.returnSource = turn.returnSource
  const path = turn.leave == null ? null : reversePath(ctx, term)
  if (!path) return out

  const cum = ctx.model.cumArrival(path)
  out.return = monotonic(path.map((code, i) => ({
    code,
    at: turn.leave + cum[i] * 1000,
    kind: turn.returnSource === "board" ? "board" : "model",
    tilde: true,
  })))
  return out
}

// How many stations of the outward leg the train has already been drawn past.
export function passedCount(leg, now) {
  return leg.filter((row) => Number.isFinite(row.at) && row.at <= now).length
}

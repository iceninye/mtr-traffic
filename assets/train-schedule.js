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
// first departure on the opposite platform is booked against a DEPARTURE GRID
// for that platform (see returnLeg): a published board row at that face, else the
// platform's own measured cadence stepped forward in whole beats, else — with no
// rows at all — the fixed engineering buffer below. The grid is anchored once on
// the real published rows and never truncated at an arbitrary horizon: a train
// beyond the last board reading keeps its own beat at the line's measured
// headway, so successive services are not pushed further and further apart. Those
// times are estimates and are shown with a "~" so they can never be read as published.
//
// Pure functions: no DOM and no app state, so tools/validate_model.mjs can
// assert them offline.

// Driver change of end plus walking the platform: our own engineering estimate,
// used only as a floor. Not an MTR-published figure (docs/ALGORITHM.md).
export const TURN_MIN_SEC = 180
// Single-platform termini (e.g. WHA, POA, SUN, DIS, AWE, HOK) clear and reverse
// on one track, where our floor is slightly shorter than a 2-platform terminus.
export const SINGLE_PLAT_TURN_MIN_SEC = 120

export function turnMinSec(model, term) {
  return model?.terminusPlatforms?.(term) === 1 ? SINGLE_PLAT_TURN_MIN_SEC : TURN_MIN_SEC
}

// A station-to-station gap smaller than this dwell is physically impossible.
export const DWELL_SEC = 30
// Headways outside this range are not a service cadence: 60 s is tighter than
// the line ever runs, 900 s is a gap between trains rather than a beat.
const CADENCE_MIN_SEC = 60
const CADENCE_MAX_SEC = 900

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
  if (model.dirOf) return model.dirOf(from, dest)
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

// The first departure on the opposite platform after the train has turned round.
//
// A terminus board only reaches a few minutes ahead, so most turnarounds have to
// be estimated past the published rows. The opposite platform is modelled as a
// DEPARTURE GRID anchored once on its real published rows:
//
//   board:    a published departure clock at or after the earliest possible
//             release, used directly. The feed says when that train leaves.
//   cadence:  past the LAST published clock, the platform's own measured spacing
//             (line-wide headway when the board is too thin to show one), stepped
//             forward in whole beats until it clears the wanted time and sits
//             strictly behind the previous booked departure.
//   model:    no rows at all on that platform, or projecting onto the stale comb
//             would push a train beyond a realistic turnaround window — commit
//             to the release buffer itself, still strictly behind the one before.
//
// Trains are booked strictly 1-to-1 in FIFO arrival order behind any trains
// already sitting in the terminus departure pool (`wait` or departure-side
// `dwell` at `term`). Every booking is at least MIN_SLOT_MS after the previous
// one so no two trains ever collide on one departure.
const MIN_SLOT_MS = 30_000

function returnLeg(run, term, arriveTerm, ctx, now) {
  const opp = ctx.model.termini?.[term]?.outDir ?? (run.dir === "UP" ? "DOWN" : "UP")
  const minTurnSec = turnMinSec(ctx.model, term)
  const turnFloorMs = minTurnSec * 1000
  const rows = (ctx.observations ?? []).filter((o) => {
    if (o.station !== term || !Number.isFinite(o.dueAt)) return false
    return (o.dir || sideOf(ctx.model, term, o.dest)) === opp
  })

  // Published opposite-platform departures, deduplicated to at least a slot apart.
  const rawDeps = rows.map((o) => ctx.model.boardDueMs(o)).filter(Number.isFinite).sort((a, b) => a - b)
  const deps = []
  for (const ms of rawDeps) {
    if (!deps.length || ms - deps[deps.length - 1] >= MIN_SLOT_MS) deps.push(ms)
  }

  // Cadence is the platform's own spacing between published departures; when the
  // board is too thin to show one, the line-wide measured headway stands in.
  const gaps = deps.slice(1).map((v, i) => (v - deps[i]) / 1000)
  const lineHwSec = ctx.measured?.[opp] ?? null
  let step = median(gaps)
  if (!step || step < CADENCE_MIN_SEC || step > CADENCE_MAX_SEC) step = lineHwSec
  if (Number.isFinite(lineHwSec) && lineHwSec >= CADENCE_MIN_SEC && step > lineHwSec) step = lineHwSec
  const cadenceMs = step && step >= CADENCE_MIN_SEC && step <= CADENCE_MAX_SEC ? step * 1000 : null

  // Reserve trains already sitting in the terminus departure pool: both `wait`
  // trains and departure-side `dwell` trains heading in `opp`.
  const isPoolTrain = (r) =>
    r.pos?.from === term &&
    (r.pos.phase === "wait" || (r.pos.phase === "dwell" && r.dir === opp))

  const used = new Set()
  const idle = []
  const poolIds = new Set()
  let poolLastDep = -Infinity
  for (const r of ctx.runs ?? []) {
    if (!isPoolTrain(r)) continue
    poolIds.add(r.id)
    const depMs = now + (r.pos.secsToNext ?? 0) * 1000
    let best = -1
    let bestDiff = 45_000
    deps.forEach((ms, i) => {
      if (used.has(i)) return
      const diff = Math.abs(ms - depMs)
      if (diff <= bestDiff) { bestDiff = diff; best = i }
    })
    if (best >= 0) {
      used.add(best)
      if (deps[best] > poolLastDep) poolLastDep = deps[best]
    } else {
      idle.push(depMs)
      if (depMs > poolLastDep) poolLastDep = depMs
    }
  }
  if (idle.length) {
    const idleSet = new Set(idle)
    for (const ms of idle) deps.push(ms)
    deps.sort((a, b) => a - b)
    deps.forEach((ms, i) => { if (idleSet.has(ms)) used.add(i) })
  }
  const poolCount = poolIds.size

  // FIFO queue of every inbound train bound for this terminus, ordered by its
  // projected arrival time (ties broken by run id for cross-call determinism).
  const queue = []
  const seenIds = new Set()
  const addCandidate = (id, arrMs) => {
    if (!Number.isFinite(arrMs) || seenIds.has(id)) return
    seenIds.add(id)
    queue.push({ id, arr: arrMs })
  }
  addCandidate(run.id, arriveTerm)
  for (const r of ctx.runs ?? []) {
    if (r.id === run.id || r.dest !== term) continue
    if (poolIds.has(r.id)) continue
    const leg = outwardLeg(r, ctx)
    const last = leg[leg.length - 1]
    if (last && Number.isFinite(last.at)) addCandidate(r.id, last.at)
  }
  queue.sort((a, b) => (a.arr - b.arr) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  // Cap extrapolation beat at the observed arrival pace so ramp-up/thin-out
  // bursts do not march every late train onto a stale coarse cadence.
  const arrSecs = queue.map((q) => q.arr).filter(Number.isFinite).sort((a, b) => a - b)
  const arrGaps = arrSecs.slice(1).map((v, i) => (v - arrSecs[i]) / 1000)
    .filter((g) => g >= CADENCE_MIN_SEC && g <= CADENCE_MAX_SEC)
  const arrivalPaceMs = arrGaps.length ? median(arrGaps) * 1000 : null
  let beatMs = cadenceMs
  if (Number.isFinite(arrivalPaceMs) && beatMs != null && arrivalPaceMs < beatMs) beatMs = arrivalPaceMs
  if (beatMs != null && beatMs < MIN_SLOT_MS) beatMs = MIN_SLOT_MS

  // Keep published-board tolerance to one cadence and cap wait at maxTurnMs so
  // far-out departure rows belonging to later trains are never grabbed early.
  const boardTol = cadenceMs ?? Infinity
  const firstSlot = (lo, want, arr, prevLeave) => {
    const maxTurnMs = beatMs != null ? Math.max(11 * 60_000, beatMs * 2.0) : Infinity
    for (let i = 0; i < deps.length; i += 1) {
      if (!used.has(i) && deps[i] >= lo && deps[i] - lo <= boardTol && deps[i] - arr <= maxTurnMs) {
        return { leave: deps[i], source: "board", take: () => used.add(i) }
      }
    }
    if (beatMs == null) return null
    if (deps.length) {
      const anchor = deps[deps.length - 1]
      const minExtLo = Math.max(want, Number.isFinite(prevLeave) ? prevLeave + beatMs : -Infinity)
      const hops = Math.max(1, Math.ceil((minExtLo - anchor) / beatMs))
      const grid = anchor + hops * beatMs
      if (grid - arr <= maxTurnMs && grid >= lo) {
        return { leave: grid, source: "cadence", take: () => {} }
      }
      return { leave: lo, source: "model", take: () => {} }
    }
    const candidate = Math.max(want, Number.isFinite(prevLeave) ? prevLeave + beatMs : -Infinity)
    if (candidate - arr <= maxTurnMs && candidate >= lo) {
      return { leave: candidate, source: "model", take: () => {} }
    }
    return { leave: lo, source: "model", take: () => {} }
  }

  let lastAssigned = poolLastDep
  for (let idx = 0; idx < queue.length; idx += 1) {
    const q = queue[idx]
    const want = q.arr + turnFloorMs
    const lo = Math.max(want, Number.isFinite(lastAssigned) ? lastAssigned + MIN_SLOT_MS : -Infinity)
    const slot = firstSlot(lo, want, q.arr, lastAssigned)
    if (slot) { slot.take(); lastAssigned = slot.leave }
    if (q.id === run.id) {
      const queueAhead = poolCount + idx
      return {
        leave: slot?.leave ?? null,
        returnSource: slot?.source ?? "none",
        turnSec: slot ? (slot.leave - q.arr) / 1000 : null,
        queueAhead,
        queuePos: queueAhead + 1,
        turnMinSec: minTurnSec,
      }
    }
  }
  return {
    leave: null,
    returnSource: "none",
    turnSec: null,
    queueAhead: poolCount,
    queuePos: poolCount + 1,
    turnMinSec: minTurnSec,
  }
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
 * @returns { leg, return, term, shortTrip, returnSource, turnSec, arriveTerm, leave, queueAhead, queuePos, turnMinSec }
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
    shortTrip: ctx.model.isTerminus ? !ctx.model.isTerminus(term) : (term !== "TUM" && term !== "WKS"),
    returnSource: "none",
    turnSec: null,
    arriveTerm,
    leave: null,
    queueAhead: 0,
    queuePos: null,
    turnMinSec: null,
    downDir,
  }
  // A trip that stops short of a terminus has no published evidence of what it
  // does next, so there is no return leg to estimate at all.
  if (out.shortTrip || arriveTerm == null) return out

  const turn = returnLeg(run, term, arriveTerm, ctx, now)
  out.leave = turn.leave
  out.turnSec = turn.turnSec
  out.returnSource = turn.returnSource
  out.queueAhead = turn.queueAhead
  out.queuePos = turn.queuePos
  out.turnMinSec = turn.turnMinSec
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

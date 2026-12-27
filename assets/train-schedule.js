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
export const TURN_MIN_SEC = 120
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
// be estimated past the published rows. Rather than truncate usable services at
// an arbitrary horizon — or slide the anchor forward so every successive train
// is pushed one more synthetic headway (which is what produced 15–90 minute
// "waits" for trains that really turn in a couple) — the opposite platform is
// modelled as a DEPARTURE GRID anchored once on its real published rows:
//
//   board:    a published departure clock at or after the earliest possible
//             release, used directly. The feed says when that train leaves.
//   cadence:  past the LAST published clock, the platform's own measured spacing
//             (line-wide headway when the board is too thin to show one), stepped
//             forward in whole beats until it clears the wanted time.
//   model:    no rows at all on that platform, but the line still measures a
//             cadence — commit to the release buffer itself.
//
// Trains are booked strictly 1-to-1 in FIFO arrival order. Every opposite-platform
// train already idling keeps its own slot, each arriving train takes the earliest
// still-free slot at or after its arrival plus the turnaround buffer, and every
// booking is at least MIN_SLOT_MS after the previous one. So no slot is
// double-booked, no two trains collide on one departure, and nothing drifts the
// grid anchor itself — the wait stays within one cadence of the public buffer.
const MIN_SLOT_MS = 30_000

function returnLeg(run, term, arriveTerm, ctx, now) {
  const opp = sideOf(ctx.model, term, term === "WKS" ? "TUM" : "WKS")
  const rows = (ctx.observations ?? []).filter((o) => {
    if (o.station !== term || !Number.isFinite(o.dueAt)) return false
    return sideOf(ctx.model, term, o.dest) === opp
  })

  // Published opposite-platform departures, deduplicated to at least a slot apart.
  const rawDeps = rows.map((o) => ctx.model.boardDueMs(o)).filter(Number.isFinite).sort((a, b) => a - b)
  const deps = []
  for (const ms of rawDeps) {
    if (!deps.length || ms - deps[deps.length - 1] >= MIN_SLOT_MS) deps.push(ms)
  }

  // Cadence is the platform's own spacing between published departures; when the
  // board is too thin to show one, the line-wide measured headway stands in.
  // A terminus can only turn round trains the line keeps feeding it, so its own
  // board (which may only list the first couple of services) is never allowed to
  // read sparser than that through headway — otherwise a queue of real trains
  // each waiting "one platform beat" drifts into a phantom 15–90 minute layover.
  // Outside a service cadence there is no grid to extend.
  const gaps = deps.slice(1).map((v, i) => (v - deps[i]) / 1000)
  const lineHwSec = ctx.measured?.[opp] ?? null
  let step = median(gaps)
  if (!step || step < CADENCE_MIN_SEC || step > CADENCE_MAX_SEC) step = lineHwSec
  if (Number.isFinite(lineHwSec) && lineHwSec >= CADENCE_MIN_SEC && step > lineHwSec) step = lineHwSec
  const cadenceMs = step && step >= CADENCE_MIN_SEC && step <= CADENCE_MAX_SEC ? step * 1000 : null

  // Trains already sitting on a departure platform at this terminus occupy their
  // own beat. A wait train that the feed can place against a published row keeps
  // that row; one the board has not listed yet still takes the earliest beat at
  // or after its own release, so it is booked as a real occupant in EVERY call.
  // Without this the idling train is invisible to an inbound train's queue and
  // both are handed the same departure minute (the slot-collision red line).
  const used = new Set()
  const idle = []
  for (const r of ctx.runs ?? []) {
    if (r.pos?.phase !== "wait" || r.pos.from !== term) continue
    const depMs = now + (r.pos.secsToNext ?? 0) * 1000
    let best = -1
    let bestDiff = 45_000
    deps.forEach((ms, i) => {
      if (used.has(i)) return
      const diff = Math.abs(ms - depMs)
      if (diff <= bestDiff) { bestDiff = diff; best = i }
    })
    if (best >= 0) used.add(best)
    else idle.push(depMs)
  }
  // A waiting train the board has not listed yet is still physically present and
  // will clear on its own beat. Book that beat as an occupied (virtual) row so an
  // inbound train cannot be handed the same departure minute, without pulling the
  // idling train into the arrival FIFO (which would delay the inbound queue).
  if (idle.length) {
    const idleSet = new Set(idle)
    for (const ms of idle) deps.push(ms)
    deps.sort((a, b) => a - b)
    deps.forEach((ms, i) => { if (idleSet.has(ms)) used.add(i) })
  }

  // The FIFO queue of everything that turns at this terminus: this train plus every
  // other train bound for it, ordered by when it becomes available. It is built
  // BEFORE the grid is fixed, because the queue's own arrival spacing is the
  // strongest evidence of how fast this platform can actually turn stock.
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
    // A train already sitting on the departure platform is booked through the
    // `idle` reservation above, so it must not also enter the arrival FIFO.
    if (r.pos?.phase === "wait" && r.pos.from === term) continue
    // Every other train turns at its PROJECTED arrival — the exact same value
    // buildSchedule computes for that train when it is the focal run. Using the
    // raw `arrivedAt` clock here instead would make the queue order (and so the
    // shared booking) depend on which train is focal, letting two trains be
    // handed the same departure minute across separate calls — the clash.
    const leg = outwardLeg(r, ctx)
    const last = leg[leg.length - 1]
    if (last && Number.isFinite(last.at)) addCandidate(r.id, last.at)
  }
  queue.sort((a, b) => (a.arr - b.arr) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  // How fast trains really reach this terminus: the median gap between the
  // consecutive arrivals we can already see. A terminus cannot turn stock slower
  // than the line feeds it, so during a headway change (early ramp-up, evening
  // thin-out) the published board/EMA cadence can read far coarser than the true
  // arrival pace. Stepping the whole queue on that stale beat is what dragged
  // every train behind it one coarse beat further and invented the 15–30 min
  // "turnarounds". Cap the extrapolation beat at the real arrival pace.
  const arrSecs = queue.map((q) => q.arr).filter(Number.isFinite).sort((a, b) => a - b)
  const arrGaps = arrSecs.slice(1).map((v, i) => (v - arrSecs[i]) / 1000)
    .filter((g) => g >= CADENCE_MIN_SEC && g <= CADENCE_MAX_SEC)
  const arrivalPaceMs = arrGaps.length ? median(arrGaps) * 1000 : null
  let beatMs = cadenceMs
  if (Number.isFinite(arrivalPaceMs) && beatMs != null && arrivalPaceMs < beatMs) beatMs = arrivalPaceMs
  if (beatMs != null && beatMs < MIN_SLOT_MS) beatMs = MIN_SLOT_MS

  // Earliest free slot at or after `lo`. A real published departure is used
  // directly, but only when it lands within one cadence of this train's earliest
  // release: the terminus board lists several services ahead, and a row further
  // out belongs to a later train, not to the one that just walked in. Taking it
  // anyway is exactly what invented long "turnarounds" for trains that really
  // leave a couple of minutes after arriving.
  //
  // Past the published rows the platform's own beat is extrapolated — but only for
  // a bounded horizon. A comb projected many beats past its last observed tooth is
  // no longer evidence about THIS stock: a queue longer than the line's throughput
  // would march every late train one tooth further and manufacture a 15–30 minute
  // layover for a train that really turns in two. Beyond the horizon the honest
  // answer is the train's own release (`want`), still spaced from the one before
  // so nothing collides. The anchor never advances with the bookings.
  const boardTol = cadenceMs ?? Infinity
  const MAX_GRID_BEATS = 4
  const firstSlot = (lo, want) => {
    for (let i = 0; i < deps.length; i += 1) {
      if (!used.has(i) && deps[i] >= lo && deps[i] - lo <= boardTol) return { leave: deps[i], source: "board", take: () => used.add(i) }
    }
    if (beatMs == null) return null
    if (deps.length) {
      const anchor = deps[deps.length - 1]
      const hops = Math.max(1, Math.ceil((lo - anchor) / beatMs))
      const grid = anchor + hops * beatMs
      // Honour the published rhythm only while its next beat is within one beat of
      // THIS train's own earliest-departable time AND inside the horizon where the
      // comb still tracks real stock. Bounding the beat against `want` (not the
      // queue-pushed `lo`) is what stops a ramp-up burst — where several trains
      // arrive inside one published headway — from marching every late train one
      // tooth further behind the one before it, which manufactured a 15 minute
      // "layover" for stock that really turns in a couple. A beat further out than
      // this train's own release is a service gap belonging to a later train, so
      // commit the release buffer itself, still spaced from the one before.
      if (grid - want <= beatMs && lo <= anchor + MAX_GRID_BEATS * beatMs) {
        return { leave: grid, source: "cadence", take: () => {} }
      }
      return { leave: lo, source: "model", take: () => {} }
    }
    return { leave: lo, source: "model", take: () => {} }
  }

  let lastAssigned = -Infinity
  for (const q of queue) {
    const want = q.arr + TURN_MIN_SEC * 1000
    const slot = firstSlot(Math.max(want, lastAssigned + MIN_SLOT_MS), want)
    if (slot) { slot.take(); lastAssigned = slot.leave }
    if (q.id === run.id) {
      return {
        leave: slot?.leave ?? null,
        returnSource: slot?.source ?? "none",
        turnSec: slot ? (slot.leave - q.arr) / 1000 : null,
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
    shortTrip: ctx.model.isTerminus ? !ctx.model.isTerminus(term) : (term !== "TUM" && term !== "WKS"),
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

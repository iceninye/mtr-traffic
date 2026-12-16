// Differential occupancy observation layer — open boards only, no timetable.
//
// Two adjacent arrival boards, read within seconds of each other, prove how many
// trains are between them. A row at station B that is due sooner than (the
// earliest row still listed at A) + run time A->B cannot be that A train: it has
// already passed A, so it is physically inside (A, B]. Everything else at B
// matches an A row shifted by the modelled travel time and is still at or behind
// A. SIH "2,8" against TIS "6,12" on a 4-minute hop explains both TIS rows, so
// that segment provably holds zero trains, and a picture that draws one is wrong.
//
// This module turns that arithmetic into two views the rest of the app shares:
//
//   spans(boards, now)  integer occupancy per proven span (order[j], order[i]],
//                       used by tools/audit-replay.mjs as a physical axiom and by the
//                       tracker as the hard clamp on what may be drawn in a segment.
//   tracks(boards, now) order-preserving alignment of every row down the line, so each
//                       physical car carries its whole row history, a robust line clock
//                       (`clockMs`, the departure instant it implies at the lane origin),
//                       and the interval it is proven to sit inside (`loIdx`, `hiIdx`).
//
// The car's line clock is what makes the whole picture one-dimensional: trains on a
// lane are a queue of departure instants, spacing is a difference of clocks, and
// "overtaking" is a clock crossing another clock — which cannot happen here, so the
// alignment is monotone by construction.
//
// Boards that were not read this round are bridged: the walk looks upstream to the
// nearest fresh board and accumulates modelled run + dwell time across the gap. A span
// with nothing fresh upstream yields no evidence rather than a guess. Because a bridge
// widens the slack by the model's own distance error, the identity walk may cap that
// slack at a fraction of the live headway: past the cap two services are indistinguish-
// able, and the row is then left unclaimed instead of being merged into its neighbour.
// A span whose downstream end is a terminus yields no evidence either. Trains that end
// at the downstream station (short-turns, depot work) are invisible to that station's
// own board, so they are excluded on both sides of every comparison instead of being
// counted as contradictions.
//
// All times are absolute epoch milliseconds, and `model.boardDueMs` (whole-minute
// rounding de-bias) keeps this layer on the same clock as the running-time model.

import { DWELL_SEC } from "./tml-model.js"

const FRESH_MS_DEFAULT = 35_000
// Alignment slack for one hop: boards round ttnt up to whole minutes (30 s of
// de-biased uncertainty on each side) and the two boards are polled apart.
const TOL_BASE_MS = 75_000
// Extra slack per bridged (unseen) station between the two boards.
const TOL_PER_HOP_MS = 25_000
// Fraction of the hop's own run time admitted as model error before it is clamped
// by the base slack — the learned correction is itself bounded to +/-25 %.
const TOL_RATIO = 0.25
// Two candidate offsets must differ by this much mean residual to be separable;
// otherwise the span is reported as unprovable for this round.
const AMBIGUITY_MS = 45_000
// The walk's reach is the line's own journey, not a convenient window — see `tracks`.
// A board publishes only its next few services, and at a six-minute headway its last row
// is a train a quarter of an hour away. Any shorter cap makes the walk start a new car for
// every station beyond it, which turns one physical train into a dozen one-station ghosts
// and hands the state layer a population it can never reconcile.
// A row whose arrival has just passed still counts as the train being at the
// platform, which the span (lo, hi] includes; older rows belong to the next span.
const PLATFORM_GRACE_MS = 90_000

const DIRS = ["DOWN", "UP"]

export function stationLanes(model) {
  const down = model.order
  const up = [...down].reverse()
  // `cum` is the ruler every projection is measured against, and the hop times it
  // integrates are calibrated live as boards arrive. A snapshot taken once would
  // silently disagree with `model.position`, which reads the same hops per frame,
  // and the two timelines diverge by up to a whole hop within minutes. Cache it
  // against the model revision so the ruler and the picture are always the line.
  const lane = (order) => {
    let rev = -1
    let cum = null
    return {
      order,
      get cum() {
        const now = model.revision()
        if (rev !== now) { rev = now; cum = model.cumArrival(order) }
        return cum
      },
      index: new Map(order.map((code, idx) => [code, idx])),
    }
  }
  return { DOWN: lane(down), UP: lane(up) }
}

// Ground gained since the lane origin, in km, so both directions compare the same
// way: monotonically increasing along travel.
export function progressKm(dir, km) {
  return dir === "DOWN" ? km : -km
}

// Arrival-to-arrival milliseconds between two stations of one lane. The origin
// never contributes a dwell, and a departure row ("timeType D") has already left
// the platform, so its own dwell is not part of the gap.
export function travelMs(cum, fromIdx, toIdx, timeType) {
  const raw = (cum[toIdx] - cum[fromIdx]) * 1000
  return raw - (timeType === "D" && fromIdx > 0 ? DWELL_SEC * 1000 : 0)
}

// Line clock of a row: the instant this train would have left the lane origin to
// produce this arrival/departure. Rows of one train at different stations agree.
export function clockOfRow(lane, row) {
  const idx = lane.index.get(row.station)
  const offset = lane.cum[idx] + (row.timeType === "D" && idx > 0 ? DWELL_SEC : 0)
  return row.dueMs - offset * 1000
}

// Optimal non-crossing 1-to-1 pairing of two time-ordered lists.
//
// `cost(a, b)` returns the alignment error in milliseconds, or null when the pair is
// physically impossible. Match count comes first and total error second: the question
// this layer asks is "is that your train", not "whose minute fits yours best". Two
// rows a headway apart must never be swapped, and maximising the count is what forces
// a genuine new service to stay new instead of being absorbed by its neighbour.
//
// The tracker's identity pass uses the same routine for the other half of the problem:
// this round's cars against the runs already on the picture. Neither walk may cross,
// because nothing overtakes anything on this line.
export function monotoneMatch(cands, rows, cost) {
  const C = cands.length
  const R = rows.length
  if (!C || !R) return []
  const count = Array.from({ length: C + 1 }, () => new Int32Array(R + 1))
  const errSum = Array.from({ length: C + 1 }, () => new Float64Array(R + 1))
  const choice = Array.from({ length: C + 1 }, () => new Uint8Array(R + 1))
  for (let i = 1; i <= C; i += 1) {
    for (let j = 1; j <= R; j += 1) {
      let bestC = count[i - 1][j]
      let bestE = errSum[i - 1][j]
      let bestK = 0
      if (count[i][j - 1] > bestC || (count[i][j - 1] === bestC && errSum[i][j - 1] < bestE)) {
        bestC = count[i][j - 1]
        bestE = errSum[i][j - 1]
        bestK = 1
      }
      const err = cost(cands[i - 1], rows[j - 1])
      if (err != null) {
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
  let j = R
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

export function createOccupancy(model, opts = {}) {
  const freshMs = opts.freshMs ?? FRESH_MS_DEFAULT
  const lanes = stationLanes(model)

  // Rows of the fresh boards of one round, keyed by station code. A station that
  // was read but lists nothing for a direction is still evidence (an empty board),
  // so the board is kept even when its row list is empty.
  function rowsByStation(boards, now) {
    const out = new Map()
    for (const board of boards ?? []) {
      if (!board || !board.station || !Number.isFinite(board.observedAt)) continue
      if (Math.abs(now - board.observedAt) > freshMs) continue
      const ks = model.km(board.station)
      if (ks == null || !lanes.DOWN.index.has(board.station)) continue
      const rows = []
      for (const tr of board.trains ?? []) {
        const kd = model.km(tr.dest)
        if (kd == null || kd === ks || !Number.isFinite(tr.ttnt)) continue
        rows.push({
          station: board.station,
          dest: tr.dest,
          dir: kd > ks ? "DOWN" : "UP",
          ttnt: tr.ttnt,
          plat: tr.plat ?? "",
          timeType: tr.timeType ?? "A",
          source: tr.source,
          delay: tr.delay,
          // The published instants travel with the row, so a consumer can re-derive
          // this minute with model.boardDueMs() exactly as the tracker did.
          dueAt: Number.isFinite(tr.dueAt) ? tr.dueAt : board.observedAt + tr.ttnt * 60_000,
          observedAt: board.observedAt,
          pinnedDueAt: tr.pinnedDueAt,
          dueMs: model.boardDueMs({ ...tr, observedAt: board.observedAt }),
        })
      }
      out.set(board.station, { observedAt: board.observedAt, rows })
    }
    return out
  }

  // Rows at `station` bound for a station beyond index `pastIdx` in this lane.
  function dirRows(rowsAt, station, dir, pastIdx, untilMs) {
    const lane = lanes[dir]
    return (rowsAt.get(station)?.rows ?? []).filter((r) => {
      const destIdx = lane.index.get(r.dest)
      if (r.dir !== dir || destIdx == null || destIdx <= pastIdx) return false
      return untilMs == null || r.dueMs > untilMs
    })
  }

  // Slack for a projection from index j to index i. Boards round ttnt up to whole
  // minutes, so a single hop carries 75 s of inherent uncertainty; a longer span
  // additionally carries the run-time model's own error, admitted as a quarter of the
  // distance covered, plus a margin for each station in between that published nothing
  // this round, plus the skew between the two boards' poll times.
  //
  // `capMs` is the caller's headway guard, used by the identity walk. A slack wider than
  // half the local train spacing cannot tell two services apart, and on a long bridged
  // stretch the accumulated model error reaches that size: the walk would then hand a
  // neighbour's minute to a car instead of admitting a new one, merging two trains into
  // one. Capping turns that stretch into "no positional proof", which is the honest
  // answer, and the axioms keep their uncapped slack because they only ever fire on
  // adjacent fresh boards.
  function tolerance(lane, j, i, rowsAt, capMs) {
    const skew = Math.abs(
      (rowsAt.get(lane.order[i])?.observedAt ?? 0) - (rowsAt.get(lane.order[j])?.observedAt ?? 0),
    )
    const hop = travelMs(lane.cum, j, i, "A")
    const base = Math.max(TOL_BASE_MS, TOL_RATIO * hop) + TOL_PER_HOP_MS * (i - j - 1) + skew
    if (!Number.isFinite(capMs)) return base
    return Math.min(base, Math.max(TOL_BASE_MS, capMs))
  }

  // Rank-shift alignment of two ordered row lists.
  //
  // The trains at the downstream board are the same queue as upstream, shifted
  // forward by however many have already left: offset o means the first o
  // downstream rows belong to trains already inside the span, and every later row
  // must land on its upstream projection. Any offset below the truth pairs a too
  // early row against the queue head; any offset above it pairs rows against
  // something one headway short. So exactly one offset fits while the tolerance
  // stays below the local headway — and when two do fit, the span simply is not
  // provable this round, which is reported as no evidence rather than a guess.
  function shiftFit(rows, preds, tolMs) {
    const sorted = [...rows].sort((a, b) => a.dueMs - b.dueMs)
    if (!preds.length) return { proven: sorted.length, margin: Infinity, cost: 0, ambiguous: false }
    const cands = []
    for (let o = 0; o <= sorted.length; o += 1) {
      let bad = 0
      let sum = 0
      let pairs = 0
      for (let k = o; k < sorted.length; k += 1) {
        const p = preds[k - o]
        if (p == null) continue
        const diff = sorted[k].dueMs - p
        if (Math.abs(diff) > tolMs) bad += 1
        sum += Math.abs(diff)
        pairs += 1
      }
      for (let k = 0; k < o; k += 1) {
        if (sorted[k].dueMs > preds[0] - tolMs) bad += 1
      }
      if (bad) continue
      cands.push({ o, cost: pairs ? sum / pairs : 0 })
    }
    if (!cands.length) return null
    cands.sort((a, b) => a.cost - b.cost || a.o - b.o)
    const best = cands[0]
    const margin = cands.length > 1 ? cands[1].cost - best.cost : Infinity
    return { proven: best.o, margin, cost: best.cost, ambiguous: !(margin >= AMBIGUITY_MS) }
  }

  // Proven occupancy per span (order[j], order[i]] — the axiom-facing view.
  function spans(boards, now) {
    const rowsAt = rowsByStation(boards, now)
    const out = []
    for (const dir of DIRS) {
      const lane = lanes[dir]
      for (let i = 1; i < lane.order.length; i += 1) {
        const hi = lane.order[i]
        if (!rowsAt.has(hi)) continue
        let j = i - 1
        while (j >= 0 && !rowsAt.has(lane.order[j])) j -= 1
        if (j < 0) continue
        // A downstream row only proves a train is *inside* the section once its implied
        // passage of the upstream platform is due. A row further out than that is a
        // service the boards are advertising for later — it may still be in the depot at
        // either end, or enter between the two stations — so it is not occupancy, and
        // counting it would hold the picture to a train no board has ever placed here.
        const down = dirRows(rowsAt, hi, dir, i, now - PLATFORM_GRACE_MS)
          .filter((r) => r.dueMs - travelMs(lane.cum, j, i, r.timeType) <= now + PLATFORM_GRACE_MS)
        const up = dirRows(rowsAt, lane.order[j], dir, i)
        const tolMs = tolerance(lane, j, i, rowsAt)
        const preds = up
          .map((r) => ({ t: r.dueMs + travelMs(lane.cum, j, i, r.timeType), ttnt: r.ttnt }))
          .sort((a, b) => a.t - b.t)
          .map((p) => p.t)
        const fit = shiftFit(down, preds, tolMs)
        // A train sitting on the upstream platform (ttnt 0 or 1) may have departed
        // between the two polls, so one car either way is not a contradiction yet.
        const slack = up.length && up[0].ttnt <= 1 ? 1 : 0
        out.push({
          dir,
          j,
          i,
          lo: lane.order[j],
          hi,
          loKm: model.km(lane.order[j]),
          hiKm: model.km(hi),
          bridged: i - j - 1,
          upRows: up.length,
          downRows: down.length,
          proven: fit && !fit.ambiguous ? fit.proven : null,
          candidates: fit ? fit.proven : null,
          ambiguous: !fit || fit.ambiguous,
          slack,
          due: fit && !fit.ambiguous && down.length
            ? [...down].sort((a, b) => a.dueMs - b.dueMs).slice(0, fit.proven).map((r) => r.dueMs)
            : [],
          tolMs,
        })
      }
    }
    return out
  }

  // Whole-lane alignment: one entry per physical car this round's boards agree on.
  //
  // Walk downstream from the lane origin. Every row either continues a car already
  // known — its arrival here matches that car's projection across the distance that
  // car actually covered — or it is a car the upstream board cannot explain, and is
  // therefore proven to have passed it. Nothing overtakes anything on this line, so
  // the legal pairing is monotone in queue order: a 1-to-1 dynamic program over
  // (known car, row) settles the whole station at once. Greedy per-row matching was
  // not that — it let a downstream minute be stolen by a car last seen several
  // stations back, which draws one train twice and invents a gap behind it.
  //
  // A row no upstream projection explains only proves a car *inside* the span when
  // the upstream board could have listed it at all. Boards publish their last few
  // services, so a row projecting behind that board's own latest published minute was
  // simply truncated there. Such a car carries no positional proof: its lower bound is
  // null and the state layer may only place it by its own clock, never claim it passed
  // a station that never had the chance to name it.
  function tracks(boards, now, capMs) {
    const rowsAt = rowsByStation(boards, now)
    const result = {}
    for (const dir of DIRS) {
      const lane = lanes[dir]
      const live = []
      const horizonMs = lane.cum[lane.order.length - 1] * 1000
      let lastFresh = -1
      for (let i = 0; i < lane.order.length; i += 1) {
        const station = lane.order[i]
        if (!rowsAt.has(station)) continue
        const rows = dirRows(rowsAt, station, dir, i).sort((a, b) => a.dueMs - b.dueMs)
        const cand = []
        for (let k = 0; k < live.length; k += 1) {
          const last = live[k].rows[live[k].rows.length - 1]
          const t = last.dueMs + travelMs(lane.cum, last.at, i, last.timeType)
          if (t <= now + horizonMs) cand.push({ k, t, from: last.at })
        }
        cand.sort((a, b) => a.t - b.t)
        const pairs = monotoneMatch(cand, rows, (c, r) => {
          const err = Math.abs(r.dueMs - c.t)
          return err <= tolerance(lane, c.from, i, rowsAt, capMs) ? err : null
        })
        const taken = new Set()
        for (const [ci, ri] of pairs) {
          taken.add(ri)
          // `ci` indexes the sorted candidate list, not the queue: resolving it here is
          // what keeps a row on the car it actually belongs to instead of the car that
          // happens to sit at that position.
          live[cand[ci].k].rows.push({ ...rows[ri], at: i })
        }
        // What the upstream board was able to publish, projected here: nothing later
        // than this can be claimed to have already passed upstream.
        const up = lastFresh >= 0 ? dirRows(rowsAt, lane.order[lastFresh], dir, i) : []
        const horizon = up.length
          ? Math.max(...up.map((r) => r.dueMs + travelMs(lane.cum, lastFresh, i, r.timeType)))
          : null
        const bridgeTol = lastFresh >= 0 ? tolerance(lane, lastFresh, i, rowsAt, capMs) : 0
        for (let q = 0; q < rows.length; q += 1) {
          if (taken.has(q)) continue
          const row = rows[q]
          const unproven = lastFresh < 0 || (horizon != null && row.dueMs > horizon + bridgeTol)
          live.push({
            dest: row.dest,
            rows: [{ ...row, at: i }],
            loIdx: unproven ? null : lastFresh,
          })
        }
        // A car whose projection here has passed with no row left the line (it turned
        // back, went to the depot, or the feed lost it). Count it so the state layer
        // retires it instead of ghosting it downstream forever.
        for (const track of live) {
          const last = track.rows[track.rows.length - 1]
          if (last.at === i) continue
          const due = last.dueMs + travelMs(lane.cum, last.at, i, last.timeType)
          if (due < now - tolerance(lane, last.at, i, rowsAt, capMs)) track.unseen = (track.unseen ?? 0) + 1
        }
        lastFresh = i
      }
      const out = []
      for (const track of live) {
        const rows = track.rows
        const clocks = rows.map((r) => clockOfRow(lane, r)).sort((a, b) => a - b)
        const first = rows[0]
        const last = rows[rows.length - 1]
        const nextIdx = Math.min(last.at + 1, lane.order.length - 1)
        out.push({
          dir,
          dest: track.dest,
          destIdx: lane.index.get(track.dest),
          rows,
          readings: rows.length,
          unseen: track.unseen ?? 0,
          clockMs: clocks[clocks.length >> 1],
          clockSpreadMs: clocks[clocks.length - 1] - clocks[0],
          // Trip milliseconds this car is proven to have covered: strictly past the
          // platform it is proven to have left, and no further than standing on the
          // platform it was last listed at (that station's dwell included, because a
          // car the board still names there is on it, not past it).
          loIdx: track.loIdx ?? null,
          hiIdx: last.at,
          loKm: track.loIdx == null ? null : model.km(lane.order[track.loIdx]),
          hiKm: model.km(lane.order[last.at]),
          intoMs: now - clocks[clocks.length >> 1],
          intoMinMs: track.loIdx == null ? null : lane.cum[track.loIdx] * 1000,
          // Upper end of the proven interval in trip time. While the board still names
          // the car at this station, the train is physically standing on that platform,
          // so its own dwell caps it there. Once the announced minute has passed, the
          // silence of a *later* poll means the feed simply has not caught up, and real
          // time releases the car into the next hop by that much — which is what lets a
          // train leave a terminus between two polls instead of being pinned on it.
          intoMaxMs: lane.cum[last.at] * 1000
            + Math.max(last.at > 0 ? DWELL_SEC * 1000 : 0, now - last.dueMs),
          // The row's own minute: the tightest placement the boards give, and the
          // instant the interval clamp is measured against.
          hiDueMs: last.dueMs,
          destsSeen: rows.map((r) => r.dest).filter((d, k) => k === 0 || d !== rows[k - 1].dest),
          lastRow: last,
          lastStation: last.station,
          lastAt: last.at,
          lastBoardMs: rowsAt.get(last.station)?.observedAt ?? null,
          ttntLast: last.ttnt,
          firstStation: first.station,
          nextStation: lane.order[nextIdx],
          nextDueMs: last.dueMs + travelMs(lane.cum, last.at, nextIdx, last.timeType),
        })
      }
      // Front of the queue first: the most trip time covered is the train furthest
      // along this lane, which is the order the state layer pairs and spaces in.
      result[dir] = out.sort((a, b) => b.intoMs - a.intoMs)
    }
    return result
  }

  return { lanes, freshMs, rowsByStation, spans, tracks, dirRows }
}

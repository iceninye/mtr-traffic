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
//                       used by tools/audit-replay.mjs as a physical axiom.
//   tracks(boards, now) order-preserving alignment of every row down the line, so
//                       each train carries its whole row history, a robust line
//                       clock, and the interval it is proven to sit inside.
//
// Boards that were not read this round are bridged: the walk looks upstream to the
// nearest fresh board and accumulates modelled run + dwell time across the gap,
// widening the matching tolerance per skipped hop. A span with nothing fresh
// upstream, or whose downstream end is a terminus, yields no evidence rather than a
// guess. Trains that end at the downstream station (short-turns, depot work) are
// invisible to that station's own board, so they are excluded on both sides of every
// comparison instead of being counted as contradictions.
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
// A projection further out than this is past what a board publishes, so it cannot
// be used to explain a downstream row.
const HORIZON_MS = 14 * 60_000
// A row whose arrival has just passed still counts as the train being at the
// platform, which the span (lo, hi] includes; older rows belong to the next span.
const PLATFORM_GRACE_MS = 90_000

const DIRS = ["DOWN", "UP"]

export function stationLanes(model) {
  const down = model.order
  const up = [...down].reverse()
  const lane = (order) => ({
    order,
    cum: model.cumArrival(order),
    index: new Map(order.map((code, idx) => [code, idx])),
  })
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

  function tolerance(lane, j, i, rowsAt) {
    const skew = Math.abs(
      (rowsAt.get(lane.order[i])?.observedAt ?? 0) - (rowsAt.get(lane.order[j])?.observedAt ?? 0),
    )
    // Long hops carry the model's own uncertainty: allow a quarter of the hop plus
    // the base rounding slack, and widen per bridged (unseen) station.
    const hop = travelMs(lane.cum, j, i, "A")
    return Math.max(TOL_BASE_MS, TOL_RATIO * hop) + TOL_PER_HOP_MS * (i - j - 1) + skew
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
        const down = dirRows(rowsAt, hi, dir, i, now - PLATFORM_GRACE_MS)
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

  // Whole-lane alignment: walk downstream from the lane origin. Every row either
  // continues a known train — its arrival here matches that train's projection — or
  // is a train already past the last fresh board, which is therefore proven inside
  // the span behind it.
  function tracks(boards, now) {
    const rowsAt = rowsByStation(boards, now)
    const result = {}
    for (const dir of DIRS) {
      const lane = lanes[dir]
      const live = []
      let lastFresh = -1
      for (let i = 0; i < lane.order.length; i += 1) {
        const station = lane.order[i]
        if (!rowsAt.has(station)) continue
        const rows = dirRows(rowsAt, station, dir, i).sort((a, b) => a.dueMs - b.dueMs)
        const tolMs = tolerance(lane, Math.max(0, lastFresh), i, rowsAt)
        const preds = live.map((track) => {
          const last = track.rows[track.rows.length - 1]
          return last.dueMs + travelMs(lane.cum, last.at, i, last.timeType)
        })
        const claimed = new Set()
        for (const row of rows) {
          let hit = -1
          for (let k = 0; k < preds.length; k += 1) {
            if (claimed.has(k)) continue
            if (preds[k] > now + HORIZON_MS) continue
            if (Math.abs(preds[k] - row.dueMs) > tolMs) continue
            hit = k
            break
          }
          if (hit >= 0) {
            claimed.add(hit)
            live[hit].rows.push({ ...row, at: i })
          } else {
            live.push({ dest: row.dest, rows: [{ ...row, at: i }], bornAfter: lastFresh })
          }
        }
        // A train whose projection here has passed with no row is no longer ahead on
        // this lane (it left service, or the feed lost it). Count it so the state
        // layer can retire it instead of ghosting it downstream forever.
        for (let k = 0; k < live.length; k += 1) {
          const track = live[k]
          if (claimed.has(k) || track.rows[track.rows.length - 1].at === i) continue
          const last = track.rows[track.rows.length - 1]
          const due = last.dueMs + travelMs(lane.cum, last.at, i, last.timeType)
          if (due < now - tolMs) track.unseen = (track.unseen ?? 0) + 1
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
          // Proven interval: strictly ahead of the last fresh board that did not
          // list it, and no further than the station it was last seen at.
          loIdx: track.bornAfter,
          hiIdx: last.at,
          loKm: track.bornAfter >= 0 ? model.km(lane.order[track.bornAfter]) : null,
          hiKm: model.km(lane.order[last.at]),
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
      result[dir] = out
    }
    return result
  }

  return { lanes, freshMs, rowsByStation, spans, tracks, dirRows }
}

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
  const mkLane = (dir) => {
    const order = model.dag ? [...model.dag(dir).refStations] : (dir === "DOWN" ? [...model.order] : [...model.order].reverse())
    let rev = -1
    let cum = null
    return {
      dir,
      order,
      get cum() {
        const now = model.revision()
        if (rev !== now) { rev = now; cum = model.cumArrival(order) }
        return cum
      },
      index: new Map(order.map((code, idx) => [code, idx])),
    }
  }
  return { DOWN: mkLane("DOWN"), UP: mkLane("UP") }
}

// Ground gained since the lane origin, in km, so both directions compare the same
// way: monotonically increasing along travel.
export function progressKm(dir, km, model = null) {
  if (model?.progressKm) return model.progressKm(dir, km)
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
  if (idx == null) return row.dueMs
  const offset = lane.cum[idx] + (row.timeType === "D" && idx > 0 ? DWELL_SEC : 0)
  return row.dueMs - offset * 1000
}

// Optimal non-crossing 1-to-1 pairing of two time-ordered lists.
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
  const isLinearLine = !model.dag || (model.dag("DOWN").isLinear && model.dag("UP").isLinear)

  // Rows of the fresh boards of one round, keyed by station code.
  function rowsByStation(boards, now) {
    const out = new Map()
    for (const board of boards ?? []) {
      if (!board || !board.station || !Number.isFinite(board.observedAt)) continue
      if (Math.abs(now - board.observedAt) > freshMs) continue
      const ks = model.km(board.station)
      if (ks == null) continue
      const rows = []
      for (const tr of board.trains ?? []) {
        if (!tr || !tr.dest || tr.dest === board.station || !Number.isFinite(tr.ttnt)) continue
        const kd = model.km(tr.dest)
        if (kd == null) continue
        const dir = model.dirOf ? model.dirOf(board.station, tr.dest) : (kd > ks ? "DOWN" : "UP")
        if (!dir || (tr.dir && tr.dir !== dir)) continue
        const viaRac = Boolean(tr.viaRacecourse || board.station === "RAC" || tr.dest === "RAC")
        rows.push({
          station: board.station,
          dest: tr.dest,
          dir,
          ttnt: tr.ttnt,
          plat: tr.plat ?? "",
          timeType: tr.timeType ?? "A",
          source: tr.source,
          delay: tr.delay,
          viaRacecourse: viaRac,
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

  function dirRows(rowsAt, station, dir, pastIdx, untilMs) {
    const lane = lanes[dir]
    return (rowsAt.get(station)?.rows ?? []).filter((r) => {
      const destIdx = lane.index.get(r.dest)
      if (r.dir !== dir || destIdx == null || destIdx <= pastIdx) return false
      return untilMs == null || r.dueMs > untilMs
    })
  }

  function tolerance(lane, j, i, rowsAt, capMs) {
    const skew = Math.abs(
      (rowsAt.get(lane.order[i])?.observedAt ?? 0) - (rowsAt.get(lane.order[j])?.observedAt ?? 0),
    )
    const hop = travelMs(lane.cum, j, i, "A")
    const base = Math.max(TOL_BASE_MS, TOL_RATIO * hop) + TOL_PER_HOP_MS * (i - j - 1) + skew
    if (!Number.isFinite(capMs)) return base
    return Math.min(base, Math.max(TOL_BASE_MS, capMs))
  }

  function tolMsGeneric(fromSta, toSta, hopMs, bridged, rowsAt, capMs) {
    const skew = Math.abs(
      (rowsAt.get(toSta)?.observedAt ?? 0) - (rowsAt.get(fromSta)?.observedAt ?? 0),
    )
    const base = Math.max(TOL_BASE_MS, TOL_RATIO * hopMs) + TOL_PER_HOP_MS * Math.max(0, bridged) + skew
    if (!Number.isFinite(capMs)) return base
    return Math.min(base, Math.max(TOL_BASE_MS, capMs))
  }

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

  // Proven occupancy per directed span — linear fast path for TML & linear lines,
  // true directed-edge conservation (single trunk + filtered fork/parallel/merge) for DAG lines.
  function spans(boards, now) {
    const rowsAt = rowsByStation(boards, now)
    if (isLinearLine) return spansLinear(rowsAt, now)
    return spansDag(rowsAt, now)
  }

  function spansLinear(rowsAt, now) {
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
          .filter((r) => r.dueMs - travelMs(lane.cum, j, i, r.timeType) <= now + PLATFORM_GRACE_MS)
        const up = dirRows(rowsAt, lane.order[j], dir, i)
        const tolMs = tolerance(lane, j, i, rowsAt)
        const preds = up
          .map((r) => ({ t: r.dueMs + travelMs(lane.cum, j, i, r.timeType), ttnt: r.ttnt }))
          .sort((a, b) => a.t - b.t)
          .map((p) => p.t)
        const fit = shiftFit(down, preds, tolMs)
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

  function spansDag(rowsAt, now) {
    const out = []
    for (const dir of DIRS) {
      const dag = model.dag(dir)
      const lane = lanes[dir]
      const mergeDone = new Set()

      const rowsPassing = (sta, destFilter, viaFilter, untilMs = null) =>
        (rowsAt.get(sta)?.rows ?? []).filter((r) => {
          if (r.dir !== dir) return false
          if (destFilter && !destFilter(r)) return false
          if (viaFilter && !viaFilter(r)) return false
          return untilMs == null || r.dueMs > untilMs
        })

      for (const e of dag.edges) {
        const hi = e.to
        if (!rowsAt.has(hi)) continue
        // Terminus nodes publish no downstream arrivals.
        if ((dag.outEdges.get(hi)?.length ?? 0) === 0) continue

        if (e.isTrunk) {
          // Bridge upstream along single-in/single-out trunk chain only.
          let lo = e.from
          let bridged = 0
          while (!rowsAt.has(lo)) {
            const ins = dag.inEdges.get(lo) ?? []
            if (ins.length !== 1 || !ins[0].isTrunk) { lo = null; break }
            lo = ins[0].from
            bridged += 1
          }
          if (!lo || !rowsAt.has(lo)) continue
          const hopMs = dag.travelMsBetween(lo, hi, "A", false)
          if (!Number.isFinite(hopMs) || hopMs <= 0) continue
          const down = rowsPassing(hi, (r) => dag.canReach(hi, r.dest), null, now - PLATFORM_GRACE_MS)
            .filter((r) => r.dueMs - dag.travelMsBetween(lo, hi, r.timeType, false) <= now + PLATFORM_GRACE_MS)
          const up = rowsPassing(lo, (r) => dag.canReach(hi, r.dest), null)
          const tolMs = tolMsGeneric(lo, hi, hopMs, bridged, rowsAt)
          const preds = up
            .map((r) => r.dueMs + dag.travelMsBetween(lo, hi, r.timeType, false))
            .sort((a, b) => a - b)
          const fit = shiftFit(down, preds, tolMs)
          const slack = up.length && up[0].ttnt <= 1 ? 1 : 0
          out.push({
            dir,
            j: lane.index.get(lo) ?? -1,
            i: lane.index.get(hi) ?? -1,
            lo,
            hi,
            loStations: [lo],
            loKm: model.km(lo),
            hiKm: model.km(hi),
            bridged,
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
            reachableDests: [...(dag.outEdges.get(hi)?.flatMap((oe) => [...oe.reachableDests]) ?? [])],
            viaRac: null,
          })
          continue
        }

        if (e.isFork || e.isParallel) {
          // Fork edge (e.g. TKO->HAH, SHS->LOW) or parallel bypass edge (SHT->RAC, SHT->FOT, RAC->UNI, FOT->UNI).
          if (!rowsAt.has(e.from)) continue
          const viaRac = e.onlyRac ? true : e.onlyNonRac ? false : null
          const viaFilter = viaRac === true ? (r) => r.viaRacecourse : viaRac === false ? (r) => !r.viaRacecourse : null
          const hopMs = dag.travelMsBetween(e.from, hi, "A", viaRac === true)
          if (!Number.isFinite(hopMs) || hopMs <= 0) continue
          const downFilter = (r) => dag.canReach(hi, r.dest, viaRac)
          const upFilter = (r) => r.dest !== hi && e.reachableDests.has(r.dest) && dag.canReach(hi, r.dest, viaRac)
          const down = rowsPassing(hi, downFilter, viaFilter, now - PLATFORM_GRACE_MS)
            .filter((r) => r.dueMs - dag.travelMsBetween(e.from, hi, r.timeType, viaRac === true) <= now + PLATFORM_GRACE_MS)
          const up = rowsPassing(e.from, upFilter, viaFilter)
          const tolMs = tolMsGeneric(e.from, hi, hopMs, 0, rowsAt)
          const preds = up
            .map((r) => r.dueMs + dag.travelMsBetween(e.from, hi, r.timeType, viaRac === true))
            .sort((a, b) => a - b)
          const fit = shiftFit(down, preds, tolMs)
          const slack = up.length && up[0].ttnt <= 1 ? 1 : 0
          out.push({
            dir,
            j: lane.index.get(e.from) ?? -1,
            i: lane.index.get(hi) ?? -1,
            lo: e.from,
            hi,
            loStations: [e.from],
            loKm: model.km(e.from),
            hiKm: model.km(hi),
            bridged: 0,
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
            reachableDests: [...e.reachableDests].filter((d) => d !== hi),
            viaRac,
          })
          continue
        }

        if (e.isMerge && !mergeDone.has(hi)) {
          mergeDone.add(hi)
          const ins = dag.inEdges.get(hi) ?? []
          if (ins.some((ie) => !rowsAt.has(ie.from))) continue
          const down = rowsPassing(hi, (r) => dag.canReach(hi, r.dest), null, now - PLATFORM_GRACE_MS)
          let maxHopMs = 0
          let upCount = 0
          let hasSlack = false
          const preds = []
          let maxSkew = 0
          for (const ie of ins) {
            const hopMs = dag.travelMsBetween(ie.from, hi, "A", ie.onlyRac)
            if (!Number.isFinite(hopMs) || hopMs <= 0) continue
            if (hopMs > maxHopMs) maxHopMs = hopMs
            const skew = Math.abs((rowsAt.get(hi)?.observedAt ?? 0) - (rowsAt.get(ie.from)?.observedAt ?? 0))
            if (skew > maxSkew) maxSkew = skew
            const up = rowsPassing(ie.from, (r) => dag.canReach(hi, r.dest), null)
            upCount += up.length
            if (up.length && up[0].ttnt <= 1) hasSlack = true
            for (const r of up) preds.push(r.dueMs + dag.travelMsBetween(ie.from, hi, r.timeType, ie.onlyRac))
          }
          if (!(maxHopMs > 0)) continue
          preds.sort((a, b) => a - b)
          const filteredDown = down.filter((r) => r.dueMs - maxHopMs <= now + PLATFORM_GRACE_MS)
          const tolMs = Math.max(TOL_BASE_MS, TOL_RATIO * maxHopMs) + maxSkew
          const fit = shiftFit(filteredDown, preds, tolMs)
          const loStations = ins.map((ie) => ie.from)
          out.push({
            dir,
            j: -1,
            i: lane.index.get(hi) ?? -1,
            lo: loStations.join("+"),
            hi,
            loStations,
            loKm: model.km(loStations[0]),
            hiKm: model.km(hi),
            bridged: 0,
            upRows: upCount,
            downRows: filteredDown.length,
            proven: fit && !fit.ambiguous ? fit.proven : null,
            candidates: fit ? fit.proven : null,
            ambiguous: !fit || fit.ambiguous,
            slack: hasSlack ? 1 : 0,
            due: fit && !fit.ambiguous && filteredDown.length
              ? [...filteredDown].sort((a, b) => a.dueMs - b.dueMs).slice(0, fit.proven).map((r) => r.dueMs)
              : [],
            tolMs,
            reachableDests: [...(dag.outEdges.get(hi)?.flatMap((oe) => [...oe.reachableDests]) ?? [])],
            viaRac: null,
          })
        }
      }
    }
    return out
  }

  // Whole-line alignment: linear fast path or topological DAG single-trunk DP.
  function tracks(boards, now, capMs) {
    const rowsAt = rowsByStation(boards, now)
    if (isLinearLine) return tracksLinear(rowsAt, now, capMs)
    return tracksDag(rowsAt, now, capMs)
  }

  function tracksLinear(rowsAt, now, capMs) {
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
          live[cand[ci].k].rows.push({ ...rows[ri], at: i })
        }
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
          path: lane.order.slice(0, (lane.index.get(track.dest) ?? lane.order.length - 1) + 1),
          viaRacecourse: false,
          rows,
          readings: rows.length,
          unseen: track.unseen ?? 0,
          clockMs: clocks[clocks.length >> 1],
          clockSpreadMs: clocks[clocks.length - 1] - clocks[0],
          loIdx: track.loIdx ?? null,
          hiIdx: last.at,
          loStation: track.loIdx == null ? null : lane.order[track.loIdx],
          hiStation: last.station,
          loKm: track.loIdx == null ? null : model.km(lane.order[track.loIdx]),
          hiKm: model.km(lane.order[last.at]),
          intoMs: now - clocks[clocks.length >> 1],
          intoMinMs: track.loIdx == null ? null : lane.cum[track.loIdx] * 1000,
          intoMaxMs: lane.cum[last.at] * 1000
            + Math.max(last.at > 0 ? DWELL_SEC * 1000 : 0, now - last.dueMs),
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
      result[dir] = out.sort((a, b) => b.intoMs - a.intoMs)
    }
    return result
  }

  function tracksDag(rowsAt, now, capMs) {
    const result = {}
    for (const dir of DIRS) {
      const dag = model.dag(dir)
      const lane = lanes[dir]
      const horizonMs = (lane.cum.at(-1) ?? 3600) * 1000
      const live = []
      const freshSeen = []

      for (const station of dag.nodes) {
        if (!rowsAt.has(station)) continue
        const rows = (rowsAt.get(station)?.rows ?? [])
          .filter((r) => r.dir === dir && r.dest !== station)
          .sort((a, b) => a.dueMs - b.dueMs)
        if (!rows.length) { freshSeen.push(station); continue }

        const cand = []
        for (let k = 0; k < live.length; k += 1) {
          const track = live[k]
          const last = track.rows[track.rows.length - 1]
          const compatRac = track.viaRacecourse ? true : last.station === "FOT" ? false : null
          if (!dag.canReach(last.station, station, compatRac)) continue
          const tMs = dag.travelMsBetween(last.station, station, last.timeType, track.viaRacecourse)
          if (!Number.isFinite(tMs)) continue
          const t = last.dueMs + tMs
          if (t <= now + horizonMs) {
            cand.push({
              k,
              t,
              hopMs: tMs,
              fromSta: last.station,
              bridged: Math.max(0, (dag.topoIndex.get(station) ?? 0) - (dag.topoIndex.get(last.station) ?? 0) - 1),
              viaRacecourse: track.viaRacecourse,
              dest: track.dest,
            })
          }
        }
        cand.sort((a, b) => a.t - b.t)
        const pairs = monotoneMatch(cand, rows, (c, r) => {
          // Strict parallel isolation: RAC and FOT rows never cross-match.
          if (c.viaRacecourse && !r.viaRacecourse && (station === "FOT" || c.fromSta === "RAC")) return null
          if (!c.viaRacecourse && r.viaRacecourse && (station === "RAC" || c.fromSta === "FOT")) return null
          if (c.fromSta === "SHT" && station === "UNI" && c.viaRacecourse !== r.viaRacecourse) return null
          if (c.fromSta === "UNI" && station === "SHT" && c.viaRacecourse !== r.viaRacecourse) return null
          // Dest must remain reachable from `station` unless it is `station` itself (filtered above).
          if (!dag.canReach(station, r.dest, r.viaRacecourse ? true : null)) return null
          const tol = tolMsGeneric(c.fromSta, station, c.hopMs, c.bridged, rowsAt, capMs)
          const err = Math.abs(r.dueMs - c.t)
          return err <= tol ? err : null
        })
        const taken = new Set()
        for (const [ci, ri] of pairs) {
          taken.add(ri)
          const tr = live[cand[ci].k]
          const r = rows[ri]
          if (r.viaRacecourse) tr.viaRacecourse = true
          tr.dest = r.dest
          tr.rows.push({ ...r, station })
        }
        for (let q = 0; q < rows.length; q += 1) {
          if (taken.has(q)) continue
          const row = rows[q]
          // Determine closest fresh upstream predecessor compatible with this row's route.
          let loSta = null
          for (let fi = freshSeen.length - 1; fi >= 0; fi -= 1) {
            const upSta = freshSeen[fi]
            if (!dag.canReach(upSta, station, row.viaRacecourse ? true : null)) continue
            const upHop = dag.travelMsBetween(upSta, station, "A", row.viaRacecourse)
            if (!Number.isFinite(upHop)) continue
            const upRows = (rowsAt.get(upSta)?.rows ?? []).filter((ur) =>
              ur.dir === dir && ur.dest === row.dest && Boolean(ur.viaRacecourse) === Boolean(row.viaRacecourse))
            if (!upRows.length) continue
            const horizon = Math.max(...upRows.map((ur) => ur.dueMs + dag.travelMsBetween(upSta, station, ur.timeType, row.viaRacecourse)))
            const tol = tolMsGeneric(upSta, station, upHop, 0, rowsAt, capMs)
            if (row.dueMs <= horizon + tol) loSta = upSta
            break
          }
          live.push({
            dest: row.dest,
            viaRacecourse: Boolean(row.viaRacecourse),
            rows: [{ ...row, station }],
            loStation: loSta,
          })
        }
        for (const track of live) {
          const last = track.rows[track.rows.length - 1]
          if (last.station === station) continue
          if (!dag.canReach(last.station, station, track.viaRacecourse ? true : null)) continue
          const tMs = dag.travelMsBetween(last.station, station, last.timeType, track.viaRacecourse)
          if (!Number.isFinite(tMs)) continue
          const tol = tolMsGeneric(last.station, station, tMs, 0, rowsAt, capMs)
          if (last.dueMs + tMs < now - tol) track.unseen = (track.unseen ?? 0) + 1
        }
        freshSeen.push(station)
      }

      const out = []
      for (const track of live) {
        const rows = track.rows
        const first = rows[0]
        const last = rows[rows.length - 1]
        const path = model.pathFor(dir, track.dest, track.viaRacecourse, first.station)
        const cum = model.cumArrival(path)
        const pIndex = new Map(path.map((s, i) => [s, i]))
        const pLane = { dir, order: path, cum, index: pIndex }
        const validRows = rows
          .filter((r) => pIndex.has(r.station))
          .map((r) => ({ ...r, at: pIndex.get(r.station) }))
          .sort((a, b) => a.at - b.at)
        if (!validRows.length) continue
        const clocks = validRows.map((r) => clockOfRow(pLane, r)).sort((a, b) => a - b)
        const clockMs = clocks[clocks.length >> 1]
        const lastRow = validRows[validRows.length - 1]
        const loIdx = track.loStation && pIndex.has(track.loStation) ? pIndex.get(track.loStation) : null
        const nextIdx = Math.min(lastRow.at + 1, path.length - 1)
        const offsetMs = (model.routeOffsetSec?.(dir, path) ?? 0) * 1000
        out.push({
          dir,
          dest: track.dest,
          destIdx: path.length - 1,
          path,
          routeOffsetMs: offsetMs,
          viaRacecourse: track.viaRacecourse,
          rows: validRows,
          readings: validRows.length,
          unseen: track.unseen ?? 0,
          clockMs,
          trunkClockMs: clockMs - offsetMs,
          clockSpreadMs: clocks[clocks.length - 1] - clocks[0],
          loIdx,
          hiIdx: lastRow.at,
          loStation: track.loStation,
          hiStation: lastRow.station,
          loKm: track.loStation ? model.km(track.loStation) : null,
          hiKm: model.km(lastRow.station),
          intoMs: now - clockMs,
          trunkIntoMs: now - (clockMs - offsetMs),
          intoMinMs: loIdx == null ? null : cum[loIdx] * 1000,
          intoMaxMs: cum[lastRow.at] * 1000 + Math.max(lastRow.at > 0 ? DWELL_SEC * 1000 : 0, now - lastRow.dueMs),
          hiDueMs: lastRow.dueMs,
          destsSeen: validRows.map((r) => r.dest).filter((d, k) => k === 0 || d !== validRows[k - 1].dest),
          lastRow,
          lastStation: lastRow.station,
          lastAt: lastRow.at,
          lastBoardMs: rowsAt.get(lastRow.station)?.observedAt ?? null,
          ttntLast: lastRow.ttnt,
          firstStation: validRows[0].station,
          nextStation: path[nextIdx],
          nextDueMs: lastRow.dueMs + travelMs(cum, lastRow.at, nextIdx, lastRow.timeType),
        })
      }
      result[dir] = out.sort((a, b) => (b.trunkIntoMs ?? b.intoMs) - (a.trunkIntoMs ?? a.intoMs))
    }
    return result
  }

  return { lanes, freshMs, rowsByStation, spans, tracks, dirRows }
}

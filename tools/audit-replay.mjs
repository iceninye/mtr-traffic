// Replay auditor for recorded rt.data.gov.hk snapshots (.jsonl.gz / .jsonl).
//
// Feeds recorded open-data passes sequentially into the live pipeline
// (measuredHeadways -> setChainToleranceMs -> edgeTracker -> estimateTrains ->
// tracker -> model.learn -> buildSchedule) and checks eight physical axioms:
//   1. Disappearance        non-terminal train vanishes then reappears <= 60 s nearby
//   2. Missing train        fresh board reads ttnt 0 or 1 with no visible car nearby
//   3. Ghost stop           fresh board reads nearest >= 3 at a parked intermediate dot
//   4. Duplicate bunching   same-dir mainline pair < 0.5 km while board gap >= 3 min (or < SAFE_SPACING_KM)
//   5. Terminus turnaround  excess wait (> max(12m, 2.2*hw)) or colliding ~HH:MM slots at WKS/TUM
//   6. Backward jump        same run id loses ground between adjacent rounds (d km < -0.02)
//   7. Moving ghost         a running car sits in a segment the fresh boards prove
//                           empty, or races a board that says the next train is >= 5 min out
//   8. Segment conservation the fresh adjacent-board differential proves N cars in a
//                           span while the picture shows a different N; plus same-id
//                           equivalent speed over the kinematic ceiling (130 km/h)
//   9. Terminus presence    origin terminus (TUM DOWN / WKS UP) with fresh ttnt <= 2
//                           must hold a staged car (<= 0.25 km) without sudden pop-in
//  10. Visual standoff      a train approaching an intermediate station whose fresh
//                           board reads nearest >= 2 must stay >= 0.20 km upstream
//
// Axioms 6-10 are measured from the RAW boards alone (the differential occupancy
// proof below never reads tracker internals), so the yardstick cannot be gamed
// by a patch inside the tracker.
//
// Usage:
//   node tools/audit-replay.mjs <file-or-dir...> [--json] [--max-samples 15] [--fail-on-violation]

import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { createGunzip } from "node:zlib"

import { createNetwork } from "../lib/mtr-network.js"
import { estimateTrains, setChainToleranceMs, setHopModel } from "../lib/mtr-estimate.js"
import { createModel, measuredHeadways, smoothHeadway } from "../lib/tml-model.js"
import { createOccupancy, progressKm } from "../lib/mtr-occupancy.js"
import { createEdgeTracker, createTracker, SAFE_SPACING_KM } from "../lib/tml-motion.js"
import { buildSchedule, hhmm } from "../assets/train-schedule.js"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")

const TERMINI = new Set(["TUM", "WKS"])
const ORIGIN_LANES = [
  { station: "TUM", dir: "DOWN" },
  { station: "WKS", dir: "UP" },
]
const HEADWAY_EMA_ALPHA = 0.35
const FRESH_EVIDENCE_MS = 35_000
const SESSION_GAP_MS = 180_000
const HKT_OFFSET_MS = 8 * 3_600_000
// Axiom 6-10 thresholds.
const BACKWARD_TOL_KM = 0.02
const GHOST_PREDICT_SEC = 150
const GHOST_BOARD_MIN_TTNT = 5
const SPEED_CEIL_KMH = 130
const TERMINUS_STAGE_KM = 0.25
const TERMINUS_POPIN_GAP_MS = 45_000
const VISUAL_STANDOFF_KM = 0.20
// A platform that announced this service at <= 1 min was looking at the train on it.
// The grace is tied to that one car's run id (never the whole platform), so a following
// service on the same headway cannot borrow it. When that reading turns over, the
// engine's release semantics carry the train across the capsule over the next minute or
// two: two board cycles is the grace the physical departure needs before the approach
// rules can call the same overlap a fake stop.
const RELEASE_TRANSITION_MS = 160_000
// A board refreshes once a minute, so a car within roughly that much ground of a
// station can be counted on either side of the boundary without disagreeing with
// physics. Only cars genuinely clear of both ends of a span are counted against it.
const BOUNDARY_GRACE_KM = 0.7
const FRAME_MATCH_MAX_MS = 120_000

function formatHktDateTime(ms) {
  if (!Number.isFinite(ms)) return "unknown"
  const iso = new Date(ms + HKT_OFFSET_MS).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} HKT`
}

function spanSummary(s, passes) {
  if (!s.checked) return "no provable spans"
  const per = (v) => (v / Math.max(1, passes)).toFixed(2)
  return `spans=${s.checked} proven=${s.provenSpans} unprovable=${s.unprovable} `
    + `cars/round proven=${per(s.provenCars)} drawn=${per(s.drawnCars)}`
}

function usage() {
  return [
    "Usage: node tools/audit-replay.mjs <file-or-dir...> [options]",
    "",
    "Options:",
    "  --json                Print machine-readable JSON report",
    "  --max-samples <N>     Max sample lines printed per invariant (default: 15)",
    "  --fail-on-violation   Exit with code 1 if any invariant has violations",
    "  -h, --help            Show this help message",
  ].join("\n")
}
function parseArgs(argv) {
  const opts = {
    inputs: [],
    json: false,
    maxSamples: 15,
    failOnViolation: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "-h" || arg === "--help") {
      opts.help = true
      return opts
    }
    if (arg === "--json") {
      opts.json = true
      continue
    }
    if (arg === "--fail-on-violation") {
      opts.failOnViolation = true
      continue
    }
    if (arg === "--max-samples") {
      opts.maxSamples = Number(argv[++i])
      continue
    }
    if (arg.startsWith("--max-samples=")) {
      opts.maxSamples = Number(arg.slice(14))
      continue
    }
    if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`)
    opts.inputs.push(resolve(arg))
  }
  if (!Number.isInteger(opts.maxSamples) || opts.maxSamples < 0) {
    throw new Error(`Invalid --max-samples value: ${opts.maxSamples}`)
  }
  return opts
}

function expandInputs(inputs) {
  const files = []
  for (const target of inputs) {
    const st = statSync(target)
    if (st.isDirectory()) {
      const names = readdirSync(target)
        .filter((name) => name.endsWith(".jsonl.gz") || name.endsWith(".jsonl"))
        .sort()
      for (const name of names) files.push(join(target, name))
    } else {
      files.push(target)
    }
  }
  return files
}

// A recording set is a handful of independent sessions, not one timeline. The
// directory walk above sorts by NAME, which is not the ORDER the clocks ran in
// (sat-offpeak starts ~2 days before mon-pm-peak). Feeding them in name order
// makes the timestamp jump backwards between files, and because the loop below
// clamps non-increasing times up to prevNow + 1, a whole earlier session gets
// replayed as a single stuck instant — the tracker never resets and reports
// phantom duplicates. Read each file's first record and run them in clock order.
function recordTime(record) {
  if (!record || typeof record !== "object") return Number.NaN
  return Number.isFinite(record.recordedAt) ? record.recordedAt : Date.parse(record.observedAt ?? "")
}

function peekStartTime(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const raw = createReadStream(filePath)
    const stream = filePath.endsWith(".gz") ? raw.pipe(createGunzip()) : raw
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      rl.close()
      stream.destroy?.()
      raw.destroy?.()
      resolvePromise(value)
    }
    rl.on("line", (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let record
      try {
        record = JSON.parse(trimmed)
      } catch (err) {
        return finish(Number.NaN)
      }
      const ms = recordTime(record)
      if (Number.isFinite(ms)) finish(ms)
    })
    rl.on("close", () => finish(Number.NaN))
    rl.on("error", (err) => {
      if (!settled) {
        settled = true
        rejectPromise(err)
      }
    })
  })
}

async function orderByStartTime(files) {
  const timed = []
  for (const filePath of files) timed.push({ filePath, start: await peekStartTime(filePath) })
  timed.sort((a, b) => (Number.isFinite(a.start) ? a.start : Number.POSITIVE_INFINITY)
    - (Number.isFinite(b.start) ? b.start : Number.POSITIVE_INFINITY))
  return timed.map((entry) => entry.filePath)
}

async function* readRecords(filePath) {
  const raw = createReadStream(filePath)
  const stream = filePath.endsWith(".gz") ? raw.pipe(createGunzip()) : raw
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  let lineNo = 0
  for await (const line of rl) {
    lineNo += 1
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      yield JSON.parse(trimmed)
    } catch (err) {
      throw new Error(`${filePath}:${lineNo} invalid JSON: ${err.message}`)
    }
  }
}

function buildObservations(record, model, now) {
  if (Array.isArray(record.observations) && record.observations.length) {
    return record.observations.map((o) => ({
      ...o,
      line: o.line ?? "TML",
      fetchedAt: o.fetchedAt ?? now,
    }))
  }
  const observations = []
  for (const board of record.boards ?? []) {
    if (!board || !board.station || !Number.isFinite(board.observedAt)) continue
    for (const tr of board.trains ?? []) {
      const ks = model.km(board.station)
      const kd = model.km(tr.dest)
      if (ks == null || kd == null || ks === kd) continue
      observations.push({
        line: board.line ?? "TML",
        station: board.station,
        dest: tr.dest,
        plat: tr.plat ?? "",
        seq: tr.seq ?? "",
        ttnt: tr.ttnt,
        dueAt: Number.isFinite(tr.dueAt) ? tr.dueAt : board.observedAt + tr.ttnt * 60_000,
        observedAt: board.observedAt,
        fetchedAt: now,
        delay: tr.delay ?? null,
        timeType: tr.timeType ?? "A",
        source: tr.source ?? "",
        scheduled: Boolean(tr.scheduled),
        exactTime: tr.exactTime ?? "",
        dueAtExact: Boolean(tr.dueAtExact),
        viaRacecourse: Boolean(tr.viaRacecourse),
      })
    }
  }
  return observations
}
// The differential proof itself lives in lib/mtr-occupancy.js, shared with the
// tracker so the yardstick and the engine read the same physics. What stays here
// is judge-side only: counting which drawn cars fall inside each proven span.

// Which drawn cars the picture claims are inside the span (order[j], order[i]].
// The test is topological, not positional: a car belongs to the span whose
// downstream station it is still heading for (or is standing on), and leaves that
// span the moment it starts running out of it. That is exactly what the boards
// claim too — a train between two stations is listed on the far one's board and no
// longer on the near one's — so the two counts meet on the same convention instead
// of fighting over the few hundred metres around a platform.
function spansOf(visible, spans, lanes) {
  for (const span of spans) {
    const index = lanes[span.dir].index
    const lo = progressKm(span.dir, span.loKm)
    const hi = progressKm(span.dir, span.hiKm)
    const inside = []
    const detail = []
    let nearLo = 0
    let nearHi = 0
    for (const r of visible) {
      if (r.dir !== span.dir) continue
      if (!(index.get(r.dest) > span.i)) continue
      const toIdx = index.get(r.pos.to)
      if (toIdx == null) continue
      const here = progressKm(span.dir, r.km)
      // Cars sitting in this span, including one standing on the far platform.
      if (toIdx > span.j && toIdx <= span.i) {
        inside.push(r)
        detail.push(`${r.id}:${r.pos.phase}@${r.pos.from}->${r.pos.to}`)
        if (here - lo <= BOUNDARY_GRACE_KM) nearLo += 1
      }
      // Cars that have just left across the far platform still appear on this
      // span's downstream board for up to a minute.
      if (toIdx === span.i + 1 && hi - here <= BOUNDARY_GRACE_KM) nearHi += 1
    }
    span.visible = inside.length
    span.cars = detail
    span.nearLo = nearLo
    span.nearHi = nearHi
  }
  return spans
}
async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`Error: ${err.message}\n`)
    console.error(usage())
    process.exit(1)
  }
  if (opts.help) {
    console.log(usage())
    process.exit(0)
  }
  if (!opts.inputs.length) {
    console.error("Error: please specify at least one .jsonl.gz file or directory.\n")
    console.error(usage())
    process.exit(1)
  }

  let files
  try {
    files = await orderByStartTime(expandInputs(opts.inputs))
  } catch (err) {
    console.error(`Error reading input path: ${err.message}`)
    process.exit(1)
  }
  if (!files.length) {
    console.error("No .jsonl.gz or .jsonl files found in the specified input(s).")
    process.exit(1)
  }

  const netJson = JSON.parse(readFileSync(join(root, "data/tml-network.json"), "utf8"))
  const trackJson = JSON.parse(readFileSync(join(root, "data/tml-track.json"), "utf8"))
  const network = createNetwork(netJson)
  const model = createModel(netJson, trackJson)
  setHopModel((from, to) => model.arrivalGapMinutes(from, to))

  const orderIndex = new Map(model.order.map((code, idx) => [code, idx]))
  const occupancy = createOccupancy(model)
  const lanes = occupancy.lanes
  const edgeTracker = createEdgeTracker(model)
  const tracker = createTracker(model)

  let measured = { UP: null, DOWN: null }
  let prevNow = null
  let prevVisible = new Map()
  let vanished = []
  let prevFrame = new Map()
  let sessionPass = 0
  let prevOriginState = new Map()
  let releaseAnnounce = new Map()

  const stats = {
    files: files.length,
    totalPasses: 0,
    okPasses: 0,
    failedPasses: 0,
    noticePasses: 0,
    sessionGaps: 0,
    fileResets: 0,
    firstAt: null,
    lastAt: null,
    visibleSum: 0,
    headway: {
      UP: { min: Infinity, max: -Infinity, sum: 0, count: 0 },
      DOWN: { min: Infinity, max: -Infinity, sum: 0, count: 0 },
    },
    terminus: {
      WKS: { excessWait: 0, slotCollision: 0, checked: 0 },
      TUM: { excessWait: 0, slotCollision: 0, checked: 0 },
    },
    spans: {
      DOWN: { checked: 0, provenSpans: 0, unprovable: 0, provenCars: 0, drawnCars: 0 },
      UP: { checked: 0, provenSpans: 0, unprovable: 0, provenCars: 0, drawnCars: 0 },
    },
    frames: { compared: 0 },
  }

  const findings = {
    disappearance: [],
    missingTrain: [],
    ghostStop: [],
    duplicateBunching: [],
    terminusTurnaround: [],
    backwardJump: [],
    movingGhost: [],
    segmentConservation: [],
    terminusPresence: [],
    visualStandoff: [],
  }

  let prevRaw = null
  for (const filePath of files) {
    let firstInFile = true
    for await (const record of readRecords(filePath)) {
      stats.totalPasses += 1
      const raw = recordTime(record)
      if (!Number.isFinite(raw)) {
        stats.failedPasses += 1
        continue
      }

      // Reset the shared tracker at every file boundary and whenever the real
      // recorded clock jumps more than SESSION_GAP_MS in EITHER direction. The
      // previous forward-only test ran on the clamped `now`, so a backwards
      // session hand-off slipped through unreset (see expandInputs above).
      const gap = prevRaw != null && Math.abs(raw - prevRaw) > SESSION_GAP_MS
      if (firstInFile || gap) {
        edgeTracker.clear()
        tracker.clear()
        measured = { UP: null, DOWN: null }
        prevVisible = new Map()
        vanished = []
        prevFrame = new Map()
        sessionPass = 0
        prevOriginState = new Map()
        releaseAnnounce = new Map()
        prevNow = null
        if (firstInFile) {
          if (prevRaw != null) stats.fileResets += 1
        } else {
          stats.sessionGaps += 1
        }
      }
      firstInFile = false

      let now = raw
      if (prevNow != null && now <= prevNow) now = prevNow + 1
      if (stats.firstAt == null) stats.firstAt = now
      stats.lastAt = now
      prevRaw = raw
      prevNow = now

      if (record.notice) {
        stats.noticePasses += 1
        edgeTracker.clear()
        tracker.clear()
        prevVisible = new Map()
        vanished = []
        prevFrame = new Map()
        sessionPass = 0
        prevOriginState = new Map()
        releaseAnnounce = new Map()
        continue
      }
      if (!record.ok || !Array.isArray(record.boards) || record.boards.length === 0) {
        stats.failedPasses += 1
        continue
      }
      stats.okPasses += 1
      sessionPass += 1

      const boards = record.boards
      const observations = buildObservations(record, model, now)
      const readings = []
      for (const o of observations) {
        const ks = model.km(o.station)
        const kd = model.km(o.dest)
        if (ks == null || kd == null || ks === kd) continue
        readings.push({ station: o.station, dir: kd > ks ? "DOWN" : "UP", dueAt: o.dueAt, ttnt: o.ttnt })
      }
      const freshHw = measuredHeadways(readings)
      for (const dir of ["UP", "DOWN"]) {
        measured[dir] = smoothHeadway(measured[dir], freshHw[dir])

        if (Number.isFinite(measured[dir])) {
          const s = stats.headway[dir]
          s.min = Math.min(s.min, measured[dir])
          s.max = Math.max(s.max, measured[dir])
          s.sum += measured[dir]
          s.count += 1
        }
      }

      const hwValues = [measured.UP, measured.DOWN].filter((v) => Number.isFinite(v) && v > 0)
      const lineHw = hwValues.length === 2 ? (hwValues[0] + hwValues[1]) / 2 : (hwValues[0] ?? null)
      setChainToleranceMs(lineHw ? Math.min(65_000, Math.max(45_000, lineHw * 420)) : 65_000)

      const pinnedObs = edgeTracker.pin(observations)
      const fallback = pinnedObs.length
        ? estimateTrains(network.routes_(), pinnedObs, network.point.bind(network)).map((train) => ({
          ...train,
          observedAtMs: train.observedAt,
          dueAtMs: train.dueAt,
        }))
        : []

      tracker.update({
        fallback,
        headwayOf: (dir) => measured[dir],
        boards,
      }, now)
      if (fallback.length) model.learn(fallback)

      const visible = tracker.frame(now)
      stats.visibleSum += visible.length

      // Build per-station fresh board lookups for invariants #2, #3, #4.
      const freshBoardStations = new Set()
      const freshBoardNearest = new Map()
      const freshBoardMinRow = new Map()
      const freshBoardMinDue = new Map()
      const freshBoardTimes = new Map()
      for (const board of boards) {
        if (!board || !Number.isFinite(board.observedAt) || now - board.observedAt > FRESH_EVIDENCE_MS) continue
        freshBoardStations.add(board.station)
        const ks = model.km(board.station)
        if (ks == null) continue
        for (const tr of board.trains ?? []) {
          const kd = model.km(tr.dest)
          if (kd == null || kd === ks || !Number.isFinite(tr.ttnt)) continue
          const dir = kd > ks ? "DOWN" : "UP"
          if (tr.ttnt <= 1) {
            // Tie the release announcement to the single car the row was looking at: the
            // closest visible car still aiming at this platform on this service. A
            // station-wide key would let a following car on the same service coast across
            // the band on the leader's announcement at morning-rush headways (~2.3 min,
            // inside the 160 s grace) — precisely the fake press rule 10 exists to catch.
            let announced = null
            let announcedGap = Infinity
            for (const c of visible) {
              if (c.dir !== dir || c.dest !== tr.dest) continue
              if (c.pos.to !== board.station) continue
              if (c.pos.phase !== "run" && c.pos.phase !== "dwell") continue
              const gap = Math.abs(progressKm(dir, ks) - progressKm(dir, c.km))
              if (gap < announcedGap) { announcedGap = gap; announced = c }
            }
            if (announced) releaseAnnounce.set(`${announced.id}|${board.station}`, board.observedAt)
          }
          const key = `${board.station}|${dir}`
          const cur = freshBoardNearest.get(key)
          if (cur == null || tr.ttnt < cur) {
            freshBoardNearest.set(key, tr.ttnt)
            freshBoardMinRow.set(key, tr)
          }
          const dueMs = Number.isFinite(tr.dueAt) ? tr.dueAt : board.observedAt + tr.ttnt * 60_000
          if (cur == null || tr.ttnt < cur) freshBoardMinDue.set(key, dueMs)
          const list = freshBoardTimes.get(key) ?? []
          list.push(dueMs)
          freshBoardTimes.set(key, list)
        }
      }
      const freshBoardGapMin = new Map()
      for (const [key, times] of freshBoardTimes) {
        times.sort((a, b) => a - b)
        const uniq = []
        for (const t of times) {
          if (!uniq.length || t - uniq[uniq.length - 1] >= 5_000) uniq.push(t)
        }
        if (uniq.length >= 2) freshBoardGapMin.set(key, (uniq[1] - uniq[0]) / 60_000)
      }

      // 1. Mid-line disappearance: non-terminal run vanishes then another matching
      //    same-dir run reappears within 60 s nearby.
      const currVisibleMap = new Map()
      for (const r of visible) {
        currVisibleMap.set(r.id, {
          id: r.id,
          dir: r.dir,
          dest: r.dest,
          km: r.km,
          from: r.pos.from,
          to: r.pos.to,
          phase: r.pos.phase,
        })
      }
      for (const [id, prev] of prevVisible) {
        if (currVisibleMap.has(id)) continue
        const atTerminal = prev.phase === "arrived" || prev.from === prev.dest || TERMINI.has(prev.from)
        if (!atTerminal) {
          vanished.push({ ...prev, station: prev.from, vanishedAt: now })
        }
      }
      vanished = vanished.filter((v) => now - v.vanishedAt <= 60_000)
      for (const r of visible) {
        if (prevVisible.has(r.id)) continue
        const matchIdx = vanished.findIndex((v) => {
          if (v.dir !== r.dir) return false
          const dtMs = now - v.vanishedAt
          if (dtMs <= 0 || dtMs > 60_000) return false
          const dtSec = dtMs / 1000
          const deltaKm = r.dir === "DOWN" ? r.km - v.km : v.km - r.km
          return deltaKm >= -0.6 && deltaKm <= Math.max(1.2, dtSec * 0.025 + 0.8)
        })
        if (matchIdx >= 0) {
          const [v] = vanished.splice(matchIdx, 1)
          const dtSec = ((now - v.vanishedAt) / 1000).toFixed(0)
          const deltaKm = (r.dir === "DOWN" ? r.km - v.km : v.km - r.km).toFixed(2)
          findings.disappearance.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: v.station,
            dir: r.dir,
            detail: `${v.id} -> ${r.id} dest=${r.dest} vanished ${dtSec}s near ${v.station} (${v.km.toFixed(2)}km -> ${r.km.toFixed(2)}km, d=${deltaKm}km)`,
          })
        }
      }
      prevVisible = currVisibleMap

      // 2. Missing train: fresh board has ttnt 0 or 1, yet no visible train sits
      //    in the approaching hop or platform zone.
      for (const [key, minTtnt] of freshBoardNearest) {
        if (minTtnt !== 0 && minTtnt !== 1) continue
        const [station, dir] = key.split("|")
        const idx = orderIndex.get(station)
        if (idx == null) continue
        const staKm = model.km(station)
        const prevSta = dir === "DOWN" ? model.order[idx - 1] : model.order[idx + 1]
        const hopKm = prevSta ? Math.abs(staKm - model.km(prevSta)) : 1.5
        const loKm = minTtnt === 0 ? -Math.max(1.5, hopKm * 0.7) : -Math.max(2.8, hopKm + 0.6)
        const hiKm = minTtnt === 0 ? 0.8 : 0.5

        let covered = false
        let nearestDist = Infinity
        for (const r of visible) {
          if (r.dir !== dir) continue
          const dist = Math.abs(r.km - staKm)
          if (dist < nearestDist) nearestDist = dist
          const signed = dir === "DOWN" ? r.km - staKm : staKm - r.km
          if (r.pos.from === station || r.pos.to === station || (signed >= loKm && signed <= hiKm)) {
            covered = true
            break
          }
        }
        if (!covered) {
          const tr = freshBoardMinRow.get(key)
          findings.missingTrain.push({
            at: now,
            hkt: formatHktDateTime(now),
            station,
            dir,
            detail: `ttnt=${minTtnt} dest=${tr?.dest ?? "?"} uncaught at ${station} (nearest visible ${Number.isFinite(nearestDist) ? `${nearestDist.toFixed(2)}km` : "none"})`,
          })
        }
      }

      // 3. Ghost stop: parked marker at an intermediate station whose fresh board
      //    proves the next train is still >= 3 min away.
      for (const r of visible) {
        const p = r.pos
        if (p.phase !== "dwell" && p.phase !== "wait" && p.phase !== "arrived") continue
        if (TERMINI.has(p.from) || p.from === r.dest) continue
        if (!freshBoardStations.has(p.from)) continue
        const nearest = freshBoardNearest.get(`${p.from}|${r.dir}`)
        if (nearest != null && nearest >= 3) {
          findings.ghostStop.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: p.from,
            dir: r.dir,
            detail: `${r.id} (${p.phase} at ${p.from}, dest=${r.dest}) while board nearest=${nearest} min`,
          })
        }
      }

      // 4. Duplicate bunching: same-dir non-terminal runs closer than 0.5 km while
      //    local fresh board shows >= 3 min between first two departures (or < SAFE_SPACING_KM).
      for (const dir of ["UP", "DOWN"]) {
        const line = visible
          .filter((r) => r.dir === dir && r.pos.phase !== "arrived" && !(r.pos.phase === "wait" && TERMINI.has(r.pos.from)))
          .sort((a, b) => a.km - b.km)
        for (let i = 1; i < line.length; i += 1) {
          const a = line[i - 1]
          const b = line[i]
          const gapKm = b.km - a.km
          let localGapMin = null
          for (const sta of [a.pos.to, a.pos.from, b.pos.to, b.pos.from]) {
            if (!sta || TERMINI.has(sta)) continue
            const g = freshBoardGapMin.get(`${sta}|${dir}`)
            if (Number.isFinite(g) && (localGapMin == null || g < localGapMin)) localGapMin = g
          }
          if (gapKm < SAFE_SPACING_KM - 0.01 || (gapKm < 0.5 && localGapMin != null && localGapMin >= 3)) {
            const sta = b.pos.to || b.pos.from
            findings.duplicateBunching.push({
              at: now,
              hkt: formatHktDateTime(now),
              station: sta,
              dir,
              detail: `${a.id}+${b.id} gap=${gapKm.toFixed(3)}km near ${sta}${localGapMin != null ? ` (board gap=${localGapMin.toFixed(1)}m)` : ""}`,
            })
          }
        }
      }

      // 5. Terminus turnaround anomalies at both WKS and TUM.
      const ctx = {
        model,
        network,
        routes: network.routes,
        observations,
        measured,
        newestAt: now,
        now,
        runs: visible,
      }
      for (const term of ["WKS", "TUM"]) {
        const inDir = term === "WKS" ? "DOWN" : "UP"
        const oppDir = term === "WKS" ? "UP" : "DOWN"
        const hwSec = measured[oppDir] ?? measured[inDir] ?? null
        const maxWaitSec = Math.max(12 * 60, hwSec ? 2.2 * hwSec : 12 * 60)
        const scheduled = []
        for (const r of visible) {
          if (r.dest !== term) continue
          stats.terminus[term].checked += 1
          const sched = buildSchedule(r, ctx)
          if (sched.leave != null) scheduled.push({ run: r, sched })
          if (sched.leave != null && Number.isFinite(sched.turnSec) && sched.turnSec > maxWaitSec) {
            stats.terminus[term].excessWait += 1
            findings.terminusTurnaround.push({
              at: now,
              hkt: formatHktDateTime(now),
              station: term,
              dir: inDir,
              kind: "excess-wait",
              detail: `${r.id} wait=${(sched.turnSec / 60).toFixed(1)}m > ${(maxWaitSec / 60).toFixed(1)}m (arr ${hhmm(sched.arriveTerm)} -> ~${hhmm(sched.leave)}, src=${sched.returnSource})`,
            })
          }
        }
        scheduled.sort((a, b) => a.sched.leave - b.sched.leave)
        for (let i = 1; i < scheduled.length; i += 1) {
          const prev = scheduled[i - 1]
          const curr = scheduled[i]
          if (Math.abs(curr.sched.leave - prev.sched.leave) < 30_000) {
            stats.terminus[term].slotCollision += 1
            findings.terminusTurnaround.push({
              at: now,
              hkt: formatHktDateTime(now),
              station: term,
              dir: inDir,
              kind: "slot-collision",
              detail: `${prev.run.id} & ${curr.run.id} collide at ~${hhmm(curr.sched.leave)} (arr ${hhmm(prev.sched.arriveTerm)} / ${hhmm(curr.sched.arriveTerm)}, src=${curr.sched.returnSource})`,
            })
          }
        }
      }

      // 6. Backward jump / speed ceiling: the same train id between adjacent
      //    rounds must only ever gain ground, and never faster than the line can.
      const thisFrame = new Map()
      for (const r of visible) {
        thisFrame.set(r.id, {
          km: r.km, dir: r.dir, at: now, dest: r.dest,
          phase: r.pos.phase, from: r.pos.from, to: r.pos.to,
        })
        const prev = prevFrame.get(r.id)
        if (!prev || prev.dir !== r.dir) continue
        const dtSec = (now - prev.at) / 1000
        if (!(dtSec > 0) || dtSec > FRAME_MATCH_MAX_MS / 1000) continue
        stats.frames.compared += 1
        const dKm = progressKm(r.dir, r.km) - progressKm(r.dir, prev.km)
        const kmh = (Math.abs(dKm) / dtSec) * 3600
        const sta = r.pos.to || r.pos.from
        if (dKm < -BACKWARD_TOL_KM) {
          findings.backwardJump.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: sta,
            dir: r.dir,
            detail: `${r.id} ${prev.phase}@${prev.from}->${prev.to} ${prev.km.toFixed(3)}km -> ${r.km.toFixed(3)}km (${dKm.toFixed(3)}km in ${dtSec.toFixed(0)}s) dest=${r.dest}`,
          })
        } else if (kmh > SPEED_CEIL_KMH) {
          findings.segmentConservation.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: sta,
            dir: r.dir,
            kind: "speed",
            detail: `${r.id} teleported ${dKm.toFixed(2)}km in ${dtSec.toFixed(0)}s = ${kmh.toFixed(0)}km/h > ${SPEED_CEIL_KMH}km/h`,
          })
        }
      }
      prevFrame = thisFrame

      // 7 + 8. Adjacent-board differential occupancy, then per-car and per-span
      //      comparisons against what the picture actually draws. A span whose two
      //      boards cannot separate one offset from the next carries no evidence and
      //      is counted as unverifiable instead of being blamed on the tracker.
      const spans = spansOf(visible, occupancy.spans(boards, now), lanes)
      for (const span of spans) {
        const s = stats.spans[span.dir]
        s.checked += 1
        if (span.proven == null) {
          s.unprovable += span.ambiguous ? 1 : 0
          continue
        }
        s.provenSpans += 1
        s.provenCars += span.proven
        s.drawnCars += span.visible
      }
      const spanFor = (r) => {
        const idx = lanes[r.dir].index.get(r.pos.to)
        if (idx == null) return null
        const here = progressKm(r.dir, r.km)
        let best = null
        for (const span of spans) {
          if (span.dir !== r.dir || span.i !== idx || span.proven == null) continue
          const lo = progressKm(span.dir, span.loKm)
          const hi = progressKm(span.dir, span.hiKm)
          if (!(here > lo + 0.01 && here <= hi + 0.01)) continue
          if (!best || span.bridged < best.bridged) best = span
        }
        return best
      }
      for (const r of visible) {
        const p = r.pos
        if (p.phase !== "run") continue
        // A station board never lists a train whose own destination is that station,
        // so its silence about such a car proves nothing: the same carve-out the
        // differential and the ghost-stop test already make.
        if (p.to === r.dest) continue
        const nearest = freshBoardNearest.get(`${p.to}|${r.dir}`)
        const span = spanFor(r)
        if (nearest != null && nearest >= GHOST_BOARD_MIN_TTNT && Number.isFinite(p.secsToNext) && p.secsToNext < GHOST_PREDICT_SEC) {
          findings.movingGhost.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: p.to,
            dir: r.dir,
            kind: "board-void",
            detail: `${r.id} running into ${p.to} in ${(p.secsToNext / 60).toFixed(1)}m but that board reads nearest=${nearest}m`,
          })
          continue
        }
        const clear = progressKm(r.dir, r.km) - progressKm(r.dir, span?.loKm ?? -Infinity) > BOUNDARY_GRACE_KM
        if (span && span.proven === 0 && clear && span.visible - span.nearLo > span.slack) {
          findings.movingGhost.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: p.to,
            dir: r.dir,
            kind: "void-segment",
            detail: `${r.id} drawn inside ${span.lo}->${span.hi} (dest=${r.dest}) which ${span.lo} ${span.upRows} row(s) vs ${span.hi} ${span.downRows} row(s) prove empty; drawn [${span.cars.join(" ")}]`,
          })
        }
      }
      const nearCars = (span) => visible
        .filter((r) => r.dir === span.dir)
        .map((r) => ({ r, d: progressKm(r.dir, r.km) - progressKm(r.dir, span.hiKm) }))
        .filter((e) => Math.abs(e.d) <= 3.5)
        .sort((a, b) => Math.abs(a.d) - Math.abs(b.d))
        .slice(0, 3)
        .map((e) => `${e.r.id}${e.d >= 0 ? "+" : ""}${e.d.toFixed(2)}km:${e.r.pos.phase}@${e.r.pos.from}->${e.r.pos.to}:dest${e.r.dest}`)
        .join(" ")
      for (const span of spans) {
        if (span.proven == null) continue
        const slack = span.slack + (span.bridged > 0 ? 1 : 0)
        if (span.visible - span.nearLo > span.proven + slack) {
          findings.segmentConservation.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: span.hi,
            dir: span.dir,
            kind: "over",
            detail: `${span.lo}->${span.hi} boards prove ${span.proven} car(s), picture draws ${span.visible} [${span.cars.join(" ")}] (${span.lo} rows=${span.upRows}, ${span.hi} rows=${span.downRows}, tol=${(span.tolMs / 1000).toFixed(0)}s, slack=${slack}${span.bridged ? `, bridged=${span.bridged}` : ""}) near: ${nearCars(span)}`,
          })
        } else if (span.proven > span.visible + span.nearHi + slack) {
          findings.segmentConservation.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: span.hi,
            dir: span.dir,
            kind: "under",
            detail: `${span.lo}->${span.hi} boards prove ${span.proven} car(s), picture draws ${span.visible} (arr ${span.due.map((t) => hhmm(t)).join(",")} at +${((span.due[0] - now) / 60_000).toFixed(1)}m, ${span.lo} rows=${span.upRows}) near: ${nearCars(span)}`,
          })
        }
      }

      // 9. Terminus presence: origin terminus (TUM DOWN / WKS UP) with fresh
      //    ttnt <= 2 must hold a staged car (<= 0.25 km) and never suddenly pop
      //    a car in when the previous poll (<= 45s) already had ttnt <= 3 empty.
      for (const { station, dir } of ORIGIN_LANES) {
        const key = `${station}|${dir}`
        const nearest = freshBoardNearest.get(key)
        const originKm = model.km(station)
        const staged = visible.filter((r) => r.dir === dir && Math.abs(r.km - originKm) <= TERMINUS_STAGE_KM)
        const hasCar = staged.length > 0
        const prevO = prevOriginState.get(key)
        const dueMs = freshBoardMinDue.get(key) ?? null
        if (sessionPass > 1 && nearest != null && nearest <= 2) {
          // The announced depart minute has already passed: the row lingers on the board
          // for the rest of the poll cycle after the train physically left, and the
          // picture leaves with it. Presence is only owed for a departure the board has
          // not announced yet.
          if (!hasCar && (dueMs == null || dueMs > now)) {
            findings.terminusPresence.push({
              at: now,
              hkt: formatHktDateTime(now),
              station,
              dir,
              kind: "empty-before-depart",
              detail: `${station} ${dir} fresh ttnt=${nearest} but no visible car within ${TERMINUS_STAGE_KM}km`,
            })
          } else if (
            prevO &&
            now - prevO.at <= TERMINUS_POPIN_GAP_MS &&
            prevO.nearest != null &&
            prevO.nearest <= 3 &&
            !prevO.hasCar &&
            staged.some((r) => !prevFrame.has(r.id) || prevO.ids.every((id) => id !== r.id))
          ) {
            const popped = staged.find((r) => !prevO.ids.includes(r.id)) ?? staged[0]
            findings.terminusPresence.push({
              at: now,
              hkt: formatHktDateTime(now),
              station,
              dir,
              kind: "sudden-popin",
              detail: `${popped.id} popped in at ${station} ${dir} (ttnt=${nearest}) after empty prev poll (ttnt=${prevO.nearest}, dt=${((now - prevO.at) / 1000).toFixed(0)}s)`,
            })
          }
        }
        prevOriginState.set(key, {
          at: now,
          nearest: nearest ?? null,
          hasCar,
          ids: staged.map((r) => r.id),
        })
      }

      // 10. Visual standoff: a train approaching an intermediate station whose
      //     fresh board reads nearest >= 2 must not press within < 0.20 km
      //     upstream of that station capsule (prevents fake-stop overlap).
      for (const r of visible) {
        const p = r.pos
        if (p.phase !== "run") continue
        const target = p.to
        if (!target || TERMINI.has(target) || target === r.dest) continue
        if (!freshBoardStations.has(target)) continue
        const nearest = freshBoardNearest.get(`${target}|${r.dir}`)
        if (nearest == null || nearest < 2) continue
        // Release transition: the board was looking at this very car — tied by run id at
        // the moment it announced the service at <= 1 min — within the last two poll
        // cycles. The engine's release semantics then carry the car across the capsule as
        // the reading turns over; that overlap is a departure in progress, not a fake stop
        // pressed onto an empty station. A following car on the same service never earned
        // the tie, so it cannot ride the leader's announcement.
        const ann = releaseAnnounce.get(`${r.id}|${target}`)
        if (ann != null && now - ann <= RELEASE_TRANSITION_MS) continue
        const staKm = model.km(target)
        if (staKm == null) continue
        const distUpstream = progressKm(r.dir, staKm) - progressKm(r.dir, r.km)
        if (distUpstream >= -0.02 && distUpstream < VISUAL_STANDOFF_KM) {
          findings.visualStandoff.push({
            at: now,
            hkt: formatHktDateTime(now),
            station: target,
            dir: r.dir,
            kind: "standoff",
            detail: `${r.id} (run ${p.from}->${target}, dest=${r.dest}) pressed ${distUpstream.toFixed(3)}km upstream of ${target} while board nearest=${nearest}m`,
          })
        }
      }
    }
  }

  const totalViolations = Object.values(findings).reduce((sum, list) => sum + list.length, 0)
  const formatHwStat = (s) => s.count
    ? `${(s.min / 60).toFixed(2)}m / ${(s.sum / s.count / 60).toFixed(2)}m / ${(s.max / 60).toFixed(2)}m`
    : "n/a"

  if (opts.json) {
    console.log(JSON.stringify({
      stats: {
        ...stats,
        firstAtHkt: formatHktDateTime(stats.firstAt),
        lastAtHkt: formatHktDateTime(stats.lastAt),
        avgVisibleTrains: stats.okPasses ? Number((stats.visibleSum / stats.okPasses).toFixed(2)) : 0,
        occupancy: {
          DOWN: spanSummary(stats.spans.DOWN, stats.okPasses),
          UP: spanSummary(stats.spans.UP, stats.okPasses),
        },
        headway: {
          UP: stats.headway.UP.count ? { minSec: stats.headway.UP.min, avgSec: stats.headway.UP.sum / stats.headway.UP.count, maxSec: stats.headway.UP.max } : null,
          DOWN: stats.headway.DOWN.count ? { minSec: stats.headway.DOWN.min, avgSec: stats.headway.DOWN.sum / stats.headway.DOWN.count, maxSec: stats.headway.DOWN.max } : null,
        },
      },
      totalViolations,
      counts: Object.fromEntries(Object.entries(findings).map(([k, v]) => [k, v.length])),
      kinds: Object.fromEntries(Object.entries(findings).map(([k, v]) => [k, Object.fromEntries(
        [...new Set(v.map((item) => item.kind).filter(Boolean))].map((kind) => [kind, v.filter((item) => item.kind === kind).length]),
      )])),
      findings,
    }, null, 2))
  } else {
    console.log("================================================================")
    console.log("TML Replay Audit — 10 Physical Axioms")
    console.log("================================================================")
    console.log(`Files      : ${stats.files} file(s)`)
    console.log(`Passes     : ${stats.totalPasses} total (${stats.okPasses} ok, ${stats.failedPasses} failed, ${stats.noticePasses} notice, ${stats.sessionGaps} session gaps, ${stats.fileResets} file resets)`)
    console.log(`Time range : ${formatHktDateTime(stats.firstAt)} -> ${formatHktDateTime(stats.lastAt)}`)
    console.log(`Avg visible: ${stats.okPasses ? (stats.visibleSum / stats.okPasses).toFixed(1) : "0.0"} trains/pass`)
    console.log(`Headway UP : min / avg / max = ${formatHwStat(stats.headway.UP)}`)
    console.log(`Headway DN : min / avg / max = ${formatHwStat(stats.headway.DOWN)}`)
    console.log(`Occupancy  : DOWN ${spanSummary(stats.spans.DOWN, stats.okPasses)} | UP ${spanSummary(stats.spans.UP, stats.okPasses)}`)
    console.log(`Frame pairs: ${stats.frames.compared} compared for monotonic motion`)
    console.log()

    const labels = [
      ["disappearance", "1. 中途突消失 (Disappearance)"],
      ["missingTrain", "2. 漏畫實車 (Missing Train)"],
      ["ghostStop", "3. 幽靈停站 (Ghost Stop)"],
      ["duplicateBunching", "4. 同向貼尾重複 (Duplicate Bunching)"],
      ["terminusTurnaround", "5. 兩端總站折返異常 (Terminus Turnaround)"],
      ["backwardJump", "6. 向後倒車 (Backward Jump)"],
      ["movingGhost", "7. 區間行駛幽靈車 (Moving Ghost)"],
      ["segmentConservation", "8. 區間車數守恆 (Segment Conservation)"],
      ["terminusPresence", "9. 總站物理在位 (Terminus Presence)"],
      ["visualStandoff", "10. 進站距離一致 (Visual Standoff)"],
    ]
    console.log(`${"Axiom".padEnd(42)} Count  Details`)
    console.log("-".repeat(78))
    for (const [key, title] of labels) {
      const list = findings[key]
      let extra = ""
      if (key === "terminusTurnaround") {
        const w = stats.terminus.WKS
        const t = stats.terminus.TUM
        extra = `WKS(wait=${w.excessWait}, clash=${w.slotCollision}) | TUM(wait=${t.excessWait}, clash=${t.slotCollision})`
      } else if (list.length) {
        const kinds = [...new Set(list.map((item) => item.kind).filter(Boolean))]
        const kindTag = kinds.length
          ? `${kinds.map((k) => `${k}=${list.filter((i) => i.kind === k).length}`).join(" ")} | `
          : ""
        const bySta = new Map()
        for (const item of list) bySta.set(item.station, (bySta.get(item.station) ?? 0) + 1)
        extra = kindTag + [...bySta.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([sta, cnt]) => `${sta}:${cnt}`)
          .join(", ")
      } else {
        extra = "clean"
      }
      console.log(`${title.padEnd(42)} ${String(list.length).padStart(5)}  ${extra}`)
    }

    if (opts.maxSamples > 0) {
      for (const [key, title] of labels) {
        const list = findings[key]
        if (!list.length) continue
        console.log(`\n--- ${title} (showing ${Math.min(opts.maxSamples, list.length)} of ${list.length}) ---`)
        for (const item of list.slice(0, opts.maxSamples)) {
          console.log(`  ${item.hkt} | ${item.station.padEnd(4)} | ${item.dir.padEnd(4)} | ${item.detail}`)
        }
      }
    }
    console.log()
    console.log(`Total axiom violations: ${totalViolations}`)
  }

  if (opts.failOnViolation && totalViolations > 0) process.exit(1)
}

await main()

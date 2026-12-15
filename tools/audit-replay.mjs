// Replay auditor for recorded rt.data.gov.hk snapshots (.jsonl.gz / .jsonl).
//
// Feeds recorded open-data passes sequentially into the live pipeline
// (measuredHeadways -> setChainToleranceMs -> edgeTracker -> estimateTrains ->
// tracker -> model.learn -> buildSchedule) and checks five physical invariants:
//   1. Disappearance        non-terminal train vanishes then reappears <= 60 s nearby
//   2. Missing train        fresh board reads ttnt 0 or 1 with no visible car nearby
//   3. Ghost stop           fresh board reads nearest >= 3 at a parked intermediate dot
//   4. Duplicate bunching   same-dir mainline pair < 0.5 km while board gap >= 3 min (or < SAFE_SPACING_KM)
//   5. Terminus turnaround  excess wait (> max(12m, 2.2*hw)) or colliding ~HH:MM slots at WKS/TUM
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
import { createModel, measuredHeadways } from "../lib/tml-model.js"
import { createEdgeTracker, createTracker, SAFE_SPACING_KM } from "../lib/tml-motion.js"
import { buildSchedule, hhmm } from "../assets/train-schedule.js"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")

const TERMINI = new Set(["TUM", "WKS"])
const HEADWAY_EMA_ALPHA = 0.35
const FRESH_EVIDENCE_MS = 35_000
const SESSION_GAP_MS = 180_000
const HKT_OFFSET_MS = 8 * 3_600_000

function formatHktDateTime(ms) {
  if (!Number.isFinite(ms)) return "unknown"
  const iso = new Date(ms + HKT_OFFSET_MS).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} HKT`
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
  const edgeTracker = createEdgeTracker(model)
  const tracker = createTracker(model)

  let measured = { UP: null, DOWN: null }
  let prevNow = null
  let prevVisible = new Map()
  let vanished = []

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
  }

  const findings = {
    disappearance: [],
    missingTrain: [],
    ghostStop: [],
    duplicateBunching: [],
    terminusTurnaround: [],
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
        continue
      }
      if (!record.ok || !Array.isArray(record.boards) || record.boards.length === 0) {
        stats.failedPasses += 1
        continue
      }
      stats.okPasses += 1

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
        const prev = measured[dir]
        const next = freshHw[dir]
        if (!Number.isFinite(next)) measured[dir] = null
        else if (!Number.isFinite(prev)) measured[dir] = next
        else measured[dir] = prev + HEADWAY_EMA_ALPHA * (next - prev)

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
          const key = `${board.station}|${dir}`
          const cur = freshBoardNearest.get(key)
          if (cur == null || tr.ttnt < cur) {
            freshBoardNearest.set(key, tr.ttnt)
            freshBoardMinRow.set(key, tr)
          }
          const dueMs = Number.isFinite(tr.dueAt) ? tr.dueAt : board.observedAt + tr.ttnt * 60_000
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
        headway: {
          UP: stats.headway.UP.count ? { minSec: stats.headway.UP.min, avgSec: stats.headway.UP.sum / stats.headway.UP.count, maxSec: stats.headway.UP.max } : null,
          DOWN: stats.headway.DOWN.count ? { minSec: stats.headway.DOWN.min, avgSec: stats.headway.DOWN.sum / stats.headway.DOWN.count, maxSec: stats.headway.DOWN.max } : null,
        },
      },
      totalViolations,
      counts: Object.fromEntries(Object.entries(findings).map(([k, v]) => [k, v.length])),
      findings,
    }, null, 2))
  } else {
    console.log("================================================================")
    console.log("TML Replay Audit — 5 Physical Invariants")
    console.log("================================================================")
    console.log(`Files      : ${stats.files} file(s)`)
    console.log(`Passes     : ${stats.totalPasses} total (${stats.okPasses} ok, ${stats.failedPasses} failed, ${stats.noticePasses} notice, ${stats.sessionGaps} session gaps, ${stats.fileResets} file resets)`)
    console.log(`Time range : ${formatHktDateTime(stats.firstAt)} -> ${formatHktDateTime(stats.lastAt)}`)
    console.log(`Avg visible: ${stats.okPasses ? (stats.visibleSum / stats.okPasses).toFixed(1) : "0.0"} trains/pass`)
    console.log(`Headway UP : min / avg / max = ${formatHwStat(stats.headway.UP)}`)
    console.log(`Headway DN : min / avg / max = ${formatHwStat(stats.headway.DOWN)}`)
    console.log()

    const labels = [
      ["disappearance", "1. 中途突消失 (Disappearance)"],
      ["missingTrain", "2. 漏畫實車 (Missing Train)"],
      ["ghostStop", "3. 幽靈停站 (Ghost Stop)"],
      ["duplicateBunching", "4. 同向貼尾重複 (Duplicate Bunching)"],
      ["terminusTurnaround", "5. 兩端總站折返異常 (Terminus Turnaround)"],
    ]
    console.log(`${"Invariant".padEnd(42)} Count  Details`)
    console.log("-".repeat(78))
    for (const [key, title] of labels) {
      const list = findings[key]
      let extra = ""
      if (key === "terminusTurnaround") {
        const w = stats.terminus.WKS
        const t = stats.terminus.TUM
        extra = `WKS(wait=${w.excessWait}, clash=${w.slotCollision}) | TUM(wait=${t.excessWait}, clash=${t.slotCollision})`
      } else if (list.length) {
        const bySta = new Map()
        for (const item of list) bySta.set(item.station, (bySta.get(item.station) ?? 0) + 1)
        extra = [...bySta.entries()]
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
    console.log(`Total invariant violations: ${totalViolations}`)
  }

  if (opts.failOnViolation && totalViolations > 0) process.exit(1)
}

await main()

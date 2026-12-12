// Long-running open-data recorder for the Tuen Ma Line Next Train API.
//
// Polls all 27 TML stations via lib/mtr-feed.js every `--interval` seconds
// (default 20 s) and appends each snapshot as a single gzipped JSON line into
// date-rotated `<out>/tml-YYYY-MM-DD.jsonl.gz` files outside the repo.
//
// Usage:
//   node tools/record-live.mjs [--out ~/mtr-recordings] [--interval 20] [--hours 60]
//   node tools/record-live.mjs --out /tmp/test-rec --interval 20 --passes 6 --no-sleep

import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"

import { createFeed, STALE_MS } from "../lib/mtr-feed.js"
import { createNetwork } from "../lib/mtr-network.js"
import { readNotice, readSchedule } from "../lib/mtr-schedule.js"
import { estimateTrains } from "../lib/mtr-estimate.js"

const here = dirname(fileURLToPath(import.meta.url))
const overnightCheckMs = 300_000
const HKT_OFFSET_MS = 8 * 3_600_000

// Pure UTC+8 calendar & clock helpers (no OS timezone dependency).
export function hktParts(ms) {
  const d = new Date(ms + HKT_OFFSET_MS)
  const ymd = d.toISOString().slice(0, 10)
  const hms = d.toISOString().slice(11, 19)
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes()
  return { ymd, hms, mins }
}

// Overnight non-service window: 01:45 <= HKT < 05:15.
export function isOvernightHkt(ms) {
  const { mins } = hktParts(ms)
  return mins >= 105 && mins < 315
}

function msUntilServiceResumeHkt(ms) {
  const d = new Date(ms + HKT_OFFSET_MS)
  const target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 5, 15, 0, 0) - HKT_OFFSET_MS
  return Math.max(0, target - ms)
}

function expandHome(rawPath) {
  if (!rawPath) return join(homedir(), "mtr-recordings")
  if (rawPath === "~") return homedir()
  if (rawPath.startsWith("~/")) return join(homedir(), rawPath.slice(2))
  return resolve(rawPath)
}

function usage() {
  return [
    "Usage: node tools/record-live.mjs [options]",
    "",
    "Options:",
    "  --out <dir>        Output directory for tml-YYYY-MM-DD.jsonl.gz (default: ~/mtr-recordings)",
    "  --interval <sec>   Polling interval in seconds (default: 20)",
    "  --hours <hours>    Total duration in hours; 0 = unlimited (default: 60)",
    "  --passes <count>   Stop after N poll passes (optional)",
    "  --no-sleep         Do not pause during overnight 01:45-05:15 HKT window",
    "  -h, --help         Show this help message",
  ].join("\n")
}

function parseArgs(argv) {
  const opts = {
    outDir: join(homedir(), "mtr-recordings"),
    intervalSec: 20,
    hours: 60,
    maxPasses: null,
    noSleep: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "-h" || arg === "--help") {
      opts.help = true
      return opts
    }
    if (arg === "--no-sleep") {
      opts.noSleep = true
      continue
    }
    if (arg === "--out") {
      opts.outDir = expandHome(argv[++i])
      continue
    }
    if (arg.startsWith("--out=")) {
      opts.outDir = expandHome(arg.slice(6))
      continue
    }
    if (arg === "--interval") {
      opts.intervalSec = Number(argv[++i])
      continue
    }
    if (arg.startsWith("--interval=")) {
      opts.intervalSec = Number(arg.slice(11))
      continue
    }
    if (arg === "--hours") {
      opts.hours = Number(argv[++i])
      continue
    }
    if (arg.startsWith("--hours=")) {
      opts.hours = Number(arg.slice(8))
      continue
    }
    if (arg === "--passes") {
      opts.maxPasses = Number(argv[++i])
      continue
    }
    if (arg.startsWith("--passes=")) {
      opts.maxPasses = Number(arg.slice(9))
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  if (!Number.isFinite(opts.intervalSec) || opts.intervalSec <= 0) {
    throw new Error(`Invalid --interval value: ${opts.intervalSec}`)
  }
  if (!Number.isFinite(opts.hours) || opts.hours < 0) {
    throw new Error(`Invalid --hours value: ${opts.hours}`)
  }
  if (opts.maxPasses !== null && (!Number.isInteger(opts.maxPasses) || opts.maxPasses <= 0)) {
    throw new Error(`Invalid --passes value: ${opts.maxPasses}`)
  }
  return opts
}

function sleepMs(ms, signal) {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((done) => {
    const onAbort = () => {
      clearTimeout(timer)
      done()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      done()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

// Serialize upstream fetches with gentle spacing and 429 backoff so a 60-hour
// recording captures all 27 stations every pass without tripping rate limits.
function createPoliteFetch(stopSignal, gapMs = 100) {
  let tail = Promise.resolve()
  return function politeFetch(url, init = {}) {
    const task = tail.then(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (stopSignal.aborted) throw new Error("Recording aborted")
        await sleepMs(attempt === 0 ? gapMs : 900 * attempt, stopSignal)
        if (stopSignal.aborted) throw new Error("Recording aborted")
        const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(10_000) : init.signal
        const res = await fetch(url, { ...init, signal })
        if (res.status !== 429 || attempt === 2) return res
      }
      throw new Error("Upstream rate limit (HTTP 429)")
    })
    tail = task.catch(() => {})
    return task
  }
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

  mkdirSync(opts.outDir, { recursive: true })
  const networkJson = JSON.parse(readFileSync(join(here, "..", "data", "tml-network.json"), "utf8"))
  const network = createNetwork(networkJson)

  // Space passes strictly past STALE_MS so each pass reads all 27 stations.
  const stepMs = Math.max(opts.intervalSec * 1000, STALE_MS + 250)
  const stopAtMs = opts.hours > 0 ? Date.now() + opts.hours * 3_600_000 : Infinity
  const stopper = new AbortController()
  const feed = createFeed(network, {
    readSchedule,
    readNotice,
    estimateTrains,
    fetchImpl: createPoliteFetch(stopper.signal),
  })

  let passes = 0
  let okPasses = 0
  let errPasses = 0
  let lastPassAt = 0
  let sleepNoticePrinted = false
  const filesWritten = new Set()

  const requestStop = (sig) => {
    if (!stopper.signal.aborted) {
      console.log(`\n[${hktParts(Date.now()).hms} HKT] Received ${sig}, stopping cleanly...`)
      stopper.abort()
    }
  }
  process.on("SIGINT", () => requestStop("SIGINT"))
  process.on("SIGTERM", () => requestStop("SIGTERM"))

  console.log(
    `Recording TML open feed -> ${opts.outDir} ` +
    `(interval ${(stepMs / 1000).toFixed(2)}s, duration ${opts.hours > 0 ? `${opts.hours}h` : "unlimited"}` +
    `${opts.maxPasses ? `, maxPasses ${opts.maxPasses}` : ""}` +
    `${opts.noSleep ? ", overnight sleep disabled" : ", HKT 01:45-05:15 sleep"})`,
  )

  while (!stopper.signal.aborted) {
    const nowWall = Date.now()
    if (nowWall >= stopAtMs) break
    if (opts.maxPasses != null && passes >= opts.maxPasses) break

    if (!opts.noSleep && isOvernightHkt(nowWall)) {
      const { hms } = hktParts(nowWall)
      if (!sleepNoticePrinted) {
        console.log(`[${hms} HKT] Overnight 01:45-05:15 HKT — pausing polls until 05:15 HKT`)
        sleepNoticePrinted = true
      }
      const waitMs = Math.min(overnightCheckMs, Math.max(1_000, msUntilServiceResumeHkt(nowWall)), Math.max(0, stopAtMs - nowWall))
      await sleepMs(waitMs, stopper.signal)
      continue
    }
    if (sleepNoticePrinted) {
      console.log(`[${hktParts(Date.now()).hms} HKT] 05:15 HKT reached — resuming polls`)
      sleepNoticePrinted = false
    }

    const passStart = Date.now()
    const at = lastPassAt ? Math.max(passStart, lastPassAt + STALE_MS + 50) : passStart
    lastPassAt = at
    passes += 1

    let outFile = join(opts.outDir, `tml-${hktParts(passStart).ymd}.jsonl.gz`)
    let logHms = hktParts(passStart).hms
    let record

    try {
      const stationsRead = await feed.refresh(at)
      const snapAt = Date.now()
      const snapshot = feed.snapshot(at)
      const elapsedMs = snapAt - passStart
      const notice = feed.notice
      const problem = feed.problem
      const ok = Boolean(snapshot.ok) && !notice
      const clock = hktParts(snapAt)
      logHms = clock.hms
      outFile = join(opts.outDir, `tml-${clock.ymd}.jsonl.gz`)
      if (ok) okPasses += 1
      else errPasses += 1

      record = {
        v: 1,
        recordedAt: snapAt,
        observedAt: new Date(snapAt).toISOString(),
        ok,
        stationsRead,
        stationCount: feed.stationCount,
        elapsedMs,
        notice,
        problem,
        boards: snapshot.boards ?? [],
      }

      if (notice) {
        console.log(`[${logHms} HKT] #${passes} NOTICE ${notice.message || "status 0"} -> tml-${clock.ymd}.jsonl.gz`)
      } else if (!snapshot.ok) {
        console.error(`[${logHms} HKT] #${passes} FAIL (${problem ?? snapshot.error ?? "unknown"}) elapsed=${elapsedMs}ms`)
      } else {
        console.log(
          `[${logHms} HKT] #${passes} read=${stationsRead} boards=${record.boards.length}/27 ` +
          `trains=${snapshot.trains?.length ?? 0} ${elapsedMs}ms -> tml-${clock.ymd}.jsonl.gz`,
        )
      }
    } catch (error) {
      if (stopper.signal.aborted) break
      errPasses += 1
      const snapAt = Date.now()
      const elapsedMs = snapAt - passStart
      const clock = hktParts(snapAt)
      logHms = clock.hms
      outFile = join(opts.outDir, `tml-${clock.ymd}.jsonl.gz`)
      const msg = error?.message ?? String(error)
      console.error(`[${logHms} HKT] #${passes} ERROR: ${msg}`)
      record = {
        v: 1,
        recordedAt: snapAt,
        observedAt: new Date(snapAt).toISOString(),
        ok: false,
        stationsRead: 0,
        stationCount: feed.stationCount,
        elapsedMs,
        notice: feed.notice,
        problem: feed.problem ?? "exception",
        error: msg,
        boards: [],
      }
    }

    try {
      const gzLine = gzipSync(Buffer.from(`${JSON.stringify(record)}\n`))
      appendFileSync(outFile, gzLine)
      filesWritten.add(outFile)
    } catch (writeErr) {
      console.error(`[${logHms} HKT] WRITE ERROR (${outFile}): ${writeErr?.message ?? writeErr}`)
    }

    if (opts.maxPasses != null && passes >= opts.maxPasses) break
    const nextAt = passStart + stepMs
    const remaining = Math.min(nextAt - Date.now(), stopAtMs - Date.now())
    if (remaining > 0) await sleepMs(remaining, stopper.signal)
  }

  console.log(
    `Finished: ${passes} pass(es) (${okPasses} ok, ${errPasses} failed/notice), ` +
    `${filesWritten.size} file(s): ${[...filesWritten].join(", ") || "none"}`,
  )
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main()
}

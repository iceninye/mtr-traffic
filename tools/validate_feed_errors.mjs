// Synthetic check of the "can't reach" reason (lib/mtr-feed.js `problem`).
//   node tools/validate_feed_errors.mjs
// The live MTR API cannot be reached offline, so fetch is stubbed.
import { createFeed } from "../lib/mtr-feed.js"

const network = { queries: () => [{ line: "TML", station: "TUM" }] }
const base = { estimateTrains: () => [] }
const json = (body, status = 200) => async () => ({ status, json: async () => body })
const cases = [
  ["fetch rejects (offline/CORS/blocked)", async () => { throw new TypeError("Failed to fetch") }, undefined, "network"],
  ["timeout", async () => { throw new DOMException("t", "TimeoutError") }, undefined, "timeout"],
  ["HTML body", async () => ({ status: 200, json: async () => { throw new SyntaxError("x") } }), undefined, "data"],
  ["parser bug (TypeError after a good fetch)", json({ status: 1 }), () => { throw new TypeError("x is undefined") }, "data"],
  ["HTTP 503", json({}, 503), undefined, "HTTP 503"],
]
let bad = 0
for (const [name, fetchImpl, readSchedule, want] of cases) {
  const feed = createFeed(network, { ...base, fetchImpl, readSchedule: readSchedule ?? (() => null) })
  await feed.refresh()
  const ok = feed.problem === want
  if (!ok) bad += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${feed.problem}`)
}

// Failures accumulate across refreshes and trigger the hot-feed block. The
// return value is the number of successful station reads, not attempts.
{
  let clock = 0
  let calls = 0
  const feed = createFeed(network, {
    ...base,
    now: () => clock,
    failureLimit: 2,
    blockedMs: 1_000,
    fetchImpl: async () => { calls += 1; throw new TypeError("offline") },
    readSchedule: () => null,
  })
  const first = await feed.refresh(0)
  clock = 1
  const second = await feed.refresh(1)
  clock = 2
  const blocked = await feed.refresh(2)
  const ok = first === 0 && second === 0 && blocked === 0 && calls === 2
  if (!ok) bad += 1
  console.log(`${ok ? "ok  " : "FAIL"} cross-refresh failures block hot feed: reads=${first}/${second}/${blocked}, calls=${calls}`)
}

// A successful neighbour must not reset the failure streak before the whole
// pass succeeds; otherwise a permanently failing station never reaches the cap.
{
  let clock = 0
  let calls = 0
  const twoStations = { queries: () => [{ line: "TML", station: "TUM" }, { line: "TML", station: "HEO" }] }
  const feed = createFeed(twoStations, {
    ...base,
    now: () => clock,
    failureLimit: 2,
    blockedMs: 1_000,
    fetchImpl: async (url) => {
      calls += 1
      if (url.includes("sta=TUM")) throw new TypeError("offline")
      return { status: 200, json: async () => ({}) }
    },
    readSchedule: () => ({ observations: [{}], board: {} }),
  })
  const first = await feed.refresh(0)
  clock = 1
  const second = await feed.refresh(1)
  clock = 2
  const blocked = await feed.refresh(2)
  const ok = first === 1 && second === 0 && blocked === 0 && calls === 3
  if (!ok) bad += 1
  console.log(`${ok ? "ok  " : "FAIL"} partial success keeps failure streak: reads=${first}/${second}/${blocked}, calls=${calls}`)
}

// Once the cooldown expires, the guard gets a fresh budget. One persistently
// bad station must not re-block the other 26 stations after recovery.
{
  const stations = ["TUM", ...Array.from({ length: 26 }, (_, i) => `S${i}`)]
  const many = { queries: () => stations.map((station) => ({ line: "TML", station })), routes_: () => [], point: () => null }
  let clock = 0
  const feed = createFeed(many, {
    ...base,
    now: () => clock,
    failureLimit: 1,
    blockedMs: 45_000,
    fetchImpl: async (url) => {
      if (url.includes("sta=TUM")) return { status: 502, json: async () => ({}) }
      return { status: 200, json: async () => ({}) }
    },
    readSchedule: () => ({ observations: [{}], board: {} }),
  })
  await feed.refresh(clock)
  clock = 46_000
  const reads = await feed.refresh(clock)
  const ok = reads === 26 && feed.stationCount === 26 && feed.snapshot(clock).boards.length === 26
  if (!ok) bad += 1
  console.log(`${ok ? "ok  " : "FAIL"} block expiry lets healthy stations recover: reads=${reads}, boards=${feed.stationCount}`)
}

// A small group of permanently failing stations must be tried after healthy
// stations. Otherwise they starve the queue and the whole line eventually loses
// its 180-second board cache.
{
  const badStations = ["TUM", "SIH", "TIS", "LOP", "YUL", "KSR", "TWK", "TWW"]
  const stations = [...badStations, ...Array.from({ length: 19 }, (_, i) => `S${i}`)]
  const many = { queries: () => stations.map((station) => ({ line: "TML", station })), routes_: () => [], point: () => null }
  let clock = 0
  const feed = createFeed(many, {
    ...base,
    now: () => clock,
    failureLimit: 8,
    blockedMs: 45_000,
    fetchImpl: async (url) => {
      const station = url.match(/sta=([^&]+)/)?.[1]
      if (badStations.includes(station)) return { status: 502, json: async () => ({}) }
      return { status: 200, json: async () => ({}) }
    },
    readSchedule: () => ({ observations: [{}], board: {} }),
  })
  for (; clock <= 220_000; clock += 20_000) await feed.refresh(clock)
  const snap = feed.snapshot(clock)
  const ok = snap.ok && snap.boards.length === 19 && feed.stationCount === 19
  if (!ok) bad += 1
  console.log(`${ok ? "ok  " : "FAIL"} persistent partial failures keep healthy boards alive: boards=${snap.boards.length}/19, ok=${snap.ok}`)
}

process.exit(bad ? 1 : 0)

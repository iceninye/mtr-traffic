// Synthetic check of the "can't reach" reason (lib/mtr-feed.js `problem`).
//   node tools/validate_feed_errors.mjs
// The live MTR API cannot be reached offline, so fetch is stubbed.
import { createFeed } from "../lib/mtr-feed.js"
import { readNotice, readSchedule } from "../lib/mtr-schedule.js"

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

// ---------------------------------------------------------------------------
// Parser conformance with Next_Train_DataDictionary_v1.7 (see lib/mtr-schedule.js).
// The dictionary types plat/seq as Numbers, calls ttnt/valid/source "Dummy",
// and makes isdelay an optional envelope string. Live TML reads on 2026-12-10
// sent everything as strings and never sent timetype/route, so both shapes
// have to parse and an absent field must never read as "on time".
const CLOCK = "2026-12-10 00:44:52"
const row = (over = {}) => ({ seq: "1", dest: "WKS", plat: "2", time: "2026-12-10 00:47:52", ttnt: "3", valid: "Y", source: "-", ...over })
const payload = (rows, over = {}) => ({
  status: 1,
  message: "successful",
  curr_time: CLOCK,
  sys_time: CLOCK,
  isdelay: "N",
  data: { "TML-DIH": { curr_time: CLOCK, sys_time: CLOCK, UP: [], DOWN: rows } },
  ...over,
})
const parse = (rows, over) => readSchedule(payload(rows, over), "TML", "DIH")
const protocol = []
const expect = (name, ok, detail = "") => { protocol.push([name, ok, detail]) }

// A plain board still parses exactly as before.
{
  const out = parse([row()])
  const train = out?.board?.trains?.[0]
  expect("plain row parses", out?.observations?.length === 1 && train.ttnt === 3 && train.plat === "2" && train.dest === "WKS" && train.delay === false, JSON.stringify(train))
}
// plat: documented as Numbers, sent as strings (plus "1/3" at AEL Airport).
{
  expect("plat number is kept", parse([row({ plat: 2 })])?.board?.trains?.[0]?.plat === "2")
  expect("plat string is kept", parse([row({ plat: "4" })])?.board?.trains?.[0]?.plat === "4")
  expect("plat dual-side 1/3 is kept", parse([row({ plat: "1/3" })])?.board?.trains?.[0]?.plat === "1/3")
  expect("plat non-integer is unknown", parse([row({ plat: 2.5 })])?.board?.trains?.[0]?.plat === "")
  expect("plat garbage is unknown", parse([row({ plat: "P2" })])?.board?.trains?.[0]?.plat === "")
}
// valid: Dummy field; AEL sends valid="N" on real trains, so valid dest+ttnt/time are kept.
{
  for (const value of ["N", "n", "no", "false", "0", false, 0]) {
    expect(`valid ${JSON.stringify(value)} kept with metadata`, (() => {
      const parsed = parse([row({ valid: value })])
      return parsed?.observations?.length === 1 && parsed.observations[0].valid === false
    })())
  }
  for (const value of ["Y", "y", true, undefined]) {
    expect(`valid ${JSON.stringify(value)} kept`, parse([row({ valid: value })])?.observations?.length === 1)
  }
}
// ttnt: Dummy field, so a usable `time` decides; only a row with neither goes.
{
  const onlyTime = parse([row({ ttnt: undefined })])?.board?.trains?.[0]
  expect("ttnt missing falls back to time", onlyTime?.ttnt === 3 && onlyTime?.dueAtExact === true, JSON.stringify(onlyTime))
  expect("ttnt malformed falls back to time", parse([row({ ttnt: "x" })])?.board?.trains?.[0]?.ttnt === 3)
  expect("ttnt out of range falls back to time", parse([row({ ttnt: "120", time: "2026-12-10 01:44:52" })])?.board?.trains?.[0]?.ttnt === 60)
  expect("no ttnt and no time drops the row", parse([row({ ttnt: undefined, time: "" })])?.observations?.length === 0)
  expect("derived minutes beyond our 0..90 bound drop the row", parse([row({ ttnt: undefined, time: "2026-12-10 03:44:52" })])?.observations?.length === 0)
  expect("derived minutes before the board clock drop the row", parse([row({ ttnt: undefined, time: "2026-12-10 00:40:52" })])?.observations?.length === 0)
}
// isdelay: optional envelope string, three states.
{
  expect("isdelay Y is delayed", parse([row()], { isdelay: "Y" })?.board?.trains?.[0]?.delay === true)
  expect("isdelay N is on time", parse([row()], { isdelay: "N" })?.board?.trains?.[0]?.delay === false)
  expect("isdelay absent is unknown", parse([row()], { isdelay: undefined })?.board?.trains?.[0]?.delay === null)
  expect("station-level isdelay Y wins", parse([row()], { isdelay: "N", data: { "TML-DIH": { curr_time: CLOCK, sys_time: CLOCK, isdelay: "Y", UP: [], DOWN: [row()] } } })?.board?.trains?.[0]?.delay === true)
}
// Silent curr_time="-" blackout returns null even when envelope curr_time is valid.
{
  const blackout = payload([], { data: { "TML-DIH": { curr_time: "-", sys_time: "-", UP: [], DOWN: [] } } })
  expect("curr_time '-' blackout returns null", readSchedule(blackout, "TML", "DIH") === null)
}
// status 0 is an alert even when rows are attached: no board, a notice.
// Non-alert empty/Redis messages return null notice.
{
  const alert = payload([row()], { status: 0, message: "特別服務安排", url: "https://www.mtr.com.hk/alert" })
  expect("status 0 withholds the board", readSchedule(alert, "TML", "DIH") === null)
  const notice = readNotice(alert)
  expect("status 0 becomes a notice", notice?.message === "特別服務安排" && notice?.url === "https://www.mtr.com.hk/alert", JSON.stringify(notice))
  expect("status \"0\" is also an alert", readSchedule(payload([row()], { status: "0" }), "TML", "DIH") === null)
  expect("status 1 is not a notice", readNotice(payload([row()])) === null)
  expect("notice url must be http(s)", readNotice(payload([], { status: 0, url: "javascript:alert(1)" }))?.url === "")
  expect("absent status is not an alert", readNotice({ data: {} }) === null)
  expect("empty RAC status 0 is ignored", readNotice({ status: 0, message: "The contents are empty!" }) === null)
  expect("Redis Operate Error status 0 is ignored", readNotice({ status: 0, message: "Redis Operate Error." }) === null)
}
// Optional station (e.g. EAL RAC) backs off silently on empty status=0.
{
  let clock = 0
  let racCalls = 0
  const ealNet = {
    queries: () => [{ line: "EAL", station: "RAC" }, { line: "EAL", station: "SHT" }],
    isOptional: (s) => s === "RAC",
    routes_: () => [],
    point: () => null,
  }
  const feed = createFeed(ealNet, {
    ...base,
    now: () => clock,
    optionalBackoffMs: 300_000,
    fetchImpl: async (url) => {
      if (url.includes("sta=RAC")) {
        racCalls += 1
        return { status: 200, json: async () => ({ status: 0, message: "The contents are empty!" }) }
      }
      return { status: 200, json: async () => ({ status: 1 }) }
    },
    readSchedule: (p, l, s) => (p.status === 1 ? { observations: [{}], board: { line: l, station: s, trains: [], observedAt: clock } } : null),
    readNotice,
  })
  await feed.refresh(0)
  clock = 30_000
  await feed.refresh(30_000)
  expect("optional RAC backs off silently without error", racCalls === 1 && feed.problem === null && feed.notice === null, `calls=${racCalls} problem=${feed.problem} notice=${feed.notice}`)
}
// The alert text can sit on the station block instead of the envelope.
{
  const out = parse([row()], { data: { "TML-DIH": { curr_time: CLOCK, sys_time: CLOCK, message: "特別服務安排", UP: [], DOWN: [row()] } } })
  expect("block message wins over envelope", out?.board?.message === "特別服務安排", JSON.stringify(out?.board?.message))
  expect("successful is not a message", parse([row()])?.board?.message === "")
}
// A board for another station is not this station's.
{
  expect("other station block is not read", readSchedule(payload([row()]), "TML", "TUM") === null)
}

for (const [name, ok, detail] of protocol) {
  if (!ok) bad += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`)
}
console.log(`protocol conformance: ${protocol.filter(([, ok]) => ok).length}/${protocol.length} passed`)

process.exit(bad ? 1 : 0)
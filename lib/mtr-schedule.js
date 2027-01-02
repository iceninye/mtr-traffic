// Extracted from https://github.com/keithligh/hk-traffic-intelligence
// src/lib/mtr-schedule.ts — MIT (c) 2026 Keith Li. See NOTICE.md.
//
// Turns one rt.data.gov.hk getSchedule.php payload into a board plus the flat
// observation list the position estimator consumes.
//
// Checked against Next_Train_DataDictionary_v1.7.pdf (13 March 2025) and
// against 27 live TML station reads on 2026-12-10 (76 train rows). What the
// dictionary says and what the feed actually returns differ in three places,
// so the parser below accepts both:
//
//   * `ttnt`, `valid` and `source` are documented as "Dummy / N/A". The feed
//     does send them (as strings), so they are still used, but a row is never
//     dropped only because `ttnt` is missing or malformed: `time` is the
//     documented estimated clock, and minutes are derived from it instead.
//   * `plat` and `seq` are documented as Numbers; every live read sent them
//     as strings. Both shapes are accepted.
//   * `isdelay` is an optional string on the envelope, not per train. It is
//     read as three states — true / false / null (field absent = unknown) —
//     so "not reported" can never be painted as "on time".
//
// Deliberate own assumptions, not documented by MTR (docs/ALGORITHM.md):
//   * `ttnt` and any minute count derived from `time` are limited to 0..90;
//   * a published `time` is trusted as exact when it is within 90 s of
//     curr_time + ttnt minutes, or when `source` is "+";
//   * TML never sends `timetype`/`route` (both are EAL-only), so every TML
//     reading is treated as an arrival.

export function readSchedule(payload, line, station) {
  if (!payload || typeof payload !== "object") return null
  // status 0 is "error or alert": the feed may still answer with rows, and
  // they must not be used as a normal board. readNotice() picks this up.
  if (isAlertStatus(payload.status)) return null
  const root = payload
  const data = root.data
  if (!data || typeof data !== "object") return null
  const block = data[`${line}-${station}`]
  if (!block || typeof block !== "object") return null
  const body = block
  const clock = text(body.curr_time) || text(root.curr_time)
  const observedAt = parseHongKongTime(clock)
  if (observedAt === null) return null
  const delay = delayState(body.isdelay, root.isdelay)
  const trains = []
  const observations = []
  for (const [dir, list] of [["UP", body.UP], ["DOWN", body.DOWN]]) {
    for (const row of asList(list)) {
      if (!row || typeof row !== "object") continue
      const train = row
      const dest = text(train.dest).toUpperCase()
      const source = text(train.source)
      const scheduled = source === "+"
      const exact = parseHongKongTime(text(train.time))
      const ttnt = minutesOf(train.ttnt, exact, observedAt)
      if (!/^[A-Z0-9]{2,5}$/.test(dest) || ttnt === null) continue
      const plat = platOf(train.plat)
      const seq = typeof train.seq === "number" ? String(train.seq) : text(train.seq)
      const timeType = train.timeType === "D" || train.timetype === "D" ? "D" : "A"
      const viaRacecourse = train.route === "RAC"
      const valid = !isWithheld(train.valid)
      // mtr-traffic: `time` is the absolute due clock; minus the board clock it
      // gives seconds, where `ttnt` is whole minutes. Source "+" is an exact
      // scheduled time, so keep it even when it is more than 90 s from ttnt.
      const dueAtExact = exact !== null && (scheduled || Math.abs(exact - (observedAt + ttnt * 60_000)) < 90_000)
      const dueAt = dueAtExact ? exact : observedAt + ttnt * 60_000
      const exactTime = dueAtExact ? text(train.time) : ""
      trains.push({ dest, dir, plat, seq, ttnt, delay, timeType, source, scheduled, exactTime, dueAtExact, dueAt, viaRacecourse, valid })
      observations.push({
        line,
        station,
        dest,
        dir,
        plat,
        seq,
        ttnt,
        dueAt,
        observedAt,
        delay,
        timeType,
        source,
        scheduled,
        exactTime,
        dueAtExact,
        viaRacecourse,
        valid,
      })
    }
  }
  return {
    // mtr-traffic: observedAt, so the view can tell a fresh "0 min" from a kept one.
    // mtr-traffic: the envelope message, or the station block's own one when
    // the feed puts the alert there.
    board: {
      line,
      station,
      message: publicMessage(text(body.message) || text(root.message)),
      trains,
      observedAt,
      currTime: clock || null,
      sysTime: text(body.sys_time) || text(root.sys_time) || null,
      isDelay: delay,
    },
    observations,
  }
}

// mtr-traffic: during special train service arrangements the feed answers
// status 0 with MTR's message (and usually a link) and no data, for every
// station on the line. Returns { message, url } for such an answer, else null.
export function readNotice(payload) {
  if (!payload || typeof payload !== "object") return null
  if (!isAlertStatus(payload.status)) return null
  const rawLink = text(payload.url)
  const url = /^https?:\/\//i.test(rawLink) ? rawLink : ""
  const message = publicMessage(text(payload.message))
  if (!url && /^(?:the contents are empty!?|redis operate error\.?)$/i.test(message)) return null
  return { message, url }
}

// Board messages are advisory, not proof on their own. Recognise the wider
// disruption wording seen in MTR notices, but do not turn "normal service"
// reassurances into a false special-service signal.
export function hasServiceNotice(message) {
  const value = String(message ?? "")
  if (!value || /正常服務|服務正常|維持正常|normal service/i.test(value)) return false
  return /special|特別|arrangement|安排|故障|受阻|調整|延誤|額外|disruption|delay|incident|suspend|cancel|暫停|停駛|中斷/i.test(value)
}

export function parseHongKongTime(value) {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return null
  const parsed = Date.parse(`${value.replace(" ", "T")}+08:00`)
  return Number.isFinite(parsed) ? parsed : null
}

// The dictionary types status as Numbers; a string "0" is accepted as well.
// An absent or blank status says nothing, so it is not an alert.
function isAlertStatus(value) {
  if (typeof value === "number") return value === 0
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  return trimmed !== "" && Number(trimmed) === 0
}

// `isdelay` is optional and lives on the envelope, so the board cannot say
// which train is late. "Y" anywhere wins (that is what was checked before);
// otherwise "N" means on time; an absent field stays unknown (null).
function delayState(...values) {
  const seen = values.filter((value) => typeof value === "string").map((value) => value.trim().toUpperCase())
  if (seen.includes("Y")) return true
  if (seen.includes("N")) return false
  return null
}

// `valid` is documented as Dummy, and AEL sends valid="N" on real trains.
// Kept as metadata only; rows with valid dest + ttnt/time are never dropped.
function isWithheld(value) {
  if (value === null || value === undefined) return false
  const normalised = String(value).trim().toUpperCase()
  return normalised === "N" || normalised === "NO" || normalised === "FALSE" || normalised === "0"
}

// `plat` is documented as Numbers; the live feed sends strings (and "1/3" or
// "2/4" at AEL Airport). Anything else gives "" (unknown platform).
function platOf(value) {
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : ""
  const s = text(value)
  return /^\d+(?:\/\d+)?$/.test(s) ? s : ""
}

// Our own bound on the countdown, not an MTR one.
const MAX_TTNT_MINUTES = 90

// The board's own minutes; when they are missing or malformed, the same count
// derived from the published clock. Null only when neither is usable.
function minutesOf(value, exactMs, observedAt) {
  const direct = wholeMinutes(value)
  if (direct !== null) return direct
  if (exactMs === null) return null
  const derived = Math.round((exactMs - observedAt) / 60_000)
  return derived >= 0 && derived <= MAX_TTNT_MINUTES ? derived : null
}

function publicMessage(value) {
  const textValue = value.trim()
  if (!textValue || textValue === "-" || /^successful$/i.test(textValue) || /^ok$/i.test(textValue)) return ""
  return textValue
}

function wholeMinutes(value) {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_TTNT_MINUTES) return null
  return parsed
}

function asList(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === "object") return [value]
  return []
}

function text(value) {
  return typeof value === "string" ? value.trim() : ""
}

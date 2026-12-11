// Today's date and the Observatory's public weather for the header line.
//
// Three honest tiers, in order (attribution: NOTICE.md section 8):
//
//   fnd    the Observatory's nine-day open feed carries an entry dated
//          today: the published icon, today's high/low, and the rainfall
//          probability exactly as the API words it. After the daily evening
//          issue the list starts tomorrow — tomorrow's range is never
//          borrowed for today.
//   rhr    no entry for today: the hourly current report instead, the same
//          public icon table plus the Hong Kong Observatory station's own
//          measured temperature. It is a "now" figure, so it is shown as a
//          single degree value, never dressed up as a range.
//   date   both calls failed, or the device is offline: the local calendar
//          date alone. The date is always computed here, never taken from
//          the network.
//
// Polled on its own 20-minute timer, fully separate from the 20.5-second
// train loop: a slow or dead weather call can never delay a diagram repaint.
// data.weather.gov.hk answers with `access-control-allow-origin: *` so the
// browser fetches it directly, and the service worker intercepts same-origin
// GETs only (sw.js), so nothing here is ever cached and replayed stale.
//
// The pure builders (hkToday, pickObservedTemp, weatherLine, iconEmoji) are
// exported so tools/validate_model.mjs can assert all three tiers offline.

const WEATHER_URL = "https://data.weather.gov.hk/weatherAPI/opendata/weather.php"
const POLL_MS = 20 * 60_000
const FETCH_MS = 10_000
// Last good payloads live in sessionStorage only: a reload shows the morning's
// figures at once instead of a blank slot until the first fetch lands.
const STORE_KEY = "mtr-traffic-weather-v1"

// The Observatory's public weather-icon code table (the same codes the nine-day
// feed and the current report emit), each mapped to one emoji.
export const ICON_EMOJI = {
  50: "☀️", // 陽光充沛
  51: "🌤️", // 間有陽光
  52: "⛅", // 短暫陽光
  53: "🌦️", // 間有陽光幾陣驟雨
  54: "🌦️", // 短暫陽光有驟雨
  60: "☁️", // 多雲
  61: "🌥️", // 密雲
  62: "🌦️", // 微雨
  63: "🌧️", // 有雨
  64: "🌧️", // 大雨
  65: "⛈️", // 有驟雨及雷暴
  70: "🌙", // 天清（夜間）
  71: "🌙", // 稍後天清（夜間）
  72: "🌙", // 天文潮汐/月相段
  73: "🌙", // 局部多雲（夜間）
  74: "🌙", // 大致天清（夜間）
  75: "🌙", // 天朗氣清（夜間）
  76: "🌥️", // 大致多雲（夜間）
  77: "🌙", // 天色大致良好（夜間）
  80: "💨", // 有強風
  81: "🍂", // 乾燥
  82: "💧", // 潮濕
  83: "🌫️", // 有霧
  84: "🌫️", // 有薄霧
  85: "🌫️", // 有煙霞
  90: "🥵", // 熱
  91: "🌤️", // 暖
  92: "🍃", // 涼
  93: "🥶", // 冷
}

export function iconEmoji(code) {
  return Number.isFinite(code) ? (ICON_EMOJI[code] ?? "⛅") : null
}

// The Hong Kong calendar day (UTC+8, the whole app is HKT): the join key for
// the nine-day feed and the words shown before any weather.
export function hkToday(ms) {
  const d = new Date(ms + 8 * 3_600_000)
  const p = (n) => String(n).padStart(2, "0")
  return {
    ymd: `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`,
    label: `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`,
  }
}

// The Observatory's own station reading first (the figure its bulletins quote);
// only when that row is absent fall back to the first district in the report.
export function pickObservedTemp(rhr) {
  const rows = Array.isArray(rhr?.temperature?.data) ? rhr.temperature.data : []
  const hit = rows.find((row) => row?.place === "香港天文台") ?? rows[0]
  return Number.isFinite(hit?.value) ? hit.value : null
}

/**
 * Compose the header line from whatever is in hand.
 * @returns {{ text: string, tier: "fnd" | "rhr" | "date" }}
 */
export function weatherLine({ fnd, rhr, now = Date.now(), strings: s }) {
  const { ymd, label } = hkToday(now)
  const list = Array.isArray(fnd?.weatherForecast) ? fnd.weatherForecast : []
  const day = list.find((row) => row?.forecastDate === ymd)
  const hi = day?.forecastMaxtemp?.value
  const lo = day?.forecastMintemp?.value
  if (day && Number.isFinite(hi) && Number.isFinite(lo)) {
    const bits = [label]
    const icon = iconEmoji(day.ForecastIcon)
    if (icon) bits.push(icon)
    bits.push(`${lo}–${hi}°`)
    if (typeof day.PSR === "string" && day.PSR) bits.push(s.wxBadge(day.PSR))
    return { text: bits.join(" "), tier: "fnd" }
  }
  const icon = Array.isArray(rhr?.icon) ? iconEmoji(rhr.icon[0]) : null
  const temp = pickObservedTemp(rhr)
  if (icon || temp != null) {
    const bits = [label]
    if (icon) bits.push(icon)
    if (temp != null) bits.push(`${Math.round(temp)}°`)
    return { text: bits.join(" "), tier: "rhr" }
  }
  return { text: label, tier: "date" }
}

// "2026-12-11T16:30:00+08:00" -> "16:30" for the tooltip; anything else passes.
function hhmmOf(updateTime) {
  return /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.test(String(updateTime)) ? String(updateTime).slice(11, 16) : ""
}

/**
 * The live weather slot. Pure view logic stays in weatherLine above; this
 * wrapper only owns the timer, the sessionStorage mirror and the element.
 * @param {() => object} strings getter for STRINGS[LANG]
 */
export function createWeather(strings) {
  let fnd = null
  let rhr = null
  let stamps = { fnd: "", rhr: "" }
  let el = null
  let pollTimer = 0

  function t() {
    return strings()
  }

  function restore() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORE_KEY) ?? "null")
      if (saved && typeof saved === "object") {
        fnd = saved.fnd ?? null
        rhr = saved.rhr ?? null
        stamps = saved.stamp ?? stamps
      }
    } catch {
      // A corrupt mirror is simply nothing; the poll refills it.
    }
  }

  function save() {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify({ fnd, rhr, stamp: stamps }))
    } catch {
      // Private mode or a full quota: the session just refetches.
    }
  }

  async function get(dataType) {
    const ctl = typeof AbortController === "function" ? new AbortController() : null
    const abortAt = ctl ? setTimeout(() => ctl.abort(), FETCH_MS) : 0
    try {
      const res = await fetch(`${WEATHER_URL}?dataType=${dataType}&lang=tc`, {
        ...(ctl ? { signal: ctl.signal } : {}),
        cache: "no-store",
      })
      if (!res.ok) return null
      const json = await res.json()
      return json && typeof json === "object" ? json : null
    } catch {
      return null
    } finally {
      if (abortAt) clearTimeout(abortAt)
    }
  }

  async function poll() {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return
    const [nineDay, current] = await Promise.all([get("fnd"), get("rhrread")])
    if (Array.isArray(nineDay?.weatherForecast) && nineDay.weatherForecast.length) {
      fnd = nineDay
      stamps.fnd = hhmmOf(nineDay.updateTime)
    }
    if (current && (Array.isArray(current.icon) || current.temperature)) {
      rhr = current
      stamps.rhr = hhmmOf(current.updateTime)
    }
    save()
    paint()
  }

  // Called on every clock tick: only the date part needs to age (it flips at
  // midnight HKT on its own), so the string is rebuilt here, not cached.
  function paint(now = Date.now()) {
    if (!el) return
    const line = weatherLine({ fnd, rhr, now, strings: t() })
    const at = line.tier === "fnd" ? stamps.fnd : line.tier === "rhr" ? stamps.rhr : ""
    const src = line.tier === "fnd" ? t().wxSrcFnd : line.tier === "rhr" ? t().wxSrcNow : t().wxSrcOff
    const text = line.text
    if (el.textContent !== text) el.textContent = text
    const title = at ? `${src}（${at}）` : src
    if (el.getAttribute("title") !== title) el.setAttribute("title", title)
  }

  return {
    attach(node) {
      el = node
      paint()
    },
    paint,
    start() {
      restore()
      paint()
      poll()
      pollTimer = setInterval(() => poll(), POLL_MS)
    },
    stop() {
      clearInterval(pollTimer)
    },
  }
}

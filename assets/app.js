// Tuen Ma Line live diagram — open data only.
//
// The engine under lib/ chains the published next-train boards (MTR Next
// Train API on data.gov.hk) into trains (mtr-estimate.js). lib/tml-model.js
// places each train with a running-time model learned from the feed itself,
// and lib/tml-motion.js keeps identities across snapshots and smooths
// corrections. This file is only the view: one SVG with two tracks (up = to
// Tuen Mun, down = to Wu Kai Sha), station spacing following track distance.
// There is no timetable, duty, map or technical-data layer; see
// docs/DECISIONS.md.

import { hasServiceNotice, readNotice, readSchedule } from "../lib/mtr-schedule.js"
import { estimateTrains, setChainToleranceMs, setHopModel } from "../lib/mtr-estimate.js"
import { createNetwork } from "../lib/mtr-network.js"
import { createFeed } from "../lib/mtr-feed.js"
import { createModel, measuredHeadways, smoothHeadway } from "../lib/tml-model.js"
import { createEdgeTracker, createTracker } from "../lib/tml-motion.js"
import { createProxyFetch } from "../lib/mtr-proxy.js"
import { STRINGS } from "./strings.js"
import { THEME_KEY, escapeHtml, nextTheme, prefersDarkMode, readPref, resolveTheme, sortByDue, writePref } from "./helpers.js"
import { ownReadings } from "./own-readings.js"
import { STATION_COLORS, capsuleColor, contrastRatio } from "./station-colors.js"
import { createStationCard } from "./station-card.js"
import { createWeather } from "./weather.js"
import { buildSchedule, passedCount, hhmm } from "./train-schedule.js"

// Chinese only.
const LANG = "tc"
// The pause control is gone in v0.5.0: the header always shows the freshest
// boards. This only clears the flag older versions left in storage.
const LEGACY_PAUSE_KEY = "mtr-traffic-paused"
// Hop-time calibration learned from the feed, kept so a reload starts warm.
// v2 uses the open kinematic prior and strict fresh ttnt >= 1 filtering.
const LEARN_KEY = "mtr-traffic-learned-v2"
const LEGACY_LEARN_KEY = "mtr-traffic-learned-v1"
// Exponential moving average smoothing for header headway stability.
const HEADWAY_EMA_ALPHA = 0.35
// The feed only re-reads a station once it is 20 s old, so refresh just after
// that: every pass then reads all 27.
const REFRESH_EVERY_MS = 20_500

// Diagram geometry. Spacing between stations follows track distance, with a
// floor so the shortest hops (0.75 km) still leave room for two-line labels.
const PAD_TOP = 34
const PAD_BOTTOM = 34
const MIN_GAP = 62
const PX_PER_KM = 24
const TRACK_UP_X = 26
const TRACK_DN_X = 56
const NAME_X = 84
const COL_W = 70
const COL_GAP = 4
const TRAIN_R = 9
const TRAIN_SPACING = 21
// A chip must clear a station capsule it is not standing in: the pill is drawn
// 7 px half-height and the chip body 9 px radius, with 1 px of air on top.
const CHIP_CLEAR = TRAIN_R + 7 + 1
// How many upcoming trains the two right-hand columns list. The boards still
// carry every train the feed sends (up to 4) and the headway maths reads all
// of them; this only trims what the diagram prints.
const MAX_TTNT = 2
// Only trains whose gap to the one in front is this much longer than the
// line's measured headway get a tag.
const GAP_SHOW_SEC = 60
// How long the "that train has gone" line stays after a selection is lost.
const PICK_GONE_MS = 8_000
// Displayed headway (rounded to 1 decimal) at or under 4.0 min is busy.
const BUSY_HEADWAY_MIN = 4.0
const BUILD = { version: "0.8.0", commit: "dev" }

const COLORS = { UP: "var(--up)", DOWN: "var(--down)" }

// Interchanges, coloured as on the public MTR system map (including NWNT
// Light Rail interchanges and Austin's pedestrian link to HK West Kowloon HSR).
const INTERCHANGE = {
  TUM: [["LR", "#D3A809"]],
  SIH: [["LR", "#D3A809"]],
  TIS: [["LR", "#D3A809"]],
  YUL: [["LR", "#D3A809"]],
  MEF: [["TWL", "#E2231A"]],
  NAC: [["TCL", "#F7943E"]],
  AUS: [["HSR", "#9D968D"]],
  ETS: [["TWL", "#E2231A"]],
  HUH: [["EAL", "#5EB6E4"]],
  HOM: [["KTL", "#00AB4E"]],
  DIH: [["KTL", "#00AB4E"]],
  TAW: [["EAL", "#5EB6E4"]],
}
const DIAGRAM_LINE_SHORT = {
  LR: "輕鐵",
  TWL: "荃灣綫",
  TCL: "東涌綫",
  HSR: "高鐵",
  EAL: "東鐵綫",
  KTL: "觀塘綫",
}
const THEME_ICONS = {
  light:
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M4.93 4.93l1.77 1.77M17.3 17.3l1.77 1.77M2 12h2.5M19.5 12H22M4.93 19.07l1.77-1.77M17.3 6.7l1.77-1.77"/></svg>',
  dark:
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
}
const TUNNEL = { from: "KSR", to: "TWW", name: "大欖隧道" }

const els = {
  title: document.getElementById("title"),
  sub: document.getElementById("sub"),
  clock: document.getElementById("clock"),
  pulse: document.getElementById("pulse"),
  statusText: document.getElementById("status-text"),
  statusCounts: document.getElementById("status-counts"),
  stationJump: document.getElementById("station-jump"),
  themeToggle: document.getElementById("theme-toggle"),
  themeIcon: document.getElementById("theme-icon"),
  themeLabel: document.getElementById("theme-label"),
  themeMeta: document.querySelector('meta[name="theme-color"]'),
  period: document.getElementById("period"),
  periodText: document.getElementById("period-text"),
  pickBar: document.getElementById("pick-bar"),
  stationCard: document.getElementById("station-card"),
  alert: document.getElementById("alert"),
  svg: document.getElementById("diagram"),
  wx: document.getElementById("wx"),
  colLegend: document.getElementById("col-legend"),
  foot: document.getElementById("foot"),
}

const state = {
  runs: [],
  data: null,
  loadedAtMs: 0,
  stationCount: 0,
  status: "loading",
  // The last refresh threw before reading anything (an app bug, not the feed).
  crashed: false,
  // Board reading -> id of the drawn train it belongs to (ownReadings).
  owners: null,
  // Smoothed headway in seconds per direction, from the boards.
  measured: {},
  // The tapped train (tracker id, stable across polls) or null for the line view.
  pickId: null,
  // When a selection was lost by the train leaving service, for the notice.
  pickGoneAt: 0,
}

let network = null
let model = null
let edgeTracker = null
let tracker = null
let feed = null
let feedProxy = ""
let order = []
let stationY = new Map()
let trainNodes = new Map()
let card = null
let weather = null
let flashTimer = 0
// Station code -> [up, down] 短程車 tag nodes, rebuilt with the diagram.
let shortTags = new Map()
// data/tml-stations-info.json, fetched the first time a station is tapped.
let stationsInfo = null
let stationsInfoPromise = null

const t = () => STRINGS[LANG]

function effectiveTheme() {
  const sysDark = prefersDarkMode(typeof matchMedia === "function" ? matchMedia : null)
  return resolveTheme(readPref(THEME_KEY), sysDark)
}

function applyTheme(mode = effectiveTheme()) {
  const s = t()
  document.documentElement.dataset.theme = mode
  els.themeMeta?.setAttribute("content", mode === "dark" ? "#070b14" : "#f4f6f9")
  if (els.themeToggle) {
    const isLight = mode === "light"
    const action = isLight ? s.themeToNight : s.themeToDay
    els.themeToggle.dataset.theme = mode
    els.themeToggle.setAttribute("aria-label", action)
    els.themeToggle.setAttribute("title", action)
    els.themeToggle.setAttribute("aria-pressed", String(isLight))
    if (els.themeIcon) els.themeIcon.innerHTML = THEME_ICONS[mode]
    if (els.themeLabel) els.themeLabel.textContent = isLight ? s.themeDay : s.themeNight
  }
}

function populateStationJump() {
  if (!els.stationJump || !network) return
  const s = t()
  els.stationJump.setAttribute("aria-label", s.jumpLabel)
  const opts = [`<option value="">${escapeHtml(s.jumpPlaceholder)}</option>`]
  order.forEach((code, index) => {
    const num = String(index + 1).padStart(2, "0")
    opts.push(`<option value="${escapeHtml(code)}">${escapeHtml(`${num} ${network.name(code, LANG)}`)}</option>`)
  })
  els.stationJump.innerHTML = opts.join("")
}

function syncOpenRow(activeCode) {
  for (const row of els.svg.querySelectorAll(".dg-row")) {
    row.dataset.open = activeCode && row.dataset.code === activeCode ? "1" : "0"
  }
  if (els.stationJump) els.stationJump.value = activeCode || ""
}

function estimateTrip(fromCode, toCode) {
  if (!model || !fromCode || !toCode || fromCode === toCode) return null
  const i = order.indexOf(fromCode)
  const j = order.indexOf(toCode)
  if (i < 0 || j < 0 || i === j) return null
  const path = i < j ? order.slice(i, j + 1) : order.slice(j, i + 1).reverse()
  const secs = model.cumArrival(path).at(-1) ?? 0
  const distKm = Math.abs((model.km(toCode) ?? 0) - (model.km(fromCode) ?? 0))
  return {
    stops: Math.abs(j - i),
    km: distKm,
    minutes: Math.max(1, Math.round(secs / 60)),
  }
}

/* ------------------------------------------------------------------ data */

async function boot() {
  applyTheme()
  const [netJson, track, config] = await Promise.all([
    fetchJson("data/tml-network.json"),
    fetchJson("data/tml-track.json").catch(() => null),
    // Optional settings (data/config.json): feedProxy, see worker/README.md.
    fetchJson("data/config.json").catch(() => ({})),
  ])
  feedProxy = typeof config?.feedProxy === "string" && /^https:\/\//.test(config.feedProxy) ? config.feedProxy : ""
  network = createNetwork(netJson)
  model = createModel(netJson, track)
  try {
    localStorage.removeItem(LEGACY_LEARN_KEY)
    localStorage.removeItem(LEGACY_PAUSE_KEY)
    model.importLearned(JSON.parse(readPref(LEARN_KEY) ?? "null"))
  } catch {
    // A corrupt saved calibration is simply ignored; it relearns in minutes.
  }
  edgeTracker = createEdgeTracker(model)
  tracker = createTracker(model)
  order = model.order
  // Chain board readings with the model's gap (dwell + run) per hop.
  setHopModel((from, to) => model.arrivalGapMinutes(from, to))
  feed = makeFeed()

  applyStrings()
  populateStationJump()
  buildDiagram()
  card = createStationCard({
    host: els.stationCard,
    strings: t,
    name: (code) => network.name(code, LANG),
    nameEn: (code) => network.name(code, "en"),
    order: () => order,
    estimateTrip,
    interchange: INTERCHANGE,
    escapeHtml,
  })
  if (els.wx) {
    weather = createWeather(t)
    weather.attach(els.wx)
    weather.start()
  }
  wireControls()
  render()

  await refresh(true)
  requestAnimationFrame(loop)
  // Nothing to repaint while the tab is hidden (saves battery); the visibilitychange
  // handler repaints at once when the page comes back.
  setInterval(() => { if (!document.hidden) paintClock() }, 250)
  // Countdowns age between feed reads: a "now" reading clears once its train leaves.
  setInterval(() => { if (!document.hidden) render() }, 1000)
}

function makeFeed() {
  // With a feedProxy the 27 station reads share one request; the proxy falls
  // back to reading data.gov.hk directly whenever it fails.
  const fetchImpl = feedProxy ? createProxyFetch({ proxyUrl: feedProxy }) : undefined
  return createFeed(network, { readSchedule, readNotice, estimateTrains, lang: LANG, ...(fetchImpl ? { fetchImpl } : {}) })
}

async function fetchJson(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  return response.json()
}

// The station card's static data is only needed once a station is tapped, so
// it is fetched on first use and kept for the session. A missing or unreadable
// file leaves the card working with the live board alone.
function loadStationsInfo() {
  stationsInfoPromise ??= fetchJson("data/tml-stations-info.json").catch(() => null)
  return stationsInfoPromise
}

function boardsByStation() {
  const map = new Map()
  for (const board of state.data?.boards ?? []) map.set(board.station, board)
  return map
}

function cardPayload(code) {
  const board = boardsByStation().get(code)
  return {
    info: stationsInfo?.stations?.[code] ?? null,
    meta: stationsInfo?.meta ?? null,
    fares: stationsInfo?.fares ?? null,
    // The card lists every train the board sends (up to 4), not the two the
    // right-hand columns print.
    up: boardTrains(board, "UP"),
    down: boardTrains(board, "DOWN"),
  }
}

async function openStationCard(code) {
  if (!card || !code) return
  syncOpenRow(code)
  card.open(code, cardPayload(code))
  if (stationsInfo === null) {
    stationsInfo = await loadStationsInfo()
    // The card may have been closed, or another station opened, meanwhile.
    if (card.isOpen() && card.code() === code) card.open(code, cardPayload(code))
  }
}

function jumpToStation(code, { scroll = true, flash = true } = {}) {
  if (!code) return
  const row = els.svg.querySelector(`.dg-row[data-code="${CSS.escape(code)}"]`)
  if (row && scroll) row.scrollIntoView({ behavior: "smooth", block: "center" })
  if (row && flash) {
    clearTimeout(flashTimer)
    for (const r of els.svg.querySelectorAll(".dg-row[data-flash='1']")) delete r.dataset.flash
    row.dataset.flash = "1"
    flashTimer = setTimeout(() => {
      delete row.dataset.flash
    }, 1200)
  }
  openStationCard(code)
}

// One refresh chain, never overlapping. After a failure it retries sooner
// and backs off (5, 10, 20, 30 s) instead of waiting out the normal interval.
const RETRY_MS = [5_000, 10_000, 20_000, 30_000]
// Boards older than this mean the latest reads failed; the trains keep
// moving on the model, but the status says the data is behind.
const STALE_AFTER_MS = 45_000
let refreshTimer = 0
let inFlight = null
let failStreak = 0

function scheduleRefresh(delay) {
  clearTimeout(refreshTimer)
  state.nextRefreshAt = Date.now() + delay
  refreshTimer = setTimeout(() => refresh(false), delay)
}

function refresh(first) {
  if (inFlight) return inFlight
  inFlight = runRefresh(first).finally(() => {
    inFlight = null
    if (state.status === "ok") {
      failStreak = 0
      scheduleRefresh(REFRESH_EVERY_MS)
    } else {
      scheduleRefresh(RETRY_MS[Math.min(failStreak, RETRY_MS.length - 1)])
      failStreak += 1
    }
  })
  return inFlight
}

async function runRefresh(first) {
  if (first) setStatus("loading")
  const at = Date.now()
  try {
    await feed.refresh(at)
    const snapshot = feed.snapshot(at)
    state.crashed = false
    // An explicit MTR suspension notice outranks cached boards and a generic
    // stale/network status: stop every train at once.
    if (feed.notice) {
      edgeTracker?.clear()
      tracker?.clear()
      state.runs = []
      setStatus("notice")
      render()
      return
    }
    if (!snapshot.ok) {
      // Nothing usable at all. Keep whatever was on screen.
      setStatus(state.data ? "stale" : "error")
      return
    }
    state.data = snapshot
    state.loadedAtMs = feed.newestAt || Date.now()
    state.stationCount = feed.stationCount
    placeTrains(snapshot, Date.now())
    state.runs = tracker.frame(Date.now(), state.pickId)
    setStatus(Date.now() - state.loadedAtMs > STALE_AFTER_MS ? "stale" : "ok")
    render()
    // Draw now as well: animation frames do not run in a background tab.
    syncTrains()
  } catch (error) {
    console.warn("refresh failed", error)
    // Before any data this would read as "can't reach"; say it is the app.
    state.crashed = true
    setStatus(feed?.notice ? "notice" : state.data ? "stale" : "error")
  }
}

// Chain this snapshot's readings into trains, hand them to the tracker, and
// let the model learn from the chains.
function placeTrains(snapshot, now) {
  const rawObs = snapshot.observations ?? []
  const readings = []
  for (const o of rawObs) {
    const ks = model.km(o.station)
    const kd = model.km(o.dest)
    if (ks == null || kd == null || ks === kd) continue
    readings.push({ station: o.station, dir: kd > ks ? "DOWN" : "UP", dueAt: o.dueAt, ttnt: o.ttnt })
  }
  const fresh = measuredHeadways(readings)
  for (const dir of ["UP", "DOWN"]) {
    state.measured[dir] = smoothHeadway(state.measured[dir], fresh[dir])
  }

  // Tighten chaining tolerance dynamically from live headway so adjacent
  // peak-hour trains (~2.7 min apart) are never glued together.
  const hw = lineHeadway()
  setChainToleranceMs(hw ? Math.min(65_000, Math.max(45_000, hw * 420)) : 65_000)

  const pinnedObs = edgeTracker ? edgeTracker.pin(rawObs) : rawObs
  const fallback = pinnedObs.length
    ? estimateTrains(network.routes_(), pinnedObs, network.point.bind(network)).map((train) => ({
      ...train,
      observedAtMs: train.observedAt,
      dueAtMs: train.dueAt,
    }))
    : []
  tracker.update({
    fallback,
    headwayOf: (dir) => state.measured[dir],
    boards: snapshot.boards ?? [],
    pickId: state.pickId,
  }, now)

  // The model learns per-direction corrections from the chains.
  if (fallback.length) {
    model.learn(fallback)
    writePref(LEARN_KEY, JSON.stringify(model.exportLearned()))
  }
  state.owners = ownReadings(snapshot.boards ?? [], tracker.runs, now)
}

/* ----------------------------------------------------------------- status */

function setStatus(kind) {
  state.status = kind
  els.pulse.dataset.state = kind === "ok" ? "live" : kind === "stale" ? "loading" : kind === "notice" ? "error" : kind
}

function buildCommitMarkup() {
  if (!/^[0-9a-f]{7,40}$/i.test(BUILD.commit)) return "dev"
  return `<a href="https://github.com/iceninye/mtr-traffic/commit/${BUILD.commit}" title="${BUILD.commit}">${BUILD.commit.slice(0, 7)}</a>`
}

function applyStrings() {
  const s = t()
  els.title.textContent = s.title
  els.sub.textContent = s.sub
  // The legend keeps only the two column headers. The dotted-ring and
  // tap-the-train texts are gone: a picked train now carries its own 短程車
  // tag, and the pick hint lives in each chip's aria-label.
  els.colLegend.innerHTML =
    `<span class="lg-tracks"><i class="tri up" aria-hidden="true"></i><i class="tri down" aria-hidden="true"></i></span>` +
    `<span class="lg-col up" title="${s.toTum}">${s.colUp}</span><span class="lg-col down" title="${s.toWks}">${s.colDown}</span>`
  els.foot.innerHTML =
    `<p>${s.source}</p>` +
    `<p>${s.osmCredit} · <a href="${s.osmLicenseUrl}" target="_blank" rel="noopener">${s.osmLicense}</a>` +
    ` · <a href="${s.wikiCreditUrl}" target="_blank" rel="noopener">${s.wikiCredit}</a>` +
    ` · <a href="${s.footFacilitiesUrl}" target="_blank" rel="noopener">${s.footFacilities}</a>` +
    ` · <a href="${s.noticeUrl}" target="_blank" rel="noopener">${s.noticeLabel}</a></p>` +
    `<p>${s.disclaimer}</p>` +
    `<p id="build">v${BUILD.version} · commit ${buildCommitMarkup()}</p>`
  paintClock()
}

// Why the last pass got nothing, for the "can't reach" line.
function failureReason(s) {
  if (state.crashed) return s.feedWhy.app
  const why = feed?.problem
  return why ? (s.feedWhy[why] ?? why) : ""
}

// Day of week of the Hong Kong calendar day (UTC+8, no daylight saving).
function hkWeekday(ms) {
  return new Date(ms + 8 * 3_600_000).getUTCDay()
}

// The line's headway now, in seconds: the mean of the two directions'
// measured headways, or the active busy direction during directional ramp-up
// (e.g. 06:30-07:00 when DOWN is already running 3 min while UP is still 6 min).
function lineHeadway() {
  const values = [state.measured?.UP, state.measured?.DOWN].filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b)
  if (!values.length) return null
  if (values.length === 1) return values[0]
  if (values[0] <= BUSY_HEADWAY_MIN * 60 && values[1] - values[0] > 90) return values[0]
  return (values[0] + values[1]) / 2
}

function paintClock() {
  const s = t()
  const now = Date.now()
  els.clock.querySelector("b").textContent = new Date(now).toLocaleTimeString("en-GB", { timeZone: "Asia/Hong_Kong", hour12: false })
  let up = 0
  let down = 0
  for (const run of state.runs) run.dir === "UP" ? (up += 1) : (down += 1)
  const counts = state.data ? [s.trainsDir(up, down), s.stations(state.stationCount)] : []
  const age = Math.max(0, Math.round((now - state.loadedAtMs) / 1000))
  const retryIn = Math.max(0, Math.ceil(((state.nextRefreshAt ?? now) - now) / 1000))
  const offline = typeof navigator !== "undefined" && navigator.onLine === false
  // Turn "updated Ns ago" into the stale warning as soon as it is, not at the next refresh.
  if (state.status === "ok" && age * 1000 > STALE_AFTER_MS) setStatus("stale")
  els.statusText.textContent = state.status === "loading"
      ? s.loading
      : state.status === "notice"
        ? s.mtrPaused(retryIn)
        : state.status === "error"
          ? (offline ? s.offline : s.feedDown(retryIn, failureReason(s)))
          : state.status === "stale"
            ? (offline ? s.offline : s.stale(age, retryIn))
            : s.updated(age)
  els.statusCounts.textContent = counts.join(" · ")
  paintPeriod(now, s)
  // Today's date plus the Observatory's public weather (assets/weather.js).
  // Cheap string work on the clock's 250 ms beat; the fetch runs on its own
  // 20-minute timer inside the module and never touches this loop.
  weather?.paint(now)
}

// The header line: "星期X · 繁忙/非繁忙 · 班距約 N 分". The headway is measured
// live from the open feed; busy means 4 minutes or less. Nothing is shown
// until the first snapshot has arrived.
function paintPeriod(now, s) {
  let text = ""
  let peak = false
  if (state.data) {
    const day = s.weekday[hkWeekday(now)]
    const headway = lineHeadway()
    if (headway) {
      const mins = Math.round((headway / 60) * 10) / 10
      peak = mins <= BUSY_HEADWAY_MIN
      text = `${day} · ${peak ? s.peak : s.offPeak} · ${s.headway(mins)}`
    } else {
      text = `${day} · ${state.runs.length ? s.lastTrains : s.offService}`
    }
  }
  if (els.periodText.textContent !== text) els.periodText.textContent = text
  els.period.dataset.peak = peak ? "1" : "0"
  els.period.title = text ? s.headwayNote : ""
  els.period.hidden = !text
}

/* ---------------------------------------------------------------- diagram */

const SVG_NS = "http://www.w3.org/2000/svg"

function make(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  if (text != null) node.textContent = text
  return node
}

function layoutStations() {
  stationY = new Map()
  let y = PAD_TOP
  order.forEach((code, index) => {
    if (index > 0) {
      const gapKm = model.km(code) - model.km(order[index - 1])
      y += Math.max(MIN_GAP, gapKm * PX_PER_KM)
    }
    stationY.set(code, y)
  })
  return y
}

// Display y for a kilometre on the line: linear inside each hop.
function yForKm(km) {
  let i = 0
  while (i < order.length - 2 && model.km(order[i + 1]) < km) i += 1
  const a = order[i]
  const b = order[i + 1]
  const ka = model.km(a)
  const kb = model.km(b)
  const f = kb === ka ? 0 : Math.min(1, Math.max(0, (km - ka) / (kb - ka)))
  return stationY.get(a) + (stationY.get(b) - stationY.get(a)) * f
}

// Each capsule is painted with its own station colour, lightness-adjusted per
// theme so the fill still clears 3:1 against the page (assets/station-colors.js
// carries the published values and the reason the floor is needed). Called
// after the rows are built and again when the system flips theme, since the
// adjustment depends on the page background rather than on layout.
function applyStationColors() {
  const dark = effectiveTheme() === "dark"
  for (const group of els.svg.querySelectorAll(".dg-row")) {
    const color = STATION_COLORS[group.dataset.code]
    if (color) group.style.setProperty("--sc", capsuleColor(color.bg, dark))
  }
}

function buildDiagram() {
  const measured = els.svg.getBoundingClientRect().width
  // A hidden pane measures 0; rebuilding then would bake in the fallback width.
  if (measured === 0) return
  const s = t()
  const width = Math.max(300, Math.round(measured))
  const lastY = layoutStations()
  const height = lastY + PAD_BOTTOM
  els.svg.setAttribute("viewBox", `0 0 ${width} ${height}`)
  els.svg.setAttribute("height", String(height))
  els.svg.replaceChildren()
  shortTags = new Map()

  const firstY = stationY.get(order[0])
  const dnColX = width - 4 - COL_W
  const upColX = dnColX - COL_GAP - COL_W

  const defs = make("defs")
  // User-space region: a vertical line has a zero-width bounding box, so the
  // default percentage region would clip its glow to nothing.
  const filter = make("filter", { id: "dg-glow", filterUnits: "userSpaceOnUse", x: -60, y: -60, width: width + 120, height: height + 120 })
  filter.append(make("feGaussianBlur", { stdDeviation: 4 }))
  defs.append(filter)
  els.svg.append(defs)

  const base = make("g")
  // Column panels behind the countdowns.
  base.append(
    make("rect", { x: upColX, y: 6, width: COL_W, height: height - 12, rx: 8, class: "dg-col up" }),
    make("rect", { x: dnColX, y: 6, width: COL_W, height: height - 12, rx: 8, class: "dg-col down" }),
  )

  // Hop annotations: rough distance, tunnel name on the long one.
  for (let i = 0; i < order.length - 1; i += 1) {
    const a = order[i]
    const b = order[i + 1]
    const hop = model.hop(a, b)
    const mid = (stationY.get(a) + stationY.get(b)) / 2
    base.append(make("text", { x: NAME_X, y: mid, class: "dg-hop" }, s.hopLabel(hop.km)))
    if (a === TUNNEL.from && b === TUNNEL.to) {
      base.append(make("text", { x: NAME_X, y: mid + 16, class: "dg-tunnel-label" }, TUNNEL.name))
    }
  }

  // Two tracks, casing under colour. Plain coloured tracks; only the trains glow.
  for (const [x, dir] of [[TRACK_UP_X, "up"], [TRACK_DN_X, "down"]]) {
    base.append(
      make("line", { x1: x, y1: firstY, x2: x, y2: lastY, class: "dg-track-casing" }),
      make("line", { x1: x, y1: firstY, x2: x, y2: lastY, class: `dg-track ${dir}` }),
    )
  }
  // Direction chevrons along each track, a few per screen.
  for (let y = firstY + 40; y < lastY - 20; y += 180) {
    base.append(
      make("path", { d: `M${TRACK_UP_X - 4} ${y + 3} L${TRACK_UP_X} ${y - 2} L${TRACK_UP_X + 4} ${y + 3}`, class: "dg-chev" }),
      make("path", { d: `M${TRACK_DN_X - 4} ${y - 3} L${TRACK_DN_X} ${y + 2} L${TRACK_DN_X + 4} ${y - 3}`, class: "dg-chev" }),
    )
  }

  const rows = make("g")
  for (const code of order) {
    const y = stationY.get(code)
    const group = make("g", {
      class: "dg-row",
      "data-code": code,
      tabindex: "0",
      role: "button",
      "aria-label": s.cardRowLabel(network.name(code, LANG), network.name(code, "en")),
    })
    group.append(make("rect", { x: 0, y: y - 22, width, height: 44, rx: 8, class: "dg-row-bg" }))
    // Station: one capsule across both tracks, like a platform.
    group.append(make("rect", { x: TRACK_UP_X - 9, y: y - 7, width: TRACK_DN_X - TRACK_UP_X + 18, height: 14, rx: 7, class: "dg-station" }))
    const primary = network.name(code, LANG)
    const secondary = network.name(code, "en")
    group.append(
      make("text", { x: NAME_X, y: y - 5, class: "dg-name" }, primary),
      make("text", { x: NAME_X, y: y + 11, class: "dg-name-2" }, secondary),
    )
    // Interchange tags sit beside the Chinese name, with contrast-checked ink.
    let tagCursor = NAME_X + approxWidth(primary, 15.5) + 6
    const tagY = y - 5
    ;(INTERCHANGE[code] ?? []).forEach(([line, color]) => {
      const label = DIAGRAM_LINE_SHORT[line] ?? line
      const pillW = [...label].length <= 2 ? 28 : 38
      const tagInk = contrastRatio(color, "#ffffff") >= 4.5 ? "#ffffff" : "#16202c"
      group.append(
        make("rect", { x: tagCursor, y: tagY - 7.5, width: pillW, height: 15, rx: 4, fill: color, class: "dg-xfer" }),
        make("text", { x: tagCursor + pillW / 2, y: tagY + 0.5, fill: tagInk, class: "dg-xfer-text" }, label),
      )
      tagCursor += pillW + 4
    })
    // Subtle dotted leader linking the station name to its countdown cells.
    const guideStart = Math.max(tagCursor + 6, NAME_X + Math.min(115, secondary.length * 6.2) + 8)
    const guideEnd = upColX - 8
    if (guideEnd - guideStart >= 18) {
      group.append(make("line", { x1: guideStart, y1: y, x2: guideEnd, y2: y, class: "dg-row-guide" }))
    }
    group.append(
      make("text", { x: upColX + COL_W / 2, y: y + 1, class: "dg-ttnt" }),
      make("text", { x: dnColX + COL_W / 2, y: y + 1, class: "dg-ttnt" }),
      // 短程車 sits under the last arrival of a train that stops here. At 10 px
      // centred on y + 15 the tag ends near y + 20, inside this row's 44 px
      // band; the next row's background starts at y + 40, so nothing collides.
      make("text", { x: upColX + COL_W / 2, y: y + 15, class: "dg-short-tag" }),
      make("text", { x: dnColX + COL_W / 2, y: y + 15, class: "dg-short-tag" }),
    )
    shortTags.set(code, [...group.querySelectorAll(".dg-short-tag")])
    rows.append(group)
  }

  els.svg.append(base, rows, make("g", { id: "train-layer" }))
  // Long English names would run into the countdown columns: shrink to fit.
  const room = upColX - 8 - NAME_X
  for (const node of els.svg.querySelectorAll(".dg-name, .dg-name-2, .dg-hop, .dg-tunnel-label")) {
    const textWidth = node.getComputedTextLength()
    if (textWidth > room) {
      const size = parseFloat(getComputedStyle(node).fontSize)
      node.style.fontSize = `${Math.max(9, Math.floor(size * (room / textWidth) * 10) / 10)}px`
      if (node.getComputedTextLength() > room) node.setAttribute("textLength", String(room))
      if (node.getComputedTextLength() > room) node.setAttribute("lengthAdjust", "spacingAndGlyphs")
    }
  }
  trainNodes = new Map()
  applyStationColors()
  syncOpenRow(card?.code() ?? null)
  render()
}

function approxWidth(text, perChar) {
  return [...text].length * perChar
}

// A 0-minute reading ("now") only says the train is due; the board is read every
// ~20 s and kept up to 3 min when a read fails, so it can outlive the train.
// Drop it once the train has left, by the same clock the estimator uses: an
// arrival reading leaves after the stop (ARRIVAL_STOP_MS, as
// lib/mtr-estimate.js), a published departure leaves at its time. A read
// younger than FRESH_READ_MS is MTR saying the train is still there (a long
// dwell at a busy station keeps its board at 0 past the due clock), so it
// always stays.
const ARRIVAL_STOP_MS = 30_000
const FRESH_READ_MS = 30_000
function hasLeft(train, now, readAt) {
  if (train.ttnt > 0 || !Number.isFinite(train.dueAt)) return false
  if (Number.isFinite(readAt) && now - readAt <= FRESH_READ_MS) return false
  return now > train.dueAt + (train.timeType === "D" || train.source === "+" ? 0 : ARRIVAL_STOP_MS)
}

// A reading's minutes are those of the moment it was read. Age them to now from
// the due clock (never upwards), so a board kept after a failed read counts
// down instead of freezing, and reaches "now" and then leaves on time.
function agedTrain(train, now) {
  if (!(train.ttnt > 0) || !Number.isFinite(train.dueAt)) return train
  const left = Math.max(0, Math.ceil((train.dueAt - now) / 60_000))
  return left < train.ttnt ? { ...train, ttnt: left } : train
}

// A "now" reading also goes as soon as the dot of the train it belongs to
// starts to pull out of the platform, even from a fresh read: MTR keeps a
// departed train at 0 until its board refreshes, and each board is read
// every ~20 s, so the board trails the departure by up to a minute. The dot
// decides, whatever the board's lag. Readings no drawn train claims fall
// back to hasLeft's clock.
const LEAVE_KM = 0.005
function dotLeft(raw, train, station) {
  if (train.ttnt > 0) return false
  const id = state.owners?.get(raw)
  const run = id ? state.runs.find((item) => item.id === id) : null
  if (!run || !Number.isFinite(run.km)) return false
  const at = model.km(station)
  return run.dir === "DOWN" ? run.km > at + LEAVE_KM : run.km < at - LEAVE_KM
}

function boardTrains(board, dir, now = Date.now()) {
  return (board?.trains ?? [])
    .map((raw) => [raw, agedTrain(raw, now)])
    .filter(([raw, train]) => !hasLeft(train, now, board?.observedAt) && !dotLeft(raw, train, board.station) && (dir === "DOWN" ? model.km(train.dest) > model.km(board.station) : model.km(train.dest) < model.km(board.station)))
    .map(([, train]) => train)
}

/* ------------------------------------------------------- one train picked */

// The tapped run, by tracker id. Ids survive a poll (lib/tml-motion.js matches
// by direction, destination and distance), so the choice keeps following the
// same train; it is dropped only when that train leaves service.
function pickedRun() {
  if (!state.pickId) return null
  return state.runs.find((run) => run.id === state.pickId) ?? null
}

// Everything buildSchedule reads is already in hand: the model, this pass's
// board readings (for the far platform), and the measured headways.
function schedContext(now) {
  return {
    model,
    network,
    routes: network.routes,
    observations: state.data?.observations ?? [],
    measured: state.measured,
    newestAt: state.loadedAtMs || now,
    now,
    runs: state.runs,
  }
}

// Write one cell only when its text actually changed: render() runs every
// second, and rewriting identical text makes the numbers flicker.
function paintCell(node, text, tone) {
  if (node.textContent !== text) node.textContent = text
  if (node.dataset.tone !== tone) node.dataset.tone = tone
}

// code -> { at, kind, tilde } for the two columns a picked train paints.
function pickRows(run, sched) {
  const own = new Map()
  const next = new Map()
  for (const row of sched.leg) own.set(row.code, row)
  for (const row of sched.return ?? []) next.set(row.code, row)
  // A return-leg station the outward leg also serves belongs to the outward
  // leg in the train's own column; only the other column carries the "~".
  if (run.dir === "DOWN") return [next, own]
  return [own, next]
}

function renderPickBar(run, sched, now) {
  const s = t()
  if (!run) {
    // The train left service: say so for a moment instead of vanishing silently.
    if (state.pickGoneAt && now - state.pickGoneAt < PICK_GONE_MS) {
      els.pickBar.innerHTML = `<span class="pk-gone">${escapeHtml(s.pickGone)}</span>`
      els.pickBar.hidden = false
      return
    }
    if (!els.pickBar.hidden) {
      els.pickBar.hidden = true
      els.pickBar.replaceChildren()
      delete els.pickBar.dataset.html
    }
    return
  }
  const name = (code) => network.name(code, LANG)
  const src = sched.returnSource === "board" ? s.srcBoard : sched.returnSource === "cadence" ? s.srcCadence : sched.returnSource === "model" ? s.srcModel : s.noReturn
  const parts = [
    `<span class="pk-dir" data-dir="${run.dir}">${run.dir === "UP" ? "▲" : "▼"}</span>`,
    `<b>${sched.shortTrip ? s.pickShort(name(run.dest)) : s.pickTo(name(run.dest))}</b>`,
    `<span>${positionText(run)}</span>`,
    `<span>${s.pickPast(passedCount(sched.leg, now), sched.leg.length)}</span>`,
    `<span class="pk-src" data-src="${sched.return ? sched.returnSource : "none"}" title="${escapeHtml(s.tildeNote)}">${escapeHtml(src)}</span>`,
    `<button type="button" class="btn pk-exit">${escapeHtml(s.pickExit)}</button>`,
  ]
  // Middot separators between the text segments only: selecting the bar and
  // copying gives "方向 · 去處 · 位置" instead of the words running together.
  const sep = '<span class="pk-sep" aria-hidden="true">·</span>'
  const html = `${parts.slice(0, 5).join(sep)}${parts[5]}`
  if (els.pickBar.dataset.html !== html) {
    els.pickBar.dataset.html = html
    els.pickBar.innerHTML = html
  }
  els.pickBar.hidden = false
  els.pickBar.setAttribute("aria-live", "polite")
}

// Escape from a selection, or report the train that just left.
function clearPick(gone) {
  if (!state.pickId) return
  state.pickId = null
  tracker?.setPickId(null)
  if (gone) state.pickGoneAt = Date.now()
  render()
}

function setPick(id) {
  state.pickId = state.pickId === id ? null : id
  tracker?.setPickId(state.pickId)
  state.pickGoneAt = 0
  render()
}

function render() {
  if (!network || !model) return
  const s = t()
  const now = Date.now()
  const boards = boardsByStation()
  // A selection lost because the train left service is reported briefly, then
  // the header returns to the line view on its own.
  const run = pickedRun()
  if (state.pickId && !run) clearPick(true)
  const sched = run ? buildSchedule(run, schedContext(now)) : null
  const [upRows, dnRows] = run ? pickRows(run, sched) : [null, null]
  // A picked train that stops short gets 短程車 under its last real arrival.
  // The default view never needs the tag: a short trip is not listed on its
  // own board at its terminus, so elsewhere these nodes simply stay empty.
  let shortCode = ""
  if (run && sched && isShortTrip(run)) {
    for (let i = sched.leg.length - 1; i >= 0; i -= 1) {
      if (Number.isFinite(sched.leg[i]?.at)) {
        shortCode = sched.leg[i].code
        break
      }
    }
  }
  renderPickBar(run ?? null, sched, now)
  // The diagram carries the selection state so one attribute dims everything
  // that is not the chosen train, and tints the return leg by its confidence.
  els.svg.dataset.pick = run ? "1" : "0"
  els.svg.dataset.src = sched?.returnSource ?? ""
  paintPickState()

  let delayed = 0
  const notices = new Set()
  for (const group of els.svg.querySelectorAll(".dg-row")) {
    const code = group.dataset.code
    const [upNode, dnNode] = group.querySelectorAll(".dg-ttnt")
    const [tagUp, tagDn] = shortTags.get(code) ?? []
    const board = boards.get(code)
    // A board message is advisory: only real disruption wording becomes a
    // service alert, so a "normal service" reassurance is not shown as one.
    if (board?.message && hasServiceNotice(board.message)) notices.add(board.message)
    if (run) {
      // Both columns show this one train: its own clock times down its line,
      // and after the turn, "~HH:MM" in the opposite column.
      for (const [node, rows] of [[upNode, upRows], [dnNode, dnRows]]) {
        const row = rows?.get(code)
        if (!row || !Number.isFinite(row.at)) {
          paintCell(node, "—", "none")
          continue
        }
        const text = row.tilde ? s.tilde(hhmm(row.at)) : hhmm(row.at)
        const tone = row.at <= now ? "past" : row.tilde ? "next" : row.kind === "model" ? "far" : "soon"
        paintCell(node, text, tone)
      }
      if (tagUp && tagDn) {
        const want = code === shortCode ? s.shortTag : ""
        const own = run.dir === "UP" ? tagUp : tagDn
        const other = run.dir === "UP" ? tagDn : tagUp
        if (own.textContent !== want) own.textContent = want
        if (other.textContent) other.textContent = ""
      }
      continue
    }
    if (tagUp?.textContent || tagDn?.textContent) {
      tagUp.textContent = ""
      tagDn.textContent = ""
    }
    for (const [node, dir, terminus] of [[upNode, "UP", code === "TUM"], [dnNode, "DOWN", code === "WKS"]]) {
      if (terminus) {
        node.textContent = s.terminus
        node.dataset.tone = "none"
        continue
      }
      const list = boardTrains(board, dir)
      // Nearest first. The feed's row order is not guaranteed, so "the next
      // two" has to be picked by clock; `list` itself is left alone because
      // the headway maths and the picked-train rows read the raw readings.
      const ordered = sortByDue(list)
      for (const train of ordered) if (train.delay === true) delayed += 1
      const shown = ordered.slice(0, MAX_TTNT).map((train) => (train.ttnt <= 0 ? s.due : String(train.ttnt)))
      node.textContent = shown.length ? shown.join("\u2002") : "—"
      const first = ordered[0]
      node.dataset.tone = !first ? "none" : first.ttnt <= 0 ? "now" : first.ttnt <= 3 ? "soon" : "far"
    }
  }

  // The open station card follows the same board the diagram paints.
  if (card?.isOpen()) card.update(cardPayload(card.code()))

  const posted = feed?.notice
  if (posted) {
    const more = posted.url ? ` <a href="${escapeHtml(posted.url)}" target="_blank" rel="noopener">${s.noticeMore}</a>` : ""
    showAlert(`<b>${s.mtrNotice}</b> ${escapeHtml(posted.message || s.mtrNoticeNone)}${more}`)
  } else if (notices.size > 0) {
    showAlert(`<b>${s.notice}</b> ${[...notices].map(escapeHtml).join(" · ")}`)
  } else if (delayed > 0) {
    showAlert(`<b>${s.delayNote}</b>`)
  } else {
    showAlert("")
  }
  paintClock()
}

// The banner repaints every second; rewrite it only when it changes, so a
// tap on its link is not lost to a replaced node.
let alertHtml = null
function showAlert(html) {
  if (html === alertHtml) return
  alertHtml = html
  els.alert.dataset.show = html ? "1" : "0"
  els.alert.innerHTML = html
}

/* ------------------------------------------------------------- animation */

function isShortTrip(run) {
  return run.dest !== "TUM" && run.dest !== "WKS"
}

function positionText(run) {
  const s = t()
  const pos = run.pos
  const name = (code) => network.name(code, LANG)
  if (pos.phase === "run") return s.running(name(pos.from), name(pos.to))
  if (pos.phase === "dwell") return s.dwelling(name(pos.from))
  if (pos.phase === "wait") return s.waiting(name(pos.from))
  return s.arrived(name(pos.from))
}

function syncTrains() {
  const layer = els.svg.querySelector("#train-layer")
  if (!layer || stationY.size === 0) return
  const seen = new Set()

  // Trains bunch outside busy stations; nudge them along their own track so
  // every chip stays readable and on the line it belongs to.
  for (const dir of ["UP", "DOWN"]) {
    const items = state.runs
      .filter((run) => run.dir === dir)
      .map((run) => ({ run, y: yForKm(run.km) }))
      .sort((a, b) => a.y - b.y)
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i]
      if (i > 0 && it.y - items[i - 1].y < TRAIN_SPACING) it.y = items[i - 1].y + TRAIN_SPACING
      // A chip may cover a station capsule only when it is that station's train.
      // At line scale a stand-off of a few hundred metres is narrower than the
      // drawn platform pill, so an approaching or just-departed marker slides to
      // the outside edge of the band it is standing on top of, on the side it
      // actually is on, without breaking the chip spacing above.
      const p = it.run.pos
      for (const [code, sy] of stationY) {
        if ((p.phase === "dwell" || p.phase === "wait") && (code === p.from || code === p.to)) continue
        if (it.y <= sy && it.y > sy - CHIP_CLEAR) {
          const floor = i > 0 ? items[i - 1].y + TRAIN_SPACING : -Infinity
          it.y = Math.max(sy - CHIP_CLEAR, floor)
        } else if (it.y > sy && it.y < sy + CHIP_CLEAR) {
          it.y = sy + CHIP_CLEAR
        }
      }
    }
    for (const { run, y } of items) {
      const x = dir === "UP" ? TRACK_UP_X : TRACK_DN_X
      seen.add(run.id)
      let node = trainNodes.get(run.id)
      if (!node) {
        node = make("g", { class: "dg-train", role: "button", tabindex: 0, "data-dir": dir, "data-id": run.id })
        node.append(
          // The visible chip is 18 px; this transparent circle takes the taps so
          // the target is ~42 px, the same order as a row (--row: 44px). The
          // viewBox is sized to the measured width, so user units are CSS px.
          make("circle", { r: TRAIN_R + 12, class: "dg-train-hit", fill: "none" }),
          make("circle", { r: TRAIN_R + 7, class: "dg-train-glow", filter: "url(#dg-glow)" }),
          make("circle", { r: TRAIN_R + 6, class: "dg-train-halo" }),
          make("circle", { r: TRAIN_R, class: "dg-train-body", fill: COLORS[dir] }),
          make("path", { d: dir === "UP" ? "M-4 2.5 L0 -3.5 L4 2.5 Z" : "M-4 -2.5 L0 3.5 L4 -2.5 Z", class: "dg-train-arrow" }),
          make("g", { class: "dg-late" }),
        )
        layer.append(node)
        trainNodes.set(run.id, node)
      }
      node.setAttribute("transform", `translate(${x} ${y.toFixed(1)})`)
      node.dataset.delay = run.delay === true ? "1" : "0"
      node.dataset.short = isShortTrip(run) ? "1" : "0"
      node.dataset.phase = run.pos.phase
      node.dataset.level = String(lateLevel(run))
      paintLateTag(node, run)
    }
  }

  for (const [id, node] of trainNodes) {
    if (!seen.has(id)) {
      node.remove()
      trainNodes.delete(id)
    }
  }
  paintPickState()
}

// Which chip is chosen is click-time state, so it is painted by render() as
// well as by the frame loop: a chip that only learned it was picked on the next
// animation frame would spend one frame unlit — and in a background tab, where
// rAF never runs, it would never light at all.
function paintPickState() {
  const s = t()
  for (const [id, node] of trainNodes) {
    const run = state.runs.find((item) => item.id === id)
    const on = Boolean(run) && state.pickId === id
    node.dataset.picked = on ? "1" : "0"
    node.setAttribute("aria-pressed", on ? "true" : "false")
    if (run) {
      node.setAttribute("aria-label", `${network.name(run.dest, LANG)} · ${positionText(run)} · ${on ? s.pickExit : s.pickHint}`)
    }
  }
}

function isLate(run) {
  return (run.late?.sec ?? 0) >= GAP_SHOW_SEC
}

// 0 normal, 3 the gap to the train in front is long (yellow).
function lateLevel(run) {
  return isLate(run) ? 3 : 0
}

function lateText(run) {
  return isLate(run) ? t().gapTag(run.late.sec) : ""
}

// A small tag above a train whose gap to the one in front is 60 s or more
// longer than the line's measured headway.
function paintLateTag(node, run) {
  const tag = node.querySelector(".dg-late")
  const text = lateText(run)
  if (tag.dataset.text === text) return
  tag.dataset.text = text
  tag.replaceChildren()
  if (!text) return
  const w = text.length * 5.4 + 10
  const y = -TRAIN_R - 10
  tag.append(
    make("rect", { x: -w / 2, y: y - 7, width: w, height: 14, rx: 7, class: "dg-late-bg" }),
    make("text", { x: 0, y: y + 0.5, class: "dg-late-text" }, text),
  )
}

function loop() {
  requestAnimationFrame(loop)
  state.runs = tracker.frame(Date.now(), state.pickId)
  syncTrains()
}

/* --------------------------------------------------------------- controls */

function wireControls() {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return
    render()
    refresh(false)
  })
  window.addEventListener("online", () => refresh(false))
  // The capsule fills are derived from the page background, so a system theme
  // flip (when no manual preference is saved) or a Day/Night button tap
  // recomputes the 27 values without throwing away painted train nodes.
  if (typeof matchMedia === "function") {
    const scheme = matchMedia("(prefers-color-scheme: dark)")
    scheme.addEventListener?.("change", () => {
      applyTheme()
      applyStationColors()
      render()
    })
  }
  els.themeToggle?.addEventListener("click", () => {
    const next = nextTheme(effectiveTheme())
    writePref(THEME_KEY, next)
    applyTheme(next)
    applyStationColors()
    render()
  })
  els.stationJump?.addEventListener("change", (event) => {
    const code = event.target.value
    if (code) jumpToStation(code, { scroll: true, flash: true })
  })
  // One delegated listener covers every chip and station row, including the
  // ones drawn later: tapping the same train again, tapping empty diagram
  // space, or Escape all leave the selection. A station row opens its card
  // and keeps any picked train, so both views can be read side by side.
  els.svg.addEventListener("click", (event) => {
    const chip = event.target.closest?.(".dg-train")
    if (chip) {
      setPick(chip.dataset.id)
      return
    }
    const row = event.target.closest?.(".dg-row")
    if (row) {
      openStationCard(row.dataset.code)
      return
    }
    clearPick(false)
  })
  els.stationCard.addEventListener("click", (event) => {
    if (event.target.closest(".sc-close")) {
      card?.close()
      syncOpenRow(null)
      return
    }
    const navBtn = event.target.closest(".sc-nav-btn[data-go]")
    if (navBtn?.dataset.go) {
      jumpToStation(navBtn.dataset.go, { scroll: true, flash: true })
      return
    }
    const head = event.target.closest(".sc-exit-head")
    if (head) card?.toggleExit(head)
  })
  els.stationCard.addEventListener("change", (event) => {
    if (event.target.classList.contains("sc-fare-dest")) {
      card?.setDestination(event.target.value)
    }
  })
  els.stationCard.addEventListener("input", (event) => {
    if (event.target.classList.contains("sc-filter")) card?.applyFilter(event.target.value)
  })
  els.pickBar.addEventListener("click", (event) => {
    if (event.target.closest(".pk-exit")) clearPick(false)
  })
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      // The card is the topmost thing on screen, so it closes first.
      if (card?.close()) {
        syncOpenRow(null)
        return
      }
      clearPick(false)
      return
    }
    const active = document.activeElement
    const inField = active && /^(?:INPUT|SELECT|TEXTAREA)$/.test(active.tagName)
    if (!inField && card?.isOpen() && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      const adj = card.adjacent()
      const target = event.key === "ArrowLeft" ? adj.prev : adj.next
      if (target) {
        event.preventDefault()
        jumpToStation(target, { scroll: true, flash: true })
      }
      return
    }
    const chip = active?.closest?.(".dg-train")
    if (chip && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault()
      setPick(chip.dataset.id)
      return
    }
    const row = active?.closest?.(".dg-row")
    if (row && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault()
      openStationCard(row.dataset.code)
    }
  })
  // Rebuild when the diagram's width changes, including the first time it
  // gets one: a pane that was hidden at load measures 0 and builds nothing.
  let resizeTimer = 0
  let builtWidth = 0
  const onWidth = (width) => {
    if (width === 0 || Math.abs(width - builtWidth) < 1) return
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      builtWidth = width
      buildDiagram()
    }, builtWidth === 0 ? 0 : 180)
  }
  if ("ResizeObserver" in window) {
    new ResizeObserver((entries) => onWidth(Math.round(entries[0].contentRect.width))).observe(els.svg)
  } else {
    window.addEventListener("resize", () => onWidth(Math.round(els.svg.getBoundingClientRect().width)))
  }
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {})
  }
}

boot().catch((error) => {
  console.error(error)
  setStatus("error")
  els.statusText.textContent = String(error?.message ?? error)
})

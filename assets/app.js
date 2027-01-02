// MTR 10-line live diagram — open data only.
//
// The engine under lib/ chains the published next-train boards (MTR Next
// Train API on data.gov.hk) into trains (mtr-estimate.js). lib/tml-model.js
// places each train with a running-time model learned from the feed itself,
// lib/mtr-occupancy.js proves adjacent-board occupancy across linear and
// branching DAGs, and lib/tml-motion.js keeps identities across snapshots and
// smooths corrections. This file is only the view: one SVG with unified UP-top
// / DOWN-bottom dual tracks (plus Y-fork branches and collapsible parallel
// Racecourse tracks on EAL). There is no timetable, duty, map or
// technical-data layer; see docs/DECISIONS.md.

import { hasServiceNotice, readNotice, readSchedule } from "../lib/mtr-schedule.js"
import { estimateTrains, setChainToleranceMs, setHopModel } from "../lib/mtr-estimate.js"
import { createNetwork } from "../lib/mtr-network.js"
import { createFeed } from "../lib/mtr-feed.js"
import { createModel, measuredHeadways, smoothHeadway } from "../lib/tml-model.js"
import { createEdgeTracker, createTracker } from "../lib/tml-motion.js"
import { createProxyFetch } from "../lib/mtr-proxy.js"
import { STRINGS } from "./strings.js"
import { LINE_KEY, LINE_ORDER_KEY, THEME_KEY, cycleLineCode, escapeHtml, nextTheme, prefersDarkMode, readPref, reconcileLineOrder, resolveLineCode, resolveTheme, sortByDue, writePref } from "./helpers.js"
import { ownReadings } from "./own-readings.js"
import { capsuleColor, contrastRatio, stationColor } from "./station-colors.js"
import { LINE_COMPACT, LINE_SHORT, PAD_BOTTOM, PAD_TOP, TRACK_DN_X, TRACK_UP_X, computeLineLayout, interchangesFor, linePalette } from "./line-meta.js"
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
// The feed only re-reads a station once it is 20 s old, so refresh just after
// that: every pass then reads all stations on the line.
const REFRESH_EVERY_MS = 20_500

// Diagram column & chip geometry (mirrors assets/line-meta.js & assets/app.css).
const COL_W = 70
const COL_GAP = 4
const TRAIN_R = 9
const TRAIN_SPACING = 21
// A chip must clear a station capsule it is not standing in: the pill is drawn
// 7 px half-height and the chip body 9 px radius, with 1 px of air on top.
const CHIP_CLEAR = TRAIN_R + 7 + 1
// How many upcoming trains the two right-hand columns list.
const MAX_TTNT = 2
// Only trains whose gap to the one in front is this much longer than the
// line's measured headway get a tag.
const GAP_SHOW_SEC = 60
// How long the "that train has gone" line stays after a selection is lost.
const PICK_GONE_MS = 8_000
// Displayed headway (rounded to 1 decimal) at or under 4.0 min is busy.
const BUSY_HEADWAY_MIN = 4.0
const BUILD = { version: "0.9.6", commit: "dev" }

const COLORS = { UP: "var(--up)", DOWN: "var(--down)" }

const THEME_ICONS = {
  light:
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M4.93 4.93l1.77 1.77M17.3 17.3l1.77 1.77M2 12h2.5M19.5 12H22M4.93 19.07l1.77-1.77M17.3 6.7l1.77-1.77"/></svg>',
  dark:
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
}

const els = {
  title: document.getElementById("title"),
  sub: document.getElementById("sub"),
  lineBar: document.getElementById("line-bar"),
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
  stage: document.getElementById("stage"),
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
  crashed: false,
  owners: null,
  measured: {},
  pickId: null,
  pickGoneAt: 0,
  racActive: false,
  blackout: false,
  blackoutCount: 0,
  nonOptionalCount: 0,
  replayMode: false,
  replayNowMs: 0,
}

let lineIndex = null
let lineOrder = []
let lineDragActive = false
let suppressLineClickUntil = 0
let lineConfigCache = new Map()
let tmlTrackCache = null
let currentLine = "TML"
let lineConfig = null
let network = null
let model = null
let layout = null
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
let shortTags = new Map()
let stationsInfo = null
let stationsInfoPromise = null
let switchGen = 0
let switchAbort = null
let replayRecords = null
let replayNotice = null

const t = () => STRINGS[LANG]
const viewNow = () => (state.replayMode && state.replayNowMs ? state.replayNowMs : Date.now())
const learnKeyFor = (code) => (code === "TML" ? LEARN_KEY : `${LEARN_KEY}-${code}`)
const lineEntries = () => lineIndex?.lines ?? []
const lineEntry = (code) => lineEntries().find((item) => item.code === code) ?? null
const orderedLineEntries = () => (lineOrder.length ? lineOrder.map((code) => lineEntry(code)).filter(Boolean) : lineEntries())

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
  applyLinePalette()
  paintLineBar()
}

function applyLinePalette() {
  const rootStyle = document.documentElement.style
  if (!lineConfig || currentLine === "TML") {
    rootStyle.removeProperty("--up")
    rootStyle.removeProperty("--down")
    rootStyle.removeProperty("--up-ink")
    rootStyle.removeProperty("--down-ink")
    return
  }
  const pal = linePalette(lineConfig.meta?.color, effectiveTheme() === "dark")
  rootStyle.setProperty("--up", pal.up)
  rootStyle.setProperty("--down", pal.down)
  rootStyle.setProperty("--up-ink", pal.upInk)
  rootStyle.setProperty("--down-ink", pal.downInk)
}

function buildLineBar() {
  if (!els.lineBar) return
  els.lineBar.setAttribute("aria-label", t().lineBarLabel)
  els.lineBar.replaceChildren()
  for (const entry of orderedLineEntries()) {
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "line-pill"
    btn.dataset.line = entry.code
    btn.draggable = false
    btn.setAttribute("aria-label", `${entry.tc} ${entry.en}`)
    btn.style.setProperty("--lc", entry.color)
    const dot = document.createElement("span")
    dot.className = "line-pill-dot"
    dot.setAttribute("aria-hidden", "true")
    const label = document.createElement("span")
    label.textContent = entry.tc
    btn.append(dot, label)
    els.lineBar.append(btn)
  }
  paintLineBar()
}

function paintLineBar() {
  if (!els.lineBar) return
  const dark = effectiveTheme() === "dark"
  for (const btn of els.lineBar.querySelectorAll(".line-pill")) {
    const code = btn.dataset.line
    const active = code === currentLine
    btn.dataset.active = active ? "1" : "0"
    btn.setAttribute("aria-pressed", String(active))
    const entry = lineEntry(code)
    if (entry) {
      const pal = linePalette(entry.color, dark)
      btn.style.setProperty("--pill-bg", pal.pillBg)
      btn.style.setProperty("--pill-ink", pal.pillInk)
    }
  }
}

function dirLabel(dir) {
  const s = t()
  const cfg = lineConfig?.directions?.[dir]
  if (cfg?.labelTc) return cfg.labelTc
  return dir === "UP" ? s.toTum : s.toWks
}

function populateStationJump() {
  if (!els.stationJump || !network) return
  const s = t()
  const list = layout?.visualOrder ?? order
  els.stationJump.setAttribute("aria-label", s.jumpLabel)
  const opts = [`<option value="">${escapeHtml(s.jumpPlaceholder)}</option>`]
  list.forEach((code, index) => {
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
  let path = layout?.shortestPath?.(fromCode, toCode) ?? null
  if (!path) {
    const i = order.indexOf(fromCode)
    const j = order.indexOf(toCode)
    if (i < 0 || j < 0 || i === j) return null
    path = i < j ? order.slice(i, j + 1) : order.slice(j, i + 1).reverse()
  }
  const secs = model.cumArrival(path).at(-1) ?? 0
  let distKm = 0
  for (let i = 1; i < path.length; i += 1) {
    distKm += model.hop(path[i - 1], path[i])?.km ?? 0
  }
  return {
    stops: Math.max(1, path.length - 1),
    km: distKm,
    minutes: Math.max(1, Math.round(secs / 60)),
  }
}

/* ------------------------------------------------------------------ data */

async function boot() {
  applyTheme()
  const [indexJson, config] = await Promise.all([
    fetchJson("data/lines/index.json"),
    fetchJson("data/config.json").catch(() => ({})),
  ])
  lineIndex = indexJson
  lineOrder = reconcileLineOrder(lineEntries().map((item) => item.code), readPref(LINE_ORDER_KEY))
  feedProxy = typeof config?.feedProxy === "string" && /^https:\/\//.test(config.feedProxy) ? config.feedProxy : ""
  try {
    localStorage.removeItem(LEGACY_LEARN_KEY)
    localStorage.removeItem(LEGACY_PAUSE_KEY)
  } catch {
    // Private mode / blocked storage.
  }
  buildLineBar()
  card = createStationCard({
    host: els.stationCard,
    strings: t,
    name: (code) => network?.name(code, LANG) ?? code,
    nameEn: (code) => network?.name(code, "en") ?? code,
    order: () => layout?.visualOrder ?? order,
    estimateTrip,
    interchange: {},
    escapeHtml,
    dirLabels: () => ({ UP: dirLabel("UP"), DOWN: dirLabel("DOWN") }),
    primaryDest: (dir) => lineConfig?.directions?.[dir]?.primaryDest ?? (dir === "UP" ? "TUM" : "WKS"),
    termini: (code) => lineConfig?.termini?.[code] ?? null,
    lineColor: () => lineConfig?.meta?.color ?? null,
    lineConfig: () => lineConfig,
    lineCode: () => currentLine,
    racActive: () => state.racActive,
    interchangeFor: (code) => interchangesFor(code, currentLine),
  })
  if (els.wx) {
    weather = createWeather(t)
    weather.attach(els.wx)
    weather.start()
  }
  wireControls()

  const params = new URLSearchParams(location.search)
  const validCodes = lineEntries().map((item) => item.code)
  const initialLine = resolveLineCode(validCodes, indexJson?.defaultLine ?? "TML", {
    search: location.search,
    hash: location.hash,
    saved: readPref(LINE_KEY),
  })
  const replayUrl = params.get("replay")
  await switchLine(initialLine, { updateUrl: false, replayUrl, savePref: false })

  requestAnimationFrame(loop)
  setInterval(() => { if (!document.hidden) paintClock() }, 250)
  setInterval(() => { if (!document.hidden && !state.replayMode) render() }, 1000)
}

async function loadLineConfig(code) {
  if (lineConfigCache.has(code)) return lineConfigCache.get(code)
  const entry = lineEntry(code)
  if (!entry) throw new Error(`Unknown line: ${code}`)
  const cfg = await fetchJson(entry.file)
  lineConfigCache.set(code, cfg)
  return cfg
}

async function loadTmlTrack() {
  if (tmlTrackCache !== null) return tmlTrackCache
  tmlTrackCache = await fetchJson("data/tml-track.json").catch(() => null)
  return tmlTrackCache
}

function resetLineState() {
  clearTimeout(refreshTimer)
  refreshTimer = 0
  inFlight = null
  failStreak = 0
  clearTimeout(flashTimer)
  flashTimer = 0
  state.runs = []
  state.data = null
  state.loadedAtMs = 0
  state.stationCount = 0
  state.crashed = false
  state.owners = null
  state.measured = {}
  state.pickId = null
  state.pickGoneAt = 0
  state.racActive = false
  state.blackout = false
  state.blackoutCount = 0
  state.nonOptionalCount = 0
  state.replayMode = false
  state.replayNowMs = 0
  replayRecords = null
  replayNotice = null
  edgeTracker?.clear()
  tracker?.clear()
  card?.close()
  syncOpenRow(null)
  trainNodes = new Map()
  shortTags = new Map()
  alertHtml = null
  els.alert.dataset.show = "0"
  els.alert.innerHTML = ""
  els.pickBar.hidden = true
  els.pickBar.replaceChildren()
  delete els.pickBar.dataset.html
  els.svg.replaceChildren()
}

async function switchLine(code, { updateUrl = true, replayUrl = null, savePref = true } = {}) {
  const target = String(code ?? "").toUpperCase()
  const entry = lineEntry(target)
  if (!entry) return
  const gen = ++switchGen
  switchAbort?.abort()
  switchAbort = new AbortController()
  const { signal } = switchAbort

  resetLineState()
  currentLine = target
  if (savePref) writePref(LINE_KEY, target)
  paintLineBar()
  const activePill = els.lineBar?.querySelector(`.line-pill[data-line="${CSS.escape(target)}"]`)
  activePill?.scrollIntoView?.({ behavior: "smooth", inline: "center", block: "nearest" })

  if (updateUrl && typeof history?.replaceState === "function") {
    const url = new URL(location.href)
    url.searchParams.set("line", target)
    if (!replayUrl) url.searchParams.delete("replay")
    url.hash = ""
    history.replaceState(null, "", `${url.pathname}${url.search}`)
  }

  setStatus("loading")
  let netJson
  let track = null
  try {
    ;[netJson, track] = await Promise.all([
      loadLineConfig(target),
      target === "TML" ? loadTmlTrack() : Promise.resolve(null),
    ])
  } catch (error) {
    if (gen !== switchGen) return
    console.error("line load failed", error)
    state.crashed = true
    setStatus("error")
    paintClock()
    return
  }
  if (gen !== switchGen || signal.aborted) return

  lineConfig = netJson
  network = createNetwork(netJson)
  model = createModel(netJson, track)
  try {
    model.importLearned(JSON.parse(readPref(learnKeyFor(target)) ?? "null"))
  } catch {
    // A corrupt saved calibration is simply ignored; it relearns in minutes.
  }
  edgeTracker = createEdgeTracker(model)
  tracker = createTracker(model)
  order = model.order
  setHopModel((from, to) => model.arrivalGapMinutes(from, to))
  feed = makeFeed(signal)
  layout = computeLineLayout(lineConfig, model, { racActive: false })

  applyLinePalette()
  applyStrings()
  populateStationJump()
  buildDiagram()
  render()

  if (replayUrl) {
    state.replayMode = true
    await startReplay(replayUrl, gen)
  } else {
    await refresh(true, gen)
  }
}

function makeFeed(signal) {
  const fetchImpl = feedProxy ? createProxyFetch({ proxyUrl: feedProxy }) : undefined
  return createFeed(network, {
    readSchedule,
    readNotice,
    estimateTrains,
    lang: LANG,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(signal ? { signal } : {}),
  })
}

async function fetchJson(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  return response.json()
}

let allStationsInfo = null
let allStationsInfoPromise = null

function loadStationsInfo() {
  stationsInfoPromise ??= fetchJson("data/tml-stations-info.json").catch(() => null)
  return stationsInfoPromise
}

function loadAllStationsInfo() {
  allStationsInfoPromise ??= fetchJson("data/stations-info.json").catch(() => null)
  return allStationsInfoPromise
}

const LANDMARK_CAT_MAP = {
  sc: "shopping_centre",
  ho: "hotel",
  cr: "culture_recreation",
  gp: "government_public",
  hc: "hospital_clinic",
  ed: "education",
  re: "residential",
  b: "building",
  t: "transport",
  s: "site",
  r: "street",
  o: "other",
}

function expandAllLineInfo(code) {
  const raw = allStationsInfo?.stations?.[code]
  if (!raw) return null
  const catalog = allStationsInfo.catalog ?? {}
  const facilities = (raw.facilities ?? []).map(([k, exitsZh]) => {
    const meta = catalog[k] ?? { g: k.slice(0, 2), cat: k.slice(0, 2), zh: k }
    return { k, g: meta.g, cat: meta.cat, zh: meta.zh, exitsZh: exitsZh ?? null }
  })
  const exits = (raw.exits ?? []).map((ex) => {
    if (!Array.isArray(ex.landmarks) || !ex.landmarks.length) return ex
    const isMtrMap = ex.lmSrc === "mtr-map"
    const landmarks = ex.landmarks.map((lm) => {
      if (!Array.isArray(lm)) return lm
      const [n, c, third, en] = lm
      const cat = LANDMARK_CAT_MAP[c] ?? c
      if (isMtrMap) {
        return en ? { n, c: cat, grid: third || null, en } : { n, c: cat, grid: third || null }
      }
      return en ? { n, c: cat, m: third, en } : { n, c: cat, m: third }
    })
    return { ...ex, landmarks }
  })
  return {
    id: raw.id ?? null,
    links: raw.links ?? null,
    facilities,
    paidAreaLift: Boolean(raw.paidAreaLift),
    exits,
    lightRail: raw.lightRail ?? [],
    mtrBus: raw.mtrBus ?? [],
    mapVer: raw.mapVer ?? null,
    streets: raw.streets ?? [],
    levels: raw.levels ?? [],
    mapPlatforms: raw.mapPlatforms ?? [],
    amenities: raw.amenities ?? [],
    connected: raw.connected ?? [],
  }
}

function boardsByStation() {
  const map = new Map()
  for (const board of state.data?.boards ?? []) map.set(board.station, board)
  return map
}

function cardPayload(code) {
  const board = boardsByStation().get(code)
  const now = viewNow()
  const platforms = allStationsInfo?.stations?.[code]?.platforms?.[currentLine] ?? null
  if (currentLine === "TML") {
    return {
      info: stationsInfo?.stations?.[code] ?? expandAllLineInfo(code),
      meta: stationsInfo?.meta ?? allStationsInfo?.meta ?? null,
      fares: stationsInfo?.fares ?? allStationsInfo?.fares?.TML ?? null,
      platforms,
      up: boardTrains(board, "UP", now),
      down: boardTrains(board, "DOWN", now),
    }
  }
  return {
    info: expandAllLineInfo(code),
    meta: allStationsInfo?.meta ?? null,
    fares: allStationsInfo?.fares?.[currentLine] ?? null,
    platforms,
    up: boardTrains(board, "UP", now),
    down: boardTrains(board, "DOWN", now),
  }
}

async function openStationCard(code) {
  if (!card || !code) return
  syncOpenRow(code)
  card.open(code, cardPayload(code))
  const needTml = currentLine === "TML" && stationsInfo === null
  const needAll = allStationsInfo === null
  if (needTml || needAll) {
    const gen = switchGen
    const [tmlRes, allRes] = await Promise.all([
      needTml ? loadStationsInfo() : Promise.resolve(stationsInfo),
      needAll ? loadAllStationsInfo() : Promise.resolve(allStationsInfo),
    ])
    if (needTml) stationsInfo = tmlRes
    if (needAll) allStationsInfo = allRes
    if (gen === switchGen && card.isOpen() && card.code() === code) card.open(code, cardPayload(code))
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

/* --------------------------------------------------------------- refresh */

const RETRY_MS = [5_000, 10_000, 20_000, 30_000]
const STALE_AFTER_MS = 45_000
let refreshTimer = 0
let inFlight = null
let failStreak = 0

function scheduleRefresh(delay, gen = switchGen) {
  if (state.replayMode || gen !== switchGen) return
  clearTimeout(refreshTimer)
  state.nextRefreshAt = Date.now() + delay
  refreshTimer = setTimeout(() => refresh(false, gen), delay)
}

function refresh(first, gen = switchGen) {
  if (state.replayMode || gen !== switchGen) return Promise.resolve()
  if (inFlight) return inFlight
  const task = runRefresh(first, gen).finally(() => {
    if (gen !== switchGen) return
    inFlight = null
    if (state.status === "ok" || state.status === "blackout") {
      failStreak = 0
      scheduleRefresh(REFRESH_EVERY_MS, gen)
    } else {
      scheduleRefresh(RETRY_MS[Math.min(failStreak, RETRY_MS.length - 1)], gen)
      failStreak += 1
    }
  })
  inFlight = task
  return task
}

function computeRacActive(snapshot, runs) {
  if (!network?.isOptional?.("RAC")) return false
  for (const b of snapshot?.boards ?? []) {
    if (b.station === "RAC" && (b.trains?.length ?? 0) > 0) return true
  }
  for (const o of snapshot?.observations ?? []) {
    if (o.station === "RAC" || o.viaRacecourse) return true
  }
  for (const r of runs ?? []) {
    if (r.viaRacecourse || r.pos?.from === "RAC" || r.pos?.to === "RAC") return true
  }
  return false
}

function maybeToggleRac(snapshot, runs) {
  const nextRac = computeRacActive(snapshot, runs)
  if (nextRac === state.racActive) return
  state.racActive = nextRac
  layout = computeLineLayout(lineConfig, model, { racActive: nextRac })
  populateStationJump()
  buildDiagram()
}

async function runRefresh(first, gen = switchGen) {
  if (first) setStatus("loading")
  const at = Date.now()
  const activeFeed = feed
  const activeSignal = switchAbort?.signal
  try {
    await activeFeed.refresh(at, undefined, activeSignal)
    if (gen !== switchGen || activeSignal?.aborted) return
    const snapshot = activeFeed.snapshot(at)
    state.crashed = false
    state.blackoutCount = snapshot.blackoutCount ?? 0
    state.nonOptionalCount = snapshot.nonOptionalCount ?? 0
    state.blackout = state.nonOptionalCount > 0 && state.blackoutCount > state.nonOptionalCount / 2

    if (activeFeed.notice) {
      edgeTracker?.clear()
      tracker?.clear()
      state.runs = []
      setStatus("notice")
      render()
      emitSnapshotEvent()
      return
    }
    if (!snapshot.ok) {
      if (state.blackout) {
        edgeTracker?.clear()
        tracker?.clear()
        state.runs = []
        setStatus("blackout")
        render()
        syncTrains()
        emitSnapshotEvent()
        return
      }
      setStatus(state.data ? "stale" : "error")
      render()
      emitSnapshotEvent()
      return
    }
    state.data = snapshot
    state.loadedAtMs = activeFeed.newestAt || Date.now()
    state.stationCount = activeFeed.stationCount
    placeTrains(snapshot, Date.now())
    state.runs = tracker.frame(Date.now(), state.pickId)
    maybeToggleRac(snapshot, state.runs)
    setStatus(state.blackout ? "blackout" : Date.now() - state.loadedAtMs > STALE_AFTER_MS ? "stale" : "ok")
    render()
    syncTrains()
    emitSnapshotEvent()
  } catch (error) {
    if (gen !== switchGen || activeSignal?.aborted) return
    console.warn("refresh failed", error)
    state.crashed = true
    setStatus(activeFeed?.notice ? "notice" : state.data ? "stale" : "error")
  }
}

/* ---------------------------------------------------------------- replay */

function normalizeReplayRecord(rec) {
  const rawAt = rec.recordedAt ?? rec.passCompletedAt ?? rec.passStartedAt
  const at = typeof rawAt === "number" ? rawAt : Date.parse(rawAt ?? "")
  if (!Number.isFinite(at)) return null
  const boards = []
  const observations = []
  let notice = null
  let blackoutCount = 0
  let nonOptionalCount = 0
  const line = String(rec.line ?? currentLine).toUpperCase()
  const entries = Object.entries(rec.boards ?? {})
  for (const [sta, b] of entries) {
    const isOpt = Boolean(network?.isOptional?.(sta))
    if (!isOpt) nonOptionalCount += 1
    if (!b || typeof b !== "object") continue
    if (b.curr_time === "-" || b.curr_time === "") {
      if (!isOpt) blackoutCount += 1
      continue
    }
    const payload = {
      status: b.status ?? (b.ok === false ? 0 : 1),
      message: b.message ?? (b.ok === false ? "The contents are empty!" : "successful"),
      url: b.url ?? "",
      curr_time: b.curr_time,
      sys_time: b.sys_time,
      isdelay: b.isdelay,
      data: { [`${line}-${sta}`]: b },
    }
    const parsed = readSchedule(payload, line, sta)
    if (parsed) {
      boards.push(parsed.board)
      observations.push(...parsed.observations)
    } else {
      const posted = readNotice(payload)
      if (posted && !notice) notice = posted
    }
  }
  return { at, boards, observations, notice, blackoutCount, nonOptionalCount }
}

function applyReplayStep(idx) {
  if (!replayRecords?.length) return null
  const clamped = Math.max(0, Math.min(replayRecords.length - 1, idx))
  const rec = replayRecords[clamped]
  state.replayNowMs = rec.at
  state.loadedAtMs = rec.at
  state.stationCount = rec.boards.length
  state.blackoutCount = rec.blackoutCount
  state.nonOptionalCount = rec.nonOptionalCount
  state.blackout = rec.nonOptionalCount > 0 && rec.blackoutCount > rec.nonOptionalCount / 2
  replayNotice = rec.notice
  const snapshot = { ok: rec.boards.length > 0, observedAt: new Date(rec.at).toISOString(), boards: rec.boards, observations: rec.observations }
  if (rec.notice) {
    edgeTracker?.clear()
    tracker?.clear()
    state.runs = []
    setStatus("notice")
  } else if (state.blackout && rec.boards.length === 0) {
    edgeTracker?.clear()
    tracker?.clear()
    state.runs = []
    setStatus("blackout")
  } else {
    state.data = snapshot
    placeTrains(snapshot, rec.at)
    state.runs = tracker.frame(rec.at, state.pickId)
    maybeToggleRac(snapshot, state.runs)
    setStatus(state.blackout ? "blackout" : "ok")
  }
  render()
  syncTrains()
  emitSnapshotEvent()
  return window.__mtrReplay.state()
}

async function startReplay(url, gen) {
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`replay HTTP ${res.status}`)
    let text
    if (url.endsWith(".gz") && typeof DecompressionStream === "function") {
      const ds = new DecompressionStream("gzip")
      text = await new Response(res.body.pipeThrough(ds)).text()
    } else {
      text = await res.text()
    }
    if (gen !== switchGen) return
    replayRecords = text.trim().split("\n").filter(Boolean).map((line) => normalizeReplayRecord(JSON.parse(line))).filter(Boolean)
    window.__mtrReplay = {
      count: replayRecords.length,
      step: (idx) => applyReplayStep(idx),
      runTo: (idx) => {
        edgeTracker?.clear()
        tracker?.clear()
        state.measured = {}
        state.racActive = false
        layout = computeLineLayout(lineConfig, model, { racActive: false })
        populateStationJump()
        buildDiagram()
        const end = Math.max(0, Math.min(replayRecords.length - 1, idx))
        for (let i = 0; i <= end; i += 1) applyReplayStep(i)
        return window.__mtrReplay.state()
      },
      state: () => ({
        line: currentLine,
        racActive: state.racActive,
        blackout: state.blackout,
        blackoutCount: state.blackoutCount,
        nonOptionalCount: state.nonOptionalCount,
        runs: state.runs.length,
        rowCount: els.svg.querySelectorAll(".dg-row").length,
        alert: els.alert.textContent,
      }),
    }
    if (replayRecords.length > 0) applyReplayStep(0)
  } catch (error) {
    if (gen !== switchGen) return
    console.warn("replay failed", error)
    state.crashed = true
    setStatus("error")
    render()
  }
}

/* ---------------------------------------------------------------- trains */

function placeTrains(snapshot, now) {
  const rawObs = snapshot.observations ?? []
  const readings = []
  for (const o of rawObs) {
    const dir = o.dir || model.dirOf?.(o.station, o.dest)
    if (dir !== "UP" && dir !== "DOWN") continue
    if (o.station === o.dest) continue
    readings.push({ station: o.station, dir, dueAt: o.dueAt, ttnt: o.ttnt })
  }
  const fresh = measuredHeadways(readings)
  for (const dir of ["UP", "DOWN"]) {
    state.measured[dir] = smoothHeadway(state.measured[dir], fresh[dir])
  }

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

  if (fallback.length && !state.replayMode) {
    model.learn(fallback)
    writePref(learnKeyFor(currentLine), JSON.stringify(model.exportLearned()))
  }
  state.owners = ownReadings(snapshot.boards ?? [], tracker.runs, now)
}

/* ----------------------------------------------------------------- status */

function setStatus(kind) {
  state.status = kind
  els.pulse.dataset.state = kind === "ok" ? "live" : kind === "stale" ? "loading" : (kind === "notice" || kind === "blackout") ? "error" : kind
}

function buildCommitMarkup() {
  if (!/^[0-9a-f]{7,40}$/i.test(BUILD.commit)) return "dev"
  return `<a href="https://github.com/iceninye/mtr-traffic/commit/${BUILD.commit}" title="${BUILD.commit}">${BUILD.commit.slice(0, 7)}</a>`
}

function applyStrings() {
  const s = t()
  const tcName = lineConfig?.meta?.tc ?? "屯馬綫"
  const enName = lineConfig?.meta?.en ?? "Tuen Ma Line"
  const totalSt = network?.stationCount ?? order.length ?? 27
  els.title.textContent = currentLine === "TML" ? s.title : s.lineTitle(tcName)
  els.sub.textContent = currentLine === "TML" ? s.sub : s.lineSub(enName)
  document.title = `${els.title.textContent} · ${enName} Live`
  els.svg.setAttribute("aria-label", s.lineSvgLabel(tcName, totalSt))
  const upText = dirLabel("UP")
  const dnText = dirLabel("DOWN")
  const colLabel = (text) => ([...text].length > 6 ? text.replace(/^往/u, "") : text)
  els.colLegend.innerHTML =
    `<span class="lg-tracks"><i class="tri up" aria-hidden="true"></i><i class="tri down" aria-hidden="true"></i></span>` +
    `<span class="lg-col up" title="${escapeHtml(upText)}">${escapeHtml(colLabel(upText))}</span>` +
    `<span class="lg-col down" title="${escapeHtml(dnText)}">${escapeHtml(colLabel(dnText))}</span>`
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

function failureReason(s) {
  if (state.crashed) return s.feedWhy.app
  const why = feed?.problem
  return why ? (s.feedWhy[why] ?? why) : ""
}

function hkWeekday(ms) {
  return new Date(ms + 8 * 3_600_000).getUTCDay()
}

function lineHeadway() {
  const values = [state.measured?.UP, state.measured?.DOWN].filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b)
  if (!values.length) return null
  if (values.length === 1) return values[0]
  if (values[0] <= BUSY_HEADWAY_MIN * 60 && values[1] - values[0] > 90) return values[0]
  return (values[0] + values[1]) / 2
}

function paintClock() {
  const s = t()
  const now = viewNow()
  els.clock.querySelector("b").textContent = new Date(now).toLocaleTimeString("en-GB", { timeZone: "Asia/Hong_Kong", hour12: false })
  let up = 0
  let down = 0
  for (const run of state.runs) run.dir === "UP" ? (up += 1) : (down += 1)
  const totalSt = network?.stationCount ?? 27
  const counts = state.data ? [s.trainsDir(up, down), s.stations(state.stationCount, totalSt)] : []
  const age = Math.max(0, Math.round((now - state.loadedAtMs) / 1000))
  const retryIn = Math.max(0, Math.ceil(((state.nextRefreshAt ?? now) - now) / 1000))
  const offline = typeof navigator !== "undefined" && navigator.onLine === false
  if (!state.replayMode && state.status === "ok" && age * 1000 > STALE_AFTER_MS) setStatus("stale")
  els.statusText.textContent = state.status === "loading"
    ? s.loading
    : state.status === "notice"
      ? s.mtrPaused(retryIn)
      : state.status === "blackout"
        ? s.blackoutBanner
        : state.status === "error"
          ? (offline ? s.offline : s.feedDown(retryIn, failureReason(s)))
          : state.status === "stale"
            ? (offline ? s.offline : s.stale(age, retryIn))
            : s.updated(age)
  els.statusCounts.textContent = counts.join(" · ")
  paintPeriod(now, s)
  weather?.paint(Date.now())
}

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

function applyStationColors() {
  const dark = effectiveTheme() === "dark"
  const fallbackBg = lineConfig?.meta?.color ?? "#9a3b26"
  for (const group of els.svg.querySelectorAll(".dg-row")) {
    const color = stationColor(group.dataset.code)
    group.style.setProperty("--sc", capsuleColor(color ? color.bg : fallbackBg, dark))
  }
}

function tunnelName(a, b) {
  for (const tun of lineConfig?.tunnels ?? []) {
    if ((tun.from === a && tun.to === b) || (tun.from === b && tun.to === a)) return tun.name
  }
  return ""
}

function buildDiagram() {
  if (!model || !network || !layout) return
  const measured = els.svg.getBoundingClientRect().width
  if (measured === 0) return
  const s = t()
  const width = Math.max(300, Math.round(measured))
  stationY = layout.stationY
  const height = layout.height
  els.svg.setAttribute("viewBox", `0 0 ${width} ${height}`)
  els.svg.setAttribute("height", String(height))
  els.svg.replaceChildren()
  shortTags = new Map()

  const dnColX = width - 4 - COL_W
  const upColX = dnColX - COL_GAP - COL_W

  const defs = make("defs")
  const filter = make("filter", { id: "dg-glow", filterUnits: "userSpaceOnUse", x: -60, y: -60, width: width + 120, height: height + 120 })
  filter.append(make("feGaussianBlur", { stdDeviation: 4 }))
  defs.append(filter)
  els.svg.append(defs)

  const base = make("g")
  base.append(
    make("rect", { x: upColX, y: 6, width: COL_W, height: height - 12, rx: 8, class: "dg-col up" }),
    make("rect", { x: dnColX, y: 6, width: COL_W, height: height - 12, rx: 8, class: "dg-col down" }),
  )

  // Hop distance and tunnel annotations (kept clear of branch capsules and row bands).
  for (const edge of layout.edges) {
    if (edge.isBranch) continue
    const y0 = stationY.get(edge.from)
    const y1 = stationY.get(edge.to)
    if (y0 == null || y1 == null) continue
    const crossedBranch = layout.rows.find((r) => r.isBranch && r.y > y0 && r.y < y1)
    const mid = crossedBranch ? (crossedBranch.y + y1) / 2 : (y0 + y1) / 2
    const labelX = crossedBranch || layout.besideSet.has(edge.from) || layout.besideSet.has(edge.to) ? 126 : 84
    if (Math.abs(y1 - y0) >= 48 && !(layout.parallelSet.size > 0 && layout.besideSet.has(edge.to))) {
      const tName = tunnelName(edge.from, edge.to)
      const hopY = tName ? mid - 7 : mid
      base.append(make("text", { x: labelX, y: hopY, class: "dg-hop" }, s.hopLabel(edge.km)))
      if (tName) base.append(make("text", { x: labelX, y: mid + 8, class: "dg-tunnel-label" }, tName))
    } else if (tunnelName(edge.from, edge.to)) {
      base.append(make("text", { x: labelX, y: mid, class: "dg-tunnel-label" }, tunnelName(edge.from, edge.to)))
    }
  }

  // Track casings and coloured tracks (straight + curved Bezier branches/parallel).
  for (const dir of ["up", "down"]) {
    const dirKey = dir === "up" ? "UP" : "DOWN"
    for (const edge of layout.edges) {
      const d = edge.paths[dirKey]
      base.append(
        make("path", { d, class: "dg-track-casing" }),
        make("path", { d, class: `dg-track ${dir}` }),
      )
    }
  }

  // Direction chevrons along vertical trunk segments.
  for (const edge of layout.edges) {
    if (edge.kind !== "trunk") continue
    const y0 = stationY.get(edge.from)
    const y1 = stationY.get(edge.to)
    const dy = y1 - y0
    if (dy < 80) continue
    const steps = Math.max(1, Math.floor(dy / 180))
    for (let k = 1; k <= steps; k += 1) {
      const cy = y0 + (dy * k) / (steps + 1)
      base.append(
        make("path", { d: `M${TRACK_UP_X - 4} ${cy + 3} L${TRACK_UP_X} ${cy - 2} L${TRACK_UP_X + 4} ${cy + 3}`, class: "dg-chev" }),
        make("path", { d: `M${TRACK_DN_X - 4} ${cy - 3} L${TRACK_DN_X} ${cy + 2} L${TRACK_DN_X + 4} ${cy - 3}`, class: "dg-chev" }),
      )
    }
  }

  const rows = make("g")
  const pendingBadges = []
  for (const row of layout.rows) {
    const { code, y, capsuleX, capsuleW, nameX, hasParallelBeside } = row
    const group = make("g", {
      class: "dg-row",
      "data-code": code,
      tabindex: "0",
      role: "button",
      "aria-label": s.cardRowLabel(network.name(code, LANG), network.name(code, "en")),
    })
    group.append(make("rect", { x: 0, y: y - 22, width, height: 44, rx: 8, class: "dg-row-bg" }))
    if (hasParallelBeside) {
      group.append(make("line", { x1: capsuleX + capsuleW + 2, y1: y, x2: nameX - 6, y2: y, class: "dg-branch-guide" }))
    }
    group.append(make("rect", { x: capsuleX, y: y - 7, width: capsuleW, height: 14, rx: 7, class: "dg-station" }))

    const primary = network.name(code, LANG)
    const secondary = network.name(code, "en")
    const nameNode = make("text", { x: nameX, y: y - 6, class: "dg-name" }, primary)
    const enNode = make("text", { x: nameX, y: y + 13, class: "dg-name-2" }, secondary)
    group.append(nameNode, enNode)

    group.append(
      make("text", { x: upColX + COL_W / 2, y: y + 1, class: "dg-ttnt" }),
      make("text", { x: dnColX + COL_W / 2, y: y + 1, class: "dg-ttnt" }),
      make("text", { x: upColX + COL_W / 2, y: y + 15, class: "dg-short-tag" }),
      make("text", { x: dnColX + COL_W / 2, y: y + 15, class: "dg-short-tag" }),
    )
    shortTags.set(code, [...group.querySelectorAll(".dg-short-tag")])
    rows.append(group)
    pendingBadges.push({ group, row, nameNode, enNode, nameX, y })
  }

  els.svg.append(base, rows, make("g", { id: "train-layer" }))

  // First shrink long names or hop labels against each element's own x coordinate.
  for (const node of els.svg.querySelectorAll(".dg-name, .dg-name-2, .dg-hop, .dg-tunnel-label")) {
    const startX = Number(node.getAttribute("x") ?? 84)
    const room = Math.max(24, upColX - 8 - startX)
    const textWidth = node.getComputedTextLength()
    if (textWidth > room) {
      const size = parseFloat(getComputedStyle(node).fontSize)
      node.style.fontSize = `${Math.max(8.5, Math.floor(size * (room / textWidth) * 10) / 10)}px`
      if (node.getComputedTextLength() > room) node.setAttribute("textLength", String(room))
      if (node.getComputedTextLength() > room) node.setAttribute("lengthAdjust", "spacingAndGlyphs")
    }
  }

  // Place single-platform badges, interchange pills, and dotted guides using
  // exact measured SVG text widths so nothing ever overlaps.
  const maxTagX = upColX - 6
  for (const { group, row, nameNode, enNode, nameX, y } of pendingBadges) {
    const { code } = row
    const tagY = y - 6
    const nameW = Math.ceil(nameNode.getComputedTextLength())
    const enW = Math.ceil(enNode.getComputedTextLength())
    let tagCursor = nameX + nameW + 6

    if (lineConfig?.termini?.[code]?.platforms === 1) {
      const pLabel = s.singlePlatform
      const pw = 38
      if (tagCursor + pw <= maxTagX) {
        group.append(
          make("rect", { x: tagCursor, y: tagY - 7.5, width: pw, height: 15, rx: 4, class: "dg-plat-badge" }),
          make("text", { x: tagCursor + pw / 2, y: tagY + 0.5, class: "dg-plat-badge-text" }, pLabel),
        )
        tagCursor += pw + 4
      }
    }

    const xfers = interchangesFor(code, currentLine)
    const useCompact = xfers.length >= 2 || row.isBranch || row.hasParallelBeside
    for (const [line, color] of xfers) {
      const label = (useCompact ? LINE_COMPACT[line] : LINE_SHORT[line]) ?? line
      const pillW = [...label].length <= 2 ? 26 : [...label].length === 3 ? 34 : 40
      if (tagCursor + pillW > maxTagX) break
      const tagInk = contrastRatio(color, "#ffffff") >= 4.5 ? "#ffffff" : "#16202c"
      group.append(
        make("rect", { x: tagCursor, y: tagY - 7.5, width: pillW, height: 15, rx: 4, fill: color, class: "dg-xfer" }),
        make("text", { x: tagCursor + pillW / 2, y: tagY + 0.5, fill: tagInk, class: "dg-xfer-text" }, label),
      )
      tagCursor += pillW + 3
    }

    const guideStart = Math.max(tagCursor + 6, nameX + enW + 8)
    const guideEnd = upColX - 8
    if (guideEnd - guideStart >= 16) {
      group.append(make("line", { x1: guideStart, y1: y, x2: guideEnd, y2: y, class: "dg-row-guide" }))
    }
  }

  trainNodes = new Map()
  applyStationColors()
  syncOpenRow(card?.code() ?? null)
  render()
  syncTrains()
}

function approxWidth(text, perChar) {
  return [...text].length * perChar
}

const ARRIVAL_STOP_MS = 30_000
const FRESH_READ_MS = 30_000
function hasLeft(train, now, readAt) {
  if (train.ttnt > 0 || !Number.isFinite(train.dueAt)) return false
  if (Number.isFinite(readAt) && now - readAt <= FRESH_READ_MS) return false
  return now > train.dueAt + (train.timeType === "D" || train.source === "+" ? 0 : ARRIVAL_STOP_MS)
}

function agedTrain(train, now) {
  if (!(train.ttnt > 0) || !Number.isFinite(train.dueAt)) return train
  const left = Math.max(0, Math.ceil((train.dueAt - now) / 60_000))
  return left < train.ttnt ? { ...train, ttnt: left } : train
}

const LEAVE_KM = 0.005
function dotLeft(raw, train, station) {
  if (train.ttnt > 0) return false
  const id = state.owners?.get(raw)
  const run = id ? state.runs.find((item) => item.id === id) : null
  if (!run || !Number.isFinite(run.km)) return false
  const at = model.km(station)
  if (at == null) return false
  const sign = model.dirSign ? model.dirSign(run.dir) : (run.dir === "DOWN" ? 1 : -1)
  return sign > 0 ? run.km > at + LEAVE_KM : run.km < at - LEAVE_KM
}

function boardTrains(board, dir, now = viewNow()) {
  if (!board) return []
  return (board.trains ?? [])
    .map((raw) => [raw, agedTrain(raw, now)])
    .filter(([raw, train]) => {
      if (hasLeft(train, now, board.observedAt) || dotLeft(raw, train, board.station)) return false
      if (train.dest === board.station) return false
      if (train.dir === "UP" || train.dir === "DOWN") return train.dir === dir
      return model.dirOf ? model.dirOf(board.station, train.dest) === dir : (dir === "DOWN" ? model.km(train.dest) > model.km(board.station) : model.km(train.dest) < model.km(board.station))
    })
    .map(([, train]) => train)
}

/* ------------------------------------------------------- one train picked */

function pickedRun() {
  if (!state.pickId) return null
  return state.runs.find((run) => run.id === state.pickId) ?? null
}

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

function paintCell(node, text, tone) {
  if (node.textContent !== text) node.textContent = text
  if (node.dataset.tone !== tone) node.dataset.tone = tone
}

function pickRows(run, sched) {
  const own = new Map()
  const next = new Map()
  for (const row of sched.leg) own.set(row.code, row)
  for (const row of sched.return ?? []) next.set(row.code, row)
  if (run.dir === "DOWN") return [next, own]
  return [own, next]
}

function renderPickBar(run, sched, now) {
  const s = t()
  if (!run) {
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
  const sep = '<span class="pk-sep" aria-hidden="true">·</span>'
  const html = `${parts.slice(0, 5).join(sep)}${parts[5]}`
  if (els.pickBar.dataset.html !== html) {
    els.pickBar.dataset.html = html
    els.pickBar.innerHTML = html
  }
  els.pickBar.hidden = false
  els.pickBar.setAttribute("aria-live", "polite")
}

function clearPick(gone) {
  if (!state.pickId) return
  state.pickId = null
  tracker?.setPickId(null)
  if (gone) state.pickGoneAt = viewNow()
  render()
}

function setPick(id) {
  state.pickId = state.pickId === id ? null : id
  tracker?.setPickId(state.pickId)
  state.pickGoneAt = 0
  render()
}

function isDirectionTerminus(code, dir) {
  return lineConfig?.termini?.[code]?.inDir === dir
}

function render() {
  if (!network || !model) return
  const s = t()
  const now = viewNow()
  const boards = boardsByStation()
  const run = pickedRun()
  if (state.pickId && !run) clearPick(true)
  const sched = run ? buildSchedule(run, schedContext(now)) : null
  const [upRows, dnRows] = run ? pickRows(run, sched) : [null, null]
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
    if (board?.message && hasServiceNotice(board.message)) notices.add(board.message)
    if (run) {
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
    for (const [node, tagNode, dir] of [[upNode, tagUp, "UP"], [dnNode, tagDn, "DOWN"]]) {
      if (isDirectionTerminus(code, dir)) {
        node.textContent = s.terminus
        node.dataset.tone = "none"
        if (tagNode?.textContent) tagNode.textContent = ""
        continue
      }
      const list = boardTrains(board, dir, now)
      const ordered = sortByDue(list)
      for (const train of ordered) if (train.delay === true) delayed += 1
      const shown = ordered.slice(0, MAX_TTNT).map((train) => (train.ttnt <= 0 ? s.due : String(train.ttnt)))
      node.textContent = shown.length ? shown.join("\u2002") : "—"
      const first = ordered[0]
      node.dataset.tone = !first ? "none" : first.ttnt <= 0 ? "now" : first.ttnt <= 3 ? "soon" : "far"
      if (tagNode) {
        let subTag = ""
        if (first?.plat && first.plat.includes("/")) {
          subTag = s.platTag(first.plat)
        } else if (first?.dest && first.dest !== (lineConfig?.directions?.[dir]?.primaryDest ?? "")) {
          subTag = `往${network.name(first.dest, LANG)}`
        }
        if (tagNode.textContent !== subTag) tagNode.textContent = subTag
      }
    }
  }

  if (card?.isOpen()) card.update(cardPayload(card.code()))

  const posted = state.replayMode ? replayNotice : feed?.notice
  if (posted) {
    const more = posted.url ? ` <a href="${escapeHtml(posted.url)}" target="_blank" rel="noopener">${s.noticeMore}</a>` : ""
    showAlert(`<b>${s.mtrNotice}</b> ${escapeHtml(posted.message || s.mtrNoticeNone)}${more}`)
  } else if (state.blackout) {
    showAlert(`<b>${s.blackoutBanner}</b>`)
  } else if (notices.size > 0) {
    showAlert(`<b>${s.notice}</b> ${[...notices].map(escapeHtml).join(" · ")}`)
  } else if (delayed > 0) {
    showAlert(`<b>${s.delayNote}</b>`)
  } else {
    showAlert("")
  }
  paintClock()
}

let alertHtml = null
function showAlert(html) {
  if (html === alertHtml) return
  alertHtml = html
  els.alert.dataset.show = html ? "1" : "0"
  els.alert.innerHTML = html
}

/* ------------------------------------------------------------- animation */

function isShortTrip(run) {
  return model?.isTerminus ? !model.isTerminus(run.dest) : (run.dest !== "TUM" && run.dest !== "WKS")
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

function trainRawPoint(run) {
  const dir = run.dir
  const p = run.pos ?? {}
  if (p.phase === "run" && p.from && p.to && p.from !== p.to) {
    const kA = model.km(p.from)
    const kB = model.km(p.to)
    if (kA != null && kB != null && kB !== kA) {
      const sign = kB > kA ? 1 : -1
      const f = Math.min(1, Math.max(0, ((run.km - kA) * sign) / Math.abs(kB - kA)))
      return { ...layout.edgePoint(p.from, p.to, dir, f), branch: layout.isBranchEdge(p.from, p.to) }
    }
  }
  const st = p.from ?? p.to
  const y = layout.stationY.get(st) ?? PAD_TOP
  const x = layout.stationTrackX.get(st)?.[dir] ?? (dir === "UP" ? TRACK_UP_X : TRACK_DN_X)
  return { x, y, branch: layout.branchSet.has(st) }
}

function syncTrains() {
  const layer = els.svg.querySelector("#train-layer")
  if (!layer || !layout || stationY.size === 0) return
  const seen = new Set()
  const topY = layout.rows[0]?.y ?? PAD_TOP
  const botY = layout.rows.at(-1)?.y ?? (layout.height - PAD_BOTTOM)
  const maxY = botY + 8
  const phaseRank = (it) => (it.run.pos.phase === "run" ? 0 : 1)

  for (const dir of ["UP", "DOWN"]) {
    const grouped = { trunk: [], branch: [] }
    for (const run of state.runs) {
      if (run.dir !== dir) continue
      const pt = trainRawPoint(run)
      const laneKey = pt.branch ? "branch" : "trunk"
      grouped[laneKey].push({ run, x: pt.x, y: pt.y, laneKey })
    }
    for (const laneKey of ["trunk", "branch"]) {
      const items = grouped[laneKey].sort((a, b) => {
        if (Math.abs(a.y - b.y) > 0.5) return a.y - b.y
        return dir === "UP" ? phaseRank(a) - phaseRank(b) : phaseRank(b) - phaseRank(a)
      })
      const capsules = layout.rows.filter((row) => {
        if (laneKey === "trunk") return !row.isBranch
        return row.isBranch || layout.edges.some((e) => e.isBranch && (e.from === row.code || e.to === row.code))
      })
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i]
        if (i > 0 && it.y - items[i - 1].y < TRAIN_SPACING) it.y = items[i - 1].y + TRAIN_SPACING
        const p = it.run.pos
        const isOwnStop = (code) => (p.phase === "dwell" || p.phase === "wait" || p.phase === "arrived") && (code === p.from || code === p.to)
        for (const row of capsules) {
          if (isOwnStop(row.code)) continue
          const sy = row.y
          if (sy <= topY + 1) {
            if (it.y < sy + CHIP_CLEAR) it.y = sy + CHIP_CLEAR
          } else if (sy >= botY - 1) {
            if (it.y > sy - CHIP_CLEAR) it.y = sy - CHIP_CLEAR
          } else if (it.y <= sy && it.y > sy - CHIP_CLEAR) {
            const floor = i > 0 ? items[i - 1].y + TRAIN_SPACING : -Infinity
            it.y = sy - CHIP_CLEAR >= floor ? sy - CHIP_CLEAR : sy + CHIP_CLEAR
          } else if (it.y > sy && it.y < sy + CHIP_CLEAR) {
            it.y = sy + CHIP_CLEAR
          }
        }
        // Keep vertical position on-canvas without pushing a run chip into the bottom terminus capsule.
        if (it.y > maxY) it.y = p.phase === "run" ? botY - CHIP_CLEAR : maxY
        if (p.phase === "run" && p.from && p.to && p.from !== p.to) {
          it.x = layout.edgeXForY(p.from, p.to, dir, it.y)
        }
      }
      // Second reverse pass separates chips pushed upward off a bottom terminus or maxY clamp.
      for (let i = items.length - 2; i >= 0; i -= 1) {
        const it = items[i]
        const next = items[i + 1]
        if (next.y - it.y < TRAIN_SPACING) {
          const p = it.run.pos
          if (p.phase !== "run") continue
          const isOwnStop = (code) => (p.phase === "dwell" || p.phase === "wait" || p.phase === "arrived") && (code === p.from || code === p.to)
          let target = next.y - TRAIN_SPACING
          let blocked = false
          for (let k = capsules.length - 1; k >= 0; k -= 1) {
            const row = capsules[k]
            if (isOwnStop(row.code)) continue
            if (Math.abs(target - row.y) < CHIP_CLEAR) {
              if (row.y > topY + 1) target = row.y - CHIP_CLEAR
              else { blocked = true; break }
            }
          }
          if (!blocked && target >= topY + CHIP_CLEAR) {
            it.y = target
            if (p.from && p.to && p.from !== p.to) {
              it.x = layout.edgeXForY(p.from, p.to, dir, it.y)
            }
          }
        }
      }

      for (const { run, x, y } of items) {
        seen.add(run.id)
        let node = trainNodes.get(run.id)
        if (!node) {
          node = make("g", { class: "dg-train", role: "button", tabindex: 0, "data-dir": dir, "data-id": run.id })
          node.append(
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
        node.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})`)
        node.dataset.delay = run.delay === true ? "1" : "0"
        node.dataset.short = isShortTrip(run) ? "1" : "0"
        node.dataset.phase = run.pos.phase
        node.dataset.level = String(lateLevel(run))
        node.dataset.viaRac = run.viaRacecourse ? "1" : "0"
        paintLateTag(node, run)
      }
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

function lateLevel(run) {
  return isLate(run) ? 3 : 0
}

function lateText(run) {
  return isLate(run) ? t().gapTag(run.late.sec) : ""
}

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
  if (state.replayMode || !tracker) return
  state.runs = tracker.frame(Date.now(), state.pickId)
  syncTrains()
}

/* ---------------------------------------------------- read-only snapshot */

function formatHktIso(ms) {
  if (!Number.isFinite(ms)) return null
  return `${new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19)}+08:00`
}

function buildPublicSnapshot(opts = {}) {
  const now = viewNow()
  const includeSchedule = Boolean(opts?.includeSchedule)
  const ctx = includeSchedule && model && network ? schedContext(now) : null
  let up = 0
  let down = 0
  const trains = state.runs.map((r) => {
    if (r.dir === "UP") up += 1
    else if (r.dir === "DOWN") down += 1
    const pos = r.pos ?? {}
    const out = {
      id: r.id,
      dir: r.dir,
      dest: r.dest,
      phase: pos.phase ?? null,
      km: Number.isFinite(r.km) ? Math.round(r.km * 1000) / 1000 : null,
      from: pos.from ?? null,
      to: pos.to ?? null,
      progress: Number.isFinite(pos.progress) ? Math.round(pos.progress * 1000) / 1000 : null,
      dueAt: Number.isFinite(pos.secsToNext) ? Math.round(now + pos.secsToNext * 1000) : null,
      atStation: pos.phase === "dwell" || pos.phase === "wait" || pos.phase === "arrived" ? (pos.from ?? null) : null,
      viaRacecourse: Boolean(r.viaRacecourse),
    }
    if (includeSchedule && ctx) {
      const sched = buildSchedule(r, ctx)
      out.eta = sched.leg.map((row) => ({
        station: row.code,
        at: Number.isFinite(row.at) ? Math.round(row.at) : null,
        hhmm: hhmm(row.at),
        kind: row.kind,
      }))
      out.returnLeg = {
        term: sched.term,
        shortTrip: sched.shortTrip,
        arriveTerm: Number.isFinite(sched.arriveTerm) ? Math.round(sched.arriveTerm) : null,
        arriveHhmm: hhmm(sched.arriveTerm),
        leave: Number.isFinite(sched.leave) ? Math.round(sched.leave) : null,
        leaveHhmm: hhmm(sched.leave),
        turnSec: Number.isFinite(sched.turnSec) ? Math.round(sched.turnSec) : null,
        source: sched.returnSource,
        queueAhead: sched.queueAhead ?? 0,
        queuePos: sched.queuePos ?? null,
        turnMinSec: sched.turnMinSec ?? null,
      }
    }
    return out
  })
  const hwDisplay = lineHeadway()
  const roundSec = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null)
  const boards = (state.data?.boards ?? []).map((b) => {
    const upList = sortByDue((b.trains ?? []).filter((tr) => (tr.dir || model?.dirOf?.(b.station, tr.dest)) === "UP" && tr.dest !== b.station))
    const dnList = sortByDue((b.trains ?? []).filter((tr) => (tr.dir || model?.dirOf?.(b.station, tr.dest)) === "DOWN" && tr.dest !== b.station))
    const pickTop = (tr) => (tr ? { dest: tr.dest, ttnt: tr.ttnt, plat: tr.plat ?? null, timeType: tr.timeType, source: tr.source || "-" } : null)
    return {
      station: b.station,
      curr_time: b.currTime ?? null,
      sys_time: b.sysTime ?? null,
      isdelay: b.isDelay === true ? "Y" : b.isDelay === false ? "N" : null,
      up0: pickTop(upList[0]),
      dn0: pickTop(dnList[0]),
    }
  })
  return {
    schemaVersion: "1.0",
    version: BUILD.version,
    commit: BUILD.commit,
    capturedAt: now,
    hkt: formatHktIso(now),
    line: currentLine,
    status: state.status,
    statusText: els.statusText?.textContent ?? "",
    headway: {
      up: roundSec(state.measured?.UP),
      down: roundSec(state.measured?.DOWN),
      display: hwDisplay ? Math.round((hwDisplay / 60) * 10) / 10 : null,
    },
    counts: {
      up,
      down,
      okStations: state.stationCount,
      totalStations: network?.stationCount ?? order.length ?? 0,
    },
    trains,
    boards,
  }
}

function emitSnapshotEvent() {
  if (typeof window === "undefined") return
  window.__mtrSnapshotSeq = (Number(window.__mtrSnapshotSeq) || 0) + 1
  window.dispatchEvent(new CustomEvent("mtr:snapshot", {
    detail: { seq: window.__mtrSnapshotSeq, line: currentLine, capturedAt: viewNow() },
  }))
}

if (typeof window !== "undefined") {
  window.__mtrSnapshotSeq = 0
  window.__mtrSnapshot = buildPublicSnapshot
}

/* --------------------------------------------------------------- controls */

function syncLineBarOrderDom() {
  if (!els.lineBar) return
  for (const code of lineOrder) {
    const btn = els.lineBar.querySelector(`.line-pill[data-line="${CSS.escape(code)}"]`)
    if (btn) els.lineBar.append(btn)
  }
}

function wireLineBarReorder() {
  const bar = els.lineBar
  if (!bar) return
  const LONG_PRESS_MS = 350
  const TOUCH_CANCEL_PX = 8
  const MOUSE_DRAG_PX = 6

  let drag = null
  let pressTimer = 0

  const clearTimer = () => {
    if (pressTimer) {
      clearTimeout(pressTimer)
      pressTimer = 0
    }
  }

  const cleanup = (rollback = false) => {
    clearTimer()
    if (!drag) return
    const { pill, pointerId, active } = drag
    drag = null
    lineDragActive = false
    bar.classList.remove("is-reordering")
    pill.classList.remove("is-dragging")
    pill.style.transform = ""
    if (pill.hasPointerCapture?.(pointerId)) {
      try { pill.releasePointerCapture(pointerId) } catch {}
    }
    if (active && rollback) syncLineBarOrderDom()
  }

  const activateDrag = (e) => {
    if (!drag || drag.active) return
    drag.active = true
    lineDragActive = true
    drag.lastClientX = e?.clientX ?? drag.lastClientX
    drag.startX = drag.lastClientX
    bar.classList.add("is-reordering")
    drag.pill.classList.add("is-dragging")
    try { drag.pill.setPointerCapture?.(drag.pointerId) } catch {}
    try { navigator.vibrate?.(10) } catch {}
  }

  bar.addEventListener("contextmenu", (event) => {
    if (drag?.active || pressTimer) event.preventDefault()
  })

  bar.addEventListener("pointerdown", (event) => {
    const pill = event.target.closest?.(".line-pill[data-line]")
    if (!pill || !bar.contains(pill)) return
    if (event.pointerType === "mouse" && event.button !== 0) return
    cleanup(true)
    drag = {
      pill,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      startX: event.clientX,
      startY: event.clientY,
      lastClientX: event.clientX,
      active: false,
      moved: false,
    }
    if (event.pointerType !== "mouse") {
      pressTimer = setTimeout(() => {
        pressTimer = 0
        activateDrag()
      }, LONG_PRESS_MS)
    }
  })

  bar.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    drag.lastClientX = event.clientX
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.active) {
      if (drag.pointerType === "mouse") {
        if (Math.abs(dx) >= MOUSE_DRAG_PX) activateDrag(event)
        else return
      } else {
        if (Math.hypot(dx, dy) > TOUCH_CANCEL_PX) cleanup(false)
        return
      }
    }
    event.preventDefault()
    const pill = drag.pill
    const barRect = bar.getBoundingClientRect()
    if (event.clientX < barRect.left + 28) bar.scrollLeft -= 8
    else if (event.clientX > barRect.right - 28) bar.scrollLeft += 8

    const prev = pill.previousElementSibling
    const next = pill.nextElementSibling
    const beforeLeft = pill.getBoundingClientRect().left
    let swapped = false
    if (prev && prev.classList.contains("line-pill")) {
      const r = prev.getBoundingClientRect()
      if (event.clientX < r.left + r.width / 2) {
        bar.insertBefore(pill, prev)
        swapped = true
      }
    }
    if (!swapped && next && next.classList.contains("line-pill")) {
      const r = next.getBoundingClientRect()
      if (event.clientX > r.left + r.width / 2) {
        bar.insertBefore(next, pill)
        swapped = true
      }
    }
    if (swapped) {
      const afterLeft = pill.getBoundingClientRect().left
      drag.startX += afterLeft - beforeLeft
      drag.moved = true
    }
    pill.style.transform = `translateX(${(event.clientX - drag.startX).toFixed(1)}px) scale(1.04)`
  })

  const finishDrag = (event) => {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return
    const wasActive = drag.active
    const wasMoved = drag.moved
    cleanup(false)
    if (wasActive) {
      suppressLineClickUntil = Date.now() + 300
      if (wasMoved) {
        const nextOrder = [...bar.querySelectorAll(".line-pill[data-line]")].map((el) => el.dataset.line)
        lineOrder = reconcileLineOrder(lineEntries().map((item) => item.code), nextOrder)
        writePref(LINE_ORDER_KEY, JSON.stringify(lineOrder))
      }
    }
  }

  bar.addEventListener("pointerup", finishDrag)
  bar.addEventListener("pointercancel", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    cleanup(true)
  })
  window.addEventListener("blur", () => cleanup(true))
}

function wireStageSwipe() {
  const stage = els.stage
  if (!stage) return
  const EDGE_GUARD_PX = 28
  const MIN_SWIPE_PX = 56
  const AXIS_RATIO = 1.6
  const MAX_SWIPE_MS = 700
  let touch = null

  stage.addEventListener("touchstart", (event) => {
    touch = null
    if (lineDragActive || card?.isOpen()) return
    if (event.touches.length !== 1) return
    if (event.target.closest?.("#line-bar, #station-card, select, input, textarea, .scard")) return
    const p = event.touches[0]
    const w = window.innerWidth || document.documentElement.clientWidth
    if (p.clientX <= EDGE_GUARD_PX || p.clientX >= w - EDGE_GUARD_PX) return
    touch = { x: p.clientX, y: p.clientY, t: Date.now() }
  }, { passive: true })

  stage.addEventListener("touchmove", (event) => {
    if (!touch) return
    if (event.touches.length !== 1 || lineDragActive || card?.isOpen()) touch = null
  }, { passive: true })

  stage.addEventListener("touchcancel", () => { touch = null }, { passive: true })

  stage.addEventListener("touchend", (event) => {
    if (!touch) return
    const start = touch
    touch = null
    if (lineDragActive || card?.isOpen() || event.changedTouches.length !== 1) return
    const p = event.changedTouches[0]
    const dx = p.clientX - start.x
    const dy = p.clientY - start.y
    const dt = Date.now() - start.t
    if (dt > MAX_SWIPE_MS || Math.abs(dx) < MIN_SWIPE_PX) return
    if (Math.abs(dx) < Math.abs(dy) * AXIS_RATIO) return
    if (!lineOrder.length) return
    const next = cycleLineCode(lineOrder, currentLine, dx < 0 ? 1 : -1)
    if (next && (next !== currentLine || state.replayMode)) {
      switchLine(next, { updateUrl: true, replayUrl: null, savePref: true })
    }
  }, { passive: true })
}

function wireControls() {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || state.replayMode) return
    render()
    refresh(false)
  })
  window.addEventListener("online", () => {
    if (!state.replayMode) refresh(false)
  })
  if (typeof matchMedia === "function") {
    const scheme = matchMedia("(prefers-color-scheme: dark)")
    scheme.addEventListener?.("change", () => {
      applyTheme()
      applyStationColors()
      render()
    })
  }
  els.lineBar?.addEventListener("click", (event) => {
    if (Date.now() < suppressLineClickUntil) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const pill = event.target.closest?.(".line-pill[data-line]")
    if (!pill) return
    const next = pill.dataset.line
    if (next && (next !== currentLine || state.replayMode)) switchLine(next, { updateUrl: true, replayUrl: null, savePref: true })
  })
  wireLineBarReorder()
  wireStageSwipe()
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

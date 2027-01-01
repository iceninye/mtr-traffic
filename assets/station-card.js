// The station card: tapping a station row opens a panel with that station's
// public information. It is static data plus the station's own board, so it
// opens even when the feed has nothing (last service, a withheld board).
//
// Nothing here comes from an operator-internal document: the header colours
// are the published station colours (assets/station-colors.js, CC BY-SA 4.0),
// the facilities are the data.gov.hk barrier-free snapshot, the exits and their
// coordinates are OpenStreetMap (ODbL), the surrounding labels are the Lands
// Department Map API, and the documents are the public MTR PDFs.
//
// The card is an HTML panel rather than a <dialog> for the same reason the
// pick bar is: the diagram repaints every second, and a panel that rewrites
// itself only when its markup actually changes (the dataset.html guard below)
// keeps a tap on a link from being lost to a replaced node.

import {
  ALL_STATION_COLORS,
  STATION_COLORS,
  cardHeaderPalette,
  contrastRatio,
  hexToRgb,
  hslToRgb,
  relativeLuminance,
  rgbToHex,
  rgbToHsl,
  stationText,
} from "./station-colors.js"
import { normalizeQuery, sortByDue } from "./helpers.js"

// The two directions, in the order the diagram lists them.
const DIRS = [
  ["UP", "up", "toTum"],
  ["DOWN", "down", "toWks"],
]

// Facility groups the card opens by default: getting in and around the
// station. The other two stay collapsed but are all still listed.
const OPEN_GROUPS = new Set(["AJ", "MJ"])

// Badge keys, in the order they are shown next to an exit.
const BADGE_KEYS = ["lift", "ramp", "wheelchair-platform", "vertical-platform", "wheelchair-aid", "level"]

// Two inline drawings, so the document cards need no image request and work
// offline. They only have to say "plan" and "street map" at 20 px.
const ART = {
  layout:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10M15 4v6"/><path d="M6 14h2M12 14h2M17 14h2"/></svg>',
  map:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4 6l5-2 6 2 5-2v14l-5 2-6-2-5 2z"/><path d="M9 4v14M15 6v14"/><circle cx="12" cy="11" r="1.6"/></svg>',
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value))
}

function wrapHue(h) {
  return ((h % 360) + 360) % 360
}

function guardContrast(hsl, fg, floor = 3.05) {
  let [h, s, l] = hsl
  let hex = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), clamp(l, 0, 1)]))
  if (contrastRatio(fg, hex) >= floor) return hex
  const darkInk = relativeLuminance(fg) < 0.2
  const dir = darkInk ? 1 : -1
  for (let i = 1; i <= 80; i += 1) {
    l = clamp(l + dir * 0.01, 0, 1)
    hex = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), l]))
    if (contrastRatio(fg, hex) >= floor) return hex
  }
  return hex
}

function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function mosaicPalette(code) {
  const { bg, fg } = STATION_COLORS[code] ?? { bg: "#f7fbff", fg: "#16202c" }
  const [h, s, l] = rgbToHsl(hexToRgb(bg))
  const darkInk = relativeLuminance(fg) < 0.2
  if (l < 0.08) {
    return {
      primary: bg,
      transA: "#171717",
      transB: "#242424",
      accent: "#3d3d3d",
      grout: "rgba(255,255,255,0.12)",
      groutRgb: [255, 255, 255],
      groutAlpha: 0.12,
      darkInk,
    }
  }
  const transA = guardContrast([h - 4, clamp(s * 0.96, 0, 1), clamp(l - 0.065, 0.04, 0.96)], fg)
  const transB = darkInk
    ? guardContrast([h + 5, clamp(s * 0.92, 0, 1), clamp(l + 0.06, 0.04, 0.96)], fg)
    : guardContrast([h + 7, clamp(s * 1.05, 0, 1), clamp(l - 0.035, 0.04, 0.96)], fg)
  const accent = darkInk
    ? guardContrast([h + 10, clamp(s + 0.12, 0, 1), clamp(l + 0.11, 0.08, 0.97)], fg)
    : guardContrast([h - 10, clamp(s + 0.15, 0, 1), clamp(l + 0.07, 0.08, 0.95)], fg)
  return {
    primary: bg,
    transA,
    transB,
    accent,
    grout: "rgba(0,0,0,0.16)",
    groutRgb: [0, 0, 0],
    groutAlpha: 0.16,
    darkInk,
  }
}

// Deterministic 16 x 5 tile grid per station: 56 primary (70 %), 20 transition
// (25 %: 10 transA + 10 transB) and 4 accent (5 %), seeded by station code.
export function mosaicTiles(code) {
  const tiles = [
    ...Array(56).fill("primary"),
    ...Array(10).fill("transA"),
    ...Array(10).fill("transB"),
    ...Array(4).fill("accent"),
  ]
  const rand = mulberry32(fnv1a(String(code ?? "")))
  for (let i = tiles.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1))
    ;[tiles[i], tiles[j]] = [tiles[j], tiles[i]]
  }
  return tiles
}

export function mosaicSvg(code) {
  const palette = mosaicPalette(code)
  const tiles = mosaicTiles(code)
  const rects = []
  for (let i = 0; i < tiles.length; i += 1) {
    const role = tiles[i]
    if (role === "primary") continue
    const x = (i % 16) * 12
    const y = Math.floor(i / 16) * 12
    rects.push(`<rect x="${x}" y="${y}" width="12" height="12" fill="${palette[role]}"/>`)
  }
  const lines = []
  for (let x = 0.5; x < 192; x += 12) lines.push(`M${x} 0V60`)
  for (let y = 0.5; y < 60; y += 12) lines.push(`M0 ${y}H192`)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 60" width="192" height="60">` +
    `<rect width="192" height="60" fill="${palette.primary}"/>` +
    rects.join("") +
    `<path d="${lines.join("")}" stroke="${palette.grout}" stroke-width="1" fill="none"/>` +
    `</svg>`
  )
}

const mosaicCache = new Map()
export function mosaicDataUri(code) {
  const key = String(code ?? "")
  let uri = mosaicCache.get(key)
  if (!uri) {
    uri = `url("data:image/svg+xml,${encodeURIComponent(mosaicSvg(key))}")`
    mosaicCache.set(key, uri)
  }
  return uri
}

function defaultEscape(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

// Dual-cell station exit badge: green left cell ("出" + "EXIT") is purely
// decorative (aria-hidden) while the outer span speaks aria-label="出口 X".
export function exitBadgeHtml(exitId, ariaLabel, escape = defaultEscape) {
  const idStr = String(exitId ?? "")
  return (
    `<span class="sc-exit-sign" role="img" aria-label="${escape(ariaLabel)}">` +
    `<span class="sc-exit-mark" aria-hidden="true">` +
    `<svg class="sc-exit-chu" viewBox="0 0 20 15" width="14" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="butt" stroke-linejoin="miter" aria-hidden="true" focusable="false">` +
    `<path d="M10 1V13.5M4 2.2V6.2H16V2.2M2.5 8.6V13.2H17.5V8.6"/>` +
    `</svg>` +
    `<span class="sc-exit-word">EXIT</span>` +
    `</span>` +
    `<span class="sc-exit-code" aria-hidden="true"><span class="sc-exit-tile" data-len="${idStr.length}">${escape(idStr)}</span></span>` +
    `</span>`
  )
}

const aaMosaicCache = new Map()
function mosaicDataUriFromPalette(key, palette) {
  let uri = aaMosaicCache.get(key)
  if (!uri) {
    const tiles = mosaicTiles(key)
    const rects = []
    for (let i = 0; i < tiles.length; i += 1) {
      const role = tiles[i]
      if (role === "primary") continue
      const x = (i % 16) * 12
      const y = Math.floor(i / 16) * 12
      rects.push(`<rect x="${x}" y="${y}" width="12" height="12" fill="${palette[role]}"/>`)
    }
    const lines = []
    for (let x = 0.5; x < 192; x += 12) lines.push(`M${x} 0V60`)
    for (let y = 0.5; y < 60; y += 12) lines.push(`M0 ${y}H192`)
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 60" width="192" height="60">` +
      `<rect width="192" height="60" fill="${palette.primary}"/>` +
      rects.join("") +
      `<path d="${lines.join("")}" stroke="${palette.grout}" stroke-width="1" fill="none"/>` +
      `</svg>`
    uri = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
    aaMosaicCache.set(key, uri)
  }
  return uri
}

// Look up the symmetric public fare tuple between any two stations from an
// upper-triangle fares matrix (7-column heavy rail OR 4-column Airport Express).
export function lookupFare(fares, fromCode, toCode) {
  const order = fares?.order
  if (!Array.isArray(order) || !fromCode || !toCode || fromCode === toCode) return null
  const i = order.indexOf(fromCode)
  const j = order.indexOf(toCode)
  if (i < 0 || j < 0 || i === j) return null
  const [lo, hi] = i < j ? [i, j] : [j, i]
  const row = fares?.matrix?.[lo]?.[hi - lo - 1]
  if (!Array.isArray(row)) return null
  if (row.length >= 7) {
    return {
      kind: "heavy",
      octAdult: row[0],
      octChild: row[1],
      octStudent: row[2],
      octJoyYou: row[3],
      octElderlyPwd: row[4],
      singleAdult: row[5],
      singleConcession: row[6],
    }
  }
  if (row.length === 4) {
    return {
      kind: "ael",
      octAdult: row[0],
      octChild: row[1],
      singleAdult: row[2],
      singleChild: row[3],
    }
  }
  return null
}

export function adjacentStations(order, code) {
  if (!Array.isArray(order)) return { prev: null, next: null, index: -1, total: 0 }
  const index = order.indexOf(code)
  if (index < 0) return { prev: null, next: null, index: -1, total: order.length }
  return {
    prev: index > 0 ? order[index - 1] : null,
    next: index < order.length - 1 ? order[index + 1] : null,
    index,
    total: order.length,
  }
}

/**
 * Compute true graph neighbors (UP-ward prevs & DOWN-ward nexts) from a line's
 * DAG edges, respecting optional stations such as EAL Racecourse (RAC).
 */
export function adjacentInGraph(lineConfig, code, { visualOrder = [], racActive = false } = {}) {
  const edges = lineConfig?.edges ?? []
  const optional = new Set(lineConfig?.optionalStations ?? [])
  const upSign = lineConfig?.directions?.UP?.dirSign ?? -1
  const inactive = (st) => !racActive && optional.has(st)
  const prevs = []
  const nexts = []
  if (!code || inactive(code)) {
    return { prevs, nexts, prev: null, next: null, isBranching: false, index: -1, total: visualOrder.length }
  }
  for (const e of edges) {
    const { from, to } = e
    if (inactive(from) || inactive(to)) continue
    // In line configs, edges run along the station index axis:
    // when upSign > 0, `from -> to` moves UP-ward; when upSign < 0, `to -> from` moves UP-ward.
    if (from === code) {
      const target = to
      const bucket = upSign > 0 ? prevs : nexts
      if (!bucket.includes(target)) bucket.push(target)
    } else if (to === code) {
      const target = from
      const bucket = upSign > 0 ? nexts : prevs
      if (!bucket.includes(target)) bucket.push(target)
    }
  }
  const orderIdx = (st) => {
    const i = visualOrder.indexOf(st)
    return i < 0 ? 999 : i
  }
  prevs.sort((a, b) => orderIdx(a) - orderIdx(b))
  nexts.sort((a, b) => orderIdx(a) - orderIdx(b))
  const isBranching =
    (lineConfig?.routes ?? []).filter((r) => r.dir === "UP").length > 1 || optional.size > 0
  const index = visualOrder.indexOf(code)
  return {
    prevs,
    nexts,
    prev: prevs[0] ?? null,
    next: nexts[0] ?? null,
    isBranching,
    index,
    total: visualOrder.length,
  }
}

export function defaultFareDest(order, code, preferred = null) {
  if (!Array.isArray(order) || order.length < 2) return null
  if (preferred && preferred !== code && order.includes(preferred)) return preferred
  if (code === "TUM") return order.includes("WKS") ? "WKS" : order.at(-1)
  if (code === "WKS") return order.includes("TUM") ? "TUM" : order[0]
  if (code !== "HUH" && order.includes("HUH")) return "HUH"
  return order.find((c) => c !== code) ?? null
}

function fallbackColors(lineHex) {
  const bg = lineHex || "#4b5563"
  const fg = contrastRatio("#ffffff", bg) >= 3.0 ? "#ffffff" : "#16202c"
  return { bg, fg }
}

export function createStationCard({ host, strings, name, nameEn, order, estimateTrip, interchange, interchangeFor, escapeHtml, dirLabels, primaryDest, termini, lineColor, lineConfig, lineCode, racActive }) {
  let openCode = null
  let returnFocus = null
  let openMeta = null
  let openFares = null
  let fareDest = null

  const s = () => strings()
  const lineOrder = () => (typeof order === "function" ? order() : order ?? [])

  // Nearest first, and never more than the four trains the feed itself sends.
  function trainRows(list) {
    return sortByDue(list).slice(0, 4)
  }

  function trainsHtml(payload) {
    const t = s()
    const labels = typeof dirLabels === "function" ? dirLabels() : null
    return DIRS.map(([dir, key, labelKey]) => {
      const rows = trainRows(payload?.[key])
      const dirLabel = labels?.[dir] ?? t[labelKey]
      const head = `<span class="sc-arrow" data-dir="${dir}" aria-hidden="true">${dir === "UP" ? "▲" : "▼"}</span>${escapeHtml(dirLabel)}`
      if (!rows.length) return `<p class="sc-dir" data-dir="${dir}">${head}<em>${escapeHtml(t.cardTrainsNone)}</em></p>`
      const mainDest = typeof primaryDest === "function" ? primaryDest(dir) : (dir === "UP" ? "TUM" : "WKS")
      // The direction label already names the primary terminus, so the
      // destination is only worth showing when the train goes to a branch or short-turns.
      const dest = rows[0]?.dest && rows[0].dest !== mainDest
        ? `<i>${escapeHtml(t.cardTo(name(rows[0].dest)))}</i>`
        : ""
      const platVal = rows[0]?.plat
      const plat = platVal
        ? `<span class="sc-plat-tag${platVal.includes("/") ? " dual" : ""}">${escapeHtml(t.platTag(platVal))}</span>`
        : ""
      const times = rows.map((row) => `<b>${escapeHtml(row.ttnt <= 0 ? t.due : t.cardMinutes(row.ttnt))}</b>`).join("")
      return `<p class="sc-dir" data-dir="${dir}">${head}${dest}${plat}${times}</p>`
    }).join("")
  }

  function currentAdj(code) {
    const cfg = typeof lineConfig === "function" ? lineConfig() : null
    const list = lineOrder()
    if (cfg?.edges?.length) {
      return adjacentInGraph(cfg, code, {
        visualOrder: list,
        racActive: typeof racActive === "function" ? Boolean(racActive()) : false,
      })
    }
    const lin = adjacentStations(list, code)
    return {
      prevs: lin.prev ? [lin.prev] : [],
      nexts: lin.next ? [lin.next] : [],
      prev: lin.prev,
      next: lin.next,
      isBranching: false,
      index: lin.index,
      total: lin.total,
    }
  }

  function navHtml(code) {
    const t = s()
    const { prevs, nexts, isBranching, index, total } = currentAdj(code)
    if (index < 0 || total < 2) return ""
    const prevBtns = prevs.length
      ? prevs
          .map((p) => `<button type="button" class="sc-nav-btn sc-prev" data-go="${escapeHtml(p)}" aria-label="${escapeHtml(t.cardPrevLabel(name(p)))}">${escapeHtml(t.cardPrev(name(p)))}</button>`)
          .join("")
      : `<button type="button" class="sc-nav-btn sc-prev" disabled aria-hidden="true">‹</button>`
    const nextBtns = nexts.length
      ? nexts
          .map((n) => `<button type="button" class="sc-nav-btn sc-next" data-go="${escapeHtml(n)}" aria-label="${escapeHtml(t.cardNextLabel(name(n)))}">${escapeHtml(t.cardNext(name(n)))}</button>`)
          .join("")
      : `<button type="button" class="sc-nav-btn sc-next" disabled aria-hidden="true">›</button>`
    const ln = typeof lineCode === "function" ? lineCode() : ""
    const branchMap = t.cardBranchNames?.[ln]
    const pos = isBranching
      ? (branchMap?.[code] ?? branchMap?.main ?? "")
      : `${String(index + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`
    return (
      `<nav class="scard-nav" aria-label="${escapeHtml(t.cardNavLabel)}">` +
      `<div class="sc-nav-group sc-nav-prevs">${prevBtns}</div>` +
      `<span class="sc-nav-pos">${escapeHtml(pos)}</span>` +
      `<div class="sc-nav-group sc-nav-nexts">${nextBtns}</div>` +
      `</nav>`
    )
  }

  function transitHtml(code, info) {
    const t = s()
    const lines = typeof interchangeFor === "function" ? (interchangeFor(code) ?? []) : (interchange?.[code] ?? [])
    const tags = lines
      .map(([line, color]) => {
        const tagInk = contrastRatio(color, "#ffffff") >= 4.5 ? "#ffffff" : "#16202c"
        const full = t.lineNames?.[line] ? `${t.lineNames[line]} ${line}` : line
        return `<span class="sc-tag" style="background:${escapeHtml(color)};color:${tagInk}">${escapeHtml(full)}</span>`
      })
      .join("")
    let xferNote = ""
    if (info?.connected?.length) {
      const notes = info.connected
        .map(([, , , note]) => note)
        .filter(Boolean)
      if (notes.length) xferNote = `<span class="sc-xfer-note">${escapeHtml(notes.join("；"))}</span>`
    } else if (t.xferNotes?.[code]) {
      xferNote = `<span class="sc-xfer-note">（${escapeHtml(t.xferNotes[code])}）</span>`
    }
    const lr = info?.lightRail ?? []
    const bus = info?.mtrBus ?? []
    if (!tags && !lr.length && !bus.length) return ""

    const parts = []
    if (tags) parts.push(`<p class="sc-xfer">${escapeHtml(t.cardInterchange)}${tags}${xferNote}</p>`)
    if (lr.length) {
      const pills = lr.map((r) => `<span class="sc-lr-pill">${escapeHtml(r)}</span>`).join("")
      parts.push(`<p class="sc-lr"><span>${escapeHtml(t.cardLightRail)}</span>${pills}</p>`)
    }
    if (bus.length) {
      const items = bus
        .map((b) => `<li><span class="sc-bus-id">${escapeHtml(b.id)}</span><span>${escapeHtml(b.zh)}</span></li>`)
        .join("")
      parts.push(
        `<details class="sc-bus"><summary><span>${escapeHtml(t.cardMtrBus)}</span><em>${escapeHtml(t.cardMtrBusCount(bus.length))}</em></summary><ul>${items}</ul></details>`,
      )
    }
    return `<div class="sc-xfer-wrap">${parts.join("")}</div>`
  }

  function farePanelHtml(code, destCode) {
    const t = s()
    if (!destCode || destCode === code) return ""
    const trip = typeof estimateTrip === "function" ? estimateTrip(code, destCode) : null
    const fare = lookupFare(openFares, code, destCode)
    const pills = []
    if (trip) {
      pills.push(
        `<span class="sc-journey-pill">${escapeHtml(t.cardFareStops(trip.stops))}</span>`,
        `<span class="sc-journey-pill">${escapeHtml(t.cardFareDist(trip.km))}</span>`,
        `<span class="sc-journey-pill">${escapeHtml(t.cardFareTime(trip.minutes))}</span>`,
      )
    }
    const journey = pills.length ? `<div class="sc-journey">${pills.join("")}</div>` : ""
    if (!fare) return journey
    const cells = fare.kind === "ael"
      ? [
          [`${t.cardFareOctopus} · ${t.cardFareAdult}`, t.cardFareDollar(fare.octAdult)],
          [`${t.cardFareOctopus} · ${t.cardFareChild}`, t.cardFareDollar(fare.octChild)],
          [`${t.cardFareSingle} · ${t.cardFareAdult}`, t.cardFareDollar(fare.singleAdult)],
          [`${t.cardFareSingle} · ${t.cardFareChild}`, t.cardFareDollar(fare.singleChild)],
        ]
      : [
          [`${t.cardFareOctopus} · ${t.cardFareAdult}`, t.cardFareDollar(fare.octAdult)],
          [
            fare.octStudent === fare.octChild
              ? `${t.cardFareOctopus} · ${t.cardFareStudent}／${t.cardFareChild}`
              : `${t.cardFareOctopus} · ${t.cardFareStudent} / ${t.cardFareChild}`,
            fare.octStudent === fare.octChild
              ? t.cardFareDollar(fare.octStudent)
              : `${t.cardFareDollar(fare.octStudent)} / ${t.cardFareDollar(fare.octChild)}`,
          ],
          [t.cardFareJoyYou, t.cardFareDollar(fare.octJoyYou)],
          [t.cardFareElderlyPwd, t.cardFareDollar(fare.octElderlyPwd)],
          [`${t.cardFareSingle} · ${t.cardFareAdult}`, t.cardFareDollar(fare.singleAdult)],
          [`${t.cardFareSingle} · ${t.cardFareConcession}`, t.cardFareDollar(fare.singleConcession)],
        ]
    const grid = cells
      .map(([label, val]) => `<div class="sc-fare-cell"><span>${escapeHtml(label)}</span><b>${escapeHtml(val)}</b></div>`)
      .join("")
    return `${journey}<div class="sc-fare-grid">${grid}</div>`
  }

  function fareSectionHtml(code) {
    const t = s()
    const list = lineOrder()
    if (list.length < 2 || (!openFares && typeof estimateTrip !== "function")) return ""
    const dest = defaultFareDest(list, code, fareDest)
    if (!dest) return ""
    fareDest = dest
    const ln = typeof lineCode === "function" ? lineCode() : ""
    const isBranching = currentAdj(code).isBranching
    const options = list
      .filter((c) => c !== code)
      .map((c) => {
        const idx = String(list.indexOf(c) + 1).padStart(2, "0")
        const sel = c === dest ? " selected" : ""
        const text = isBranching ? name(c) : `${idx} ${name(c)}`
        return `<option value="${escapeHtml(c)}"${sel}>${escapeHtml(text)}</option>`
      })
      .join("")
    const hasFare = Boolean(lookupFare(openFares, code, dest))
    const notes = []
    if (hasFare) {
      notes.push(t.cardFareNote)
      if (ln === "EAL" && t.cardFareNoteEal) notes.push(t.cardFareNoteEal)
      else if (ln === "AEL" && t.cardFareNoteAel) notes.push(t.cardFareNoteAel)
    }
    return (
      `<section class="sc-fare">` +
      `<div class="sc-fare-head"><h3>${escapeHtml(t.cardFareTitle)}</h3>` +
      `<label class="sc-fare-pick"><span>${escapeHtml(t.cardFareTo)}</span>` +
      `<select class="sc-fare-dest" aria-label="${escapeHtml(t.cardFareDestLabel)}">${options}</select></label></div>` +
      `<div class="sc-fare-panel">${farePanelHtml(code, dest)}</div>` +
      `${notes.map((n) => `<p class="sc-note">${escapeHtml(n)}</p>`).join("")}` +
      `</section>`
    )
  }

  function levelLabelMap(info) {
    const map = new Map()
    for (const [code, zh] of info?.levels ?? []) {
      if (code && zh) map.set(code, zh)
    }
    return map
  }

  function facilitiesHtml(info) {
    const t = s()
    const items = info?.facilities ?? []
    const amenities = info?.amenities ?? []
    if (!items.length && !amenities.length) return `<p class="sc-none">${escapeHtml(t.cardFacilitiesNone)}</p>`
    const lvMap = levelLabelMap(info)
    const amBlock = amenities.length
      ? (() => {
          const rows = amenities.map(([, label, locs]) => {
            const tags = (locs ?? [])
              .map(([lvCode, paid, near]) => {
                const bits = []
                if (lvCode) bits.push(lvMap.get(lvCode) ?? lvCode)
                if (paid && t.cardPaidArea?.[paid]) bits.push(t.cardPaidArea[paid])
                if (near && t.cardNearExits) bits.push(t.cardNearExits(near.replaceAll(",", "／")))
                return bits.length ? `<span class="sc-am-tag">${escapeHtml(bits.join("・"))}</span>` : ""
              })
              .filter(Boolean)
              .join("")
            return `<li><span>${escapeHtml(label ?? "")}</span>${tags ? `<div class="sc-amenities-locs">${tags}</div>` : ""}</li>`
          })
          return `<details open class="sc-amenities"><summary>${escapeHtml(t.cardAmenitiesTitle)}<em>${amenities.length}</em></summary><ul>${rows.join("")}</ul></details>`
        })()
      : ""
    const groups = new Map()
    for (const item of items) {
      const key = item.g ?? ""
      if (!groups.has(key)) groups.set(key, { cat: item.cat ?? "", items: [] })
      groups.get(key).items.push(item)
    }
    const blocks = [...groups.entries()].map(([group, { cat, items: list }]) => {
      const rows = list
        .map((item) => {
          const exit = item.exitsZh ? `<span class="sc-exit">${escapeHtml(item.exitsZh)}</span>` : ""
          return `<li><span>${escapeHtml(item.zh ?? "")}</span>${exit}</li>`
        })
        .join("")
      const open = OPEN_GROUPS.has(group)
      return `<details${open ? " open" : ""}><summary>${escapeHtml(cat)}<em>${list.length}</em></summary><ul>${rows}</ul></details>`
    })
    const snapshot = openMeta?.snapshot ? t.cardSnapshot(openMeta.snapshot) : ""
    const paid = info?.paidAreaLift ? `<p class="sc-note">${escapeHtml(t.cardPaidLift)}</p>` : ""
    return `${amBlock}${blocks.join("")}${paid}${snapshot ? `<p class="sc-note">${escapeHtml(snapshot)}</p>` : ""}`
  }

  // Compact inline wheelchair/accessibility icon for exit channel badges.
  const ACCESS_ICON_SVG =
    '<svg class="sc-badge-ico" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<circle cx="9.2" cy="2.6" r="1.2" fill="currentColor" stroke="none"/>' +
    '<path d="M8.5 5.3v3.8h3.3l1.1 3.4"/>' +
    '<path d="M6.4 6.6a3.4 3.4 0 1 0 3.7 4.7"/>' +
    "</svg>"

  function badgesHtml(accessible) {
    const t = s()
    const list = BADGE_KEYS.filter((key) => (accessible ?? []).includes(key))
    if (!list.length) return ""
    return `<span class="sc-badges">${list.map((key) => {
      const label = t.cardBadge[key]
      const desc = t.cardBadgeDesc?.[key] ?? label
      return `<span class="sc-badge" data-kind="${escapeHtml(key)}" title="${escapeHtml(desc)}" aria-label="${escapeHtml(desc)}">${ACCESS_ICON_SVG}<span>${escapeHtml(label)}</span></span>`
    }).join("")}</span>`
  }

  function exitPreviewCandidates(exit) {
    if (exit.name && exit.name !== `${exit.id} 出口`) {
      return { kind: "name", text: exit.name, names: [] }
    }
    const lms = exit.landmarks ?? []
    const isMtrMap = exit.lmSrc === "mtr-map"
    if (isMtrMap ? lms.length < 1 : lms.length < 2) return null
    const preferred = isMtrMap
      ? lms
      : lms.filter((l) => l.c === "building" || l.c === "site")
    const ordered = preferred.length
      ? [...preferred, ...lms.filter((l) => !preferred.includes(l))]
      : lms
    const names = []
    for (const l of ordered) {
      if (l?.n && !names.includes(l.n)) names.push(l.n)
    }
    if (!names.length) return null
    if (isMtrMap && names.length === 1) {
      return { kind: "preview", text: names[0], names }
    }
    if (names.length < 2) return null
    return { kind: "preview", text: names.slice(0, 2).join(" · "), names }
  }

  function resolveExitPreviews(exits) {
    const initial = exits.map((ex) => exitPreviewCandidates(ex))
    const counts = new Map()
    for (const c of initial) {
      if (c?.kind === "preview") counts.set(c.text, (counts.get(c.text) ?? 0) + 1)
    }
    const resolved = initial.map((c) => {
      if (!c) return null
      if (c.kind === "name" || counts.get(c.text) === 1) return { kind: c.kind, text: c.text }
      // Try swapping the 2nd landmark to disambiguate exits sharing their top-2.
      for (let j = 2; j < Math.min(c.names.length, 6); j += 1) {
        const alt = `${c.names[0]} · ${c.names[j]}`
        if (!counts.has(alt)) {
          counts.set(alt, 1)
          return { kind: "preview", text: alt }
        }
      }
      return null
    })
    return resolved
  }

  function landmarksHtml(exit, info) {
    const t = s()
    const isMtrMap = exit.lmSrc === "mtr-map"
    const rows = (exit.landmarks ?? []).map((landmark) => {
      const catText = t.cardLandmarkCat?.[landmark.c]
      const cat = catText ? `<b class="sc-lm-cat">${escapeHtml(catText)}</b>` : ""
      const en = landmark.en ? `<i>${escapeHtml(landmark.en)}</i>` : ""
      const meta = isMtrMap
        ? (landmark.grid && t.cardGridRef ? t.cardGridRef(landmark.grid) : "")
        : (landmark.m != null ? t.cardDist(landmark.m) : "")
      const metaEl = meta ? `<em>${escapeHtml(meta)}</em>` : ""
      return `<li>${cat}<span>${escapeHtml(landmark.n)}</span>${en}${metaEl}</li>`
    })
    if (!rows.length) return ""
    const hintText = isMtrMap
      ? (t.cardExitMtrMapNote ? t.cardExitMtrMapNote(info?.mapVer?.[0]) : "")
      : (t.cardExitLandmarkDisclaimer ?? "")
    const hint = hintText ? `<p class="sc-lm-hint">${escapeHtml(hintText)}</p>` : ""
    return `${hint}<ul class="sc-landmarks">${rows.join("")}</ul>`
  }

  function streetsHtml(info) {
    const t = s()
    const streets = info?.streets ?? []
    if (!streets.length) return ""
    const chips = streets
      .map(([zh, en]) => {
        const blob = normalizeQuery(`${zh} ${en ?? ""}`)
        const enEl = en ? `<i>${escapeHtml(en)}</i>` : ""
        return `<li class="sc-street-chip" data-search="${escapeHtml(blob)}">${escapeHtml(zh)}${enEl}</li>`
      })
      .join("")
    return (
      `<details class="sc-streets"><summary><span>${escapeHtml(t.cardStreetsTitle(streets.length))}</span></summary>` +
      `<ul class="sc-street-chips">${chips}</ul></details>`
    )
  }

  function exitsHtml(info) {
    const t = s()
    const exits = info?.exits ?? []
    if (!exits.length) return `<p class="sc-none">${escapeHtml(t.cardExitsNone)}</p>`
    const hasLandmarks = exits.some((e) => (e.landmarks ?? []).length > 0)
    const streets = streetsHtml(info)
    if (!hasLandmarks) {
      const cells = exits.map((exit) => {
        const badge = exitBadgeHtml(exit.id, t.cardExitLabel(exit.id), escapeHtml)
        const label = exit.name && exit.name !== `${exit.id} 出口`
          ? `<span class="sc-exit-name">${escapeHtml(exit.name)}</span>`
          : ""
        const acc = badgesHtml(exit.accessible)
        return `<li class="sc-exit-cell" data-exit="${escapeHtml(exit.id)}"><div class="sc-exit-cell-head">${badge}${label}</div>${acc}</li>`
      })
      return `<ul class="sc-exit-grid">${cells.join("")}</ul>${streets}<p class="sc-note">${escapeHtml(t.cardExitNote)}</p>`
    }
    const resolved = resolveExitPreviews(exits)
    const rows = exits.map((exit, index) => {
      const panelId = `sc-lm-${index}`
      const lmCount = (exit.landmarks ?? []).length
      const pick = resolved[index]
      let label = ""
      if (pick?.kind === "name") {
        label = `<span class="sc-exit-name">${escapeHtml(pick.text)}</span>`
      } else if (pick?.kind === "preview") {
        label = `<span class="sc-exit-preview">${escapeHtml(pick.text)}</span>`
      } else if (lmCount > 0) {
        const refFn = exit.lmSrc === "mtr-map" ? (t.cardExitPlaceCount ?? t.cardExitRefCount) : t.cardExitRefCount
        if (refFn) label = `<span class="sc-exit-ref">${escapeHtml(refFn(lmCount))}</span>`
      }
      const badge = exitBadgeHtml(exit.id, t.cardExitLabel(exit.id), escapeHtml)
      const lm = landmarksHtml(exit, info)
      const searchBlob = normalizeQuery(
        `${exit.id} ${exit.name ?? ""} ${exit.nameEn ?? ""} ${(exit.landmarks ?? []).map((l) => `${l.n} ${l.en ?? ""}`).join(" ")}`,
      )
      if (!lm) {
        const emptyHint = `<span class="sc-exit-empty">${escapeHtml(exit.src === "mtr-bf" ? t.cardExitNoCoordShort : t.cardExitLandmarksNoneShort)}</span>`
        return (
          `<li class="sc-exit-item" data-exit="${escapeHtml(exit.id)}" data-search="${escapeHtml(searchBlob)}">` +
          `<div class="sc-exit-head sc-exit-head-compact">${badge}${label || emptyHint}${badgesHtml(exit.accessible)}</div>` +
          `</li>`
        )
      }
      return (
        `<li class="sc-exit-item" data-exit="${escapeHtml(exit.id)}" data-search="${escapeHtml(searchBlob)}">` +
        `<button type="button" class="sc-exit-head" aria-expanded="false" aria-controls="${panelId}">` +
        `${badge}${label}${badgesHtml(exit.accessible)}</button>` +
        `<div class="sc-exit-panel" id="${panelId}" hidden>${lm}</div>` +
        `</li>`
      )
    })
    return (
      `<input type="search" class="sc-filter" aria-label="${escapeHtml(t.cardExitsFilterLabel)}" placeholder="${escapeHtml(t.cardExitsFilterPlaceholder)}" autocomplete="off">` +
      `<p class="sc-filter-none" hidden>${escapeHtml(t.cardExitsFilterNone)}</p>` +
      `<ul class="sc-exit-list">${rows.join("")}</ul>` +
      `${streets}` +
      `<p class="sc-note">${escapeHtml(t.cardExitNote)}</p>`
    )
  }

  function formatLevelChip([code, zh]) {
    const isShortCode = /^[A-Z0-9/+]{1,4}$/.test(code)
    if (isShortCode && code !== zh) {
      return `<span class="sc-level-chip"><b>${escapeHtml(code)}</b>${escapeHtml(zh)}</span>`
    }
    return `<span class="sc-level-chip">${escapeHtml(zh)}</span>`
  }

  function platformsHtml(code, platforms, info) {
    const t = s()
    const labels = typeof dirLabels === "function" ? dirLabels() : null
    const rows = []
    let hasDual = false
    if (platforms) {
      for (const [dir, , fallbackKey] of DIRS) {
        const list = platforms[dir] ?? []
        if (!list.length) continue
        if (list.some((p) => String(p).includes("/"))) hasDual = true
        const dirLabel = labels?.[dir] ?? t[fallbackKey]
        rows.push(
          `<span class="sc-plat-row"><span class="sc-arrow" data-dir="${dir}" aria-hidden="true">${dir === "UP" ? "▲" : "▼"}</span>` +
          `<span>${escapeHtml(dirLabel)}：<b>${escapeHtml(t.cardPlatNum(list.join(" / ")))}</b></span></span>`,
        )
      }
    }
    const termCfg = typeof termini === "function" ? termini(code) : null
    const notes = []
    if (termCfg?.platforms === 1) notes.push(t.cardPlatSingleTurn)
    if (hasDual) notes.push(t.cardPlatDualSide)
    const levels = info?.levels ?? []
    const levelsHtml = levels.length
      ? `<div class="sc-levels"><span class="sc-levels-lbl">${escapeHtml(t.cardLevelsTitle)}</span>${levels.map(formatLevelChip).join("")}</div>`
      : ""
    const mapPlats = info?.mapPlatforms ?? []
    const lvMap = levelLabelMap(info)
    const mapPlatsHtml = mapPlats.length > 0 && (mapPlats.length > 2 || levels.length > 2)
      ? (() => {
          const items = mapPlats
            .map(([num, line, dirZh, lvCode]) => {
              const lineTag = line && t.lineNames?.[line]
                ? `<span class="sc-am-tag">${escapeHtml(t.lineNames[line])}</span>`
                : (line ? `<span class="sc-am-tag">${escapeHtml(line)}</span>` : "")
              const lvlText = lvCode ? (lvMap.get(lvCode) ?? lvCode) : ""
              return `<li><span class="sc-mp-num">${escapeHtml(num || "—")}</span>${lineTag}<span>${escapeHtml(dirZh || "")}</span>${lvlText ? `<span class="sc-mp-lvl">${escapeHtml(lvlText)}</span>` : ""}</li>`
            })
            .join("")
          return `<details class="sc-map-plats"><summary>${escapeHtml(t.cardAllPlatsTitle(mapPlats.length))}</summary><ul>${items}</ul></details>`
        })()
      : ""
    if (!rows.length && !notes.length && !levelsHtml && !mapPlatsHtml) return ""
    return (
      `<section class="sc-plats"><h3>${escapeHtml(t.cardPlatTitle)}</h3>` +
      (rows.length ? `<p class="sc-plat-info">${rows.join("")}</p>` : "") +
      (notes.length ? `<p class="sc-plat-note">${escapeHtml(notes.join(" · "))}</p>` : "") +
      `${levelsHtml}${mapPlatsHtml}` +
      `</section>`
    )
  }

  // The two documents are cards, not bare links: the station's own colour, a
  // drawing and a PDF mark, so the card is readable before it is opened. No
  // image is fetched and nothing of MTR's is redistributed - the card only
  // links to MTR's own file.
  function pdfCard(href, label, art, ver) {
    const t = s()
    if (typeof href !== "string" || !/^https:\/\//.test(href)) return ""
    const verEl = ver ? `<span class="sc-pdf-ver">${escapeHtml(ver)}</span>` : ""
    return (
      `<a class="sc-pdf" href="${escapeHtml(href)}" target="_blank" rel="noopener">` +
      `<span class="sc-pdf-art" aria-hidden="true">${art}</span>` +
      `<span class="sc-pdf-text"><b>${escapeHtml(label)}</b><span><i>${escapeHtml(t.cardPdfBadge)}</i>${verEl}</span></span>` +
      `</a>`
    )
  }

  function documentsHtml(info) {
    const t = s()
    const links = info?.links
    if (!links) return ""
    const cards =
      pdfCard(links.layoutZh, t.cardPdfLayout, ART.layout, info?.mapVer?.[1]) +
      pdfCard(links.mapZh, t.cardPdfMap, ART.map, info?.mapVer?.[0])
    const minor = [
      ["layoutEn", t.cardPdfLayoutEn],
      ["mapEn", t.cardPdfMapEn],
      ["services", t.cardServices],
      ["data", t.cardDataGov],
    ]
      .filter(([key]) => typeof links[key] === "string" && /^https:\/\//.test(links[key]))
      .map(([key, label]) => `<a href="${escapeHtml(links[key])}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`)
      .join(" · ")
    if (!cards && !minor) return ""
    return `<section class="sc-docs"><h3>${escapeHtml(t.cardDocsTitle)}</h3><div class="sc-pdf-row">${cards}</div>${minor ? `<p class="sc-docs-minor">${minor}</p>` : ""}</section>`
  }

  function sourcesHtml() {
    const t = s()
    const mtrSnap = openMeta?.mtrMapsSnapshot
    const lands = openMeta?.attribution?.landsd?.notice
    const osm = openMeta?.attribution?.osm?.notice
    const parts = []
    if (mtrSnap && t.cardSourceMtrMap) parts.push(escapeHtml(t.cardSourceMtrMap))
    if (lands) parts.push(`${escapeHtml(t.cardSourceLandsd)}（${escapeHtml(lands)}）`)
    if (osm) parts.push(`${escapeHtml(t.cardSourceOsm)}（${escapeHtml(osm)}）`)
    if (openFares && t.cardSourceOpenData) parts.push(escapeHtml(t.cardSourceOpenData))
    if (!parts.length) return ""
    return `<p class="sc-src">${parts.join(" · ")}</p>`
  }

  function shell(code, info, platforms) {
    const t = s()
    const fallbackBg = typeof lineColor === "function" ? lineColor() : "#4b5563"
    const aaPal = cardHeaderPalette(code, fallbackBg)
    const hasBg = Boolean(ALL_STATION_COLORS[code])
    host.style.setProperty("--sc-bg", aaPal.primary)
    host.style.setProperty("--sc-fg", aaPal.fg)
    host.style.setProperty("--sc-mosaic", mosaicDataUriFromPalette(hasBg ? code : `${code}-${fallbackBg}`, aaPal))
    const termCfg = typeof termini === "function" ? termini(code) : null
    const singleTag = termCfg?.platforms === 1
      ? `<span class="sc-single-plat">${escapeHtml(t.singlePlatform)}</span>`
      : ""
    const hasExits = Boolean(info?.exits?.length)
    const hasExitLandmarks = hasExits && info.exits.some((e) => (e.landmarks ?? []).length > 0)
    const exitsTitle = hasExitLandmarks ? t.cardExitsTitle : t.cardExitsTitleNoLm
    const hasFac = Boolean(info?.facilities?.length || info?.amenities?.length)
    return (
      `<div class="scard-head" data-ink="${aaPal.darkInk ? "dark" : "light"}">` +
      `<div class="scard-names"><b id="scard-title">${escapeHtml(name(code))}${singleTag}</b><span>${escapeHtml(nameEn(code))}</span></div>` +
      `<button type="button" class="btn sc-close" aria-label="${escapeHtml(t.cardClose)}">×</button>` +
      `</div>` +
      navHtml(code) +
      `<div class="scard-body">` +
      transitHtml(code, info) +
      `<section class="sc-trains"><h3>${escapeHtml(t.cardTrainsTitle)}</h3><div class="scard-trains"></div></section>` +
      platformsHtml(code, platforms, info) +
      fareSectionHtml(code) +
      (hasExits ? `<section class="sc-exits"><h3>${escapeHtml(exitsTitle)}</h3>${exitsHtml(info)}</section>` : "") +
      (hasFac ? `<section class="sc-fac"><h3>${escapeHtml(t.cardFacilities)}</h3>${facilitiesHtml(info)}</section>` : "") +
      documentsHtml(info) +
      sourcesHtml() +
      `</div>`
    )
  }

  // Only the live part is rewritten, and only when its markup changed.
  function update(payload = {}) {
    if (!openCode) return
    const node = host.querySelector(".scard-trains")
    if (!node) return
    const html = trainsHtml(payload)
    if (node.dataset.html !== html) {
      node.dataset.html = html
      node.innerHTML = html
    }
  }

  function setDestination(destCode) {
    if (!openCode || !destCode || destCode === openCode) return
    fareDest = destCode
    const panel = host.querySelector(".sc-fare-panel")
    if (panel) panel.innerHTML = farePanelHtml(openCode, destCode)
  }

  // Typing filters the exit list without rebuilding it: rows are shown or
  // hidden, and an exit whose landmark matched is opened.
  function applyFilter(value) {
    const t = s()
    const needle = normalizeQuery(value)
    const items = [...host.querySelectorAll(".sc-exit-item")]
    let shown = 0
    for (const item of items) {
      const hit = !needle || (item.dataset.search ?? "").includes(needle)
      item.hidden = !hit
      if (hit) shown += 1
      const head = item.querySelector(".sc-exit-head")
      const panel = item.querySelector(".sc-exit-panel")
      if (!head || !panel) continue
      if (needle && hit) {
        head.setAttribute("aria-expanded", "true")
        panel.hidden = false
      } else if (needle) {
        head.setAttribute("aria-expanded", "false")
        panel.hidden = true
      }
    }
    const streetChips = [...host.querySelectorAll(".sc-street-chip")]
    let streetShown = 0
    for (const chip of streetChips) {
      const hit = !needle || (chip.dataset.search ?? "").includes(needle)
      chip.hidden = !hit
      if (hit) streetShown += 1
    }
    const streetsDetails = host.querySelector(".sc-streets")
    if (streetsDetails) {
      if (needle && streetShown > 0) {
        streetsDetails.hidden = false
        streetsDetails.open = true
      } else if (needle) {
        streetsDetails.hidden = true
        streetsDetails.open = false
      } else {
        streetsDetails.hidden = false
      }
    }
    const none = host.querySelector(".sc-filter-none")
    if (none) {
      none.hidden = shown > 0 || streetShown > 0
      none.textContent = t.cardExitsFilterNone
    }
  }

  function toggleExit(head) {
    const panel = host.querySelector(`#${CSS.escape(head.getAttribute("aria-controls") ?? "")}`)
    if (!panel) return
    const open = head.getAttribute("aria-expanded") === "true"
    head.setAttribute("aria-expanded", String(!open))
    panel.hidden = open
  }

  function open(code, payload = {}) {
    const wasClosed = openCode === null
    if (wasClosed) returnFocus = document.activeElement
    openCode = code
    openMeta = payload.meta ?? null
    openFares = payload.fares ?? null
    host.hidden = false
    host.dataset.code = code
    host.innerHTML = shell(code, payload.info ?? null, payload.platforms ?? null)
    update(payload)
    if (wasClosed) host.querySelector(".sc-close")?.focus()
  }

  function close() {
    if (openCode === null) return false
    openCode = null
    openMeta = null
    openFares = null
    host.hidden = true
    host.replaceChildren()
    delete host.dataset.code
    host.style.removeProperty("--sc-bg")
    host.style.removeProperty("--sc-fg")
    host.style.removeProperty("--sc-mosaic")
    const target = returnFocus
    returnFocus = null
    if (target && typeof target.focus === "function" && document.contains(target)) target.focus()
    return true
  }

  return {
    isOpen: () => openCode !== null,
    code: () => openCode,
    adjacent: () => currentAdj(openCode),
    open,
    update,
    close,
    setDestination,
    applyFilter,
    toggleExit,
  }
}

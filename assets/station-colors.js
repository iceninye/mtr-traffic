// Station colours, taken verbatim from the two public Chinese Wikipedia pages
// `Module:Adjacent stations/港鐵` and `Template:港鐵車站顏色`, which are
// CC BY-SA 4.0. See NOTICE.md section 5 and docs/mtr_code_artifact.md for the
// source tables. Nothing here comes from any operator-internal document.
//
// `bg` is the colour the operator paints the station with on wayfinding
// signage; `fg` is the text colour published to sit on top of it. The diagram
// never puts text on `bg` (names sit outside the capsule in var(--text)), so
// `fg` is kept for anything that does (the selected-train badge).
//
// The published colours are not chosen to be legible as a large fill on a
// near-white or near-black background: measured against the page background,
// `bg` at full opacity still fails 3:1 for 5 stations on the dark theme and 20
// on the light one. So the capsule is drawn with two guards:
//
//   1. a theme-aware outline (`stroke: var(--text)`), which is what makes the
//      shape readable everywhere (16.68 dark / 15.19 light against the page);
//   2. `capsuleColor()` below, which keeps the hue and saturation and moves
//      only the lightness as far as needed for the painted capsule to clear 3:1
//      against the page background (WCAG 1.4.11, non-text contrast).
//
// Pure data and pure functions: no DOM, so tools/validate_model.mjs can assert
// the contrast floor offline.

/** Tuen Ma Line route colour, from `Module:Adjacent stations/港鐵`. */
export const TML_LINE_COLOR = "#9a3b26"

/** Codes and spellings follow `data/tml-network.json`; order is WKS -> TUM. */
export const STATION_COLORS = {
  WKS: { bg: "#954535", fg: "#ffffff" },
  MOS: { bg: "#e0b0ff", fg: "#000000" },
  HEO: { bg: "#87cefa", fg: "#000000" },
  TSH: { bg: "#48d1cc", fg: "#000000" },
  SHM: { bg: "#fbec5d", fg: "#000000" },
  CIO: { bg: "#ffbf00", fg: "#000000" },
  STW: { bg: "#ffc0cb", fg: "#000000" },
  CKT: { bg: "#ffd280", fg: "#000000" },
  TAW: { bg: "#05117e", fg: "#ffffff" },
  HIK: { bg: "#8fbe6c", fg: "#182f4f" },
  DIH: { bg: "#000000", fg: "#ffffff" },
  KAT: { bg: "#ff8c00", fg: "#000000" },
  SUW: { bg: "#d08a00", fg: "#000000" },
  TKW: { bg: "#a9e2f3", fg: "#000000" },
  HOM: { bg: "#a2cf5a", fg: "#000000" },
  HUH: { bg: "#f08080", fg: "#000000" },
  ETS: { bg: "#ffff00", fg: "#000000" },
  AUS: { bg: "#b45529", fg: "#ffffff" },
  NAC: { bg: "#f0ee86", fg: "#000000" },
  MEF: { bg: "#1e90ff", fg: "#ffffff" },
  TWW: { bg: "#a81c07", fg: "#ffffff" },
  KSR: { bg: "#cc5500", fg: "#ffffff" },
  YUL: { bg: "#40f5f5", fg: "#000000" },
  LOP: { bg: "#ffb3bf", fg: "#000000" },
  TIS: { bg: "#fc8a17", fg: "#000000" },
  SIH: { bg: "#7fffd4", fg: "#000000" },
  TUM: { bg: "#035f94", fg: "#ffffff" },
}

/** Must match `body`/`:root` backgrounds in assets/app.css. */
export const THEME_BG = { dark: "#070b14", light: "#f4f6f9" }

/** How solid the capsule paint is: 70 % of the station colour. */
export const CAPSULE_ALPHA = 0.7

/** Non-text contrast floor for the painted capsule against the page. */
export const MIN_CAPSULE_CONTRAST = 3

export function hexToRgb(value) {
  const hex = String(value).trim().replace(/^#/, "")
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex
  if (!/^[0-9a-f]{6}$/i.test(full)) return null
  const n = Number.parseInt(full, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function rgbToHex(rgb) {
  return `#${rgb
    .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"))
    .join("")}`
}

function channelLinear(value) {
  const s = value / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

/** WCAG 2.x relative luminance of a hex string or an [r, g, b] array. */
export function relativeLuminance(color) {
  const rgb = typeof color === "string" ? hexToRgb(color) : color
  if (!rgb) return 0
  const [r, g, b] = rgb.map(channelLinear)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 2.x contrast ratio between two colours (1..21). */
export function contrastRatio(a, b) {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/** `a` at weight `t`, `b` underneath: what `opacity: t` paints over `b`. */
function blend(over, under, t) {
  return over.map((v, i) => v * t + under[i] * (1 - t))
}

export function rgbToHsl(rgb) {
  const [r, g, b] = rgb.map((v) => v / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60
    else if (max === g) h = ((b - r) / d + 2) * 60
    else h = ((r - g) / d + 4) * 60
  }
  return [h, s, l]
}

export function hslToRgb(hsl) {
  const [h, s, l] = hsl
  if (s === 0) {
    const v = l * 255
    return [v, v, v]
  }
  const hueToRgb = (n) => {
    const k = (n + (h / 30)) % 12
    const a = s * Math.min(l, 1 - l)
    return 255 * (l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1))))
  }
  return [hueToRgb(0), hueToRgb(8), hueToRgb(4)]
}

/** The colour actually painted under a `CAPSULE_ALPHA` fill on this theme. */
export function paintedCapsule(bg, dark) {
  const over = hexToRgb(bg)
  const under = hexToRgb(THEME_BG[dark ? "dark" : "light"])
  if (!over || !under) return bg
  return rgbToHex(blend(over, under, CAPSULE_ALPHA))
}

const floorCache = new Map()

/**
 * Capsule fill for one station on one theme: the published colour, with only
 * its lightness moved (hue and saturation untouched) until the painted result
 * clears `MIN_CAPSULE_CONTRAST` against the theme background. Colours that
 * already pass are returned untouched.
 */
export function capsuleColor(bg, dark = false) {
  const key = `${bg}|${dark ? 1 : 0}`
  const cached = floorCache.get(key)
  if (cached) return cached
  const themeBg = THEME_BG[dark ? "dark" : "light"]
  const rgb = hexToRgb(bg)
  const under = hexToRgb(themeBg)
  let out = bg
  if (rgb && under && contrastRatio(blend(rgb, under, CAPSULE_ALPHA), themeBg) < MIN_CAPSULE_CONTRAST) {
    const [h, s, l] = rgbToHsl(rgb)
    // Near-black page: lift. Near-white page: drop. A plain scan beats a binary
    // search here because contrast is not monotone in lightness (a mid grey can
    // sit at the same luminance as the page and pass back out again).
    const toward = dark ? 1 : 0
    const step = (toward - l) / 200
    for (let value = l; dark ? value <= 1 : value >= 0; value += step) {
      const candidate = hslToRgb([h, s, value])
      if (contrastRatio(blend(candidate, under, CAPSULE_ALPHA), themeBg) >= MIN_CAPSULE_CONTRAST) {
        out = rgbToHex(candidate)
        break
      }
      out = rgbToHex(candidate)
    }
  }
  floorCache.set(key, out)
  return out
}

/** Capsule outline colour for a theme: the page's own text colour. */
export const CAPSULE_RING = { dark: "#e6edf5", light: "#16202c" }

/** Text colour to use on top of a published `bg` (from the same source table). */
export function stationText(color) {
  return STATION_COLORS[color]?.fg || "#ffffff"
}

/** All 98 unique MTR heavy-rail stations from Template:港鐵車站顏色 (CC BY-SA 4.0). */
export const ALL_STATION_COLORS = {
  ADM: { bg: "#3a86d4", fg: "#ffffff" },
  AIR: { bg: "#808080", fg: "#000000" },
  AUS: { bg: "#b45529", fg: "#ffffff" },
  AWE: { bg: "#ffffff", fg: "#000000" },
  CAB: { bg: "#c8a2c8", fg: "#000000" },
  CEN: { bg: "#aa0000", fg: "#ffffff" },
  CHH: { bg: "#27408b", fg: "#ffffff" },
  CHW: { bg: "#38510e", fg: "#ffffff" },
  CIO: { bg: "#ffbf00", fg: "#000000" },
  CKT: { bg: "#ffd280", fg: "#000000" },
  CSW: { bg: "#b5a265", fg: "#000000" },
  DIH: { bg: "#000000", fg: "#ffffff" },
  DIS: { bg: "#005533", fg: "#d4af37" },
  ETS: { bg: "#ffff00", fg: "#000000" },
  EXC: { bg: "#94a8b0", fg: "#ffffff" },
  FAN: { bg: "#9acd32", fg: "#ffffff" },
  FOH: { bg: "#4b8842", fg: "#ffffff" },
  FOT: { bg: "#ffa500", fg: "#ffffff" },
  HAH: { bg: "#2ea9df", fg: "#000000" },
  HEO: { bg: "#87cefa", fg: "#000000" },
  HFC: { bg: "#c01204", fg: "#ffffff" },
  HIK: { bg: "#8fbe6c", fg: "#182f4f" },
  HKU: { bg: "#b8da89", fg: "#000000" },
  HOK: { bg: "#fffafa", fg: "#000000" },
  HOM: { bg: "#a2cf5a", fg: "#000000" },
  HUH: { bg: "#f08080", fg: "#000000" },
  JOR: { bg: "#69b72b", fg: "#ffffff" },
  KAT: { bg: "#ff8c00", fg: "#000000" },
  KET: { bg: "#95d0d0", fg: "#000000" },
  KOB: { bg: "#c80815", fg: "#ffffff" },
  KOT: { bg: "#007fff", fg: "#ffffff" },
  KOW: { bg: "#aca28a", fg: "#000000" },
  KSR: { bg: "#cc5500", fg: "#ffffff" },
  KWF: { bg: "#015437", fg: "#ffffff" },
  KWH: { bg: "#ffef00", fg: "#000000" },
  KWT: { bg: "#ffffff", fg: "#000000" },
  LAK: { bg: "#bb2200", fg: "#ffffff" },
  LAT: { bg: "#0083be", fg: "#ffffff" },
  LCK: { bg: "#e04300", fg: "#ffffff" },
  LET: { bg: "#ff7f00", fg: "#ffffff" },
  LHP: { bg: "#826f79", fg: "#ffffff" },
  LMC: { bg: "#009e9b", fg: "#ffffff" },
  LOF: { bg: "#579e2f", fg: "#000000" },
  LOP: { bg: "#ffb3bf", fg: "#000000" },
  LOW: { bg: "#8dc476", fg: "#ffffff" },
  MEF: { bg: "#1e90ff", fg: "#ffffff" },
  MKK: { bg: "#006400", fg: "#ffffff" },
  MOK: { bg: "#be2700", fg: "#ffffff" },
  MOS: { bg: "#e0b0ff", fg: "#000000" },
  NAC: { bg: "#f0ee86", fg: "#000000" },
  NOP: { bg: "#e86220", fg: "#000000" },
  NTK: { bg: "#a4bf8b", fg: "#ffffff" },
  OCP: { bg: "#00bfff", fg: "#ffffff" },
  OLY: { bg: "#4584c4", fg: "#000000" },
  POA: { bg: "#f28500", fg: "#000000" },
  PRE: { bg: "#8674a1", fg: "#ffffff" },
  QUB: { bg: "#00918c", fg: "#ffffff" },
  RAC: { bg: "#15ae69", fg: "#ffffff" },
  SHM: { bg: "#fbec5d", fg: "#000000" },
  SHS: { bg: "#f6a600", fg: "#ffffff" },
  SHT: { bg: "#bb7796", fg: "#ffffff" },
  SHW: { bg: "#ffd280", fg: "#6b4513" },
  SIH: { bg: "#7fffd4", fg: "#000000" },
  SKM: { bg: "#669933", fg: "#ffffff" },
  SKW: { bg: "#191970", fg: "#ffffff" },
  SOH: { bg: "#74b11b", fg: "#ffffff" },
  SSP: { bg: "#016258", fg: "#ffffff" },
  STW: { bg: "#ffc0cb", fg: "#000000" },
  SUN: { bg: "#808080", fg: "#c0c0c0" },
  SUW: { bg: "#d08a00", fg: "#000000" },
  SWH: { bg: "#ffcc00", fg: "#000000" },
  SYP: { bg: "#8b7ba0", fg: "#000000" },
  TAK: { bg: "#bb2200", fg: "#ffffff" },
  TAP: { bg: "#976e9a", fg: "#ffffff" },
  TAW: { bg: "#05117e", fg: "#ffffff" },
  TIH: { bg: "#ff7d00", fg: "#000000" },
  TIK: { bg: "#dcd144", fg: "#000000" },
  TIS: { bg: "#fc8a17", fg: "#000000" },
  TKO: { bg: "#e60012", fg: "#ffffff" },
  TKW: { bg: "#a9e2f3", fg: "#000000" },
  TSH: { bg: "#48d1cc", fg: "#000000" },
  TST: { bg: "#ffef00", fg: "#000000" },
  TSW: { bg: "#bb2200", fg: "#ffffff" },
  TSY: { bg: "#a1c6ca", fg: "#000000" },
  TUC: { bg: "#6a5acd", fg: "#000000" },
  TUM: { bg: "#035f94", fg: "#ffffff" },
  TWH: { bg: "#a2b741", fg: "#ffffff" },
  TWO: { bg: "#c89f05", fg: "#ffffff" },
  TWW: { bg: "#a81c07", fg: "#ffffff" },
  UNI: { bg: "#00bfff", fg: "#ffffff" },
  WAC: { bg: "#e1eb2b", fg: "#000000" },
  WCH: { bg: "#ffff00", fg: "#000000" },
  WHA: { bg: "#aecff0", fg: "#000000" },
  WKS: { bg: "#954535", fg: "#ffffff" },
  WTS: { bg: "#ffff00", fg: "#000000" },
  YAT: { bg: "#ffef00", fg: "#000000" },
  YMT: { bg: "#cccccc", fg: "#000000" },
  YUL: { bg: "#40f5f5", fg: "#000000" },
}

export function stationColor(code) {
  return ALL_STATION_COLORS[code] ?? null
}

/** Pick #ffffff or #000000 whichever gives higher WCAG contrast on bg (>= 4.58:1 for every sRGB color). */
export function cardHeaderText(bg) {
  return contrastRatio("#ffffff", bg) >= contrastRatio("#000000", bg) ? "#ffffff" : "#000000"
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v))
}

function guardTextContrast(hsl, fg, floor = 4.65, groutRgb = [0, 0, 0], groutAlpha = 0.16) {
  let [h, s, l] = hsl
  const wrap = (deg) => ((deg % 360) + 360) % 360
  const ok = (hex) => {
    const base = hexToRgb(hex)
    const grouted = blend(groutRgb, base, groutAlpha)
    return contrastRatio(fg, base) >= floor && contrastRatio(fg, grouted) >= floor
  }
  let hex = rgbToHex(hslToRgb([wrap(h), clamp01(s), clamp01(l)]))
  if (ok(hex)) return hex
  const darkInk = relativeLuminance(fg) < 0.2
  const step = darkInk ? 0.01 : -0.01
  for (let i = 1; i <= 90; i += 1) {
    hex = rgbToHex(hslToRgb([wrap(h), clamp01(s), clamp01(l + step * i)]))
    if (ok(hex)) return hex
  }
  return hex
}

/**
 * WCAG AA (>= 4.5:1) 70/25/5 mosaic palette for any MTR station card header.
 * Keeps the published station background hue/saturation while picking optimal
 * high-contrast ink and guarding every mosaic tile (+ grout blend) >= 4.5:1.
 */
export function cardHeaderPalette(code, fallbackBg = "#4b5563") {
  const bg = ALL_STATION_COLORS[code]?.bg ?? fallbackBg
  const fg = cardHeaderText(bg)
  const darkInk = relativeLuminance(fg) < 0.2
  const [h, s, l] = rgbToHsl(hexToRgb(bg) ?? [75, 85, 99])
  const groutRgb = l < 0.08 ? [255, 255, 255] : [0, 0, 0]
  const groutAlpha = l < 0.08 ? 0.12 : 0.16
  const grout = l < 0.08 ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.16)"
  const primary = guardTextContrast([h, s, l], fg, 4.6, groutRgb, groutAlpha)
  if (l < 0.08) {
    return {
      primary,
      transA: guardTextContrast([h, s, 0.11], fg, 4.6, groutRgb, groutAlpha),
      transB: guardTextContrast([h, s, 0.16], fg, 4.6, groutRgb, groutAlpha),
      accent: guardTextContrast([h, s, 0.22], fg, 4.6, groutRgb, groutAlpha),
      fg,
      grout,
      groutRgb,
      groutAlpha,
      darkInk,
    }
  }
  return {
    primary,
    transA: guardTextContrast([h - 4, clamp01(s * 0.96), clamp01(l - 0.065)], fg, 4.6, groutRgb, groutAlpha),
    transB: guardTextContrast(
      darkInk ? [h + 5, clamp01(s * 0.92), clamp01(l + 0.06)] : [h + 7, clamp01(s * 1.05), clamp01(l - 0.035)],
      fg,
      4.6,
      groutRgb,
      groutAlpha,
    ),
    accent: guardTextContrast(
      darkInk ? [h + 10, clamp01(s + 0.12), clamp01(l + 0.11)] : [h - 10, clamp01(s + 0.15), clamp01(l + 0.07)],
      fg,
      4.6,
      groutRgb,
      groutAlpha,
    ),
    fg,
    grout,
    groutRgb,
    groutAlpha,
    darkInk,
  }
}

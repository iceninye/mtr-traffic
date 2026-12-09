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

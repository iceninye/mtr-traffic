// Multi-line MTR UI metadata, theme-aware WCAG palette helper, and DAG
// dual-track layout engine. Pure functions (no DOM) so validate_model.mjs
// can verify palettes and branch/parallel geometry offline.

import { THEME_BG, contrastRatio, hexToRgb, hslToRgb, rgbToHex, rgbToHsl } from "./station-colors.js"

// Diagram layout constants shared between app.js and offline geometry tests.
export const PAD_TOP = 36
export const PAD_BOTTOM = 40
export const MIN_GAP = 72
export const PX_PER_KM = 24
export const TRACK_UP_X = 26
export const TRACK_DN_X = 56
export const NAME_X = 84
export const BRANCH_UP_X = 84
export const BRANCH_DN_X = 110
export const BRANCH_NAME_X = 126
export const SBEND_LEN = 38

export const LINE_COLORS = {
  TML: "#9A3B26",
  AEL: "#00888A",
  DRL: "#F173AC",
  EAL: "#53B7E8",
  ISL: "#007DC5",
  KTL: "#00AB4E",
  SIL: "#BAC429",
  TCL: "#F7943E",
  TKL: "#7D499D",
  TWL: "#E2231A",
  LR: "#D3A809",
  HSR: "#9D968D",
}

export const LINE_SHORT = {
  LR: "輕鐵",
  HSR: "高鐵",
  TML: "屯馬綫",
  AEL: "機場快綫",
  DRL: "迪士尼綫",
  EAL: "東鐵綫",
  ISL: "港島綫",
  KTL: "觀塘綫",
  SIL: "南港島綫",
  TCL: "東涌綫",
  TKL: "將軍澳綫",
  TWL: "荃灣綫",
}

export const LINE_COMPACT = {
  LR: "輕鐵",
  HSR: "高鐵",
  TML: "屯馬",
  AEL: "機快",
  DRL: "迪士",
  EAL: "東鐵",
  ISL: "港島",
  KTL: "觀塘",
  SIL: "南港",
  TCL: "東涌",
  TKL: "將軍",
  TWL: "荃灣",
}

// Public interchanges across all 10 heavy rail lines, Light Rail and HSR
// (including signed pedestrian transfers such as ETS<->TST, CEN<->HOK, AUS<->HSR).
export const ALL_INTERCHANGES = {
  TUM: [["LR", LINE_COLORS.LR]],
  SIH: [["LR", LINE_COLORS.LR]],
  TIS: [["LR", LINE_COLORS.LR]],
  YUL: [["LR", LINE_COLORS.LR]],
  MEF: [["TWL", LINE_COLORS.TWL], ["TML", LINE_COLORS.TML]],
  NAC: [["TCL", LINE_COLORS.TCL], ["TML", LINE_COLORS.TML]],
  AUS: [["HSR", LINE_COLORS.HSR]],
  ETS: [["TWL", LINE_COLORS.TWL]],
  TST: [["TML", LINE_COLORS.TML]],
  HUH: [["EAL", LINE_COLORS.EAL], ["TML", LINE_COLORS.TML]],
  HOM: [["KTL", LINE_COLORS.KTL], ["TML", LINE_COLORS.TML]],
  DIH: [["KTL", LINE_COLORS.KTL], ["TML", LINE_COLORS.TML]],
  TAW: [["EAL", LINE_COLORS.EAL], ["TML", LINE_COLORS.TML]],
  ADM: [["TWL", LINE_COLORS.TWL], ["ISL", LINE_COLORS.ISL], ["EAL", LINE_COLORS.EAL], ["SIL", LINE_COLORS.SIL]],
  CEN: [["TWL", LINE_COLORS.TWL], ["ISL", LINE_COLORS.ISL], ["TCL", LINE_COLORS.TCL], ["AEL", LINE_COLORS.AEL]],
  HOK: [["TCL", LINE_COLORS.TCL], ["AEL", LINE_COLORS.AEL], ["TWL", LINE_COLORS.TWL], ["ISL", LINE_COLORS.ISL]],
  KOW: [["TCL", LINE_COLORS.TCL], ["AEL", LINE_COLORS.AEL], ["HSR", LINE_COLORS.HSR]],
  TSY: [["TCL", LINE_COLORS.TCL], ["AEL", LINE_COLORS.AEL]],
  SUN: [["TCL", LINE_COLORS.TCL], ["DRL", LINE_COLORS.DRL]],
  LAK: [["TWL", LINE_COLORS.TWL], ["TCL", LINE_COLORS.TCL]],
  YMT: [["TWL", LINE_COLORS.TWL], ["KTL", LINE_COLORS.KTL]],
  MOK: [["TWL", LINE_COLORS.TWL], ["KTL", LINE_COLORS.KTL]],
  PRE: [["TWL", LINE_COLORS.TWL], ["KTL", LINE_COLORS.KTL]],
  KOT: [["EAL", LINE_COLORS.EAL], ["KTL", LINE_COLORS.KTL]],
  YAT: [["KTL", LINE_COLORS.KTL], ["TKL", LINE_COLORS.TKL]],
  TIK: [["KTL", LINE_COLORS.KTL], ["TKL", LINE_COLORS.TKL]],
  NOP: [["ISL", LINE_COLORS.ISL], ["TKL", LINE_COLORS.TKL]],
  QUB: [["ISL", LINE_COLORS.ISL], ["TKL", LINE_COLORS.TKL]],
}

export function interchangesFor(stationCode, currentLine = "TML") {
  const list = ALL_INTERCHANGES[stationCode] ?? []
  return list.filter(([line]) => line !== currentLine)
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}

function wrapHue(h) {
  return ((h % 360) + 360) % 360
}

function blend(overHex, underHex, alpha) {
  const a = hexToRgb(overHex)
  const b = hexToRgb(underHex)
  if (!a || !b) return overHex
  return rgbToHex(a.map((v, i) => v * alpha + b[i] * (1 - alpha)))
}

const MUTED_INK = { dark: "#8b9bad", light: "#546070" }

function tuneStroke(h, s, startL, bg, dark) {
  const muted = MUTED_INK[dark ? "dark" : "light"]
  const ok = (hex) => contrastRatio(hex, bg) >= 3.2 && contrastRatio(muted, blend(hex, bg, 0.16)) >= 4.5
  let best = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), clamp(startL, 0, 1)]))
  if (ok(best)) return best
  const step = dark ? 0.01 : -0.01
  for (let i = 1; i <= 90; i += 1) {
    const l = clamp(startL + step * i, 0.08, 0.92)
    const cand = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), l]))
    best = cand
    if (ok(cand)) return cand
  }
  // Try opposite direction if first pass exhausted (e.g. bright line colour on dark page washing out muted ink).
  for (let i = 1; i <= 90; i += 1) {
    const l = clamp(startL - step * i, 0.08, 0.92)
    const cand = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), l]))
    if (ok(cand)) return cand
  }
  return best
}

function tuneInk(h, s, startL, strokeHex, bg, dark) {
  const tint = blend(strokeHex, bg, 0.14)
  const ok = (hex) => contrastRatio(hex, bg) >= 4.6 && contrastRatio(hex, tint) >= 4.6
  let best = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), clamp(startL, 0, 1)]))
  if (ok(best)) return best
  const step = dark ? 0.01 : -0.01
  for (let i = 1; i <= 95; i += 1) {
    const l = clamp(startL + step * i, 0.05, 0.95)
    const cand = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), l]))
    best = cand
    if (ok(cand)) return cand
  }
  return best
}

function tunePill(lineHex) {
  const [h, s, l] = rgbToHsl(hexToRgb(lineHex) ?? [154, 59, 38])
  const whiteRatio = contrastRatio(lineHex, "#ffffff")
  const darkRatio = contrastRatio(lineHex, "#16202c")
  if (whiteRatio >= 4.5) return { pillBg: lineHex, pillInk: "#ffffff" }
  if (darkRatio >= 4.5) return { pillBg: lineHex, pillInk: "#16202c" }
  // Prefer darkening slightly so brand colours stay rich with crisp white ink,
  // or brightening a little if already light.
  const goDark = whiteRatio >= darkRatio * 0.72
  const ink = goDark ? "#ffffff" : "#16202c"
  const step = goDark ? -0.01 : 0.01
  let bg = lineHex
  for (let i = 1; i <= 60; i += 1) {
    const cand = rgbToHex(hslToRgb([wrapHue(h), clamp(s, 0, 1), clamp(l + step * i, 0.08, 0.92)]))
    bg = cand
    if (contrastRatio(cand, ink) >= 4.55) return { pillBg: cand, pillInk: ink }
  }
  return { pillBg: bg, pillInk: ink }
}

const paletteCache = new Map()

/**
 * Compute theme-aware WCAG-safe direction strokes, header inks, and active
 * line-switcher pill colours derived from an official MTR line hex colour.
 */
export function linePalette(lineHex, dark = true) {
  const key = `${lineHex}|${dark ? 1 : 0}`
  const hit = paletteCache.get(key)
  if (hit) return hit
  const bg = THEME_BG[dark ? "dark" : "light"]
  const [h, s, l] = rgbToHsl(hexToRgb(lineHex) ?? [154, 59, 38])
  let compH = wrapHue(h + 180)
  // Keep complement away from the amber/yellow gap-warning band (42°–62°).
  if (compH >= 42 && compH <= 62) compH = 210
  const strokeS = clamp(s, 0.35, 0.85)
  const up = tuneStroke(h, strokeS, l, bg, dark)
  const down = tuneStroke(compH, strokeS, l, bg, dark)
  const upInk = tuneInk(h, strokeS, l, up, bg, dark)
  const downInk = tuneInk(compH, strokeS, l, down, bg, dark)
  const { pillBg, pillInk } = tunePill(lineHex)
  const out = { up, down, upInk, downInk, pillBg, pillInk }
  paletteCache.set(key, out)
  return out
}

// Cubic Bezier evaluation helpers.
function cubicAt(p0, p1, p2, p3, t) {
  const u = 1 - t
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
}

function solveCubicTForY(y0, y1, y2, y3, targetY) {
  const ascending = y3 >= y0
  let lo = 0
  let hi = 1
  for (let i = 0; i < 20; i += 1) {
    const mid = (lo + hi) / 2
    const y = cubicAt(y0, y1, y2, y3, mid)
    if ((ascending ? y < targetY : y > targetY)) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

// Evaluate point (x, y) on a polyline/cubic segment descriptor.
function evalCurve(seg, f) {
  const t = clamp(f, 0, 1)
  if (seg.kind === "line") {
    return { x: seg.x0 + (seg.x1 - seg.x0) * t, y: seg.y0 + (seg.y1 - seg.y0) * t }
  }
  if (seg.kind === "bezier") {
    return {
      x: cubicAt(seg.x0, seg.cx1, seg.cx2, seg.x1, t),
      y: cubicAt(seg.y0, seg.cy1, seg.cy2, seg.y1, t),
    }
  }
  // Composite segment: array of sub-segments weighted by vertical span.
  const totalDy = seg.parts.reduce((acc, p) => acc + Math.abs(p.y1 - p.y0), 0) || 1
  let left = t * totalDy
  for (const part of seg.parts) {
    const dy = Math.abs(part.y1 - part.y0)
    if (left <= dy || part === seg.parts.at(-1)) {
      const local = dy > 0 ? clamp(left / dy, 0, 1) : 0
      return evalCurve(part, local)
    }
    left -= dy
  }
  return { x: seg.x1, y: seg.y1 }
}

function evalCurveXForY(seg, targetY) {
  if (seg.kind === "line") return seg.x0
  if (seg.kind === "bezier") {
    const t = solveCubicTForY(seg.y0, seg.cy1, seg.cy2, seg.y1, targetY)
    return cubicAt(seg.x0, seg.cx1, seg.cx2, seg.x1, t)
  }
  for (const part of seg.parts) {
    const lo = Math.min(part.y0, part.y1)
    const hi = Math.max(part.y0, part.y1)
    if (targetY >= lo - 0.5 && targetY <= hi + 0.5) {
      return evalCurveXForY(part, targetY)
    }
  }
  const midY = (seg.y0 + seg.y1) / 2
  return Math.abs(targetY - seg.y0) <= Math.abs(targetY - seg.y1) ? seg.x0 : seg.x1
}

function curveToPathD(seg) {
  if (seg.kind === "line") {
    return `M${seg.x0} ${seg.y0} L${seg.x1} ${seg.y1}`
  }
  if (seg.kind === "bezier") {
    return `M${seg.x0} ${seg.y0} C${seg.cx1} ${seg.cy1} ${seg.cx2} ${seg.cy2} ${seg.x1} ${seg.y1}`
  }
  const cmds = [`M${seg.parts[0].x0} ${seg.parts[0].y0}`]
  for (const part of seg.parts) {
    if (part.kind === "line") cmds.push(`L${part.x1} ${part.y1}`)
    else cmds.push(`C${part.cx1} ${part.cy1} ${part.cx2} ${part.cy2} ${part.x1} ${part.y1}`)
  }
  return cmds.join(" ")
}

/**
 * Compute unified dual-track SVG DAG layout for any MTR line.
 *
 * Orientation rule: UP destination(s) are always at the TOP, so the left
 * track (UP) always runs upward and the right track (DOWN) always runs downward.
 */
export function computeLineLayout(lineConfig, model, { racActive = false } = {}) {
  const routes = lineConfig?.routes ?? []
  const optional = new Set(lineConfig?.optionalStations ?? [])
  const upSign = model.dirSign ? model.dirSign("UP") : -1

  // Trunk station order from TOP (UP end) to BOTTOM (DOWN end).
  const trunk = upSign < 0 ? [...model.order] : [...model.order].reverse()
  const trunkSet = new Set(trunk)

  // Inspect non-optional alternate routes for Y-fork branches (e.g. TKL LHP, EAL LMC).
  const branchGroups = new Map() // branchCode -> { junction, stations, isParallel: false }
  const parallelBypass = new Map() // optCode -> { top, bottom, beside: [...] }
  const nonOptRoutes = routes.filter((r) => !r.routeTag)
  const mainSet = new Set(trunk)

  for (const r of nonOptRoutes) {
    // Normalize route stations in top-to-bottom order (same visual orientation as trunk).
    const seq = r.dir === "UP" ? [...r.stations].reverse() : [...r.stations]
    for (let i = 0; i < seq.length; i += 1) {
      const code = seq[i]
      if (mainSet.has(code) || optional.has(code)) continue
      // Find the junction station where this branch attaches to the trunk.
      let junction = null
      for (let j = i + 1; j < seq.length; j += 1) {
        if (mainSet.has(seq[j])) { junction = seq[j]; break }
      }
      if (!junction) {
        for (let j = i - 1; j >= 0; j -= 1) {
          if (mainSet.has(seq[j])) { junction = seq[j]; break }
        }
      }
      if (!junction) continue
      if (!branchGroups.has(code)) branchGroups.set(code, { junction, stations: [code], attach: i < seq.indexOf(junction) ? "above" : "below" })
    }
  }

  // Inspect optional parallel bypass routes (e.g. EAL RAC between UNI and SHT).
  if (racActive && optional.size > 0) {
    for (const r of routes) {
      if (!r.routeTag) continue
      const seq = r.dir === "UP" ? [...r.stations].reverse() : [...r.stations]
      for (let i = 0; i < seq.length; i += 1) {
        const code = seq[i]
        if (!optional.has(code) || parallelBypass.has(code)) continue
        const top = i > 0 ? seq[i - 1] : null
        const bottom = i < seq.length - 1 ? seq[i + 1] : null
        if (!top || !bottom) continue
        const ti = trunk.indexOf(top)
        const bi = trunk.indexOf(bottom)
        const [lo, hi] = ti < bi ? [ti, bi] : [bi, ti]
        const beside = lo >= 0 && hi > lo ? trunk.slice(lo + 1, hi) : []
        parallelBypass.set(code, { top: trunk[lo], bottom: trunk[hi], beside })
      }
    }
  }

  // Build top-to-bottom visualOrder inserting Y-fork branches above/below their
  // junction and active parallel bypass stations inside their bypass span.
  const parallelSet = new Set(parallelBypass.keys())
  const besideSet = new Set()
  for (const bp of parallelBypass.values()) {
    for (const b of bp.beside) besideSet.add(b)
  }

  const visualOrder = []
  const branchSet = new Set([...branchGroups.keys(), ...parallelSet])
  const insertedBranch = new Set()
  const insertedParallel = new Set()

  for (const code of trunk) {
    for (const [bCode, info] of branchGroups) {
      if (info.junction === code && info.attach === "above" && !insertedBranch.has(bCode)) {
        visualOrder.push(bCode)
        insertedBranch.add(bCode)
      }
    }
    visualOrder.push(code)
    for (const [bCode, info] of branchGroups) {
      if (info.junction === code && info.attach === "below" && !insertedBranch.has(bCode)) {
        visualOrder.push(bCode)
        insertedBranch.add(bCode)
      }
    }
    // Insert parallel bypass station right after its `beside` station (e.g. FOT -> RAC -> SHT).
    for (const [pCode, bp] of parallelBypass) {
      if (!insertedParallel.has(pCode) && bp.beside.at(-1) === code) {
        visualOrder.push(pCode)
        insertedParallel.add(pCode)
      }
    }
  }

  const tunnelPairs = new Set()
  for (const tun of lineConfig?.tunnels ?? []) {
    if (tun?.from && tun?.to) {
      tunnelPairs.add(`${tun.from}>${tun.to}`)
      tunnelPairs.add(`${tun.to}>${tun.from}`)
    }
  }

  // Compute y positions for every row in visualOrder.
  const stationY = new Map()
  const stationTrackX = new Map()
  let y = PAD_TOP
  for (let i = 0; i < visualOrder.length; i += 1) {
    const code = visualOrder[i]
    if (i > 0) {
      const prev = visualOrder[i - 1]
      let gap = MIN_GAP
      if (parallelSet.has(code)) {
        gap = MIN_GAP
      } else if (parallelBypass.size > 0 && besideSet.has(code)) {
        // Leave enough room for the S-bend out of UNI before FOT row.
        gap = 74
      } else if (parallelBypass.size > 0 && parallelSet.has(prev)) {
        // Leave enough room for the S-bend back into SHT after RAC row.
        gap = 74
      } else if (branchGroups.has(prev) && branchGroups.get(prev).junction === code) {
        const hopKm = model.hop(prev, code)?.km ?? 1.5
        gap = Math.max(74, Math.min(108, hopKm * PX_PER_KM * 0.6))
      } else if (branchGroups.has(code)) {
        gap = MIN_GAP
      } else if (trunkSet.has(prev) && trunkSet.has(code)) {
        const hopKm = model.hop(prev, code)?.km ?? Math.abs((model.km(code) ?? 0) - (model.km(prev) ?? 0))
        gap = Math.max(MIN_GAP, hopKm * PX_PER_KM)
        if (tunnelPairs.has(`${prev}>${code}`)) gap = Math.max(gap, 86)
      } else {
        let prevTrunk = null
        for (let k = i - 1; k >= 0; k -= 1) if (trunkSet.has(visualOrder[k])) { prevTrunk = visualOrder[k]; break }
        if (prevTrunk) {
          const hopKm = model.hop(prevTrunk, code)?.km ?? 1.5
          gap = Math.max(MIN_GAP, hopKm * PX_PER_KM * 0.65)
          if (tunnelPairs.has(`${prevTrunk}>${code}`)) gap = Math.max(gap, 86)
        }
      }
      y += gap
    }
    stationY.set(code, y)
    const isBranch = branchSet.has(code)
    stationTrackX.set(code, isBranch ? { UP: BRANCH_UP_X, DOWN: BRANCH_DN_X } : { UP: TRACK_UP_X, DOWN: TRACK_DN_X })
  }

  const rows = visualOrder.map((code) => {
    const isBranch = branchSet.has(code)
    const hasParallelBeside = besideSet.has(code)
    const tx = stationTrackX.get(code)
    const capsuleX = isBranch ? BRANCH_UP_X - 9 : TRACK_UP_X - 9
    const capsuleW = isBranch ? BRANCH_DN_X - BRANCH_UP_X + 18 : TRACK_DN_X - TRACK_UP_X + 18
    const nameX = isBranch || hasParallelBeside ? BRANCH_NAME_X : NAME_X
    return {
      code,
      y: stationY.get(code),
      isBranch,
      isParallel: parallelSet.has(code),
      hasParallelBeside,
      upX: tx.UP,
      downX: tx.DOWN,
      capsuleX,
      capsuleW,
      nameX,
      junction: branchGroups.get(code)?.junction ?? null,
    }
  })

  // Build active track edges (top-to-bottom canonical pairs) with exact SVG paths.
  const edges = []
  const edgeSegMap = new Map() // `${a}>${b}|${dir}` -> seg

  function addEdge(topCode, botCode, kind, info = {}) {
    const y0 = stationY.get(topCode)
    const y1 = stationY.get(botCode)
    if (y0 == null || y1 == null) return
    const tx0 = stationTrackX.get(topCode)
    const tx1 = stationTrackX.get(botCode)
    const segs = {}
    const paths = {}
    for (const dir of ["UP", "DOWN"]) {
      const x0 = tx0[dir]
      const x1 = tx1[dir]
      let seg
      if (kind === "trunk") {
        seg = { kind: "line", x0, y0, x1, y1 }
      } else if (kind === "fork") {
        const midY = (y0 + y1) / 2
        seg = { kind: "bezier", x0, y0, cx1: x0, cy1: midY, cx2: x1, cy2: midY, x1, y1 }
      } else if (kind === "parallel-in") {
        // S-bend right below UNI (topCode) so rail is vertical at xBranch beside FOT.
        const bendEnd = Math.min(y1, y0 + SBEND_LEN)
        const dy = bendEnd - y0
        const bendPart = { kind: "bezier", x0, y0, cx1: x0, cy1: y0 + dy * 0.53, cx2: x1, cy2: y0 + dy * 0.47, x1, y1: bendEnd }
        seg = bendEnd < y1
          ? { kind: "composite", x0, y0, x1, y1, parts: [bendPart, { kind: "line", x0: x1, y0: bendEnd, x1, y1 }] }
          : bendPart
      } else {
        // parallel-out: vertical down from RAC to SHT - SBEND_LEN, then S-bend back to trunk.
        const bendStart = Math.max(y0, y1 - SBEND_LEN)
        const dy = y1 - bendStart
        const bendPart = { kind: "bezier", x0, y0: bendStart, cx1: x0, cy1: bendStart + dy * 0.53, cx2: x1, cy2: bendStart + dy * 0.47, x1, y1 }
        seg = bendStart > y0
          ? { kind: "composite", x0, y0, x1, y1, parts: [{ kind: "line", x0, y0, x1: x0, y1: bendStart }, bendPart] }
          : bendPart
      }
      segs[dir] = seg
      paths[dir] = curveToPathD(seg)
      edgeSegMap.set(`${topCode}>${botCode}|${dir}`, { seg, reversed: false })
      edgeSegMap.set(`${botCode}>${topCode}|${dir}`, { seg, reversed: true })
    }
    const km = model.hop(topCode, botCode)?.km ?? Math.abs((model.km(botCode) ?? 0) - (model.km(topCode) ?? 0))
    edges.push({ from: topCode, to: botCode, kind, isBranch: kind !== "trunk", km, segs, paths, ...info })
  }

  for (let i = 0; i < trunk.length - 1; i += 1) {
    addEdge(trunk[i], trunk[i + 1], "trunk")
  }
  for (const [bCode, info] of branchGroups) {
    if (info.attach === "above") addEdge(bCode, info.junction, "fork", { branchCode: bCode })
    else addEdge(info.junction, bCode, "fork", { branchCode: bCode })
  }
  for (const [pCode, bp] of parallelBypass) {
    addEdge(bp.top, pCode, "parallel-in", { branchCode: pCode })
    addEdge(pCode, bp.bottom, "parallel-out", { branchCode: pCode })
  }

  // Adjacency list for shortestPath() across active edges.
  const adj = new Map()
  for (const code of visualOrder) adj.set(code, [])
  for (const e of edges) {
    adj.get(e.from)?.push({ to: e.to, km: e.km })
    adj.get(e.to)?.push({ to: e.from, km: e.km })
  }

  function edgePoint(fromCode, toCode, dir, f) {
    const entry = edgeSegMap.get(`${fromCode}>${toCode}|${dir}`)
    if (!entry) {
      const yA = stationY.get(fromCode)
      const yB = stationY.get(toCode)
      const txA = stationTrackX.get(fromCode)?.[dir] ?? (dir === "UP" ? TRACK_UP_X : TRACK_DN_X)
      if (yA == null && yB == null) return { x: txA, y: PAD_TOP }
      if (yA == null) return { x: stationTrackX.get(toCode)?.[dir] ?? txA, y: yB }
      if (yB == null) return { x: txA, y: yA }
      const txB = stationTrackX.get(toCode)?.[dir] ?? txA
      return { x: txA + (txB - txA) * clamp(f, 0, 1), y: yA + (yB - yA) * clamp(f, 0, 1) }
    }
    const t = entry.reversed ? 1 - clamp(f, 0, 1) : clamp(f, 0, 1)
    return evalCurve(entry.seg, t)
  }

  function edgeXForY(fromCode, toCode, dir, targetY) {
    const entry = edgeSegMap.get(`${fromCode}>${toCode}|${dir}`)
    if (!entry) return stationTrackX.get(fromCode)?.[dir] ?? (dir === "UP" ? TRACK_UP_X : TRACK_DN_X)
    return evalCurveXForY(entry.seg, targetY)
  }

  function shortestPath(fromCode, toCode) {
    if (!fromCode || !toCode || !adj.has(fromCode) || !adj.has(toCode)) return null
    if (fromCode === toCode) return [fromCode]
    const dist = new Map([[fromCode, 0]])
    const prev = new Map()
    const unvisited = new Set(visualOrder)
    while (unvisited.size) {
      let best = null
      let bestD = Infinity
      for (const node of unvisited) {
        const d = dist.get(node) ?? Infinity
        if (d < bestD) { bestD = d; best = node }
      }
      if (best === null || best === toCode) break
      unvisited.delete(best)
      for (const nb of adj.get(best) ?? []) {
        if (!unvisited.has(nb.to)) continue
        const nd = bestD + nb.km
        if (nd < (dist.get(nb.to) ?? Infinity)) {
          dist.set(nb.to, nd)
          prev.set(nb.to, best)
        }
      }
    }
    if (!prev.has(toCode)) return null
    const path = [toCode]
    let cur = toCode
    while (cur !== fromCode) {
      cur = prev.get(cur)
      path.push(cur)
    }
    return path.reverse()
  }

  const height = (visualOrder.length ? stationY.get(visualOrder.at(-1)) : PAD_TOP) + PAD_BOTTOM
  const branchStationSet = branchSet

  return {
    trunk,
    visualOrder,
    rows,
    edges,
    stationY,
    stationTrackX,
    branchSet: branchStationSet,
    parallelSet,
    besideSet,
    height,
    edgePoint,
    edgeXForY,
    shortestPath,
    isBranchEdge(fromCode, toCode) {
      return branchStationSet.has(fromCode) || branchStationSet.has(toCode)
    },
  }
}

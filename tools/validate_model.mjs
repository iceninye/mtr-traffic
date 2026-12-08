// Offline checks of the running-time model and tracker (no network).
//   node tools/validate_model.mjs
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { createModel, directionOf, measuredHeadways } from "../lib/tml-model.js"
import { createTracker, follow } from "../lib/tml-motion.js"
import { segmentMinutes } from "../lib/mtr-estimate.js"
import { STRINGS } from "../assets/strings.js"
import { CAPSULE_ALPHA, CAPSULE_RING, MIN_CAPSULE_CONTRAST, STATION_COLORS, THEME_BG, capsuleColor, contrastRatio, hexToRgb, paintedCapsule, rgbToHsl } from "../assets/station-colors.js"
import { DWELL_SEC, TURN_MIN_SEC, buildSchedule, hhmm, passedCount } from "../assets/train-schedule.js"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"))
const net = read("data/tml-network.json")
const track = read("data/tml-track.json")
const model = createModel(net, track)
let failed = 0
const check = (ok, message) => {
  if (!ok) {
    console.error(`✗ ${message}`)
    failed += 1
  }
}

// Geometry comes from the OSM track only.
check(model.order.length === 27 && model.order[0] === "TUM" && model.order[26] === "WKS", "order TUM..WKS")
check(Math.abs(model.totalKm - 56.26) < 0.05, `total km ${model.totalKm}`)
check(Math.abs(model.hop("TUM", "SIH").km - 1.97) < 0.01, "TUM-SIH is 1.97 km")
check(model.hop("SIH", "TUM").km === model.hop("TUM", "SIH").km, "hop distance is symmetric")
check(model.runSec("TUM", "SIH") === Math.max(30, segmentMinutes(1967.2) * 60), "run time starts from the open two-speed rule")
check(STRINGS.tc.hopLabel(1.97) === "~2 km", "1.97 km shows as ~2 km")
check(STRINGS.tc.hopLabel(0.75) === "~1 km", "short hops show at least ~1 km")
check(STRINGS.tc.hopLabel(8.92) === "~9 km", "8.92 km shows as ~9 km")

// Without track data the straight-line spacing is used.
const bare = createModel(net, null)
check(Math.abs(bare.totalKm - 56.26) < 6, `fallback total km ${bare.totalKm}`)

// A train never moves backwards, and the position is continuous.
const down = { path: model.order, t0Ms: 0, dest: "WKS" }
let prev = -1
let maxStep = 0
for (let s = -30; s < 6000; s += 0.25) {
  const pos = model.position(down, s * 1000)
  if (prev >= 0) {
    check(pos.km >= prev - 1e-9, `DOWN train went backwards at ${s}s`)
    maxStep = Math.max(maxStep, pos.km - prev)
  }
  prev = pos.km
}
check(maxStep < 0.05, `position jumps ${maxStep} km in 0.25 s`)
const up = { path: [...model.order].reverse(), t0Ms: 0, dest: "TUM" }
prev = 1e9
for (let s = 0; s < 6000; s += 0.5) {
  const pos = model.position(up, s * 1000)
  check(pos.km <= prev + 1e-9, `UP train went forwards at ${s}s`)
  prev = pos.km
}
check(directionOf(down.path, model) === "DOWN" && directionOf(up.path, model) === "UP", "direction from path")
const trip = model.cumArrival(down.path).at(-1) / 60
check(trip > 60 && trip < 85, `end-to-end ${trip.toFixed(1)} min`)

// Calibration: a feed whose run time is 60 s shorter than the prior pulls the
// model toward it, and a saved state restores the same correction. learn()
// measures the residual against the PRIOR run time, so the feed's own run time
// is fixed here; feeding the corrected value back would run away to the clamp.
const learner = createModel(net, track)
const base = learner.runSec("TUM", "SIH")
const obs = (station, dueAt) => ({ station, dueAt, ttnt: 3, timeType: "A", source: "" })
const feedRun = createModel(net, track).runSec("SIH", "TIS") - 60
for (let i = 0; i < 80; i += 1) {
  const t0 = 1_000_000 + i * 600_000
  learner.learn([{ path: ["TUM", "SIH", "TIS"], obs: [obs("SIH", t0 + 30_000), obs("TIS", t0 + 30_000 + (feedRun + 30) * 1000)] }])
}
check(learner.runSec("SIH", "TIS") < createModel(net, track).runSec("SIH", "TIS") - 20, "learning shortens a too-long hop")
check(learner.runSec("TUM", "SIH") === base, "learning one hop leaves others alone")
const restored = createModel(net, track)
restored.importLearned(JSON.parse(JSON.stringify(learner.exportLearned())))
check(restored.runSec("SIH", "TIS") < createModel(net, track).runSec("SIH", "TIS") - 20, "learned state round-trips")
restored.importLearned({ bad: { sum: 1, n: -3 }, worse: "x" })
check(Number.isFinite(restored.runSec("SIH", "TIS")), "corrupt saved state is ignored")

// Headway is measured from feed due times only.
const hw = measuredHeadways([
  ...[0, 300, 600].map((d) => ({ station: "MEF", dir: "DOWN", dueAt: d * 1000 })),
  ...[0, 360, 720].map((d) => ({ station: "NAC", dir: "DOWN", dueAt: d * 1000 })),
  ...[0, 360].map((d) => ({ station: "AUS", dir: "DOWN", dueAt: d * 1000 })),
  { station: "MEF", dir: "UP", dueAt: 5 },
])
check(hw.DOWN === 360 && hw.UP === null, `measured headways ${JSON.stringify(hw)}`)

// The animation clock does not depend on the frame rate.
const at = (hz) => {
  let x = 0
  let v = 0
  for (let i = 0; i < hz * 20; i += 1) [x, v] = follow(x, v, 100, 1 / hz)
  return x
}
check(Math.abs(at(60) - at(120)) < 0.2 && Math.abs(at(30) - at(120)) < 0.5, "spring is frame-rate independent")
const [, vmax] = follow(0, 0, 1e6, 5)
check(vmax <= 0.3 + 1e-9, "clock catch-up is capped at 0.3 s/s")

// Tracker: identity holds across snapshots, and runs never go backwards.
const tracker = createTracker(model)
const arrive = (t0, i) => ({ station: model.order[i], dueAt: t0 + model.cumArrival(model.order)[i] * 1000, ttnt: 5, timeType: "A", source: "" })
const train = (t0) => ({ path: model.order, dest: "WKS", plat: "2", obs: [arrive(t0, 7), arrive(t0, 8)] })
const T = 5_000_000
tracker.update({ fallback: [train(T)], headwayOf: () => 300 }, T + 100_000)
const id = tracker.runs[0]?.id
check(Boolean(id), "tracker creates a run")
let last = -1
for (let s = 100; s < 400; s += 20) {
  const ms = T + s * 1000
  if (s % 60 === 0) tracker.update({ fallback: [train(T + (s % 120 === 0 ? 4000 : -4000))], headwayOf: () => 300 }, ms)
  const shown = tracker.frame(ms)
  check(shown.length === 1 && shown[0].id === id, "run keeps its identity")
  check(shown[0].km >= last - 1e-9, "tracked run went backwards")
  last = shown[0].km
}

// A saved calibration must come back unchanged. learn() measures the residual
// against the PRIOR run time, so the feed is given one fixed run time here; at
// steady state n sits at 1 / (1 - LEARN_DECAY), and a cap below that would
// shrink every correction on every page load.
const steadyRun = createModel(net, track).runSec("SIH", "TIS") + 40
const steady = createModel(net, track)
for (let i = 0; i < 600; i += 1) {
  const at = 1_000_000 + i * 600_000
  const dueA = at + 30_000
  const dueB = dueA + (steadyRun + 30) * 1000
  steady.learn([{ path: ["TUM", "SIH", "TIS"], obs: [obs("SIH", dueA), obs("TIS", dueB)] }])
}
const saved = steady.exportLearned()
check(saved["SIH>TIS"].n > 66, `steady-state n reaches the decay ceiling (got ${saved["SIH>TIS"].n})`)
check(steady.correction("SIH", "TIS") < 179, `steady-state correction is not saturated at the clamp (got ${steady.correction("SIH", "TIS").toFixed(2)})`)
const back = createModel(net, track)
back.importLearned(JSON.parse(JSON.stringify(saved)))
check(
  Math.abs(back.correction("SIH", "TIS") - steady.correction("SIH", "TIS")) < 0.5,
  `steady-state round-trip keeps the correction (${steady.correction("SIH", "TIS").toFixed(3)} -> ${back.correction("SIH", "TIS").toFixed(3)})`,
)

// The ceiling still bounds a hand-edited or corrupted count.
const wild = createModel(net, track)
wild.importLearned({ "SIH>TIS": { sum: 4000, n: 1000 } })
check(wild.exportLearned()["SIH>TIS"].n <= 67, `implausible saved n is capped at the ceiling (got ${wild.exportLearned()["SIH>TIS"].n})`)
check(wild.correction("SIH", "TIS") < 4000 / (1000 + 8), `implausible saved n is not trusted (got ${wild.correction("SIH", "TIS").toFixed(4)})`)
check(Number.isFinite(wild.runSec("SIH", "TIS")), "capped state still yields a finite run time")

/* ------------------------------------------- one train's arrival readout */

// A full-line trip leaving at T0, placed by the model alone, then read out at
// three different clocks. Nothing here touches the network: the times come from
// the same primitives the app uses.
const BASE = 1_767_000_000_000
const tripCum = model.cumArrival(model.order)
const fullRun = (t0, dir = "DOWN", dest = "WKS", path = model.order) => ({
  id: "x1",
  dir,
  dest,
  t0,
  passes: new Map(),
  train: { path, dest, obs: [] },
  pos: { phase: "run", from: path[1], to: path[2] },
})
const schedCtx = (over = {}) => ({
  model,
  routes: net.routes,
  observations: [],
  measured: {},
  newestAt: BASE,
  now: BASE,
  ...over,
})
const boardObs = (station, dest, dueAt) => ({ station, dest, dueAt, observedAt: dueAt, ttnt: 0, timeType: "A", source: "" })

const T0 = BASE
const nowMid = T0 + tripCum[12] * 1000
const arriveWks = T0 + tripCum[26] * 1000
const plain = fullRun(T0)
const sched = buildSchedule(plain, schedCtx({ now: nowMid }))

check(sched.leg.length === 27 && sched.term === "WKS" && !sched.shortTrip, "a full-line train is timed at all 27 stations")
for (let i = 1; i < sched.leg.length; i += 1) {
  const gap = (sched.leg[i].at - sched.leg[i - 1].at) / 1000
  check(Number.isFinite(gap), `leg time ${i} is a real clock time`)
  check(gap >= DWELL_SEC - 1e-6, `station ${i} follows station ${i - 1} by at least a dwell (got ${gap.toFixed(1)}s)`)
}

// The readout is a function of the fitted departure, not of the frame rate: a
// later clock moves the past/future split and nothing else.
const later = buildSchedule(plain, schedCtx({ now: nowMid + 90_000 }))
check(sched.leg.every((row, i) => row.at === later.leg[i].at), "arrival times do not depend on when they are drawn")
check(passedCount(sched.leg, nowMid) <= passedCount(later.leg, nowMid + 90_000), "the passed count does not shrink with the clock")
check(passedCount(sched.leg, nowMid) + 2 <= passedCount(buildSchedule(plain, schedCtx({ now: nowMid + 600_000 })).leg, nowMid + 600_000), "ten more minutes puts two more stations behind the train")
check(passedCount(sched.leg, nowMid) === 13, `13 stations are behind at the mid-line clock (got ${passedCount(sched.leg, nowMid)})`)

// Boundaries: before the train starts, between two stations, after the terminus.
for (const [label, at] of [["before service", T0 - 600_000], ["mid-line", T0 + tripCum[13] * 1000], ["past the terminus", arriveWks + 300_000]]) {
  const edge = buildSchedule(plain, schedCtx({ now: at, newestAt: at }))
  check(edge.leg.every((row) => Number.isFinite(row.at)), `${label}: no missing time`)
  check(edge.leg.every((row, i) => i === 0 || row.at >= edge.leg[i - 1].at), `${label}: the leg never runs backwards`)
}

// Tier 1: the opposite platform publishes a departure after the buffer, so the
// return leg starts at that published minute.
const want = arriveWks + TURN_MIN_SEC * 1000
const tier1 = buildSchedule(plain, schedCtx({
  now: arriveWks - 60_000,
  newestAt: arriveWks - 60_000,
  observations: [boardObs("WKS", "TUM", want + 45_000), boardObs("TUM", "WKS", want + 900_000)],
}))
check(tier1.returnSource === "board", `tier 1 anchors on a published departure (got ${tier1.returnSource})`)
check(tier1.return?.[0]?.at === want + 45_000, "the return leg starts at that published time")
check(tier1.return.length === 27 && tier1.return[0].code === "WKS" && tier1.return[26].code === "TUM", "the return leg runs the whole line back")

// Tier 2: no published departure is left, but the platform's own spacing is —
// step the last one forward by whole headways.
const tier2 = buildSchedule(plain, schedCtx({
  now: arriveWks - 60_000,
  newestAt: arriveWks - 60_000,
  observations: [want - 100_000, want - 250_000, want - 400_000, want - 550_000].map((due) => boardObs("WKS", "TUM", due)),
}))
check(tier2.returnSource === "cadence", `tier 2 falls back to the measured cadence (got ${tier2.returnSource})`)
check(tier2.leave === want + 50_000, `tier 2 lands one headway after the last reading (got ${(tier2.leave - want) / 1000}s past the buffer)`)
check((tier2.leave - (want - 100_000)) % 150_000 === 0, "tier 2 steps in whole headways")

// Tier 3: nothing on that platform. A line-wide headway still fixes the cadence
// of the answer; with nothing at all, there is simply no return leg.
const tier3 = buildSchedule(plain, schedCtx({ now: arriveWks - 60_000, newestAt: arriveWks - 60_000, measured: { UP: 420, DOWN: 360 } }))
check(tier3.returnSource === "model", `tier 3 states the degradation (got ${tier3.returnSource})`)
check(tier3.leave === want, "tier 3 uses the public buffer and nothing else")
const tier0 = buildSchedule(plain, schedCtx({ now: arriveWks - 60_000, newestAt: arriveWks - 60_000 }))
check(tier0.returnSource === "none" && tier0.return === null, "with no opposite platform data there is no return leg")

for (const [label, sc] of [["tier 1", tier1], ["tier 2", tier2], ["tier 3", tier3]]) {
  check(sc.leave >= sc.arriveTerm + TURN_MIN_SEC * 1000 - 1e-6, `${label} never turns around faster than ${TURN_MIN_SEC}s`)
  check(sc.return.every((row) => row.tilde === true), `${label} marks every return time as an estimate`)
  check(sc.return.every((row, i) => i === 0 || row.at >= sc.return[i - 1].at), `${label} return leg moves forward`)
}

// A train that stops short of a terminus has no published evidence of what it
// does next, so nothing is invented for it.
const shortPath = model.order.slice(0, model.order.indexOf("TWW") + 1)
const short = buildSchedule(fullRun(T0, "DOWN", "TWW", shortPath), schedCtx({ now: nowMid, observations: [boardObs("WKS", "TUM", want)] }))
check(short.shortTrip && short.return === null && short.returnSource === "none", "a short trip has no return leg")
check(short.leg.length === shortPath.length && short.leg.every((row) => shortPath.includes(row.code)), "a short trip is timed only where it actually goes")

// What wins per station: this page's own sighting, then the board, then model.
const mixed = fullRun(T0)
mixed.passes.set(model.order[3], T0 + tripCum[3] * 1000 + 20_000)
mixed.train.obs = [boardObs(model.order[4], "WKS", T0 + tripCum[4] * 1000 + 5_000), boardObs(model.order[3], "WKS", T0 + tripCum[3] * 1000)]
const ranked = buildSchedule(mixed, schedCtx({ now: nowMid }))
check(ranked.leg[3].kind === "seen", "a pass this page drew beats the board")
check(ranked.leg[4].kind === "board", "a published board reading beats the model")
check(ranked.leg[26].kind === "model", "a station beyond the boards is still model-projected")
check(hhmm(0) === "08:00", "times are shown in Hong Kong time")
check(hhmm(Number.NaN) === "—", "an unknown time is a dash, never NaN")
check(STRINGS.tc.tilde("09:12") === "~09:12", "return-leg times carry the estimate mark")
check(!/時間表|timetable|渡線|crossover/i.test(JSON.stringify(Object.keys(STRINGS.tc))), "the new wording names no internal data")

/* ------------------------------------------------------ station capsules */

const codeList = Object.keys(STATION_COLORS)
check(codeList.length === 27, `27 published station colours (got ${codeList.length})`)
check(model.order.every((code) => STATION_COLORS[code]), "every station on the line has a colour")
check(codeList.every((code) => model.order.includes(code)), "no colour is listed for a station off the line")
check(CAPSULE_ALPHA === 0.7, "capsules are painted at alpha 0.7")

for (const dark of [false, true]) {
  const theme = dark ? THEME_BG.dark : THEME_BG.light
  let worst = Infinity
  for (const [code, color] of Object.entries(STATION_COLORS)) {
    const hex = capsuleColor(color.bg, dark)
    const ratio = contrastRatio(paintedCapsule(hex, dark), theme)
    worst = Math.min(worst, ratio)
    check(ratio >= MIN_CAPSULE_CONTRAST - 0.02, `${code} capsule clears 3:1 on the ${dark ? "dark" : "light"} page (got ${ratio.toFixed(2)})`)
    const [h0, s0] = rgbToHsl(hexToRgb(color.bg))
    const [h1, s1] = rgbToHsl(hexToRgb(hex))
    check(Math.abs(h0 - h1) < 1, `${code} keeps its hue (${dark ? "dark" : "light"})`)
    check(Math.abs(s0 - s1) < 0.02, `${code} keeps its saturation (${dark ? "dark" : "light"})`)
  }
  check(worst >= MIN_CAPSULE_CONTRAST - 0.02, `worst capsule contrast on the ${dark ? "dark" : "light"} page is ${worst.toFixed(2)}`)
}

/* -------------------------------- the colours the stylesheet actually paints */

// assets/app.css is the single source for both direction lines and every word in
// the two time columns, so the ratios are read back out of the sheet here instead
// of trusted from a spreadsheet. A token the light page does not redefine falls
// back to the dark value, which is how the cascade behaves.
const css = readFileSync(join(root, "assets/app.css"), "utf8")
const lightAt = css.indexOf("@media (prefers-color-scheme: light)")
check(lightAt > 0, "the stylesheet has a light-theme block")
const darkSheet = css.slice(0, lightAt)
const over = (fg, bg, t) => {
  const a = hexToRgb(fg)
  const b = hexToRgb(bg)
  return a.map((v, i) => v * t + b[i] * (1 - t))
}
const sheetVar = (name, dark) => {
  const pattern = new RegExp(`--${name}:\\s*([^;\\s]+)`)
  if (dark) return (pattern.exec(darkSheet) || [])[1] || null
  // The light page inherits anything it does not redefine, so fall back to :root.
  return (pattern.exec(css.slice(lightAt)) || pattern.exec(darkSheet) || [])[1] || null
}

const wash = /\.diagram\[data-pick="1"\] \.dg-col \{[^}]*opacity:\s*([\d.]+)/.exec(css)
check(wash && Number(wash[1]) <= 0.17, `the picked-column wash stays light enough to read through (opacity ${wash ? wash[1] : "missing"})`)
check(!/\.(?:dg-ttnt\[data-tone="(?:past|none)"\]|dg-col)[^{]*\{[^}]*opacity:\s*0\.[2-9]/.test(css), "quiet times and pale columns never wash out the text below 4.5:1")
check(!/(?:\.dg-ttnt|\.pick \.pk-[\w-]+|\.alert b)[^{]*\{[^}]*(?::|,)\s*var\(--(?:warn|good|up|down)\)/.test(css), "words never take a raw brand colour")

for (const dark of [false, true]) {
  const label = dark ? "dark" : "light"
  const bg = sheetVar("bg", dark)
  const surfaces = {
    "page": bg,
    "picked warm column": over(sheetVar("up", dark), bg, Number(wash[1])),
    "picked cool column": over(sheetVar("down", dark), bg, Number(wash[1])),
    "alert band": over(sheetVar("warn", dark), sheetVar("panel", dark), 0.14),
    "info bar": sheetVar("panel-2", dark),
    "legend": sheetVar("panel", dark)
  }
  // Direction strokes are non-text UI, so they carry the 3:1 rule (WCAG 1.4.11).
  for (const name of ["up", "down"]) {
    const ratio = contrastRatio(sheetVar(name, dark), bg)
    check(ratio >= 3, `--${name} clears 3:1 as a stroke on the ${label} page (got ${ratio.toFixed(2)})`)
  }
  const ring = contrastRatio(CAPSULE_RING[dark ? "dark" : "light"], bg)
  check(ring >= 3, `the capsule ring reads on the ${label} page (got ${ring.toFixed(2)})`)
  // Every word colour, against every surface it can land on.
  for (const [where, under] of Object.entries(surfaces)) {
    for (const name of ["text", "muted", "warn-ink", "good-ink"]) {
      const ratio = contrastRatio(sheetVar(name, dark), under)
      check(ratio >= 4.5, `--${name} clears 4.5:1 on the ${label} ${where} (got ${ratio.toFixed(2)})`)
    }
  }
  // Column headers sit on their own 14% direction tint.
  for (const [name, tint] of [["up-ink", "up"], ["down-ink", "down"]]) {
    const ratio = contrastRatio(sheetVar(name, dark), over(sheetVar(tint, dark), bg, 0.14))
    check(ratio >= 4.5, `--${name} clears 4.5:1 on its own header tint on the ${label} page (got ${ratio.toFixed(2)})`)
  }
}

if (failed) process.exit(1)
console.log("✓ model ok: geometry, monotonic motion, calibration, headway, frame-rate independence, tracker identity")
console.log("✓ schedule ok: 27-station readout, three-tier turn-around, short trips, contrast-checked capsules and type")

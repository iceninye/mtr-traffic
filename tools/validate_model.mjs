// Offline checks of the running-time model and tracker (no network).
//   node tools/validate_model.mjs
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { createModel, directionOf, measuredHeadways } from "../lib/tml-model.js"
import { createTracker, follow } from "../lib/tml-motion.js"
import { segmentMinutes } from "../lib/mtr-estimate.js"
import { STRINGS } from "../assets/strings.js"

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

if (failed) process.exit(1)
console.log("✓ model ok: geometry, monotonic motion, calibration, headway, frame-rate independence, tracker identity")

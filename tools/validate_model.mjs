// Offline checks of the running-time model and tracker (no network).
//   node tools/validate_model.mjs
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { createModel, directionOf, kinematicRunSec, measuredHeadways, SHORT_TERMINAL_HOLD_SEC, TERMINAL_HOLD_SEC } from "../lib/tml-model.js"
import { createEdgeTracker, createTracker, follow, SAFE_SPACING_KM, TERMINAL_MIN_HOLD_SEC } from "../lib/tml-motion.js"
import { estimateTrains, setChainToleranceMs, setHopModel } from "../lib/mtr-estimate.js"
import { createNetwork } from "../lib/mtr-network.js"
import { STRINGS } from "../assets/strings.js"
import { cycleLineCode, nextTheme, normalizeQuery, reconcileLineOrder, resolveLineCode, resolveTheme, sortByDue } from "../assets/helpers.js"
import { BRANCH_UP_X, TRACK_UP_X, computeLineLayout, interchangesFor, linePalette } from "../assets/line-meta.js"
import { ALL_STATION_COLORS, CAPSULE_ALPHA, CAPSULE_RING, MIN_CAPSULE_CONTRAST, STATION_COLORS, THEME_BG, capsuleColor, cardHeaderPalette, cardHeaderText, contrastRatio, hexToRgb, paintedCapsule, rgbToHsl, stationColor } from "../assets/station-colors.js"
import { DWELL_SEC, SINGLE_PLAT_TURN_MIN_SEC, TURN_MIN_SEC, buildSchedule, hhmm, passedCount, turnMinSec } from "../assets/train-schedule.js"
import { hkToday, pickObservedTemp, weatherLine } from "../assets/weather.js"
import { adjacentInGraph, adjacentStations, defaultFareDest, exitBadgeHtml, lookupFare, mosaicPalette, mosaicSvg, mosaicTiles } from "../assets/station-card.js"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"))
const net = read("data/tml-network.json")
const track = read("data/tml-track.json")
const network = createNetwork(net)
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
check(model.runSec("TUM", "SIH") === kinematicRunSec(1967.2), "run time starts from the open kinematic prior")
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
check(trip >= 72 && trip <= 77, `end-to-end kinematic prior ${trip.toFixed(1)} min sits in 72–77 min`)

// Calibration: a feed whose run time is 40 s shorter than the prior pulls the
// model toward it, and a saved state restores the same correction. learn()
// requires fresh synchronized ttnt >= 1 readings.
const learner = createModel(net, track)
const base = learner.runSec("TUM", "SIH")
const obs = (station, dueAt, observedAt = dueAt - 180_000, ttnt = 3) => ({ station, dueAt, observedAt, ttnt, timeType: "A", source: "" })
const feedRun = createModel(net, track).runSec("SIH", "TIS") - 40
for (let i = 0; i < 80; i += 1) {
  const t0 = 1_000_000 + i * 600_000
  learner.learn([{ path: ["TUM", "SIH", "TIS"], obs: [obs("SIH", t0 + 30_000, t0), obs("TIS", t0 + 30_000 + (feedRun + 30) * 1000, t0)] }])
}
check(learner.runSec("SIH", "TIS") < createModel(net, track).runSec("SIH", "TIS") - 20, "learning shortens a too-long hop")
check(learner.runSec("TUM", "SIH") === base, "learning one hop leaves others alone")
const restored = createModel(net, track)
restored.importLearned(JSON.parse(JSON.stringify(learner.exportLearned())))
check(restored.runSec("SIH", "TIS") < createModel(net, track).runSec("SIH", "TIS") - 20, "learned state round-trips")
restored.importLearned({ bad: { sum: 1, n: -3 }, worse: "x" })
check(Number.isFinite(restored.runSec("SIH", "TIS")), "corrupt saved state is ignored")

// Reject ttnt === 0 and desynchronized board pairs in learn().
const guarded = createModel(net, track)
const beforeGuard = guarded.runSec("SIH", "TIS")
for (let i = 0; i < 40; i += 1) {
  const t0 = 2_000_000 + i * 60_000
  guarded.learn([{ path: ["TUM", "SIH", "TIS"], obs: [obs("SIH", t0, t0, 0), obs("TIS", t0 + 120_000, t0, 2)] }])
  guarded.learn([{ path: ["TUM", "SIH", "TIS"], obs: [obs("SIH", t0 + 180_000, t0, 3), obs("TIS", t0 + 300_000, t0 + 60_000, 5)] }])
}
check(guarded.runSec("SIH", "TIS") === beforeGuard, "learn() ignores ttnt=0 and unsynchronized (>25s) pairs")

// Headway is measured from feed due times only.
const hw = measuredHeadways([
  ...[0, 300, 600].map((d) => ({ station: "MEF", dir: "DOWN", dueAt: d * 1000, ttnt: d / 60 })),
  ...[0, 360, 720].map((d) => ({ station: "NAC", dir: "DOWN", dueAt: d * 1000, ttnt: d / 60 })),
  ...[0, 360].map((d) => ({ station: "AUS", dir: "DOWN", dueAt: d * 1000, ttnt: d / 60 })),
  { station: "MEF", dir: "UP", dueAt: 5, ttnt: 1 },
])
check(hw.DOWN > 330 && hw.DOWN < 380 && hw.UP === null, `measured headways ${JSON.stringify(hw)}`)

// Peak headway with local bunching (some stations at 120s, majority 160-180s)
// must stay in 2.7-4.0 min and never collapse to 2.0 min.
const peakReadings = []
const peakSpans = [120, 120, 120, 140, 140, 160, 160, 160, 160, 160, 160, 180, 180, 180, 180, 180, 180, 180, 200]
peakSpans.forEach((sp, idx) => {
  const sta = model.order[idx + 1]
  for (let k = 0; k < 4; k += 1) {
    peakReadings.push({ station: sta, dir: "DOWN", dueAt: (60 + k * sp) * 1000, ttnt: Math.round((60 + k * sp) / 60) })
  }
})
const peakHw = measuredHeadways(peakReadings)
check(peakHw.DOWN / 60 >= 2.65 && peakHw.DOWN / 60 <= 4.0, `peak trimmed-mean headway stays realistic (got ${(peakHw.DOWN / 60).toFixed(2)}m)`)
// Display rounding consistency: 4.0 min is busy, 4.1 min is off-peak.
check(Math.round((241 / 60) * 10) / 10 <= 4.0, "241s displays 4.0 min and counts as busy")
check(Math.round((244 / 60) * 10) / 10 > 4.0, "244s displays 4.1 min and counts as off-peak")

// Peak 2.7-min (162s) headway with whole-minute rounding and leading ttnt=0
// must stay >= 2.7 min (never dip to 2.6 min from ttnt=0 truncation).
for (let phaseTick = 0; phaseTick < 162; phaseTick += 9) {
  const simReadings = []
  for (let s = 1; s < 26; s += 1) {
    const sta = model.order[s]
    const phase = (phaseTick + s * 37) % 162
    for (let k = 0; k < 4; k += 1) {
      const rem = phase + k * 162
      const ttnt = Math.max(0, Math.round(rem / 60))
      simReadings.push({ station: sta, dir: "UP", dueAt: ttnt * 60_000, ttnt })
    }
  }
  const simHw = measuredHeadways(simReadings).UP
  const dispMin = Math.round((simHw / 60) * 10) / 10
  check(dispMin >= 2.7 && dispMin <= 3.0, `peak 162s with ttnt=0 truncation stays >= 2.7 min (got ${dispMin})`)
}

// Alternating full-line (WKS) + short-turn (HUH) trains every 3 min in core
// section must measure ~3 min, not 6 min.
const altReadings = []
for (let s = 1; s <= 10; s += 1) {
  const sta = model.order[s]
  ;[0, 3, 6, 9].forEach((m, idx) => {
    altReadings.push({ station: sta, dir: "UP", dest: idx % 2 === 0 ? "WKS" : "HUH", dueAt: m * 60_000, ttnt: m })
  })
}
const altHw = measuredHeadways(altReadings).UP
check(altHw >= 175 && altHw <= 190, `alternating full+short trains measure ~180s (got ${altHw})`)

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
const arrive = (t0, i) => ({ station: model.order[i], dueAt: t0 + model.cumArrival(model.order)[i] * 1000, observedAt: t0, ttnt: 5, timeType: "A", source: "" })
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

// Motion safety: same-direction minimum spacing, zero backward movement,
// non-dwell status when held outside a station, and single-poll missed-read coasting.
const safeTrk = createTracker(model)
const cumSafe = model.cumArrival(model.order)
const safeT0 = 8_000_000
const leadObsAt = safeT0 + cumSafe[9] * 1000 - 30_000
// Lead train held at station 9 (ttnt=0); trailing train 60s behind (> AGREE_SEC=55s)
// catches up toward station 9 and must stay >= SAFE_SPACING_KM behind.
const leadObs = [
  { station: model.order[9], dueAt: leadObsAt, observedAt: leadObsAt, ttnt: 0, timeType: "A", source: "" },
  { station: model.order[10], dueAt: safeT0 + cumSafe[10] * 1000, observedAt: leadObsAt, ttnt: 3, timeType: "A", source: "" },
]
const tailT0 = safeT0 + 60_000
const tailObs = [
  { station: model.order[9], dueAt: tailT0 + cumSafe[9] * 1000, observedAt: leadObsAt, ttnt: 1, timeType: "A", source: "" },
  { station: model.order[10], dueAt: tailT0 + cumSafe[10] * 1000, observedAt: leadObsAt, ttnt: 4, timeType: "A", source: "" },
]
safeTrk.update({
  fallback: [
    { path: model.order, dest: "WKS", plat: "2", obs: leadObs },
    { path: model.order, dest: "WKS", plat: "2", obs: tailObs },
  ],
  headwayOf: () => 180,
  boards: [{ station: model.order[9], observedAt: leadObsAt, trains: [{ dest: "WKS", ttnt: 0 }] }],
}, leadObsAt)
let prevTailKm = -Infinity
let minGapKm = Infinity
for (let dt = 0; dt <= 40; dt += 1) {
  const ms = leadObsAt + dt * 1000
  // Single missed poll at +30s (beyond old 25s COAST_MS, within new 45s COAST_MS).
  if (dt === 30) safeTrk.update({ fallback: [], headwayOf: () => 180 }, ms)
  const vis = safeTrk.frame(ms).filter((r) => r.dir === "DOWN").sort((a, b) => b.km - a.km)
  check(vis.length === 2, `both trains survive single missed poll at +${dt}s (got ${vis.length})`)
  if (vis.length === 2) {
    const gap = vis[0].km - vis[1].km
    minGapKm = Math.min(minGapKm, gap)
    check(vis[1].km >= prevTailKm - 1e-9, `trailing train never moves backwards at +${dt}s`)
    if (gap <= SAFE_SPACING_KM + 1e-6 && vis[1].km < model.km(model.order[9]) - 0.05) {
      check(vis[1].pos.phase !== "dwell", `held train outside station is not marked dwell at +${dt}s`)
    }
    prevTailKm = vis[1].km
  }
}
check(minGapKm >= SAFE_SPACING_KM - 1e-6, `minimum same-track spacing >= ${SAFE_SPACING_KM} km (got ${minGapKm.toFixed(3)})`)

// A saved calibration must come back unchanged at steady state (n ~ 67).
const steadyRun = createModel(net, track).runSec("SIH", "TIS") + 40
const steady = createModel(net, track)
for (let i = 0; i < 600; i += 1) {
  const atMs = 1_000_000 + i * 600_000
  const dueA = atMs + 180_000
  const dueB = dueA + (steadyRun + 30) * 1000
  steady.learn([{ path: ["TUM", "SIH", "TIS"], obs: [obs("SIH", dueA, atMs, 3), obs("TIS", dueB, atMs, 7)] }])
}
const saved = steady.exportLearned()
check(saved["SIH>TIS"].n > 66, `steady-state n reaches the decay ceiling (got ${saved["SIH>TIS"].n})`)
check(steady.correction("SIH", "TIS") < 74, `steady-state correction is not saturated at the clamp (got ${steady.correction("SIH", "TIS").toFixed(2)})`)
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
check(wild.correction("SIH", "TIS") <= 75, `implausible saved n is clamped (got ${wild.correction("SIH", "TIS").toFixed(4)})`)
check(Number.isFinite(wild.runSec("SIH", "TIS")), "capped state still yields a finite run time")

/* ------------------------------------------- v0.3.0 accuracy & stability */

// 1. Closed-loop 200-pass peak stress test (2.7 min headway, short-turn DIH,
//    whole-minute rounding): end-to-end duration must remain in 72–77 min.
{
  const simModel = createModel(net, track)
  const simEdge = createEdgeTracker(simModel)
  setHopModel((f, t) => simModel.arrivalGapMinutes(f, t))
  setChainToleranceMs(58_000)
  const trueCum = simModel.cumArrival(simModel.order)
  const baseT = 1_765_000_000_000
  for (let step = 0; step < 200; step += 1) {
    const nowMs = baseT + step * 20_500
    const rawObs = []
    for (let k = -35; k <= 10; k += 1) {
      const t0 = Math.floor(nowMs / 162_000) * 162_000 + k * 162_000
      const dest = Math.abs(k) % 4 === 1 ? "DIH" : "WKS"
      const endIdx = simModel.order.indexOf(dest)
      for (let i = 0; i < endIdx; i += 1) {
        const arrMs = t0 + trueCum[i] * 1000
        if (arrMs + (i > 0 ? 30_000 : 0) < nowMs) continue
        const remSec = Math.max(0, (arrMs - nowMs) / 1000)
        const ttnt = remSec <= 20 ? 0 : Math.ceil((remSec - 20) / 60)
        if (ttnt > 15) continue
        rawObs.push({
          line: "TML", station: simModel.order[i], dest, plat: "2", seq: "1",
          ttnt, dueAt: nowMs + ttnt * 60_000, observedAt: nowMs,
          delay: false, timeType: "A", source: "-", scheduled: false, exactTime: "", dueAtExact: true, viaRacecourse: false,
        })
      }
    }
    const bySta = new Map()
    for (const o of rawObs) { const l = bySta.get(o.station) ?? []; l.push(o); bySta.set(o.station, l) }
    const top4 = []
    for (const l of bySta.values()) {
      l.sort((a, b) => a.dueAt - b.dueAt)
      l.slice(0, 4).forEach((o, idx) => top4.push({ ...o, seq: String(idx + 1) }))
    }
    const pinned = simEdge.pin(top4)
    const chains = estimateTrains(network.routes_(), pinned, network.point.bind(network))
    simModel.learn(chains)
  }
  const endMin = simModel.cumArrival(simModel.order).at(-1) / 60
  check(endMin >= 72 && endMin <= 77, `closed-loop 200-pass peak trip time stays in 72–77 min (got ${endMin.toFixed(2)}m)`)
  setHopModel((f, t) => model.arrivalGapMinutes(f, t))
  setChainToleranceMs(65_000)
}

// 2. Order-preserving chaining with mid-line pull-out at HUH (must not cross
//    or steal downstream readings from through trains).
{
  setHopModel((f, t) => model.arrivalGapMinutes(f, t))
  const cum = model.cumArrival(model.order)
  const tBase = 1_766_000_000_000
  const etsIdx = model.order.indexOf("ETS")
  const huhIdx = model.order.indexOf("HUH")
  const homIdx = model.order.indexOf("HOM")
  const mk = (sta, dueAt, seq) => ({
    line: "TML", station: sta, dest: "WKS", plat: "2", seq: String(seq),
    ttnt: Math.max(1, Math.round((dueAt - tBase) / 60_000)),
    dueAt, observedAt: tBase, delay: false, timeType: "A", source: "-", scheduled: false, exactTime: "", dueAtExact: true, viaRacecourse: false,
  })
  // Through train A approaching ETS, mid-line pull-out B starting at HUH (+160s), through train C (+320s).
  const tA = tBase - cum[etsIdx] * 1000 + 60_000
  const tB = tA + 160_000
  const tC = tA + 320_000
  const obsList = [
    mk("ETS", tA + cum[etsIdx] * 1000, 1),
    mk("ETS", tC + cum[etsIdx] * 1000, 2),
    mk("HUH", tA + cum[huhIdx] * 1000, 1),
    mk("HUH", tB + cum[huhIdx] * 1000, 2), // mid-line pull-out!
    mk("HUH", tC + cum[huhIdx] * 1000, 3),
    mk("HOM", tA + cum[homIdx] * 1000, 1),
    mk("HOM", tB + cum[homIdx] * 1000, 2),
    mk("HOM", tC + cum[homIdx] * 1000, 3),
  ]
  const chains = estimateTrains(network.routes_(), obsList, network.point.bind(network))
  check(chains.length === 3, `order-preserving chainer yields 3 distinct chains with HUH pull-out (got ${chains.length})`)
  check(chains.some((c) => c.obs.length === 2 && c.obs[0].station === "HUH" && c.obs[1].station === "HOM"), "HUH pull-out forms its own HUH->HOM chain")
}

// 3. Sub-minute edge pinning immune to seq shift (seq 1 departs, seq 2 -> seq 1).
{
  const edge = createEdgeTracker(model)
  const t1 = 1_766_100_000_000
  const t2 = t1 + 14_000
  const pass1 = edge.pin([
    { station: "MEF", dest: "WKS", plat: "2", seq: "1", ttnt: 0, dueAt: t1, observedAt: t1, timeType: "A", source: "-" },
    { station: "MEF", dest: "DIH", plat: "2", seq: "2", ttnt: 4, dueAt: t1 + 240_000, observedAt: t1, timeType: "A", source: "-" },
  ])
  check(!Number.isFinite(pass1[1].pinnedDueAt), "first poll has no edge pin yet")
  const pass2 = edge.pin([
    // Front WKS train departed -> DIH shifts from seq 2 to seq 1 and ttnt drops 4 -> 3.
    { station: "MEF", dest: "DIH", plat: "2", seq: "1", ttnt: 3, dueAt: t2 + 180_000, observedAt: t2, timeType: "A", source: "-" },
  ])
  const expectedPin = (t1 + t2) / 2 + 180_000 + 15_000
  check(Math.abs(pass2[0].pinnedDueAt - expectedPin) < 100, `edge pin survives seq shift 2->1 (got ${pass2[0].pinnedDueAt})`)
  // Next poll with same ttnt=3 carries the pin forward without drifting +14s.
  const t3 = t2 + 14_000
  const pass3 = edge.pin([
    { station: "MEF", dest: "DIH", plat: "2", seq: "1", ttnt: 3, dueAt: t3 + 180_000, observedAt: t3, timeType: "A", source: "-" },
  ])
  check(pass3[0].pinnedDueAt === pass2[0].pinnedDueAt, "edge pin holds steady while ttnt stays unchanged")
}

// 4. Platform hold with downstream override (holds while ttnt=0, releases immediately
//    when downstream station shows progress).
{
  const trk = createTracker(model)
  const cum = model.cumArrival(model.order)
  const mefIdx = model.order.indexOf("MEF")
  const t0 = 1_766_200_000_000
  const atMef = t0 + cum[mefIdx] * 1000 + 10_000 // 10s into dwell at MEF
  const rawHold = {
    path: model.order, dest: "WKS", plat: "2",
    obs: [
      { station: "MEF", dueAt: atMef, observedAt: atMef, ttnt: 0, timeType: "A", source: "-" },
      { station: "NAC", dueAt: atMef + (model.runSec("MEF", "NAC") + 30) * 1000, observedAt: atMef, ttnt: 3, timeType: "A", source: "-" },
    ],
  }
  const boardZero = [{ station: "MEF", observedAt: atMef, trains: [{ dest: "WKS", ttnt: 0 }] }]
  trk.update({ fallback: [rawHold], headwayOf: () => 200, boards: boardZero }, atMef)
  trk.frame(atMef)
  // Step 25s in 1s frames (past 30s normal dwell -> 35s total): still held at MEF because fresh board says ttnt=0.
  let after25 = null
  for (let s = 1; s <= 25; s += 1) after25 = trk.frame(atMef + s * 1000)
  check(after25[0]?.pos.phase === "dwell" && after25[0]?.pos.from === "MEF", "train holds at platform while fresh board shows ttnt=0")
  // Downstream override: NAC fresh board now shows train only 40s away (< runSec - 15s) -> immediate release!
  const tRel = atMef + 26_000
  const rawOverride = {
    path: model.order, dest: "WKS", plat: "2",
    obs: [
      { station: "MEF", dueAt: tRel, observedAt: tRel, ttnt: 0, timeType: "A", source: "-" },
      { station: "NAC", dueAt: tRel + 40_000, observedAt: tRel, ttnt: 1, timeType: "A", source: "-" },
    ],
  }
  trk.update({ fallback: [rawOverride], headwayOf: () => 200, boards: [{ station: "MEF", observedAt: tRel, trains: [{ dest: "WKS", ttnt: 0 }] }] }, tRel)
  let afterOverride = null
  for (let s = 1; s <= 35; s += 1) afterOverride = trk.frame(tRel + s * 1000)
  check(afterOverride[0]?.pos.phase === "run" && afterOverride[0]?.pos.from === "MEF", "downstream progress overrides platform hold immediately")
}

// 5. Terminus hold (180s max, min 75s, >2 FIFO eviction, pickId protection) + short-turn 90s hold.
{
  const trk = createTracker(model)
  const cum = model.cumArrival(model.order)
  const totalSec = cum[cum.length - 1]
  const tNow = 1_766_300_000_000
  // Three arrived trains at WKS at different arrival times: A (arrived 90s ago), B (arrived 50s ago), C (arrived 10s ago).
  const mkArr = (arrAgoSec) => {
    const t0 = tNow - (totalSec + arrAgoSec) * 1000
    return {
      path: model.order, dest: "WKS", plat: "2",
      obs: [{ station: "MOS", dueAt: t0 + cum[25] * 1000, observedAt: tNow - 10_000, ttnt: 1, timeType: "A", source: "-" }],
    }
  }
  // Seed A first, then B, then C so arrivedAt is ordered A < B < C.
  trk.update({ fallback: [mkArr(90)], headwayOf: () => 200 }, tNow - 90_000)
  trk.frame(tNow - 90_000)
  const idA = trk.runs[0].id
  // Advance A to tNow - 50s and add B (arriving at tNow - 50s).
  trk.frame(tNow - 50_000)
  trk.update({ fallback: [mkArr(50)], headwayOf: () => 200 }, tNow - 50_000)
  trk.frame(tNow - 50_000)
  // Protect idA as picked: when C arrives (3 trains at WKS), FIFO must evict B instead of picked A!
  trk.setPickId(idA)
  trk.update({ fallback: [mkArr(10)], headwayOf: () => 200 }, tNow)
  const shown = trk.frame(tNow, idA)
  check(shown.length <= 2, `terminus FIFO caps arrived trains at 2 (got ${shown.length})`)
  check(shown.some((r) => r.id === idA), "picked train at terminus is protected from FIFO eviction")
  check(TERMINAL_HOLD_SEC === 180 && SHORT_TERMINAL_HOLD_SEC === 90 && TERMINAL_MIN_HOLD_SEC === 75, "terminus & short-turn hold constants match spec")
}

// 6. Ghost-stop veto — the 啟德 00:02 field report. Real night boards (headway
//    ~6.8 min) where the 啟德 down platform is EMPTY (down next 4 min, up next
//    7 min) must never render a car clinging to that platform, even when the
//    estimator hands motion a mis-chained/lingering run. This pins the two arms
//    of the veto (parked dot + arrow-into-empty-forward-board) and the two
//    protections that must NOT break: a genuine train heading to a
//    board-confirmed station, and single missed-poll coasting.
{
  const trk = createTracker(model)
  const rev = [...model.order].reverse()
  const T0 = 1_766_400_000_000
  const M = (mins) => T0 + mins * 60_000
  const board = (station, observedAt, trains) => ({ station, observedAt, trains })
  const o = (station, dest, ttnt, dueAt, observedAt) => ({ station, dest, ttnt, dueAt, observedAt, timeType: "A", source: "-" })
  // The user's exact 00:02 readings, read this cycle.
  const boards0 = [
    board("TKW", T0, [{ dest: "WKS", ttnt: 7 }, { dest: "TUM", ttnt: 4 }]),
    board("SUW", T0, [{ dest: "WKS", ttnt: 2 }, { dest: "TUM", ttnt: 2 }]),
    board("KAT", T0, [{ dest: "WKS", ttnt: 4 }, { dest: "TUM", ttnt: 7 }]),
    board("DIH", T0, [{ dest: "WKS", ttnt: 6 }, { dest: "TUM", ttnt: 4 }]),
    board("HIK", T0, [{ dest: "WKS", ttnt: 5 }]),
  ]
  // Two REAL trains that match their boards, PLUS two mis-chained phantoms
  // parked right on the empty 啟德 platforms (the estimator's worst case).
  const fallback0 = [
    { path: model.order, dest: "WKS", plat: "2", obs: [o("SUW", "WKS", 2, M(2), T0), o("KAT", "WKS", 4, M(4), T0)] },
    { path: rev, dest: "TUM", plat: "1", obs: [o("SUW", "TUM", 2, M(2), T0), o("TKW", "TUM", 4, M(4), T0)] },
    { path: model.order, dest: "WKS", plat: "2", obs: [o("KAT", "WKS", 0, T0, T0), o("DIH", "WKS", 2, M(2), T0)] },
    { path: rev, dest: "TUM", plat: "1", obs: [o("KAT", "TUM", 0, T0, T0), o("SUW", "TUM", 2, M(2), T0)] },
  ]
  trk.update({ fallback: fallback0, headwayOf: () => 408, boards: boards0 }, T0)
  const shown0 = trk.frame(T0)
  check(!shown0.some((r) => r.pos.phase !== "run" && r.pos.from === "KAT"), "no phantom stop-dot parked on an empty 啟德 platform")
  check(!shown0.some((r) => r.dir === "DOWN" && (r.pos.from === "KAT" || r.pos.to === "KAT")), "no down marker clinging to 啟德 while its board reads 4 min")
  check(shown0.some((r) => r.dir === "UP" && r.pos.to === "SUW"), "real up train heading to a board-confirmed 宋皇臺 is preserved")

  // COAST_MS path: a train that really dwelled at 啟德 (board down=0), whose
  // chain then drops out but the station is re-read FRESH as empty minutes later.
  // The lingering coast must be cleared once the fresh board contradicts it.
  const mkRealAtKAT = () => [{ path: model.order, dest: "WKS", plat: "2", obs: [o("KAT", "WKS", 0, T0, T0), o("DIH", "WKS", 2, M(2), T0)] }]
  const boardKAT0 = [board("KAT", T0, [{ dest: "WKS", ttnt: 0 }]), board("DIH", T0, [{ dest: "WKS", ttnt: 2 }])]
  const trk2 = createTracker(model)
  trk2.update({ fallback: mkRealAtKAT(), headwayOf: () => 408, boards: boardKAT0 }, T0)
  check(trk2.frame(T0).some((r) => r.dir === "DOWN" && r.pos.from === "KAT"), "real train dwelling at a 啟德 board that reads ttnt=0 is shown")
  const T1 = T0 + 40_000
  trk2.update({ fallback: [], headwayOf: () => 408, boards: [board("KAT", T1, [{ dest: "WKS", ttnt: 4 }]), board("DIH", T1, [{ dest: "WKS", ttnt: 6 }])] }, T1)
  check(!trk2.frame(T1).some((r) => r.dir === "DOWN" && (r.pos.from === "KAT" || r.pos.to === "KAT")), "coasted-down ghost cleared once 啟德/鑽石山 are re-read as empty")

  // Protection: the identical coast MUST survive when 啟德 is not polled at all
  // this cycle (single missed-poll, no fresh board to contradict it).
  const trk3 = createTracker(model)
  trk3.update({ fallback: mkRealAtKAT(), headwayOf: () => 408, boards: boardKAT0 }, T0)
  trk3.frame(T0)
  trk3.update({ fallback: [], headwayOf: () => 408, boards: [] }, T1)
  check(trk3.frame(T1).some((r) => r.dir === "DOWN"), "single missed-poll coast still shows the train when the platform was not polled")
}

// 7. Shek Mun duplicate-train deduplication — off-peak 5.8 min headway with
//    TSH UP [4, 10], SHM UP [1, 7], CIO UP [3, 9]: overlapping coasting+fresh
//    or split chains near SHM must merge into 1 UP train, never two markers
//    clamped 0.25 km apart.
{
  const rev = [...model.order].reverse()
  const shmKm = model.km("SHM")
  const tshKm = model.km("TSH")
  const cioKm = model.km("CIO")
  const T0 = 1_766_500_000_000
  const M = (mins) => T0 + mins * 60_000
  const board = (station, observedAt, trains) => ({ station, observedAt, trains })
  const o = (station, dest, ttnt, dueAt, observedAt) => ({ station, dest, ttnt, dueAt, observedAt, timeType: "A", source: "-" })
  const boards = [
    board("TSH", T0, [{ dest: "TUM", ttnt: 4 }, { dest: "TUM", ttnt: 10 }]),
    board("SHM", T0, [{ dest: "TUM", ttnt: 1 }, { dest: "TUM", ttnt: 7 }]),
    board("CIO", T0, [{ dest: "TUM", ttnt: 3 }, { dest: "TUM", ttnt: 9 }]),
    board("STW", T0, [{ dest: "TUM", ttnt: 5 }, { dest: "TUM", ttnt: 11 }]),
  ]
  const nearShm = (list) => list.filter((r) => r.dir === "UP" && r.km >= cioKm - 0.5 && r.km <= tshKm + 0.5)

  // 7a: earlier coasting run near SHM + fresh 3-reading chain -> fresh kept, 1 UP train.
  const trkA = createTracker(model)
  const Tprev = T0 - 20_000
  const oldCoast = {
    path: rev.slice(0, rev.indexOf("TAW") + 1),
    dest: "TAW",
    plat: "1",
    obs: [
      o("SHM", "TAW", 1, M(1) - 25_000, Tprev),
      o("CIO", "TAW", 2, M(2) + 25_000, Tprev),
    ],
  }
  trkA.update({ fallback: [oldCoast], headwayOf: () => 348, boards: [] }, Tprev)
  trkA.frame(Tprev)
  const freshReal = {
    path: rev,
    dest: "TUM",
    plat: "1",
    obs: [
      o("SHM", "TUM", 1, M(1), T0),
      o("CIO", "TUM", 3, M(3), T0),
      o("STW", "TUM", 5, M(5), T0),
    ],
  }
  trkA.update({ fallback: [freshReal], headwayOf: () => 348, boards }, T0)
  const shownA = nearShm(trkA.frame(T0))
  check(shownA.length === 1 && shownA[0].dest === "TUM", `7a: SHM coast+fresh dedupes to 1 fresh TUM train near ${shmKm.toFixed(1)} km (got ${shownA.length})`)

  // 7b: two fresh split chains near SHM (3 readings vs 2 readings, 35s offset) -> richer wins, 1 UP train.
  const trkB = createTracker(model)
  const splitSmall = {
    path: rev.slice(0, rev.indexOf("TAW") + 1),
    dest: "TAW",
    plat: "1",
    obs: [
      o("SHM", "TAW", 1, M(1) - 35_000, T0),
      o("CIO", "TAW", 2, M(2) + 20_000, T0),
    ],
  }
  trkB.update({ fallback: [splitSmall, freshReal], headwayOf: () => 348, boards }, T0)
  const shownB = nearShm(trkB.frame(T0))
  check(shownB.length === 1 && shownB[0].readings === 3, `7b: two fresh split chains near SHM keep richer 3-reading train (got ${shownB.length})`)

  // 7c: two equally fresh runs near SHM (same readings count), one picked -> picked run survives.
  const trkC = createTracker(model)
  const eqBase = {
    path: rev,
    dest: "TUM",
    plat: "1",
    obs: [
      o("SHM", "TUM", 1, M(1), Tprev),
      o("CIO", "TUM", 3, M(3), Tprev),
    ],
  }
  const eqClone = {
    path: rev.slice(0, rev.indexOf("TAW") + 1),
    dest: "TAW",
    plat: "1",
    obs: [
      o("SHM", "TAW", 1, M(1) - 35_000, T0),
      o("CIO", "TAW", 2, M(2) + 20_000, T0),
    ],
  }
  trkC.update({ fallback: [eqBase], headwayOf: () => 348, boards: [] }, Tprev)
  const pickedId = trkC.runs[0].id
  trkC.setPickId(pickedId)
  trkC.update({
    fallback: [{ ...eqBase, obs: [o("SHM", "TUM", 1, M(1), T0), o("CIO", "TUM", 3, M(3), T0)] }, eqClone],
    headwayOf: () => 348,
    boards,
    pickId: pickedId,
  }, T0)
  const shownC = nearShm(trkC.frame(T0, pickedId))
  check(shownC.length === 1 && shownC[0].id === pickedId, `7c: duplicate merge preserves picked UP run at SHM (got ${shownC.length})`)
}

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

// Terminus FIFO queue: 3 consecutive trains heading to WKS (plus a wait train
// already occupying the first departure slot) receive strictly distinct,
// monotonically ordered departure slots; identical arriveTerm ties break by id.
const fifoNow = arriveWks + 60_000
const slot0 = arriveWks + 120_000
const slot1 = arriveWks + 180_000
const slot2 = arriveWks + 240_000
const slot3 = arriveWks + 300_000
const fifoObs = [slot0, slot1, slot2, slot3].map((at) => boardObs("WKS", "TUM", at))
const waitAtWks = { id: "w0", dir: "UP", dest: "TUM", t0: fifoNow, pos: { phase: "wait", from: "WKS", secsToNext: Math.round((slot0 - fifoNow) / 1000) }, train: { path: [...model.order].reverse(), obs: [] }, passes: new Map() }
const runA = { ...fullRun(T0), id: "r1" }
const runB = { ...fullRun(T0 + 30_000), id: "r2" }
const runC = { ...fullRun(T0 + 30_000), id: "r3" } // identical arriveTerm as r2 -> tie-break by id
const fifoCtx = schedCtx({ now: fifoNow, newestAt: fifoNow, observations: fifoObs, runs: [waitAtWks, runC, runB, runA] })
const schedA = buildSchedule(runA, fifoCtx)
const schedB = buildSchedule(runB, fifoCtx)
const schedC = buildSchedule(runC, fifoCtx)
check(schedA.leave === slot1, `FIFO train 1 skips wait slot0 and takes slot1 (got ${schedA.leave})`)
check(schedB.leave === slot2, `FIFO train 2 takes slot2 after r1 (got ${schedB.leave})`)
check(schedC.leave === slot3, `FIFO train 3 (tie-break r3 > r2) takes slot3 (got ${schedC.leave})`)
check(new Set([slot0, schedA.leave, schedB.leave, schedC.leave]).size === 4, "zero turnaround slot collisions across 3 trains + wait train")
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

// The two right-hand columns print the nearest two trains, so the ordering has
// to come from the clock and not from the feed's row order — and the trimming
// must not touch the list the headway maths reads.
{
  const base = Date.parse("2026-12-10T00:44:52+08:00")
  const board = [
    { dest: "WKS", ttnt: 9, dueAt: base + 9 * 60_000 },
    { dest: "WKS", ttnt: 2, dueAt: base + 2 * 60_000 },
    { dest: "WKS", ttnt: 0, dueAt: base },
    { dest: "WKS", ttnt: 5, dueAt: base + 5 * 60_000 },
  ]
  const ordered = sortByDue(board)
  check(ordered.map((t) => t.ttnt).join() === "0,2,5,9", "the display order is by clock, not by feed row")
  check(ordered.slice(0, 2).map((t) => t.ttnt).join() === "0,2", "the two printed trains are the nearest two")
  check(board.length === 4 && board[0].ttnt === 9, "sorting leaves the board's own list untouched")
  check(sortByDue([]).length === 0 && sortByDue(undefined).length === 0, "an empty or missing board sorts to nothing")
  const unknown = sortByDue([{ ttnt: 3 }, { ttnt: 1, dueAt: base }])
  check(unknown[0].ttnt === 1, "a reading without a due clock sorts last")
}

/* --------------------------------- the station card's mosaic & exit signs */

// assets/station-card.js generates a seeded 16x5 inline SVG mosaic per station
// (70% primary / 25% transition / 5% accent) with subtle grout lines, and
// assets/app.css paints it behind the published ink; dark inks get a 1px light
// contrast outline for crisp glyph edges. All 27x4 tiles + grout blends must
// still clear WCAG AA large text (3.0:1).
check(/\.scard-head\s*\{[\s\S]*?background-image:\s*var\(--sc-mosaic/u.test(css), "the card head paints the seeded inline SVG mosaic")
check(/\.scard-head\[data-ink="dark"\]\s+\.scard-names\s+b\s*\{[\s\S]*?-webkit-text-stroke:\s*1px/u.test(css), "dark station names carry a 1 px light contrast stroke")
{
  const mix = (top, under, t) => top.map((v, i) => v * t + under[i] * (1 - t))
  let worst = { ratio: Infinity, code: "", where: "" }
  for (const [code, color] of Object.entries(STATION_COLORS)) {
    const svgA = mosaicSvg(code)
    const svgB = mosaicSvg(code)
    check(svgA === svgB && svgA.includes("<path"), `${code} mosaic SVG is deterministic and draws grout lines`)
    const tiles = mosaicTiles(code)
    const counts = { primary: 0, trans: 0, accent: 0 }
    for (const tile of tiles) {
      if (tile === "primary") counts.primary += 1
      else if (tile === "accent") counts.accent += 1
      else counts.trans += 1
    }
    check(
      tiles.length === 80 && counts.primary === 56 && counts.trans === 20 && counts.accent === 4,
      `${code} mosaic split is 70/25/5 (got ${counts.primary}/${counts.trans}/${counts.accent})`,
    )
    const palette = mosaicPalette(code)
    for (const role of ["primary", "transA", "transB", "accent"]) {
      const base = hexToRgb(palette[role])
      const grouted = mix(palette.groutRgb, base, palette.groutAlpha)
      for (const [where, surf] of [[role, base], [`${role}+grout`, grouted]]) {
        const ratio = contrastRatio(color.fg, surf)
        if (ratio < worst.ratio) worst = { ratio, code, where }
        check(ratio >= 3.0, `${code} head ink clears 3:1 on ${where} (got ${ratio.toFixed(2)})`)
      }
    }
  }
  console.log(`  · card head 70/25/5 mosaic: worst ink ${worst.code} on ${worst.where} = ${worst.ratio.toFixed(2)}:1 (floor 3.0, large text)`)
}
check(contrastRatio("#ffffff", STATION_COLORS.MEF.bg) > 3 && contrastRatio("#ffffff", STATION_COLORS.MEF.bg) < 4.5, "MEF is a published large-text pair (3.0..4.5), the reason the floor is 3.0")

// Exit dual-cell "出 / EXIT" badge: 1-char & 2-char codes, screen-reader aria, WCAG 4.5:1 ink.
{
  const b1 = exitBadgeHtml("B", STRINGS.tc.cardExitLabel("B"))
  const b2 = exitBadgeHtml("A1", STRINGS.tc.cardExitLabel("A1"))
  check(b1.includes('role="img"') && b1.includes('aria-label="出口 B"') && b1.includes('aria-hidden="true"') && b1.includes("EXIT") && b1.includes("<svg"), "1-char exit badge includes accessible label, decorative mark, and geometric icon")
  check(b1.includes('data-len="1"') && b2.includes('data-len="2"') && b2.includes('aria-label="出口 A1"'), "exit badge marks 1-char and 2-char exit codes distinctly")
  check(contrastRatio("#ffffff", "#008647") >= 4.5 && contrastRatio("#ffffff", "#557488") >= 4.5, "exit badge green & slate-blue tiles clear 4.5:1 for white ink")
}

/* ------------------------------------------------------- the weather line */

{
  const s = STRINGS.tc
  const now = Date.parse("2026-12-11T09:00:00+08:00")
  check(hkToday(now).ymd === "20261211" && hkToday(now).label === "12月11日", "the HKT date key and label agree")
  check(hkToday(Date.parse("2026-12-11T23:59:59+08:00") + 1000).ymd === "20261212", "the date rolls over at midnight HKT")

  const todayEntry = { forecastDate: "20261211", week: "星期四", ForecastIcon: 62, forecastMaxtemp: { value: 22, unit: "C" }, forecastMintemp: { value: 17, unit: "C" }, PSR: "低" }
  const tomorrowEntry = { forecastDate: "20261212", week: "星期五", ForecastIcon: 50, forecastMaxtemp: { value: 23, unit: "C" }, forecastMintemp: { value: 18, unit: "C" }, PSR: "中" }
  const rhr = { updateTime: "2026-12-11T09:45:00+08:00", icon: [60], temperature: { unit: "度", data: [{ place: "大埔", value: 19.2 }, { place: "香港天文台", value: 21.4 }] } }

  const a = weatherLine({ fnd: { weatherForecast: [tomorrowEntry, todayEntry] }, rhr, now, strings: s })
  check(a.tier === "fnd" && a.text.includes("12月11日") && a.text.includes("17–22°") && a.text.includes("降雨 低"), `today's own forecast wins (got "${a.text}")`)

  // The real behaviour after the evening issue: nine entries, none today.
  const b = weatherLine({ fnd: { weatherForecast: [tomorrowEntry] }, rhr, now, strings: s })
  check(b.tier === "rhr" && !b.text.includes("17–22") && b.text.includes("21°"), `tomorrow never impersonates today; the current report speaks (got "${b.text}")`)

  const c = weatherLine({ fnd: null, rhr: { icon: [60], temperature: { data: [{ place: "觀塘", value: 20.6 }] } }, now, strings: s })
  check(c.tier === "rhr" && c.text.includes("21°"), "without the Observatory station the report's first figure is used, rounded")
  check(pickObservedTemp(rhr) === 21.4, "the Observatory's own reading is preferred over earlier districts")
  check(pickObservedTemp(null) === null && pickObservedTemp({ temperature: { data: [] } }) === null, "a missing current report yields no invented temperature")

  const d = weatherLine({ fnd: null, rhr: null, now, strings: s })
  check(d.tier === "date" && d.text === "12月11日" && !/[°🌦☁]/u.test(d.text), "offline shows the date alone, never a guessed figure")

  const e = weatherLine({ fnd: { weatherForecast: [{ forecastDate: "20261211", ForecastIcon: 62 }] }, rhr: null, now, strings: s })
  check(e.tier === "date", "a half-filled forecast entry is not shown as a temperature")
}

/* --------------------- Day/Night theme, NFKC search, nav & official fares */

{
  // 2-state theme toggle defaults to OS prefers-color-scheme and flips cleanly.
  check(resolveTheme(null, true) === "dark" && resolveTheme(null, false) === "light", "first visit follows system prefers-color-scheme")
  check(resolveTheme("light", true) === "light" && resolveTheme("dark", false) === "dark", "saved Day/Night preference overrides system theme")
  check(resolveTheme("bogus", true) === "dark" && resolveTheme("", false) === "light", "unknown saved theme falls back to system theme")
  check(nextTheme("dark") === "light" && nextTheme("light") === "dark", "theme button toggles strictly between dark and light")
  check(
    /:root\[data-theme="dark"\]/u.test(darkSheet) &&
      /:root:not\(\[data-theme="dark"\]\)/u.test(css.slice(lightAt)) &&
      /:root\[data-theme="light"\]/u.test(css.slice(lightAt)),
    "CSS declares explicit dark and light data-theme overrides around the media query",
  )

  // NFKC full-width / half-width landmark search equivalence.
  check(normalizeQuery("  Ｋ１１ Art Mall ") === "k11 art mall", "NFKC normalizes full-width K11")
  check(normalizeQuery("Ｔｈｅ　ＹＯＨＯ　Ｈｕｂ") === normalizeQuery("the yoho hub"), "NFKC normalizes full-width YOHO Hub and ideographic space")

  // Adjacent station quick-switch & symmetric 702-pair fare lookup.
  const tumAdj = adjacentStations(model.order, "TUM")
  const shmAdj = adjacentStations(model.order, "SHM")
  const wksAdj = adjacentStations(model.order, "WKS")
  check(tumAdj.prev === null && tumAdj.next === "SIH" && tumAdj.index === 0 && tumAdj.total === 27, "TUM prev/next bounds")
  check(shmAdj.prev === "CIO" && shmAdj.next === "TSH", "SHM prev/next stations")
  check(wksAdj.prev === "MOS" && wksAdj.next === null && wksAdj.index === 26, "WKS prev/next bounds")
  check(defaultFareDest(model.order, "TUM") === "WKS" && defaultFareDest(model.order, "WKS") === "TUM", "termini default to full-line opposite terminus")
  check(defaultFareDest(model.order, "SHM") === "HUH" && defaultFareDest(model.order, "SHM", "MEF") === "MEF", "intermediate stations default to HUH and keep user destination")

  const info = read("data/tml-stations-info.json")
  check(lookupFare(info.fares, "TUM", "TUM") === null, "same-station fare lookup returns null")
  for (const a of model.order) {
    for (const b of model.order) {
      if (a === b) continue
      const ab = lookupFare(info.fares, a, b)
      const ba = lookupFare(info.fares, b, a)
      check(
        ab !== null &&
          ba !== null &&
          ab.octAdult === ba.octAdult &&
          ab.octStudent === ba.octStudent &&
          ab.singleAdult === ba.singleAdult &&
          ab.octAdult >= ab.octElderlyPwd,
        `fare lookup symmetric and valid for ${a}<->${b}`,
      )
    }
  }

  // Every interchange badge colour clears WCAG AA 4.5:1 with its chosen ink.
  for (const [line, hex] of [["LR", "#D3A809"], ["TWL", "#E2231A"], ["TCL", "#F7943E"], ["HSR", "#9D968D"], ["EAL", "#5EB6E4"], ["KTL", "#00AB4E"]]) {
    const ink = contrastRatio(hex, "#ffffff") >= 4.5 ? "#ffffff" : "#16202c"
    const ratio = contrastRatio(hex, ink)
    check(ratio >= 4.5, `interchange pill ${line} (${hex}) clears 4.5:1 with ${ink} (got ${ratio.toFixed(2)})`)
  }
}

/* ---------------------------------------------------------------- 階段三 regression
   Two real frames from a phone, taken 38 seconds apart on 2026-12-16 at 06:06:19 and
   06:06:57 HKT with a 6.7 minute off-peak headway. The DOWN boards published:

     06:06:19   TUM 6,13   SIH 2,9   TIS 0,6   LOP 3,9   YUL 5,11   KSR 3,8
     06:06:57   TUM 5,12   SIH 2,8   TIS 6,12  LOP 3,9   YUL 4,11   KSR 2,8

   The adjacent-board differential is what v0.7.0 drew a ghost through: SIH reads 2 and TIS
   reads 6 in the second frame, and SIH->TIS takes four minutes, so the 2-minute train is the
   6-minute train -- the hop between them holds no service at all. In the first frame the
   platform at TIS is publishing a train at zero minutes and the next SIH arrival is two minutes
   out, so nothing can be between them either. Yet v0.7.0 put a 烏溪沙-bound dot in that empty
   hop for two rounds in a row, and a train it had drawn near KSR retreated towards 元朗.

   These assertions are permanent: the picture may not occupy a hop the boards prove empty, and
   a car caught between two boards keeps its identity and only ever moves forward.
*/
{
  const PHONE = [
    { at: Date.parse("2026-12-15T22:06:19.000Z"), TUM: [6, 13], SIH: [2, 9], TIS: [0, 6], LOP: [3, 9], YUL: [5, 11], KSR: [3, 8] },
    { at: Date.parse("2026-12-15T22:06:57.000Z"), TUM: [5, 12], SIH: [2, 8], TIS: [6, 12], LOP: [3, 9], YUL: [4, 11], KSR: [2, 8] },
  ]
  const phoneModel = createModel(net, track)
  const phoneTracker = createTracker(phoneModel)
  const phoneEdge = createEdgeTracker(phoneModel)
  const insideHop = (r, from, to) => {
    if (r.dir !== "DOWN") return false
    const lo = Math.min(phoneModel.km(from), phoneModel.km(to))
    const hi = Math.max(phoneModel.km(from), phoneModel.km(to))
    return r.km > lo + 0.02 && r.km < hi - 0.02
  }
  let emptyHopClean = true
  let identityForward = null
  for (const [n, frame] of PHONE.entries()) {
    const boards = []
    const observations = []
    for (const [station, list] of Object.entries(frame)) {
      if (station === "at") continue
      const trains = list.map((ttnt, i) => ({
        dest: "WKS", plat: i === 0 ? "1" : "2", seq: String(i + 1), ttnt, delay: false, timeType: "A",
        source: "-", scheduled: false, exactTime: "", dueAtExact: false, dueAt: frame.at + ttnt * 60_000,
      }))
      boards.push({ line: "TML", station, message: "", trains })
      for (const tr of trains) observations.push({
        line: "TML", station, dest: tr.dest, plat: tr.plat, seq: tr.seq, ttnt: tr.ttnt, dueAt: tr.dueAt,
        observedAt: frame.at, fetchedAt: frame.at, delay: false, timeType: "A", source: "-",
        scheduled: false, exactTime: "", dueAtExact: false, viaRacecourse: false,
      })
    }
    setChainToleranceMs(65_000)
    const pinned = phoneEdge.pin(observations)
    const fallback = pinned.length
      ? estimateTrains(network.routes_(), pinned, network.point.bind(network)).map((t) => ({ ...t, observedAtMs: t.observedAt, dueAtMs: t.dueAt }))
      : []
    phoneTracker.update({ fallback, headwayOf: () => 402, boards }, frame.at)
    const shown = phoneTracker.frame(frame.at)
    const ghosts = shown.filter((r) => insideHop(r, "SIH", "TIS"))
    if (ghosts.length) {
      emptyHopClean = false
      console.error(`  frame ${n + 1} drew ${ghosts.map((g) => `${g.id}@${g.km.toFixed(2)}km(${g.pos.phase}@${g.pos.from}->${g.pos.to})`).join(" ")} inside SIH->TIS`)
    }
    if (n === 0) {
      const inSegment = shown.filter((r) => insideHop(r, "YUL", "KSR"))
      identityForward = inSegment.length === 1 ? { id: inSegment[0].id, km: inSegment[0].km } : { id: null, km: null }
      if (!identityForward.id) console.error(`  frame 1 drew ${inSegment.length} cars inside YUL->KSR, expected the one the boards prove`)
    } else if (identityForward && identityForward.id) {
      const again = shown.find((r) => r.id === identityForward.id)
      if (!again) {
        console.error("  the YUL->KSR car lost its identity between the two frames")
        identityForward = { id: null }
      } else {
        check(again.km > identityForward.km, `YUL->KSR car ${identityForward.id} moves forward (${identityForward.km.toFixed(3)}km -> ${again.km.toFixed(3)}km)`)
        identityForward = { id: again.id }
      }
    }
  }
  check(emptyHopClean, "no DOWN train is drawn inside SIH->TIS, which both phone frames prove empty")
  check(identityForward && identityForward.id, "the DOWN train the phone frames place in YUL->KSR keeps one identity")
}

/* ---------------------------------------------------------------- 2026-12-17 06:45:51 regression
   Three structural invariants caught on a real phone at 06:45:51 HKT during morning ramp-up:
   1. Terminus presence & no sudden pop-in: TUM DOWN 3,6 -> 2,5 -> 1,4 -> 0,3 must stage a
      visible train at TUM (km <= 0.25) from ttnt=3 onward with continuous identity.
   2. Visual approach stand-off: when KSR UP reads 2,5 (and LOP UP 2,4 / TIS UP 3,5), an
      approaching UP train must stay >= 0.20 km upstream of KSR instead of overlapping its capsule.
   3. Morning ramp-up headway: when the active half of the line has tightened to ~3.0 min while
      the far tail still carries 6.3 min, measuredHeadways() tracks ~2.5-3.5 min (not 5.1 min).
*/
{
  const m0645 = createModel(net, track)
  const tr0645 = createTracker(m0645)
  const ed0645 = createEdgeTracker(m0645)
  const T0 = Date.parse("2026-12-16T22:44:51.000Z") // 06:44:51 HKT
  const STEPS = [
    { dt: 0,      TUM_DN: [3, 6, 9, 12], SIH_DN: [1, 4, 7, 10], TWW_UP: [0, 3, 6, 9], KSR_UP: [3, 6, 9, 12], YUL_UP: [5, 8, 11, 14] },
    { dt: 20_000, TUM_DN: [2, 5, 8, 11], SIH_DN: [0, 4, 7, 10], TWW_UP: [2, 5, 8, 11], KSR_UP: [2, 5, 8, 11], YUL_UP: [4, 7, 10, 13] },
    { dt: 60_000, TUM_DN: [1, 4, 7, 10], SIH_DN: [3, 6, 9, 12], TWW_UP: [2, 5, 8, 11], KSR_UP: [2, 5, 8, 11], YUL_UP: [4, 7, 10, 13] },
    { dt: 80_000, TUM_DN: [0, 3, 6, 9],  SIH_DN: [2, 5, 8, 11], TWW_UP: [1, 4, 7, 10], KSR_UP: [2, 5, 8, 11], YUL_UP: [4, 7, 10, 13] },
  ]
  let stagedId = null
  let ksrStandoffOk = true
  const ksrKm = m0645.km("KSR")
  const twwKm = m0645.km("TWW")
  for (const [idx, s] of STEPS.entries()) {
    const now = T0 + s.dt
    const boards = []
    const observations = []
    const pushBoard = (station, list, dest, timeType = "A") => {
      const trains = list.map((ttnt, i) => ({
        dest, plat: i % 2 === 0 ? "1" : "2", seq: String(i + 1), ttnt, delay: false,
        timeType, source: "-", scheduled: false, exactTime: "", dueAtExact: false,
        dueAt: now + ttnt * 60_000,
      }))
      const existing = boards.find((b) => b.station === station)
      if (existing) existing.trains.push(...trains)
      else boards.push({ line: "TML", station, observedAt: now, message: "", trains })
      for (const tr of trains) observations.push({
        line: "TML", station, dest: tr.dest, plat: tr.plat, seq: tr.seq, ttnt: tr.ttnt, dueAt: tr.dueAt,
        observedAt: now, fetchedAt: now, delay: false, timeType, source: "-",
        scheduled: false, exactTime: "", dueAtExact: false, viaRacecourse: false,
      })
    }
    pushBoard("TUM", s.TUM_DN, "WKS", "D")
    pushBoard("SIH", s.SIH_DN, "WKS", "A")
    pushBoard("TWW", s.TWW_UP, "TUM", "A")
    pushBoard("KSR", s.KSR_UP, "TUM", "A")
    pushBoard("YUL", s.YUL_UP, "TUM", "A")
    const pinned = ed0645.pin(observations)
    const fallback = pinned.length
      ? estimateTrains(network.routes_(), pinned, network.point.bind(network)).map((t) => ({ ...t, observedAtMs: t.observedAt, dueAtMs: t.dueAt }))
      : []
    tr0645.update({ fallback, headwayOf: () => 180, boards }, now)
    const shown = tr0645.frame(now)
    const atTum = shown.filter((r) => r.dir === "DOWN" && r.km <= 0.25)
    check(atTum.length >= 1, `06:45 step ${idx + 1} (TUM DOWN ttnt=${s.TUM_DN[0]}) has a visible car staged at TUM`)
    if (idx === 0 && atTum.length) stagedId = atTum[0].id
    else if (stagedId && atTum.length) {
      check(atTum.some((r) => r.id === stagedId), `06:45 step ${idx + 1} keeps continuous staged identity ${stagedId} at TUM (no sudden pop-in)`)
    }
    // Any UP train approaching KSR (between TWW and KSR) when KSR UP reads nearest >= 2
    // must stay >= 0.20 km upstream of KSR (higher km in UP direction).
    for (const r of shown) {
      if (r.dir === "UP" && r.pos?.phase === "run" && r.pos.to === "KSR" && r.km > ksrKm && r.km <= twwKm) {
        if (r.km - ksrKm < 0.20 - 1e-6) ksrStandoffOk = false
      }
    }
  }
  check(ksrStandoffOk, "06:45 KSR UP (nearest>=2) keeps approaching UP trains >= 0.20 km upstream of KSR capsule")

  // Bimodal morning ramp-up: 14 stations already at 3.0 min, 11 far stations still at 6.3 min.
  const rampReadings = []
  for (let s = 1; s < 26; s += 1) {
    const sta = m0645.order[s]
    const sp = s <= 14 ? 180 : 380
    for (let k = 0; k < 4; k += 1) {
      const m = Math.round((60 + k * sp) / 60)
      rampReadings.push({ station: sta, dir: "DOWN", dueAt: m * 60_000, ttnt: m })
    }
  }
  const rampHwMin = (measuredHeadways(rampReadings).DOWN ?? 0) / 60
  check(rampHwMin >= 2.5 && rampHwMin <= 3.5, `06:45 morning ramp-up headway responds promptly (~2.5-3.5m, got ${rampHwMin.toFixed(2)}m)`)
}

// ---------------------------------------------------------------------------
// Multi-line generalized DAG engine tests (Stage 2A)
{
  const idx = read("data/lines/index.json")
  check(idx.lines.length === 10, `expected 10 lines in data/lines/index.json, got ${idx.lines.length}`)
  const models = {}
  for (const entry of idx.lines) {
    const cfg = read(entry.file)
    const netL = createNetwork(cfg)
    const modL = createModel(cfg, null)
    const trkL = createTracker(modL)
    check(netL.stationCount === entry.stationCount, `${entry.code} network stationCount`)
    check(modL.dag("UP").nodes.length >= 2 && modL.dag("DOWN").nodes.length >= 2, `${entry.code} DAG nodes`)
    check(typeof trkL.update === "function" && typeof trkL.frame === "function", `${entry.code} tracker ready`)
    models[entry.code] = { cfg, net: netL, model: modL }
  }

  // TKL fork isolation & trunk sharing.
  const tkl = models.TKL.model
  check(tkl.sameTrack({ from: "TKO", to: "HAH" }, { from: "TKO", to: "LHP" }) === false, "TKL POA vs LHP branches are disjoint")
  check(tkl.sameTrack({ from: "NOP", to: "QUB" }, { from: "TKO", to: "LHP" }) === true, "TKL trunk shares track with branch")
  check(tkl.dag("UP").canReach("TKO", "LHP") && tkl.dag("UP").canReach("TKO", "POA"), "TKL UP reaches both LHP and POA from TKO")
  check(tkl.terminusPlatforms("POA") === 1 && tkl.terminusPlatforms("LHP") === 2, "TKL POA is single-platform, LHP is dual")

  // EAL RAC vs FOT parallel isolation & viaRacecourse routing.
  const eal = models.EAL.model
  check(eal.sameTrack({ from: "SHT", to: "RAC" }, { from: "SHT", to: "FOT" }) === false, "EAL RAC vs FOT are disjoint parallel tracks")
  check(eal.pathFor("UP", "LOW", true).includes("RAC") && !eal.pathFor("UP", "LOW", true).includes("FOT"), "EAL viaRacecourse path uses RAC and skips FOT")
  check(eal.pathFor("UP", "LOW", false).includes("FOT") && !eal.pathFor("UP", "LOW", false).includes("RAC"), "EAL normal path uses FOT and skips RAC")

  // AEL express speed cap & horizon.
  const ael = models.AEL.model
  check(ael.physics.speedCapKmh === 142 && ael.physics.mintHorizonMin === 18, "AEL express physics constants")

  // DRL 2-station closed-loop coasting after origin announces ttnt=0 then jumps to ttnt=9.
  const drl = models.DRL.model
  const drlTr = createTracker(drl)
  const baseT = Date.parse("2026-12-21T12:00:00+08:00")
  const mkDrlBoard = (sta, dest, ttnt, t) => ({
    line: "DRL", station: sta, message: "", observedAt: t,
    trains: [{ dest, dir: sta === "DIS" ? "UP" : "DOWN", plat: sta === "DIS" ? "1" : "3", seq: "1", ttnt, delay: false, timeType: "A", source: "-", dueAt: t + ttnt * 60_000 }],
  })
  drlTr.update({ fallback: [], headwayOf: () => 600, boards: [mkDrlBoard("DIS", "SUN", 1, baseT), mkDrlBoard("SUN", "DIS", 5, baseT)] }, baseT)
  drlTr.update({ fallback: [], headwayOf: () => 600, boards: [mkDrlBoard("DIS", "SUN", 0, baseT + 30_000), mkDrlBoard("SUN", "DIS", 4, baseT + 30_000)] }, baseT + 30_000)
  drlTr.update({ fallback: [], headwayOf: () => 600, boards: [mkDrlBoard("DIS", "SUN", 9, baseT + 60_000), mkDrlBoard("SUN", "DIS", 4, baseT + 60_000)] }, baseT + 60_000)
  const drlShown = drlTr.frame(baseT + 90_000)
  const coasting = drlShown.find((r) => r.dir === "UP" && r.pos.phase === "run" && r.pos.from === "DIS" && r.pos.to === "SUN")
  check(Boolean(coasting), "DRL 2-station train coasts DIS->SUN after origin jumps from ttnt=0 to 9")
}

// ---------------------------------------------------------------------------
// Multi-line UI metadata, WCAG palettes & DAG layout tests (Stage 2B)
{
  const idx = read("data/lines/index.json")
  const validCodes = idx.lines.map((l) => l.code)
  const blendRgb = (fgHex, bgHex, a) => {
    const f = hexToRgb(fgHex), b = hexToRgb(bgHex)
    return f.map((v, i) => v * a + b[i] * (1 - a))
  }
  for (const entry of idx.lines) {
    for (const dark of [false, true]) {
      const label = `${entry.code} ${dark ? "dark" : "light"}`
      const bg = THEME_BG[dark ? "dark" : "light"]
      const pal = linePalette(entry.color, dark)
      check(contrastRatio(pal.up, bg) >= 3.0, `${label} up stroke >= 3:1`)
      check(contrastRatio(pal.down, bg) >= 3.0, `${label} down stroke >= 3:1`)
      check(contrastRatio(pal.upInk, bg) >= 4.5, `${label} upInk >= 4.5:1 on bg`)
      check(contrastRatio(pal.downInk, bg) >= 4.5, `${label} downInk >= 4.5:1 on bg`)
      check(contrastRatio(pal.upInk, blendRgb(pal.up, bg, 0.14)) >= 4.5, `${label} upInk >= 4.5:1 on 14% tint`)
      check(contrastRatio(pal.downInk, blendRgb(pal.down, bg, 0.14)) >= 4.5, `${label} downInk >= 4.5:1 on 14% tint`)
      check(contrastRatio(pal.pillBg, pal.pillInk) >= 4.5, `${label} pillInk >= 4.5:1 on pillBg`)
    }
  }

  // resolveLineCode precedence: ?line= > #HASH > saved > default.
  check(resolveLineCode(validCodes, "TML", { search: "?line=eal", hash: "#KTL", saved: "ISL" }) === "EAL", "query param wins over hash/saved")
  check(resolveLineCode(validCodes, "TML", { search: "", hash: "#drl", saved: "ISL" }) === "DRL", "hash wins over saved")
  check(resolveLineCode(validCodes, "TML", { search: "", hash: "", saved: "tkl" }) === "TKL", "saved wins over default")
  check(resolveLineCode(validCodes, "TML", { search: "?line=BAD", hash: "#NOPE", saved: "ZZZ" }) === "TML", "invalid codes fall back to default TML")

  // Layout orientation & branching rules.
  const tmlCfg = read("data/lines/tml.json")
  const tmlLayout = computeLineLayout(tmlCfg, model)
  check(tmlLayout.visualOrder.length === 27 && tmlLayout.visualOrder[0] === "TUM" && tmlLayout.visualOrder.at(-1) === "WKS", "TML layout puts TUM top and WKS bottom")

  const tklCfg = read("data/lines/tkl.json")
  const tklLayout = computeLineLayout(tklCfg, createModel(tklCfg, null))
  check(tklLayout.visualOrder.length === 8 && tklLayout.visualOrder[0] === "POA" && tklLayout.visualOrder.at(-1) === "NOP", "TKL layout puts POA top and NOP bottom")
  const lhpRow = tklLayout.rows.find((r) => r.code === "LHP")
  check(lhpRow?.isBranch === true && lhpRow.upX === BRANCH_UP_X, "TKL LHP row sits on indented right branch")
  check(tklLayout.edges.some((e) => e.from === "LHP" && e.to === "TKO" && e.kind === "fork"), "TKL has curved LHP->TKO fork edge")

  const ealCfg = read("data/lines/eal.json")
  const ealModel = createModel(ealCfg, null)
  const ealCollapsed = computeLineLayout(ealCfg, ealModel, { racActive: false })
  const ealExpanded = computeLineLayout(ealCfg, ealModel, { racActive: true })
  check(ealCollapsed.visualOrder.length === 15 && !ealCollapsed.visualOrder.includes("RAC"), "EAL non-race layout collapses RAC (15 rows)")
  check(ealExpanded.visualOrder.length === 16 && ealExpanded.visualOrder.includes("RAC"), "EAL race-day layout expands RAC (16 rows)")
  check(ealExpanded.rows.find((r) => r.code === "RAC")?.isBranch === true, "EAL RAC sits on indented branch")
  check(ealExpanded.rows.find((r) => r.code === "FOT")?.hasParallelBeside === true, "EAL FOT shifts name right when RAC is expanded")
  check(ealExpanded.shortestPath("SHT", "UNI")?.length >= 2, "EAL shortestPath finds SHT->UNI")

  const drlCfg = read("data/lines/drl.json")
  const drlLayout = computeLineLayout(drlCfg, createModel(drlCfg, null))
  check(drlLayout.visualOrder.join(",") === "SUN,DIS" && drlLayout.rows[0].upX === TRACK_UP_X, "DRL puts SUN top and DIS bottom")

  // Interchanges exclude active line.
  check(interchangesFor("ADM", "ISL").some(([l]) => l === "TWL") && !interchangesFor("ADM", "ISL").some(([l]) => l === "ISL"), "ADM interchanges exclude active ISL")
  check(interchangesFor("TUM", "TML").some(([l]) => l === "LR"), "TUM includes Light Rail interchange")
  check(interchangesFor("AUS", "TML").some(([l]) => l === "HSR"), "AUS includes HSR interchange")

  // v0.9.1: all 98 stations colours, WCAG capsule >= 3:1 (both themes), card header >= 4.5:1 (all tiles + grout).
  const colorsJson = read("data/station-colors.json")
  const allInfoJson = read("data/stations-info.json")
  const allCodes = Object.keys(ALL_STATION_COLORS)
  check(allCodes.length === 98, `ALL_STATION_COLORS must hold 98 stations (got ${allCodes.length})`)
  check(Object.keys(colorsJson.stations).length === 98, "data/station-colors.json must hold 98 stations")
  for (const [code, c] of Object.entries(STATION_COLORS)) {
    check(
      ALL_STATION_COLORS[code]?.bg?.toLowerCase() === c.bg.toLowerCase() &&
        ALL_STATION_COLORS[code]?.fg?.toLowerCase() === c.fg.toLowerCase(),
      `ALL_STATION_COLORS.${code} must match TML STATION_COLORS verbatim`,
    )
  }
  const blendRgb2 = (overRgb, underRgb, a) => overRgb.map((v, i) => v * a + underRgb[i] * (1 - a))
  let minCapDark = Infinity
  let minCapLight = Infinity
  let minHeaderAA = Infinity
  for (const code of allCodes) {
    const col = stationColor(code)
    check(
      col &&
        colorsJson.stations[code]?.bg?.toLowerCase() === col.bg.toLowerCase() &&
        colorsJson.stations[code]?.fg?.toLowerCase() === col.fg.toLowerCase(),
      `ALL_STATION_COLORS.${code} must match data/station-colors.json`,
    )
    for (const dark of [false, true]) {
      const themeBg = THEME_BG[dark ? "dark" : "light"]
      const ratio = contrastRatio(paintedCapsule(capsuleColor(col.bg, dark), dark), themeBg)
      if (dark) minCapDark = Math.min(minCapDark, ratio)
      else minCapLight = Math.min(minCapLight, ratio)
      check(ratio >= MIN_CAPSULE_CONTRAST - 0.02, `${code} capsule clears 3:1 on ${dark ? "dark" : "light"} (got ${ratio.toFixed(2)})`)
    }
    const pal = cardHeaderPalette(code)
    check(pal.fg === cardHeaderText(col.bg) || pal.fg === "#000000" || pal.fg === "#ffffff", `${code} cardHeaderPalette fg valid`)
    for (const tileKey of ["primary", "transA", "transB", "accent"]) {
      const tileHex = pal[tileKey]
      const baseRatio = contrastRatio(pal.fg, tileHex)
      const groutedRatio = contrastRatio(pal.fg, blendRgb2(pal.groutRgb, hexToRgb(tileHex), pal.groutAlpha))
      minHeaderAA = Math.min(minHeaderAA, baseRatio, groutedRatio)
      check(baseRatio >= 4.5, `${code} card header ${tileKey} clears WCAG AA 4.5:1 (got ${baseRatio.toFixed(2)})`)
      check(groutedRatio >= 4.5, `${code} card header ${tileKey}+grout clears WCAG AA 4.5:1 (got ${groutedRatio.toFixed(2)})`)
    }
  }
  check(minCapDark >= 2.98 && minCapLight >= 2.98 && minHeaderAA >= 4.5, `contrast floors ok (cap dark=${minCapDark.toFixed(2)}, light=${minCapLight.toFixed(2)}, cardAA=${minHeaderAA.toFixed(2)})`)

  // lookupFare: 7-column heavy rail, 4-column AEL, and null unserved/missing pairs.
  const tmlFare = lookupFare(allInfoJson.fares.TML, "TUM", "WKS")
  check(tmlFare?.kind === "heavy" && tmlFare.octAdult > 0 && tmlFare.singleAdult > 0, "lookupFare TML returns 7-col heavy fare")
  const aelFare = lookupFare(allInfoJson.fares.AEL, "HOK", "AIR")
  check(aelFare?.kind === "ael" && aelFare.octAdult > 0 && aelFare.singleAdult > 0 && aelFare.singleChild > 0, "lookupFare AEL HOK-AIR returns 4-col fare")
  check(lookupFare(allInfoJson.fares.AEL, "HOK", "KOW") === null, "lookupFare AEL HOK-KOW returns null")
  const racFare = lookupFare(allInfoJson.fares.EAL, "RAC", "ADM")
  check(
    racFare?.kind === "heavy" && racFare.octJoyYou === racFare.octAdult && racFare.octElderlyPwd < racFare.octJoyYou,
    `lookupFare EAL RAC-ADM returns 7-col fare with JoyYou=Adult and Elderly<JoyYou (got ${JSON.stringify(racFare)})`,
  )

  // v0.9.3: DAG-based adjacent navigation for branching/parallel lines (EAL & TKL).
  const ealNames = STRINGS.tc.cardBranchNames.EAL
  const tklNames = STRINGS.tc.cardBranchNames.TKL
  const lmcAdj = adjacentInGraph(ealCfg, "LMC", { visualOrder: ealCollapsed.visualOrder, racActive: false })
  check(lmcAdj.prevs.length === 0 && lmcAdj.nexts.join(",") === "SHS" && lmcAdj.isBranching && ealNames.LMC === "落馬洲支綫", `EAL LMC adj=${JSON.stringify(lmcAdj)}`)
  const lowAdj = adjacentInGraph(ealCfg, "LOW", { visualOrder: ealCollapsed.visualOrder, racActive: false })
  check(lowAdj.prevs.length === 0 && lowAdj.nexts.join(",") === "SHS" && lowAdj.isBranching && ealNames.LOW === "羅湖支綫", `EAL LOW adj=${JSON.stringify(lowAdj)}`)
  const shsAdj = adjacentInGraph(ealCfg, "SHS", { visualOrder: ealCollapsed.visualOrder, racActive: false })
  check(shsAdj.prevs.join(",") === "LOW,LMC" && shsAdj.nexts.join(",") === "FAN", `EAL SHS adj=${JSON.stringify(shsAdj)}`)
  const uniNoRac = adjacentInGraph(ealCfg, "UNI", { visualOrder: ealCollapsed.visualOrder, racActive: false })
  check(uniNoRac.nexts.join(",") === "FOT", `EAL UNI (no RAC) adj=${JSON.stringify(uniNoRac)}`)
  const uniRac = adjacentInGraph(ealCfg, "UNI", { visualOrder: ealExpanded.visualOrder, racActive: true })
  check(uniRac.nexts.join(",") === "FOT,RAC", `EAL UNI (with RAC) adj=${JSON.stringify(uniRac)}`)
  const shtRac = adjacentInGraph(ealCfg, "SHT", { visualOrder: ealExpanded.visualOrder, racActive: true })
  check(shtRac.prevs.join(",") === "FOT,RAC" && shtRac.nexts.join(",") === "TAW", `EAL SHT (with RAC) adj=${JSON.stringify(shtRac)}`)
  const racAdj = adjacentInGraph(ealCfg, "RAC", { visualOrder: ealExpanded.visualOrder, racActive: true })
  check(racAdj.prevs.join(",") === "UNI" && racAdj.nexts.join(",") === "SHT" && racAdj.isBranching && ealNames.RAC === "馬場支綫", `EAL RAC adj=${JSON.stringify(racAdj)}`)
  const fotAdj = adjacentInGraph(ealCfg, "FOT", { visualOrder: ealExpanded.visualOrder, racActive: true })
  check(fotAdj.prevs.join(",") === "UNI" && fotAdj.nexts.join(",") === "SHT", `EAL FOT adj=${JSON.stringify(fotAdj)}`)

  const poaAdj = adjacentInGraph(tklCfg, "POA", { visualOrder: tklLayout.visualOrder })
  check(poaAdj.prevs.length === 0 && poaAdj.nexts.join(",") === "HAH" && poaAdj.isBranching && tklNames.POA === "寶琳支綫", `TKL POA adj=${JSON.stringify(poaAdj)}`)
  const lhpAdj = adjacentInGraph(tklCfg, "LHP", { visualOrder: tklLayout.visualOrder })
  check(lhpAdj.prevs.length === 0 && lhpAdj.nexts.join(",") === "TKO" && lhpAdj.isBranching && tklNames.LHP === "康城支綫", `TKL LHP adj=${JSON.stringify(lhpAdj)}`)
  const tkoAdj = adjacentInGraph(tklCfg, "TKO", { visualOrder: tklLayout.visualOrder })
  check(tkoAdj.prevs.join(",") === "HAH,LHP" && tkoAdj.nexts.join(",") === "TIK", `TKL TKO adj=${JSON.stringify(tkoAdj)}`)
  const hahAdj = adjacentInGraph(tklCfg, "HAH", { visualOrder: tklLayout.visualOrder })
  check(hahAdj.prevs.join(",") === "POA" && hahAdj.nexts.join(",") === "TKO", `TKL HAH adj=${JSON.stringify(hahAdj)}`)

  // v0.9.3: JoyYou (60-64) vs Elderly (65+)/PWD labels & unambiguous accessibility badge copy.
  check(STRINGS.tc.cardFareJoyYou.includes("60–64"), "cardFareJoyYou must specify 60–64")
  check(STRINGS.tc.cardFareElderlyPwd.includes("65+"), "cardFareElderlyPwd must specify 65+")
  const badgeKeys = ["lift", "ramp", "wheelchair-platform", "vertical-platform", "wheelchair-aid", "level"]
  check(STRINGS.tc.cardBadge.level === "無障礙平路", "level badge must read 無障礙平路")
  check(STRINGS.tc.cardBadge.ramp === "無障礙斜道", "ramp badge must read 無障礙斜道")
  for (const key of badgeKeys) {
    const label = STRINGS.tc.cardBadge?.[key]
    const desc = STRINGS.tc.cardBadgeDesc?.[key]
    check(typeof label === "string" && label.length > 0 && label !== "同一層", `cardBadge.${key} must be clear non-empty copy`)
    check(typeof desc === "string" && desc.length >= 8, `cardBadgeDesc.${key} must provide a full accessible description`)
  }
  check(
    typeof STRINGS.tc.cardExitsTitle === "string" &&
      typeof STRINGS.tc.cardExitsTitleNoLm === "string" &&
      STRINGS.tc.cardExitsTitle.length > 0 &&
      STRINGS.tc.cardExitsTitleNoLm.length > 0 &&
      STRINGS.tc.cardExitsTitle !== STRINGS.tc.cardExitsTitleNoLm,
    "cardExitsTitle and cardExitsTitleNoLm must be distinct non-empty titles",
  )

  // v0.9.5: 12 landmark categories and full 98-station MTR system map coverage.
  const expectedLmCats = [
    "shopping_centre", "hotel", "culture_recreation", "government_public",
    "hospital_clinic", "education", "residential", "building",
    "transport", "site", "street", "other",
  ]
  for (const cat of expectedLmCats) {
    check(typeof STRINGS.tc.cardLandmarkCat?.[cat] === "string" && STRINGS.tc.cardLandmarkCat[cat].length > 0, `cardLandmarkCat.${cat} missing`)
  }
  check(/^\d{4}-\d{2}-\d{2}$/.test(allInfoJson.meta?.mtrMapsSnapshot ?? ""), "allInfoJson.meta.mtrMapsSnapshot must be a date")
  const allInfoEntries = Object.values(allInfoJson.stations ?? {})
  check(
    allInfoEntries.length === 98 &&
      allInfoEntries.every((st) => Array.isArray(st.levels) && st.levels.length > 0 && Array.isArray(st.mapPlatforms) && st.mapPlatforms.length > 0),
    "allInfoJson must carry levels and mapPlatforms for all 98 stations",
  )
  // v0.9.6: reconcileLineOrder & cycleLineCode.
  const baseOrder = ["TML", "AEL", "DRL", "EAL", "ISL", "KTL", "SIL", "TCL", "TKL", "TWL"]
  check(
    reconcileLineOrder(baseOrder, JSON.stringify(["EAL", "BOGUS", "TML", "EAL", "isl"])).join(",") === "EAL,TML,ISL,AEL,DRL,KTL,SIL,TCL,TKL,TWL",
    "reconcileLineOrder filters invalid codes, deduplicates, and appends missing lines",
  )
  check(reconcileLineOrder(baseOrder, "TWL,TML").slice(0, 3).join(",") === "TWL,TML,AEL", "reconcileLineOrder supports CSV fallback")
  check(cycleLineCode(baseOrder, "TWL", 1) === "TML" && cycleLineCode(baseOrder, "TML", -1) === "TWL", "cycleLineCode wraps around both ends")
  check(cycleLineCode(baseOrder, "EAL", 1) === "ISL" && cycleLineCode(baseOrder, "EAL", -1) === "DRL", "cycleLineCode steps forward and backward")

  // v0.9.6: Saturday 07:22 DIH->HIK (bound for WKS, 5.1 min headway, 1 wait + 1 dep-dwell in WKS pool + 4 ahead trains).
  const satNow = Date.parse("2027-01-02T07:22:12+08:00")
  const hwMs = 306_000 // 5.1 min
  const wksPoolWait = {
    id: "pool-wait", dir: "UP", dest: "TUM", t0: satNow,
    pos: { phase: "wait", from: "WKS", secsToNext: 120 },
    train: { path: [...model.order].reverse(), obs: [] }, passes: new Map(),
  }
  const wksPoolDwell = {
    id: "pool-dwell", dir: "UP", dest: "TUM", t0: satNow - 60_000,
    pos: { phase: "dwell", from: "WKS", secsToNext: 15 },
    train: { path: [...model.order].reverse(), obs: [] }, passes: new Map(),
  }
  const satObs = [
    boardObs("WKS", "TUM", satNow + 15_000),
    boardObs("WKS", "TUM", satNow + 120_000),
    boardObs("WKS", "TUM", satNow + 120_000 + hwMs),
    boardObs("WKS", "TUM", satNow + 120_000 + hwMs * 2),
  ]
  const focalArrWks = Date.parse("2027-01-02T07:45:00+08:00")
  const focalT0 = focalArrWks - tripCum[26] * 1000
  const aheadRuns = [1, 2, 3, 4].map((k) => ({
    ...fullRun(focalT0 - k * hwMs),
    id: `ahead-${k}`,
  }))
  const focalRun = { ...fullRun(focalT0), id: "focal-dih-hik" }
  const satCtx = schedCtx({
    now: satNow,
    newestAt: satNow,
    measured: { UP: 306, DOWN: 306 },
    observations: satObs,
    runs: [wksPoolWait, wksPoolDwell, ...aheadRuns, focalRun],
  })
  const aheadScheds = aheadRuns.map((r) => buildSchedule(r, satCtx))
  const focalSched = buildSchedule(focalRun, satCtx)
  check(focalSched.queueAhead === 6 && focalSched.queuePos === 7, `07:22 focal train queues behind 2 pool + 4 ahead trains (got ahead=${focalSched.queueAhead}, pos=${focalSched.queuePos})`)
  check(focalSched.turnMinSec === TURN_MIN_SEC && focalSched.turnSec >= TURN_MIN_SEC - 1e-6, `07:22 focal turnaround respects ${TURN_MIN_SEC}s floor (got ${focalSched.turnSec})`)
  for (const [i, sc] of aheadScheds.entries()) {
    check(focalSched.leave > sc.leave, `07:22 focal train leaves strictly after ahead-${i + 1} (${hhmm(focalSched.leave)} > ${hhmm(sc.leave)})`)
  }

  // v0.9.6: Multi-line returnLeg() & single/dual-platform turnaround floor checks.
  const ktlModel = createModel(read("data/lines/ktl.json"), null)
  const tklModel = createModel(tklCfg, null)
  const ealNet2 = createNetwork(ealCfg)
  const ealModel2 = createModel(ealCfg, null)
  check(turnMinSec(ktlModel, "WHA") === SINGLE_PLAT_TURN_MIN_SEC, "KTL WHA uses single-platform turnMinSec")
  check(turnMinSec(tklModel, "POA") === SINGLE_PLAT_TURN_MIN_SEC, "TKL POA uses single-platform turnMinSec")
  check(turnMinSec(tklModel, "LHP") === TURN_MIN_SEC, "TKL LHP uses dual-platform turnMinSec")
  const ealLowPath = ealModel2.pathFor("UP", "LOW", false)
  const ealLowCum = ealModel2.cumArrival(ealLowPath)
  const ealT0 = satNow - 600_000
  const ealLowArr = ealT0 + ealLowCum.at(-1) * 1000
  const ealRun = {
    id: "eal-low-1", dir: "UP", dest: "LOW", t0: ealT0,
    pos: { phase: "run", from: ealLowPath[5], to: ealLowPath[6] },
    train: { path: ealLowPath, obs: [] }, passes: new Map(),
  }
  const ealSched = buildSchedule(ealRun, {
    model: ealModel2,
    network: ealNet2,
    routes: ealNet2.routes,
    observations: [{ station: "LOW", dest: "ADM", dir: "DOWN", dueAt: ealLowArr + 240_000, observedAt: satNow, ttnt: 0, timeType: "D", source: "" }],
    measured: { UP: 300, DOWN: 300 },
    newestAt: satNow,
    now: satNow,
    runs: [ealRun],
  })
  check(
    ealSched.downDir === "DOWN" && ealSched.return !== null && ealSched.returnSource === "board" && ealSched.leave === ealLowArr + 240_000,
    `EAL LOW returnLeg finds DOWN opposite board (got dir=${ealSched.downDir}, src=${ealSched.returnSource})`,
  )
}

if (failed) process.exit(1)
console.log("✓ model ok: geometry, monotonic motion, calibration, headway, frame-rate independence, tracker identity, phone two-frame, 06:45, multi-line DAG & UI layout regressions")
console.log("✓ schedule ok: 27-station readout, three-tier turn-around, short trips, contrast-checked capsules and type")

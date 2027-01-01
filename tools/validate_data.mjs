// Static data checks: the network, the OSM track distances and the config.
//   node tools/validate_data.mjs
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"))
let failed = 0
const check = (ok, message) => {
  if (!ok) {
    console.error(`✗ ${message}`)
    failed += 1
  }
}

const network = read("data/tml-network.json")
const track = read("data/tml-track.json")
const config = read("data/config.json")

const codes = Object.keys(network.stations)
check(codes.length === 27, `network has ${codes.length} stations, expected 27`)
check(network.routes.length === 2, "network needs the two directional routes")
const down = network.routes.find((r) => r.id === "TML-DT")
const up = network.routes.find((r) => r.id === "TML-UT")
check(down?.stations.length === 27 && up?.stations.length === 27, "each route lists 27 stations")
check(down && up && [...down.stations].reverse().join() === up.stations.join(), "UP route is DOWN reversed")
check(down?.stations[0] === "TUM" && down?.stations.at(-1) === "WKS", "TML-DT runs TUM to WKS")
for (const code of codes) {
  const s = network.stations[code]
  check(s.tc && s.en && Number.isFinite(s.lat) && Number.isFinite(s.lng), `station ${code} lacks names or coordinates`)
}
check(!("places" in network), "network must not carry the places list")

let last = -1
for (const code of down.stations) {
  const along = track.stations?.[code]?.along
  check(Number.isFinite(along), `track has no along for ${code}`)
  check(along > last || (along === 0 && last === -1), `track along not increasing at ${code}`)
  last = along
}
const total = (track.stations.WKS.along - track.stations.TUM.along) / 1000
check(total > 50 && total < 60, `line length ${total.toFixed(2)} km looks wrong`)
check(Math.abs(track.lengthM / 1000 - total) < 1, "lengthM disagrees with the station distances")
const allowed = new Set(["line", "source", "lengthM", "stations"])
check(Object.keys(track).every((k) => allowed.has(k)), "tml-track.json carries unexpected fields")
check(/OpenStreetMap/.test(track.source), "track source must credit OpenStreetMap")

check(config.feedProxy === "" || /^https:\/\//.test(config.feedProxy), "feedProxy must be empty or https")

// data/tml-stations-info.json: the station card's static data, built by
// tools/build_station_info.py from the data.gov.hk barrier-free snapshot.
const info = read("data/tml-stations-info.json")
check(info.meta?.version === 2, "station info must declare version 2")
check(info.meta?.line === "TML", "station info is for the Tuen Ma Line")
for (const key of ["snapshot", "osmSnapshot", "landsdSnapshot", "mtrMapsSnapshot", "builtAt"]) {
  check(/^\d{4}-\d{2}-\d{2}$/.test(info.meta?.[key] ?? ""), `station info meta.${key} must be a date`)
}
// The staging dump must be deleted after integration.
check(!existsSync(join(root, "tmp/mtr_maps.app.min.json")), "tmp/mtr_maps.app.min.json must be deleted after integration")
// The notices are the ones the sources ask for, word for word.
check(info.meta?.attribution?.landsd?.notice === "Map from Lands Department", "the Lands Department notice must read exactly \"Map from Lands Department\"")
check(/^https:\/\//.test(info.meta?.attribution?.landsd?.terms ?? ""), "the Lands Department terms link is missing")
check(typeof info.meta?.attribution?.osm?.notice === "string" && info.meta.attribution.osm.notice.length > 0, "the OpenStreetMap notice is missing")
check(info.meta?.attribution?.osm?.license === "ODbL 1.0", "the OpenStreetMap licence must be ODbL 1.0")
const infoCodes = Object.keys(info.stations ?? {})
check(infoCodes.length === 27 && codes.every((code) => infoCodes.includes(code)), "station info must cover exactly the 27 network stations")
const groups = new Set(["AJ", "MJ", "HJ", "VJ"])
const badges = new Set(["level", "ramp", "lift", "wheelchair-platform", "wheelchair-aid", "vertical-platform"])
const landmarkCategories = new Set([
  "building", "site", "street", "transport",
  "shopping_centre", "hotel", "culture_recreation", "government_public",
  "hospital_clinic", "education", "residential", "other",
])
const pdfPath = /^https:\/\/www\.mtr\.com\.hk\/archive\/(ch|en)\/services\/(layouts|maps)\/[a-z]{3}\.pdf$/
for (const code of infoCodes) {
  const station = info.stations[code]
  const lower = code.toLowerCase()
  check(Number.isInteger(station.id), `station info ${code} needs its numeric id`)
  const links = station.links ?? {}
  for (const key of ["layoutZh", "mapZh"]) {
    check(typeof links[key] === "string" && pdfPath.test(links[key]), `station info ${code} ${key} must be a verified archive PDF`)
  }
  check(links.layoutZh?.endsWith(`/layouts/${lower}.pdf`), `station info ${code} layout link points at another station`)
  check(links.mapZh?.endsWith(`/maps/${lower}.pdf`), `station info ${code} map link points at another station`)
  for (const [key, value] of Object.entries(links)) {
    check(typeof value === "string" && /^https:\/\//.test(value), `station info ${code} link ${key} must be https`)
  }
  const items = station.facilities ?? []
  check(items.length >= 20 && items.length <= 25, `station info ${code} lists ${items.length} facilities, expected 20-25`)
  const seen = new Set()
  for (const item of items) {
    check(/^[A-Z]{2}[A-Za-z]{0,2}\d$/.test(item.k ?? ""), `station info ${code} has a bad facility code ${item.k}`)
    check(groups.has(item.g), `station info ${code} facility ${item.k} has an unknown group ${item.g}`)
    check(typeof item.zh === "string" && item.zh.length > 0, `station info ${code} facility ${item.k} needs a name`)
    check(typeof item.cat === "string" && item.cat.length > 0, `station info ${code} facility ${item.k} needs a category`)
    check(item.exitsZh === null || typeof item.exitsZh === "string", `station info ${code} facility ${item.k} exits must be a string or null`)
    check(!/&#|&[a-z]+;/i.test(`${item.zh} ${item.cat} ${item.exitsZh ?? ""}`), `station info ${code} facility ${item.k} still carries an HTML entity`)
    check(!seen.has(item.k), `station info ${code} repeats facility ${item.k}`)
    seen.add(item.k)
  }
  check(typeof station.paidAreaLift === "boolean", `station info ${code} needs paidAreaLift`)

  // Exits: OSM nodes carry coordinates, MTR-only exits carry none, and no
  // coordinates are ever invented for them.
  const exits = station.exits ?? []
  check(Array.isArray(exits) && exits.length >= 1, `station info ${code} must list at least one exit`)
  const exitIds = new Set()
  for (const exit of exits) {
    check(/^[A-Z]\d{0,2}$/.test(exit.id ?? ""), `station info ${code} exit id ${exit.id} is not an exit letter`)
    check(!exitIds.has(exit.id), `station info ${code} repeats exit ${exit.id}`)
    exitIds.add(exit.id)
    check(typeof exit.name === "string" && exit.name.length > 0, `station info ${code} exit ${exit.id} needs a name`)
    check(exit.nameEn === null || typeof exit.nameEn === "string", `station info ${code} exit ${exit.id} nameEn must be a string or null`)
    check(exit.src === "osm" || exit.src === "mtr-bf" || exit.src === "mtr-map", `station info ${code} exit ${exit.id} has an unknown source ${exit.src}`)
    if (exit.src === "osm") {
      check(Number.isFinite(exit.lat) && Number.isFinite(exit.lng), `station info ${code} exit ${exit.id} needs coordinates`)
      check(exit.lat > 22.1 && exit.lat < 22.6 && exit.lng > 113.8 && exit.lng < 114.5, `station info ${code} exit ${exit.id} is outside Hong Kong`)
      check(/^node\/\d+$/.test(exit.osmId ?? ""), `station info ${code} exit ${exit.id} needs its OSM node id`)
    } else {
      check(exit.lat === null && exit.lng === null && exit.osmId === null, `station info ${code} exit ${exit.id} has no OSM node, so it must carry no coordinates`)
    }
    check(Array.isArray(exit.accessible) && exit.accessible.every((badge) => badges.has(badge)), `station info ${code} exit ${exit.id} has an unknown accessibility badge`)
    check(exit.landmarks === undefined || Array.isArray(exit.landmarks), `station info ${code} exit ${exit.id} landmarks must be an array`)
    const isMtrMap = exit.lmSrc === "mtr-map"
    if (exit.lmSrc !== undefined) {
      check(exit.lmSrc === "mtr-map" || exit.lmSrc === "landsd", `station info ${code} exit ${exit.id} unknown lmSrc ${exit.lmSrc}`)
    }
    for (const landmark of exit.landmarks ?? []) {
      check(typeof landmark.n === "string" && landmark.n.length > 0, `station info ${code} exit ${exit.id} has a landmark without a name`)
      check(landmarkCategories.has(landmark.c), `station info ${code} exit ${exit.id} landmark ${landmark.n} has an unknown category ${landmark.c}`)
      if (isMtrMap) {
        check(typeof landmark.grid === "string", `station info ${code} exit ${exit.id} landmark ${landmark.n} grid must be a string`)
      } else {
        check(Number.isInteger(landmark.m) && landmark.m > 0 && landmark.m <= 400, `station info ${code} exit ${exit.id} landmark ${landmark.n} distance ${landmark.m} is out of range`)
        check(!/^[A-Z0-9]{1,4}$/.test(landmark.n), `station info ${code} exit ${exit.id} landmark ${landmark.n} looks like a facility code, not a name`)
      }
      check(landmark.en === undefined || typeof landmark.en === "string", `station info ${code} exit ${exit.id} landmark ${landmark.n} en must be a string`)
      check(!/&#|&[a-z]+;/i.test(`${landmark.n} ${landmark.en ?? ""}`), `station info ${code} exit ${exit.id} landmark ${landmark.n} still carries an HTML entity`)
    }
    check(!/&#|&[a-z]+;/i.test(`${exit.name} ${exit.nameEn ?? ""}`), `station info ${code} exit ${exit.id} still carries an HTML entity`)
    check(!/[０-９Ａ-Ｚａ-ｚ]/.test(`${exit.name} ${exit.nameEn ?? ""}`), `station info ${code} exit ${exit.id} carries unnormalized full-width ASCII`)
    for (const landmark of exit.landmarks ?? []) {
      check(!/[０-９Ａ-Ｚａ-ｚ]/.test(`${landmark.n} ${landmark.en ?? ""}`), `station info ${code} exit ${exit.id} landmark ${landmark.n} carries unnormalized full-width ASCII`)
      check(landmark.n !== `${network.stations[code].tc}站`, `station info ${code} exit ${exit.id} repeats self station name ${landmark.n}`)
    }
  }
  // Concourse split guard: no station may carry both bare X and numbered X1/X2.
  const splitLetters = new Set([...exitIds].filter((id) => id.length > 1 && /^\d+$/.test(id.slice(1))).map((id) => id[0]))
  for (const id of exitIds) {
    if (id.length === 1) check(!splitLetters.has(id), `station info ${code} lists bare concourse node ${id} alongside ${id}1+`)
  }

  // Light Rail & MTR Feeder Bus open data arrays.
  check(Array.isArray(station.lightRail) && station.lightRail.every((r) => typeof r === "string" && /^[0-9]{3}[A-Z]?$/.test(r)), `station info ${code} lightRail must be route code strings`)
  check(
    Array.isArray(station.mtrBus) &&
      station.mtrBus.every((b) => typeof b?.id === "string" && b.id.length > 0 && typeof b?.zh === "string" && b.zh.length > 0 && typeof b?.en === "string" && b.en.length > 0),
    `station info ${code} mtrBus entries need id, zh and en`,
  )
}

// Regression guards for known shared complexes & NWNT interchanges.
const exitSet = (code) => new Set((info.stations[code]?.exits ?? []).map((e) => e.id))
check(exitSet("MEF").has("A"), "MEF (Mei Foo) must include Exit A")
check(exitSet("AUS").has("A") && exitSet("AUS").has("F") && ![...exitSet("AUS")].some((id) => /^[G-N]/.test(id)) && !exitSet("AUS").has("B"), "AUS (Austin) must keep A-F only without HSR G-N or bare B")
check(!exitSet("HOM").has("B") && exitSet("HOM").has("B1"), "HOM (Ho Man Tin) must not list bare concourse B")
for (const id of ["J", "L1", "L3", "L5", "L6", "N2", "N5"]) {
  check(exitSet("ETS").has(id), `ETS (East Tsim Sha Tsui) must include subway Exit ${id}`)
}
check(![...exitSet("ETS")].some((id) => /^[A-HR]/.test(id)), "ETS must not leak TST A-H/R exits")
for (const code of ["TUM", "SIH", "TIS", "YUL"]) {
  check((info.stations[code]?.lightRail ?? []).length >= 3, `${code} must list its Light Rail interchange routes`)
}
for (const code of ["TUM", "SIH", "TIS", "LOP", "YUL"]) {
  check((info.stations[code]?.mtrBus ?? []).length >= 1, `${code} must list its MTR Feeder Bus routes`)
}

// Official station-to-station fares (all 351 unordered pairs across 27 stations).
check(Array.isArray(info.fares?.order) && info.fares.order.join() === down.stations.join(), "info.fares.order must match TML-DT 27-station order")
check(Array.isArray(info.fares?.fields) && info.fares.fields.length === 7, "info.fares.fields must declare the 7 fare columns")
check(Array.isArray(info.fares?.matrix) && info.fares.matrix.length === 27, "info.fares.matrix must have 27 rows")
let farePairs = 0
for (let i = 0; i < 27; i += 1) {
  const row = info.fares?.matrix?.[i] ?? []
  check(row.length === 26 - i, `info.fares.matrix[${i}] has ${row.length} entries, expected ${26 - i}`)
  for (const vals of row) {
    farePairs += 1
    check(Array.isArray(vals) && vals.length === 7 && vals.every((v) => Number.isFinite(v) && v > 0 && v < 100), `invalid fare tuple at row ${i}`)
    const [octAdt, octChild, octStd, octJoy, octEld, sglAdt, sglCon] = vals
    check(octAdt >= octChild && octAdt >= octStd && octAdt >= octJoy && octAdt >= octEld && sglAdt >= sglCon, `adult fare must not be lower than concession at row ${i}`)
  }
}
check(farePairs === 351, `expected 351 TML fare pairs, got ${farePairs}`)

// Totals: a silent half-fetch must not pass.
const allExits = infoCodes.flatMap((code) => info.stations[code].exits ?? [])
const withCoords = allExits.filter((exit) => exit.src === "osm").length
const allLandmarks = allExits.flatMap((exit) => exit.landmarks ?? [])
const zeroLandmarkOsmExits = allExits.filter((exit) => exit.src === "osm" && (exit.landmarks ?? []).length === 0).length
check(allExits.length >= 150, `only ${allExits.length} exits in total, expected at least 150`)
check(withCoords >= 150, `only ${withCoords} exits carry coordinates, expected at least 150`)
check(allLandmarks.length >= 900, `only ${allLandmarks.length} landmarks in total, expected at least 900`)
check(zeroLandmarkOsmExits === 0, `${zeroLandmarkOsmExits} coordinate-bearing OSM exits still have 0 landmarks`)
check(allExits.every((exit) => (exit.landmarks ?? []).length <= (exit.lmSrc === "mtr-map" ? 100 : 15)), "an exit lists more landmarks than allowed")
const bytes = readFileSync(join(root, "data/tml-stations-info.json")).length
check(bytes <= 400_000, `data/tml-stations-info.json is ${bytes} bytes, over the 400 KB ceiling`)

check(
  readdirSync(join(root, "data")).sort().join() === "config.json,lines,station-colors.json,stations-info.json,tml-network.json,tml-stations-info.json,tml-track.json",
  "data/ holds unexpected files",
)

// Multi-line configs: data/lines/index.json and all 10 line JSON files.
const lineIndex = read("data/lines/index.json")
const expectedLines = ["AEL", "DRL", "EAL", "ISL", "KTL", "SIL", "TCL", "TKL", "TML", "TWL"]
check(lineIndex.version === 1 && lineIndex.defaultLine === "TML", "data/lines/index.json needs version 1 and defaultLine TML")
check(Array.isArray(lineIndex.lines) && lineIndex.lines.map((l) => l.code).sort().join() === expectedLines.join(), "data/lines/index.json must list all 10 MTR heavy rail lines")
const lineDirFiles = readdirSync(join(root, "data/lines")).sort()
check(lineDirFiles.join() === ["index.json", ...expectedLines.map((c) => `${c.toLowerCase()}.json`)].sort().join(), "data/lines/ holds unexpected files")
const allLineStationPairs = new Map()
const allLineStations = new Set()
const lineOrders = {}
for (const entry of lineIndex.lines ?? []) {
  const cfg = read(entry.file)
  check(cfg.line === entry.code, `${entry.file} line code mismatch`)
  check(cfg.meta?.tc && cfg.meta?.en && /^#[0-9A-Fa-f]{6}$/.test(cfg.meta?.color ?? ""), `${entry.file} missing meta or color`)
  check(cfg.physics?.speedCapKmh > 60 && cfg.physics?.auditSpeedCapKmh >= cfg.physics?.speedCapKmh, `${entry.file} invalid physics speed caps`)
  const staCodes = Object.keys(cfg.stations ?? {})
  check(staCodes.length === entry.stationCount, `${entry.file} stationCount mismatch`)
  lineOrders[entry.code] = staCodes
  for (const s of staCodes) {
    allLineStations.add(s)
    if (!allLineStationPairs.has(s)) allLineStationPairs.set(s, new Set())
    allLineStationPairs.get(s).add(entry.code)
    const rec = cfg.stations[s]
    check(rec.tc && rec.en && Number.isFinite(rec.lat) && Number.isFinite(rec.lng), `${entry.file} station ${s} invalid`)
    check(rec.lat > 22.1 && rec.lat < 22.6 && rec.lng > 113.8 && rec.lng < 114.5, `${entry.file} station ${s} outside Hong Kong`)
  }
  check(Array.isArray(cfg.routes) && cfg.routes.length >= 2, `${entry.file} needs >= 2 routes`)
  for (const r of cfg.routes ?? []) {
    check(r.id && r.line === entry.code && (r.dir === "UP" || r.dir === "DOWN"), `${entry.file} route ${r.id} invalid header`)
    check(Array.isArray(r.stations) && r.stations.length >= 2 && r.stations.every((s) => cfg.stations[s]), `${entry.file} route ${r.id} unknown station`)
  }
  for (const e of cfg.edges ?? []) {
    check(cfg.stations[e.from] && cfg.stations[e.to] && Number.isFinite(e.km) && e.km > 0, `${entry.file} invalid edge ${e.from}>${e.to}`)
    if (e.priorSec != null) check(Number.isFinite(e.priorSec) && e.priorSec >= 40, `${entry.file} invalid priorSec on ${e.from}>${e.to}`)
  }
  for (const [tCode, tCfg] of Object.entries(cfg.termini ?? {})) {
    check(cfg.stations[tCode] && (tCfg.platforms === 1 || tCfg.platforms === 2), `${entry.file} invalid terminus ${tCode}`)
  }
  if (cfg.tunnels !== undefined) {
    check(Array.isArray(cfg.tunnels), `${entry.file} tunnels must be an array`)
    for (const tun of Array.isArray(cfg.tunnels) ? cfg.tunnels : []) {
      check(
        cfg.stations[tun?.from] && cfg.stations[tun?.to] && typeof tun?.name === "string" && tun.name.trim().length > 0,
        `${entry.file} invalid tunnel ${tun?.from}>${tun?.to} (${tun?.name ?? ""})`,
      )
    }
  }
}

// All-line station colours: data/station-colors.json (98 stations, CC BY-SA 4.0).
const allColors = read("data/station-colors.json")
check(allColors.meta?.version === 1 && allColors.meta?.license === "CC BY-SA 4.0", "station-colors.json meta missing version/license")
check(/^\d{4}-\d{2}-\d{2}$/.test(allColors.meta?.builtAt ?? ""), "station-colors.json meta.builtAt must be a date")
const colorCodes = Object.keys(allColors.stations ?? {})
check(colorCodes.length === 98 && allLineStations.size === 98, `expected 98 unique stations, got colors=${colorCodes.length} lines=${allLineStations.size}`)
for (const code of allLineStations) {
  const c = allColors.stations?.[code]
  check(c && /^#[0-9a-f]{6}$/i.test(c.bg ?? "") && /^#[0-9a-f]{6}$/i.test(c.fg ?? ""), `station-colors.json missing or invalid hex for ${code}`)
}
// Cross-check TML 27 colors verbatim against assets/station-colors.js STATION_COLORS.
const scSource = readFileSync(join(root, "assets/station-colors.js"), "utf8")
const tmlBlock = scSource.match(/export const STATION_COLORS = \{([\s\S]*?)\n\}/)?.[1] ?? ""
for (const m of tmlBlock.matchAll(/([A-Z]{3}): \{ bg: "(#[0-9a-f]{6})", fg: "(#[0-9a-f]{6})" \}/gi)) {
  const [, code, bg, fg] = m
  const got = allColors.stations?.[code]
  check(got?.bg?.toLowerCase() === bg.toLowerCase() && got?.fg?.toLowerCase() === fg.toLowerCase(), `station-colors.json ${code} diverges from TML STATION_COLORS`)
}

// All-line compact station info: data/stations-info.json.
const allInfo = read("data/stations-info.json")
const allInfoBytes = readFileSync(join(root, "data/stations-info.json")).length
check(allInfoBytes <= 950_000, `data/stations-info.json is ${allInfoBytes} bytes, over the 950 KB ceiling`)
check(allInfo.meta?.version === 1, "stations-info.json must declare version 1")
for (const key of ["builtAt", "snapshot", "linesSnapshot", "faresSnapshot", "aelFaresSnapshot", "osmSnapshot", "landsdSnapshot", "mtrMapsSnapshot"]) {
  check(/^\d{4}-\d{2}-\d{2}$/.test(allInfo.meta?.[key] ?? ""), `stations-info.json meta.${key} must be a date`)
}
check(allInfo.meta?.attribution?.osm?.license === "ODbL 1.0", "stations-info.json OSM licence must be ODbL 1.0")
check(allInfo.meta?.attribution?.landsd?.notice === "Map from Lands Department", "stations-info.json LandsD notice missing")
const catalogKeys = Object.keys(allInfo.catalog ?? {})
check(catalogKeys.length >= 30, `stations-info.json catalog has only ${catalogKeys.length} entries`)
check(allInfo.catalog?.AJ1?.zh !== "同一層", `stations-info.json catalog.AJ1.zh must not be bare 同一層`)
for (const [k, v] of Object.entries(allInfo.catalog ?? {})) {
  check(/^[A-Z]{2}[A-Za-z]{0,2}\d$/.test(k), `stations-info.json bad catalog key ${k}`)
  check(groups.has(v.g) && typeof v.cat === "string" && v.cat.length > 0 && typeof v.zh === "string" && v.zh.length > 0 && v.zh !== k, `stations-info.json bad catalog entry ${k}`)
}
const allInfoCodes = Object.keys(allInfo.stations ?? {})
check(allInfoCodes.length === 98 && [...allLineStations].every((c) => allInfoCodes.includes(c)), "stations-info.json must cover all 98 unique stations")
const lmCats = new Set(["b", "s", "r", "t", "sc", "ho", "cr", "gp", "hc", "ed", "re", "o"])
let platPairs = 0
let allFacTotal = 0
let allExitTotal = 0
let allLmStations = 0
let allLmExits = 0
let allLmTotal = 0
let allLevelStations = 0
let allMapPlatStations = 0
for (const code of allInfoCodes) {
  const st = allInfo.stations[code]
  const lower = code.toLowerCase()
  check(code === "RAC" ? st.id === 70 : Number.isInteger(st.id), `stations-info.json ${code} invalid id`)
  check(Array.isArray(st.lines) && st.lines.length >= 1, `stations-info.json ${code} missing lines`)
  for (const key of ["layoutZh", "mapZh"]) {
    check(typeof st.links?.[key] === "string" && pdfPath.test(st.links[key]), `stations-info.json ${code} ${key} must be verified archive PDF`)
  }
  check(st.links?.layoutZh?.endsWith(`/layouts/${lower}.pdf`) && st.links?.mapZh?.endsWith(`/maps/${lower}.pdf`), `stations-info.json ${code} PDF link mismatch`)
  for (const [key, val] of Object.entries(st.links ?? {})) {
    check(typeof val === "string" && /^https:\/\//.test(val), `stations-info.json ${code} link ${key} must be https`)
  }
  const expLines = allLineStationPairs.get(code) ?? new Set()
  for (const ln of expLines) {
    const plat = st.platforms?.[ln]
    check(plat && Array.isArray(plat.UP) && Array.isArray(plat.DOWN) && (plat.UP.length > 0 || plat.DOWN.length > 0), `stations-info.json ${code} missing empirical platforms for ${ln}`)
    platPairs += 1
  }
  const facs = st.facilities ?? []
  check(Array.isArray(facs) && facs.length >= 10, `stations-info.json ${code} unexpected facility count ${facs.length}`)
  for (const f of facs) {
    check(Array.isArray(f) && f.length === 2 && allInfo.catalog[f[0]] && (f[1] === null || typeof f[1] === "string"), `stations-info.json ${code} bad facility tuple`)
  }
  allFacTotal += facs.length
  if (Array.isArray(st.levels) && st.levels.length >= 1) allLevelStations += 1
  if (Array.isArray(st.mapPlatforms) && st.mapPlatforms.length >= 1) allMapPlatStations += 1
  check(st.streets === undefined || Array.isArray(st.streets), `stations-info.json ${code} streets must be an array`)
  for (const am of st.amenities ?? []) {
    const text = JSON.stringify(am)
    check(!/未核實|未確認/.test(text), `stations-info.json ${code} amenity contains unverified marker: ${text}`)
  }
  const stExits = st.exits ?? []
  check(Array.isArray(stExits) && stExits.length >= 1, `stations-info.json ${code} must have >= 1 exit`)
  let stHasLm = false
  for (const e of stExits) {
    check(/^[A-Z]\d{0,2}$/.test(e.id ?? "") && typeof e.name === "string" && e.name.length > 0, `stations-info.json ${code} bad exit ${e.id}`)
    check(e.src === "osm" || e.src === "mtr-bf" || e.src === "mtr-map", `stations-info.json ${code} ${e.id} unknown src ${e.src}`)
    if (e.lmSrc !== undefined) {
      check(e.lmSrc === "mtr-map" || e.lmSrc === "landsd", `stations-info.json ${code} ${e.id} unknown lmSrc ${e.lmSrc}`)
    }
    if (e.landmarks !== undefined) {
      const isMtrMap = e.lmSrc === "mtr-map"
      check(Array.isArray(e.landmarks) && e.landmarks.length >= 1, `stations-info.json ${code} ${e.id} landmarks must be non-empty array when present`)
      for (const lm of e.landmarks) {
        const thirdOk = isMtrMap
          ? typeof lm[2] === "string"
          : (Number.isInteger(lm[2]) && lm[2] > 0 && lm[2] <= 400)
        check(
          Array.isArray(lm) &&
            (lm.length === 3 || lm.length === 4) &&
            typeof lm[0] === "string" &&
            lm[0].length > 0 &&
            lmCats.has(lm[1]) &&
            thirdOk &&
            (lm.length === 3 || (typeof lm[3] === "string" && lm[3].length > 0)),
          `stations-info.json ${code} ${e.id} bad landmark tuple`,
        )
      }
      stHasLm = true
      allLmExits += 1
      allLmTotal += e.landmarks.length
    }
  }
  if (stHasLm) allLmStations += 1
  allExitTotal += stExits.length
}
check(allLevelStations === 98, `expected 98/98 stations with levels, got ${allLevelStations}`)
check(allMapPlatStations === 98, `expected 98/98 stations with mapPlatforms, got ${allMapPlatStations}`)
// Shared 27 TML stations must carry identical exit IDs, levels, and streets across both JSONs.
for (const code of infoCodes) {
  const tmlIds = (info.stations[code]?.exits ?? []).map((e) => e.id).sort().join(",")
  const allIds = (allInfo.stations[code]?.exits ?? []).map((e) => e.id).sort().join(",")
  check(tmlIds === allIds, `shared station ${code} exit IDs diverge: tml=[${tmlIds}] all=[${allIds}]`)
  check(
    JSON.stringify(info.stations[code]?.levels ?? []) === JSON.stringify(allInfo.stations[code]?.levels ?? []),
    `shared station ${code} levels diverge`,
  )
  check(
    JSON.stringify(info.stations[code]?.streets ?? []) === JSON.stringify(allInfo.stations[code]?.streets ?? []),
    `shared station ${code} streets diverge`,
  )
}
// Official mtr_bus_stops.csv route coverage regressions.
const busIds = (src, code) => (src.stations[code]?.mtrBus ?? []).map((b) => b.id).sort().join(",")
check(busIds(info, "SIH") === "K51,K51A,K54,K54A,K58", `TML SIH mtrBus mismatch: ${busIds(info, "SIH")}`)
check(busIds(info, "TUM") === "506,K51,K51A,K52,K52A,K52P,K53,K53S,K58", `TML TUM mtrBus mismatch: ${busIds(info, "TUM")}`)
check(busIds(info, "YUL") === "K65,K74", `TML YUL mtrBus mismatch: ${busIds(info, "YUL")}`)
check(busIds(allInfo, "SIH") === "K51,K51A,K54,K54A,K58", `allInfo SIH mtrBus mismatch: ${busIds(allInfo, "SIH")}`)
check(busIds(allInfo, "TUM") === "506,K51,K51A,K52,K52A,K52P,K53,K53S,K58", `allInfo TUM mtrBus mismatch: ${busIds(allInfo, "TUM")}`)
check(busIds(allInfo, "YUL") === "K65,K74", `allInfo YUL mtrBus mismatch: ${busIds(allInfo, "YUL")}`)
check(allLmStations === 98 && allLmExits >= 585, `stations-info.json landmark coverage too low: ${allLmStations}/98 stations, ${allLmExits}/${allExitTotal} exits`)
check(platPairs === 121, `expected 121 line-station platform records, got ${platPairs}`)
for (const ln of expectedLines) {
  const f = allInfo.fares?.[ln]
  const n = lineOrders[ln]?.length ?? 0
  check(f && Array.isArray(f.order) && f.order.length === n, `stations-info.json fares.${ln} order mismatch`)
  check(Array.isArray(f?.fields) && (ln === "AEL" ? f.fields.length === 4 : f.fields.length === 7), `stations-info.json fares.${ln} fields mismatch`)
  check(Array.isArray(f?.matrix) && f.matrix.length === n, `stations-info.json fares.${ln} matrix row count mismatch`)
  for (let i = 0; i < n; i += 1) {
    const row = f.matrix[i] ?? []
    check(row.length === n - 1 - i, `stations-info.json fares.${ln} row ${i} length mismatch`)
    for (const tuple of row) {
      if (tuple === null) continue
      const cols = ln === "AEL" ? 4 : 7
      check(Array.isArray(tuple) && tuple.length === cols && tuple.every((v) => Number.isFinite(v) && v > 0 && v < 250), `stations-info.json fares.${ln} invalid tuple`)
    }
  }
}
const aelOrder = allInfo.fares?.AEL?.order ?? []
const aelPair = (a, b) => {
  const i = aelOrder.indexOf(a), j = aelOrder.indexOf(b)
  const [lo, hi] = i < j ? [i, j] : [j, i]
  return allInfo.fares?.AEL?.matrix?.[lo]?.[hi - lo - 1]
}
check(aelPair("HOK", "KOW") === null && aelPair("HOK", "TSY") === null && aelPair("KOW", "TSY") === null, "AEL unserved city pairs must be null")
check(Array.isArray(aelPair("HOK", "AIR")) && aelPair("HOK", "AIR").length === 4, "AEL HOK-AIR must have 4-column fare")
const ealOrder = allInfo.fares?.EAL?.order ?? []
const ealPair = (a, b) => {
  const i = ealOrder.indexOf(a), j = ealOrder.indexOf(b)
  const [lo, hi] = i < j ? [i, j] : [j, i]
  return allInfo.fares?.EAL?.matrix?.[lo]?.[hi - lo - 1]
}
check(Array.isArray(ealPair("RAC", "ADM")) && ealPair("RAC", "ADM").length === 7, "EAL RAC-ADM must have 7-column official fare (Station_ID=70)")
// TCL real-track km must be >= haversine straight-line distance.
const haversineKm = (a, b) => {
  const toRad = (d) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(h))
}
const tclCfg = read("data/lines/tcl.json")
for (const [u, v] of [["TSY", "SUN"], ["SUN", "TUC"]]) {
  const edge = tclCfg.edges.find((e) => (e.from === u && e.to === v) || (e.from === v && e.to === u))
  const hv = haversineKm(tclCfg.stations[u], tclCfg.stations[v])
  check(edge && edge.km >= hv - 0.05, `TCL ${u}-${v} edge km (${edge?.km}) shorter than haversine (${hv.toFixed(2)} km)`)
}
const aelCfg = read("data/lines/ael.json")
check(aelCfg.termini?.HOK?.platforms === 1 && aelCfg.termini?.AWE?.platforms === 1, "AEL HOK and AWE must declare 1 platform")

if (failed) process.exit(1)
console.log(`✓ data ok: ${codes.length} stations, ${total.toFixed(2)} km, TML info ${infoCodes.length} stations / ${infoCodes.reduce((n, code) => n + info.stations[code].facilities.length, 0)} facilities / ${allExits.length} exits / ${allLandmarks.length} landmarks / ${farePairs} fare pairs (${bytes} bytes), all-line info ${allInfoCodes.length} stations / ${platPairs} platforms / ${allFacTotal} facilities / ${allExitTotal} exits / ${allLmExits} exits with ${allLmTotal} landmarks (${allInfoBytes} bytes), ${lineIndex.lines.length} line configs ok`)

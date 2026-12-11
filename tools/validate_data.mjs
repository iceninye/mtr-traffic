// Static data checks: the network, the OSM track distances and the config.
//   node tools/validate_data.mjs
import { readFileSync, readdirSync } from "node:fs"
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
check(info.meta?.version === 1, "station info must declare version 1")
check(info.meta?.line === "TML", "station info is for the Tuen Ma Line")
check(/^\d{4}-\d{2}-\d{2}$/.test(info.meta?.snapshot ?? ""), "station info needs a snapshot date")
check(typeof info.meta?.attribution === "object" && info.meta.attribution !== null, "station info keeps the attribution slot for v0.5.0")
const infoCodes = Object.keys(info.stations ?? {})
check(infoCodes.length === 27 && codes.every((code) => infoCodes.includes(code)), "station info must cover exactly the 27 network stations")
const groups = new Set(["AJ", "MJ", "HJ", "VJ"])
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
  // Reserved for v0.5.0 (OSM exits); the shape must already be an array.
  check(Array.isArray(station.exits), `station info ${code} must keep an exits array for v0.5.0`)
}

check(
  readdirSync(join(root, "data")).sort().join() === "config.json,tml-network.json,tml-stations-info.json,tml-track.json",
  "data/ holds unexpected files",
)

if (failed) process.exit(1)
console.log(`✓ data ok: ${codes.length} stations, ${total.toFixed(2)} km, station info ${infoCodes.length} stations / ${infoCodes.reduce((n, code) => n + info.stations[code].facilities.length, 0)} facilities (snapshot ${info.meta.snapshot})`)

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
check(readdirSync(join(root, "data")).sort().join() === "config.json,tml-network.json,tml-track.json", "data/ holds unexpected files")

if (failed) process.exit(1)
console.log(`✓ data ok: ${codes.length} stations, ${total.toFixed(2)} km`)

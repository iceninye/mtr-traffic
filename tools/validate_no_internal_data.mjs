// Guards the rule that nothing from MTR's internal data is in the app: no
// timetable, duty sheet, running-time table, crossover, map or technical
// layer. Scans the code that ships (not docs, which describe what was removed).
//   node tools/validate_no_internal_data.mjs
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join, relative } from "node:path"

const root = fileURLToPath(new URL("..", import.meta.url))
let failed = 0
const fail = (m) => {
  console.error(`✗ ${m}`)
  failed += 1
}

// Paths that must not exist.
for (const p of [
  "data/timetables", "data/duties", "data/tml-timetable.json", "data/calendar.json", "data/overlays.json",
  "data/td-crossovers.json", "data/td-segments.json", "data/tml-segments.json", "lib/maplibre", "lib/tml-timetable.js",
  "lib/tml-duties.js", "lib/td-search.js", "lib/td-presentation.js", "lib/td-infrastructure.js", "lib/td-operations.js",
]) if (existsSync(join(root, p))) fail(`${p} must not exist`)

const SHIPPED = ["assets", "lib", "data", "index.html", "sw.js", "site.webmanifest", "worker", "tools/build_data.py"]
const FORBIDDEN = [
  /timetable/i, /duty\s*sheet/i, /dutysheet/i, /\bduties\b/i, /渡線/, /尋找/, /更份/, /時間表/,
  /maplibre/i, /openfreemap/i, /crossover/i, /\bTD_TML\b/, /TML1100B|TML6090A|TML7090/, /\b1101\b.*\b6091\b/,
  /Run\s*\d/i, /\bpublished[_ ]?hops?\b/i, /\bperiods\b.*\bbands\b/i,
]

function* files(path) {
  const full = join(root, path)
  if (!existsSync(full)) return
  if (statSync(full).isFile()) {
    yield full
    return
  }
  for (const name of readdirSync(full)) {
    if (name === "node_modules" || name.startsWith(".")) continue
    yield* files(join(path, name))
  }
}

for (const entry of SHIPPED) {
  for (const file of files(entry)) {
    const text = readFileSync(file, "utf8")
    const lines = text.split("\n")
    lines.forEach((line, i) => {
      // Comments that say what is NOT there are fine.
      if (/\bno timetable\b|There is no timetable|No timetable behind/i.test(line)) return
      for (const re of FORBIDDEN) {
        if (re.test(line)) fail(`${relative(root, file)}:${i + 1} matches ${re}: ${line.trim().slice(0, 90)}`)
      }
    })
  }
}

// The only data files, and the only external sources they may name.
const net = JSON.parse(readFileSync(join(root, "data/tml-network.json"), "utf8"))
if (!/keithligh\/hk-traffic-intelligence/.test(net.source?.repo ?? "")) fail("network source must be the MIT hk-traffic-intelligence file")

if (failed) process.exit(1)
console.log("✓ no internal MTR data: only the data.gov.hk feed, the MIT station list and OSM distances")

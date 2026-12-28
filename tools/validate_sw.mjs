// The offline shell must list every file the page loads.
//   node tools/validate_sw.mjs
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, posix, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (p) => readFileSync(resolve(root, p), "utf8")
const normalize = (p) => p.replace(/^\.\//u, "").replace(/^\//u, "")

const sw = read("sw.js")
const shell = new Set([...(sw.match(/const SHELL = \[([\s\S]*?)\]/u)?.[1] ?? "").matchAll(/["']([^"']+)["']/gu)].map((m) => normalize(m[1])))
const required = new Set()
// Data files are fetched at runtime (fetchJson), so the import graph below
// cannot find them: every top-level file in data/ and every line config under
// data/lines/ has to be listed by hand.
for (const name of readdirSync(resolve(root, "data"))) {
  if (statSync(resolve(root, "data", name)).isFile()) required.add(`data/${name}`)
}
for (const name of readdirSync(resolve(root, "data/lines"))) {
  if (name.endsWith(".json") && statSync(resolve(root, "data/lines", name)).isFile()) {
    required.add(`data/lines/${name}`)
  }
}
for (const m of read("index.html").matchAll(/(?:src|href)=["']([^"']+)["']/gu)) {
  if (m[1].startsWith("#") || /^https?:/u.test(m[1])) continue
  required.add(normalize(m[1]))
}
const queue = ["assets/app.js"]
const seen = new Set()
while (queue.length) {
  const path = queue.shift()
  if (seen.has(path)) continue
  seen.add(path)
  required.add(path)
  for (const m of read(path).matchAll(/^\s*import\s+(?:[^"']+\s+from\s+)?["']([^"']+)["']/gmu)) {
    if (m[1].startsWith(".")) queue.push(posix.normalize(posix.join(dirname(path), m[1])))
  }
}

let failed = 0
for (const p of required) {
  if (!existsSync(resolve(root, p))) { console.error(`✗ ${p} is loaded but missing`); failed += 1 }
  else if (!shell.has(p) && p !== "") { console.error(`✗ ${p} is loaded but not in the service worker SHELL`); failed += 1 }
}
for (const p of shell) {
  if (p !== "" && !existsSync(resolve(root, p))) { console.error(`✗ SHELL lists ${p} which does not exist`); failed += 1 }
}
// The manifest must work under a subpath too (GitHub Pages): no root-absolute
// path, and every icon must exist.
const manifest = JSON.parse(read("site.webmanifest"))
const manifestPaths = [manifest.start_url, manifest.scope, ...(manifest.icons ?? []).map((icon) => icon.src)]
for (const p of manifestPaths) {
  if (typeof p !== "string" || p === "") { console.error("✗ site.webmanifest has an empty path"); failed += 1; continue }
  if (p.startsWith("/")) { console.error(`✗ site.webmanifest path ${p} is root-absolute`); failed += 1; continue }
  const rel = normalize(p)
  if (rel !== "" && !existsSync(resolve(root, rel))) { console.error(`✗ site.webmanifest path ${p} does not exist`); failed += 1 }
}
const cache = sw.match(/const CACHE = "([^"]+)"/u)?.[1]
if (cache !== "mtr-traffic-shell-v19") { console.error(`✗ cache name ${cache}`); failed += 1 }
if (failed) process.exit(1)
console.log(`✓ service worker shell covers ${required.size} loaded files`)

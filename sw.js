// Offline shell for the diagram. Only same-origin GETs are cached; the MTR
// feed and the Observatory weather calls are cross-origin, so the fetch
// handler below passes them straight through — nothing stale is ever replayed
// while the network is up.

const CACHE = "mtr-traffic-shell-v18"
const SHELL = [
  "./",
  "index.html",
  "site.webmanifest",
  "assets/app.css",
  "assets/app.js",
  "assets/line-meta.js",
  "assets/strings.js",
  "assets/helpers.js",
  "assets/station-colors.js",
  "assets/train-schedule.js",
  "assets/station-card.js",
  "assets/own-readings.js",
  "assets/weather.js",
  "assets/icon.svg",
  "apple-touch-icon.png",
  "android-chrome-192x192.png",
  "android-chrome-512x512.png",
  "android-chrome-maskable-512x512.png",
  "lib/mtr-estimate.js",
  "lib/mtr-feed.js",
  "lib/mtr-network.js",
  "lib/mtr-occupancy.js",
  "lib/mtr-proxy.js",
  "lib/mtr-schedule.js",
  "lib/tml-model.js",
  "lib/tml-motion.js",
  "data/tml-network.json",
  "data/tml-track.json",
  "data/config.json",
  // Fetched at runtime, so the import graph below cannot find them.
  "data/station-colors.json",
  "data/stations-info.json",
  "data/tml-stations-info.json",
  "data/lines/index.json",
  "data/lines/ael.json",
  "data/lines/drl.json",
  "data/lines/eal.json",
  "data/lines/isl.json",
  "data/lines/ktl.json",
  "data/lines/sil.json",
  "data/lines/tcl.json",
  "data/lines/tkl.json",
  "data/lines/tml.json",
  "data/lines/twl.json",
]

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

// Serialising writes per URL prevents an older, slower response from replacing
// a newer one.
const cacheWrites = new Map()
function putCached(request, copy) {
  const key = request.url
  const previous = cacheWrites.get(key) ?? Promise.resolve()
  const write = previous.catch(() => {}).then(() => caches.open(CACHE).then((cache) => cache.put(request, copy)))
  cacheWrites.set(key, write)
  write.finally(() => { if (cacheWrites.get(key) === write) cacheWrites.delete(key) }).catch(() => {})
  return write
}

self.addEventListener("fetch", (event) => {
  const request = event.request
  if (request.method !== "GET") return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  // Revalidate against the server every time (a cheap conditional GET): GitHub
  // Pages lets browsers reuse a file for 10 minutes, and after a release that
  // could pair a new app.js with an old lib/*.js whose exports it imports.
  event.respondWith(answer(event, request))
})

// 先問網絡（唔係先用快取），但訊號差時唔好等到失敗：3 秒未答就先出快取，網絡背後繼續跑並更新快取。
const SLOW_MS = 3000

async function answer(event, request) {
  const network = fetch(request, { cache: "no-cache" }).then((response) => {
    if (response.ok) {
      putCached(request, response.clone()).catch(() => {})
    }
    return response
  })
  const cached = await caches.match(request)
  if (!cached) return network.catch(() => Response.error())
  event.waitUntil(network.catch(() => {}))
  let timer
  const slow = new Promise((resolve) => { timer = setTimeout(() => resolve(cached), SLOW_MS) })
  return Promise.race([network.catch(() => cached), slow]).finally(() => clearTimeout(timer))
}

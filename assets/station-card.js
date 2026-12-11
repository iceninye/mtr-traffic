// The station card: tapping a station row opens a panel with that station's
// public information. It is static data plus the station's own board, so it
// opens even when the feed has nothing (last service, a withheld board).
//
// Nothing here comes from an operator-internal document: the header colours
// are the published station colours (assets/station-colors.js, CC BY-SA 4.0),
// the facilities are the data.gov.hk barrier-free snapshot, and the links are
// the public MTR PDFs verified by tools/build_station_info.py.
//
// The card is an HTML panel rather than a <dialog> for the same reason the
// pick bar is: the diagram repaints every second, and a panel that rewrites
// itself only when its markup actually changes (the dataset.html guard below)
// keeps a tap on a link from being lost to a replaced node.

import { STATION_COLORS, contrastRatio, stationText } from "./station-colors.js"
import { sortByDue } from "./helpers.js"

// The two directions, in the order the diagram lists them.
const DIRS = [
  ["UP", "up", "toTum"],
  ["DOWN", "down", "toWks"],
]

// Facility groups the card opens by default: getting in and around the
// station. The other two stay collapsed but are all still listed.
const OPEN_GROUPS = new Set(["AJ", "MJ"])

export function createStationCard({ host, strings, name, nameEn, interchange, escapeHtml }) {
  let openCode = null
  let returnFocus = null
  let openMeta = null

  const s = () => strings()

  // Nearest first, and never more than the four trains the feed itself sends.
  function trainRows(list) {
    return sortByDue(list).slice(0, 4)
  }

  function trainsHtml(payload) {
    const t = s()
    return DIRS.map(([dir, key, labelKey]) => {
      const rows = trainRows(payload?.[key])
      const head = `<span class="sc-arrow" data-dir="${dir}" aria-hidden="true">${dir === "UP" ? "▲" : "▼"}</span>${escapeHtml(t[labelKey])}`
      if (!rows.length) return `<p class="sc-dir" data-dir="${dir}">${head}<em>${escapeHtml(t.cardTrainsNone)}</em></p>`
      // The direction label already names the terminus, so the destination is
      // only worth showing when the train stops short of it.
      const dest = rows[0]?.dest && rows[0].dest !== (dir === "UP" ? "TUM" : "WKS")
        ? `<i>${escapeHtml(t.cardTo(name(rows[0].dest)))}</i>`
        : ""
      const times = rows.map((row) => `<b>${escapeHtml(row.ttnt <= 0 ? t.due : t.cardMinutes(row.ttnt))}</b>`).join("")
      return `<p class="sc-dir" data-dir="${dir}">${head}${dest}${times}</p>`
    }).join("")
  }

  function facilitiesHtml(info) {
    const t = s()
    const items = info?.facilities ?? []
    if (!items.length) return `<p class="sc-none">${escapeHtml(t.cardFacilitiesNone)}</p>`
    const groups = new Map()
    for (const item of items) {
      const key = item.g ?? ""
      if (!groups.has(key)) groups.set(key, { cat: item.cat ?? "", items: [] })
      groups.get(key).items.push(item)
    }
    const blocks = [...groups.entries()].map(([group, { cat, items: list }]) => {
      const rows = list
        .map((item) => {
          const exit = item.exitsZh ? `<span class="sc-exit">${escapeHtml(item.exitsZh)}</span>` : ""
          return `<li><span>${escapeHtml(item.zh ?? "")}</span>${exit}</li>`
        })
        .join("")
      const open = OPEN_GROUPS.has(group)
      return `<details${open ? " open" : ""}><summary>${escapeHtml(cat)}<em>${list.length}</em></summary><ul>${rows}</ul></details>`
    })
    const snapshot = openMeta?.snapshot ? t.cardSnapshot(openMeta.snapshot) : ""
    return `${blocks.join("")}${snapshot ? `<p class="sc-note">${escapeHtml(snapshot)}</p>` : ""}`
  }

  function linksHtml(info) {
    const t = s()
    const links = info?.links
    if (!links) return ""
    const rows = [
      ["layoutZh", t.cardLayoutZh],
      ["mapZh", t.cardMapZh],
      ["layoutEn", t.cardLayoutEn],
      ["mapEn", t.cardMapEn],
      ["services", t.cardServices],
      ["data", t.cardDataGov],
    ]
      .filter(([key]) => typeof links[key] === "string" && /^https:\/\//.test(links[key]))
      .map(([key, label]) => `<li><a href="${escapeHtml(links[key])}" target="_blank" rel="noopener">${escapeHtml(label)}</a></li>`)
      .join("")
    return rows ? `<section class="sc-links"><h3>${escapeHtml(t.cardLinksTitle)}</h3><ul>${rows}</ul></section>` : ""
  }

  function shell(code, info) {
    const t = s()
    const colors = STATION_COLORS[code] ?? { bg: "#f7fbff", fg: "#16202c" }
    const ink = stationText(code)
    // The line colour comes from the public system map; the ink on it is
    // chosen so the code stays readable whichever colour it is painted on.
    const tags = (interchange[code] ?? [])
      .map(([line, color]) => {
        const ink = contrastRatio(color, "#ffffff") >= 4.5 ? "#ffffff" : "#16202c"
        return `<span class="sc-tag" style="background:${escapeHtml(color)};color:${ink}">${escapeHtml(line)}</span>`
      })
      .join("")
    return (
      `<div class="scard-head" style="--sc-bg:${escapeHtml(colors.bg)};--sc-fg:${escapeHtml(ink)}">` +
      `<div class="scard-names"><b id="scard-title">${escapeHtml(name(code))}</b><span>${escapeHtml(nameEn(code))}</span></div>` +
      `<button type="button" class="btn sc-close" aria-label="${escapeHtml(t.cardClose)}">×</button>` +
      `</div>` +
      `<div class="scard-body">` +
      (tags ? `<p class="sc-xfer">${escapeHtml(t.cardInterchange)}${tags}</p>` : "") +
      `<section class="sc-trains"><h3>${escapeHtml(t.cardTrainsTitle)}</h3><div class="scard-trains"></div></section>` +
      `<section class="sc-fac"><h3>${escapeHtml(t.cardFacilities)}</h3>${facilitiesHtml(info)}</section>` +
      linksHtml(info) +
      `</div>`
    )
  }

  // Only the live part is rewritten, and only when its markup changed.
  function update(payload = {}) {
    if (!openCode) return
    const node = host.querySelector(".scard-trains")
    if (!node) return
    const html = trainsHtml(payload)
    if (node.dataset.html !== html) {
      node.dataset.html = html
      node.innerHTML = html
    }
  }

  function open(code, payload = {}) {
    if (openCode === null) returnFocus = document.activeElement
    openCode = code
    openMeta = payload.meta ?? null
    host.hidden = false
    host.dataset.code = code
    host.innerHTML = shell(code, payload.info ?? null)
    update(payload)
    host.querySelector(".sc-close")?.focus()
  }

  function close() {
    if (openCode === null) return false
    openCode = null
    openMeta = null
    host.hidden = true
    host.replaceChildren()
    delete host.dataset.code
    const target = returnFocus
    returnFocus = null
    if (target && typeof target.focus === "function" && document.contains(target)) target.focus()
    return true
  }

  return { isOpen: () => openCode !== null, code: () => openCode, open, update, close }
}

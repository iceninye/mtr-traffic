// The station card: tapping a station row opens a panel with that station's
// public information. It is static data plus the station's own board, so it
// opens even when the feed has nothing (last service, a withheld board).
//
// Nothing here comes from an operator-internal document: the header colours
// are the published station colours (assets/station-colors.js, CC BY-SA 4.0),
// the facilities are the data.gov.hk barrier-free snapshot, the exits and their
// coordinates are OpenStreetMap (ODbL), the surrounding labels are the Lands
// Department Map API, and the documents are the public MTR PDFs.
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

// Badge keys, in the order they are shown next to an exit.
const BADGE_KEYS = ["lift", "ramp", "wheelchair-platform", "vertical-platform", "wheelchair-aid", "level"]

// Two inline drawings, so the document cards need no image request and work
// offline. They only have to say "plan" and "street map" at 20 px.
const ART = {
  layout:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10M15 4v6"/><path d="M6 14h2M12 14h2M17 14h2"/></svg>',
  map:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4 6l5-2 6 2 5-2v14l-5 2-6-2-5 2z"/><path d="M9 4v14M15 6v14"/><circle cx="12" cy="11" r="1.6"/></svg>',
}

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
    const paid = info?.paidAreaLift ? `<p class="sc-note">${escapeHtml(t.cardPaidLift)}</p>` : ""
    return `${blocks.join("")}${paid}${snapshot ? `<p class="sc-note">${escapeHtml(snapshot)}</p>` : ""}`
  }

  function badgesHtml(accessible) {
    const t = s()
    const list = BADGE_KEYS.filter((key) => (accessible ?? []).includes(key))
    if (!list.length) return ""
    return `<span class="sc-badges">${list.map((key) => `<span class="sc-badge">${escapeHtml(t.cardBadge[key])}</span>`).join("")}</span>`
  }

  function landmarksHtml(exit) {
    const t = s()
    if (exit.src !== "osm") return `<p class="sc-nolm">${escapeHtml(t.cardExitNoCoord)}</p>`
    const rows = (exit.landmarks ?? []).map((landmark) => {
      const en = landmark.en ? `<i>${escapeHtml(landmark.en)}</i>` : ""
      return `<li><span>${escapeHtml(landmark.n)}</span>${en}<em>${escapeHtml(t.cardDist(landmark.m))}</em></li>`
    })
    if (!rows.length) return `<p class="sc-nolm">${escapeHtml(t.cardExitLandmarksNone)}</p>`
    return `<ul class="sc-landmarks">${rows.join("")}</ul>`
  }

  function exitsHtml(info) {
    const t = s()
    const exits = info?.exits ?? []
    if (!exits.length) return `<p class="sc-none">${escapeHtml(t.cardExitsNone)}</p>`
    const rows = exits.map((exit, index) => {
      const panelId = `sc-lm-${index}`
      const label = exit.name && exit.name !== `${exit.id} 出口` ? `<span class="sc-exit-name">${escapeHtml(exit.name)}</span>` : ""
      return (
        `<li class="sc-exit-item" data-exit="${escapeHtml(exit.id)}" data-search="${escapeHtml(`${exit.id} ${exit.name ?? ""} ${exit.nameEn ?? ""} ${(exit.landmarks ?? []).map((l) => `${l.n} ${l.en ?? ""}`).join(" ")}`.toLowerCase())}">` +
        `<button type="button" class="sc-exit-head" aria-expanded="false" aria-controls="${panelId}">` +
        `<b>${escapeHtml(exit.id)}</b>${label}${badgesHtml(exit.accessible)}</button>` +
        `<div class="sc-exit-panel" id="${panelId}" hidden>${landmarksHtml(exit)}</div>` +
        `</li>`
      )
    })
    return (
      `<input type="search" class="sc-filter" aria-label="${escapeHtml(t.cardExitsFilterLabel)}" placeholder="${escapeHtml(t.cardExitsFilterPlaceholder)}" autocomplete="off">` +
      `<p class="sc-filter-none" hidden>${escapeHtml(t.cardExitsFilterNone)}</p>` +
      `<ul class="sc-exit-list">${rows.join("")}</ul>` +
      `<p class="sc-note">${escapeHtml(t.cardExitNote)}</p>`
    )
  }

  // The two documents are cards, not bare links: the station's own colour, a
  // drawing and a PDF mark, so the card is readable before it is opened. No
  // image is fetched and nothing of MTR's is redistributed - the card only
  // links to MTR's own file.
  function pdfCard(href, label, art) {
    const t = s()
    if (typeof href !== "string" || !/^https:\/\//.test(href)) return ""
    return (
      `<a class="sc-pdf" href="${escapeHtml(href)}" target="_blank" rel="noopener">` +
      `<span class="sc-pdf-art" aria-hidden="true">${art}</span>` +
      `<span class="sc-pdf-text"><b>${escapeHtml(label)}</b><i>${escapeHtml(t.cardPdfBadge)}</i></span>` +
      `</a>`
    )
  }

  function documentsHtml(info) {
    const t = s()
    const links = info?.links
    if (!links) return ""
    const cards = pdfCard(links.layoutZh, t.cardPdfLayout, ART.layout) + pdfCard(links.mapZh, t.cardPdfMap, ART.map)
    const minor = [
      ["layoutEn", t.cardPdfLayoutEn],
      ["mapEn", t.cardPdfMapEn],
      ["services", t.cardServices],
      ["data", t.cardDataGov],
    ]
      .filter(([key]) => typeof links[key] === "string" && /^https:\/\//.test(links[key]))
      .map(([key, label]) => `<a href="${escapeHtml(links[key])}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`)
      .join(" · ")
    if (!cards && !minor) return ""
    return `<section class="sc-docs"><h3>${escapeHtml(t.cardDocsTitle)}</h3><div class="sc-pdf-row">${cards}</div>${minor ? `<p class="sc-docs-minor">${minor}</p>` : ""}</section>`
  }

  function sourcesHtml() {
    const t = s()
    const lands = openMeta?.attribution?.landsd?.notice
    const osm = openMeta?.attribution?.osm?.notice
    const parts = []
    if (lands) parts.push(`${escapeHtml(t.cardSourceLandsd)}（${escapeHtml(lands)}）`)
    if (osm) parts.push(`${escapeHtml(t.cardSourceOsm)}（${escapeHtml(osm)}）`)
    if (!parts.length) return ""
    return `<p class="sc-src">${parts.join(" · ")}</p>`
  }

  function shell(code, info) {
    const t = s()
    const colors = STATION_COLORS[code] ?? { bg: "#f7fbff", fg: "#16202c" }
    const ink = stationText(code)
    // The line colour comes from the public system map; the ink on it is
    // chosen so the code stays readable whichever colour it is painted on.
    const tags = (interchange[code] ?? [])
      .map(([line, color]) => {
        const tagInk = contrastRatio(color, "#ffffff") >= 4.5 ? "#ffffff" : "#16202c"
        return `<span class="sc-tag" style="background:${escapeHtml(color)};color:${tagInk}">${escapeHtml(line)}</span>`
      })
      .join("")
    host.style.setProperty("--sc-bg", colors.bg)
    host.style.setProperty("--sc-fg", ink)
    return (
      `<div class="scard-head">` +
      `<div class="scard-names"><b id="scard-title">${escapeHtml(name(code))}</b><span>${escapeHtml(nameEn(code))}</span></div>` +
      `<button type="button" class="btn sc-close" aria-label="${escapeHtml(t.cardClose)}">×</button>` +
      `</div>` +
      `<div class="scard-body">` +
      (tags ? `<p class="sc-xfer">${escapeHtml(t.cardInterchange)}${tags}</p>` : "") +
      `<section class="sc-trains"><h3>${escapeHtml(t.cardTrainsTitle)}</h3><div class="scard-trains"></div></section>` +
      `<section class="sc-exits"><h3>${escapeHtml(t.cardExitsTitle)}</h3>${exitsHtml(info)}</section>` +
      `<section class="sc-fac"><h3>${escapeHtml(t.cardFacilities)}</h3>${facilitiesHtml(info)}</section>` +
      documentsHtml(info) +
      sourcesHtml() +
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

  // Typing filters the exit list without rebuilding it: rows are shown or
  // hidden, and an exit whose landmark matched is opened.
  function applyFilter(value) {
    const t = s()
    const needle = String(value ?? "").trim().toLowerCase()
    const items = [...host.querySelectorAll(".sc-exit-item")]
    let shown = 0
    for (const item of items) {
      const hit = !needle || (item.dataset.search ?? "").includes(needle)
      item.hidden = !hit
      if (hit) shown += 1
      const head = item.querySelector(".sc-exit-head")
      const panel = item.querySelector(".sc-exit-panel")
      if (!head || !panel) continue
      if (needle && hit) {
        head.setAttribute("aria-expanded", "true")
        panel.hidden = false
      } else if (needle) {
        head.setAttribute("aria-expanded", "false")
        panel.hidden = true
      }
    }
    const none = host.querySelector(".sc-filter-none")
    if (none) {
      none.hidden = shown > 0
      none.textContent = t.cardExitsFilterNone
    }
  }

  function toggleExit(head) {
    const panel = host.querySelector(`#${CSS.escape(head.getAttribute("aria-controls") ?? "")}`)
    if (!panel) return
    const open = head.getAttribute("aria-expanded") === "true"
    head.setAttribute("aria-expanded", String(!open))
    panel.hidden = open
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
    host.style.removeProperty("--sc-bg")
    host.style.removeProperty("--sc-fg")
    const target = returnFocus
    returnFocus = null
    if (target && typeof target.focus === "function" && document.contains(target)) target.focus()
    return true
  }

  return { isOpen: () => openCode !== null, code: () => openCode, open, update, close, applyFilter, toggleExit }
}

// Small helpers shared by app.js and strings.js (no DOM, no state).

export function clockSpan(sec) {
  const s = Math.round(sec)
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, "0")}`
}

export function boardReadingKey(station, dest, plat, ttnt) {
  return `${station}|${dest}|${plat ?? ""}|${ttnt}`
}

// The board's trains by clock, nearest first. The feed's row order is not
// guaranteed, so anything that shows "the next N" has to sort before it
// slices; the caller's own list is left untouched, because the headway maths
// and the picked-train rows read every reading.
export function sortByDue(list) {
  return [...(list ?? [])].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity))
}

export const THEME_KEY = "mtr-traffic-theme"
export const LINE_KEY = "mtr-traffic-line"

// Resolve initial MTR line code: ?line=CODE > #CODE > saved preference > default.
export function resolveLineCode(validCodes, defaultCode = "TML", { search = "", hash = "", saved = null } = {}) {
  const valid = new Set((validCodes ?? []).map((c) => String(c).toUpperCase()))
  const pick = (raw) => {
    if (typeof raw !== "string") return null
    const code = raw.trim().toUpperCase()
    return code && valid.has(code) ? code : null
  }
  try {
    const params = new URLSearchParams(search)
    const fromQuery = pick(params.get("line"))
    if (fromQuery) return fromQuery
  } catch {
    // Malformed query string falls through to hash/saved/default.
  }
  const rawHash = String(hash ?? "").replace(/^#/, "")
  const fromHash = pick(rawHash)
  if (fromHash) return fromHash
  const fromSaved = pick(saved)
  if (fromSaved) return fromSaved
  return pick(defaultCode) ?? [...valid][0] ?? defaultCode
}

export function prefersDarkMode(matchMedia) {
  return Boolean(matchMedia?.("(prefers-color-scheme: dark)").matches)
}

// 2-state Day / Night theme resolution: explicit "light" or "dark" user choice
// wins; otherwise follow the OS prefers-color-scheme on first visit.
export function resolveTheme(savedPref, systemDark) {
  if (savedPref === "light" || savedPref === "dark") return savedPref
  return systemDark ? "dark" : "light"
}

export function nextTheme(currentEffective) {
  return currentEffective === "dark" ? "light" : "dark"
}

// Normalize search queries and indexed exit/landmark text so full-width and
// half-width forms (e.g. "Ｋ１１" vs "K11") always match each other.
export function normalizeQuery(value) {
  return String(value ?? "").normalize("NFKC").trim().toLowerCase()
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
}

export function readPref(key) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writePref(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Private mode or blocked storage: the preference just is not remembered.
  }
}

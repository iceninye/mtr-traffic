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

export function prefersDarkMode(matchMedia) {
  return Boolean(matchMedia?.("(prefers-color-scheme: dark)").matches)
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

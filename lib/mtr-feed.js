// Extracted + narrowed to the Tuen Ma Line from
// https://github.com/keithligh/hk-traffic-intelligence
// src/lib/mtr-feed.ts, src/lib/pool.ts, src/lib/refresh-slice.ts
// MIT (c) 2026 Keith Li. See NOTICE.md.
//
// Upstream reads all 10 lines and is careful to be fair between them, because a
// refresh only had room for 16 station calls. On the TML-only line there is a
// single line, so fairness collapses to plain oldest-first and the whole 27
// station set can be read inside one refresh.
//
// Upstream also runs behind a Cloudflare worker cache and writes shared memory;
// none of that is needed client-side. What is kept is the part that makes the
// data usable: remember the last board per station, treat it stale after 20 s,
// keep serving it for up to 180 s, and retry once when the feed returns empty.

export const REMEMBER_MS = 180_000
export const STALE_MS = 20_000
export const REFRESH_SLICE = 27
export const FETCH_LIMIT = 4
export const UPSTREAM = "https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php"

// Local elapsed-time clock for evidence age. Unlike Date.now(), this does not
// jump when the device wall clock is corrected; timeOrigin keeps it on the same
// epoch scale as fetchedAt values stored in history.
export function fetchClockMs() {
  const perf = globalThis.performance
  if (perf && Number.isFinite(perf.timeOrigin) && typeof perf.now === "function") {
    const elapsed = perf.now()
    if (Number.isFinite(elapsed)) return perf.timeOrigin + elapsed
  }
  return Date.now()
}

export function pool(items, limit, task) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index]
      index += 1
      if (current === undefined) return
      await task(current)
    }
  })
  return Promise.all(workers)
}

// (Upstream also has fairLineReads(), a fair split between lines; with one line it
// is the same as oldestDue(), so it was dropped.)
export function oldestDue(items, fetchedAt, now, staleMs, limit) {
  const due = []
  for (const item of items) {
    const at = fetchedAt(item)
    if (at == null || now - at >= staleMs) due.push(item)
  }
  due.sort((left, right) => (fetchedAt(left) ?? 0) - (fetchedAt(right) ?? 0))
  return due.slice(0, Math.max(0, limit))
}

// Upstream guards against a hot feed: after 8 failures / a 429 it stops calling
// for 45 s instead of hammering data.gov.hk.
export function createFeed(network, options = {}) {
  const {
    fetchImpl = fetch,
    readSchedule,
    readNotice = () => null,
    estimateTrains,
    now = () => Date.now(),
    blockedMs = 45_000,
    failureLimit = 8,
    lang = "tc",
    requestTimeoutMs = 10_000,
    optionalBackoffMs = 300_000,
    signal: callerSignal = undefined,
  } = options

  const remembered = new Map()
  const attemptedAt = new Map()
  const failurePenalty = new Map()
  const optionalBackoffUntil = new Map()
  const blackoutStations = new Set()
  let blockedUntil = 0
  let failures = 0
  // mtr-traffic: why reads fail, for the status line. `notice` is MTR's own
  // alert (special arrangements: the feed answers but withholds the data);
  // `problem` is the last failed read otherwise. Both clear on a good read.
  let notice = null
  let problem = null

  const pairKey = (line, station) => `${line}-${station}`
  const isOptional = (station) => Boolean(network.isOptional?.(station))
  const nonOptionalCount = () => network.queries().filter((q) => !isOptional(q.station)).length

  // Count a failure; at the limit stop calling for blockedMs (the documented
  // guard). The penalty keeps persistently failing stations behind healthy
  // stations, while a fully successful pass clears the streak.
  function fail(key) {
    failures += 1
    failurePenalty.set(key, (failurePenalty.get(key) ?? 0) + 1)
    if (failures >= failureLimit) blockedUntil = now() + blockedMs
  }

  async function fetchPair(line, station, callSignal = undefined) {
    const activeSignal = callSignal ?? callerSignal
    if (activeSignal?.aborted) return null
    if (now() < blockedUntil) return null
    const key = pairKey(line, station)
    attemptedAt.set(key, now())
    const url = `${UPSTREAM}?line=${encodeURIComponent(line)}&sta=${encodeURIComponent(station)}&lang=${lang}`
    let payload
    try {
      // A stalled socket would otherwise hold a pool worker forever and wedge
      // every refresh behind it; the signal also covers reading the body.
      const timeoutSignal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(requestTimeoutMs) : undefined
      const signal = timeoutSignal && activeSignal
        ? (typeof AbortSignal?.any === "function" ? AbortSignal.any([timeoutSignal, activeSignal]) : activeSignal)
        : (activeSignal ?? timeoutSignal)
      const response = await fetchImpl(url, { headers: { Accept: "application/json" }, signal })
      if (activeSignal?.aborted) return null
      if (response.status === 429) {
        blockedUntil = now() + blockedMs
        fail(key)
        problem = "HTTP 429"
        return null
      }
      if (response.status >= 500) {
        fail(key)
        problem = `HTTP ${response.status}`
        return null
      }
      if (response.status !== 200) {
        problem = `HTTP ${response.status}`
        return null
      }
      payload = await response.json()
      if (activeSignal?.aborted) return null
    } catch (error) {
      if (activeSignal?.aborted) return null
      // Only the request itself lands here (fetch rejects with a bare
      // TypeError when offline, blocked or refused by CORS). Parsing is kept
      // outside so a bug in it is not reported as a network error.
      fail(key)
      problem = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : error?.name === "SyntaxError" ? "data" : "network"
      return null
    }
    try {
      const parsed = readSchedule(payload, line, station)
      if (parsed) {
        // A successful station must not erase a suspension notice returned by
        // another station in the same refresh. The notice is reset once per
        // pass, so normal service clears it on the next pass.
        problem = null
        failurePenalty.delete(key)
        optionalBackoffUntil.delete(key)
        blackoutStations.delete(station)
        return parsed
      }
      const posted = readNotice(payload)
      if (posted) {
        notice = { ...posted, at: now() }
      } else if (isOptional(station)) {
        // Optional stations (e.g. EAL RAC on non-race days) answer status 0 with
        // "The contents are empty!" — back off silently without flagging errors.
        optionalBackoffUntil.set(key, now() + optionalBackoffMs)
      } else if (payload?.curr_time === "-" || payload?.data?.[key]?.curr_time === "-") {
        blackoutStations.add(station)
      } else {
        problem = "data"
      }
      return null
    } catch {
      problem = "data"
      return null
    }
  }

  // One refresh pass. Returns the number of stations actually read.
  async function refresh(at = now(), slice = Math.max(1, network.queries().length), callSignal = undefined) {
    const activeSignal = callSignal ?? callerSignal
    if (activeSignal?.aborted) return 0
    if (blockedUntil && at >= blockedUntil) {
      blockedUntil = 0
      failures = 0
    }
    if (at < blockedUntil) return 0
    notice = null
    blackoutStations.clear()
    const candidates = network.queries().filter((pair) => {
      const key = pairKey(pair.line, pair.station)
      if (isOptional(pair.station) && at < (optionalBackoffUntil.get(key) ?? 0)) return false
      const lastRead = remembered.get(key)?.at ?? null
      return lastRead == null || at - lastRead >= STALE_MS
    })
    candidates.sort((left, right) => {
      const leftKey = pairKey(left.line, left.station)
      const rightKey = pairKey(right.line, right.station)
      const leftPenalty = failurePenalty.get(leftKey) ?? 0
      const rightPenalty = failurePenalty.get(rightKey) ?? 0
      if (leftPenalty !== rightPenalty) return leftPenalty - rightPenalty
      const leftAttempt = attemptedAt.get(leftKey) ?? 0
      const rightAttempt = attemptedAt.get(rightKey) ?? 0
      if (leftAttempt !== rightAttempt) return leftAttempt - rightAttempt
      const leftRead = remembered.get(leftKey)?.at ?? 0
      const rightRead = remembered.get(rightKey)?.at ?? 0
      return leftRead - rightRead
    })
    const due = candidates.slice(0, Math.max(0, slice))
    let readCount = 0
    await pool(due, FETCH_LIMIT, async (pair) => {
      if (activeSignal?.aborted) return
      const key = pairKey(pair.line, pair.station)
      const previous = remembered.get(key)
      let parsed = await fetchPair(pair.line, pair.station, activeSignal)
      // Some stations legitimately answer with no rows and then answer properly
      // a moment later; one retry is upstream's fix for that.
      if (parsed && parsed.observations.length === 0) {
        const again = await fetchPair(pair.line, pair.station, activeSignal)
        if (again && again.observations.length > 0) parsed = again
      }
      if (!parsed || activeSignal?.aborted) return
      readCount += 1
      if (parsed.observations.length === 0 && previous && previous.observations.length > 0 && at - previous.at < REMEMBER_MS) return
      const fetchedAt = fetchClockMs()
      remembered.set(key, {
        at,
        board: parsed.board,
        observations: parsed.observations.map((observation) => ({
          ...observation,
          fetchedAt,
        })),
      })
    })
    // Only a completely successful pass clears the cross-refresh failure
    // streak. Partial success must not disarm the hot-feed guard.
    if (!activeSignal?.aborted && due.length > 0 && readCount === due.length) failures = 0
    return readCount
  }

  function snapshot(at = now()) {
    const boards = []
    const observations = []
    for (const [key, item] of remembered) {
      if (at - item.at > REMEMBER_MS) {
        remembered.delete(key)
        continue
      }
      boards.push(item.board)
      observations.push(...item.observations)
    }
    const blackoutCount = blackoutStations.size
    const nonOptCount = nonOptionalCount()
    if (boards.length === 0) {
      return { ok: false, error: "Next train feed failed", observedAt: null, trains: [], boards: [], blackoutCount, nonOptionalCount: nonOptCount }
    }
    const trains = estimateTrains(network.routes_(), observations, network.point.bind(network)).map((train) => ({
      id: train.id,
      line: train.line,
      dest: train.dest,
      plat: train.plat,
      seq: train.seq ?? "",
      ttnt: train.ttnt,
      observedAt: new Date(train.observedAt).toISOString(),
      observedAtMs: train.observedAt,
      fetchedAt: train.fetchedAt ?? null,
      dueAtMs: train.dueAt,
      delay: train.delay,
      timeType: train.timeType,
      source: train.source ?? "",
      scheduled: Boolean(train.scheduled),
      exactTime: train.exactTime ?? "",
      dueAtExact: Boolean(train.dueAtExact),
      anchor: train.anchor,
      obs: train.obs ?? [],
      path: train.path,
      hold: train.hold,
    }))
    // mtr-traffic: the raw readings too, for chaining and headway.
    return { ok: true, observedAt: new Date(at).toISOString(), trains, boards, observations, blackoutCount, nonOptionalCount: nonOptCount }
  }

  return {
    refresh,
    snapshot,
    async load(at = now()) {
      await refresh(at)
      return snapshot(at)
    },
    get stationCount() {
      return remembered.size
    },
    get blackoutCount() {
      return blackoutStations.size
    },
    get nonOptionalCount() {
      return nonOptionalCount()
    },
    // mtr-traffic: when the freshest board was read, so the app can tell
    // "showing old data" apart from "live".
    get newestAt() {
      let newest = 0
      for (const item of remembered.values()) newest = Math.max(newest, item.at)
      return newest
    },
    get blocked() {
      return now() < blockedUntil
    },
    // mtr-traffic: MTR's alert while it lasts (dropped after REMEMBER_MS
    // without a new one), and the last read failure: "timeout", "network",
    // "data" (unreadable answer) or "HTTP <code>".
    get notice() {
      return notice && now() - notice.at <= REMEMBER_MS ? notice : null
    },
    get problem() {
      return problem
    },
  }
}

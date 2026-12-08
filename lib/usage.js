/**
 * Session usage folding for dsh-cleanup (SPEC §4.10 and §5.11).
 *
 * The plugin shows a user what a Session costs in tokens before they delete it. The numbers are
 * folded from the Session's own replay-validated event log as served by the Host's `sessionQuery`
 * seam, never by opening a log file: a stored log may be compressed and is only decodable through
 * the Host's persistence stack.
 *
 * This module is pure data handling: it imports nothing (not even a Node builtin), never touches the
 * disk, and never throws for one bad log. `createUsageReader` adds only a bounded in-memory cache of
 * already-folded Sessions, keyed by the persistence snapshot's opaque `revision` plus `sizeBytes`
 * (falling back to `(eventCount, sizeBytes)`) so a log that changed is folded again and an unchanged
 * one is answered from memory.
 *
 * Reads prefer the exact Session observation seam (0.2.3+ `sessionQuery.observeSession(id, {
 * projectionMode: 'none', signal })`): it takes one `stat`-shaped read per id without a persistence
 * listing preflight, and returns a caller-owned lease that is released here on every path. Older
 * Hosts keep folding through `sessionQuery.readSession(id)`. One persistence listing is still taken
 * by the caller per batch to key the cache and to refuse a cold log already known to be huge
 * (`eventCount` or `sizeBytes`) before it is read or folded.
 *
 * @module dsh-cleanup/lib/usage
 */

/** How many folded Sessions one reader keeps in memory before evicting the oldest half. */
const DEFAULT_CACHE_LIMIT = 200

/** How many Session logs one reader folds at the same time, so a 200-id request stays bounded. */
const READ_CONCURRENCY = 4

/**
 * Ceiling on the number of events one Session may have before its usage is refused. A log that
 * large is pathological (tens of thousands of turns) and folding it synchronously would block the
 * Host event loop; the row reports `LOG_TOO_LARGE` instead of a misleading number.
 */
const DEFAULT_MAX_EVENTS = 50_000

/**
 * Ceiling on a cold log's physical size when the persistence snapshot reports no cheap event count
 * (the shipped JSONL backend reports `sizeBytes` but not `eventCount`). Reading a 64 MiB JSONL log
 * merely to answer one usage row already costs more than the number is worth, and it is far past
 * the point where the event fold would be refused; such a row reports `LOG_TOO_LARGE` without
 * opening the log. A snapshot that does report `eventCount` is decided by that count alone.
 */
const DEFAULT_MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024

/** English reason reported by a fold that saw a request without a usable assistant message id. */
const INCOMPLETE_NOTE =
  'Some model requests carried no usable assistant message id, so repeated requests could not be de-duplicated.'

/**
 * English reason reported when one or more model replies carry no usable token accounting.
 *
 * `usage` is optional on the real `assistant/message` event: the adapter omits it when it reported
 * none, and an interrupted reply may finalize without it. A reply with a present-but-unreadable
 * required counter is equally partial. Reporting `totalTokens: 0` with `complete: true` in either
 * case would claim a measured zero the log does not contain.
 */
const INCOMPLETE_USAGE_NOTE =
  'Some model replies carried no usable token accounting, so the totals may be incomplete.'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * One token counter from a provider usage object. Anything that is not a finite positive number
 * counts as zero: a hostile or older provider payload must never poison the totals with `NaN`,
 * `Infinity`, or a negative count.
 * @param {unknown} value - candidate token count.
 * @returns {number} whole non-negative token count.
 */
function tokenCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

/**
 * Whether one token counter is a value the fold can trust: a finite non-negative number. Zero is a
 * real measured value; a negative, `NaN`, or non-numeric one is not.
 * @param {unknown} value - candidate counter.
 * @returns {boolean}
 */
function usableTokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Classify one `data.usage` object for the fold's completeness flag (SPEC §5.11).
 *
 * The frozen buckets need `inputTokens` and `outputTokens`, so both must be readable counters. The
 * cache counters are optional in the Host's `TokenUsage` type: an adapter that reports no cache
 * activity omits them, and that absence is complete accounting, not missing data. A *present*
 * counter that is not a finite non-negative number is unreadable and makes the fold partial.
 * @param {Record<string, any>} usage - one assistant message's usage object.
 * @returns {'known' | 'partial'}
 */
function usageAccountingOf(usage) {
  if (!usableTokenCount(usage.inputTokens) || !usableTokenCount(usage.outputTokens)) return 'partial'
  for (const key of ['cacheReadTokens', 'cacheWriteTokens']) {
    const value = usage[key]
    if (value !== undefined && !usableTokenCount(value)) return 'partial'
  }
  return 'known'
}

/**
 * Normalize the fork-inherited prefix length against the actual event array.
 * @param {unknown} value - `inheritedEventCount` from the session observation.
 * @param {number} eventCount - number of observed events.
 * @returns {number} how many leading events to skip.
 */
function inheritedPrefixLength(value, eventCount) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.floor(value), Math.max(0, eventCount))
}

/**
 * Project one usage object onto the four frozen buckets (SPEC §5.11). The three-way share bar stays
 * addable to 100 %: `cacheMissInputTokens` includes cache writes, and `cacheWriteTokens` is reported
 * separately for display only.
 * @param {Record<string, any>} usage - `data.usage` of one assistant message.
 * @returns {{ cacheReadInputTokens: number, cacheMissInputTokens: number, cacheWriteTokens: number, outputTokens: number, totalTokens: number }}
 */
function bucketsOf(usage) {
  const cacheRead = tokenCount(usage.cacheReadTokens)
  const cacheWrite = tokenCount(usage.cacheWriteTokens)
  const input = tokenCount(usage.inputTokens)
  const output = tokenCount(usage.outputTokens)
  const miss = input + cacheWrite
  return {
    cacheReadInputTokens: cacheRead,
    cacheMissInputTokens: miss,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    totalTokens: miss + cacheRead + output,
  }
}

/**
 * The zero-usage projection: a Session (or a fork prefix) that made no model request of its own.
 *
 * @param {number} [inheritedEvents] - leading forked events skipped.
 * @returns {{ cacheReadInputTokens: number, cacheMissInputTokens: number, cacheWriteTokens: number, outputTokens: number, totalTokens: number, requestCount: number, complete: boolean, note: null, inheritedEvents: number, duplicateRequests: number }}
 */
export function emptyUsage(inheritedEvents = 0) {
  return {
    cacheReadInputTokens: 0,
    cacheMissInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    requestCount: 0,
    complete: true,
    note: null,
    inheritedEvents:
      typeof inheritedEvents === 'number' && Number.isFinite(inheritedEvents) && inheritedEvents > 0
        ? Math.floor(inheritedEvents)
        : 0,
    duplicateRequests: 0,
  }
}

/**
 * Fold one Session's token usage from its raw event array (SPEC §5.11).
 *
 * Every `assistant/message` event after the inherited prefix is a model reply and a counted request,
 * whether or not it carries accounting. A reply whose `data.usage` is absent/unreadable (or carries
 * an unusable required counter) contributes no invented tokens and reports `complete: false` with a
 * note, so "tokens unknown" is never shown as a measured zero. A present, readable usage object
 * contributes its four buckets; a usage object whose optional cache counters are merely absent is
 * complete accounting (the Host's `TokenUsage` type makes them optional).
 *
 * A fork's copied ancestor prefix (the first `inheritedEventCount` events) is skipped entirely, so an
 * ancestor reply without accounting never marks the fork partial, and only `assistant/message` is a
 * reply: tool/attempt/thinking events never flag missing usage. Requests are de-duplicated by the
 * assistant message id; a request without a usable id is still counted and reported through
 * `complete: false`, because it cannot be de-duplicated.
 *
 * Pure and total: a malformed event array, hostile usage values, or an unreadable event object
 * degrades to zero/partial numbers instead of throwing.
 *
 * @param {unknown} events - raw session event array from `sessionQuery.readSession(id)`.
 * @param {number} [inheritedEventCount] - leading fork-inherited events to skip.
 * @returns {{ cacheReadInputTokens: number, cacheMissInputTokens: number, cacheWriteTokens: number, outputTokens: number, totalTokens: number, requestCount: number, complete: boolean, note: string | null, inheritedEvents: number, duplicateRequests: number }}
 */
export function foldUsage(events, inheritedEventCount = 0) {
  try {
    const list = Array.isArray(events) ? events : []
    const inherited = inheritedPrefixLength(inheritedEventCount, list.length)
    const used = emptyUsage(inherited)
    /** @type {Set<string>} */
    const seenIds = new Set()
    let incompleteId = false
    let incompleteUsage = false
    for (let index = inherited; index < list.length; index += 1) {
      let event
      try {
        event = list[index]
      } catch {
        // An event array with a throwing accessor is treated as "no event here".
        continue
      }
      if (!isPlainObject(event) || event.type !== 'assistant/message') continue
      let data
      try {
        data = event.data
      } catch {
        // The type says this is a reply even though its payload cannot be read: partial accounting.
        incompleteUsage = true
        continue
      }
      if (!isPlainObject(data)) continue
      let messageId = ''
      try {
        const candidate = isPlainObject(data.message) ? data.message.id : undefined
        messageId = typeof candidate === 'string' ? candidate : ''
      } catch {
        messageId = ''
      }
      if (messageId === '') {
        // Distinct by construction (it cannot be de-duplicated), so it is a counted request.
        incompleteId = true
      } else if (seenIds.has(messageId)) {
        used.duplicateRequests += 1
        continue
      } else {
        seenIds.add(messageId)
      }
      used.requestCount += 1
      let usage
      try {
        usage = data.usage
      } catch {
        usage = undefined
      }
      if (!isPlainObject(usage)) {
        // The real event shape omits usage when the adapter reported none (an interrupted reply may
        // also finalize without it): the reply is counted, its tokens stay unknown, and no zero is
        // presented as measured.
        incompleteUsage = true
        continue
      }
      let accounting = 'partial'
      try {
        accounting = usageAccountingOf(usage)
      } catch {
        // A usage object with throwing accessors is unreadable accounting, not a measured zero.
        accounting = 'partial'
      }
      if (accounting === 'partial') incompleteUsage = true
      let buckets
      try {
        buckets = bucketsOf(usage)
      } catch {
        // A hostile usage object contributes no tokens; the request was still counted above.
        incompleteUsage = true
        buckets = bucketsOf({})
      }
      used.cacheReadInputTokens += buckets.cacheReadInputTokens
      used.cacheMissInputTokens += buckets.cacheMissInputTokens
      used.cacheWriteTokens += buckets.cacheWriteTokens
      used.outputTokens += buckets.outputTokens
    }
    used.totalTokens = used.cacheMissInputTokens + used.cacheReadInputTokens + used.outputTokens
    if (incompleteId || incompleteUsage) {
      used.complete = false
      if (incompleteId && incompleteUsage) used.note = `${INCOMPLETE_NOTE} ${INCOMPLETE_USAGE_NOTE}`
      else used.note = incompleteId ? INCOMPLETE_NOTE : INCOMPLETE_USAGE_NOTE
    }
    return used
  } catch {
    // A log this build cannot walk still must not fail the whole batch.
    return { ...emptyUsage(0), complete: false, note: 'The session log could not be folded.' }
  }
}

/**
 * The cache key of one stored Session, or null when its snapshot cannot prove the log is unchanged.
 *
 * The shipped JSONL backend reports `{ header, formatStatus, revision, sizeBytes, location }` and no
 * `eventCount` (a cheap event count only exists behind versioned artifact metadata, which not every
 * backend writes). Its opaque `revision` string is the change token then, refined by `sizeBytes` when
 * the backend reports one, so a changed log re-folds and an unchanged one is answered from memory.
 * Snapshots that only report the `(eventCount, sizeBytes)` shape (fake or legacy backends) keep that
 * identity; a snapshot with neither cannot be trusted, so the Session is simply not cached.
 * @param {string} id - session id.
 * @param {unknown} snapshot - persistence snapshot.
 * @returns {string | null} cache key, or null when the Session must not be cached.
 */
function cacheKeyOf(id, snapshot) {
  if (!isPlainObject(snapshot)) return null
  const revision = snapshot.revision
  if (typeof revision === 'string' && revision !== '') {
    const sizeBytes =
      typeof snapshot.sizeBytes === 'number' && Number.isFinite(snapshot.sizeBytes) ? snapshot.sizeBytes : null
    return `${id}\u0000revision:${revision}\u0000size:${sizeBytes === null ? '' : sizeBytes}`
  }
  const eventCount = snapshot.eventCount
  const sizeBytes = snapshot.sizeBytes
  if (typeof eventCount !== 'number' || !Number.isFinite(eventCount)) return null
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes)) return null
  return `${id}\u0000eventCount:${eventCount}\u0000size:${sizeBytes}`
}

/**
 * Whether a read failure means "this Session does not exist" rather than "reading it failed".
 *
 * The shipped `sessionQuery` reports an unknown id as a `SessionQueryError` whose code is
 * `SESSION_QUERY_SESSION_NOT_FOUND`; a persistence backend may also reject with `ENOENT`. A resolved
 * observation without a session header is equally "not a Session we know".
 * @param {unknown} error - thrown read failure.
 * @returns {boolean}
 */
function isUnknownSessionFailure(error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false
  const name = typeof error.name === 'string' ? error.name : ''
  if (/^Session.*NotFoundError$/.test(name)) return true
  const code = error.code
  return code === 'ENOENT' || code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

/**
 * Whether a resolved observation is missing the session header and therefore names no Session.
 * @param {unknown} observation - resolved `readSession` value.
 * @returns {boolean}
 */
function isMissingHeader(observation) {
  return !isPlainObject(observation) || !isPlainObject(observation.session)
}

/**
 * Whether a read failure is really the request's own cancellation.
 *
 * The exact observation seam reports `SESSION_QUERY_ABORTED` when its signal fires; a persistence
 * backend may surface the platform `AbortError`/`ABORT_ERR` instead. A cancelled read names no row
 * and no failure: the caller already stopped listening.
 * @param {unknown} error - thrown read failure.
 * @returns {boolean}
 */
function isAbortedFailure(error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false
  try {
    const code = error.code
    if (code === 'SESSION_QUERY_ABORTED' || code === 'ABORT_ERR') return true
    return error.name === 'AbortError'
  } catch {
    return false
  }
}

/**
 * Release one caller-owned observation lease (the Host's documented `[Symbol.dispose]`, or a
 * conventional `dispose()` when a Host exposes that spelling instead).
 *
 * A release failure never changes the fold: the lease only pins an in-memory cut, and losing the
 * release is strictly better than losing a good number. Every observation is released on every
 * path (successful fold, refusal, unreadable cut), so no lease outlives its read.
 * @param {unknown} observation - resolved observation value.
 * @returns {void}
 */
function releaseObservation(observation) {
  if (observation === null || (typeof observation !== 'object' && typeof observation !== 'function')) return
  try {
    const dispose = observation[Symbol.dispose]
    if (typeof dispose === 'function') {
      dispose.call(observation)
      return
    }
    const fallback = observation.dispose
    if (typeof fallback === 'function') fallback.call(observation)
  } catch {
    // The lease is memory-only bookkeeping; a failed release must not fail the batch.
  }
}

/**
 * Create the bounded, read-through usage reader (SPEC §4.10/§5.11).
 *
 * The reader owns one `Map` of folded Sessions. A successful fold is cached under the persistence
 * snapshot key; a changed log (new revision/size snapshot) folds again, so the cache can never serve
 * numbers for a log that has moved on. The cache is memory-only, bounded, and holds no events after
 * folding; reads run with bounded concurrency and an AbortSignal can stop the batch.
 *
 * @param {object} [options] - reader dependencies.
 * @param {(id: string, options: { projectionMode: 'none', signal?: { aborted?: boolean } }) => Promise<unknown>} [options.observeSession] - the exact 0.2.3+ observation seam; resolving `undefined` means "this Host has none" and the reader falls back to `readSession`.
 * @param {(id: string) => Promise<{ session: object, inheritedEventCount?: number, events?: unknown }>} [options.readSession] - the older Host's usage seam.
 * @param {(id: string) => unknown} [options.snapshotOf] - optional persistence snapshot provider; absent means no caching.
 * @param {number} [options.limit] - maximum cached Sessions (default 200).
 * @param {number} [options.maxEvents] - maximum events one log may have before it is refused
 *   (`LOG_TOO_LARGE`) instead of folded; defaults to 50000.
 * @param {number} [options.maxSnapshotBytes] - physical-size ceiling used only when a snapshot
 *   reports no `eventCount`; defaults to 64 MiB.
 * @returns {{ readMany: (ids: string[], options?: { snapshotOf?: (id: string) => unknown, signal?: { aborted?: boolean } }) => Promise<{ usage: Record<string, object>, failed: Record<string, 'UNKNOWN_SESSION' | 'READ_FAILED' | 'LOG_TOO_LARGE'> }> }}
 */
export function createUsageReader(options = {}) {
  const rawOptions = isPlainObject(options) ? options : {}
  const observeSession = typeof rawOptions.observeSession === 'function' ? rawOptions.observeSession : null
  const readSession = typeof rawOptions.readSession === 'function' ? rawOptions.readSession : null
  const baseSnapshotOf = typeof rawOptions.snapshotOf === 'function' ? rawOptions.snapshotOf : null
  const limit =
    typeof rawOptions.limit === 'number' && Number.isFinite(rawOptions.limit) && rawOptions.limit >= 1
      ? Math.floor(rawOptions.limit)
      : DEFAULT_CACHE_LIMIT
  const maxEvents =
    typeof rawOptions.maxEvents === 'number' && Number.isFinite(rawOptions.maxEvents) && rawOptions.maxEvents >= 1
      ? Math.floor(rawOptions.maxEvents)
      : DEFAULT_MAX_EVENTS
  const maxSnapshotBytes =
    typeof rawOptions.maxSnapshotBytes === 'number' &&
    Number.isFinite(rawOptions.maxSnapshotBytes) &&
    rawOptions.maxSnapshotBytes >= 1
      ? Math.floor(rawOptions.maxSnapshotBytes)
      : DEFAULT_MAX_SNAPSHOT_BYTES
  /** @type {Map<string, object>} */
  const cache = new Map()
  /**
   * Refused reads keyed by the same snapshot identity as the fold cache. Re-reading a pathological
   * log only to refuse it again costs a full parse on every refresh; the snapshot key invalidates the
   * refusal as soon as the log changes.
   * @type {Map<string, 'LOG_TOO_LARGE'>}
   */
  const failureCache = new Map()

  /** Remember one per-snapshot refusal, bounded like the fold cache. */
  function rememberFailure(key, code) {
    failureCache.set(key, code)
    if (failureCache.size <= limit) return
    const dropCount = Math.max(1, Math.ceil(failureCache.size / 2))
    let dropped = 0
    for (const cachedKey of failureCache.keys()) {
      if (dropped >= dropCount) break
      failureCache.delete(cachedKey)
      dropped += 1
    }
  }

  /**
   * Store one folded Session, evicting the oldest half once the bound is exceeded.
   * @param {string} key - snapshot cache key.
   * @param {object} folded - §4.10 usage projection.
   * @returns {void}
   */
  function remember(key, folded) {
    cache.set(key, folded)
    if (cache.size <= limit) return
    const dropCount = Math.max(1, Math.ceil(cache.size / 2))
    let dropped = 0
    for (const cachedKey of cache.keys()) {
      if (dropped >= dropCount) break
      cache.delete(cachedKey)
      dropped += 1
    }
  }

  /**
   * Ask the (optional) snapshot provider, degrading to "no snapshot" when it is absent or throws.
   * @param {((id: string) => unknown) | null} snapshotOf - provider.
   * @param {string} id - session id.
   * @returns {Promise<unknown>}
   */
  async function readSnapshot(snapshotOf, id) {
    if (snapshotOf === null) return null
    try {
      return await snapshotOf(id)
    } catch {
      return null
    }
  }

  /**
   * Whether the one batched persistence snapshot already proves a log is too large to fold.
   *
   * A cheap `eventCount` is authoritative when the backend reports it. The shipped JSONL backend
   * reports only `sizeBytes`, so a physical size over {@link maxSnapshotBytes} is refused without
   * opening the log: a cold read of that size costs more than the row is worth, and the event fold
   * behind it would far exceed the event ceiling anyway. Neither field is treated as a count when
   * it is not a finite number.
   * @param {unknown} snapshot - persistence snapshot for one id.
   * @returns {'LOG_TOO_LARGE' | null}
   */
  function snapshotRefusal(snapshot) {
    if (!isPlainObject(snapshot)) return null
    const eventCount = snapshot.eventCount
    if (typeof eventCount === 'number' && Number.isFinite(eventCount)) {
      return eventCount > maxEvents ? 'LOG_TOO_LARGE' : null
    }
    const sizeBytes = snapshot.sizeBytes
    if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > maxSnapshotBytes) {
      return 'LOG_TOO_LARGE'
    }
    return null
  }

  /**
   * Fold one already-read event array, refusing a pathological log before the synchronous walk.
   *
   * A number derived from a truncated log would be dishonest while the event loop is blocked folding
   * it; `LOG_TOO_LARGE` is the honest answer and is remembered under the snapshot identity so a page
   * refresh does not re-read (and re-parse) the same giant log.
   * @param {unknown[]} events - observed events.
   * @param {unknown} inheritedEventCount - fork-inherited prefix reported next to the events.
   * @param {string | null} key - snapshot cache key, or null when the Session is not cacheable.
   * @returns {{ usage: object } | { failed: 'LOG_TOO_LARGE' }}
   */
  function foldEvents(events, inheritedEventCount, key) {
    if (events.length > maxEvents) {
      if (key !== null) rememberFailure(key, 'LOG_TOO_LARGE')
      return { failed: 'LOG_TOO_LARGE' }
    }
    const folded = foldUsage(events, inheritedEventCount)
    if (key !== null) remember(key, folded)
    return { usage: { ...folded } }
  }

  /**
   * Fold one exact observation and release its caller-owned lease, whatever the outcome.
   *
   * The installed `observeSession` returns `{ header, events, inheritedEventCount, … }` plus a
   * `[Symbol.dispose]` that pins the in-memory cut; every path here runs the release in `finally`.
   * An observation without a header names no Session, and an event cut that cannot be materialized
   * or is not an array is an unreadable log — never a measured zero.
   * @param {unknown} observation - resolved `observeSession` value.
   * @param {string | null} key - snapshot cache key.
   * @returns {{ usage: object } | { failed: 'UNKNOWN_SESSION' | 'READ_FAILED' | 'LOG_TOO_LARGE' }}
   */
  function foldObservation(observation, key) {
    try {
      const header = isPlainObject(observation) ? observation.header : undefined
      if (!isPlainObject(header)) return { failed: 'UNKNOWN_SESSION' }
      let events
      try {
        events = observation.events
      } catch {
        return { failed: 'READ_FAILED' }
      }
      if (!Array.isArray(events)) return { failed: 'READ_FAILED' }
      let inheritedEventCount
      try {
        inheritedEventCount = observation.inheritedEventCount
      } catch {
        inheritedEventCount = 0
      }
      return foldEvents(events, inheritedEventCount, key)
    } finally {
      releaseObservation(observation)
    }
  }

  /**
   * Fold one legacy `readSession` value (the compatibility seam for older Hosts).
   * @param {unknown} observation - resolved `readSession` value.
   * @param {string | null} key - snapshot cache key.
   * @returns {{ usage: object } | { failed: 'UNKNOWN_SESSION' | 'READ_FAILED' | 'LOG_TOO_LARGE' }}
   */
  function foldLegacy(observation, key) {
    if (isMissingHeader(observation)) return { failed: 'UNKNOWN_SESSION' }
    let events
    try {
      events = observation.events
    } catch {
      return { failed: 'READ_FAILED' }
    }
    // A header without an event array cannot prove "no request": showing zero would confuse a
    // missing measurement with a real one (SPEC §4.10). It is an unreadable log instead.
    if (!Array.isArray(events)) return { failed: 'READ_FAILED' }
    let inheritedEventCount
    try {
      inheritedEventCount = observation.inheritedEventCount
    } catch {
      inheritedEventCount = 0
    }
    return foldEvents(events, inheritedEventCount, key)
  }

  /**
   * Read and fold one Session, classifying a failure per id. Never throws.
   * @param {string} id - session id.
   * @param {((id: string) => unknown) | null} snapshotOf - snapshot provider for the cache key.
   * @param {{ aborted?: boolean } | null | undefined} signal - cancellation probe.
   * @returns {Promise<{ usage: object } | { failed: 'UNKNOWN_SESSION' | 'READ_FAILED' | 'LOG_TOO_LARGE' } | null>} the
   *   folded outcome, or null when the request was aborted before this read started.
   */
  async function foldOne(id, snapshotOf, signal) {
    try {
      if (readSession === null && observeSession === null) {
        throw new Error('The session query seam is unavailable.')
      }
      const snapshot = await readSnapshot(snapshotOf, id)
      // Aborted while resolving the snapshot: do not start the expensive log read for this id.
      if (signal?.aborted === true) return null
      const key = cacheKeyOf(id, snapshot)
      if (key !== null) {
        const cached = cache.get(key)
        if (cached !== undefined) return { usage: { ...cached } }
        const refused = failureCache.get(key)
        if (refused !== undefined) return { failed: refused }
      }
      // The batched snapshot is the only cheap pre-read evidence: refuse a known-giant cold log
      // before either seam opens it.
      const refusal = snapshotRefusal(snapshot)
      if (refusal !== null) {
        if (key !== null) rememberFailure(key, refusal)
        return { failed: refusal }
      }
      if (observeSession !== null) {
        const observation = await observeSession(
          id,
          signal === undefined || signal === null
            ? { projectionMode: 'none' }
            : { projectionMode: 'none', signal },
        )
        // `undefined` is the facade's "this Host has no exact observation": older Hosts still fold
        // through readSession, and the cache stays keyed exactly as before.
        if (observation !== undefined && observation !== null) return foldObservation(observation, key)
        if (readSession === null) return { failed: 'READ_FAILED' }
      }
      return foldLegacy(await readSession(id), key)
    } catch (error) {
      // A cancellation names no row and no failure: the caller already stopped listening.
      if (signal?.aborted === true || isAbortedFailure(error)) return null
      return { failed: isUnknownSessionFailure(error) ? 'UNKNOWN_SESSION' : 'READ_FAILED' }
    }
  }

  /**
   * Cold-read slots shared by every `readMany` call on this reader, so two overlapping requests can
   * never double the cap to eight reads. A queued worker whose request is cancelled gives its place
   * up immediately instead of starting an abandoned read when a slot frees.
   * @type {{ resolve: (granted: boolean) => void, detach: (() => void) | null }[]}
   */
  const slotWaiters = []
  /** @type {number} */
  let readsInFlight = 0

  /** @param {unknown} signal @returns {signal is AbortSignal} */
  function hasAbortListener(signal) {
    return (
      signal !== null &&
      typeof signal === 'object' &&
      typeof /** @type {{ addEventListener?: unknown }} */ (signal).addEventListener === 'function'
    )
  }

  /**
   * Claim one of the {@link READ_CONCURRENCY} shared read slots.
   * @param {{ aborted?: boolean } | null | undefined} signal - cancellation for this request.
   * @returns {Promise<boolean>} true when a slot was granted, false when the request was cancelled.
   */
  function takeReadSlot(signal) {
    if (signal?.aborted === true) return Promise.resolve(false)
    if (readsInFlight < READ_CONCURRENCY) {
      readsInFlight += 1
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      /** @type {{ resolve: (granted: boolean) => void, detach: (() => void) | null }} */
      const waiter = { resolve, detach: null }
      slotWaiters.push(waiter)
      if (!hasAbortListener(signal)) return
      const onAbort = () => {
        const index = slotWaiters.indexOf(waiter)
        if (index >= 0) slotWaiters.splice(index, 1)
        resolve(false)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      waiter.detach = () => signal.removeEventListener('abort', onAbort)
      // The abort may have landed between the entry probe and the listener registration.
      if (signal.aborted === true) onAbort()
    })
  }

  /**
   * Give a slot back: hand it directly to the next queued worker, or lower the count when none waits.
   * @returns {void}
   */
  function releaseReadSlot() {
    const next = slotWaiters.shift()
    if (next === undefined) {
      readsInFlight -= 1
      return
    }
    if (next.detach !== null) next.detach()
    next.resolve(true)
  }

  /**
   * Fold the requested ids with at most {@link READ_CONCURRENCY} Session reads in flight across the
   * whole reader (not per call), so overlapping requests share one ceiling.
   *
   * One bad Session never rejects the batch: it becomes that id's `failed` entry (`UNKNOWN_SESSION`
   * for a missing id, `READ_FAILED` for anything else) while the rest fold. An optional AbortSignal
   * stops the batch from starting new reads and answers with whatever was already folded. Both maps
   * are null-prototype objects, so a Session id that happens to be a prototype key (`__proto__`,
   * `constructor`, …) is stored as ordinary data instead of mutating the map's prototype.
   *
   * @param {unknown} ids - session ids to fold.
   * @param {{ snapshotOf?: (id: string) => unknown, signal?: { aborted?: boolean } }} [callOptions] -
   *   per-call snapshot override and cancellation.
   * @returns {Promise<{ usage: Record<string, object>, failed: Record<string, 'UNKNOWN_SESSION' | 'READ_FAILED' | 'LOG_TOO_LARGE'> }>}
   */
  async function readMany(ids, callOptions = {}) {
    // Null-prototype maps: an id such as "__proto__" must be a normal row, never a prototype change.
    /** @type {Record<string, object>} */
    const usage = Object.create(null)
    /** @type {Record<string, 'UNKNOWN_SESSION' | 'READ_FAILED' | 'LOG_TOO_LARGE'>} */
    const failed = Object.create(null)
    const options = isPlainObject(callOptions) ? callOptions : {}
    const snapshotOf = typeof options.snapshotOf === 'function' ? options.snapshotOf : baseSnapshotOf
    const signal = options.signal
    if (!Array.isArray(ids)) return { usage, failed }
    /** @type {string[]} */
    const unique = []
    /** @type {Set<string>} */
    const seen = new Set()
    for (const rawId of ids) {
      if (typeof rawId !== 'string' || rawId === '' || seen.has(rawId)) continue
      seen.add(rawId)
      unique.push(rawId)
    }
    /** @type {Map<string, { usage?: object, failed?: 'UNKNOWN_SESSION' | 'READ_FAILED' | 'LOG_TOO_LARGE' }>} */
    const outcomes = new Map()
    let cursor = 0
    /**
     * Claim ids in request order until the list is drained or the request was aborted.
     * @returns {Promise<void>}
     */
    const worker = async () => {
      for (;;) {
        if (signal?.aborted === true) return
        const index = cursor
        if (index >= unique.length) return
        cursor += 1
        const id = unique[index]
        const granted = await takeReadSlot(signal)
        if (!granted) return
        try {
          const outcome = await foldOne(id, snapshotOf, signal)
          if (outcome !== null) outcomes.set(id, outcome)
        } finally {
          releaseReadSlot()
        }
      }
    }
    const workerCount = Math.min(READ_CONCURRENCY, unique.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    // Assemble in request order so the wire map is deterministic even though reads finish out of order.
    for (const id of unique) {
      const outcome = outcomes.get(id)
      if (outcome === undefined) continue
      if (outcome.failed !== undefined) failed[id] = outcome.failed
      else if (outcome.usage !== undefined) usage[id] = outcome.usage
    }
    return { usage, failed }
  }

  return { readMany }
}

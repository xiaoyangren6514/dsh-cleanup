/**
 * Contract tests for lib/usage.js (SPEC §5.11, §4.10): the pure usage fold and the bounded cached
 * reader. No Host, no filesystem, no clock — every dependency is a plain fake, so these cases pin the
 * arithmetic and de-duplication rules the UI's "numbers a user decides with" are built on.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { foldUsage, emptyUsage, createUsageReader } from '../lib/usage.js'

/** The SPEC §4.10 wire shape of one per-Session usage row. */
const USAGE_KEYS = [
  'cacheMissInputTokens',
  'cacheReadInputTokens',
  'cacheWriteTokens',
  'complete',
  'duplicateRequests',
  'inheritedEvents',
  'note',
  'outputTokens',
  'requestCount',
  'totalTokens',
].sort()

/**
 * One `assistant/message` event carrying a usage report.
 * @param {object} usage - token fields.
 * @param {string | undefined} messageId - assistant message id (omitted when undefined).
 * @param {object} [extra] - extra event fields.
 * @returns {object}
 */
function assistantEvent(usage, messageId, extra = {}) {
  /** @type {object} */
  const data = { usage }
  if (messageId !== undefined) data.message = { id: messageId }
  return { type: 'assistant/message', data, ...extra }
}

/** A usage report that is easy to trace through the buckets. */
function usageOf(inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens) {
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }
}

/** Assert the wire shape of a folded row and return it. */
function assertUsageShape(row, label = 'usage') {
  assert.deepEqual(Object.keys(row).sort(), USAGE_KEYS, `${label} keys`)
  assert.equal(typeof row.complete, 'boolean', `${label}.complete`)
  assert.equal(typeof row.note === 'string' || row.note === null, true, `${label}.note`)
  for (const field of ['cacheReadInputTokens', 'cacheMissInputTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens', 'requestCount', 'inheritedEvents', 'duplicateRequests']) {
    assert.ok(Number.isFinite(row[field]), `${label}.${field} must be a finite number`)
    assert.ok(row[field] >= 0, `${label}.${field} must be non-negative`)
  }
  assert.equal(row.totalTokens, row.cacheMissInputTokens + row.cacheReadInputTokens + row.outputTokens, `${label}: total = miss + read + output`)
  return row
}

describe('foldUsage: which events count (SPEC §5.11)', () => {
  test('counts assistant/message replies as requests and flags replies without usable usage', () => {
    const events = [
      // Other event types contribute nothing even when they happen to carry usage-shaped data.
      { type: 'user/message', data: { message: { id: 'u1' }, usage: usageOf(1000, 1000, 1000, 1000) } },
      { type: 'assistant/thinking', data: { usage: usageOf(1000, 1000, 1000, 1000) } },
      { type: 'session/metadata', data: { usage: usageOf(1000, 1000, 1000, 1000) } },
      // A model reply whose usage is absent/unusable is still a counted request, but it makes the
      // fold explicitly partial instead of letting it look like a measured zero.
      { type: 'assistant/message', data: { message: { id: 'no-usage' } } },
      { type: 'assistant/message', data: { message: { id: 'null-usage' }, usage: null } },
      { type: 'assistant/message', data: { message: { id: 'string-usage' }, usage: 'lots' } },
      // Junk entries never throw.
      null,
      42,
      {},
      // The one real answer.
      assistantEvent(usageOf(900, 50, 100, 20), 'm1'),
    ]
    const row = assertUsageShape(foldUsage(events, 0))
    assert.deepEqual(
      {
        cacheReadInputTokens: row.cacheReadInputTokens,
        cacheMissInputTokens: row.cacheMissInputTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        outputTokens: row.outputTokens,
        totalTokens: row.totalTokens,
        requestCount: row.requestCount,
      },
      {
        cacheReadInputTokens: 50,
        cacheMissInputTokens: 1000,
        cacheWriteTokens: 100,
        outputTokens: 20,
        totalTokens: 1070,
        requestCount: 4,
      },
    )
    assert.equal(row.complete, false, 'three replies carried no token accounting')
    assert.equal(typeof row.note, 'string')
    assert.ok(row.note.trim().length > 0, 'the note explains the partial measurement')
    assert.equal(row.inheritedEvents, 0)
    assert.equal(row.duplicateRequests, 0)
  })

  test('starts folding only after the inherited prefix', () => {
    const inherited = [assistantEvent(usageOf(5000, 5000, 5000, 5000), 'ancestor-1'), assistantEvent(usageOf(5000, 5000, 5000, 5000), 'ancestor-2')]
    const own = [assistantEvent(usageOf(10, 1, 2, 3), 'own-1')]
    const row = assertUsageShape(foldUsage([...inherited, ...own], 2))
    assert.equal(row.requestCount, 1, 'the ancestor requests are not re-counted by the fork')
    assert.equal(row.totalTokens, 10 + 2 + 1 + 3)
    assert.equal(row.inheritedEvents, 2)
    assert.equal(row.complete, true)
  })

  test('a log fully covered by its inherited prefix reports zero usage and complete', () => {
    const events = [
      assistantEvent(usageOf(5000, 5000, 5000, 5000), 'ancestor-1'),
      assistantEvent(usageOf(5000, 5000, 5000, 5000), 'ancestor-2'),
      assistantEvent(usageOf(5000, 5000, 5000, 5000), 'ancestor-3'),
    ]
    for (const inheritedEventCount of [3, 4, 99]) {
      const row = assertUsageShape(foldUsage(events, inheritedEventCount))
      assert.deepEqual(
        [row.cacheReadInputTokens, row.cacheMissInputTokens, row.cacheWriteTokens, row.outputTokens, row.totalTokens, row.requestCount, row.duplicateRequests],
        [0, 0, 0, 0, 0, 0, 0],
        `inheritedEventCount ${inheritedEventCount}`,
      )
      assert.equal(row.complete, true, 'a fork that made no request of its own has nothing incomplete')
      assert.equal(row.note, null)
    }
  })

  test('an empty or absent event log folds to zero', () => {
    for (const events of [[], null, undefined]) {
      const row = assertUsageShape(foldUsage(events, 0))
      assert.equal(row.totalTokens, 0)
      assert.equal(row.requestCount, 0)
      assert.equal(row.complete, true)
    }
  })
})

describe('foldUsage: de-duplication and completeness (SPEC §5.11)', () => {
  test('counts a repeated message id once and reports duplicateRequests', () => {
    const events = [
      assistantEvent(usageOf(100, 10, 1, 5), 'm1'),
      assistantEvent(usageOf(100, 10, 1, 5), 'm1'),
      assistantEvent(usageOf(100, 10, 1, 5), 'm1'),
      assistantEvent(usageOf(7, 2, 0, 3), 'm2'),
    ]
    const row = assertUsageShape(foldUsage(events, 0))
    assert.equal(row.requestCount, 2, 'two distinct model requests')
    assert.equal(row.duplicateRequests, 2, 'two repeats of m1')
    assert.equal(row.totalTokens, 100 + 1 + 10 + 5 + 7 + 2 + 0 + 3, 'each distinct request counted exactly once')
    assert.equal(row.complete, true)
  })

  test('counts a request without a usable message id and reports incomplete with an English note', () => {
    const events = [
      assistantEvent(usageOf(100, 10, 1, 5), 'm1'),
      assistantEvent(usageOf(20, 2, 0, 1)),
      assistantEvent(usageOf(30, 3, 0, 2), ''),
    ]
    const row = assertUsageShape(foldUsage(events, 0))
    assert.equal(row.requestCount, 3, 'an unidentifiable request is still counted')
    assert.equal(row.totalTokens, 100 + 1 + 10 + 5 + 20 + 2 + 0 + 1 + 30 + 3 + 0 + 2)
    assert.equal(row.complete, false)
    assert.equal(typeof row.note, 'string')
    assert.ok(row.note.trim().length > 0, 'the note must explain why the numbers may be incomplete')
    assert.equal(row.duplicateRequests, 0, 'a missing id cannot be de-duplicated, not reported as a duplicate')
  })

  test('a malformed message container counts as an unusable id rather than throwing', () => {
    const row = assertUsageShape(foldUsage([
      assistantEvent(usageOf(10, 0, 0, 1), undefined),
      { type: 'assistant/message', data: { usage: usageOf(10, 0, 0, 1), message: null } },
      { type: 'assistant/message', data: { usage: usageOf(10, 0, 0, 1), message: 'm-string' } },
      { type: 'assistant/message', data: null },
    ], 0))
    assert.equal(row.requestCount, 3)
    assert.equal(row.complete, false)
  })
})

describe('foldUsage: missing and partial usage accounting (SPEC §5.11)', () => {
  test('a model reply without usage is partial, not a measured zero', () => {
    // The real event shape (@deepseek-ai/dsh-session types): usage is optional and absent when the
    // adapter reported no token accounting; an interrupted reply may also finalize without usage.
    const row = assertUsageShape(foldUsage([
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1' }, stream: [], interrupted: true } },
    ], 0))
    assert.equal(row.totalTokens, 0, 'no tokens can be invented')
    assert.equal(row.requestCount, 1, 'the reply is still a counted model request')
    assert.equal(row.complete, false, 'zero tokens with complete:true would claim a measured zero')
    assert.match(row.note, /token accounting/i)
  })

  test('mixes known replies with a missing-usage reply as partial, keeping the known totals', () => {
    const row = assertUsageShape(foldUsage([
      assistantEvent(usageOf(100, 10, 1, 5), 'm1'),
      { type: 'assistant/message', data: { message: { id: 'm2' } } },
      assistantEvent(usageOf(7, 2, 0, 3), 'm3'),
    ], 0))
    assert.equal(row.requestCount, 3)
    assert.equal(row.totalTokens, 100 + 1 + 10 + 5 + 7 + 2 + 0 + 3)
    assert.equal(row.complete, false)
    assert.equal(typeof row.note, 'string')
  })

  test('reports both an unusable message id and missing usage in one note', () => {
    const row = assertUsageShape(foldUsage([
      { type: 'assistant/message', data: { message: {}, turn: 1, step: 1, stream: [] } },
    ], 0))
    assert.equal(row.requestCount, 1)
    assert.equal(row.complete, false)
    assert.match(row.note, /message id/i)
    assert.match(row.note, /token accounting/i)
  })

  test('keeps a genuine empty log and an explicit all-zero usage as complete measured zeros', () => {
    const empty = assertUsageShape(foldUsage([], 0))
    assert.deepEqual([empty.totalTokens, empty.requestCount, empty.complete, empty.note], [0, 0, true, null])

    const zero = assertUsageShape(foldUsage([assistantEvent(usageOf(0, 0, 0, 0), 'm1')], 0))
    assert.deepEqual([zero.totalTokens, zero.requestCount, zero.complete, zero.note], [0, 1, true, null])
  })

  test('requires the two frozen counters but accepts an absent optional cache counter', () => {
    const partial = assertUsageShape(foldUsage([
      { type: 'assistant/message', data: { message: { id: 'p1' }, usage: { inputTokens: 10 } } },
    ], 0))
    assert.equal(partial.totalTokens, 10, 'the readable counter is still folded')
    assert.equal(partial.complete, false, 'a missing outputTokens is partial accounting')
    assert.match(partial.note, /token accounting/i)

    const complete = assertUsageShape(foldUsage([
      { type: 'assistant/message', data: { message: { id: 'c1' }, usage: { inputTokens: 10, outputTokens: 2 } } },
    ], 0))
    assert.equal(complete.totalTokens, 12, 'cacheReadTokens/cacheWriteTokens are optional by type')
    assert.equal(complete.complete, true)
    assert.equal(complete.note, null)
  })

  test('treats a present but unusable required counter as partial, not a silent zero', () => {
    const row = assertUsageShape(foldUsage([
      { type: 'assistant/message', data: { message: { id: 'bad' }, usage: { inputTokens: -5, outputTokens: 3 } } },
    ], 0))
    assert.equal(row.totalTokens, 3)
    assert.equal(row.complete, false)
    assert.match(row.note, /token accounting/i)
  })

  test('never blames the fork-inherited prefix for missing usage', () => {
    const events = [
      // The ancestor reply has no usage, but it is inside the inherited prefix: not the fork's usage.
      { type: 'assistant/message', data: { message: { id: 'ancestor' } } },
      assistantEvent(usageOf(10, 0, 0, 1), 'own'),
    ]
    const row = assertUsageShape(foldUsage(events, 1))
    assert.equal(row.requestCount, 1)
    assert.equal(row.inheritedEvents, 1)
    assert.equal(row.complete, true)
    assert.equal(row.note, null)
  })

  test('tool, attempt, thinking and non-assistant events never count as replies without usage', () => {
    const row = assertUsageShape(foldUsage([
      { type: 'user/message', data: { message: { id: 'u1' } } },
      { type: 'tool/call', data: { callId: 'c1', name: 'x', arguments: '{}' } },
      { type: 'tool/result', data: { callId: 'c1', content: [] } },
      { type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [] } },
      { type: 'assistant/thinking', data: { text: 'considering' } },
      assistantEvent(usageOf(10, 0, 0, 1), 'm1'),
    ], 0))
    assert.equal(row.requestCount, 1)
    assert.equal(row.complete, true)
    assert.equal(row.note, null)
  })
})

describe('foldUsage: the four buckets and token hygiene (SPEC §4.10)', () => {
  test('counts cacheWriteTokens in the miss bucket exactly once', () => {
    const row = assertUsageShape(foldUsage([assistantEvent(usageOf(900, 50, 100, 20), 'm1')], 0))
    assert.equal(row.cacheReadInputTokens, 50, 'cacheReadTokens -> read bucket')
    assert.equal(row.cacheMissInputTokens, 1000, 'inputTokens + cacheWriteTokens -> miss bucket')
    assert.equal(row.cacheWriteTokens, 100, 'cacheWriteTokens is reported alongside the miss bucket')
    assert.equal(row.outputTokens, 20)
    assert.equal(row.totalTokens, 1070, 'total is miss + read + output; the cache write is not added twice')
  })

  test('sums the buckets across requests and keeps the three-way share addable', () => {
    const row = assertUsageShape(foldUsage([
      assistantEvent(usageOf(100, 1000, 0, 10), 'm1'),
      assistantEvent(usageOf(0, 500, 50, 5), 'm2'),
      assistantEvent(usageOf(200, 0, 0, 0), 'm3'),
    ], 0))
    assert.equal(row.cacheReadInputTokens, 1500)
    assert.equal(row.cacheMissInputTokens, 350)
    assert.equal(row.cacheWriteTokens, 50)
    assert.equal(row.outputTokens, 15)
    assert.equal(row.requestCount, 3)
    // The Client renders a three-way share bar: miss + read + output must equal total exactly.
    const shareSum = row.cacheMissInputTokens + row.cacheReadInputTokens + row.outputTokens
    assert.equal(shareSum, row.totalTokens)
  })

  test('folds negative, non-numeric and non-finite token fields to zero and marks them partial', () => {
    const row = assertUsageShape(foldUsage([
      { type: 'assistant/message', data: { message: { id: 'bad' }, usage: { inputTokens: -5, cacheReadTokens: NaN, cacheWriteTokens: '100', outputTokens: Infinity } } },
      { type: 'assistant/message', data: { message: { id: 'missing' }, usage: {} } },
      { type: 'assistant/message', data: { message: { id: 'nulls' }, usage: { inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null } } },
    ], 0))
    assert.deepEqual(
      [row.cacheReadInputTokens, row.cacheMissInputTokens, row.cacheWriteTokens, row.outputTokens, row.totalTokens],
      [0, 0, 0, 0, 0],
    )
    assert.equal(row.requestCount, 3, 'a malformed usage report is still a counted request')
    assert.equal(row.complete, false, 'an unusable counter is partial accounting, not a measured zero')
    assert.match(row.note, /token accounting/i)
  })
})

describe('foldUsage: defensive input handling', () => {
  test('never throws for junk input and returns the zero row', () => {
    for (const events of [undefined, null, 0, 'not-an-array', {}, [null, undefined, [], true]]) {
      assert.doesNotThrow(() => foldUsage(events, 0))
      const row = foldUsage(events, 0)
      assert.equal(row.complete, true)
      assert.equal(row.totalTokens, 0)
    }
  })

  test('never throws for a junk inherited count', () => {
    const events = [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]
    for (const inherited of [undefined, null, -1, NaN, 1.5, '2']) {
      assert.doesNotThrow(() => foldUsage(events, inherited), `inherited=${String(inherited)}`)
    }
  })

  test('marks unreadable reply payloads and usage accessors partial instead of throwing', () => {
    const unreadableData = { type: 'assistant/message' }
    Object.defineProperty(unreadableData, 'data', {
      get() {
        throw new Error('the payload cannot be read')
      },
    })
    const dataRow = assertUsageShape(foldUsage([unreadableData], 0))
    assert.equal(dataRow.complete, false)
    assert.match(dataRow.note, /token accounting/i)

    const unreadableUsage = {}
    Object.defineProperty(unreadableUsage, 'inputTokens', {
      get() {
        throw new Error('the counter cannot be read')
      },
    })
    const usageRow = assertUsageShape(foldUsage([
      { type: 'assistant/message', data: { message: { id: 'x' }, usage: unreadableUsage } },
    ], 0))
    assert.equal(usageRow.requestCount, 1)
    assert.equal(usageRow.totalTokens, 0)
    assert.equal(usageRow.complete, false)
  })
})

describe('emptyUsage helper', () => {
  test('is the zero row with the inherited count carried through', () => {
    const zero = assertUsageShape(emptyUsage())
    assert.equal(zero.totalTokens, 0)
    assert.equal(zero.complete, true)
    const inherited = emptyUsage(7)
    assert.equal(inherited.inheritedEvents, 7)
    assert.equal(inherited.totalTokens, 0)
  })
})

// #region cached reader (SPEC §5.11) ------------------------------------------------------------

/**
 * Build a reader world: a controllable `readSession` plus a per-id persistence snapshot map.
 *
 * `observeSessions` opts the world into the 0.2.3+ exact-observation seam: a map of id to a
 * disposable observation (or an Error to reject with). It mirrors the installed
 * `SessionQueryReader.read`: one `stat`-shaped observation per id, no persistence listing preflight.
 * `observeSession` replaces that provider directly when a case needs to script the seam.
 * @param {object} [options] - `{ limit, maxEvents, maxSnapshotBytes, snapshots, observeSessions, observeSession }`.
 */
function makeReaderWorld(options = {}) {
  /** @type {string[]} */
  const calls = []
  /** @type {{ id: string, options: object }[]} */
  const observeCalls = []
  /** @type {Map<string, object | Error>} */
  const sessions = new Map()
  /** @type {Map<string, object>} */
  const snapshots = new Map(options.snapshots ?? [])
  const readSession = async (id) => {
    calls.push(id)
    const value = sessions.get(id)
    if (value instanceof Error) throw value
    return value
  }
  const snapshotOf = options.snapshotOf === undefined
    ? async (id) => snapshots.get(id) ?? null
    : options.snapshotOf
  /**
   * The default observation provider over `options.observeSessions`. A missing entry is the
   * installed service's `SESSION_QUERY_SESSION_NOT_FOUND`; an Error value is thrown as returned.
   */
  let observeSession
  if (options.observeSession !== undefined) {
    observeSession = async (id, callOptions) => {
      observeCalls.push({ id, options: callOptions })
      return options.observeSession(id, callOptions)
    }
  } else if (options.observeSessions !== undefined) {
    observeSession = async (id, callOptions) => {
      observeCalls.push({ id, options: callOptions })
      const value = options.observeSessions.get(id)
      if (value === undefined) {
        const error = new Error(`Session "${id}" was not found`)
        error.name = 'SessionQueryError'
        error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
        throw error
      }
      if (value instanceof Error) throw value
      return value
    }
  }
  const reader = createUsageReader({
    readSession,
    ...(observeSession === undefined ? {} : { observeSession }),
    ...(options.noSnapshotOf === true ? {} : { snapshotOf }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.maxEvents === undefined ? {} : { maxEvents: options.maxEvents }),
    ...(options.maxSnapshotBytes === undefined ? {} : { maxSnapshotBytes: options.maxSnapshotBytes }),
  })
  return { reader, calls, observeCalls, sessions, snapshots }
}

/** One readable session value for the fake `readSession`. */
function storedSession(id, events, inheritedEventCount = 0) {
  return { session: { id }, inheritedEventCount, events }
}

/**
 * One disposable observation exactly as the installed 0.2.3+ `sessionQuery.observeSession` returns
 * it (verified against `@deepseek-ai/dsh-session-query`: `source`, `header`, `events`,
 * `inheritedEventCount`, `persistedEventCount`, `revision`, caller-owned `[Symbol.dispose]`).
 * @param {string} id - session id.
 * @param {object[]} events - exact observed event array.
 * @param {number} [inheritedEventCount] - fork prefix length.
 * @param {{ revision?: string, eventsThrows?: boolean, disposeThrows?: boolean }} [extra] - overrides.
 * @returns {{ observation: object, state: { disposed: number } }}
 */
function observingSession(id, events, inheritedEventCount = 0, extra = {}) {
  /** @type {{ disposed: number }} */
  const state = { disposed: 0 }
  const observation = {
    source: 'prepared',
    header: { id },
    inheritedEventCount,
    persistedEventCount: Array.isArray(events) ? events.length : 0,
    revision: extra.revision ?? `rev-${id}`,
    get events() {
      if (extra.eventsThrows === true) throw new Error('the live event cut could not be materialized')
      return events
    },
    [Symbol.dispose]() {
      state.disposed += 1
      if (extra.disposeThrows === true) throw new Error('the observation could not be released')
    },
  }
  return { observation, state }
}

describe('createUsageReader: snapshot-keyed cache (SPEC §5.11)', () => {
  test('answers a cached Session from memory while its snapshot key is unchanged', async () => {
    const world = makeReaderWorld({ snapshots: [['s1', { eventCount: 1, sizeBytes: 2 }]] })
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
    const first = await world.reader.readMany(['s1'])
    const second = await world.reader.readMany(['s1'])
    assert.deepEqual(world.calls, ['s1'], 'one read per unchanged Session')
    assert.deepEqual(second, first)
    assert.equal(first.usage.s1.totalTokens, 11)
    assert.deepEqual(Object.keys(first.failed), [], 'no failed entries')
  })

  test('re-folds when the snapshot eventCount changes', async () => {
    const world = makeReaderWorld({ snapshots: [['s1', { eventCount: 1, sizeBytes: 2 }]] })
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
    await world.reader.readMany(['s1'])
    world.sessions.set('s1', storedSession('s1', [
      assistantEvent(usageOf(10, 0, 0, 1), 'm1'),
      assistantEvent(usageOf(5, 0, 0, 1), 'm2'),
    ]))
    world.snapshots.set('s1', { eventCount: 2, sizeBytes: 2 })
    const refreshed = await world.reader.readMany(['s1'])
    assert.deepEqual(world.calls, ['s1', 's1'], 'a changed log is re-read')
    assert.equal(refreshed.usage.s1.requestCount, 2)
    assert.equal(refreshed.usage.s1.totalTokens, 10 + 1 + 5 + 1)
  })

  test('re-folds when the snapshot sizeBytes changes even if eventCount did not', async () => {
    const world = makeReaderWorld({ snapshots: [['s1', { eventCount: 1, sizeBytes: 10 }]] })
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
    await world.reader.readMany(['s1'])
    world.snapshots.set('s1', { eventCount: 1, sizeBytes: 11 })
    await world.reader.readMany(['s1'])
    assert.deepEqual(world.calls, ['s1', 's1'])
  })

  test('does not cache a Session whose snapshot is absent or unusable', async () => {
    for (const snapshots of [[], [['s1', null]], [['s1', { eventCount: NaN, sizeBytes: 2 }]], [['s1', { eventCount: 1 }]]]) {
      const world = makeReaderWorld({ snapshots })
      world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
      await world.reader.readMany(['s1'])
      await world.reader.readMany(['s1'])
      assert.equal(world.calls.length, 2, `snapshot ${JSON.stringify(snapshots)} must disable the cache`)
    }
  })

  test('accepts a request-scoped snapshot source that overrides the reader default', async () => {
    const world = makeReaderWorld({ noSnapshotOf: true })
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
    const snapshotOf = async () => ({ eventCount: 1, sizeBytes: 2 })
    await world.reader.readMany(['s1'], { snapshotOf })
    await world.reader.readMany(['s1'], { snapshotOf })
    assert.deepEqual(world.calls, ['s1'], 'the engine passes one request-scoped listing and gets caching')
  })

  test('is bounded to limit and evicts the oldest entries', async () => {
    const world = makeReaderWorld({
      limit: 2,
      snapshots: [
        ['a', { eventCount: 1, sizeBytes: 1 }],
        ['b', { eventCount: 1, sizeBytes: 1 }],
        ['c', { eventCount: 1, sizeBytes: 1 }],
      ],
    })
    for (const id of ['a', 'b', 'c']) world.sessions.set(id, storedSession(id, [assistantEvent(usageOf(1, 0, 0, 1), `m-${id}`)]))
    await world.reader.readMany(['a'])
    await world.reader.readMany(['b'])
    await world.reader.readMany(['a']) // cache hit
    await world.reader.readMany(['c']) // pushes the cache past limit -> the oldest half is evicted
    await world.reader.readMany(['a'])
    assert.deepEqual(world.calls.filter((id) => id === 'a').length, 2, 'a was evicted by the bound and re-read')
    assert.deepEqual(world.calls.filter((id) => id === 'b').length, 1, 'b stayed cached until the bound pushed it out')
    assert.deepEqual(world.calls.filter((id) => id === 'c').length, 1)
  })

  test('an empty id list answers empty maps without reading anything', async () => {
    const world = makeReaderWorld()
    const result = await world.reader.readMany([])
    assert.deepEqual(Object.keys(result).sort(), ['failed', 'usage'])
    assert.deepEqual(Object.keys(result.usage), [])
    assert.deepEqual(Object.keys(result.failed), [])
    assert.equal(Object.getPrototypeOf(result.usage), null, 'the usage map is prototype-free')
    assert.equal(Object.getPrototypeOf(result.failed), null, 'the failed map is prototype-free')
    assert.deepEqual(world.calls, [])
  })
})

describe('createUsageReader: per-id failure classification (SPEC §4.10)', () => {
  test('refuses a pathological log instead of folding it synchronously', async () => {
    // The snapshot's cheap count is under the ceiling while the actual event array is over it, so the
    // post-read refusal is what this case pins (the pre-read refusal lives in the snapshot tests).
    const world = makeReaderWorld({ snapshots: [['huge', { eventCount: 1, sizeBytes: 3 }]], maxEvents: 2 })
    world.sessions.set('huge', storedSession('huge', [
      assistantEvent(usageOf(1, 0, 0, 1), 'm1'),
      assistantEvent(usageOf(1, 0, 0, 1), 'm2'),
      assistantEvent(usageOf(1, 0, 0, 1), 'm3'),
    ]))
    const result = await world.reader.readMany(['huge'])
    assert.deepEqual(Object.keys(result.usage), [])
    assert.deepEqual({ ...result.failed }, { huge: 'LOG_TOO_LARGE' })
    // The refusal is keyed by the same snapshot identity as the fold cache: a second request must not
    // re-read (and re-parse) the giant log just to refuse it again.
    const second = await world.reader.readMany(['huge'])
    assert.deepEqual({ ...second.failed }, { huge: 'LOG_TOO_LARGE' })
    assert.deepEqual(world.calls, ['huge'], 'one read for two identical requests')
  })

  test('classifies a missing Session as UNKNOWN_SESSION and a broken read as READ_FAILED', async () => {
    const world = makeReaderWorld({
      snapshots: [
        ['ok', { eventCount: 1, sizeBytes: 1 }],
        ['enoent', { eventCount: 1, sizeBytes: 1 }],
        ['named', { eventCount: 1, sizeBytes: 1 }],
        ['broken', { eventCount: 1, sizeBytes: 1 }],
        ['headerless', { eventCount: 1, sizeBytes: 1 }],
      ],
    })
    world.sessions.set('ok', storedSession('ok', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
    world.sessions.set('enoent', Object.assign(new Error('no such session'), { code: 'ENOENT' }))
    const named = new Error('session vanished')
    named.name = 'SessionPersistenceNotFoundError'
    world.sessions.set('named', named)
    world.sessions.set('broken', new Error('the log is corrupt'))
    world.sessions.set('headerless', { inheritedEventCount: 0, events: [] })

    const result = await world.reader.readMany(['ok', 'enoent', 'named', 'broken', 'headerless'])
    assert.deepEqual(Object.keys(result.usage), ['ok'], 'the healthy id still folds')
    assert.equal(result.usage.ok.totalTokens, 11)
    assert.deepEqual({ ...result.failed }, {
      enoent: 'UNKNOWN_SESSION',
      named: 'UNKNOWN_SESSION',
      broken: 'READ_FAILED',
      headerless: 'UNKNOWN_SESSION',
    })
  })

  test('always returns both maps, with plain string codes', async () => {
    const world = makeReaderWorld({ snapshots: [['broken', { eventCount: 1, sizeBytes: 1 }]] })
    world.sessions.set('broken', new Error('boom'))
    const result = await world.reader.readMany(['broken'])
    assert.deepEqual(Object.keys(result).sort(), ['failed', 'usage'])
    assert.deepEqual(Object.keys(result.usage), [])
    assert.deepEqual({ ...result.failed }, { broken: 'READ_FAILED' })
    for (const value of Object.values(result.failed)) assert.equal(typeof value, 'string')
  })

  test('folds the inherited prefix reported next to the header', async () => {
    const world = makeReaderWorld({ snapshots: [['fork', { eventCount: 3, sizeBytes: 3 }]] })
    world.sessions.set('fork', storedSession('fork', [
      assistantEvent(usageOf(5000, 5000, 5000, 5000), 'ancestor'),
      assistantEvent(usageOf(4, 1, 0, 2), 'own'),
    ], 1))
    const result = await world.reader.readMany(['fork'])
    assert.equal(result.usage.fork.requestCount, 1)
    assert.equal(result.usage.fork.inheritedEvents, 1)
    assert.equal(result.usage.fork.totalTokens, 4 + 0 + 1 + 2)
  })
})

describe('createUsageReader: real DSH JSONL snapshot identity (revision fallback)', () => {
  /** The shipped JSONL backend's snapshot shape: no eventCount, an opaque revision. */
  function realSnapshot(id, revision, sizeBytes = 128) {
    return {
      header: { id, createdAt: 1 },
      formatStatus: 'current',
      revision,
      sizeBytes,
      location: { path: `/sessions/--p--/${id}/log.jsonl` },
    }
  }

  test('caches by the revision when the snapshot has no eventCount and re-folds when it changes', async () => {
    const world = makeReaderWorld({ snapshots: [['s1', realSnapshot('s1', 'rev-1')]] })
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
    const first = await world.reader.readMany(['s1'])
    const second = await world.reader.readMany(['s1'])
    assert.deepEqual(world.calls, ['s1'], 'an unchanged revision is answered from memory')
    assert.deepEqual(second.usage.s1, first.usage.s1)
    assert.equal(first.usage.s1.totalTokens, 11)
    // A changed revision is a changed log: it must be read again.
    world.sessions.set('s1', storedSession('s1', [
      assistantEvent(usageOf(10, 0, 0, 1), 'm1'),
      assistantEvent(usageOf(5, 0, 0, 1), 'm2'),
    ]))
    world.snapshots.set('s1', realSnapshot('s1', 'rev-2'))
    const refreshed = await world.reader.readMany(['s1'])
    assert.deepEqual(world.calls, ['s1', 's1'], 'a changed revision re-reads the log')
    assert.equal(refreshed.usage.s1.requestCount, 2)
    assert.equal(refreshed.usage.s1.totalTokens, 10 + 1 + 5 + 1)
  })

  test('treats a size change under the same revision as a changed log too', async () => {
    const world = makeReaderWorld({ snapshots: [['s1', realSnapshot('s1', 'rev-1', 10)]] })
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]))
    await world.reader.readMany(['s1'])
    world.snapshots.set('s1', realSnapshot('s1', 'rev-1', 11))
    await world.reader.readMany(['s1'])
    assert.deepEqual(world.calls, ['s1', 's1'])
  })

  test('caches a revision-only snapshot and skips a snapshot with no change token', async () => {
    const revisionOnly = makeReaderWorld({ snapshots: [['s1', { revision: 'rev-1' }]] })
    revisionOnly.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(1, 0, 0, 1), 'm1')]))
    await revisionOnly.reader.readMany(['s1'])
    await revisionOnly.reader.readMany(['s1'])
    assert.deepEqual(revisionOnly.calls, ['s1'], 'a revision alone is a usable change token')

    const unusable = makeReaderWorld({ snapshots: [['s1', { header: { id: 's1' } }]] })
    unusable.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(1, 0, 0, 1), 'm1')]))
    await unusable.reader.readMany(['s1'])
    await unusable.reader.readMany(['s1'])
    assert.equal(unusable.calls.length, 2, 'no revision and no eventCount means no caching')
  })
})

describe('createUsageReader: prototype-safe ids', () => {
  test('keeps "__proto__" and "constructor" ids as ordinary data rows', async () => {
    const world = makeReaderWorld({
      snapshots: [
        ['__proto__', { revision: 'rev-proto' }],
        ['constructor', { revision: 'rev-ctor' }],
      ],
    })
    world.sessions.set('__proto__', storedSession('__proto__', [assistantEvent(usageOf(10, 2, 3, 1), 'm1')]))
    world.sessions.set('constructor', Object.assign(new Error('the log is corrupt')))
    const result = await world.reader.readMany(['__proto__', 'constructor'])
    assert.equal(Object.getPrototypeOf(result.usage), null, 'the usage map is null-prototype')
    assert.equal(Object.getPrototypeOf(result.failed), null, 'the failed map is null-prototype')
    assert.deepEqual(Object.keys(result.usage), ['__proto__'], 'the id is an own data property')
    assert.deepEqual(Object.keys(result.failed), ['constructor'])
    assert.equal(result.usage['__proto__'].totalTokens, 10 + 3 + 2 + 1)
    assert.equal(result.failed['constructor'], 'READ_FAILED')
    assert.equal(Object.prototype.polluted, undefined, 'nothing leaked onto Object.prototype')
  })
})

describe('createUsageReader: bounded concurrency + cancellation (SPEC §4.10/§5.11)', () => {
  test('reads at most four Sessions at once and assembles the maps in request order', async () => {
    let inFlight = 0
    let peak = 0
    const ids = Array.from({ length: 12 }, (_, index) => `s${index}`)
    const reader = createUsageReader({
      async readSession(id) {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight -= 1
        return { session: { id }, events: [] }
      },
      snapshotOf: (id) => ({ revision: `rev-${id}` }),
    })
    const result = await reader.readMany(ids)
    assert.equal(result.usage.s0.totalTokens, 0)
    assert.equal(peak, 4, 'the batch never exceeds four concurrent log reads')
    assert.deepEqual(Object.keys(result.usage), ids, 'rows are assembled in request order')
  })

  test('stops starting new reads once the signal aborts and answers with what it has', async () => {
    const controller = new AbortController()
    const calls = []
    const reader = createUsageReader({
      async readSession(id) {
        calls.push(id)
        // Abort while the first (already started) read is in flight.
        controller.abort()
        return { session: { id }, events: [assistantEvent(usageOf(1, 0, 0, 1), `m-${id}`)] }
      },
      snapshotOf: (id) => ({ revision: `rev-${id}` }),
    })
    const result = await reader.readMany(['s1', 's2', 's3', 's4', 's5'], { signal: controller.signal })
    assert.deepEqual(Object.keys(result.usage), ['s1'], 'the read that already started is kept')
    assert.equal(result.usage.s1.totalTokens, 2)
    assert.ok(!calls.includes('s5'), 'no read starts after the abort')
    assert.ok(calls.length < 5)
  })

  test('an already-aborted signal starts no read at all', async () => {
    const controller = new AbortController()
    controller.abort()
    const world = makeReaderWorld()
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(1, 0, 0, 1), 'm1')]))
    const result = await world.reader.readMany(['s1'], { signal: controller.signal })
    assert.deepEqual(Object.keys(result.usage), [])
    assert.deepEqual(Object.keys(result.failed), [])
    assert.deepEqual(world.calls, [])
  })
})

describe('createUsageReader: exact session observations (0.2.3+ seam)', () => {
  test('folds from observeSession instead of re-reading every cold Session through readSession', async () => {
    const { observation, state } = observingSession('s1', [
      assistantEvent(usageOf(10, 2, 3, 1), 'm1'),
      assistantEvent(usageOf(10, 2, 3, 1), 'm1'),
    ])
    const world = makeReaderWorld({ observeSessions: new Map([['s1', observation]]) })
    const result = await world.reader.readMany(['s1'])
    assert.deepEqual(Object.keys(result.usage), ['s1'])
    assert.deepEqual(Object.keys(result.failed), [])
    assert.equal(result.usage.s1.totalTokens, 10 + 3 + 2 + 1)
    assert.equal(result.usage.s1.requestCount, 1, 'a repeated assistant message id counts once')
    assert.equal(result.usage.s1.duplicateRequests, 1)
    assert.deepEqual(world.calls, [], 'the legacy readSession is not used when an observation is available')
    assert.equal(world.observeCalls.length, 1)
    assert.deepEqual(world.observeCalls[0].options, { projectionMode: 'none' }, 'projection work is skipped')
    assert.equal(state.disposed, 1, 'the caller-owned observation lease is released exactly once')
  })

  test('passes the request signal to the observation', async () => {
    const { observation } = observingSession('s1', [assistantEvent(usageOf(1, 0, 0, 1), 'm1')])
    const world = makeReaderWorld({ observeSessions: new Map([['s1', observation]]) })
    const controller = new AbortController()
    const result = await world.reader.readMany(['s1'], { signal: controller.signal })
    assert.equal(result.usage.s1.totalTokens, 2)
    assert.deepEqual(world.observeCalls[0].options, { projectionMode: 'none', signal: controller.signal })
  })

  test('falls back to the legacy readSession when the Host returns no exact observation', async () => {
    // An older Host composes `readSession` only; the lazy facade answers `undefined` for the new
    // method, so the reader must keep folding through the documented compatibility seam.
    const world = makeReaderWorld({ observeSession: async () => undefined })
    world.sessions.set('s1', storedSession('s1', [assistantEvent(usageOf(10, 1, 2, 3), 'm1')]))
    const result = await world.reader.readMany(['s1'])
    assert.equal(result.usage.s1.totalTokens, 10 + 2 + 1 + 3)
    assert.deepEqual(world.calls, ['s1'], 'the legacy read is the fallback, not a failure')
    assert.equal(world.observeCalls.length, 1)
  })

  test('classifies observation failures: not-found, corrupt, and abort (a cancellation, not a row)', async () => {
    const notFound = Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    const corrupt = Object.assign(new Error('the stored log is corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
    const aborted = Object.assign(new Error('observation aborted'), { code: 'SESSION_QUERY_ABORTED' })
    const world = makeReaderWorld({
      observeSession: async (id) => {
        if (id === 'ghost') throw notFound
        if (id === 'broken') throw corrupt
        if (id === 'cancelled') throw aborted
        return undefined
      },
    })
    world.sessions.set('ok', storedSession('ok', [assistantEvent(usageOf(1, 1, 0, 1), 'm1')]))
    const result = await world.reader.readMany(['ok', 'ghost', 'broken', 'cancelled'])
    assert.deepEqual(Object.keys(result.usage), ['ok'])
    assert.deepEqual({ ...result.failed }, { ghost: 'UNKNOWN_SESSION', broken: 'READ_FAILED' })
    assert.equal(result.failed.cancelled, undefined, 'an aborted observation names no failed row')
  })

  test('releases the observation on the fold, refusal, and throwing-dispose paths', async () => {
    const huge = observingSession('huge', [
      assistantEvent(usageOf(1, 0, 0, 1), 'm1'),
      assistantEvent(usageOf(1, 0, 0, 1), 'm2'),
    ])
    const hugeWorld = makeReaderWorld({
      maxEvents: 1,
      snapshots: [['huge', { revision: 'rev-huge' }]],
      observeSessions: new Map([['huge', huge.observation]]),
    })
    const refused = await hugeWorld.reader.readMany(['huge'])
    assert.deepEqual({ ...refused.failed }, { huge: 'LOG_TOO_LARGE' })
    assert.equal(huge.state.disposed, 1, 'a refused observation is still released')

    const broken = observingSession('broken', [], 0, { eventsThrows: true })
    const brokenWorld = makeReaderWorld({ observeSessions: new Map([['broken', broken.observation]]) })
    const failed = await brokenWorld.reader.readMany(['broken'])
    assert.deepEqual({ ...failed.failed }, { broken: 'READ_FAILED' })
    assert.equal(broken.state.disposed, 1, 'an unreadable event cut is released')

    const noisy = observingSession('noisy', [assistantEvent(usageOf(4, 1, 2, 3), 'm1')], 0, {
      disposeThrows: true,
    })
    const noisyWorld = makeReaderWorld({ observeSessions: new Map([['noisy', noisy.observation]]) })
    const folded = await noisyWorld.reader.readMany(['noisy'])
    assert.equal(folded.usage.noisy.totalTokens, 4 + 2 + 1 + 3, 'a release failure never changes the fold')
    assert.equal(noisy.state.disposed, 1)
  })

  test('caches an observation fold under the snapshot identity and re-observes when it changes', async () => {
    let observations = 0
    const world = makeReaderWorld({
      snapshots: [['s1', { revision: 'rev-1', sizeBytes: 12 }]],
      observeSession: async (id) => {
        observations += 1
        return observingSession(id, [assistantEvent(usageOf(10, 0, 0, 1), 'm1')]).observation
      },
    })
    const first = await world.reader.readMany(['s1'])
    const second = await world.reader.readMany(['s1'])
    assert.equal(observations, 1, 'an unchanged snapshot identity answers from memory')
    assert.deepEqual(second.usage.s1, first.usage.s1)
    world.snapshots.set('s1', { revision: 'rev-2', sizeBytes: 12 })
    await world.reader.readMany(['s1'])
    assert.equal(observations, 2, 'a changed log identity re-observes')
  })

  test('keeps fork inheritance, zero events, and an all-zero request as measured numbers', async () => {
    const fork = observingSession('fork', [
      assistantEvent(usageOf(5000, 5000, 5000, 5000), 'ancestor'),
      assistantEvent(usageOf(4, 1, 0, 2), 'own'),
    ], 1)
    const empty = observingSession('empty', [])
    const zero = observingSession('zero', [assistantEvent(usageOf(0, 0, 0, 0), 'm1')])
    const world = makeReaderWorld({
      observeSessions: new Map([
        ['fork', fork.observation],
        ['empty', empty.observation],
        ['zero', zero.observation],
      ]),
    })
    const result = await world.reader.readMany(['fork', 'empty', 'zero'])
    assert.deepEqual(Object.keys(result.usage), ['fork', 'empty', 'zero'])
    assert.deepEqual(Object.keys(result.failed), [], 'zero events and zero tokens are measured, not missing')
    assert.equal(result.usage.fork.requestCount, 1, 'the inherited ancestor request is not re-counted')
    assert.equal(result.usage.fork.inheritedEvents, 1)
    assert.equal(result.usage.fork.totalTokens, 4 + 0 + 1 + 2)
    assert.deepEqual(
      [result.usage.empty.totalTokens, result.usage.empty.requestCount, result.usage.empty.complete],
      [0, 0, true],
    )
    assert.deepEqual(
      [result.usage.zero.totalTokens, result.usage.zero.requestCount, result.usage.zero.complete],
      [0, 1, true],
    )
  })

  test('reports a missing event array as unreadable instead of a measured zero', async () => {
    // A header with no events cannot prove "this Session made no request": it is a broken read.
    const headerOnly = { header: { id: 's1' }, inheritedEventCount: 0, [Symbol.dispose]() {} }
    const observed = makeReaderWorld({ observeSessions: new Map([['s1', headerOnly]]) })
    const observedResult = await observed.reader.readMany(['s1'])
    assert.deepEqual({ ...observedResult.failed }, { s1: 'READ_FAILED' })
    assert.deepEqual(Object.keys(observedResult.usage), [])

    const legacy = makeReaderWorld()
    legacy.sessions.set('s1', { session: { id: 's1' }, inheritedEventCount: 0 })
    const legacyResult = await legacy.reader.readMany(['s1'])
    assert.deepEqual({ ...legacyResult.failed }, { s1: 'READ_FAILED' })
  })

  test('reports a reply without usage as partial through the reader', async () => {
    const partial = observingSession('partial', [
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'm1' }, stream: [] } },
    ])
    const world = makeReaderWorld({ observeSessions: new Map([['partial', partial.observation]]) })
    const result = await world.reader.readMany(['partial'])
    assert.equal(result.usage.partial.totalTokens, 0)
    assert.equal(result.usage.partial.requestCount, 1)
    assert.equal(result.usage.partial.complete, false)
    assert.match(result.usage.partial.note, /token accounting/i)
  })
})

describe('createUsageReader: refusal from the batched snapshot (cold-log pre-limit)', () => {
  test('refuses a known-too-large event count before any observation or read', async () => {
    const world = makeReaderWorld({
      maxEvents: 2,
      snapshots: [['huge', { eventCount: 3, sizeBytes: 4 }]],
      observeSession: async () => {
        throw new Error('a log already known to be too large must not be observed')
      },
    })
    const first = await world.reader.readMany(['huge'])
    assert.deepEqual({ ...first.failed }, { huge: 'LOG_TOO_LARGE' })
    assert.deepEqual(world.observeCalls, [])
    assert.deepEqual(world.calls, [])
    // The refusal is snapshot-keyed: a repeated page refresh must not re-list or re-observe it.
    const second = await world.reader.readMany(['huge'])
    assert.deepEqual({ ...second.failed }, { huge: 'LOG_TOO_LARGE' })
    assert.deepEqual(world.observeCalls, [])
  })

  test('refuses by physical size only when no cheap event count is reported', async () => {
    const bySize = makeReaderWorld({
      maxSnapshotBytes: 10,
      snapshots: [['big', { revision: 'rev-big', sizeBytes: 11 }]],
      observeSession: async () => {
        throw new Error('an oversized cold log must not be observed')
      },
    })
    const refused = await bySize.reader.readMany(['big'])
    assert.deepEqual({ ...refused.failed }, { big: 'LOG_TOO_LARGE' })
    assert.deepEqual(bySize.observeCalls, [])

    // A reported event count is authoritative: a physically large but event-counted log still folds.
    const counted = makeReaderWorld({
      maxSnapshotBytes: 10,
      snapshots: [['counted', { eventCount: 1, sizeBytes: 99 }]],
      observeSessions: new Map([
        ['counted', observingSession('counted', [assistantEvent(usageOf(5, 0, 0, 1), 'm1')]).observation],
      ]),
    })
    const folded = await counted.reader.readMany(['counted'])
    assert.equal(folded.usage.counted.requestCount, 1)
    assert.deepEqual(Object.keys(folded.failed), [])
  })
})

describe('createUsageReader: one shared concurrency ceiling', () => {
  test('concurrent requests share the four cold-read slots', async () => {
    let inFlight = 0
    let peak = 0
    const reader = createUsageReader({
      async readSession(id) {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight -= 1
        return { session: { id }, events: [] }
      },
      snapshotOf: () => null,
    })
    const first = Array.from({ length: 6 }, (_, index) => `a${index}`)
    const second = Array.from({ length: 6 }, (_, index) => `b${index}`)
    await Promise.all([reader.readMany(first), reader.readMany(second)])
    assert.equal(peak, 4, 'two requests cannot double the reader ceiling to eight reads')
  })

  test('an abort while queued for a slot starts no queued read', async () => {
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    /** @type {string[]} */
    const started = []
    const reader = createUsageReader({
      async readSession(id) {
        started.push(id)
        await gate
        return { session: { id }, events: [] }
      },
      snapshotOf: () => null,
    })
    const first = reader.readMany(['a1', 'a2', 'a3', 'a4', 'a5'])
    for (let tick = 0; tick < 50 && started.length < 4; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(started.length, 4, 'the first request holds all four shared slots')
    const controller = new AbortController()
    const second = reader.readMany(['b1', 'b2', 'b3', 'b4', 'b5'], { signal: controller.signal })
    await new Promise((resolve) => setImmediate(resolve))
    controller.abort()
    release()
    const [, cancelled] = await Promise.all([first, second])
    assert.deepEqual(Object.keys(cancelled.usage), [], 'the cancelled request answers nothing')
    assert.deepEqual(Object.keys(cancelled.failed), [])
    for (const id of ['b1', 'b2', 'b3', 'b4', 'b5']) {
      assert.equal(started.includes(id), false, `${id} must not start after the abort`)
    }
  })
})

// #endregion

// #endregion

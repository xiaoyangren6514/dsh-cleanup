import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFERRED_CLAIM_STALE_MS,
  DEFERRED_EMPTY_LOCK_GRACE_MS,
  DEFERRED_VERSION,
  acquireDeferredLock,
  breakDeadLock,
  deferredLockPath,
  deferredRunClaimIsLive,
  deferredRunClaimPath,
  readDeferred,
  readDeferredStrict,
  writeDeferred,
} from '../lib/deferred.js'

const TEMP_DIRS = []

async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-cleanup-deferred-'))
  TEMP_DIRS.push(dir)
  return dir
}

after(async () => {
  await Promise.all(TEMP_DIRS.map((dir) => fsp.rm(dir, { recursive: true, force: true })))
})

/** A PID above the platform maximum so `process.kill(pid, 0)` reports ESRCH. */
const DEAD_PID = 2 ** 22 + 12345

const EMPTY_DOCUMENT = { version: DEFERRED_VERSION, entries: [], retained: [], lastRun: null }

/** One plausible queued entry, as the plugin would have written it. */
function queuedEntry(overrides = {}) {
  return {
    id: 'entry-1',
    queuedAt: 1,
    mode: 'trash',
    includeSessions: true,
    includeDescendants: true,
    confirmationText: null,
    targets: [{ kind: 'session', id: 's1' }],
    ...overrides,
  }
}

/** Write a lock/claim file and, when given, backdate its mtime by `ageMs`. */
async function writeAged(filePath, content, ageMs = null) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  await fsp.writeFile(filePath, content)
  if (ageMs !== null) {
    const when = new Date(Date.now() - ageMs)
    await fsp.utimes(filePath, when, when)
  }
}

describe('deferred queue lock ownership (P2-8.5)', () => {
  test('acquire writes pid+at+token; a second holder is refused; release removes our lock', async () => {
    const queuePath = path.join(await tempDir(), 'cleanup', 'deferred.json')
    const lockPath = deferredLockPath(queuePath)
    const release = await acquireDeferredLock(queuePath)
    assert.equal(typeof release, 'function')
    const body = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    assert.equal(body.pid, process.pid)
    assert.equal(typeof body.at, 'number')
    assert.match(body.token, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
    assert.equal(await acquireDeferredLock(queuePath), null, 'a fresh lock is not taken over')
    await release()
    await assert.rejects(fsp.stat(lockPath), { code: 'ENOENT' })
  })

  test('release never removes a lock whose token belongs to a newer owner', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    const lockPath = deferredLockPath(queuePath)
    const release = await acquireDeferredLock(queuePath)
    const takeover = { pid: process.pid, at: Date.now(), token: 'another-owner-token' }
    await fsp.writeFile(lockPath, JSON.stringify(takeover))
    await release()
    assert.deepEqual(
      JSON.parse(await fsp.readFile(lockPath, 'utf8')),
      takeover,
      'a release from the previous owner must leave the new lock in place',
    )
  })

  test('release after a stale takeover leaves the takeover owner in control', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    const lockPath = deferredLockPath(queuePath)
    const first = await acquireDeferredLock(queuePath)
    assert.equal(typeof first, 'function')
    // The lock ages out; a second acquisition unlinks it and writes its own token.
    const second = await acquireDeferredLock(queuePath, Date.now() + 60_000, 30_000)
    assert.equal(typeof second, 'function', 'an aged lock is taken over')
    const secondBody = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    await first()
    assert.deepEqual(
      JSON.parse(await fsp.readFile(lockPath, 'utf8')),
      secondBody,
      'the delayed release from the stale owner must not delete the new lock',
    )
    await second()
    await assert.rejects(fsp.stat(lockPath), { code: 'ENOENT' })
  })

  test('release is a harmless no-op when its lock has already vanished', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    const release = await acquireDeferredLock(queuePath)
    await fsp.unlink(deferredLockPath(queuePath))
    await release()
  })
})

describe('ownerless lock/claim grace (P2-8.2)', () => {
  test('the exported short grace is 30 seconds', () => {
    assert.equal(DEFERRED_EMPTY_LOCK_GRACE_MS, 30_000)
  })

  test('an empty run claim is taken over after 30 seconds, not after the 10-minute claim window', async () => {
    const dir = await tempDir()
    const claimPath = deferredRunClaimPath(path.join(dir, 'deferred.json'))
    // A crash between creating the claim and writing its body leaves an empty file. One minute is
    // well past the short grace but far inside DEFERRED_CLAIM_STALE_MS, which used to keep it.
    await writeAged(claimPath, '', 60_000)
    assert.ok(DEFERRED_CLAIM_STALE_MS > 60_000, 'the fixture age must be inside the old window')
    assert.equal(await breakDeadLock(claimPath, Date.now(), DEFERRED_CLAIM_STALE_MS), true)
    await assert.rejects(fsp.stat(claimPath), { code: 'ENOENT' })
  })

  test('a fresh empty claim is left alone inside the 30-second grace', async () => {
    const claimPath = deferredRunClaimPath(path.join(await tempDir(), 'deferred.json'))
    await writeAged(claimPath, '', 5_000)
    assert.equal(await breakDeadLock(claimPath, Date.now(), DEFERRED_CLAIM_STALE_MS), false)
    assert.ok((await fsp.stat(claimPath)).mtimeMs > 0)
  })

  test('corrupt JSON and a missing pid are ownerless: both age out after the short grace', async () => {
    const dir = await tempDir()
    const corrupt = path.join(dir, 'corrupt.lock')
    await writeAged(corrupt, '{not json', 60_000)
    assert.equal(await breakDeadLock(corrupt, Date.now(), DEFERRED_CLAIM_STALE_MS), true)
    await assert.rejects(fsp.stat(corrupt), { code: 'ENOENT' })

    const noPid = path.join(dir, 'no-pid.lock')
    await writeAged(noPid, JSON.stringify({ at: Date.now() - 60_000 }))
    assert.equal(await breakDeadLock(noPid, Date.now(), DEFERRED_CLAIM_STALE_MS), true)
    await assert.rejects(fsp.stat(noPid), { code: 'ENOENT' })

    const badPid = path.join(dir, 'bad-pid.lock')
    await writeAged(badPid, JSON.stringify({ pid: 'not-a-number', at: Date.now() - 60_000 }))
    assert.equal(await breakDeadLock(badPid, Date.now(), DEFERRED_CLAIM_STALE_MS), true)
    await assert.rejects(fsp.stat(badPid), { code: 'ENOENT' })
  })

  test('a live pid is authoritative no matter how old the claim is', async () => {
    const claimPath = path.join(await tempDir(), 'live.lock')
    await writeAged(claimPath, JSON.stringify({ pid: process.pid, at: 0 }), DEFERRED_CLAIM_STALE_MS * 4)
    assert.equal(await breakDeadLock(claimPath, Date.now(), DEFERRED_CLAIM_STALE_MS), false)
    assert.equal(JSON.parse(await fsp.readFile(claimPath, 'utf8')).pid, process.pid)
  })

  test('a confirmed-dead pid is taken over immediately, even when the claim is fresh', async () => {
    const claimPath = path.join(await tempDir(), 'dead.lock')
    await writeAged(claimPath, JSON.stringify({ pid: DEAD_PID, at: Date.now() }))
    assert.equal(await breakDeadLock(claimPath, Date.now(), DEFERRED_CLAIM_STALE_MS), true)
    await assert.rejects(fsp.stat(claimPath), { code: 'ENOENT' })
  })
})

describe('deferredRunClaimIsLive keeps its existing liveness semantics (P2-8.2)', () => {
  test('a missing claim is not live', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    assert.equal(await deferredRunClaimIsLive(queuePath), false)
  })

  test('a live pid keeps the claim live even when its timestamp is ancient', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    const claimPath = deferredRunClaimPath(queuePath)
    await writeAged(claimPath, JSON.stringify({ pid: process.pid, at: 0 }), DEFERRED_CLAIM_STALE_MS * 4)
    assert.equal(await deferredRunClaimIsLive(queuePath, Date.now(), DEFERRED_CLAIM_STALE_MS), true)
  })

  test('a dead pid releases the claim immediately', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    const claimPath = deferredRunClaimPath(queuePath)
    await writeAged(claimPath, JSON.stringify({ pid: DEAD_PID, at: Date.now() }))
    assert.equal(await deferredRunClaimIsLive(queuePath, Date.now(), DEFERRED_CLAIM_STALE_MS), false)
  })

  test('an ownerless claim keeps the legacy age fallback for queue edits', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    const claimPath = deferredRunClaimPath(queuePath)
    await writeAged(claimPath, '', 0)
    assert.equal(
      await deferredRunClaimIsLive(queuePath, Date.now(), DEFERRED_CLAIM_STALE_MS),
      true,
      'a fresh empty claim still counts as active for queue edits',
    )
    await writeAged(claimPath, '', DEFERRED_CLAIM_STALE_MS + 60_000)
    assert.equal(
      await deferredRunClaimIsLive(queuePath, Date.now(), DEFERRED_CLAIM_STALE_MS),
      false,
      'an empty claim older than the supplied bound is abandoned',
    )
  })
})

describe('deferred queue reads (P2-8.5)', () => {
  test('readDeferredStrict returns the empty document for a missing file', async () => {
    const queuePath = path.join(await tempDir(), 'cleanup', 'deferred.json')
    assert.deepEqual(await readDeferredStrict(queuePath), EMPTY_DOCUMENT)
  })

  test('readDeferredStrict normalizes v1 and v2 documents like the read path', async () => {
    const dir = await tempDir()
    const v1Path = path.join(dir, 'v1.json')
    await fsp.writeFile(v1Path, JSON.stringify({
      version: 1,
      entries: [queuedEntry({ id: 'old-entry', targets: [{ kind: 'session', id: 's1' }] })],
      lastRun: null,
    }))
    const v1 = await readDeferredStrict(v1Path)
    assert.equal(v1.version, DEFERRED_VERSION)
    assert.equal(v1.entries.length, 1)
    assert.equal(v1.entries[0].id, 'old-entry')
    assert.deepEqual(v1.retained, [])
    assert.equal(v1.lastRun, null)

    const v2Path = path.join(dir, 'v2.json')
    const lastRun = { at: 55, results: [{ entryId: 'old-entry', status: 'trashed' }] }
    await writeDeferred(v2Path, {
      entries: [queuedEntry({ id: 'new-entry' })],
      retained: [{
        at: 7,
        status: 'skipped',
        code: 'SESSION_LIVE',
        reason: 'still live',
        entry: queuedEntry({ id: 'kept-entry' }),
      }],
      lastRun,
    })
    const v2 = await readDeferredStrict(v2Path)
    assert.equal(v2.version, DEFERRED_VERSION)
    assert.equal(v2.entries.length, 1)
    assert.equal(v2.entries[0].id, 'new-entry')
    assert.equal(v2.entries[0].includeSessions, true, 'defaults are filled for older entries')
    assert.equal(v2.retained.length, 1)
    assert.equal(v2.retained[0].code, 'SESSION_LIVE')
    assert.deepEqual(v2.lastRun, lastRun)
  })

  test('readDeferredStrict rejects malformed JSON, unknown versions and impossible structures', async (t) => {
    const cases = [
      ['an empty file', ''],
      ['malformed JSON', '{not json'],
      ['a non-object top level', '[]'],
      ['a null top level', 'null'],
      ['an unknown version', JSON.stringify({ version: 99, entries: [], lastRun: null })],
      ['a missing version', JSON.stringify({ entries: [] })],
      ['non-array entries', JSON.stringify({ version: 2, entries: {}, lastRun: null })],
      ['non-array retained', JSON.stringify({ version: 2, entries: [], retained: 'x', lastRun: null })],
      ['non-object lastRun', JSON.stringify({ version: 2, entries: [], retained: [], lastRun: 'x' })],
      ['lastRun without a results array', JSON.stringify({ version: 2, entries: [], retained: [], lastRun: { at: 1 } })],
    ]
    for (const [name, body] of cases) {
      await t.test(name, async () => {
        const queuePath = path.join(await tempDir(), 'deferred.json')
        await fsp.writeFile(queuePath, body)
        await assert.rejects(
          readDeferredStrict(queuePath),
          (error) => {
            assert.equal(error?.code, 'DEFERRED_QUEUE_INVALID')
            assert.equal(error?.name, 'DeferredQueueInvalidError')
            assert.match(error.message, /deferred queue/u)
            return true
          },
        )
        assert.equal(await fsp.readFile(queuePath, 'utf8'), body, 'the strict read never rewrites the document')
        assert.deepEqual(await readDeferred(queuePath), EMPTY_DOCUMENT, 'the lenient read still degrades to an empty queue')
      })
    }
  })

  test('readDeferredStrict rethrows non-ENOENT read errors while readDeferred degrades', async () => {
    const dir = await tempDir()
    // A directory path fails readFile with EISDIR on macOS, Linux and Windows (whereas a file as an
    // intermediate path component is ENOTDIR on POSIX but ENOENT on Windows).
    const queuePath = path.join(dir, 'not-a-file')
    await fsp.mkdir(queuePath)
    await assert.rejects(
      readDeferredStrict(queuePath),
      (error) => {
        assert.notEqual(error?.code, 'ENOENT')
        assert.ok(typeof error?.code === 'string' && error.code !== '')
        return true
      },
    )
    assert.deepEqual(await readDeferred(queuePath), EMPTY_DOCUMENT)
  })

  test('a strict read failure keeps a damaged document from being overwritten by a write path', async () => {
    const queuePath = path.join(await tempDir(), 'deferred.json')
    const damaged = '{"version":2,"entries":[{"targets":'
    await fsp.writeFile(queuePath, damaged)
    let refused = false
    try {
      const document = await readDeferredStrict(queuePath)
      await writeDeferred(queuePath, document)
    } catch (error) {
      refused = error?.code === 'DEFERRED_QUEUE_INVALID'
    }
    assert.equal(refused, true, 'a write path built on readDeferredStrict cannot replace the damaged document')
    assert.equal(await fsp.readFile(queuePath, 'utf8'), damaged)
  })
})

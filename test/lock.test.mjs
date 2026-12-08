import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { acquireMutationLock, mutationLockPath, mutationRecoveryGuardPath } from '../lib/lock.js'

async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-cleanup-lock-'))
}

describe('cross-process mutation lock (0.6.5, backlog 2.7)', () => {
  test('acquire creates pid+timestamp, second acquire is refused, release removes it', async () => {
    const lockPath = mutationLockPath(await tempDir())
    const first = await acquireMutationLock(lockPath)
    assert.equal(first.ok, true)
    const body = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    assert.equal(body.pid, process.pid)
    assert.equal(typeof body.at, 'number')
    const second = await acquireMutationLock(lockPath)
    assert.equal(second.ok, false)
    assert.equal(second.holder.pid, process.pid)
    await first.release()
    await assert.rejects(fsp.stat(lockPath), { code: 'ENOENT' })
    const third = await acquireMutationLock(lockPath)
    assert.equal(third.ok, true)
    await third.release()
  })

  test('a lock held by a dead pid is taken over immediately', async () => {
    const lockPath = mutationLockPath(await tempDir())
    await fsp.writeFile(lockPath, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }))
    const lock = await acquireMutationLock(lockPath)
    assert.equal(lock.ok, true)
    await lock.release()
  })

  test('a live foreign holder is never taken over, even after the claim ages out', async () => {
    // A live process may be paused (SIGSTOP, debugger, suspended laptop) for longer than the stale
    // bound. Its PID is still a confirmed owner, so age alone must never hand the lock to a second
    // Host: only a definitively dead owner may be recovered.
    const lockPath = mutationLockPath(await tempDir())
    const at = 1_000_000
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at }))
    const fresh = await acquireMutationLock(lockPath, { now: () => at + 1000, staleMs: 60_000 })
    assert.equal(fresh.ok, false)
    assert.equal(fresh.holder.pid, process.ppid)
    const aged = await acquireMutationLock(lockPath, { now: () => at + 120_000, staleMs: 60_000 })
    assert.equal(aged.ok, false)
    assert.equal(aged.holder.pid, process.ppid)
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).pid, process.ppid, 'the live claim is untouched')
  })

  test('release never removes a lock that was taken over by someone else', async () => {
    const lockPath = mutationLockPath(await tempDir())
    const lock = await acquireMutationLock(lockPath)
    assert.equal(lock.ok, true)
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: 42 }))
    await lock.release()
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).pid, process.ppid)
  })

  test('a live holder paused past the stale bound keeps the lock', async () => {
    // The holder's timestamp is stale but its PID is alive. Nothing (not even a refresh) may be
    // needed: liveness, not age, decides whether the claim can be recovered.
    const lockPath = mutationLockPath(await tempDir())
    const first = await acquireMutationLock(lockPath, { now: () => 1_000_000, staleMs: 60_000 })
    assert.equal(first.ok, true)
    const body = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    body.at = 0
    await fsp.writeFile(lockPath, JSON.stringify(body))
    const second = await acquireMutationLock(lockPath, { now: () => 10_000_000, staleMs: 60_000 })
    assert.equal(second.ok, false, 'a paused live owner is still the owner')
    assert.equal(second.holder.pid, process.pid)
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, body.token, 'the claim was not replaced')
    assert.equal(await first.assertHeld(), true)
    await first.release()
    await assert.rejects(fsp.stat(lockPath), { code: 'ENOENT' })
  })

  test('a stale-takeover storm leaves exactly one current holder', async () => {
    // Dead-holder recovery used to be unlink-then-create: two contenders could both unlink the stale
    // lock and both create a new one. The claim must be atomic and the result fenced by a token.
    const lockPath = mutationLockPath(await tempDir())
    await fsp.writeFile(lockPath, JSON.stringify({ pid: 2 ** 22 + 777, at: Date.now(), token: 'stale-owner' }))
    const results = await Promise.all(Array.from({ length: 8 }, () => acquireMutationLock(lockPath)))
    const wins = results.filter((entry) => entry.ok === true)
    assert.equal(wins.length, 1, 'the recovery guard lets exactly one contender acquire the lock')
    assert.equal(await wins[0].assertHeld(), true)
    const body = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    assert.equal(body.token, wins[0].token)
    await assert.rejects(fsp.stat(mutationRecoveryGuardPath(lockPath, 'stale-owner')), { code: 'ENOENT' }, 'a successful recovery releases its guard')
    await wins[0].release()
  })

  test('a live recovery guard is never replaced, even when its timestamp is old', async () => {
    const lockPath = mutationLockPath(await tempDir())
    await fsp.writeFile(lockPath, JSON.stringify({ pid: 2 ** 22 + 999, at: Date.now(), token: 'dead-owner' }))
    const guardPath = mutationRecoveryGuardPath(lockPath, 'dead-owner')
    await fsp.writeFile(guardPath, JSON.stringify({ pid: process.ppid, at: 0, token: 'live-guard' }))
    const result = await acquireMutationLock(lockPath)
    assert.equal(result.ok, false)
    assert.equal(result.holder.pid, process.ppid)
    assert.equal(JSON.parse(await fsp.readFile(guardPath, 'utf8')).token, 'live-guard', 'the live guard is untouched')
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'dead-owner', 'the dead claim is untouched')
  })

  test('an interrupted recovery guard is a diagnosable IO_ERROR, not a guess', async () => {
    const lockPath = mutationLockPath(await tempDir())
    await fsp.writeFile(lockPath, JSON.stringify({ pid: 2 ** 22 + 1001, at: Date.now(), token: 'dead-owner-2' }))
    const guardPath = mutationRecoveryGuardPath(lockPath, 'dead-owner-2')
    await fsp.writeFile(guardPath, JSON.stringify({ pid: 2 ** 22 + 1002, at: Date.now(), token: 'crashed-guard' }))
    await assert.rejects(
      acquireMutationLock(lockPath),
      (error) => {
        assert.equal(error?.code, 'IO_ERROR')
        assert.ok(error.message.includes(guardPath), 'the error names the guard file to inspect')
        assert.equal(error.holderPid, 2 ** 22 + 1002)
        return true
      },
    )
    assert.equal(JSON.parse(await fsp.readFile(guardPath, 'utf8')).token, 'crashed-guard', 'the guard is left for an explicit decision')
  })

  test('assertHeld notices that another process replaced the lock', async () => {
    const lockPath = mutationLockPath(await tempDir())
    const lock = await acquireMutationLock(lockPath)
    assert.equal(lock.ok, true)
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now(), token: 'someone-else' }))
    assert.equal(await lock.assertHeld(), false)
    await lock.release()
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'someone-else')
  })

  test('a lock I/O failure is reported instead of silently vanishing', async () => {
    const root = await tempDir()
    const stateDir = path.join(root, 'state')
    // A regular file where the state directory should be: mkdir can never succeed.
    await fsp.writeFile(stateDir, 'not a directory')
    await assert.rejects(
      acquireMutationLock(mutationLockPath(stateDir)),
      (error) => {
        assert.equal(error?.code, 'IO_ERROR')
        assert.match(error.message, /lock/i)
        return true
      },
    )
  })
})

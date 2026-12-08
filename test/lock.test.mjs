import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { acquireMutationLock, mutationLockPath } from '../lib/lock.js'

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

  test('a live foreign holder blocks until the claim ages out', async () => {
    const lockPath = mutationLockPath(await tempDir())
    const at = 1_000_000
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at }))
    const fresh = await acquireMutationLock(lockPath, { now: () => at + 1000, staleMs: 60_000 })
    assert.equal(fresh.ok, false)
    assert.equal(fresh.holder.pid, process.ppid)
    const aged = await acquireMutationLock(lockPath, { now: () => at + 120_000, staleMs: 60_000 })
    assert.equal(aged.ok, true)
    await aged.release()
  })

  test('release never removes a lock that was taken over by someone else', async () => {
    const lockPath = mutationLockPath(await tempDir())
    const lock = await acquireMutationLock(lockPath)
    assert.equal(lock.ok, true)
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: 42 }))
    await lock.release()
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).pid, process.ppid)
  })

  test('refresh extends a long-lived holder without re-acquiring', async () => {
    // A destructive run can legitimately take longer than the stale bound. The holder must be able
    // to renew its lease; otherwise a second Host would take the lock over mid-operation.
    const lockPath = mutationLockPath(await tempDir())
    let time = 1_000_000
    const first = await acquireMutationLock(lockPath, { now: () => time, staleMs: 60_000 })
    assert.equal(first.ok, true)
    time += 50_000
    assert.equal(await first.refresh(), true)
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).at, time)
    const second = await acquireMutationLock(lockPath, { now: () => time + 20_000, staleMs: 60_000 })
    assert.equal(second.ok, false, 'the refreshed lease is still live')
    assert.equal(second.holder.at, time)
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
    assert.ok(wins.length >= 1, 'at least one contender acquires the lock')
    assert.equal(new Set(wins.map((entry) => entry.token)).size, wins.length, 'each acquisition carries a unique token')
    const held = []
    for (const win of wins) {
      if (await win.assertHeld()) held.push(win)
    }
    assert.equal(held.length, 1, 'only one contender may still hold the lock after the storm')
    const body = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    assert.equal(body.token, held[0].token)
    await held[0].release()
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

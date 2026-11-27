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
})

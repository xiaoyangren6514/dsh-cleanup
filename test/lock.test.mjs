import { test, describe, after } from 'node:test'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { acquireMutationLock, mutationLockPath, mutationRecoveryGuardPath, processStartIdentity } from '../lib/lock.js'

const TEMP_DIRS = []

async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-cleanup-lock-'))
  TEMP_DIRS.push(dir)
  return dir
}

after(async () => {
  await Promise.all(TEMP_DIRS.map((dir) => fsp.rm(dir, { recursive: true, force: true })))
})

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

  test('release keeps a same-pid lock whose token belongs to a newer owner', async () => {
    // Same-process stale takeover: a second acquisition replaces the claim while the old handle is
    // still around. Only the token can distinguish the two, so release must compare it rather than
    // trusting the pid (or the missing token of a replaced record).
    const lockPath = mutationLockPath(await tempDir())
    const lock = await acquireMutationLock(lockPath)
    assert.equal(lock.ok, true)
    const body = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    const takeover = { ...body, at: body.at + 1, token: 'newer-owner-token' }
    await fsp.writeFile(lockPath, JSON.stringify(takeover))
    assert.equal(await lock.assertHeld(), false)
    await lock.release()
    assert.deepEqual(JSON.parse(await fsp.readFile(lockPath, 'utf8')), takeover, 'the newer lock is untouched')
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

  test('the start identity of one process is stable across calls', async (t) => {
    const first = await processStartIdentity(process.pid)
    if (first === null) return t.skip('this platform cannot report a process start identity')
    assert.equal(await processStartIdentity(process.pid), first, 'the same process reports one identity')
    assert.equal(await processStartIdentity(process.pid), first, 'and keeps reporting it')
  })

  test('a claim records the start identity of its owner', async () => {
    const own = await processStartIdentity(process.pid)
    const lockPath = mutationLockPath(await tempDir())
    const lock = await acquireMutationLock(lockPath)
    assert.equal(lock.ok, true)
    const body = JSON.parse(await fsp.readFile(lockPath, 'utf8'))
    if (own === null) {
      assert.equal(body.startedAt, undefined, 'a platform without a start identity records none')
    } else {
      assert.equal(body.startedAt, own, 'the claim carries the owner identity')
    }
    await lock.release()
  })

  test('a claim whose pid was reused by an unrelated process is recoverable', async (t) => {
    const own = await processStartIdentity(process.pid)
    if (own === null) return t.skip('this platform cannot report a process start identity')
    const lockPath = mutationLockPath(await tempDir())
    // The recorded owner crashed and its pid now belongs to a different process, so the identity
    // written at claim time no longer matches the live one. That is proof of reuse, not of a
    // paused owner, so the claim may be recovered.
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'crashed-owner', startedAt: `${own}-reused` }))
    const lock = await acquireMutationLock(lockPath)
    assert.equal(lock.ok, true, 'a reused pid is not the recorded owner')
    await lock.release()
  })

  test('a claim whose pid and start identity both match is never taken over', async (t) => {
    const own = await processStartIdentity(process.pid)
    if (own === null) return t.skip('this platform cannot report a process start identity')
    const lockPath = mutationLockPath(await tempDir())
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: 0, token: 'real-owner', startedAt: own }))
    const result = await acquireMutationLock(lockPath, { now: () => 10_000_000, staleMs: 60_000 })
    assert.equal(result.ok, false, 'the real owner keeps its lock even when the timestamp is ancient')
    assert.equal(result.holder.pid, process.pid)
  })

  test('a legacy claim without a start identity keeps the live-owner rule', async () => {
    const lockPath = mutationLockPath(await tempDir())
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: 0, token: 'legacy-owner' }))
    const result = await acquireMutationLock(lockPath, { now: () => 10_000_000, staleMs: 60_000 })
    assert.equal(result.ok, false, 'without a recorded identity a live pid is still never taken over')
    assert.equal(result.holder.pid, process.ppid)
  })


  test('a second process is refused while the first still holds the lock', async () => {
    // Same-process contention is covered above; this proves the exclusion across real processes,
    // which is the whole point of the file lock.
    const lockPath = mutationLockPath(await tempDir())
    const moduleUrl = new URL('../lib/lock.js', import.meta.url).href
    const script = [
      `import { acquireMutationLock } from ${JSON.stringify(moduleUrl)}`,
      'const [target, holdMs] = process.argv.slice(1)',
      'const result = await acquireMutationLock(target)',
      "if (!result.ok) { process.stdout.write('BUSY\\n'); process.exit(0) }",
      "process.stdout.write('ACQUIRED\\n')",
      'await new Promise((resolve) => setTimeout(resolve, Number(holdMs) || 0))',
      'await result.release()',
      "process.stdout.write('RELEASED\\n')",
    ].join('\n')
    const start = (holdMs) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, lockPath, String(holdMs)])
      const out = { text: '', done: new Promise((resolve) => child.on('close', resolve)) }
      child.stdout.on('data', (chunk) => { out.text += String(chunk) })
      return out
    }
    const holder = start(1500)
    const deadline = Date.now() + 8000
    while (!holder.text.includes('ACQUIRED')) {
      if (Date.now() > deadline) throw new Error(`the first process never acquired the lock: ${holder.text}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const second = start(0)
    await second.done
    assert.match(second.text, /BUSY/, `a second process must be refused, got: ${second.text}`)
    await holder.done
    assert.match(holder.text, /RELEASED/, 'the first process released the lock')
    await assert.rejects(fsp.stat(lockPath), { code: 'ENOENT' }, 'no lock file is left behind')
  })

})

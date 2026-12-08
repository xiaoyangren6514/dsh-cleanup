/**
 * Cross-process mutation lock for dsh-cleanup (backlog 2.7).
 *
 * The engine's in-process promise chain serializes destructive work inside one Host, but two Host
 * processes sharing one `$DSH_HOME` could still race a delete against a restore or an empty-trash.
 *
 * The protocol has three rules:
 * 1. A lock is created atomically from a fully written record (`{ pid, at, token }`) by hard-linking
 *    the temp file to the lock name. No reader can observe a half-written claim.
 * 2. A claim held by a live PID is never taken over, no matter how old its timestamp is. A paused
 *    process (debugger, suspended laptop, SIGSTOP) is still the owner; only a definitively dead owner
 *    is recoverable. Age is only used for a corrupt lock whose owner PID is unreadable.
 * 3. Recovering a dead owner is serialized by an atomic recovery guard named after that owner's
 *    unique token (or the old protocol's device/inode identity). Every contender tries to create the
 *    same guard; only one succeeds, and the holder re-verifies the exact dead owner before removing
 *    it. A live guard is never replaced. An interrupted guard (its owner died) is reported as a
 *    diagnosable IO_ERROR instead of being guessed away: removing it is a manual, explicit action.
 *
 * Reads never take it. A lock that cannot be created, read or recovered is an I/O failure and is
 * reported as such: silently falling back to in-process serialization would let a second Host race a
 * delete.
 *
 * @module dsh-cleanup/lib/lock
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFile as execFileCallback } from 'node:child_process'
import { link, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)

/** Age bound for a lock whose owner PID cannot be read at all (legacy/corrupt claim). */
export const MUTATION_LOCK_STALE_MS = 5 * 60 * 1000

/**
 * Lock file path for one plugin state directory (`<DSH_HOME>/cleanup`).
 * @param {string} stateDirectory - plugin state directory.
 * @returns {string} lock path.
 */
export function mutationLockPath(stateDirectory) {
  return path.join(stateDirectory, 'mutation.lock')
}

/**
 * Recovery guard name for one dead owner. Keying the guard by the owner's token (or by the legacy
 * device/inode identity) means unrelated recovery attempts never collide, and an interrupted guard
 * can only ever block the one dead claim it was recovering.
 * @param {string} lockPath - mutation lock path.
 * @param {string} ownerKey - owner token or legacy identity.
 * @returns {string} guard path.
 */
export function mutationRecoveryGuardPath(lockPath, ownerKey) {
  const raw = String(ownerKey)
  const safe = /^[A-Za-z0-9._-]{1,120}$/u.test(raw) ? raw : createHash('sha256').update(raw).digest('hex')
  return `${lockPath}.recover-${safe}`
}

/** @param {unknown} value @returns {number | null} */
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Build the structured error every unusable lock operation is reported with.
 * @param {string} action - phrase such as "be created".
 * @param {string} target - lock/guard path being operated on.
 * @param {unknown} cause - underlying fs error.
 * @returns {Error & { code: 'IO_ERROR' }}
 */
function lockIoError(action, target, cause) {
  const reason = cause instanceof Error ? cause.message : String(cause)
  const error = new Error(`The cleanup lock at "${target}" could not ${action}: ${reason}`)
  error.name = 'LockIoError'
  error.code = 'IO_ERROR'
  error.cause = cause
  return error
}

/**
 * Read a lock/guard record and its file identity from ONE open handle, so the parsed owner and the
 * device/inode used to verify a recovery always describe the same directory entry.
 * @param {string} targetPath - lock or guard path.
 * @returns {Promise<{ exists: false } | { exists: true, pid: number | null, at: number | null, token: string | null, mtimeMs: number, dev: number | null, ino: number | null }>}
 */
async function readRecord(targetPath) {
  let handle
  try {
    handle = await open(targetPath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    throw lockIoError('be read', targetPath, error)
  }
  try {
    const info = await handle.stat()
    let text = ''
    try {
      text = await handle.readFile('utf8')
    } catch (error) {
      throw lockIoError('be read', targetPath, error)
    }
    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch {
      /* empty or corrupt body: only an unreadable owner falls back to age */
    }
    return {
      exists: true,
      pid: Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null,
      at: typeof parsed?.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : null,
      token: typeof parsed?.token === 'string' && parsed.token !== '' ? parsed.token : null,
      startedAt: typeof parsed?.startedAt === 'string' && parsed.startedAt !== '' ? parsed.startedAt : null,
      mtimeMs: info.mtimeMs,
      dev: numberOrNull(info.dev),
      ino: numberOrNull(info.ino),
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Whether a PID is currently alive. EPERM means alive under another user; only ESRCH is "dead".
 * @param {number} pid - process id.
 * @returns {boolean}
 */
function pidIsAlive(pid) {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

/**
 * Identity of the process currently holding `pid`, used to tell a real owner from a pid that an
 * unrelated process reused after a crash. Returns `null` when the platform cannot answer cheaply,
 * which keeps the fail-safe rule (a live pid is never taken over) intact.
 * @param {number} pid - process id.
 * @returns {Promise<string | null>} OS-reported start identity, or null when unknown.
 */
export async function processStartIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
      // `pid (comm) state ...`: comm may contain spaces and parentheses, so split after the last `)`.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      // Field 22 of /proc/<pid>/stat is starttime (clock ticks since boot); fields[0] is field 3.
      const startTicks = fields[19]
      return typeof startTicks === 'string' && startTicks !== '' ? `linux:${startTicks}` : null
    } catch {
      return null
    }
  }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 2000 })
      const value = String(stdout).trim()
      return value === '' ? null : `darwin:${value}`
    } catch {
      return null
    }
  }
  // Windows and anything else: no cheap and reliable start time, so stay fail-safe.
  return null
}

/**
 * Whether an observed claim may be recovered. A live owner can never be recovered by age. Only a
 * definitively dead PID, a PID proven to have been reused by another process, or an unreadable
 * owner older than the stale bound qualifies.
 * @param {{ pid: number | null, at: number | null, mtimeMs: number, startedAt: string | null }} observed - inspected record.
 * @param {number} nowMs - current epoch ms.
 * @param {number} staleMs - age bound for an unreadable owner only.
 * @returns {Promise<boolean>}
 */
async function mayRecover(observed, nowMs, staleMs) {
  if (observed.pid !== null) {
    if (!pidIsAlive(observed.pid)) return true
    // The pid is alive, but it may belong to an unrelated process that reused the number after the
    // real owner crashed. A recorded start identity that no longer matches proves exactly that.
    // No recorded identity, or a platform that cannot report one, stays fail-safe.
    if (typeof observed.startedAt === 'string' && observed.startedAt !== '') {
      const current = await processStartIdentity(observed.pid)
      if (current !== null && current !== observed.startedAt) return true
    }
    return false
  }
  const reference = observed.at ?? observed.mtimeMs
  return Number.isFinite(reference) && nowMs - reference > staleMs
}

/**
 * Stable key for the dead owner's recovery guard. The token is unique per acquisition; locks written
 * before tokens existed fall back to the file identity the old protocol used.
 * @param {{ token: string | null, dev: number | null, ino: number | null, mtimeMs: number }} observed - dead claim.
 * @returns {string}
 */
function recoveryKey(observed) {
  if (observed.token !== null) return observed.token
  if (observed.dev !== null && observed.ino !== null) return `id-${observed.dev}-${observed.ino}`
  return `mtime-${Math.floor(observed.mtimeMs)}`
}

/**
 * @param {string} lockPath - lock path.
 * @param {{ pid: number, at: number, token: string }} owner - our owner record.
 * @returns {{ ok: true, token: string, holder: { pid: number | null, at: number | null }, readonly lost: boolean, assertHeld: () => Promise<boolean>, release: () => Promise<void> }}
 */
function createLockHandle(lockPath, owner) {
  let released = false
  let lost = false
  const holder = { pid: owner.pid, at: owner.at }
  return {
    ok: true,
    token: owner.token,
    holder,
    get lost() {
      return lost
    },
    /**
     * Prove this handle still owns the lock file (its fencing token is current).
     * @returns {Promise<boolean>}
     */
    async assertHeld() {
      if (released) {
        lost = true
        return false
      }
      const current = await readRecord(lockPath)
      const held = current.exists && current.token === owner.token && current.pid === owner.pid
      if (!held) lost = true
      return held
    },
    /**
     * Remove the lock when it is still ours. A foreign/replaced file is left in place.
     * @returns {Promise<void>}
     */
    async release() {
      if (released) return
      released = true
      let current
      try {
        current = await readRecord(lockPath)
      } catch {
        return
      }
      if (!current.exists) return
      // Files written by an older build have no token: compare the original owner record instead.
      const ours = current.token !== null
        ? current.token === owner.token && current.pid === owner.pid
        : current.pid === owner.pid && current.at === owner.at
      if (!ours) return
      try {
        await unlink(lockPath)
      } catch {
        /* a lease that outlives its owner is reclaimed by the dead-owner path later */
      }
    },
  }
}

/**
 * Serialize recovery of one dead claim behind an atomic guard named after that claim's owner.
 *
 * The first contender to hard-link its prepared guard wins; every other contender observes the guard
 * and backs off. A live guard is never removed or replaced. A guard whose owner died is reported as
 * an IO_ERROR naming the file to inspect, because guessing that the interrupted recovery is over is
 * exactly the kind of takeover this protocol exists to prevent.
 *
 * @param {string} lockPath - mutation lock path.
 * @param {{ token: string | null, dev: number | null, ino: number | null, mtimeMs: number }} observed - dead claim.
 * @param {() => number} now - clock.
 * @returns {Promise<{ ok: true, path: string, release: () => Promise<void> } | { ok: false, holder: { pid: number | null, at: number | null }, path: string }>}
 * @throws {Error & { code: 'IO_ERROR' }} when the guard cannot be created or its owner died mid-recovery.
 */
async function acquireRecoveryGuard(lockPath, observed, now) {
  const guardPath = mutationRecoveryGuardPath(lockPath, recoveryKey(observed))
  const owner = { pid: process.pid, at: now(), token: randomUUID() }
  const startedAt = await processStartIdentity(process.pid)
  if (startedAt !== null) owner.startedAt = startedAt
  const tempPath = `${guardPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, JSON.stringify(owner), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    throw lockIoError('be prepared', guardPath, error)
  }
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await link(tempPath, guardPath)
        let released = false
        return {
          ok: true,
          path: guardPath,
          release: async () => {
            if (released) return
            released = true
            try {
              const current = await readRecord(guardPath)
              if (!current.exists || current.token !== owner.token) return
              await unlink(guardPath)
            } catch {
              /* best effort: an orphaned guard only blocks the one dead claim it names */
            }
          },
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw lockIoError('be created', guardPath, error)
      }
      const current = await readRecord(guardPath)
      if (!current.exists) continue
      if (current.pid !== null && pidIsAlive(current.pid)) {
        return { ok: false, holder: { pid: current.pid, at: current.at }, path: guardPath }
      }
      // The guard's owner is definitively dead, so its holder crashed in the tiny recovery window.
      // Removing its file without a compare-and-delete primitive could delete a newer live guard, so
      // this is a diagnosable refusal instead. The guard is keyed by the dead owner's token, so it
      // blocks only that one claim; every other lock keeps working.
      const error = new Error(
        `A cleanup-lock recovery guard at "${guardPath}" was left by a process that is no longer running`
        + `${current.pid === null ? '' : ` (pid ${current.pid})`}. Confirm no cleanup is running, remove that guard file, and retry.`,
      )
      error.name = 'LockRecoveryGuardError'
      error.code = 'IO_ERROR'
      error.guardPath = guardPath
      error.holderPid = current.pid
      error.heldSince = current.at
      throw error
    }
    return { ok: false, holder: { pid: null, at: null }, path: guardPath }
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

/**
 * Try to acquire the mutation lock once (no waiting: conflicts answer BUSY).
 *
 * @param {string} lockPath - lock path.
 * @param {{ now?: () => number, staleMs?: number }} [options] - `staleMs` applies only to a claim
 *   whose owner PID is unreadable; a live PID is never taken over.
 * @returns {Promise<{ ok: true, token: string, holder: { pid: number | null, at: number | null }, readonly lost: boolean, assertHeld: () => Promise<boolean>, release: () => Promise<void> } | { ok: false, holder: { pid: number | null, at: number | null }, recovery?: true }>}
 * @throws {Error & { code: 'IO_ERROR' }} when the lock/guard cannot be created, read or recovered.
 */
export async function acquireMutationLock(lockPath, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const staleMs = typeof options.staleMs === 'number' ? options.staleMs : MUTATION_LOCK_STALE_MS
  try {
    await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  } catch (error) {
    throw lockIoError('be acquired', lockPath, error)
  }
  const owner = { pid: process.pid, at: now(), token: randomUUID() }
  const startedAt = await processStartIdentity(process.pid)
  if (startedAt !== null) owner.startedAt = startedAt
  const tempPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`
  let holder = { pid: null, at: null }
  try {
    try {
      await writeFile(tempPath, JSON.stringify(owner), { mode: 0o600, flag: 'wx' })
    } catch (error) {
      throw lockIoError('be prepared', lockPath, error)
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      let linked = false
      try {
        await link(tempPath, lockPath)
        linked = true
      } catch (error) {
        // EEXIST is the ordinary "someone owns it" answer; every other failure is a real I/O
        // refusal, never a silent downgrade to a weaker lock.
        if (error?.code !== 'EEXIST') throw lockIoError('be created', lockPath, error)
      }
      if (linked) {
        const created = await readRecord(lockPath)
        if (created.exists && created.token === owner.token) return createLockHandle(lockPath, owner)
        // The freshly linked name was replaced before verification. Leave the other owner alone and
        // retry against the current claim.
        continue
      }
      const observed = await readRecord(lockPath)
      if (!observed.exists) continue
      holder = { pid: observed.pid, at: observed.at }
      if (!(await mayRecover(observed, now(), staleMs))) return { ok: false, holder }
      const guard = await acquireRecoveryGuard(lockPath, observed, now)
      if (!guard.ok) return { ok: false, holder: guard.holder, recovery: true }
      try {
        const current = await readRecord(lockPath)
        if (!current.exists) continue
        // Only the exact claim this guard was named for may be removed: a fresh owner that replaced
        // it in the meantime (different token/inode) is left untouched and observed on the next loop.
        const sameOwner = current.pid === observed.pid
          && current.token === observed.token
          && current.dev === observed.dev
          && current.ino === observed.ino
        if (!sameOwner) continue
        if (!(await mayRecover(current, now(), staleMs))) continue
        try {
          await unlink(lockPath)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw lockIoError('be recovered', lockPath, error)
        }
      } finally {
        await guard.release()
      }
      // The dead claim is gone; the next iteration competes to create a fresh one. If another Host
      // wins that race first, this loop observes its live PID and answers BUSY.
    }
    return { ok: false, holder }
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

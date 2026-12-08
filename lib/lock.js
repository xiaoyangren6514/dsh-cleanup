/**
 * Cross-process mutation lock for dsh-cleanup (backlog 2.7).
 *
 * The engine's in-process promise chain serializes destructive work inside one Host, but two Host
 * processes sharing one `$DSH_HOME` could still race a delete against a restore or an empty-trash.
 * This lock uses one atomic hard-link create holding `{ pid, at, token }`; a stale claim (dead pid,
 * or no refresh within the bound) is reclaimed by an atomic rename before a new claim is created.
 *
 * Two properties matter for destructive work:
 * - A live holder can renew its lease while a long operation runs (`refresh`), so a legitimate
 *   multi-minute deletion is never mistaken for a wedged process and taken over.
 * - Every acquisition has a unique fencing token, and `assertHeld` re-reads it. A takeover race can
 *   at worst produce a short overlap; the losing side notices at the next mutation boundary instead
 *   of continuing to delete with the same authority.
 *
 * Reads never take it. A lock that cannot be created or inspected is an I/O failure and is reported
 * as such: silently falling back to in-process serialization would let a second Host race a delete.
 *
 * @module dsh-cleanup/lib/lock
 */
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** A mutation lock older than this, held by a non-live or unknown owner, is taken over. */
export const MUTATION_LOCK_STALE_MS = 5 * 60 * 1000

/** How often a holder renews its lease while a destructive operation is running. */
export const MUTATION_LOCK_HEARTBEAT_MS = Math.max(1000, Math.floor(MUTATION_LOCK_STALE_MS / 3))

/**
 * Lock file path for one plugin state directory (`<DSH_HOME>/cleanup`).
 * @param {string} stateDirectory - plugin state directory.
 * @returns {string} lock path.
 */
export function mutationLockPath(stateDirectory) {
  return path.join(stateDirectory, 'mutation.lock')
}

/** @param {unknown} value @returns {number | null} */
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Build the structured error every unusable lock operation is reported with.
 * @param {string} action - phrase such as "be created".
 * @param {string} lockPath - lock file being operated on.
 * @param {unknown} cause - underlying fs error.
 * @returns {Error & { code: 'IO_ERROR' }}
 */
function lockIoError(action, lockPath, cause) {
  const reason = cause instanceof Error ? cause.message : String(cause)
  const error = new Error(`The cleanup lock at "${lockPath}" could not ${action}: ${reason}`)
  error.name = 'LockIoError'
  error.code = 'IO_ERROR'
  error.cause = cause
  return error
}

/**
 * Read the lock and its file identity from ONE open handle, so the parsed owner and the device/inode
 * used to claim a stale lock always describe the same directory entry.
 * @param {string} lockPath - lock path.
 * @returns {Promise<{ exists: false } | { exists: true, pid: number | null, at: number | null, token: string | null, mtimeMs: number, dev: number | null, ino: number | null }>}
 */
async function readLockFile(lockPath) {
  let handle
  try {
    handle = await open(lockPath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    throw lockIoError('be read', lockPath, error)
  }
  try {
    const info = await handle.stat()
    let text = ''
    try {
      text = await handle.readFile('utf8')
    } catch (error) {
      throw lockIoError('be read', lockPath, error)
    }
    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch {
      /* empty or corrupt body: the mtime ages it out below */
    }
    return {
      exists: true,
      pid: Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null,
      at: typeof parsed?.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : null,
      token: typeof parsed?.token === 'string' && parsed.token !== '' ? parsed.token : null,
      mtimeMs: info.mtimeMs,
      dev: numberOrNull(info.dev),
      ino: numberOrNull(info.ino),
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Whether a pid is confirmed dead (ESRCH). EPERM means alive under another user.
 * @param {number} pid - process id.
 * @returns {boolean}
 */
function pidDead(pid) {
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

/**
 * Decide whether an existing lock may be taken over.
 *
 * A confirmed live foreign owner keeps the lock while its lease is younger than the bound. A holder
 * that is genuinely still working renews `at`; an owner that is alive but wedged (a stopped process,
 * a recycled pid) goes stale after the bound, exactly like the previous protocol.
 * @param {{ pid: number | null, at: number | null, mtimeMs: number }} observed - inspected lock.
 * @param {number} nowMs - current epoch ms.
 * @param {number} staleMs - age bound.
 * @returns {boolean}
 */
function lockIsStale(observed, nowMs, staleMs) {
  if (observed.pid !== null && pidDead(observed.pid)) return true
  const reference = observed.at ?? observed.mtimeMs
  return Number.isFinite(reference) && nowMs - reference > staleMs
}

/**
 * Remove the lock only when it still carries our token. Used by the rare "our fresh claim was
 * replaced between creation and verification" path; it never touches another owner's file.
 * @param {string} lockPath - lock path.
 * @param {string} token - fencing token.
 * @returns {Promise<void>}
 */
async function removeIfToken(lockPath, token) {
  try {
    const current = await readLockFile(lockPath)
    if (!current.exists || current.token !== token) return
    await unlink(lockPath)
  } catch {
    /* best effort: the caller retries with a fresh inspection */
  }
}

/**
 * @param {string} lockPath - lock path.
 * @param {{ pid: number, at: number, token: string }} token - our owner record.
 * @param {() => number} now - clock.
 * @returns {{ ok: true, token: string, holder: { pid: number | null, at: number | null }, readonly lost: boolean, refresh: () => Promise<boolean>, assertHeld: () => Promise<boolean>, release: () => Promise<void> }}
 */
function createHandle(lockPath, token, now) {
  let released = false
  let lost = false
  const holder = { pid: token.pid, at: token.at }
  return {
    ok: true,
    token: token.token,
    holder,
    get lost() {
      return lost
    },
    /**
     * Renew the lease. Returns false when another owner's token is in the file; throws an
     * `IO_ERROR`-coded error when the lock cannot be read or rewritten.
     * @returns {Promise<boolean>}
     */
    async refresh() {
      if (released) {
        lost = true
        return false
      }
      const current = await readLockFile(lockPath)
      if (!current.exists || current.token !== token.token || current.pid !== token.pid) {
        lost = true
        return false
      }
      const nextAt = now()
      try {
        await writeFile(lockPath, JSON.stringify({ ...token, at: nextAt }), { mode: 0o600 })
      } catch (error) {
        throw lockIoError('be refreshed', lockPath, error)
      }
      token.at = nextAt
      holder.at = nextAt
      return true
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
      const current = await readLockFile(lockPath)
      const held = current.exists && current.token === token.token && current.pid === token.pid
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
        current = await readLockFile(lockPath)
      } catch {
        return
      }
      if (!current.exists) return
      // Files written by an older build have no token: compare the original owner record instead.
      const ours = current.token !== null
        ? current.token === token.token && current.pid === token.pid
        : current.pid === token.pid && current.at === token.at
      if (!ours) return
      try {
        await unlink(lockPath)
      } catch {
        /* a lease that outlives its owner goes stale and is reclaimed by the next taker */
      }
    },
  }
}

/**
 * Try to acquire the mutation lock once (no waiting: conflicts answer BUSY).
 *
 * Creation is an atomic hard link of a fully written temp file, so no reader can observe a
 * half-written claim. Reclaiming a stale claim renames the exact inspected file aside first and
 * verifies its device/inode: a fresh claim that appeared in the meantime is put back rather than
 * silently discarded. The returned handle carries a fencing token for `assertHeld`.
 *
 * @param {string} lockPath - lock path.
 * @param {{ now?: () => number, staleMs?: number }} [options]
 * @returns {Promise<{ ok: true, token: string, holder: { pid: number | null, at: number | null }, readonly lost: boolean, refresh: () => Promise<boolean>, assertHeld: () => Promise<boolean>, release: () => Promise<void> } | { ok: false, holder: { pid: number | null, at: number | null } }>}
 * @throws {Error & { code: 'IO_ERROR' }} when the lock cannot be created, read or reclaimed.
 */
export async function acquireMutationLock(lockPath, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const staleMs = typeof options.staleMs === 'number' ? options.staleMs : MUTATION_LOCK_STALE_MS
  try {
    await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  } catch (error) {
    throw lockIoError('be acquired', lockPath, error)
  }
  const token = { pid: process.pid, at: now(), token: randomUUID() }
  const tempPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`
  let holder = { pid: null, at: null }
  try {
    try {
      await writeFile(tempPath, JSON.stringify(token), { mode: 0o600, flag: 'wx' })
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
        const created = await readLockFile(lockPath)
        if (created.exists && created.token === token.token) return createHandle(lockPath, token, now)
        // Our claim was replaced between creation and verification. Drop only our own token and
        // retry against whatever is there now.
        await removeIfToken(lockPath, token.token)
        continue
      }
      const observed = await readLockFile(lockPath)
      if (!observed.exists) continue
      holder = { pid: observed.pid, at: observed.at }
      if (!lockIsStale(observed, now(), staleMs)) return { ok: false, holder }
      const quarantine = `${lockPath}.stale.${process.pid}.${randomUUID()}`
      let moved
      try {
        await rename(lockPath, quarantine)
        moved = await lstat(quarantine)
      } catch (error) {
        // Vanished between inspection and rename: another contender is already reclaiming it.
        if (error?.code === 'ENOENT') continue
        throw lockIoError('be reclaimed', lockPath, error)
      }
      const claimedStale = observed.ino !== null
        && typeof moved.ino === 'number'
        && moved.ino === observed.ino
        && (observed.dev === null || moved.dev === observed.dev)
      if (!claimedStale) {
        // We raced a fresh owner: restore its lock byte-for-byte without overwriting anything.
        try {
          await link(quarantine, lockPath)
        } catch (error) {
          if (error?.code !== 'EEXIST') throw lockIoError('be restored', lockPath, error)
        }
        await unlink(quarantine).catch(() => {})
        continue
      }
      // The inspected stale claim is gone; the next loop iteration creates our own claim.
      await unlink(quarantine).catch(() => {})
    }
    return { ok: false, holder }
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

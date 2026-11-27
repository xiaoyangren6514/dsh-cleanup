/**
 * Cross-process mutation lock for dsh-cleanup (backlog 2.7).
 *
 * The engine's in-process promise chain serializes destructive work inside one Host, but two Host
 * processes sharing one `$DSH_HOME` could still race a delete against a restore or an empty-trash.
 * This lock uses the same protocol as the deferred queue lock: an atomic `wx` create holding
 * `{ pid, at }`, takeover when the recorded pid is dead, or when the claim is older than the stale
 * bound and carries no usable live pid. Reads never take it.
 *
 * @module dsh-cleanup/lib/lock
 */
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

/** A mutation lock older than this, held by a non-live or unknown owner, is taken over. */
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
 * @param {string} lockPath - lock path.
 * @param {number} nowMs - current epoch ms.
 * @param {number} staleMs - age bound.
 * @returns {Promise<{ stale: boolean, holder: { pid: number | null, at: number | null } }>}
 */
async function inspectLock(lockPath, nowMs, staleMs) {
  let text = ''
  let mtimeMs = null
  try {
    text = await readFile(lockPath, 'utf8')
    mtimeMs = (await stat(lockPath)).mtimeMs
  } catch (error) {
    // Vanished between our create attempt and this read: the caller simply retries.
    if (error?.code === 'ENOENT') return { stale: true, holder: { pid: null, at: null }, gone: true }
    return { stale: false, holder: { pid: null, at: null } }
  }
  let pid = null
  let at = null
  try {
    const parsed = JSON.parse(text)
    pid = Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null
    at = typeof parsed?.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : null
  } catch {
    /* empty or corrupt body: aged out by mtime below */
  }
  const holder = { pid, at }
  if (pid !== null && pidDead(pid)) return { stale: true, holder }
  const reference = at ?? mtimeMs
  const aged = reference !== null && nowMs - reference > staleMs
  // A confirmed live foreign owner keeps the lock only within the age bound; a mutation lock is held
  // for one request, so an older claim is a wedged or recycled pid.
  return { stale: aged, holder }
}

/**
 * Try to acquire the mutation lock once (no waiting: conflicts answer BUSY).
 * @param {string} lockPath - lock path.
 * @param {{ now?: () => number, staleMs?: number }} [options]
 * @returns {Promise<{ ok: true, release: () => Promise<void> } | { ok: false, holder: { pid: number | null, at: number | null } }>}
 */
export async function acquireMutationLock(lockPath, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const staleMs = typeof options.staleMs === 'number' ? options.staleMs : MUTATION_LOCK_STALE_MS
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  let holder = { pid: null, at: null }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let handle
    try {
      handle = await open(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const inspected = await inspectLock(lockPath, now(), staleMs)
      holder = inspected.holder
      if (!inspected.stale) return { ok: false, holder }
      if (!inspected.gone) {
        try {
          await unlink(lockPath)
        } catch {
          /* another process took it over first */
        }
      }
      continue
    }
    const token = { pid: process.pid, at: now() }
    try {
      await handle.writeFile(JSON.stringify(token))
    } finally {
      await handle.close()
    }
    let released = false
    return {
      ok: true,
      release: async () => {
        if (released) return
        released = true
        // Only remove the lock if it is still ours (a stale takeover may have replaced it).
        try {
          const parsed = JSON.parse(await readFile(lockPath, 'utf8'))
          if (parsed?.pid !== token.pid || parsed?.at !== token.at) return
        } catch {
          return
        }
        try {
          await unlink(lockPath)
        } catch {
          /* best effort */
        }
      },
    }
  }
  return { ok: false, holder }
}

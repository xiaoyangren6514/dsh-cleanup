/**
 * dsh-cleanup Host domain engine.
 *
 * One factory, one safety story: resolve only registry-owned targets, plan behind a review step,
 * re-check the whole world at admission, then move (or, explicitly, permanently delete) one item
 * at a time without ever rolling a success back into a lie.
 *
 * Everything that mutates the file system goes through `deps.fsOps` (defaults to
 * `node:fs/promises`) and every wall-clock decision goes through `deps.now` so the whole engine is
 * drivable from tests with a real temporary directory. `node:path` string logic is used directly:
 * it has no reason to be faked.
 *
 * Wire codes and payload shapes are frozen by SPEC.md §4-§6. This module returns the HTTP envelope
 * body (`{ ok: true, ...payload }` / `{ ok: false, error }`); `index.js` owns HTTP status codes.
 *
 * @module dsh-cleanup/lib/engine
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import * as nodeFs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { auditFilePath, createAuditLog } from './audit.js'
import {
  DEFERRED_CLAIM_STALE_MS,
  DEFERRED_EMPTY_LOCK_GRACE_MS,
  DEFERRED_MAX_ENTRIES,
  DEFERRED_RETAINED_MAX,
  acquireDeferredLock,
  breakDeadLock,
  deferredFilePath,
  deferredRunClaimPath,
  deferredRunClaimIsLive,
  projectRetainedEntry,
  projectDeferredEntry,
  readDeferred,
  readDeferredStrict,
  targetSetKey,
  writeDeferred,
} from './deferred.js'
import {
  SETTING_FIELDS,
  mergeSettings,
  readSettingsOverrides,
  settingsFilePath,
  settingsFromConfig,
  validateSettingsPatch,
  writeSettingsOverrides,
} from './settings.js'
import { openDirectory, openSupported } from './open.js'
import {
  PATH_CODES,
  canonicalizeDirectory,
  classifyTargetPath,
  dshHome,
  isInside,
  lastSegment,
  pathDepth,
  resolveTrashRoot,
  samePath,
  sessionDirectoryFromLocation,
  trashEntryId,
  STATE_ROOT_CODE,
  validateStateRoot,
} from './paths.js'
import { createUsageReader } from './usage.js'
import { acquireMutationLock, mutationLockPath } from './lock.js'

/** Maximum targets one plan (or queued entry) may name; bounds per-request work (SPEC §4.3). */
const MAX_PLAN_TARGETS = 64

/** Maximum ids (workspaces + sessions) one measure request may name (backlog 2.2). */
const MAX_MEASURE_IDS = 500

/** Maximum session ids one usage request may name (SPEC §4.10). */
const MAX_USAGE_SESSION_IDS = 200

/** Open-route ids are single path segments; anything longer is refused as malformed (SPEC §4.11). */
const MAX_OPEN_ID_LENGTH = 200

/** How long an opted-in inventory snapshot may be reused (backlog 2.3). */
const INVENTORY_CACHE_MS = 3000
/** Maximum trash entries one listing enumerates; beyond it the listing reports `truncated` (backlog 2.3). */
const TRASH_LIST_CAP = 2000
/** Maximum page size one `trash.list` query may request. */
const TRASH_LIST_PAGE_MAX = 2000
/** Sort orders `trash.list` accepts (SPEC §4.5). */
const TRASH_LIST_SORTS = Object.freeze(['newest', 'oldest', 'largest', 'title'])
/** Longest free-text `trash.list` query accepted; longer input is a malformed request. */
const TRASH_LIST_QUERY_MAX = 200
/**
 * Tombstone name used while one trash entry's payload is being removed. Renaming `payload/` before
 * deleting it makes an interrupted purge unambiguous: the entry has no `payload/`, so the list and
 * restore cannot mistake a half-deleted tree for a complete, restorable one.
 */
const TRASH_PURGE_TOMBSTONE = 'payload.purging'
const TRASH_PURGE_MARKER = '.dsh-cleanup-purging'
/** Upper bound on structured restore warnings returned for one entry. */
const MAX_RESTORE_WARNINGS = 20
/** Upper bound on member sessions one workspace restore tries to attach. */
const MAX_RESTORE_MEMBERS = 1000
/** Upper bound on workspace ids recorded in one restore-state snapshot. */
const MAX_RESTORE_WORKSPACE_ORDER = 500

/** Stored-session list cap for one inventory response (SPEC §4.1 `truncated`). */
const SESSION_LIST_CAP = 2000
/** A target larger than this is worth a non-blocking warning. */
const LARGE_TARGET_BYTES = 1024 ** 3
/** Hard depth ceiling for read-only walks; deeper trees are reported truncated. */
const MAX_WALK_DEPTH = 128
/** Hard depth ceiling for destructive walks; deeper trees are refused, never half-deleted. */
const MAX_DELETE_DEPTH = 128
/** Parent-chain ceiling while collecting subagent descendants or inheriting workspace membership. */
const MAX_DESCENDANT_CHAIN = 128
/** Trash metadata layout version written by this build (v2 adds the restore-state snapshot). */
const TRASH_META_VERSION = 2
/** Oldest metadata layout this build still reads: 0.6.2 and earlier wrote version 1. */
const TRASH_META_MIN_VERSION = 1
/**
 * Sessions one write-lease probe chunk verifies before checking cancellation and the budget again.
 * The whole inside-session set is still probed, chunk by chunk, so a workspace with dozens of
 * historical sessions remains deletable without ever leaving a tail unverified.
 */
const WORKSPACE_PROBE_CHUNK = 32
/** How many sibling spellings a "restore as a copy" may try before giving up. */
const MAX_RESTORE_SIBLING_ATTEMPTS = 32
/**
 * Ownership marker every plugin-created trash entry carries. A directory under the configured
 * trash root is only listed, restored, or purged when it carries this marker (or, for entries
 * written by 0.3.0, a strictly shaped `meta.json`). Without it, pointing `trashRoot` at an existing
 * data directory would let "empty the trash" recursively delete unrelated directories.
 */
const TRASH_ENTRY_MARKER = '.dsh-cleanup-entry'
/** Trash entry ids are single path segments; anything longer is refused. */
const MAX_TRASH_ID_LENGTH = 200
/** How many random id attempts one trash entry creation may use before giving up. */
const TRASH_ID_ATTEMPTS = 8
/** Ceiling for finding an existing ancestor of the trash root during the st_dev probe. */
const MAX_DEVICE_PROBE_DEPTH = 64
/**
 * Ceiling on how many session logs one plan may sweep in (explicit targets included). A workspace
 * `includeSessions` deletion over a huge history is bounded so a single reviewed operation cannot
 * run for an unbounded time; the user deletes sessions in batches first, then the directory.
 */
const MAX_PLAN_SESSION_ITEMS = 1000

/** Filesystem operations the engine depends on; any subset may be overridden through `deps.fsOps`. */
const FS_METHODS = Object.freeze([
  'lstat',
  'stat',
  'realpath',
  'readdir',
  'rename',
  'mkdir',
  'rmdir',
  'unlink',
  'readFile',
  'writeFile',
])

/** Envelope helpers. Pure JSON only: never put `undefined` on the wire. */
function ok(payload) {
  return { ok: true, ...payload }
}

/**
 * Build a failure envelope.
 * @param {string} code - stable wire code from SPEC §4.6.
 * @param {string} message - English, model/log-facing explanation.
 * @param {Record<string, unknown>} [details] - optional structured context.
 * @returns {{ ok: false, error: { code: string, message: string, details?: object } }}
 */
function fail(code, message, details) {
  const error = { code, message }
  if (details !== undefined && details !== null) error.details = details
  return { ok: false, error }
}

/**
 * Throw the documented cancellation failure when the caller's request was aborted.
 * @param {{ aborted?: boolean } | undefined} signal - caller cancellation signal.
 * @param {string} message - English explanation for the wire envelope.
 * @returns {void}
 */
function throwIfAborted(signal, message) {
  if (signal !== undefined && signal !== null && signal.aborted === true) throw new DomainError('CANCELLED', message)
}

/** A controlled domain failure: thrown inside the engine, converted to an envelope by the caller. */
class DomainError extends Error {
  /**
   * @param {string} code - wire code.
   * @param {string} message - English explanation.
   * @param {Record<string, unknown>} [details] - optional structured context.
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.details = details
  }
}

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** @param {unknown} error @returns {string | null} */
function errorCode(error) {
  const code = /** @type {{ code?: unknown }} */ (error)?.code
  return typeof code === 'string' ? code : null
}

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} error @returns {boolean} */
function isMissingError(error) {
  const code = errorCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function positiveInteger(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** Like {@link positiveInteger}, but `0` is a meaningful budget ("none"), not a missing value. */
function nonNegativeInteger(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

/**
 * Reference timestamp for one mutation/observation. Kept as numbers everywhere on the wire, and
 * clamped to a safe integer so a fake clock cannot poison `Date` arithmetic.
 * @param {unknown} value - candidate epoch-ms value.
 * @returns {number | null} safe integer epoch ms, or null.
 */
function epochMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

/**
 * Whether an existing directory still has the device/inode identity a plan froze.
 *
 * A canonical-path comparison cannot tell a directory apart from a different directory created at
 * the same path. Only an identity field both sides could read is compared; a missing value (a
 * filesystem without inodes, or a directory that was absent at plan time) is not a mismatch, which
 * preserves the documented "missing directory" semantics.
 * @param {number | null | undefined} expectedDevice - planned `st_dev`.
 * @param {number | null | undefined} expectedInode - planned `st_ino`.
 * @param {number | null | undefined} actualDevice - current `st_dev`.
 * @param {number | null | undefined} actualInode - current `st_ino`.
 * @returns {boolean} true when the two observations can be the same directory.
 */
function sameDirectoryIdentity(expectedDevice, expectedInode, actualDevice, actualInode) {
  if (typeof expectedDevice === 'number' && typeof actualDevice === 'number' && expectedDevice !== actualDevice) return false
  if (typeof expectedInode === 'number' && typeof actualInode === 'number' && expectedInode !== actualInode) return false
  return true
}

/**
 * Normalize the plugin config (SPEC §3) exactly once per engine instance.
 * @param {unknown} raw - `config` from `apply(ctx, config)`.
 * @returns {{ trashRoot: string, maxScanEntries: number, scanTimeoutMs: number, planTtlMs: number, allowPermanentDeletion: boolean, maxPlans: number }}
 */
function normalizeConfig(raw) {
  const config = isPlainObject(raw) ? raw : {}
  return {
    trashRoot: resolveTrashRoot(config.trashRoot),
    // A budget of 0 would make every plan immediately evicted (maxPlans), every scan report
    // truncated (maxScanEntries), or every plan expire instantly (planTtlMs). Clamp to at least 1 so
    // a bad config degrades into the default rather than into a feature that silently cannot work.
    maxScanEntries: positiveInteger(config.maxScanEntries, 200000),
    scanTimeoutMs: positiveInteger(config.scanTimeoutMs, 4000),
    planTtlMs: positiveInteger(config.planTtlMs, 300000),
    allowPermanentDeletion: config.allowPermanentDeletion !== false,
    maxPlans: Math.max(1, nonNegativeInteger(config.maxPlans, 32)),
    // Plugin-owned state (queue, settings overrides, audit log) lives together: by default next to
    // the queue file under `$DSH_HOME/cleanup`, and next to a configured queue file when a deployment
    // moves it (tests configure a throw-away queue file, so they never touch the real profile).
    ...(() => {
      const deferredFile = typeof config.deferredFile === 'string' && path.isAbsolute(config.deferredFile)
        ? path.resolve(config.deferredFile)
        : deferredFilePath(dshHome())
      const stateDirectory = path.dirname(deferredFile)
      return {
        deferredFile,
        settingsFile: typeof config.settingsFile === 'string' && path.isAbsolute(config.settingsFile)
          ? path.resolve(config.settingsFile)
          : path.join(stateDirectory, 'settings.json'),
        auditFile: typeof config.auditFile === 'string' && path.isAbsolute(config.auditFile)
          ? path.resolve(config.auditFile)
          : path.join(stateDirectory, 'audit.jsonl'),
      }
    })(),
    auditEnabled: config.auditEnabled !== false,
    auditMaxBytes: nonNegativeInteger(config.auditMaxBytes, 2097152),
    trashRetentionDays: nonNegativeInteger(config.trashRetentionDays, 0),
    trashMaxBytes: nonNegativeInteger(config.trashMaxBytes, 0),
    // Read-only Git probe before a workspace directory is planned for deletion (SPEC §5.4).
    gitSafetyCheck: config.gitSafetyCheck !== false,
  }
}

/**
 * Create the cleanup engine.
 *
 * @param {object} deps - injected services and knobs.
 * @param {object} deps.workspaceRegistry - `ctx.workspaceRegistry` (required).
 * @param {object} deps.sessionPersistence - `ctx.sessionPersistence` (required).
 * @param {object} [deps.sessions] - optional SessionStore; `get(id)` proves a session is live.
 * @param {object} [deps.agents] - optional AgentRegistry; `get(id).status === 'running'`.
 * @param {object} [deps.sessionQuery] - optional SessionQuery seam (SPEC §3/§4.10): the exact
 *   `observeSession(id, { projectionMode: 'none', signal })` (0.2.3+, returning a caller-owned
 *   observation) is preferred; the legacy `readSession(id)` returning
 *   `{ session, inheritedEventCount, events }` stays supported. An optional `available()` may
 *   report whether the service currently resolves. Absent means `usage` is unavailable, never a
 *   throw.
 * @param {object} [deps.projectionCache] - optional projection-cache seam (SPEC §5.5 step 7):
 *   `available()` reports whether the shipped `session_projcache`/`sessions` table exists,
 *   `drop(sessionId)` removes one record and resolves truthy on success, and an optional
 *   `directoryOf()` names the directory the Host's storage uses for the cache (SPEC §4.11).
 *   Absent means `cacheDropped: false`, never a throw.
 * @param {(sessionId: string) => void | Promise<void>} [deps.emitSessionRemoved] - optional
 *   `api-session/removed` emitter (SPEC §3/§5.5 step 8); a throw or rejection is swallowed.
 * @param {string} [deps.platform] - platform override for the open-path capability and the opener
 *   (SPEC §4.1 `capabilities.openPath`); defaults to `process.platform`.
 * @param {(dirPath: string, options?: object) => Promise<void>} [deps.openDirectory] - opener
 *   override (defaults to `./open.js#openDirectory`); lets a Host test resolve a folder without
 *   launching a real file manager.
 * @param {object} [deps.config] - plugin config (SPEC §3); defaults apply.
 * @param {() => number} [deps.now] - clock; defaults to `Date.now`.
 * @param {object} [deps.fsOps] - node:fs/promises-shaped overrides for tests.
 * @returns {{ inventory: Function, measure: Function, usage: Function, candidates: Function, plan: Function, execute: Function, open: Function, trashList: Function, trashRestore: Function, trashPurge: Function, defer: Function, deferredList: Function, deferredCancel: Function, deferredRequeue: Function, runDeferred: Function, deferredState: Function, settingsGet: Function, settingsSet: Function }}
 */
export function createEngine(deps = {}) {
  if (!deps || typeof deps !== 'object' || deps.workspaceRegistry === undefined || deps.sessionPersistence === undefined) {
    throw new TypeError('createEngine needs { workspaceRegistry, sessionPersistence }.')
  }
  const config = normalizeConfig(deps.config)
  // The loader-row config (before settings.json overrides) is what Settings shows as "defaults".
  const baseConfig = normalizeConfig(deps.baseConfig)
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const fs = resolveFsOps(deps.fsOps)
  // The cross-process lock must live at ONE stable key for the whole Host, not follow a mutable
  // `deferredFile`. The normalized state directory is fixed at construction from the loader config
  // (SPEC §3: the queue/settings/audit files are colocated; `deferredFile` is not a Settings field),
  // so a runtime config change can never split the lock into two per-Host files.
  const mutationLockFile = mutationLockPath(path.dirname(config.deferredFile))
  /** @type {Awaited<ReturnType<typeof createAuditLog>> | null} */
  let audit = null
  /** @returns {Promise<Awaited<ReturnType<typeof createAuditLog>>>} */
  async function auditLog() {
    if (audit === null) {
      audit = await createAuditLog({
        filePath: config.auditFile,
        maxBytes: config.auditMaxBytes,
        enabled: config.auditEnabled,
        now,
      })
    }
    return audit
  }
  /**
   * Append one audit record, never failing the caller.
   * @param {object} draft - record draft.
   * @returns {Promise<void>}
   */
  async function recordAudit(draft) {
    try {
      const log = await auditLog()
      await log.append(draft)
    } catch {
      /* auditing is diagnostic: never fail a deletion because its record could not be written */
    }
  }
  /** @type {Map<string, { plan: object, items: object[], mode: string, expiresAt: number, confirmation: object | null }>} */
  const plans = new Map()
  /**
   * Reviewed "empty the whole trash" plans (SPEC §4.5): a frozen root identity plus the exact entry
   * identities the user previewed. Unlike a deletion plan these stay executable after a partial
   * failure so retrying can only ever touch the same authorized set.
   * @type {Map<string, { planId: string, createdAt: number, expiresAt: number, root: { path: string, exists: boolean, realPath: string | null, dev: number | null, ino: number | null }, entries: { id: string, dev: number | null, ino: number | null }[] }>}
   */
  const purgePlans = new Map()
  /**
   * Serializes destructive executions inside this Host process. Two plans over the same target used
   * to race: the first moved the directory into the trash and the second reported a spurious
   * `IO_ERROR` after losing the rename. The second execution now waits, re-checks the world, and
   * reports `STATE_CHANGED` when the first already deleted the item (SPEC §5.6).
   */
  let mutationChain = Promise.resolve()
  /** Per-request liveness memo (only an inventory opts in). */
  const livenessScope = new AsyncLocalStorage()
  /** Bumped by every delete/restore/purge/settings/queue change; invalidates the inventory snapshot cache. */
  let stateRevision = 0
  /** @type {{ revision: number, at: number, envelope: object } | null} */
  let inventoryCache = null
  /** Bump the state revision (backlog 2.3). */
  function bumpRevision() {
    stateRevision += 1
    inventoryCache = null
  }

  /**
   * Run one destructive task after every earlier destructive task in this process settled.
   * @template T
   * @param {(lease: { assertHeld: () => Promise<{ ok: true } | { ok: false, code: string, message: string }> }) => Promise<T>} task - destructive operation.
   * @returns {Promise<T>} task result.
   */
  function withMutationLock(task) {
    const run = mutationChain.then(async () => {
      // Cross-process exclusion (backlog 2.7): another Host sharing this $DSH_HOME may be mutating.
      let lock
      try {
        lock = await acquireMutationLock(mutationLockFile, { now })
      } catch (error) {
        // The previous build degraded to in-process serialization when the lock location was
        // unusable. That silently gave up cross-process exclusion, so two Hosts could delete and
        // restore the same target concurrently. Refuse loudly instead: nothing has been mutated yet.
        return fail('IO_ERROR', `The cleanup lock could not be acquired, so nothing was changed: ${errorMessage(error)}`)
      }
      if (!lock.ok) {
        return fail('BUSY', 'Another DSH process is deleting, restoring or emptying the trash right now. Retry in a moment.', {
          holderPid: lock.holder.pid,
          heldSince: lock.holder.at,
          // A live holder is never taken over, so a claim left by a crashed Host whose PID was
          // reused by an unrelated process stays BUSY forever. Name the file so it can be inspected.
          lockPath: mutationLockFile,
          ...(lock.recovery === true ? { recovery: true } : {}),
        })
      }
      const lease = {
        /**
         * Prove this Host still owns the cross-process mutation lock. A live owner is never taken
         * over, so this normally stays true for the whole run; the check still catches a manually
         * removed/replaced lock before the next item mutates.
         * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
         */
        async assertHeld() {
          try {
            const held = await lock.assertHeld()
            if (held) return { ok: true }
            return {
              ok: false,
              code: 'BUSY',
              message: 'Another DSH process took over the cleanup lock, so no further item was changed. Retry in a moment.',
            }
          } catch (error) {
            return {
              ok: false,
              code: 'IO_ERROR',
              message: `The cleanup lock could not be inspected, so no further item was changed: ${errorMessage(error)}`,
            }
          }
        },
      }
      try {
        return await task(lease)
      } finally {
        bumpRevision()
        await lock.release()
      }
    })
    mutationChain = run.then(() => undefined, () => undefined)
    return run
  }

  // #region small shared helpers ---------------------------------------------------------------

  /** @returns {object} the workspace registry service. */
  function registry() {
    return deps.workspaceRegistry
  }

  /**
   * Resolve the directory set a registered workspace owns (SPEC §5.1/§5.3).
   *
   * DSH 0.4 replaced a Workspace's single `path` with a default environment.
   * `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` is the
   * main directory, and `environments.require(defaultEnvironmentId).resources`
   * lists every directory of that environment. DSH 0.3 and earlier expose only
   * `path`; such a workspace has one directory and no extras.
   *
   * The deletion target remains the main directory. When the environment lists
   * additional directories, callers report `WORKSPACE_HAS_EXTRA_DIRECTORIES`
   * instead of deleting the main directory and silently orphaning the rest. An
   * environment-backed workspace whose directory set cannot be proven reports
   * `WORKSPACE_ENVIRONMENT_UNREADABLE`; callers must fail closed.
   *
   * @param {object} entity - workspace registry entity.
   * @returns {{ main: string, directories: string[], extras: string[], error: string | null }}
   */
  function workspaceDirectoryInfo(entity) {
    /** @param {string} main @param {string[]} directories @param {string[]} extras @param {string | null} error */
    const shape = (main, directories, extras, error) => ({ main, directories, extras, error })

    let environmentId = null
    try {
      if (typeof entity?.defaultEnvironmentId === 'string' && entity.defaultEnvironmentId !== '') {
        environmentId = entity.defaultEnvironmentId
      }
    } catch {
      environmentId = null
    }

    if (environmentId !== null) {
      let store = null
      try {
        store = registry()?.environments ?? null
      } catch {
        store = null
      }
      if (store === null || typeof store !== 'object') {
        return shape('', [], [], 'WORKSPACE_ENVIRONMENT_UNREADABLE')
      }

      let main = ''
      try {
        if (typeof store.mainDirectory !== 'function') throw new Error('mainDirectory is unavailable')
        main = store.mainDirectory(environmentId)
      } catch {
        return shape('', [], [], 'WORKSPACE_ENVIRONMENT_UNREADABLE')
      }
      if (typeof main !== 'string' || main === '' || !path.isAbsolute(main)) {
        return shape('', [], [], 'WORKSPACE_ENVIRONMENT_UNREADABLE')
      }

      let resources
      try {
        if (typeof store.require !== 'function') throw new Error('require is unavailable')
        resources = store.require(environmentId)?.resources
      } catch {
        return shape(main, [], [], 'WORKSPACE_ENVIRONMENT_UNREADABLE')
      }
      if (!Array.isArray(resources) || resources.length === 0) {
        return shape(main, [], [], 'WORKSPACE_ENVIRONMENT_UNREADABLE')
      }

      /** @type {string[]} */
      const directories = []
      for (const resource of resources) {
        let resourcePath = null
        try {
          resourcePath = resource?.kind === 'dir' && typeof resource.path === 'string' ? resource.path : null
        } catch {
          resourcePath = null
        }
        if (resourcePath === null || resourcePath === '' || !path.isAbsolute(resourcePath)) {
          return shape(main, [], [], 'WORKSPACE_ENVIRONMENT_UNREADABLE')
        }
        if (!directories.includes(resourcePath)) directories.push(resourcePath)
      }
      if (!directories.includes(main)) {
        return shape(main, [], [], 'WORKSPACE_ENVIRONMENT_UNREADABLE')
      }
      return shape(main, directories, directories.filter((directory) => directory !== main), null)
    }

    let legacyPath = ''
    try {
      legacyPath = typeof entity?.path === 'string' ? entity.path : ''
    } catch {
      legacyPath = ''
    }
    if (legacyPath !== '') return shape(legacyPath, [legacyPath], [], null)
    return shape('', [], [], null)
  }

  /**
   * Whether the workspace registry exposes the DSH 0.4 environment model (`environments` with a
   * `mainDirectory` lookup). On such a Host a Workspace owns a durable environment and
   * `entity.sessionIds` is its authoritative member list. DSH 0.3 exposes only `path`: there
   * `sessionIds` is the exact-cwd projection, so sweeping a directory must keep the historical
   * cwd-containment rule to delete sessions in subdirectories. Only `reserveDeletion`/`capabilities`
   * are 0.4 additions; a 0.3 Workspace entity can already expose `detachSession`, which this module
   * uses when present (and skips behind the `typeof` guard otherwise). Nothing else in this module
   * branches on the Host version.
   * @returns {boolean}
   */
  function workspaceEnvironmentModel() {
    try {
      const store = registry()?.environments
      return store !== null && typeof store === 'object' && typeof store.mainDirectory === 'function'
    } catch {
      return false
    }
  }

  /**
   * Whether a registered workspace owns a given directory (main or additional)
   * exactly. Used by the restore path to find a re-registered workspace again.
   * @param {object} entity - workspace registry entity.
   * @param {string} wanted - absolute directory to compare.
   * @returns {boolean}
   */
  function workspaceMatchesDirectory(entity, wanted) {
    if (typeof wanted !== 'string' || wanted === '') return false
    const info = workspaceDirectoryInfo(entity)
    if (info.directories.some((directory) => samePath(directory, wanted))) return true
    return info.main !== '' && samePath(info.main, wanted)
  }

  /**
   * Load every stored session snapshot. A storage failure is a domain failure, never an empty list:
   * an empty list would silently turn "delete this workspace's sessions" into "delete nothing".
   * @param {{ signal?: { aborted?: boolean } }} [options] - caller cancellation; forwarded to the
   *   persistence listing so closing the review dialog stops a long scan.
   * @returns {Promise<object[]>}
   */
  async function listStoredSessions(options = {}) {
    throwIfAborted(options.signal, 'The session listing was cancelled.')
    try {
      const listed = options.signal === undefined || options.signal === null
        ? await deps.sessionPersistence.list()
        : await deps.sessionPersistence.list({ signal: options.signal })
      return Array.isArray(listed) ? listed : []
    } catch (error) {
      if (error instanceof DomainError) throw error
      throwIfAborted(options.signal, 'The session listing was cancelled.')
      throw new DomainError('IO_ERROR', `Failed to list stored sessions: ${errorMessage(error)}`)
    }
  }

  /**
   * Observe one stored session by id without reading its log.
   * @param {string} id - session id.
   * @param {{ signal?: { aborted?: boolean } }} [options] - caller cancellation.
   * @returns {Promise<object | undefined>}
   */
  async function statStoredSession(id, options = {}) {
    throwIfAborted(options.signal, 'The session inspection was cancelled.')
    try {
      return options.signal === undefined || options.signal === null
        ? await deps.sessionPersistence.stat(id)
        : await deps.sessionPersistence.stat(id, { signal: options.signal })
    } catch (error) {
      if (error instanceof DomainError) throw error
      throwIfAborted(options.signal, 'The session inspection was cancelled.')
      throw new DomainError('IO_ERROR', `Failed to inspect session "${id}": ${errorMessage(error)}`)
    }
  }

  /**
   * Liveness as SPEC §5.2 defines it: a SessionStore entry OR an AgentRegistry entry means live; an
   * agent whose status is `running` is the stronger condition. Optional services degrade to "not
   * live" if they are absent **or throw**; we never let a missing optional service claim a target is
   * safe to delete silently in inventory it only means "unknown", and admission re-checks anyway.
   * @param {string} id - session id.
   * @returns {{ live: boolean, running: boolean }}
   */
  function livenessOf(id) {
    // Backlog 2.3: one request (an inventory) derives each session's liveness once.
    const memo = livenessScope.getStore()
    if (memo !== undefined) {
      const cached = memo.get(id)
      if (cached !== undefined) return cached
      const computed = livenessOfUncached(id)
      memo.set(id, computed)
      return computed
    }
    return livenessOfUncached(id)
  }

  /** @param {string} id @returns {{ live: boolean, running: boolean, unknown?: boolean }} */
  function livenessOfUncached(id) {
    let live = false
    let running = false
    // A *throwing* probe is not "not live": the optional service exists but could not answer, and
    // treating that as absent would let a live session's log be deleted (SPEC §5.2 relies on this
    // gate). Only a resolved `undefined` means "no live entry"; a throw is treated as live-unknown.
    let unknown = false
    try {
      if (deps.sessions?.get?.(id) !== undefined) live = true
    } catch {
      unknown = true
    }
    try {
      const agent = deps.agents?.get?.(id)
      if (agent !== undefined) {
        live = true
        if (agent?.status === 'running') running = true
      }
    } catch {
      unknown = true
    }
    return { live: live || unknown, running, unknown }
  }

  /**
   * Every live Agent's session identity, running state, and effective working directory.
   *
   * The effective directory can differ from the Session header's creation `cwd` after a
   * `working_directory` change, so the "is a live session using this folder" gate must read the
   * effective path. A probe failure reports `probeFailed`; callers refuse rather than assume safe.
   * @returns {{ rows: { id: string, running: boolean, cwd: string | null }[], probeFailed: boolean }}
   */
  function liveSessionRows() {
    const rows = []
    let probeFailed = false
    let agents
    try {
      agents = deps.agents?.list?.()
    } catch {
      return { rows, probeFailed: true }
    }
    if (!Array.isArray(agents)) return { rows, probeFailed }
    for (const agent of agents) {
      try {
        const session = agent?.session
        const id = typeof session?.id === 'string' ? session.id : (typeof agent?.id === 'string' ? agent.id : null)
        if (id === null) continue
        let cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : null
        try {
          const effective = deps.workingDirectory?.get?.(session)
          if (typeof effective === 'string' && effective !== '') cwd = effective
        } catch {
          // An effective-directory probe failure is not "the header cwd is good enough": the live
          // Session may be working inside the very directory being deleted. Fail closed at the
          // caller (inspectWorkspace turns `probeFailed` into a refusal) instead of guessing.
          probeFailed = true
        }
        rows.push({ id, running: agent?.status === 'running', cwd })
      } catch {
        probeFailed = true
      }
    }
    return { rows, probeFailed }
  }

  /**
   * Live sessions whose effective working directory lies inside one path.
   * @param {string} path - absolute directory.
   * @returns {{ ids: string[], probeFailed: boolean }}
   */
  function liveSessionsInside(path) {
    const { rows, probeFailed } = liveSessionRows()
    const ids = []
    for (const row of rows) {
      if (typeof row.cwd === 'string' && row.cwd !== '' && isInside(path, row.cwd)) ids.push(row.id)
    }
    return { ids, probeFailed }
  }

  /**
   * The definite blocker for one session, if any. `running` subsumes `live`: it is the more
   * actionable refusal, so the UI gets one precise reason instead of two.
   *
   * `forceLive` is the explicit force-delete review flag: it suppresses only the idle
   * `SESSION_LIVE` refusal when the Host can close that local session first (SPEC §5.2). A running
   * session and an unverifiable probe remain blocked.
   * @param {string} id - session id.
   * @param {{ forceLive?: boolean }} [options] - force-delete review flag.
   * @returns {{ code: string, message: string, sessionId: string, workspaceId: null } | null}
   */
  function sessionBlockerFor(id, options = {}) {
    const forceLive = options.forceLive === true
    const { live, running, unknown } = livenessOf(id)
    if (running) {
      return blocker(
        'SESSION_RUNNING',
        id,
        null,
        'This session is running. Stop its work, wait for the turn to finish, then create a new plan.',
      )
    }
    if (unknown) {
      return blocker(
        'SESSION_LIVE',
        id,
        null,
        forceLive
          ? 'Whether this session is in use could not be verified, so it is treated as live and refused; force deletion does not override an unverifiable session. Retry after the Harness reports the session list again.'
          : 'Whether this session is in use could not be verified, so it is treated as live and refused. Retry after the Harness reports the session list again.',
      )
    }
    if (live) {
      if (forceLive) return null
      return blocker(
        'SESSION_LIVE',
        id,
        null,
        'This session is held open by a live agent for the lifetime of this process, so deleting its log now would corrupt it. Open the session list in another page or restart the app, stop using that session, then create a new plan and retry.',
      )
    }
    return null
  }

  /**
   * Whether one locally live idle session can be handed to the Host's live-session closer before a
   * reviewed force deletion. The closer owns the AgentHandle captured when DSH resumed or created
   * the Agent; without it the deletion would remove files under a live Agent and leave its row in
   * the session list, so force stays blocked instead.
   * @param {string} id - session id.
   * @param {{ live: boolean, running: boolean, unknown?: boolean }} liveState - local liveness.
   * @returns {boolean}
   */
  function forceClosable(id, liveState) {
    if (liveState.live !== true || liveState.running === true || liveState.unknown === true) return false
    try {
      return deps.liveSessionCloser?.canClose?.(id) === true
    } catch {
      return false
    }
  }

  /** @param {string} code @param {string | null} sessionId @param {string | null} workspaceId @param {string} message */
  function blocker(code, sessionId, workspaceId, message) {
    return { code, message, sessionId: sessionId ?? null, workspaceId: workspaceId ?? null }
  }

  /** @param {string} code @param {string | null} sessionId @param {string | null} workspaceId @param {string} message */
  function warning(code, sessionId, workspaceId, message) {
    return { code, message, sessionId: sessionId ?? null, workspaceId: workspaceId ?? null }
  }

  /**
   * Map a raw failure caught while mutating one item onto the per-item error shape.
   * @param {unknown} error - whatever the fs/registry threw.
   * @returns {{ code: string, message: string }}
   */
  function itemFailure(error) {
    if (error instanceof DomainError) {
      const failure = { code: error.code, message: error.message }
      // A failed item can still have moved a payload somewhere the user must be able to find: a
      // failed trash-metadata write keeps the entry, and the item result must report it (SPEC §4.4).
      if (isPlainObject(error.details) && typeof error.details.movedTo === 'string') {
        failure.movedTo = error.details.movedTo
      }
      return failure
    }
    return { code: 'IO_ERROR', message: errorMessage(error) }
  }

  // #endregion

  // #region bounded file-system walks ----------------------------------------------------------

  /**
   * Bounded, symlink-safe, read-only walk of one directory.
   *
   * Never throws for expected filesystem trouble: a missing root reports `missing`, an unreadable
   * subtree is skipped, a symlink is counted as a leaf and never followed, and the entry/time
   * budgets stop the walk with `truncated: true`. Sizes after truncation are a lower bound, which is
   * exactly what the `SCAN_TRUNCATED` warning says.
   *
   * @param {string} rootPath - absolute directory to measure.
   * @param {{ maxEntries?: number, timeoutMs?: number, signal?: { aborted?: boolean } }} [options] -
   *   budget overrides and caller cancellation. A cancelled walk throws the documented `CANCELLED`
   *   domain failure instead of returning a lower bound, so callers never cache a partial scan.
   * @returns {Promise<{ bytes: number, files: number, dirs: number, newestMtime: number, truncated: boolean, missing: boolean }>}
   */
  async function walkTree(rootPath, options = {}) {
    const stats = { bytes: 0, files: 0, dirs: 0, newestMtime: 0, truncated: false, missing: false }
    const startedAt = now()
    const signal = options.signal
    throwIfAborted(signal, 'The directory scan was cancelled.')
    const maxEntries = positiveInteger(options.maxEntries, config.maxScanEntries)
    const timeoutMs = options.timeoutMs === Infinity ? Infinity : positiveInteger(options.timeoutMs, config.scanTimeoutMs)

    let rootStat
    try {
      rootStat = await fs.lstat(rootPath)
    } catch (error) {
      // A missing root is exactly zero bytes; an unreadable one is unknown, so the size is a lower
      // bound and the caller must say so instead of silently reporting an empty tree.
      if (isMissingError(error)) stats.missing = true
      else stats.truncated = true
      return stats
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      // A replaced workspace path is refused at plan time; measuring must still be total and
      // must never follow the link.
      stats.files = 1
      stats.bytes = Number(rootStat.size) || 0
      stats.newestMtime = Math.floor(Number(rootStat.mtimeMs) || 0)
      return stats
    }

    /** @type {{ dir: string, depth: number }[]} */
    const stack = [{ dir: rootPath, depth: 0 }]
    let visited = 0
    walk: while (stack.length > 0) {
      throwIfAborted(signal, 'The directory scan was cancelled.')
      const frame = stack.pop()
      let names
      try {
        names = await fs.readdir(frame.dir)
      } catch (error) {
        // A subtree that vanished contributes nothing; a subtree we could not read (EACCES) or an
        // unexpected error (EIO, ELOOP, ...) makes the measurement a lower bound, never "complete".
        if (!isMissingError(error)) stats.truncated = true
        continue
      }
      for (const name of names) {
        if (signal !== undefined && signal !== null && signal.aborted === true) {
          throw new DomainError('CANCELLED', 'The directory scan was cancelled.')
        }
        visited += 1
        if (visited > maxEntries) {
          stats.truncated = true
          break walk
        }
        if (timeoutMs !== Infinity && now() - startedAt > timeoutMs) {
          stats.truncated = true
          break walk
        }
        const child = path.join(frame.dir, name)
        let childStat
        try {
          childStat = await fs.lstat(child)
        } catch (error) {
          if (isMissingError(error)) continue
          stats.truncated = true
          continue
        }
        stats.newestMtime = Math.max(stats.newestMtime, Math.floor(Number(childStat.mtimeMs) || 0))
        if (childStat.isSymbolicLink()) {
          stats.files += 1
          stats.bytes += Number(childStat.size) || 0
          continue
        }
        if (childStat.isDirectory()) {
          stats.dirs += 1
          if (frame.depth + 1 > MAX_WALK_DEPTH) {
            stats.truncated = true
            continue
          }
          stack.push({ dir: child, depth: frame.depth + 1 })
          continue
        }
        stats.files += 1
        stats.bytes += Number(childStat.size) || 0
      }
    }
    return stats
  }

  /**
   * Bounded *inventory* of a tree, used only to prove a destructive walk fits its budget before any
   * mutation happens. Collecting every path first means a budget refusal leaves the tree intact;
   * deleting during the walk would leave a half-deleted directory (a partial-write surprise).
   * @param {string} rootPath - absolute directory.
   * @returns {Promise<{ files: string[], dirs: string[], truncated: boolean }>}
   */
  async function collectTree(rootPath) {
    /** @type {string[]} */
    const files = []
    /** @type {string[]} */
    const dirs = []
    /** @type {{ dir: string, depth: number }[]} */
    const stack = [{ dir: rootPath, depth: 0 }]
    let visited = 0
    while (stack.length > 0) {
      const frame = stack.pop()
      let names
      try {
        names = await fs.readdir(frame.dir)
      } catch (error) {
        if (isMissingError(error)) continue
        throw new DomainError('IO_ERROR', `Failed to read "${frame.dir}": ${errorMessage(error)}`)
      }
      for (const name of names) {
        visited += 1
        if (visited > config.maxScanEntries) return { files, dirs, truncated: true }
        const child = path.join(frame.dir, name)
        let childStat
        try {
          childStat = await fs.lstat(child)
        } catch (error) {
          if (isMissingError(error)) continue
          throw new DomainError('IO_ERROR', `Failed to inspect "${child}": ${errorMessage(error)}`)
        }
        if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
          if (frame.depth + 1 > MAX_DELETE_DEPTH) return { files, dirs, truncated: true }
          dirs.push(child)
          stack.push({ dir: child, depth: frame.depth + 1 })
          continue
        }
        files.push(child)
      }
    }
    return { files, dirs, truncated: false }
  }

  /**
   * Permanently remove one directory tree.
   *
   * This is the `rm -rf` SPEC §5.5 asks for, except it is deliberately not `fs.rm`: it refuses
   * absolute-but-shallow paths (an empty path or a path directly under the root — `/Users` on POSIX,
   * `C:\Users` on Windows — must never be able to name a top-level directory), refuses
   * non-directories and symlink roots, and performs a bounded pre-scan so a budget refusal happens
   * before anything is unlinked.
   *
   * @param {string} targetPath - directory to remove; a missing target is already-gone and succeeds.
   * @returns {Promise<void>}
   */
  async function removeTree(targetPath) {
    if (typeof targetPath !== 'string' || targetPath.trim() === '' || !path.isAbsolute(targetPath)) {
      throw new DomainError('IO_ERROR', 'Refusing to delete a target that is not an absolute path.')
    }
    const resolved = path.resolve(targetPath)
    if (pathDepth(resolved) < 2) {
      throw new DomainError('IO_ERROR', `Refusing to delete "${resolved}": it is a top-level path.`)
    }
    let rootStat
    try {
      rootStat = await fs.lstat(resolved)
    } catch (error) {
      if (isMissingError(error)) return
      throw new DomainError('IO_ERROR', `Failed to inspect "${resolved}": ${errorMessage(error)}`)
    }
    if (rootStat.isSymbolicLink()) {
      throw new DomainError('IO_ERROR', `Refusing to delete "${resolved}": it is a symbolic link.`)
    }
    if (!rootStat.isDirectory()) {
      throw new DomainError('IO_ERROR', `Refusing to delete "${resolved}": it is not a directory.`)
    }
    const scan = await collectTree(resolved)
    if (scan.truncated) {
      throw new DomainError(
        'IO_ERROR',
        `Refusing to delete "${resolved}": the tree exceeds the configured scan budget (maxScanEntries=${config.maxScanEntries}), so it was left untouched.`,
      )
    }
    for (const filePath of scan.files) {
      try {
        await fs.unlink(filePath)
      } catch (error) {
        if (isMissingError(error)) continue
        throw new DomainError('IO_ERROR', `Failed to remove "${filePath}": ${errorMessage(error)}`)
      }
    }
    for (let index = scan.dirs.length - 1; index >= 0; index -= 1) {
      try {
        await fs.rmdir(scan.dirs[index])
      } catch (error) {
        if (isMissingError(error)) continue
        throw new DomainError('IO_ERROR', `Failed to remove "${scan.dirs[index]}": ${errorMessage(error)}`)
      }
    }
    try {
      await fs.rmdir(resolved)
    } catch (error) {
      if (isMissingError(error)) return
      throw new DomainError('IO_ERROR', `Failed to remove "${resolved}": ${errorMessage(error)}`)
    }
  }

  // #endregion

  // #region settings ---------------------------------------------------------------------------

  /**
   * Current effective settings, the loader-row defaults, and the persisted overrides
   * (`POST /api/cleanup.settings.get`, SPEC §4.8).
   * @returns {Promise<object>} envelope.
   */
  async function settingsGet() {
    let overrides = {}
    try {
      overrides = await readSettingsOverrides(config.settingsFile)
    } catch {
      overrides = {}
    }
    const persisted = await settingsWritable()
    return ok({
      settings: settingsFromConfig(config),
      defaults: settingsFromConfig(baseConfig),
      overrides,
      persisted,
    })
  }

  /**
   * Validate, apply to the running engine, and persist a settings patch (`POST /api/cleanup.settings.set`).
   * @param {object} request - `{ patch }`.
   * @returns {Promise<object>} envelope.
   */
  async function settingsSet(request) {
    if (!isPlainObject(request)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    const validated = validateSettingsPatch(request.patch)
    if (!validated.ok) {
      return fail('BAD_REQUEST', validated.message, { field: validated.field })
    }
    if (Object.prototype.hasOwnProperty.call(validated.value, 'trashRoot')) {
      const checked = checkStateRoot(validated.value.trashRoot)
      if (!checked.ok) return fail('BAD_REQUEST', checked.message, { field: 'trashRoot', reason: checked.code })
    }
    const warnings = []
    for (const field of ['trashRoot', 'deferredFile', 'auditFile']) {
      if (Object.prototype.hasOwnProperty.call(validated.value, field) && validated.value[field] !== config[field]) {
        warnings.push({ field, code: 'EXISTING_DATA_STAYS', message: `Existing ${field} data stays at the old location.` })
      }
    }
    Object.assign(config, validated.value)
    bumpRevision()
    // A retained plan embeds the device/path assumptions of the trash it was reviewed against, so a
    // trashRoot change must invalidate it (the next execute answers PLAN_UNKNOWN). Everything else is
    // re-checked at the point that uses it: the permanent switch at execute, the audit ceiling when
    // the log is rebuilt, the scan budget by the next plan. Keeping the remaining plans alive means a
    // cosmetic settings change cannot silently discard a review the user is about to confirm.
    if (Object.prototype.hasOwnProperty.call(validated.value, 'trashRoot')) {
      plans.clear()
      purgePlans.clear()
      clearPreviewCache()
    } else if (Object.keys(validated.value).length > 0) {
      clearPreviewCache()
    }
    // The cached log instance fixes its byte ceiling and enabled flag at construction, so changing
    // any audit field must rebuild it; otherwise the saved value would silently never apply.
    const auditTouched = ['auditFile', 'auditEnabled', 'auditMaxBytes'].some((field) =>
      Object.prototype.hasOwnProperty.call(validated.value, field))
    if (auditTouched) audit = null
    if (Object.prototype.hasOwnProperty.call(validated.value, 'auditEnabled') || Object.prototype.hasOwnProperty.call(validated.value, 'auditFile')) {
      try {
        const log = await auditLog()
        log.setEnabled(config.auditEnabled)
      } catch {
        /* the next record will recreate it */
      }
    }
    let persisted = false
    /** @type {object | null} */
    let persistError = null
    try {
      // Serialized read-merge-write (backlog 2.4): an in-process queue plus a short-lived lock file
      // so two tabs or two Hosts saving different fields never lose each other's update.
      await withSettingsLock(async () => {
        const overrides = { ...(await readSettingsOverrides(config.settingsFile)), ...validated.value }
        await writeSettingsOverrides(config.settingsFile, overrides)
      })
      persisted = true
    } catch (error) {
      persistError = { code: errorCode(error) === 'BUSY' ? 'BUSY' : 'IO_ERROR', message: errorMessage(error) }
    }
    return ok({
      settings: settingsFromConfig(config),
      persisted,
      ...(persistError === null ? {} : { persistError }),
      ...(warnings.length === 0 ? {} : { warnings }),
    })
  }

  /** In-process settings write queue (see {@link withSettingsLock}). */
  let settingsChain = Promise.resolve()

  /**
   * Run one settings read-merge-write under the in-process queue and the cross-process
   * `settings.json.lock` (same protocol as the mutation lock). Waits briefly for another holder;
   * a persistent conflict throws a `BUSY` error instead of overwriting.
   * @template T
   * @param {() => Promise<T>} operation - critical section.
   * @returns {Promise<T>}
   */
  function withSettingsLock(operation) {
    const run = settingsChain.then(async () => {
      const lockPath = `${config.settingsFile}.lock`
      await fs.mkdir(path.dirname(config.settingsFile), { recursive: true, mode: 0o700 })
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const lock = await acquireMutationLock(lockPath, { now, staleMs: 30_000 })
        if (lock.ok) {
          try {
            return await operation()
          } finally {
            await lock.release()
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      const error = new Error('Another process is saving cleanup settings; retry in a moment.')
      error.code = 'BUSY'
      throw error
    })
    settingsChain = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Whether the settings file location accepts a write right now. Read-only callers must not create
   * directories (backlog 2.4): a missing state directory is probed through its nearest existing
   * ancestor's write permission, and an existing one with a uniquely named probe file so concurrent
   * probes never delete each other's file.
   * @returns {Promise<boolean>}
   */
  async function settingsWritable() {
    const directory = path.dirname(config.settingsFile)
    let existing = directory
    for (let depth = 0; depth < MAX_DEVICE_PROBE_DEPTH; depth += 1) {
      try {
        const entry = await fs.stat(existing)
        if (!entry.isDirectory()) return false
        break
      } catch (error) {
        if (!isMissingError(error)) return false
        const parent = path.dirname(existing)
        if (parent === existing) return false
        existing = parent
      }
    }
    if (existing !== directory) {
      try {
        await nodeFs.access(existing, fsConstants.W_OK)
        return true
      } catch {
        return false
      }
    }
    const probe = path.join(directory, `.settings-writable-${randomUUID()}.probe`)
    try {
      await fs.writeFile(probe, '', { mode: 0o600, flag: 'wx' })
    } catch {
      return false
    }
    try {
      await fs.unlink(probe)
    } catch {
      /* best effort */
    }
    return true
  }

  // #endregion

  // #region deferred deletions -----------------------------------------------------------------

  /**
   * Serialize the queue's read-modify-write operations inside this process. Two tabs queueing or
   * cancelling at the same instant would otherwise both read the old document and one update would be
   * lost (the file itself is written atomically, so the loser of a cross-process race is still just a
   * lost update, never a corrupt file).
   * @template T
   * @param {() => Promise<T>} operation - critical section.
   * @returns {Promise<T>} the section's result.
   */
  function withDeferredLock(operation) {
    const result = deferredChain.then(operation, operation)
    deferredChain = result.then(() => undefined, () => undefined)
    return result
  }
  /** @type {Promise<unknown>} */
  let deferredChain = Promise.resolve()
  /** Monotonic-enough queue timestamp: two mutations in the same millisecond must still order. */
  let queueTimestamp = 0

  /**
   * Next monotonic queue timestamp. `Date.now()` resolution is 1 ms, so a defer issued in the same
   * millisecond as a start-up run could otherwise be mistaken for a pre-run entry.
   * @returns {number} strictly increasing timestamp.
   */
  function nextQueueTimestamp() {
    queueTimestamp = Math.max(now(), queueTimestamp + 1)
    return queueTimestamp
  }

  /**
   * Whether one active queue entry is currently owned by a start-up run.
   *
   * `inFlightAt` alone is not enough: a legitimate run may exceed the claim-stale window, so an old
   * timestamp plus a live `<queue>.run.lock` PID still means "busy". A claim that cannot be read
   * fails closed. An entry that was never claimed (`inFlightAt` absent) is not busy even while a run
   * is between entries; replacing it is safe because the run's snapshot (see
   * {@link deferredEntrySnapshotKey}) excludes the replacement from this run.
   * @param {{ inFlightAt?: number | null }} entry - active queue entry.
   * @returns {Promise<boolean>}
   */
  async function deferredEntryIsBusy(entry) {
    const claimedAt = entry?.inFlightAt
    if (typeof claimedAt !== 'number' || !Number.isFinite(claimedAt)) return false
    if (now() - claimedAt <= DEFERRED_CLAIM_STALE_MS) return true
    // An ownerless run claim (crash between create and body write) is taken over after the same
    // short grace as breakDeadLock; queue edits must not stay blocked for the full 10-minute
    // claim-stale window while a start-up run could already take the queue over.
    return deferredRunClaimIsLive(config.deferredFile, now(), Math.min(DEFERRED_CLAIM_STALE_MS, DEFERRED_EMPTY_LOCK_GRACE_MS))
  }

  /**
   * Identity of the exact queued revision a start-up run snapshotted. An id alone is insufficient:
   * `defer`/`requeue` preserve the id when they replace an entry, so a mid-run replacement must not
   * be claimed by the run that reviewed the previous content. The replacement waits for the next
   * start under the same original id.
   * @param {object} entry - normalized queue entry.
   * @returns {string}
   */
  function deferredEntrySnapshotKey(entry) {
    const reviewed = Array.isArray(entry.reviewedItems)
      ? entry.reviewedItems.map((item) => `${item.kind}:${item.id}`).sort().join(',')
      : ''
    return [
      entry.id,
      entry.queuedAt,
      targetSetKey(entry.targets ?? []),
      entry.mode,
      entry.includeSessions === false ? '0' : '1',
      entry.includeDescendants === false ? '0' : '1',
      entry.confirmationText ?? '',
      reviewed,
    ].join('|')
  }

  /**
   * Project the queue for the wire: entries (no confirmation text), count, and the previous
   * startup run's results.
   * @returns {Promise<{ count: number, entries: object[], lastRun: object | null }>}
   */
  async function deferredState() {
    const document = await readDeferred(config.deferredFile)
    return {
      count: document.entries.length,
      retainedCount: document.retained.length,
      entries: document.entries.map(projectDeferredEntry),
      retained: document.retained.map(projectRetainedEntry),
      lastRun: document.lastRun,
    }
  }

  /**
   * Queue one reviewed deletion for the next Host start (`POST /api/cleanup.defer`).
   *
   * DSH cannot release a live Agent, so this is the only safe way to delete a Session that was
   * opened in this app run: the next start applies the queue with browser transports gated until
   * the start-up run settles.
   * @param {object} request - `{ targets, mode?, includeSessions?, includeDescendants?, confirmationText? }`.
   * @returns {Promise<object>} envelope.
   */
  async function defer(request) {
    const validation = validatePlanRequest(request)
    if (!validation.ok) return validation.envelope
    const { targets, mode, includeSessions, includeDescendants } = validation.value
    if (validation.value.force === true) {
      return fail('BAD_REQUEST', '"force" is only valid for immediate deletion; a queued deletion is applied at the next start.')
    }
    if (request.confirmationText !== undefined && request.confirmationText !== null && typeof request.confirmationText !== 'string') {
      return fail('BAD_REQUEST', '"confirmationText" must be a string.')
    }
    let confirmationText = typeof request.confirmationText === 'string' ? request.confirmationText : null
    try {
      // Every queued target must exist now, otherwise the queue would be born stale.
      const normalized = []
      for (const target of targets) {
        if (target.kind === 'workspace') {
          const entity = registry().get(target.id)
          if (entity === undefined || entity === null) return fail('UNKNOWN_WORKSPACE', `Unknown workspace "${target.id}".`)
        } else {
          const snapshot = await statStoredSession(target.id)
          if (snapshot === undefined || snapshot === null) return fail('UNKNOWN_SESSION', `Unknown session "${target.id}".`)
        }
        normalized.push({ kind: target.kind, id: target.id })
      }
      // Validation-only planning (no retained record, so queueing can never evict the plan the user
      // is reviewing). It serves three purposes: the permanent-mode typed-name check, freezing the
      // reviewed item set, and capturing the identity of the confirmed directory.
      const planned = await plan({ targets: normalized, mode, includeSessions, includeDescendants }, { retain: false })
      if (!planned.ok) return planned
      const reviewedItems = planned.plan.items.map((item) => ({ kind: item.kind, id: item.id }))
      let confirmedDirectory = null
      if (mode === 'permanent') {
        const confirmation = planned.plan.confirmation
        if (confirmation !== null) {
          if (confirmationText === null || confirmationText === '') {
            return fail('CONFIRMATION_REQUIRED', `Type "${confirmation.expected}" to queue permanent deletion.`)
          }
          if (confirmationText !== confirmation.expected) {
            return fail('CONFIRMATION_MISMATCH', `The typed confirmation does not match "${confirmation.expected}".`)
          }
          confirmedDirectory = await confirmedDirectoryAnchor(normalized)
        } else {
          confirmationText = null
        }
      } else {
        confirmationText = null
      }

      return await withDeferredLock(async () => {
        let lock = null
        try {
          lock = await acquireDeferredLock(config.deferredFile, now())
        } catch {
          return fail('IO_ERROR', 'The deferred queue location is not writable.')
        }
        if (lock === null) return fail('DEFERRED_BUSY', 'Another process is updating the deferred queue; retry in a moment.')
        try {
          // Strict read: a queue document we cannot interpret must fail the write instead of being
          // replaced by a fresh one (which would silently erase every queued deletion).
          const document = await readDeferredStrict(config.deferredFile)
          const key = targetSetKey(normalized)
          const existingIndex = document.entries.findIndex((entry) => targetSetKey(entry.targets) === key)
          const replaced = existingIndex >= 0
          if (replaced) {
            // Another Host may be executing this very entry right now. Replacing it would clear its
            // in-flight claim and let the runner's finalize overwrite the newly queued deletion. The
            // run-lock liveness check matters when the timestamp is older than the stale bound but
            // the run is still alive (a long start-up run is legitimate).
            const existing = document.entries[existingIndex]
            if (await deferredEntryIsBusy(existing)) {
              return fail('DEFERRED_BUSY', 'A queued deletion for these targets is running right now; retry in a moment.')
            }
          }
          if (!replaced && document.entries.length >= DEFERRED_MAX_ENTRIES) {
            return fail('DEFERRED_FULL', `The deferred-deletion queue is full (${DEFERRED_MAX_ENTRIES} entries); cancel one before queueing another.`)
          }
          const entry = {
            id: replaced ? document.entries[existingIndex].id : randomUUID(),
            queuedAt: nextQueueTimestamp(),
            mode,
            includeSessions,
            includeDescendants,
            confirmationText,
            // Drift guard: the startup run refuses to delete anything that was not on this reviewed set.
            reviewedItems,
            confirmedDirectory,
            targets: normalized,
          }
          const entries = replaced
            ? document.entries.map((current, index) => (index === existingIndex ? entry : current))
            : [...document.entries, entry]
          // Preserve the retained («上次未完成») list: queueing a new deletion must not forget the
          // skipped/failed entries the user still wants to review or requeue (SPEC §4.7).
          await writeDeferred(config.deferredFile, { entries, retained: document.retained, lastRun: document.lastRun })
          await recordAudit({ source: 'immediate', action: 'defer', mode, targets: normalized, status: 'queued' })
          return ok({ deferred: { count: entries.length, entryIds: [entry.id], replaced } })
        } finally {
          await lock()
        }
      })
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      return fail('IO_ERROR', `The deferred deletion could not be queued: ${errorMessage(error)}`)
    }
  }

  /**
   * Identity anchor for the one existing workspace directory whose typed name was confirmed.
   *
   * The typed name alone only proves a string ("app"); at startup a directory replaced in place, or a
   * different workspace that ends with the same segment, would satisfy it. Recording the canonical
   * path plus device/inode lets the startup run prove it is deleting the directory the user reviewed.
   * @param {{ kind: string, id: string }[]} targets - normalized queue targets.
   * @returns {Promise<{ workspaceId: string, path: string, device: number | null, inode: number | null } | null>}
   */
  async function confirmedDirectoryAnchor(targets) {
    const existing = []
    for (const target of targets) {
      if (target.kind !== 'workspace') continue
      const entity = registry().get(target.id)
      if (entity === undefined || entity === null) continue
      const workspacePath = workspaceDirectoryInfo(entity).main
      if (workspacePath === '') continue
      const directory = await canonicalizeDirectory(workspacePath)
      if (!directory.ok) continue
      const entry = await fs.lstat(directory.path).catch(() => null)
      existing.push({
        workspaceId: target.id,
        path: directory.path,
        device: entry !== null && typeof entry.dev === 'number' ? entry.dev : null,
        inode: entry !== null && typeof entry.ino === 'number' ? entry.ino : null,
      })
    }
    return existing.length === 1 ? existing[0] : null
  }

  /**
   * Move retained (skipped/failed) entries back into the active queue
   * (`POST /api/cleanup.deferred.requeue`). Replaces an equivalent target set, exactly like `defer`.
   * @param {object} request - `{ entryIds?: string[], all?: boolean }`.
   * @returns {Promise<object>} envelope.
   */
  async function deferredRequeue(request) {
    if (!isPlainObject(request)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    const all = request.all === true
    if (request.all !== undefined && typeof request.all !== 'boolean') return fail('BAD_REQUEST', '"all" must be a boolean.')
    if (!all && !isStringArray(request.entryIds)) return fail('BAD_REQUEST', 'Requeueing requires "entryIds", or {"all": true}.')
    const wanted = all ? null : new Set(dedupeStrings(request.entryIds ?? []))
    let outcome
    try {
      outcome = await withQueueMutation(async () => {
        // Strict read: never overwrite a queue document that cannot be interpreted.
        const document = await readDeferredStrict(config.deferredFile)
        const selected = []
        const kept = []
        for (const record of document.retained) {
          const id = String(record.entry?.id ?? '')
          if (wanted === null || wanted.has(id)) selected.push(record)
          else kept.push(record)
        }
        if (selected.length === 0) return { requeued: 0, entries: document.entries }
        // Requeueing must never evict an already-queued deletion: the active queue is a promise to
        // the user, so a full queue refuses the operation instead of silently dropping the oldest
        // entry (the old `.slice(-DEFERRED_MAX_ENTRIES)` behavior).
        const entryCountAfter = new Set(document.entries.map((entry) => targetSetKey(entry.targets ?? [])))
        let growth = 0
        for (const record of selected) {
          const key = targetSetKey(record.entry?.targets ?? [])
          if (entryCountAfter.has(key)) continue
          entryCountAfter.add(key)
          growth += 1
        }
        if (document.entries.length + growth > DEFERRED_MAX_ENTRIES) return { full: true }
        let entries = document.entries
        for (const record of selected) {
          const entry = { ...record.entry, inFlightAt: null, queuedAt: nextQueueTimestamp() }
          const key = targetSetKey(entry.targets ?? [])
          const existing = entries.findIndex((candidate) => targetSetKey(candidate.targets ?? []) === key)
          if (existing >= 0 && await deferredEntryIsBusy(entries[existing])) return { busy: true }
          entries = existing >= 0
            ? entries.map((candidate, index) => (index === existing ? { ...entry, id: candidate.id } : candidate))
            : [...entries, entry]
        }
        await writeDeferred(config.deferredFile, { entries, retained: kept, lastRun: document.lastRun })
        return { requeued: selected.length, entries }
      })
    } catch (error) {
      return fail('IO_ERROR', `The deferred queue could not be updated: ${errorMessage(error)}`)
    }
    if (outcome === 'busy') return fail('DEFERRED_BUSY', 'Another process is applying the deferred queue right now; retry in a moment.')
    if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
      return fail('DEFERRED_BUSY', 'A queued deletion for these targets is running right now; retry in a moment.')
    }
    if (outcome.full === true) {
      return fail('DEFERRED_FULL', `The deferred-deletion queue is full (${String(DEFERRED_MAX_ENTRIES)} entries); cancel one before requeueing another.`)
    }
    await recordAudit({ source: 'immediate', action: 'requeue', status: 'requeued', targets: [] })
    return ok({ requeued: outcome.requeued, count: outcome.entries.length })
  }

  /** List the deferred queue (`POST /api/cleanup.deferred.list`). */
  async function deferredList() {
    try {
      const state = await deferredState()
      return ok({ deferred: { entries: state.entries, retained: state.retained, lastRun: state.lastRun } })
    } catch (error) {
      return fail('IO_ERROR', `The deferred queue could not be read: ${errorMessage(error)}`)
    }
  }

  /**
   * Cancel queued deletions (`POST /api/cleanup.deferred.cancel`). Idempotent: unknown ids are
   * simply not counted.
   * @param {object} request - `{ entryIds? , all? }`.
   * @returns {Promise<object>} envelope.
   */
  async function deferredCancel(request) {
    if (!isPlainObject(request)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    const all = request.all === true
    if (request.all !== undefined && typeof request.all !== 'boolean') return fail('BAD_REQUEST', '"all" must be a boolean.')
    if (!all && !isStringArray(request.entryIds)) return fail('BAD_REQUEST', 'Cancelling requires "entryIds", or {"all": true}.')
    const wanted = all ? null : new Set(dedupeStrings(request.entryIds ?? []))
    try {
      return await withDeferredLock(async () => {
        let lock = null
        try {
          lock = await acquireDeferredLock(config.deferredFile, now())
        } catch {
          // An unusable queue location has nothing to cancel: degrade like every other read route
          // (SPEC §5.8) instead of reporting a misleading error for an idempotent no-op.
          return ok({ cancelled: 0 })
        }
        if (lock === null) {
          // Another process is applying or updating the queue; reporting "cancelled" here would be a lie
          // (it could already be executing the entry). The user retries when the run is over.
          return fail('DEFERRED_BUSY', 'Another process is applying the deferred queue right now; retry in a moment.')
        }
        try {
          const document = await readDeferredStrict(config.deferredFile)
          // Cancelling an entry another Host is executing right now would only desynchronize the
          // user from the mutation that already started; answer busy instead of pretending. The run
          // claim is checked too, because a long run can outlive the claim-stale timestamp.
          for (const entry of document.entries) {
            if (wanted !== null && !wanted.has(entry.id)) continue
            if (await deferredEntryIsBusy(entry)) {
              return fail('DEFERRED_BUSY', 'A queued deletion is running right now; retry in a moment.')
            }
          }
          const entries = wanted === null ? [] : document.entries.filter((entry) => !wanted.has(entry.id))
          // Cancelling a retained (skipped/failed) entry means "forget it": it is not in the active
          // queue, but the user must be able to clear the «上次未完成» list with the same control.
          const retained = wanted === null
            ? []
            : document.retained.filter((record) => !wanted.has(String(record.entry?.id ?? '')))
          const cancelled = (document.entries.length - entries.length) + (document.retained.length - retained.length)
          if (cancelled > 0) await writeDeferred(config.deferredFile, { entries, retained, lastRun: document.lastRun })
          if (cancelled > 0) await recordAudit({ source: 'immediate', action: 'cancel', status: 'cancelled', entryIds: wanted === null ? [] : [...wanted] })
          return ok({ cancelled })
        } finally {
          await lock()
        }
      })
    } catch (error) {
      return fail('IO_ERROR', `The deferred queue could not be updated: ${errorMessage(error)}`)
    }
  }

  /**
   * Apply the queued deletions, once per process, at Host start.
   *
   * The guard is process-global because a plugin hot-reload (which re-runs `apply` in the SAME
   * process, with live Agents) must never consume the queue: doing so would either skip the user's
   * queued deletions as blocked or, worse, delete them under a live writer.
   * @returns {Promise<{ ran: boolean, results: object[] }>}
   */
  /**
   * Queue files this process has already applied (or observed being applied elsewhere).
   * @returns {Set<string>}
   */
  function deferredMarker() {
    if (!(globalThis.__dshCleanupDeferredProcessedFiles instanceof Set)) {
      globalThis.__dshCleanupDeferredProcessedFiles = new Set()
    }
    return globalThis.__dshCleanupDeferredProcessedFiles
  }

  async function runDeferred() {
    // "Already applied in this process" is keyed by the queue file, not a bare boolean: a plugin
    // hot-reload shares the file (so it is skipped), while two independent deployments/homes do not
    // block each other. It also keeps concurrent runs for different temp roots independent in tests.
    if (deferredMarker().has(config.deferredFile)) return { ran: false, results: [] }
    // One runner per queue across processes; the claim is held for the run and taken over after a
    // crash (10 min). Mutation locks are only held per step, so a long run does not block defer/cancel.
    let runner = null
    // Whether this run removed an abandoned run claim. Only then may it immediately reclaim an
    // entry carrying a fresh `inFlightAt`: the claim is the proof that no other runner owns it. A
    // normal start (no claim, or a live one) keeps the 10-minute `DEFERRED_CLAIM_STALE_MS` rule.
    let reclaimedRunClaim = false
    try {
      // A crash between taking the run claim and releasing it would otherwise make this Host skip
      // the whole queue for the claim-stale window with nothing in the UI or the audit log. A claim
      // whose recorded process is gone is taken over immediately; the age fallback still bounds a
      // live-looking or corrupt claim (SPEC §5.8).
      reclaimedRunClaim = await breakDeadLock(deferredRunClaimPath(config.deferredFile), now(), DEFERRED_CLAIM_STALE_MS)
      // The run claim is owned by liveness, not by age: a live process may run longer than the
      // stale window, so acquireDeferredLock must not do its mtime-based takeover here — the
      // pid-aware breakDeadLock above is the only place that decides a run claim is abandoned.
      runner = await acquireDeferredLock(`${config.deferredFile}.run`, now(), Number.POSITIVE_INFINITY)
    } catch {
      return { ran: false, results: [] }
    }
    if (runner === null) {
      // Another process owns the run. Do NOT mark this process as "already processed": the browser
      // transports must stay gated until the queue can actually be applied, and a hot reload in this
      // process must retry rather than skip the queue forever. `index.js` retries this bounded call.
      return { ran: false, busy: true, results: [] }
    }
    /** @type {object[]} */
    const results = []
    // Only the exact revisions that existed when the run started are applied: an entry queued mid-run
    // (a page reconnecting and scheduling something) waits for the next start instead of being
    // deleted by a run it was not reviewed for. The snapshot records the reviewed content, not just
    // the id, because `defer`/`requeue` preserve the id when replacing an entry; the replacement must
    // wait for the next start under that original id.
    /** @type {Map<string, string>} */
    let eligibleSnapshots
    try {
      const document = await readDeferredStrict(config.deferredFile)
      eligibleSnapshots = new Map(document.entries.map((entry) => [entry.id, deferredEntrySnapshotKey(entry)]))
    } catch {
      eligibleSnapshots = new Map()
    }
    try {
      for (; ;) {
        const claimed = await claimNextDeferredEntry(eligibleSnapshots, { reclaimInFlight: reclaimedRunClaim })
        if (claimed.busy === true) break
        if (claimed.entry === null) break
        eligibleSnapshots.delete(claimed.entry.id)
        const execution = await runDeferredEntry(claimed.entry, { resumed: claimed.resumed === true })
        const result = execution.outcome
        results.push(result)
        let persisted = false
        if (Array.isArray(execution.retainedTargets) && execution.retainedTargets.length > 0) {
          persisted = await requeueDeferredRemainder(claimed.entry, execution.retainedTargets)
        } else {
          persisted = await finalizeDeferredEntry(claimed.entry, result)
        }
        if (persisted !== true) {
          // The work is done but the queue file could not record it. Report it in the last-run result
          // and release the claim so the next start can retry instead of waiting out the stale window.
          result.persistenceError = 'The deferred queue could not be updated after this entry ran; it may be retried at the next start.'
          // 0.6.5: an unwritable queue cannot release the claim either; say so instead of implying a
          // retry at the very next start (the claim then ages out after the stale window).
          const released = await releaseDeferredClaim(claimed.entry)
          if (!released) {
            result.claimReleased = false
            result.persistenceError = `The deferred queue could not be updated after this entry ran and its claim could not be released either; it is retried once the claim goes stale (${Math.round(DEFERRED_CLAIM_STALE_MS / 60000)} minutes).`
          }
        }
        await recordAudit({
          source: 'startup',
          action: result.status === 'skipped' ? 'skip' : 'delete',
          mode: claimed.entry.mode,
          targets: Array.isArray(result.targets) ? result.targets : claimed.entry.targets,
          status: result.status,
          code: result.code ?? null,
          bytes: result.bytes ?? 0,
          ...(Array.isArray(result.entryIds) && result.entryIds.length > 0 ? { entryIds: result.entryIds } : {}),
          entryId: claimed.entry.id,
          // The start-up run knows the planned path/title and every failure message; carry them into
          // the audit record exactly like the immediate path does (P2-9).
          items: Array.isArray(execution.auditItems)
            ? execution.auditItems
            : (Array.isArray(result.items)
              ? result.items.map((item) => ({
                kind: typeof item?.kind === 'string' ? item.kind : 'unknown',
                id: typeof item?.id === 'string' ? item.id : '',
                status: typeof item?.status === 'string' ? item.status : 'unknown',
                code: typeof item?.error?.code === 'string' ? item.error.code : null,
                ...(typeof item?.path === 'string' && item.path !== '' ? { path: item.path } : {}),
                ...(typeof item?.title === 'string' && item.title !== '' ? { title: item.title } : {}),
                ...(typeof item?.message === 'string' && item.message !== '' ? { message: item.message } : {}),
              }))
              : []),
        })
      }
    } finally {
      deferredMarker().add(config.deferredFile)
      await runner()
    }
    if (results.length === 0) return { ran: false, results }
    const applied = results.filter((result) => result.status === 'trashed' || result.status === 'deleted').length
    const skipped = results.filter((result) => result.status === 'skipped').length
    const failed = results.filter((result) => result.status === 'failed').length
    await recordAudit({ source: 'startup', action: 'startup-run', status: 'done', applied, skipped, failed, targets: [] })
    let finalize = false
    try {
      finalize = await withQueueMutation(async () => {
        // Strict read: never overwrite a queue document that cannot be interpreted.
        const document = await readDeferredStrict(config.deferredFile)
        await writeDeferred(config.deferredFile, {
          entries: document.entries,
          retained: document.retained,
          lastRun: { at: now(), results },
        })
        return true
      })
    } catch {
      finalize = false
    }
    if (finalize !== true) return { ran: false, results }
    return { ran: true, results }
  }

  /**
   * Run one queue mutation under the cross-process file lock, retrying briefly when another process
   * holds it. Returns `"busy"` when the lock stayed held (the caller leaves the queue alone).
   * @template T
   * @param {() => Promise<T>} operation - critical section.
   * @returns {Promise<T | "busy">}
   */
  async function withQueueMutation(operation) {
    return await withDeferredLock(async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        let lock = null
        try {
          lock = await acquireDeferredLock(config.deferredFile, now())
        } catch {
          return 'busy'
        }
        if (lock === null) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          continue
        }
        try {
          return await operation()
        } finally {
          await lock()
        }
      }
      return 'busy'
    })
  }

  /**
   * Claim the next runnable queue entry for the start-up run: mark it in-flight so a crash or a
   * second process cannot execute it twice, and ignore a claim older than the stale window.
   * @param {Map<string, string>} eligibleSnapshots - reviewed revision key per entry that existed when
   *   this run claimed the queue; a same-id replacement no longer matches and waits for the next start.
   * @param {{ reclaimInFlight?: boolean }} [options] - `reclaimInFlight` is set only when this run
   *   removed an abandoned run claim, so an entry's fresh `inFlightAt` cannot belong to a live runner.
   * @returns {Promise<{ entry: object | null, busy: boolean, resumed: boolean }>}
   */
  async function claimNextDeferredEntry(eligibleSnapshots, options = {}) {
    const reclaimInFlight = options.reclaimInFlight === true
    let outcome
    try {
      outcome = await withQueueMutation(async () => {
      const document = await readDeferredStrict(config.deferredFile)
      const entry = document.entries.find((candidate) => {
        // Eligibility is an id snapshot taken when this run claimed the queue, not a wall-clock
        // comparison: a partially executed (or mid-run queued) entry is excluded by identity, and a
        // clock rollback cannot starve an old entry forever.
        if (eligibleSnapshots.get(candidate.id) !== deferredEntrySnapshotKey(candidate)) return false
        // Reclaiming an entry that already carries `inFlightAt` is normally limited to the stale
        // window. A run claim this run just proved abandoned lifts that limit: its in-flight marker
        // cannot belong to another live runner.
        const claimable = reclaimInFlight
          || candidate.inFlightAt === null
          || candidate.inFlightAt === undefined
          || now() - candidate.inFlightAt > DEFERRED_CLAIM_STALE_MS
        return claimable
      })
      if (entry === undefined) return { entry: null, resumed: false }
      const resumed = entry.inFlightAt !== null && entry.inFlightAt !== undefined
      const entries = document.entries.map((candidate) => (
        candidate.id === entry.id ? { ...candidate, inFlightAt: now() } : candidate
      ))
      await writeDeferred(config.deferredFile, { entries, retained: document.retained, lastRun: document.lastRun })
      return { entry: { ...entry, inFlightAt: now() }, resumed }
      })
    } catch {
      // A queue write failure must end the run quietly (the next start retries) rather than reject
      // plugin activation.
      return { entry: null, busy: true, resumed: false }
    }
    if (outcome === 'busy') return { entry: null, busy: true, resumed: false }
    return { entry: outcome.entry, busy: false, resumed: outcome.resumed === true }
  }

  /**
   * Remove one executed entry from the queue and retain it when it did not succeed, so the user can
   * requeue or drop it from «上次未完成».
   * @param {object} entry - claimed entry.
   * @param {object} result - start-up result for it.
   * @returns {Promise<boolean>} whether the finalization was persisted.
   */
  async function finalizeDeferredEntry(entry, result) {
    try {
      const outcome = await withQueueMutation(async () => {
        const document = await readDeferredStrict(config.deferredFile)
        const entries = document.entries.filter((candidate) => candidate.id !== entry.id)
        let retained = document.retained
        if (result.status === 'skipped' || result.status === 'failed') {
          retained = [
            ...retained,
            {
              at: now(),
              status: result.status,
              code: result.code ?? null,
              reason: result.reason ?? '',
              entry: { ...entry, inFlightAt: null },
            },
          ].slice(-DEFERRED_RETAINED_MAX)
        }
        await writeDeferred(config.deferredFile, { entries, retained, lastRun: document.lastRun })
        return true
      })
      return outcome === true
    } catch {
      // The work ran; a queue write failure must be reported (`persistenceError`) instead of aborting
      // the whole startup run.
      return false
    }
  }

  /**
   * Split a queued entry's roots into executable and blocked sets (0.6.3 partial execution).
   *
   * Only blockers that attribute to a **queued root target** can be split off: a blocked explicit
   * session/workspace root stays queued while the rest runs. A blocker on a swept-in item (a subagent
   * log or a session pulled in by `includeSessions`) cannot be isolated without changing what the
   * user reviewed, so such an entry is not split at all.
   * @param {{ kind: string, id: string }[]} targets - queued root targets.
   * @param {object[]} blockers - plan blockers.
   * @returns {{ keep: { kind: string, id: string }[], blocked: { kind: string, id: string }[], code: string | null } | null}
   */
  function splitDeferredTargets(targets, blockers) {
    /** @type {Set<string>} */
    const blockedKeys = new Set()
    /** @type {{ kind: string, id: string }[]} */
    const blocked = []
    let code = null
    for (const entry of Array.isArray(blockers) ? blockers : []) {
      const kind = typeof entry?.sessionId === 'string' && entry.sessionId !== ''
        ? 'session'
        : (typeof entry?.workspaceId === 'string' && entry.workspaceId !== '' ? 'workspace' : null)
      const id = kind === 'session' ? entry.sessionId : (kind === 'workspace' ? entry.workspaceId : null)
      if (kind === null || id === null) return null
      const key = `${kind}:${id}`
      const isQueuedRoot = targets.some((target) => target.kind === kind && target.id === id)
      if (!isQueuedRoot) return null
      if (blockedKeys.has(key)) continue
      blockedKeys.add(key)
      blocked.push({ kind, id })
      if (code === null && typeof entry.code === 'string') code = entry.code
    }
    if (blocked.length === 0) return null
    const keep = targets.filter((target) => !blockedKeys.has(`${target.kind}:${target.id}`))
    return { keep, blocked, code }
  }

  /**
   * Persist a partially executed entry as a smaller queue entry holding only its blocked roots.
   * The original `reviewedItems` set is kept (a superset is safe for the drift guard) and
   * The claimed entry id is removed from this run's eligible set, so the same run cannot claim the
   * remainder again.
   * @param {object} entry - claimed queue entry.
   * @param {{ kind: string, id: string }[]} retainedTargets - blocked roots.
   * @returns {Promise<boolean>} whether the queue was updated.
   */
  async function requeueDeferredRemainder(entry, retainedTargets) {
    try {
      const outcome = await withQueueMutation(async () => {
        const document = await readDeferredStrict(config.deferredFile)
        let found = false
        const entries = document.entries.map((candidate) => {
          if (candidate.id !== entry.id) return candidate
          found = true
          const targets = retainedTargets.map((target) => ({ kind: target.kind, id: target.id }))
          const targetKeys = new Set(targets.map((target) => `${target.kind}:${target.id}`))
          const anchor = candidate.confirmedDirectory && typeof candidate.confirmedDirectory === 'object'
            ? candidate.confirmedDirectory
            : null
          // The queued typed-name anchor only authorizes the one workspace directory it named. If that
          // root already ran (or was not part of this attempt), the remainder must not be validated
          // against it at the next start.
          const keepAnchor = anchor !== null && typeof anchor.workspaceId === 'string'
            && targetKeys.has(`workspace:${anchor.workspaceId}`)
          return {
            ...candidate,
            targets,
            inFlightAt: null,
            ...(keepAnchor ? {} : { confirmedDirectory: null, confirmationText: null }),
          }
        })
        if (!found) return true
        await writeDeferred(config.deferredFile, { entries, retained: document.retained, lastRun: document.lastRun })
        return true
      })
      return outcome === true
    } catch {
      return false
    }
  }

  /**
   * Clear a stale in-flight marker after a failed finalization so the next start retries instead of
   * waiting out `DEFERRED_CLAIM_STALE_MS`. Idempotent: an entry already removed is fine.
   * @param {object} entry - claimed queue entry.
   * @returns {Promise<boolean>}
   */
  async function releaseDeferredClaim(entry) {
    try {
      const outcome = await withQueueMutation(async () => {
        const document = await readDeferredStrict(config.deferredFile)
        let found = false
        const entries = document.entries.map((candidate) => {
          if (candidate.id !== entry.id) return candidate
          found = true
          return { ...candidate, inFlightAt: null }
        })
        if (!found) return true
        await writeDeferred(config.deferredFile, { entries, retained: document.retained, lastRun: document.lastRun })
        return true
      })
      return outcome === true
    } catch {
      return false
    }
  }

  /**
   * Apply one queued entry through the same plan/admission/execute pipeline a user-clicked deletion
   * uses, so every safety rule (blockers, liveness, path validation) still applies.
   * @param {object} entry - stored queue entry.
   * @returns {Promise<object>} one last-run result.
   */
  /**
   * Verify the plan still targets the exact directory whose typed name was confirmed (queue-time
   * identity anchor). A mismatch is a skip, never a guess.
   * @param {object} entry - queued entry.
   * @param {object} planPayload - freshly built plan.
   * @returns {Promise<{ code: string, message: string } | null>}
   */
  async function checkConfirmedDirectory(entry, planPayload) {
    const anchor = entry.confirmedDirectory
    if (anchor === null || anchor === undefined) return null
    const item = planPayload.items.find((candidate) => candidate.kind === 'workspace-dir' && candidate.id === anchor.workspaceId)
    if (item === undefined) {
      return { code: 'PATH_CHANGED', message: 'The directory whose deletion was confirmed is no longer part of the reviewed plan.' }
    }
    const directory = await canonicalizeDirectory(item.path)
    if (!directory.ok || !samePath(directory.path, anchor.path)) {
      return { code: 'PATH_CHANGED', message: 'The confirmed directory was replaced or moved since it was queued.' }
    }
    const stat = await fs.lstat(directory.path).catch(() => null)
    if (stat === null) {
      return { code: 'PATH_CHANGED', message: 'The confirmed directory disappeared before the queued deletion ran.' }
    }
    if (anchor.device !== null && typeof stat.dev === 'number' && stat.dev !== anchor.device) {
      return { code: 'PATH_CHANGED', message: 'The confirmed directory is on a different file-system device now.' }
    }
    if (anchor.inode !== null && typeof stat.ino === 'number' && stat.ino !== anchor.inode) {
      return { code: 'PATH_CHANGED', message: 'The confirmed directory was replaced by a different directory since it was queued.' }
    }
    return null
  }

  /**
   * Prove every named Session is currently writable, i.e. no live writer in another process holds
   * it. The persistence backend's single-writer claim is the authority (SPEC §5.2).
   *
   * This is the only cross-process liveness signal DSH exposes: the in-process `sessions`/`agents`
   * services cannot see a Session opened by a second Host sharing `$DSH_HOME`.
   * @param {string[]} ids - session ids to prove writable.
   * @param {{ signal?: { aborted?: boolean }, deadline?: number }} [options] - caller cancellation and
   *   an absolute epoch-ms deadline. Exceeding the deadline answers a `timedOut` failure instead of a
   *   partial success: the caller must then fail closed.
   * @returns {Promise<{ code: string, message: string, sessionId: string | null, timedOut?: true } | null>} the first refusal.
   */
  async function probeSessionWritability(ids, options = {}) {
    if (typeof deps.sessionPersistence?.open !== 'function') return null
    for (const id of ids) {
      throwIfAborted(options.signal, 'The session write-lease probe was cancelled.')
      if (typeof options.deadline === 'number' && now() > options.deadline) {
        return {
          code: 'IO_ERROR',
          message: 'The stored-session write leases could not all be verified within the inspection budget.',
          sessionId: null,
          timedOut: true,
        }
      }
      let handle
      try {
        handle = await deps.sessionPersistence.open(id, 'write')
      } catch (error) {
        const name = error instanceof Error ? error.name : ''
        const message = error instanceof Error ? error.message : String(error)
        if (isSessionOwnedError(error)) {
          return { code: 'SESSION_LIVE', message: `Session "${id}" is held live by another process; its log is left untouched.`, sessionId: id }
        }
        // A log that is already missing, unreadable, or corrupt is not held by a live writer: the
        // backend claims its write lease before reading the log, and an ownership conflict would
        // have been reported first. There is nothing a live writer could corrupt, and a cleanup
        // plugin must still be able to remove such a log (SPEC §5.2). The per-item re-check below
        // handles a directory that vanished in the meantime (`dirGone` → `deleted` with bytes 0).
        if (/^Session.*(?:NotFound|Corrupt(?:ion)?|FormatUnsupported)Error$/.test(name) || error?.code === 'ENOENT') {
          continue
        }
        return { code: 'IO_ERROR', message: `Session "${id}" could not be verified as writable: ${message}`, sessionId: id }
      }
      try {
        if (typeof handle?.close === 'function') await handle.close()
      } catch {
        /* releasing the probe claim is best effort; a failed release only delays the next attempt */
      }
    }
    return null
  }

  /**
   * Whether a persistence error means the session is already owned by an active writer (another
   * process or this process' own handle). Both the shipped error name and its message are checked:
   * a backend that wraps the error still has to answer `SESSION_LIVE`, never a generic I/O failure.
   * @param {unknown} error - thrown by `open('write')` / `reserveDeletion`.
   * @returns {boolean}
   */
  function isSessionOwnedError(error) {
    const name = error instanceof Error ? error.name : ''
    const message = error instanceof Error ? error.message : String(error)
    return /AlreadyOwned|ALREADY_OWNED|already owned/i.test(`${name} ${message}`)
  }

  /**
   * Whether a persistence error means the backend does not support deletion at all (the SQLite
   * backend's `SESSION_DELETE_UNSUPPORTED`, or any wrapping error that keeps the code/message).
   * @param {unknown} error - thrown by `reserveDeletion`.
   * @returns {boolean}
   */
  function isSessionDeleteUnsupportedError(error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    const message = error instanceof Error ? error.message : String(error)
    return code === 'SESSION_DELETE_UNSUPPORTED'
      || /SESSION_DELETE_UNSUPPORTED/.test(message)
      || /does not support deletion/i.test(message)
  }

  /**
   * The persistence backend's reported capabilities, or null when the Host is too old to expose
   * them. A throwing probe degrades to "no capability information" instead of failing every read;
   * the delete boundary below still fails closed through `reserveDeletion`.
   * @returns {{ delete?: boolean } | null}
   */
  function sessionPersistenceCapabilities() {
    const persistence = deps.sessionPersistence
    if (persistence === null || persistence === undefined || typeof persistence !== 'object') return null
    const capabilities = persistence.capabilities
    if (typeof capabilities !== 'function') return null
    try {
      const reported = capabilities.call(persistence)
      return reported !== null && typeof reported === 'object' ? reported : null
    } catch {
      return null
    }
  }

  /**
   * Whether the persistence backend explicitly reports that it cannot delete stored sessions
   * (`capabilities().delete === false`, e.g. the SQLite backend). Absent/older capability surfaces
   * answer false so the historical file path keeps working.
   * @returns {boolean}
   */
  function sessionDeletionUnsupported() {
    return sessionPersistenceCapabilities()?.delete === false
  }

  /**
   * Take the official per-session deletion reservation, or fall back to the historical write-lease
   * probe on a Host that predates `reserveDeletion` (DSH 0.3.x). 0.3 never gains a synthetic
   * reservation: the open/close probe is all that Host offers.
   *
   * A reservation holds the cross-process write lock for the whole deletion, closing the window the
   * old open-then-close probe left open. Permanent deletion then goes through `reservation.delete()`
   * (the backend also forgets its cached listing entries); the trash mode moves the directory while
   * the reservation is still held and the caller releases it.
   * @param {string} id - session id.
   * @param {{ signal?: { aborted?: boolean }, skipProbe?: boolean }} [options] - caller cancellation;
   *   `skipProbe` only skips the old-host fallback probe (the start-up run already proved the lease).
   * @returns {Promise<{ ok: true, reservation: object | null } | { ok: false, code: string, message: string }>}
   */
  async function acquireDeletionReservation(id, options = {}) {
    throwIfAborted(options.signal, 'The session deletion reservation was cancelled.')
    if (sessionDeletionUnsupported()) {
      return {
        ok: false,
        code: 'SESSION_NOT_DELETABLE',
        message: `The session persistence backend reports that it does not support deletion, so session "${id}" was left untouched.`,
      }
    }
    const persistence = deps.sessionPersistence
    const reserve = persistence?.reserveDeletion
    if (typeof reserve === 'function') {
      let reservation
      try {
        reservation = await reserve.call(persistence, id, { signal: options.signal })
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw new DomainError('CANCELLED', 'The session deletion reservation was cancelled.')
        }
        if (isSessionOwnedError(error)) {
          return { ok: false, code: 'SESSION_LIVE', message: `Session "${id}" is held live by another process; its log is left untouched.` }
        }
        if (isSessionDeleteUnsupportedError(error) || sessionDeletionUnsupported()) {
          return {
            ok: false,
            code: 'SESSION_NOT_DELETABLE',
            message: `Session "${id}" cannot be deleted by its persistence backend: ${errorMessage(error)}`,
          }
        }
        return { ok: false, code: 'IO_ERROR', message: `Session "${id}" could not be reserved for deletion: ${errorMessage(error)}` }
      }
      if (
        reservation === null
        || typeof reservation !== 'object'
        || typeof reservation.delete !== 'function'
        || typeof reservation.release !== 'function'
      ) {
        try {
          await reservation?.release?.()
        } catch {
          /* an unusable reservation cannot be recovered; releasing what exists is best effort */
        }
        return { ok: false, code: 'IO_ERROR', message: `The persistence backend returned an unusable deletion reservation for session "${id}".` }
      }
      return { ok: true, reservation }
    }
    if (options.skipProbe === true) return { ok: true, reservation: null }
    const refusal = await probeSessionWritability([id], { signal: options.signal })
    if (refusal !== null) return { ok: false, code: refusal.code, message: refusal.message }
    return { ok: true, reservation: null }
  }

  /**
   * Probe every stored session that references a workspace, in bounded chunks, until one refusal or
   * the plan's inspection budget is exhausted. Chunking keeps the event loop responsive and makes the
   * budget/cancellation observable between chunks; it does NOT silently truncate the set — a tail
   * that could not be checked fails the operation closed.
   * @param {string[]} ids - every non-live inside-session id.
   * @param {{ signal?: { aborted?: boolean }, budgetMs?: number }} [options] - caller cancellation and budget.
   * @returns {Promise<{ timedOut: boolean, refusal: { code: string, message: string, sessionId: string | null } | null }>}
   */
  async function probeWorkspaceSessions(ids, options = {}) {
    const budgetMs = positiveInteger(options.budgetMs, config.scanTimeoutMs)
    const deadline = now() + budgetMs
    for (let offset = 0; offset < ids.length; offset += WORKSPACE_PROBE_CHUNK) {
      throwIfAborted(options.signal, 'The workspace write-lease probe was cancelled.')
      if (now() > deadline) {
        return {
          timedOut: true,
          refusal: {
            code: 'IO_ERROR',
            message: `Whether the ${String(ids.length)} stored session(s) inside this workspace directory are in use could not be verified within the ${String(budgetMs)} ms inspection budget. Nothing was deleted.`,
            sessionId: null,
          },
        }
      }
      const refusal = await probeSessionWritability(ids.slice(offset, offset + WORKSPACE_PROBE_CHUNK), {
        signal: options.signal,
        deadline,
      })
      if (refusal !== null) {
        if (refusal.timedOut === true) {
          return {
            timedOut: true,
            refusal: {
              code: 'IO_ERROR',
              message: `Whether the ${String(ids.length)} stored session(s) inside this workspace directory are in use could not be verified within the ${String(budgetMs)} ms inspection budget. Nothing was deleted.`,
              sessionId: null,
            },
          }
        }
        return { timedOut: false, refusal }
      }
    }
    return { timedOut: false, refusal: null }
  }

  /**
   * Probe every Session a retained plan is about to delete. Items whose log directory is already
   * gone have nothing to corrupt, so they are skipped (their deletion is registration-only).
   * @param {object} planPayload - freshly built plan.
   * @returns {Promise<{ code: string, message: string, sessionId: string } | null>}
   */
  async function probePlannedSessionWritability(planPayload) {
    const ids = planPayload.items
      .filter((item) => item.kind === 'session' && typeof item.path === 'string')
      .map((item) => item.id)
    return probeSessionWritability(ids)
  }

  /**
   * Whether every target one queued entry was reviewed for is already gone (`stat`/`registry.get`
   * answer undefined). Used only for an entry this run reclaimed from a crashed runner: the previous
   * start may have finished the deletion and died before finalizing the queue, so the targets'
   * absence means "already applied", not "failed". Both the queued roots (`entry.targets`) and the
   * frozen reviewed item set (`entry.reviewedItems`, which includes a workspace's swept member
   * sessions) must be gone: a workspace registration can disappear while a member Session log
   * survives a failed run, and dropping that entry would silently lose the retry. A throwing probe
   * counts as "still there" (fail closed).
   * @param {object} entry - queued entry.
   * @returns {Promise<boolean>}
   */
  async function deferredEntryTargetsAllGone(entry) {
    const targets = Array.isArray(entry.targets) ? entry.targets : []
    const reviewedItems = Array.isArray(entry.reviewedItems) ? entry.reviewedItems : []
    // Older queue entries carry no reviewed set; their roots are the fallback.
    const checks = [...targets, ...reviewedItems]
    if (checks.length === 0) return false
    for (const target of checks) {
      if (target?.kind === 'session') {
        if (typeof target.id !== 'string' || target.id === '') return false
        let snapshot
        try {
          snapshot = await deps.sessionPersistence.stat(target.id)
        } catch {
          return false
        }
        if (snapshot !== undefined && snapshot !== null) return false
      } else if (target?.kind === 'workspace' || target?.kind === 'workspace-dir') {
        if (typeof target.id !== 'string' || target.id === '') return false
        let entity
        try {
          entity = registry().get(target.id)
        } catch {
          return false
        }
        if (entity !== undefined && entity !== null) return false
      } else {
        return false
      }
    }
    return true
  }

  /**
   * Audit detail for an entry a previous run already applied before the queue could be finalized
   * (P2-11). The files are gone, so no path or display name can be read; the reviewed item set is the
   * best record of what the recovered completion covered, at least one item per reviewed target.
   * Older entries without `reviewedItems` fall back to their queued roots.
   * @param {object} entry - queued entry.
   * @returns {object[]}
   */
  function deferredAlreadyAppliedAuditItems(entry) {
    const status = entry.mode === 'permanent' ? 'deleted' : 'trashed'
    const reviewedItems = Array.isArray(entry.reviewedItems) ? entry.reviewedItems : []
    const targets = Array.isArray(entry.targets) ? entry.targets : []
    const source = reviewedItems.length > 0 ? reviewedItems : targets
    const items = []
    for (const target of source) {
      if (typeof target?.kind !== 'string' || target.kind === '') continue
      if (typeof target?.id !== 'string' || target.id === '') continue
      items.push({
        kind: target.kind === 'workspace' ? 'workspace-dir' : target.kind,
        id: target.id,
        status,
        code: null,
      })
    }
    return items
  }

  /**
   * Carry the execution-pre-known path/display name and each failure's message into the audit record
   * for a start-up run, mirroring the immediate plan's audit detail (P2-9/P2-11). The `lastRun`
   * result keeps its frozen item shape; these details are only for the audit log.
   * @param {object[]} plannedItems - internal plan record items. They carry the Session display name
   *   (`trashTitle`) and the workspace `title`; the wire plan deliberately has `title: null` for
   *   sessions.
   * @param {object[]} items - executed wire item results.
   * @returns {object[]}
   */
  function deferredAuditItems(plannedItems, items) {
    const plannedById = new Map()
    for (const planned of Array.isArray(plannedItems) ? plannedItems : []) {
      if (typeof planned?.kind === 'string' && typeof planned?.id === 'string') {
        plannedById.set(`${planned.kind}:${planned.id}`, planned)
      }
    }
    return items.map((item) => {
      const planned = plannedById.get(`${item.kind}:${item.id}`)
      // Immediate audits use the display name (the trash title for a Session, the workspace title
      // for a directory), not the SessionHeader title. Mirror that instead of reading `planned.title`,
      // which is always null on the wire session item.
      const plannedTitle = planned?.kind === 'workspace-dir'
        ? (typeof planned?.title === 'string' ? planned.title : null)
        : (typeof planned?.trashTitle === 'string' ? planned.trashTitle : null)
      return {
        kind: item.kind,
        id: item.id,
        status: item.status,
        code: typeof item.error?.code === 'string' && item.error.code !== '' ? item.error.code : null,
        ...(typeof planned?.path === 'string' && planned.path !== '' ? { path: planned.path } : {}),
        ...(typeof plannedTitle === 'string' && plannedTitle !== '' ? { title: plannedTitle } : {}),
        ...(typeof item.error?.message === 'string' && item.error.message !== '' ? { message: item.error.message } : {}),
      }
    })
  }

  async function runDeferredEntry(entry, options = {}) {
    const resumed = options.resumed === true
    const base = { entryId: String(entry.id ?? ''), mode: entry.mode === 'permanent' ? 'permanent' : 'trash', targets: entry.targets }
    /** @type {{ kind: string, id: string }[]} */
    const retainedTargets = []
    /** @type {string | null} */
    let retainedCode = null
    let remainingTargets = Array.isArray(entry.targets)
      ? entry.targets.map((target) => ({ kind: target.kind, id: target.id }))
      : []
    try {
      /** @type {object | null} */
      let planned = null
      // Up to two split rounds plus a final planning pass: each round removes roots blocked in the
      // current plan, and the last pass proves the remainder is executable (a blocker the reduced
      // plan reveals would otherwise leave a deletable remainder unexecuted).
      for (let attempt = 0; attempt < 3 && planned === null; attempt += 1) {
        const attempted = await plan({
          targets: remainingTargets,
          mode: base.mode,
          includeSessions: entry.includeSessions !== false,
          includeDescendants: entry.includeDescendants !== false,
        }, { probeSessionWritability: false })
        if (!attempted.ok) {
          // A run reclaimed from a crashed runner may have deleted every target and died before
          // finalizing the queue. Re-deriving the plan then fails because the target no longer
          // exists; that is completion, not failure, when every queued target is really gone. If
          // only some are gone, keep the ordinary failure/retained behavior.
          const failureCode = attempted.error?.code
          if (
            resumed
            && (failureCode === 'UNKNOWN_SESSION' || failureCode === 'UNKNOWN_WORKSPACE')
            && await deferredEntryTargetsAllGone(entry)
          ) {
            return {
              outcome: {
                ...base,
                status: base.mode === 'permanent' ? 'deleted' : 'trashed',
                code: 'DEFERRED_ALREADY_APPLIED',
                reason: 'Every target of this entry is already gone; a previous start applied it before the queue could be finalized.',
                bytes: 0,
              },
              // A recovered completion must not be an audit blank: name the reviewed items the
              // previous run covered, with the mode's terminal status (P2-11).
              auditItems: deferredAlreadyAppliedAuditItems(entry),
            }
          }
          return { outcome: { ...base, status: 'failed', code: attempted.error.code, reason: attempted.error.message }, auditItems: [] }
        }
        const blockers = Array.isArray(attempted.plan.blockers) ? attempted.plan.blockers : []
        if (blockers.length === 0) {
          planned = attempted
          break
        }
        const split = splitDeferredTargets(remainingTargets, blockers)
        if (split === null) {
          // A blocker that cannot be attributed to a queued root means "leave the whole entry alone".
          // Nothing has been executed, so the queue keeps the original promise intact.
          return {
            outcome: { ...base, status: 'skipped', code: blockers[0].code, reason: blockers[0].message },
          }
        }
        retainedTargets.push(...split.blocked)
        if (retainedCode === null) retainedCode = split.code
        remainingTargets = split.keep
        if (remainingTargets.length === 0) {
          // Every queued root is blocked right now; splitting cannot execute anything, so the
          // untouched entry is reported skipped and kept for review (the retained list), never
          // partially rewritten.
          return {
            outcome: {
              ...base,
              status: 'skipped',
              code: blockers[0].code,
              reason: `All ${split.blocked.length} queued target(s) are blocked; nothing was deleted, and the entry is kept as a skipped entry for review.`,
            },
          }
        }
      }
      if (planned === null) {
        return {
          outcome: { ...base, status: 'skipped', code: retainedCode ?? 'SESSION_LIVE', reason: 'The queued targets are still blocked; nothing was deleted, and the entry is kept as a skipped entry for review.' },
        }
      }
      // The startup run re-derives the plan, which can drift from what the user reviewed (sessions
      // created after the review, tools/subagents). Refuse to delete anything that was not on the
      // reviewed set; a reviewed item that merely vanished is fine to skip (it is already gone).
      if (Array.isArray(entry.reviewedItems) && entry.reviewedItems.length > 0) {
        const reviewed = new Set(entry.reviewedItems.map((item) => `${item.kind}:${item.id}`))
        const unexpected = planned.plan.items.filter((item) => !reviewed.has(`${item.kind}:${item.id}`))
        if (unexpected.length > 0) {
          return {
            outcome: {
              ...base,
              status: 'skipped',
              code: 'DEFERRED_TARGETS_CHANGED',
              reason: `The deletion set changed since it was queued (${unexpected.length} unreviewed item(s) would be deleted: ${unexpected.slice(0, 3).map((item) => item.id).join(', ')}). Review and queue it again.`,
            },
          }
        }
      }
      // Permanent mode also proves it is deleting the directory whose typed name was confirmed: the
      // name alone would accept a directory replaced in place, or a different workspace with the same
      // final segment.
      const identityFailure = await checkConfirmedDirectory(entry, planned.plan)
      if (identityFailure !== null) {
        return { outcome: { ...base, status: 'skipped', code: identityFailure.code, reason: identityFailure.message } }
      }
      // Cross-process liveliness: another Host (a different profile sharing this $DSH_HOME) may hold a
      // queued session's write handle. Our own process's liveness checks cannot see it, so prove the
      // session is writable right now — the persistence backend's single-writer lock is the authority.
      const writabilityFailure = await probePlannedSessionWritability(planned.plan)
      if (writabilityFailure !== null) {
        return { outcome: { ...base, status: 'skipped', code: writabilityFailure.code, reason: writabilityFailure.message } }
      }
      const confirmation = planned.plan.confirmation
      const confirmationText = typeof entry.confirmationText === 'string' ? entry.confirmationText : ''
      if (confirmation !== null && confirmationText !== confirmation.expected) {
        return { outcome: { ...base, status: 'skipped', code: 'CONFIRMATION_REQUIRED', reason: 'The typed confirmation recorded with this queued deletion no longer matches the plan.' } }
      }
      // `execute` consumes (deletes) the retained plan record, and the wire plan deliberately carries
      // `title: null` for sessions. Read the internal record — it holds each Session's display name
      // (`trashTitle`) — before the call so the start-up audit matches the immediate one (P2-11).
      const planId = planned.plan.planId
      const retainedPlan = plans.get(planId) ?? null
      const executed = await execute({
        planId,
        ...(confirmation === null ? {} : { confirmationText }),
      }, { audit: false, skipSessionWritabilityProbe: true })
      if (!executed.ok) {
        return { outcome: { ...base, status: 'failed', code: executed.error.code, reason: executed.error.message } }
      }
      const items = executed.result.items
      const failed = items.filter((item) => item.status === 'failed')
      const succeeded = items.length - failed.length
      // A queued root that was actually attempted and failed (I/O, registry write, ...) must not
      // silently fall out of the queue: when the sibling part succeeded, keep it with the blocked
      // roots so the next start can retry it and the user keeps a retry entry.
      if (succeeded > 0) {
        const retainedKeys = new Set(retainedTargets.map((target) => `${target.kind}:${target.id}`))
        const queuedRootKeys = new Set((Array.isArray(entry.targets) ? entry.targets : []).map((target) => `${target.kind}:${target.id}`))
        for (const item of failed) {
          const key = `${item.kind}:${item.id}`
          if (queuedRootKeys.has(key) === false || retainedKeys.has(key)) continue
          retainedKeys.add(key)
          retainedTargets.push({ kind: item.kind, id: item.id })
          if (retainedCode === null && typeof item.error?.code === 'string') retainedCode = item.error.code
        }
      }
      // The summary must describe what actually happened: a trash-mode plan whose only item was an
      // unmaterialized session is `deleted` (nothing was moved to the trash), not `trashed`.
      const trashed = items.filter((item) => item.status === 'trashed').length
      // Audit/last-run truth: `targets` is what this attempt actually executed (the blocked roots it
      // skipped must not be reported as deleted), and the bytes/entry ids come from the real result.
      const executedTargets = Array.isArray(planned.plan.targets)
        ? planned.plan.targets.map((target) => ({ kind: String(target.kind), id: String(target.id) }))
        : []
      const executedEntryIds = items
        .map((item) => item.entryId)
        .filter((entryId) => typeof entryId === 'string' && entryId !== '')
      const auditItems = deferredAuditItems(retainedPlan?.items ?? planned.plan.items, items)
      const outcome = {
        ...base,
        status: succeeded === 0 ? 'failed' : (trashed > 0 ? 'trashed' : 'deleted'),
        items: items.map((item) => ({ kind: item.kind, id: item.id, status: item.status })),
        targets: executedTargets.length > 0 ? executedTargets : base.targets,
        bytes: typeof executed.result.totals?.bytes === 'number' && executed.result.totals.bytes > 0
          ? executed.result.totals.bytes
          : 0,
        ...(executedEntryIds.length > 0 ? { entryIds: executedEntryIds.slice(0, 64) } : {}),
        ...(failed.length > 0 ? { code: failed[0].error?.code ?? 'IO_ERROR', reason: `${failed.length} of ${items.length} item(s) failed` } : {}),
      }
      if (retainedTargets.length > 0 && succeeded > 0) {
        // Partial success: the blocked roots stay queued, the rest is really gone. The result says so
        // instead of pretending the whole entry was applied.
        outcome.retainedTargets = retainedTargets.map((target) => ({ kind: target.kind, id: target.id }))
        if (typeof outcome.code !== 'string' || outcome.code === '') outcome.code = retainedCode
        const retainedText = `${retainedTargets.length} queued target(s) are still blocked or failed and stay queued: ${retainedTargets.slice(0, 3).map((target) => target.id).join(', ')}`
        outcome.reason = typeof outcome.reason === 'string' && outcome.reason !== ''
          ? `${outcome.reason}; ${retainedText}`
          : retainedText
      }
      return {
        outcome,
        auditItems,
        ...(retainedTargets.length > 0 && succeeded > 0
          ? { retainedTargets: retainedTargets.map((target) => ({ kind: target.kind, id: target.id })) }
          : {}),
      }
    } catch (error) {
      return { outcome: { ...base, status: 'failed', code: error instanceof DomainError ? error.code : 'INTERNAL', reason: errorMessage(error) }, auditItems: [] }
    }
  }

  // #endregion

  // #region trash ------------------------------------------------------------------------------

  /**
   * The nearest existing ancestor's device id, used to predict `EXDEV` at plan time. Walking up
   * stops at the filesystem root; an unreadable chain reports null (trash unusable, not safe).
   * @param {string} targetPath - absolute path to probe.
   * @returns {Promise<number | null>}
   */
  async function nearestExistingDevice(targetPath) {
    let current = path.resolve(targetPath)
    for (let depth = 0; depth < MAX_DEVICE_PROBE_DEPTH; depth += 1) {
      try {
        const stat = await fs.stat(current)
        return typeof stat.dev === 'number' ? stat.dev : null
      } catch {
        /* try the parent */
      }
      const parent = path.dirname(current)
      if (parent === current) return null
      current = parent
    }
    return null
  }

  /**
   * Validate a candidate state root (backlog 2.5) against the resolved home and every registered
   * workspace path. A registry failure fails closed.
   * @param {string} candidate - absolute candidate root.
   * @returns {{ ok: true, path: string } | { ok: false, code: string, message: string }}
   */
  function checkStateRoot(candidate) {
    let workspaces
    try {
      const listed = registry().list()
      workspaces = []
      for (const entity of Array.isArray(listed) ? listed : []) {
        const info = workspaceDirectoryInfo(entity)
        for (const directory of info.directories.length > 0 ? info.directories : (info.main !== '' ? [info.main] : [])) {
          if (typeof directory === 'string' && directory !== '') workspaces.push(directory)
        }
      }
    } catch (error) {
      return { ok: false, code: STATE_ROOT_CODE, message: `Registered workspaces could not be listed: ${errorMessage(error)}` }
    }
    return validateStateRoot(candidate, { home: dshHome(), workspaces })
  }

  /** @returns {Promise<void>} */
  async function ensureTrashRoot() {
    // Re-checked before every use: a workspace registered after the setting was saved may now overlap.
    const checked = checkStateRoot(config.trashRoot)
    if (!checked.ok) throw new DomainError('TRASH_UNAVAILABLE', `The cleanup trash root is not allowed: ${checked.message}`)
    try {
      await fs.mkdir(config.trashRoot, { recursive: true, mode: 0o700 })
    } catch (error) {
      throw new DomainError('TRASH_UNAVAILABLE', `The cleanup trash root "${config.trashRoot}" is not usable: ${errorMessage(error)}`)
    }
  }

  /**
   * Validate and observe the configured trash root for a read-only route (SPEC §5.7). Every trash
   * route resolves its root through this one helper, so a workspace registered after the setting was
   * saved cannot silently turn `trash.list`/`restore`/`purge`/`open` into an operation on a directory
   * the current registry no longer permits. A root that simply has not been created yet is a legal
   * empty trash; a root that exists but is not a directory is unavailable.
   * @returns {Promise<{ root: string, exists: boolean, realPath: string | null, dev: number | null, ino: number | null }>}
   */
  async function currentTrashRoot() {
    const checked = checkStateRoot(config.trashRoot)
    if (!checked.ok) throw new DomainError('TRASH_UNAVAILABLE', `The cleanup trash root is not allowed: ${checked.message}`)
    const root = checked.path
    let stat
    try {
      stat = await fs.stat(root)
    } catch (error) {
      if (isMissingError(error)) return { root, exists: false, realPath: null, dev: null, ino: null }
      throw new DomainError('TRASH_UNAVAILABLE', `The cleanup trash root "${root}" cannot be inspected: ${errorMessage(error)}`)
    }
    if (!stat.isDirectory()) {
      throw new DomainError('TRASH_UNAVAILABLE', `The cleanup trash root "${root}" is not a directory.`)
    }
    let realPath = root
    try {
      realPath = await fs.realpath(root)
    } catch {
      /* a concurrent replacement: the lexical root is still the path every entry was reviewed under */
    }
    return {
      root,
      exists: true,
      realPath,
      dev: typeof stat.dev === 'number' ? stat.dev : null,
      ino: typeof stat.ino === 'number' ? stat.ino : null,
    }
  }

  /** @param {string} entryDir @returns {Promise<void>} */
  async function discardEntryDirQuietly(entryDir) {
    try {
      await removeTree(entryDir)
    } catch {
      /* a failed cleanup of an empty allocation must not mask the original failure */
    }
  }

  /**
   * `header.origin` of a planned Session item ('subagent' marks a subagent log), or null. The plan
   * item carries `parentSessionId`/`isDescendant` but not the origin, which lives in the snapshot.
   * @param {object} item - a planned session item.
   * @returns {string | null} the origin, or null when the header has none.
   */
  function sessionOriginOf(item) {
    const header = item && item.snapshot && item.snapshot.header ? item.snapshot.header : null
    const origin = header && typeof header.origin === 'string' ? header.origin : null
    return origin !== null && origin !== '' ? origin : null
  }

  /**
   * Move one target into a fresh trash entry and write its metadata.
   *
   * Ordering (SPEC §5.7): allocate the entry dir, `rename` the payload in, then write `meta.json`. A
   * crash between the move and the metadata write leaves a listed-but-unrestorable entry, which the
   * trash list is specified to surface; a *write error* is different, so we roll the payload back
   * when we can rather than leave an entry the user cannot restore.
   *
   * @param {{ kind: 'workspace-dir' | 'session', title: string | null, originalPath: string, workspaceId: string | null, sessionId: string | null, bytes: number, files: number, dirs: number, origin?: string | null, parentSessionId?: string | null, workspaceState?: { title: string | null, sessionIds?: string[], memberTotal?: number, workspaceOrder?: string[] } | null, sessionState?: { pinned: boolean, archived: boolean } | null, workspaceMemberState?: { workspacePath: string, before: string | null, after: string | null } | null }} input
   * @returns {Promise<{ entryId: string, entryDir: string }>}
   */
  async function moveIntoTrash(input) {
    await ensureTrashRoot()
    const label = input.kind === 'workspace-dir'
      ? input.title || lastSegment(input.originalPath)
      : input.title || input.sessionId || lastSegment(input.originalPath)

    /** @type {string | null} */
    let entryDir = null
    /** @type {string | null} */
    let entryId = null
    for (let attempt = 0; attempt < TRASH_ID_ATTEMPTS && entryDir === null; attempt += 1) {
      const candidateId = trashEntryId(now(), label)
      const candidateDir = path.join(config.trashRoot, candidateId)
      try {
        await fs.mkdir(candidateDir, { mode: 0o700 })
        entryId = candidateId
        entryDir = candidateDir
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') {
          throw new DomainError('TRASH_UNAVAILABLE', `Failed to allocate a trash entry: ${errorMessage(error)}`)
        }
      }
    }
    if (entryDir === null || entryId === null) {
      throw new DomainError('TRASH_UNAVAILABLE', 'Could not allocate a unique trash entry id; retry the deletion.')
    }

    const payloadPath = path.join(entryDir, 'payload')
    const movedAt = now()
    const meta = {
      version: TRASH_META_VERSION,
      kind: input.kind,
      title: input.title ?? null,
      originalPath: input.originalPath,
      movedAt,
      bytes: input.bytes,
      files: input.files,
      dirs: input.dirs,
      ...(input.bytesTruncated === true ? { bytesTruncated: true } : {}),
    }
    if (input.workspaceId !== null) meta.workspaceId = input.workspaceId
    if (input.sessionId !== null) meta.sessionIds = [input.sessionId]
    // Session family bookkeeping: the trash list reports these so a subagent log stays recognizable
    // after its parent is gone (SPEC §4.5). Optional, so older entries simply omit them.
    if (typeof input.origin === 'string' && input.origin !== '') meta.origin = input.origin
    if (typeof input.parentSessionId === 'string' && input.parentSessionId !== '') meta.parentSessionId = input.parentSessionId
    // v2 restore state (SPEC §4.5/§5.7): what the trash cannot infer later. A workspace remembers its
    // display title so restoring can register it again; a Session remembers whether it was pinned or
    // archived so restore can put the registry sets back. Optional: a v1 entry simply has none.
    if (input.kind === 'workspace-dir' && input.workspaceState !== undefined && input.workspaceState !== null) {
      meta.workspaceState = {
        title: typeof input.workspaceState.title === 'string' && input.workspaceState.title !== ''
          ? input.workspaceState.title
          : null,
      }
      const memberIds = dedupeStrings((input.workspaceState.sessionIds ?? []).filter((id) => typeof id === 'string')).slice(0, MAX_RESTORE_MEMBERS)
      if (memberIds.length > 0) meta.workspaceState.sessionIds = memberIds
      // A workspace with more members than one snapshot may name still knows its real total. Keep it
      // separate from the bounded id list so a restore can report how many members it omitted
      // instead of silently presenting the truncated list as the whole membership.
      if (
        Number.isSafeInteger(input.workspaceState.memberTotal)
        && input.workspaceState.memberTotal > memberIds.length
      ) {
        meta.workspaceState.memberTotal = input.workspaceState.memberTotal
      }
      const orderIds = dedupeStrings((input.workspaceState.workspaceOrder ?? []).filter((id) => typeof id === 'string')).slice(0, MAX_RESTORE_WORKSPACE_ORDER)
      // One workspace has no relative order to record; keeping the field absent preserves the v2
      // metadata shape for the common single-workspace case.
      if (orderIds.length > 1) meta.workspaceState.workspaceOrder = orderIds
    }
    if (input.kind === 'session' && input.sessionState !== undefined && input.sessionState !== null) {
      meta.sessionState = {
        pinned: input.sessionState.pinned === true,
        archived: input.sessionState.archived === true,
      }
    }
    if (input.kind === 'session' && input.workspaceMemberState !== undefined && input.workspaceMemberState !== null) {
      meta.workspaceMemberState = {
        workspacePath: input.workspaceMemberState.workspacePath,
        before: typeof input.workspaceMemberState.before === 'string' && input.workspaceMemberState.before !== ''
          ? input.workspaceMemberState.before
          : null,
        after: typeof input.workspaceMemberState.after === 'string' && input.workspaceMemberState.after !== ''
          ? input.workspaceMemberState.after
          : null,
      }
    }

    // Prepare the entry before the payload moves: ownership marker first, then metadata. If either
    // write fails, nothing has moved yet and the empty plugin-owned allocation is safe to discard.
    // A crash between the metadata write and the rename leaves a listed entry whose payload is
    // missing (`RESTORE_PAYLOAD_MISSING`) — recoverable-as-a-listing, never a lost payload.
    try {
      await fs.writeFile(
        path.join(entryDir, TRASH_ENTRY_MARKER),
        `${JSON.stringify({ plugin: 'dsh-cleanup', version: TRASH_META_VERSION })}\n`,
        { mode: 0o600 },
      )
      await fs.writeFile(path.join(entryDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 })
    } catch (error) {
      await discardEntryDirQuietly(entryDir)
      throw new DomainError(
        'IO_ERROR',
        `The trash entry could not be prepared, so nothing was moved: ${errorMessage(error)}`,
      )
    }

    try {
      await fs.rename(input.originalPath, payloadPath)
    } catch (error) {
      // The entry contains only the marker and metadata; the payload never moved, so discarding it
      // loses no user data.
      await discardEntryDirQuietly(entryDir)
      if (errorCode(error) === 'EXDEV') {
        throw new DomainError(
          'TRASH_CROSS_DEVICE',
          'The trash is on a different volume, so the directory cannot be moved atomically. Use permanent deletion or configure trashRoot on the same volume.',
        )
      }
      throw new DomainError('IO_ERROR', `Failed to move "${input.originalPath}" into the trash: ${errorMessage(error)}`)
    }
    return { entryId, entryDir }
  }

  /**
   * Read and minimally validate one trash entry's `meta.json`.
   * @param {string} entryDir - entry directory.
   * @returns {Promise<Record<string, any> | null>}
   */
  async function readTrashMeta(entryDir) {
    let text
    try {
      text = await fs.readFile(path.join(entryDir, 'meta.json'), 'utf8')
    } catch {
      return null
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    if (!isPlainObject(parsed) || !isSupportedTrashMetaVersion(parsed.version)) return null
    return parsed
  }

  /**
   * Whether this build understands one metadata layout. v2 added the restore-state snapshot; v1
   * entries written by 0.6.2 and earlier stay listable and restorable.
   * @param {unknown} version - parsed `meta.json` version.
   * @returns {boolean}
   */
  function isSupportedTrashMetaVersion(version) {
    return typeof version === 'number' && Number.isInteger(version)
      && version >= TRASH_META_MIN_VERSION && version <= TRASH_META_VERSION
  }

  /**
   * Strict shape check for a metadata-only (pre-marker) entry written by 0.3.0. Only entries this
   * plugin could have written pass; an arbitrary directory that happens to sit under the configured
   * `trashRoot` does not. This keeps existing trash entries manageable after the marker upgrade
   * without adopting foreign directories.
   * @param {Record<string, any> | null} meta - parsed `meta.json`, or null.
   * @returns {boolean}
   */
  function isValidLegacyTrashMeta(meta) {
    return (
      isPlainObject(meta) &&
      isSupportedTrashMetaVersion(meta.version) &&
      (meta.kind === 'workspace-dir' || meta.kind === 'session') &&
      typeof meta.originalPath === 'string' &&
      path.isAbsolute(meta.originalPath) &&
      typeof meta.movedAt === 'number' &&
      Number.isFinite(meta.movedAt)
    )
  }

  /**
   * Whether one directory under the trash root was created by this plugin.
   *
   * Ownership is proven by the marker file every entry has carried since 0.4.0. Entries written by
   * 0.3.0 are accepted when their `meta.json` has the plugin's strict shape, so an upgrade does not
   * orphan the user's existing trash. A foreign directory is never listed, restored, or purged,
   * even if `trashRoot` was pointed at a directory that already held data (SPEC §5.7).
   * @param {string} entryDir - candidate entry directory.
   * @returns {Promise<boolean>}
   */
  async function isOwnedTrashEntry(entryDir) {
    try {
      const marker = await fs.lstat(path.join(entryDir, TRASH_ENTRY_MARKER))
      if (marker.isFile() && !marker.isSymbolicLink()) return true
    } catch {
      /* legacy entry, a foreign directory, or an unreadable marker */
    }
    return isValidLegacyTrashMeta(await readTrashMeta(entryDir))
  }

  /** @param {string} value @returns {boolean} */
  function isValidTrashEntryId(value) {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= MAX_TRASH_ID_LENGTH &&
      value !== '.' &&
      value !== '..' &&
      !value.includes('/') &&
      !value.includes('\\') &&
      path.basename(value) === value
    )
  }

  /**
   * Enumerate trash entries (directories only; symlinks are never followed).
   * @param {{ cap?: number, root?: { root: string, exists: boolean, realPath: string | null, dev: number | null, ino: number | null } }} [options] - caller-resolved root and entry cap.
   * @returns {Promise<{ names: string[], entryDirs: string[], truncated: boolean, root: object }>}
   */
  async function listTrashDirectories(options = {}) {
    throwIfAborted(options.signal, 'The trash listing was cancelled.')
    const cap = typeof options.cap === 'number' && options.cap > 0 ? options.cap : Infinity
    const root = options.root ?? await currentTrashRoot()
    if (!root.exists) return { names: [], entryDirs: [], truncated: false, root }
    let names
    try {
      names = await fs.readdir(root.root)
    } catch (error) {
      if (isMissingError(error)) return { names: [], entryDirs: [], truncated: false, root }
      throw new DomainError('TRASH_UNAVAILABLE', `The cleanup trash root "${root.root}" cannot be read: ${errorMessage(error)}`)
    }
    const safeNames = []
    const entryDirs = []
    let truncated = false
    // Stable order so a capped listing is deterministic.
    names = [...names].sort()
    for (const name of names) {
      throwIfAborted(options.signal, 'The trash listing was cancelled.')
      if (!isValidTrashEntryId(name)) continue
      const entryDir = path.join(root.root, name)
      let stat
      try {
        stat = await fs.lstat(entryDir)
      } catch {
        continue
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue
      // Only directories this plugin created are trash entries. A `trashRoot` pointed at an
      // existing data directory must never surface those directories as purgeable entries.
      if (!(await isOwnedTrashEntry(entryDir))) continue
      if (safeNames.length >= cap) {
        truncated = true
        break
      }
      safeNames.push(name)
      entryDirs.push(entryDir)
    }
    return { names: safeNames, entryDirs, truncated, root }
  }

  /**
   * Restorability of one entry (SPEC §4.5): the payload must still exist, the original path must be
   * free, and its parent must still be a real directory.
   * @param {string} entryDir - entry directory.
   * @param {Record<string, any> | null} meta - parsed metadata.
   * @returns {Promise<{ restorable: boolean, restorableCode: string | null }>}
   */
  async function restorabilityOf(entryDir, meta) {
    if (meta === null) return { restorable: false, restorableCode: 'RESTORE_ENTRY_UNREADABLE' }
    const originalPath = meta.originalPath
    if (typeof originalPath !== 'string' || !path.isAbsolute(originalPath)) {
      return { restorable: false, restorableCode: 'RESTORE_ENTRY_UNREADABLE' }
    }
    try {
      const payloadStat = await fs.lstat(path.join(entryDir, 'payload'))
      // The list must agree with what restore actually accepts: restore refuses anything that is not a
      // plain directory (symlink or regular file), so the row must say so too.
      if (payloadStat.isSymbolicLink() || !payloadStat.isDirectory()) {
        return { restorable: false, restorableCode: 'RESTORE_PAYLOAD_INVALID' }
      }
    } catch {
      return { restorable: false, restorableCode: 'RESTORE_PAYLOAD_MISSING' }
    }
    try {
      await fs.lstat(originalPath)
      return { restorable: false, restorableCode: 'RESTORE_ORIGINAL_EXISTS' }
    } catch (error) {
      if (!isMissingError(error)) return { restorable: false, restorableCode: 'RESTORE_UNREADABLE' }
    }
    try {
      const parentStat = await fs.lstat(path.dirname(originalPath))
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return { restorable: false, restorableCode: 'RESTORE_ORIGINAL_MISSING' }
      }
    } catch {
      return { restorable: false, restorableCode: 'RESTORE_ORIGINAL_MISSING' }
    }
    return { restorable: true, restorableCode: null }
  }

  // #endregion

  // #region git safety probe -------------------------------------------------------------------

  /** Per-plan budget for all Git probes; past it the remaining probes are skipped silently. */
  const GIT_PLAN_BUDGET_MS = 5000

  /** One Git invocation may take at most this long. */
  const GIT_COMMAND_TIMEOUT_MS = 3000

  /**
   * Run one read-only Git command.
   *
   * The probe is strictly advisory: a missing binary, a non-repository folder, a timeout, or a
   * non-zero exit all resolve to `null`, so the plan degrades to what it was before the probe existed
   * instead of failing or blocking.
   * @param {string[]} args - arguments after the executable.
   * @returns {Promise<string | null>} trimmed stdout, or null.
   */
  function runGit(args) {
    return new Promise((resolve) => {
      try {
        execFile('git', args, {
          timeout: GIT_COMMAND_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
          windowsHide: true,
        }, (error, stdout) => {
          if (error !== null && error !== undefined) {
            resolve(null)
            return
          }
          resolve(typeof stdout === 'string' ? stdout.trim() : null)
        })
      } catch {
        resolve(null)
      }
    })
  }

  /**
   * Read-only dirty/unpushed probe for one planned workspace directory (SPEC §5.4).
   *
   * Returns warnings only; it never blocks and never changes the plan's deletion set.
   * @param {string} workspacePath - canonical directory about to be deleted.
   * @param {string} workspaceId - owning workspace id.
   * @param {{ deadline: number, cache: Map<string, object[]>, now: () => number }} probe - plan budget/cache.
   * @returns {Promise<object[]>} warnings.
   */
  async function gitWarnings(workspacePath, workspaceId, probe) {
    if (config.gitSafetyCheck === false) return []
    if (probe.now() > probe.deadline) return []
    const topLevel = await runGit(['-C', workspacePath, 'rev-parse', '--show-toplevel'])
    if (topLevel === null || topLevel === '') return []
    const root = topLevel
    const cached = probe.cache.get(root)
    if (cached !== undefined) {
      return cached.map((entry) => warning(entry.code, null, workspaceId, entry.message))
    }
    /** @type {object[]} */
    const findings = []
    const status = await runGit(['-C', root, 'status', '--porcelain=v1', '--untracked-files=normal'])
    if (status !== null) {
      const changed = status === '' ? 0 : status.split('\n').filter((line) => line !== '').length
      if (changed > 0) {
        findings.push({
          code: 'WORKSPACE_GIT_DIRTY',
          message: `This repository has ${changed} uncommitted or untracked change(s); deleting the folder loses them.`,
        })
      }
    }
    if (probe.now() <= probe.deadline) {
      const remotes = await runGit(['-C', root, 'remote'])
      if (remotes !== null && remotes !== '') {
        const countText = await runGit(['-C', root, 'rev-list', '--count', 'HEAD', '--not', '--remotes'])
        const count = countText === null ? NaN : Number.parseInt(countText, 10)
        if (Number.isFinite(count) && count > 0) {
          findings.push({
            code: 'WORKSPACE_GIT_UNPUSHED',
            message: `This repository has ${count} commit(s) that are not on any remote.`,
          })
        }
      }
    }
    probe.cache.set(root, findings)
    return findings.map((entry) => warning(entry.code, null, workspaceId, entry.message))
  }

  // #endregion

  // #region workspace inspection ---------------------------------------------------------------

  /**
   * Re-runnable workspace-directory safety inspection shared by inventory, planning and admission.
   *
   * Order follows SPEC §5.3: existence first (a missing directory is a *warning* and a
   * registration-only plan, never a blocker), then symlink / non-directory / canonical-path, then
   * the pure classification codes as-is, then live sessions and cross-device. Every "we cannot prove
   * this is still the registered directory" answer is a blocker.
   *
   * @param {object} entity - workspace registry entity.
   * @param {{ mode?: 'trash' | 'permanent' | null, storedSessions?: object[] | null, insideSessionIds?: string[],
   *   probeGit?: boolean, gitProbe?: object, crossProcessProbe?: boolean, signal?: { aborted?: boolean } }} [options]
   *   plan context. `crossProcessProbe` asks the persistence backend for the write lease on the
   *   Sessions stored under the directory (bounded); only plan/admission enable it.
   * @returns {Promise<{ path: string, directories: string[], extraPaths: string[], missing: boolean, hasGit: boolean, insideSessionIds: string[], liveSessionIds: string[], blockers: object[], warnings: object[], state: 'ok' | 'missing' | 'unsafe', stateCode: string | null, device: number | null, inode: number | null }>}
   */
  async function inspectWorkspace(entity, options = {}) {
    const mode = options.mode ?? null
    const storedSessions = options.storedSessions ?? []
    const directoryInfo = workspaceDirectoryInfo(entity)
    const workspacePath = directoryInfo.main
    const workspaceId = typeof entity.id === 'string' ? entity.id : String(entity.id ?? '')
    /** @type {object[]} */
    const blockers = []
    /** @type {object[]} */
    const warnings = []
    const result = {
      path: workspacePath,
      directories: directoryInfo.directories.length > 0
        ? directoryInfo.directories
        : (workspacePath !== '' ? [workspacePath] : []),
      extraPaths: directoryInfo.extras,
      missing: false,
      hasGit: false,
      insideSessionIds: [],
      liveSessionIds: [],
      blockers,
      warnings,
      state: 'ok',
      stateCode: null,
      device: null,
      inode: null,
    }

    if (directoryInfo.error !== null) {
      // The only environment-read failure code today; kept literal so the SPEC/code audit sees it.
      blockers.push(
        blocker(
          'WORKSPACE_ENVIRONMENT_UNREADABLE',
          null,
          workspaceId,
          'The workspace environment could not be read, so its directory cannot be proven; refusing to delete it.',
        ),
      )
      result.state = 'unsafe'
      result.stateCode = 'WORKSPACE_ENVIRONMENT_UNREADABLE'
      return result
    }

    // A workspace in DSH 0.4 owns a saved environment that may list several directories. This
    // plugin's workspace target is one directory (the environment's main directory). Deleting it
    // and the registration while another registered directory remains would silently orphan that
    // directory and lose its workspace binding, so the whole target is blocked instead. The user
    // removes the extra folders in DSH's Edit workspace dialog first.
    if (directoryInfo.extras.length > 0) {
      blockers.push(
        blocker(
          'WORKSPACE_HAS_EXTRA_DIRECTORIES',
          null,
          workspaceId,
          `The workspace also lists ${directoryInfo.extras.length} additional director${directoryInfo.extras.length === 1 ? 'y' : 'ies'} (${directoryInfo.extras.join(', ')}); remove them from the workspace before deleting its main directory.`,
        ),
      )
      result.state = 'unsafe'
      result.stateCode = 'WORKSPACE_HAS_EXTRA_DIRECTORIES'
    }

    if (workspacePath === '' || !path.isAbsolute(workspacePath)) {
      blockers.push(blocker('PATH_NOT_ABSOLUTE', null, workspaceId, 'The workspace path is not absolute; refusing to delete it.'))
      result.state = 'unsafe'
      result.stateCode = 'PATH_NOT_ABSOLUTE'
      return result
    }

    // Which stored sessions reference this path, and which of them are live, is pure path logic
    // (SPEC §4.1 defines both fields for every workspace row). It runs before the existence checks so
    // a missing or unsafe directory still reports them: the settings page must never claim "0 sessions
    // inside" for a folder that vanished, and plan() computes the same set independently.
    const inside = Array.isArray(options.insideSessionIds)
      ? splitByLiveness(options.insideSessionIds)
      : scanInsideSessions(workspacePath, storedSessions)
    result.insideSessionIds = inside.insideSessionIds
    result.liveSessionIds = inside.liveSessionIds

    // Existence and canonical spelling come from the one shared directory validator; its
    // stable codes are mapped onto the §5.3 blocker vocabulary here. Existence first (SPEC §5.3): a
    // missing directory is not a blocker — the plan then deletes the registration only.
    const directory = await canonicalizeDirectory(workspacePath)
    if (!directory.ok) {
      if (directory.code === PATH_CODES.MISSING) {
        result.missing = true
        result.state = 'missing'
        result.stateCode = 'WORKSPACE_MISSING'
        warnings.push(warning('WORKSPACE_MISSING', null, workspaceId, 'The workspace directory no longer exists; only its registration will be removed.'))
        return result
      }
      if (directory.code === PATH_CODES.SYMLINK) {
        blockers.push(
          blocker('WORKSPACE_SYMLINK', null, workspaceId, 'The workspace path is now a symbolic link; refusing to follow or delete it. Re-register the workspace at the real directory.'),
        )
        result.state = 'unsafe'
        result.stateCode = 'WORKSPACE_SYMLINK'
        return result
      }
      if (directory.code === PATH_CODES.NOT_DIRECTORY) {
        blockers.push(
          blocker('PATH_PROTECTED', null, workspaceId, 'The workspace path is no longer a directory, so there is no directory to delete.'),
        )
        result.state = 'unsafe'
        result.stateCode = 'PATH_PROTECTED'
        return result
      }
      blockers.push(blocker('IO_ERROR', null, workspaceId, `The workspace directory cannot be inspected: ${directory.message}`))
      result.state = 'unsafe'
      result.stateCode = 'IO_ERROR'
      return result
    }
    // The cross-device heuristic needs the device/inode identity. The validator already lstats the
    // directory to classify it; this second observation just reads the same fields. A failure here
    // used to be swallowed into `null`, which silently disabled the plan/admission/pre-mutation
    // identity compare. A vanished directory keeps the documented registration-only semantics; any
    // other failure is a blocker, never a silent downgrade.
    let deviceEntry
    try {
      deviceEntry = await fs.lstat(workspacePath)
    } catch (error) {
      if (isMissingError(error)) {
        result.missing = true
        result.state = 'missing'
        result.stateCode = 'WORKSPACE_MISSING'
        warnings.push(warning('WORKSPACE_MISSING', null, workspaceId, 'The workspace directory no longer exists; only its registration will be removed.'))
        return result
      }
      blockers.push(
        blocker('IO_ERROR', null, workspaceId, `The workspace directory identity could not be inspected: ${errorMessage(error)}`),
      )
      result.state = 'unsafe'
      result.stateCode = 'IO_ERROR'
      return result
    }
    result.device = deviceEntry !== null && typeof deviceEntry.dev === 'number' ? deviceEntry.dev : null
    result.inode = deviceEntry !== null && typeof deviceEntry.ino === 'number' ? deviceEntry.ino : null

    const canonical = directory.path
    if (!samePath(canonical, workspacePath)) {
      blockers.push(
        blocker('PATH_CHANGED', null, workspaceId, 'The directory no longer resolves to the registered canonical path; it was moved or replaced. Re-register the workspace before deleting it.'),
      )
      result.state = 'unsafe'
      result.stateCode = 'PATH_CHANGED'
      return result
    }

    // Pure rules last; their codes are blockers as-is (SPEC §5.3).
    const classification = classifyTargetPath(workspacePath, { trashRoot: config.trashRoot, canonicalTarget: canonical })
    if (!classification.ok) {
      blockers.push(blocker(classification.code, null, workspaceId, classification.message))
      result.state = 'unsafe'
      result.stateCode = classification.code
      return result
    }

    // Any live session *using* the directory blocks it, whether or not that session is in the
    // deletion set: the directory is in use by the running process right now. Besides the stored
    // header cwd checked above, this asks each live Agent for its EFFECTIVE working directory, which
    // a `working_directory` change can move inside this folder without touching the header.
    const liveInside = liveSessionsInside(workspacePath)
    if (liveInside.probeFailed) {
      blockers.push(
        blocker('IO_ERROR', null, workspaceId, 'Whether a live session is using this directory could not be verified; refusing to delete it.'),
      )
    }
    for (const liveId of liveInside.ids) {
      if (!result.liveSessionIds.includes(liveId)) result.liveSessionIds.push(liveId)
    }
    // Another Host process sharing `$DSH_HOME` can hold a Session's persistence write claim even
    // though this process' `sessions`/`agents` services cannot see it. The plan and the admission
    // re-check ask the persistence backend for the write lease on every Session stored under this
    // directory, in cancellable chunks within the existing inspection budget; the inventory does
    // not, so its overview stays cheap and the destructive boundary remains the authoritative gate.
    if (options.crossProcessProbe === true) {
      throwIfAborted(options.signal, 'The workspace inspection was cancelled.')
      const candidates = result.insideSessionIds
        .filter((id) => !result.liveSessionIds.includes(id))
      const probed = await probeWorkspaceSessions(candidates, { signal: options.signal })
      if (probed.refusal !== null) {
        const writability = probed.refusal
        if (!probed.timedOut && writability.code === 'SESSION_LIVE' && typeof writability.sessionId === 'string') {
          if (!result.liveSessionIds.includes(writability.sessionId)) result.liveSessionIds.push(writability.sessionId)
        } else {
          blockers.push(
            blocker(
              'IO_ERROR',
              null,
              workspaceId,
              probed.timedOut
                ? writability.message
                : `Whether the sessions inside this directory are in use could not be verified: ${writability.message}`,
            ),
          )
        }
      }
    }
    const liveSessionIds = result.liveSessionIds
    if (liveSessionIds.length > 0) {
      blockers.push(
        blocker(
          'WORKSPACE_HAS_LIVE_SESSIONS',
          null,
          workspaceId,
          `A live session is using this workspace directory (${liveSessionIds.join(', ')}); close it before deleting the folder.`,
        ),
      )
    }

    try {
      await fs.lstat(path.join(workspacePath, '.git'))
      result.hasGit = true
      warnings.push(warning('WORKSPACE_HAS_GIT', null, workspaceId, 'This directory contains a .git directory; uncommitted work will be lost.'))
    } catch {
      /* no .git — the common case */
    }

    // Read-only Git detail (dirty/unpushed counts) only when a plan asks for it: the inventory and
    // the admission re-check must stay cheap and side-effect free.
    if (options.probeGit === true && options.gitProbe !== undefined) {
      try {
        warnings.push(...(await gitWarnings(workspacePath, workspaceId, options.gitProbe)))
      } catch {
        /* the probe is advisory; never fail a plan because Git misbehaved */
      }
    }

    if (mode === 'trash') {
      const trashDevice = await nearestExistingDevice(config.trashRoot)
      if (trashDevice === null) {
        blockers.push(blocker('TRASH_UNAVAILABLE', null, workspaceId, 'The cleanup trash location cannot be inspected; the trash mode is unavailable.'))
      } else if (result.device !== null && trashDevice !== result.device) {
        blockers.push(
          blocker(
            'TRASH_CROSS_DEVICE',
            null,
            workspaceId,
            'The trash is on a different volume, so the directory cannot be moved atomically. Use permanent deletion (it requires typing the folder name) or configure trashRoot on the same volume.',
          ),
        )
      }
    }

    return result
  }

  /**
   * Stored sessions whose recorded cwd lies inside one workspace path, split by liveness.
   * @param {string} workspacePath - absolute canonical workspace path.
   * @param {object[]} storedSessions - persistence snapshots.
   * @returns {{ insideSessionIds: string[], liveSessionIds: string[] }}
   */
  function scanInsideSessions(workspacePath, storedSessions) {
    /** @type {Set<string>} */
    const ids = new Set()
    for (const snapshot of storedSessions) {
      const cwd = snapshot?.header?.cwd
      const sessionId = snapshot?.header?.id
      if (typeof cwd !== 'string' || typeof sessionId !== 'string') continue
      if (isInside(workspacePath, cwd)) ids.add(sessionId)
    }
    return splitByLiveness([...ids])
  }

  /**
   * Split session ids into inside/live sets.
   * @param {string[]} ids - session ids inside a workspace path.
   * @returns {{ insideSessionIds: string[], liveSessionIds: string[] }}
   */
  function splitByLiveness(ids) {
    /** @type {string[]} */
    const liveSessionIds = []
    for (const id of ids) {
      const { live, running } = livenessOf(id)
      if (live || running) liveSessionIds.push(id)
    }
    return { insideSessionIds: ids, liveSessionIds }
  }

  /**
   * One pass over the stored sessions that buckets each session under every registered workspace
   * path containing its cwd.
   *
   * The obvious implementation asks `isInside` for every workspace x session pair, which costs
   * ~0.8 s of pure path comparison at 200 workspaces x 5000 sessions and is recomputed on every
   * inventory refresh / read-only tool call. Walking one session's ancestors is O(path depth) and
   * yields the identical set because workspace paths are canonical and containment is transitive.
   * @param {string[]} workspacePaths - canonical workspace paths.
   * @param {object[]} storedSessions - persistence snapshots.
   * @returns {Map<string, string[]>} workspace path -> session ids inside it.
   */
  function buildInsideIndex(workspacePaths, storedSessions) {
    /** @type {Map<string, Set<string>>} */
    const buckets = new Map()
    /** @type {Map<string, string>} */
    const keyToPath = new Map()
    for (const workspacePath of workspacePaths) {
      if (typeof workspacePath !== 'string' || workspacePath === '') continue
      const key = path.resolve(workspacePath)
      buckets.set(key, new Set())
      keyToPath.set(key, workspacePath)
    }
    if (buckets.size === 0) return new Map()
    for (const snapshot of storedSessions) {
      const cwd = snapshot?.header?.cwd
      const sessionId = snapshot?.header?.id
      if (typeof cwd !== 'string' || cwd === '' || typeof sessionId !== 'string') continue
      let current = path.resolve(cwd)
      // Bounded: a path has finitely many ancestors; the guard only protects a pathological input.
      for (let depth = 0; depth < 256; depth += 1) {
        const bucket = buckets.get(current)
        if (bucket !== undefined) bucket.add(sessionId)
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
      }
    }
    const index = new Map()
    for (const [key, bucket] of buckets) index.set(keyToPath.get(key), [...bucket])
    return index
  }

  // #endregion

  // #region session resolution ----------------------------------------------------------------

  /**
   * Resolve one session id to its deletion identity (SPEC §5.1/§5.2).
   * @param {string} id - session id.
   * @param {object | undefined} [snapshotHint] - an already-loaded snapshot from `list()`.
   * @param {{ signal?: { aborted?: boolean } }} [options] - caller cancellation for the per-id stat.
   * @returns {Promise<{ ok: true, value: { id: string, snapshot: object, locationPath: string | null, dirPath: string | null, dirCanonical: string | null, dirDevice: number | null, dirInode: number | null, dirMissing: boolean } } | { ok: false, envelope: object }>}
   */
  async function resolveSession(id, snapshotHint, options = {}) {
    const snapshot = snapshotHint ?? (await statStoredSession(id, { signal: options.signal }))
    if (snapshot === undefined || snapshot === null) {
      return { ok: false, envelope: fail('UNKNOWN_SESSION', `Unknown session "${id}".`) }
    }
    const locationPath = typeof snapshot.location?.path === 'string' ? snapshot.location.path : null
    let dirPath = null
    if (locationPath !== null) {
      const layout = sessionDirectoryFromLocation(locationPath)
      if (!layout.ok) {
        // Refuse to delete a directory we do not recognize as a stored-session directory. Never
        // guess, never fall back to "delete the file's parent anyway".
        return { ok: false, envelope: fail('IO_ERROR', layout.message) }
      }
      dirPath = layout.sessionDir
    }
    // A plan is a promise about a *directory*, not just about a persisted path string. Resolve
    // the directory now and record its canonical spelling; admission and the pre-mutation check
    // re-derive it, so swapping a parent directory for a symlink after review cannot redirect the
    // deletion to a different directory.
    let dirCanonical = null
    let dirDevice = null
    let dirInode = null
    let dirMissing = false
    if (dirPath !== null) {
      const inspected = await inspectSessionDirectory(dirPath)
      if (inspected.state === 'unsafe') return { ok: false, envelope: fail('IO_ERROR', inspected.message) }
      if (inspected.state === 'ok') {
        dirCanonical = inspected.canonical
        dirDevice = inspected.device
        dirInode = inspected.inode
      } else {
        // The old semantics are deliberate: a directory already gone at plan time is a
        // registration-only item, not a planning failure.
        dirMissing = true
      }
    }
    return { ok: true, value: { id, snapshot, locationPath, dirPath, dirCanonical, dirDevice, dirInode, dirMissing } }
  }

  /**
   * Read-only validation of one stored session's directory. Never follows a final symlink and
   * distinguishes "the directory is gone" from "the path is no longer the directory we planned".
   * @param {string} dirPath - absolute session directory.
   * @returns {Promise<{ state: 'ok', canonical: string, device: number | null, inode: number | null } | { state: 'missing' } | { state: 'unsafe', message: string }>}
   */
  async function inspectSessionDirectory(dirPath) {
    let entry
    try {
      entry = await fs.lstat(dirPath)
    } catch (error) {
      if (isMissingError(error)) return { state: 'missing' }
      return { state: 'unsafe', message: `The session directory cannot be inspected: ${errorMessage(error)}` }
    }
    if (entry.isSymbolicLink()) {
      return { state: 'unsafe', message: 'The session directory is now a symbolic link; refusing to follow it.' }
    }
    if (!entry.isDirectory()) {
      return { state: 'unsafe', message: 'The session directory is no longer a directory.' }
    }
    let canonical
    try {
      canonical = await fs.realpath(dirPath)
    } catch (error) {
      return { state: 'unsafe', message: `The session directory cannot be resolved: ${errorMessage(error)}` }
    }
    return {
      state: 'ok',
      canonical,
      device: typeof entry.dev === 'number' ? entry.dev : null,
      inode: typeof entry.ino === 'number' ? entry.ino : null,
    }
  }

  /**
   * The human-facing label stored in trash metadata for a session entry.
   * @param {object} snapshot - persistence snapshot.
   * @param {string} id - session id.
   * @returns {string}
   */
  function sessionTrashTitle(snapshot, id) {
    const cwd = snapshot?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return lastSegment(cwd)
    return id
  }

  /**
   * Subagent-descendant closure. Only `origin === 'subagent'` sessions qualify, and the parent chain
   * must actually reach a root. Ordinary forks (seeded history without a parentSession, or a
   * parentSession pointing elsewhere) are independent sessions and are never swept in; the visited
   * set turns a malformed cycle into "not a descendant" instead of a hang.
   *
   * @param {object[]} storedSessions - every stored snapshot.
   * @param {Set<string>} roots - ids whose descendants are wanted.
   * @returns {Map<string, Set<string>>} root id → descendant ids.
   */
  function descendantClosure(storedSessions, roots) {
    /** @type {Map<string, object>} */
    const byId = new Map()
    for (const snapshot of storedSessions) {
      const id = snapshot?.header?.id
      if (typeof id === 'string') byId.set(id, snapshot)
    }
    /** @type {Map<string, Set<string>>} */
    const perRoot = new Map()
    for (const rootId of roots) perRoot.set(rootId, new Set())

    for (const snapshot of storedSessions) {
      const header = snapshot?.header
      if (!header || header.origin !== 'subagent') continue
      const childId = header.id
      if (typeof childId !== 'string' || roots.has(childId)) continue
      let cursor = header.parentSession
      const visited = new Set([childId])
      let depth = 0
      while (typeof cursor === 'string' && depth < MAX_DESCENDANT_CHAIN && !visited.has(cursor)) {
        if (roots.has(cursor)) {
          perRoot.get(cursor)?.add(childId)
          break
        }
        visited.add(cursor)
        const parent = byId.get(cursor)
        cursor = parent?.header?.parentSession
        depth += 1
      }
    }
    return perRoot
  }

  /**
   * Membership map session id → workspace id, from the durable registry (first registry occurrence
   * wins, which is the durable workspace order).
   * @returns {Map<string, string>}
   */
  function sessionWorkspaceMembership() {
    /** @type {Map<string, string>} */
    const membership = new Map()
    let entities
    try {
      entities = registry().list()
    } catch (error) {
      throw new DomainError('IO_ERROR', `Failed to list workspaces: ${errorMessage(error)}`)
    }
    for (const entity of Array.isArray(entities) ? entities : []) {
      const workspaceId = typeof entity?.id === 'string' ? entity.id : null
      const sessionIds = Array.isArray(entity?.sessionIds) ? entity.sessionIds : []
      if (workspaceId === null) continue
      for (const sessionId of sessionIds) {
        if (typeof sessionId === 'string' && !membership.has(sessionId)) membership.set(sessionId, workspaceId)
      }
    }
    return membership
  }

  /**
   * Project the durable registry membership onto subagent Sessions that the registry does not list.
   *
   * A subagent is often recorded only by its `parentSession` link: the workspace registry knows the
   * root session, not every child it spawned. The review UI groups by `workspaceId`, so projecting
   * only explicit membership made those rows appear ungrouped and a `workspaceId` filter miss them.
   * This walks the known `parentSession` chain (from the one loaded persistence listing) and copies
   * the nearest explicit ancestor's workspace.
   *
   * Only `origin === 'subagent'` rows are changed: `side` Sessions and ordinary roots stay exactly as
   * the registry reports them, and nothing is ever inferred from `header.cwd`. Explicit membership
   * always wins, and a visited set plus {@link MAX_DESCENDANT_CHAIN} bound a malformed cycle or a
   * runaway chain instead of hanging.
   *
   * @param {object[]} storedSessions - every stored snapshot (one listing).
   * @param {Map<string, string>} explicit - registry membership, session id → workspace id.
   * @returns {Map<string, string>} explicit plus inherited membership.
   */
  function workspaceMembershipWithInheritance(storedSessions, explicit) {
    const membership = new Map(explicit)
    /** @type {Map<string, object>} */
    const byId = new Map()
    for (const snapshot of Array.isArray(storedSessions) ? storedSessions : []) {
      const id = snapshot?.header?.id
      if (typeof id === 'string' && !byId.has(id)) byId.set(id, snapshot)
    }
    for (const [id, snapshot] of byId) {
      if (membership.has(id)) continue
      const header = snapshot?.header
      if (header?.origin !== 'subagent') continue
      let cursor = header.parentSession
      const visited = new Set([id])
      let depth = 0
      while (typeof cursor === 'string' && cursor !== '' && depth < MAX_DESCENDANT_CHAIN && !visited.has(cursor)) {
        // Only an explicit registry membership seeds inheritance; a parent that merely inherited
        // its own workspace does not extend the budget, so the depth ceiling stays meaningful.
        const inherited = explicit.get(cursor)
        if (inherited !== undefined) {
          membership.set(id, inherited)
          break
        }
        visited.add(cursor)
        cursor = byId.get(cursor)?.header?.parentSession
        depth += 1
      }
    }
    return membership
  }

  // #endregion

  // #region cleanup wizard ---------------------------------------------------------------------

  /** Bounds for `POST /api/cleanup.candidates` (SPEC §4.9). */
  const CANDIDATE_FILTER_KEYS = Object.freeze([
    'olderThanDays',
    'archived',
    'minBytes',
    'workspaceId',
    'origin',
    'requireDeletable',
    'excludePinned',
    'inactiveForDays',
  ])
  const CANDIDATE_MAX_LIMIT = 500
  const CANDIDATE_SORTS = Object.freeze(['oldest', 'largest', 'deletable'])
  const CANDIDATE_ARCHIVED = Object.freeze(['all', 'only', 'exclude'])
  const CANDIDATE_ORIGINS = Object.freeze(['all', 'root', 'subagent'])
  /**
   * Upper bound on the JSONL mtime probes one `inactiveForDays` preview may issue. The age filter is
   * opt-in precisely so the default preview stays a metadata-only projection; when it is requested,
   * the per-request `scanTimeoutMs` budget is the authoritative stop and this is the hard ceiling.
   */
  const MAX_ACTIVITY_SCAN = 20_000

  /**
   * Read-only cleanup-wizard preview (`POST /api/cleanup.candidates`, SPEC §4.9).
   *
   * Projects one complete persistence listing (the same membership/archive/pin inputs the inventory
   * uses), so it never probes workspaces, the trash, the queue or the audit log and never deletes.
   * The client turns the chosen candidates into an ordinary plan.
   * @param {object} [request] - `{ filters?, sort?, limit?, offset? }`.
   * @param {{ signal?: { aborted?: boolean } }} [options] - caller cancellation.
   * @returns {Promise<object>} envelope.
   */
  async function candidates(request, options = {}) {
    const body = request === undefined || request === null ? {} : request
    if (!isPlainObject(body)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    for (const key of Object.keys(body)) {
      if (key !== 'filters' && key !== 'sort' && key !== 'limit' && key !== 'offset') {
        return fail('BAD_REQUEST', `Unknown request field "${key}".`, { field: key })
      }
    }
    const filters = body.filters === undefined ? {} : body.filters
    if (!isPlainObject(filters)) return fail('BAD_REQUEST', '"filters" must be a JSON object.')
    for (const key of Object.keys(filters)) {
      if (!CANDIDATE_FILTER_KEYS.includes(key)) {
        return fail('BAD_REQUEST', `Unknown filter "${key}".`, { field: `filters.${key}` })
      }
    }
    const olderThanDays = filters.olderThanDays === undefined ? 0 : filters.olderThanDays
    if (!Number.isInteger(olderThanDays) || olderThanDays < 0 || olderThanDays > 3650) {
      return fail('BAD_REQUEST', '"filters.olderThanDays" must be an integer between 0 and 3650.', { field: 'filters.olderThanDays' })
    }
    const archived = filters.archived === undefined ? 'all' : filters.archived
    if (!CANDIDATE_ARCHIVED.includes(archived)) {
      return fail('BAD_REQUEST', '"filters.archived" must be "all", "only" or "exclude".', { field: 'filters.archived' })
    }
    const minBytes = filters.minBytes === undefined ? 0 : filters.minBytes
    if (!Number.isInteger(minBytes) || minBytes < 0 || minBytes > Number.MAX_SAFE_INTEGER) {
      return fail('BAD_REQUEST', '"filters.minBytes" must be a non-negative integer.', { field: 'filters.minBytes' })
    }
    let workspaceId = null
    if (filters.workspaceId !== undefined && filters.workspaceId !== null) {
      if (typeof filters.workspaceId !== 'string' || filters.workspaceId === '') {
        return fail('BAD_REQUEST', '"filters.workspaceId" must be a non-empty string.', { field: 'filters.workspaceId' })
      }
      workspaceId = filters.workspaceId
    }
    const origin = filters.origin === undefined ? 'all' : filters.origin
    if (!CANDIDATE_ORIGINS.includes(origin)) {
      return fail('BAD_REQUEST', '"filters.origin" must be "all", "root" or "subagent".', { field: 'filters.origin' })
    }
    const requireDeletable = filters.requireDeletable === undefined ? false : filters.requireDeletable
    if (typeof requireDeletable !== 'boolean') {
      return fail('BAD_REQUEST', '"filters.requireDeletable" must be a boolean.', { field: 'filters.requireDeletable' })
    }
    const excludePinned = filters.excludePinned === undefined ? false : filters.excludePinned
    if (typeof excludePinned !== 'boolean') {
      return fail('BAD_REQUEST', '"filters.excludePinned" must be a boolean.', { field: 'filters.excludePinned' })
    }
    const inactiveForDays = filters.inactiveForDays === undefined ? 0 : filters.inactiveForDays
    if (!Number.isInteger(inactiveForDays) || inactiveForDays < 0 || inactiveForDays > 3650) {
      return fail('BAD_REQUEST', '"filters.inactiveForDays" must be an integer between 0 and 3650.', { field: 'filters.inactiveForDays' })
    }
    const sort = body.sort === undefined ? 'oldest' : body.sort
    if (!CANDIDATE_SORTS.includes(sort)) {
      return fail('BAD_REQUEST', '"sort" must be "oldest", "largest" or "deletable".', { field: 'sort' })
    }
    const limit = body.limit === undefined ? 100 : body.limit
    if (!Number.isInteger(limit) || limit < 1 || limit > CANDIDATE_MAX_LIMIT) {
      return fail('BAD_REQUEST', `"limit" must be an integer between 1 and ${CANDIDATE_MAX_LIMIT}.`, { field: 'limit' })
    }
    const offset = body.offset === undefined ? 0 : body.offset
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return fail('BAD_REQUEST', '"offset" must be a non-negative integer.', { field: 'offset' })
    }

    if (options.signal?.aborted === true) {
      return fail('CANCELLED', 'The candidates request was cancelled before it started.')
    }
    /** @type {{ stored: object, session: object, activityAt?: number, activitySource?: string }[]} */
    let rows
    try {
      // One listing and one summary pass inside the same liveness scope: summarizeSession asks for
      // liveness twice per row (live/running and the blocker), and the memo keeps each session's
      // SessionStore/AgentRegistry probes to one derivation for the whole request.
      rows = await livenessScope.run(new Map(), async () => {
        const collected = await collectSessionSnapshot({ signal: options.signal })
        /** @type {{ stored: object, session: object }[]} */
        const summarized = []
        for (const stored of collected.storedSessions) {
          throwIfAborted(options.signal, 'The candidates request was cancelled.')
          summarized.push({
            stored,
            session: summarizeSession(stored, collected.membership, collected.archivedSet, collected.pinnedSet),
          })
        }
        return summarized
      })
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message)
      throw error
    }
    const reference = now() - olderThanDays * 86_400_000
    let matched = rows.filter(({ session }) => {
      if (olderThanDays > 0) {
        // Age is measured from creation; an unknown creation time (0) never matches an age filter.
        if (!(typeof session.createdAt === 'number') || session.createdAt <= 0 || session.createdAt > reference) return false
      }
      if (archived === 'only' && session.archived !== true) return false
      if (archived === 'exclude' && session.archived === true) return false
      if (minBytes > 0) {
        if (typeof session.sizeBytes !== 'number' || session.sizeBytes < minBytes) return false
      }
      if (workspaceId !== null && session.workspaceId !== workspaceId) return false
      if (origin === 'root' && session.origin === 'subagent') return false
      if (origin === 'subagent' && session.origin !== 'subagent') return false
      if (requireDeletable && session.deletable !== true) return false
      if (excludePinned && session.pinned === true) return false
      return true
    })
    // The activity filter is opt-in: it is the only part of this route that stats JSONL artifacts.
    // It runs after every metadata-only filter, so the scan only ever sees plausible matches, and it
    // never substitutes `createdAt` (or a backend's event count) for a real write time.
    let activity = null
    if (inactiveForDays > 0) {
      const activityReference = now() - inactiveForDays * 86_400_000
      const startedAt = now()
      let scanned = 0
      let known = 0
      let unknown = 0
      let truncated = false
      /** @type {typeof matched} */
      const inactive = []
      try {
        for (const row of matched) {
          throwIfAborted(options.signal, 'The candidates request was cancelled.')
          if (!truncated && (scanned >= MAX_ACTIVITY_SCAN || now() - startedAt > config.scanTimeoutMs)) {
            truncated = true
          }
          if (truncated) {
            unknown += 1
            continue
          }
          const artifact = sessionArtifactOf(row.stored)
          if (artifact.locationPath === null) {
            // SQLite-style backends and truly unmaterialized rows have no independent file whose
            // mtime could prove inactivity. They stay in the "unknown" bucket, never in the match.
            unknown += 1
            continue
          }
          scanned += 1
          let activityAt = null
          try {
            const stat = await fs.lstat(artifact.locationPath)
            const mtimeMs = Number(stat?.mtimeMs)
            if (Number.isFinite(mtimeMs) && mtimeMs > 0) activityAt = Math.floor(mtimeMs)
          } catch {
            /* a missing/unreadable log is not evidence of inactivity */
          }
          throwIfAborted(options.signal, 'The candidates request was cancelled.')
          if (activityAt === null) {
            unknown += 1
            continue
          }
          known += 1
          row.activityAt = activityAt
          row.activitySource = 'jsonl-mtime'
          if (activityAt <= activityReference) inactive.push(row)
        }
      } catch (error) {
        if (error instanceof DomainError) return fail(error.code, error.message)
        throw error
      }
      matched = inactive
      activity = { source: 'jsonl-mtime', scanned, known, unknown, truncated }
    }
    const total = matched.length
    let knownBytes = 0
    let unknownSizeCount = 0
    for (const { session } of matched) {
      if (typeof session.sizeBytes === 'number' && Number.isFinite(session.sizeBytes)) knownBytes += session.sizeBytes
      else unknownSizeCount += 1
    }
    /** @param {{ session: object }} left @param {{ session: object }} right @returns {number} */
    const oldestFirst = (left, right) => {
      const leftSession = left.session
      const rightSession = right.session
      const leftKnown = typeof leftSession.createdAt === 'number' && leftSession.createdAt > 0
      const rightKnown = typeof rightSession.createdAt === 'number' && rightSession.createdAt > 0
      // Unknown creation times are never presented as the "oldest" candidates.
      if (leftKnown !== rightKnown) return leftKnown ? -1 : 1
      if (leftKnown && rightKnown && leftSession.createdAt !== rightSession.createdAt) return leftSession.createdAt - rightSession.createdAt
      return leftSession.id.localeCompare(rightSession.id)
    }
    const ordered = matched.slice()
    if (sort === 'largest') {
      ordered.sort((left, right) => {
        const leftBytes = typeof left.session.sizeBytes === 'number' ? left.session.sizeBytes : -1
        const rightBytes = typeof right.session.sizeBytes === 'number' ? right.session.sizeBytes : -1
        if (rightBytes !== leftBytes) return rightBytes - leftBytes
        return left.session.id.localeCompare(right.session.id)
      })
    } else if (sort === 'deletable') {
      // Blocked rows (live, running, non-file backends, ...) sort behind every deletable row, so a
      // client selecting "the first N" makes progress even when the oldest rows are all blocked.
      ordered.sort((left, right) => {
        const leftRank = left.session.deletable === true ? 0 : 1
        const rightRank = right.session.deletable === true ? 0 : 1
        if (leftRank !== rightRank) return leftRank - rightRank
        return oldestFirst(left, right)
      })
    } else {
      ordered.sort(oldestFirst)
    }
    const page = ordered.slice(offset, offset + limit)
    const nextOffset = offset + page.length < total ? offset + page.length : null
    const candidates = page.map(({ session, activityAt, activitySource }) => ({
      id: session.id,
      workspaceId: session.workspaceId ?? null,
      cwd: session.cwd ?? null,
      createdAt: session.createdAt ?? 0,
      sizeBytes: session.sizeBytes ?? null,
      bytesSource: session.bytesSource,
      activityAt: activityAt ?? null,
      activitySource: activitySource ?? null,
      origin: session.origin ?? null,
      live: session.live === true,
      running: session.running === true,
      archived: session.archived === true,
      pinned: session.pinned === true,
      deletable: session.deletable === true,
      blockerCodes: Array.isArray(session.blockerCodes) ? session.blockerCodes.slice() : [],
    }))
    return ok({
      candidates,
      total,
      // A truncated activity scan cannot see every candidate's age, so the returned total is a lower
      // bound. `truncated` keeps its page meaning; this flag describes the count.
      totalComplete: activity === null || activity.truncated !== true,
      offset,
      nextOffset,
      truncated: nextOffset !== null,
      totals: { count: total, bytes: knownBytes, bytesComplete: unknownSizeCount === 0, unknownSizeCount },
      filters: { olderThanDays, archived, minBytes, workspaceId, origin, requireDeletable, excludePinned, inactiveForDays },
      sort,
      ...(activity === null ? {} : { activity }),
    })
  }

  // #endregion

  // #region inventory -------------------------------------------------------------------------

  /**
   * `POST /api/cleanup.inventory` payload (SPEC §4.1): a cheap, read-only overview. This does not
   * walk target sizes — that is `measure` — and every field is pure JSON.
   * @returns {Promise<object>} envelope.
   */
  /**
   * `inventory` with a short snapshot cache (backlog 2.3). Only callers that opt in (`candidates`,
   * the read-only agent tool) reuse a snapshot; it lives at most INVENTORY_CACHE_MS and is dropped by
   * any revision bump. The page route always reads fresh.
   * @param {{ cache?: boolean }} [options]
   * @returns {Promise<object>} envelope.
   */
  async function inventory(options = {}) {
    if (options?.cache === true && inventoryCache !== null && inventoryCache.revision === stateRevision && now() - inventoryCache.at < INVENTORY_CACHE_MS) {
      return inventoryCache.envelope
    }
    const revision = stateRevision
    const envelope = await livenessScope.run(new Map(), () => inventoryUncached())
    if (envelope?.ok === true && revision === stateRevision) inventoryCache = { revision, at: now(), envelope }
    return envelope
  }

  /**
   * Read the registry membership and one complete persistence listing. Every read-only projection
   * (inventory, candidates) derives its session rows from exactly one such snapshot, so the two
   * surfaces cannot disagree about a Session and a preview never needs a second disk walk.
   * @param {{ signal?: { aborted?: boolean } }} [options] - caller cancellation.
   * @returns {Promise<{ entities: object[], storedSessions: object[], archivedSet: Set<string>, pinnedSet: Set<string>, membership: Map<string, string> }>}
   */
  async function collectSessionSnapshot(options = {}) {
    let entities
    try {
      entities = registry().list()
      if (!Array.isArray(entities)) entities = []
    } catch (error) {
      throw new DomainError('IO_ERROR', `Failed to list workspaces: ${errorMessage(error)}`)
    }
    const storedSessions = await listStoredSessions({ signal: options.signal })
    let archivedIds = []
    let pinnedIds = []
    try {
      archivedIds = Array.isArray(registry().archivedSessionIds) ? registry().archivedSessionIds : []
    } catch {
      /* older registry surface: degrade to "no archive information" */
    }
    try {
      pinnedIds = Array.isArray(registry().pinnedSessionIds) ? registry().pinnedSessionIds : []
    } catch {
      /* older registry surface: degrade to "no pin information" */
    }
    let explicitMembership
    try {
      explicitMembership = sessionWorkspaceMembership()
    } catch (error) {
      if (error instanceof DomainError) throw error
      throw new DomainError('IO_ERROR', `Failed to list workspaces: ${errorMessage(error)}`)
    }
    return {
      entities,
      storedSessions,
      archivedSet: new Set(archivedIds.filter((id) => typeof id === 'string')),
      pinnedSet: new Set(pinnedIds.filter((id) => typeof id === 'string')),
      membership: workspaceMembershipWithInheritance(storedSessions, explicitMembership),
    }
  }

  async function inventoryUncached() {
    const generatedAt = now()
    let snapshot
    try {
      snapshot = await collectSessionSnapshot()
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message)
      throw error
    }
    const { entities, storedSessions, archivedSet, pinnedSet, membership } = snapshot
    const trash = await trashSummary()

    // One bucketing pass serves every workspace row instead of W x S containment checks.
    const insideIndex = buildInsideIndex(
      entities.map((entity) => workspaceDirectoryInfo(entity).main).filter((value) => typeof value === 'string' && value !== ''),
      storedSessions,
    )
    /** @type {object[]} */
    const workspaces = []
    for (const entity of entities) {
      try {
        const workspacePath = workspaceDirectoryInfo(entity).main
        const inspected = await inspectWorkspace(entity, {
          storedSessions,
          insideSessionIds: workspacePath !== '' ? insideIndex.get(workspacePath) : undefined,
        })
        const blockerCodes = inspected.blockers.map((entry) => entry.code)
        workspaces.push({
          id: typeof entity.id === 'string' ? entity.id : String(entity.id ?? ''),
          path: inspected.path,
          extraPaths: inspected.extraPaths,
          title: typeof entity.title === 'string' ? entity.title : lastSegment(inspected.path),
          state: inspected.state,
          stateCode: inspected.stateCode,
          sessionCount: Array.isArray(entity.sessionIds) ? entity.sessionIds.length : 0,
          sessionsInside: inspected.insideSessionIds.length,
          hasGit: inspected.hasGit,
          liveSessions: inspected.liveSessionIds,
          deletable: blockerCodes.length === 0,
          blockerCodes,
        })
      } catch (error) {
        // One broken workspace row must not blank the whole page.
        let fallbackInfo = { main: '', extras: [] }
        try {
          fallbackInfo = workspaceDirectoryInfo(entity)
        } catch {
          /* keep the empty fallback */
        }
        workspaces.push({
          id: typeof entity.id === 'string' ? entity.id : String(entity.id ?? ''),
          path: fallbackInfo.main,
          extraPaths: fallbackInfo.extras,
          title: typeof entity.title === 'string' ? entity.title : '',
          state: 'unsafe',
          stateCode: 'IO_ERROR',
          sessionCount: Array.isArray(entity.sessionIds) ? entity.sessionIds.length : 0,
          sessionsInside: 0,
          hasGit: false,
          liveSessions: [],
          deletable: false,
          blockerCodes: ['IO_ERROR'],
        })
      }
    }

    /** @type {object[]} */
    const sessions = []
    for (const snapshot of storedSessions.slice(0, SESSION_LIST_CAP)) {
      sessions.push(summarizeSession(snapshot, membership, archivedSet, pinnedSet))
    }

    let deferred = { count: 0, retained: 0, lastRun: null }
    try {
      const state = await deferredState()
      deferred = { count: state.count, retained: state.retainedCount, lastRun: state.lastRun }
    } catch {
      /* an unreadable queue only means "nothing is scheduled" for the overview */
    }
    let auditView = {
      enabled: config.auditEnabled,
      healthy: null,
      writeFailures: 0,
      lastWriteAt: null,
      lastError: null,
      lastRotationError: null,
      lastStartup: null,
      recent: [],
    }
    try {
      const log = await auditLog()
      const recent = await log.recentRecords(10)
      const health = typeof log.health === 'function'
        ? log.health()
        : { healthy: true, writeFailures: 0, lastWriteAt: null, lastError: null, lastRotationError: null }
      auditView = {
        enabled: log.enabled(),
        healthy: health.healthy !== false,
        writeFailures: typeof health.writeFailures === 'number' ? health.writeFailures : 0,
        lastWriteAt: typeof health.lastWriteAt === 'number' ? health.lastWriteAt : null,
        lastError: typeof health.lastError === 'string' ? health.lastError : null,
        lastRotationError: typeof health.lastRotationError === 'string' ? health.lastRotationError : null,
        lastStartup: await log.lastStartup(),
        recent: recent.map((record) => ({
          at: typeof record.at === 'number' ? record.at : 0,
          source: record.source === 'startup' ? 'startup' : 'immediate',
          action: typeof record.action === 'string' ? record.action : 'unknown',
          mode: record.mode === 'permanent' ? 'permanent' : (record.mode === 'trash' ? 'trash' : null),
          targets: Array.isArray(record.targets) ? record.targets.map((target) => ({ kind: String(target.kind), id: String(target.id) })) : [],
          status: typeof record.status === 'string' ? record.status : 'unknown',
          code: typeof record.code === 'string' ? record.code : null,
          bytes: typeof record.bytes === 'number' ? record.bytes : 0,
          ...(Array.isArray(record.entryIds) && record.entryIds.length > 0
            ? { entryIds: record.entryIds.filter((id) => typeof id === 'string').slice(0, 200) }
            : {}),
          ...(Array.isArray(record.items) && record.items.length > 0
            ? {
              items: record.items
                .filter((item) => isPlainObject(item) && typeof item.kind === 'string' && typeof item.id === 'string')
                .map((item) => ({
                  kind: item.kind,
                  id: item.id,
                  status: typeof item.status === 'string' ? item.status : 'unknown',
                  code: typeof item.code === 'string' ? item.code : null,
                }))
                .slice(0, 64),
              ...(Number.isInteger(record.itemsTotal) && record.itemsTotal > 0 ? { itemsTotal: record.itemsTotal } : {}),
              ...(Number.isInteger(record.itemsFailedTotal) && record.itemsFailedTotal >= 0 ? { itemsFailedTotal: record.itemsFailedTotal } : {}),
            }
            : {}),
          ...(Array.isArray(record.entries) && record.entries.length > 0
            ? {
              entries: record.entries
                .filter((entry) => isPlainObject(entry) && typeof entry.id === 'string')
                .map((entry) => ({
                  id: entry.id,
                  kind: typeof entry.kind === 'string' ? entry.kind : null,
                  title: typeof entry.title === 'string' ? entry.title : null,
                  originalPath: typeof entry.originalPath === 'string' ? entry.originalPath : null,
                }))
                .slice(0, 50),
              ...(Number.isInteger(record.entriesTotal) && record.entriesTotal > 0 ? { entriesTotal: record.entriesTotal } : {}),
            }
            : {}),
        })),
      }
    } catch (error) {
      // The overview must stay total, but claiming a healthy log it could not even open would hide
      // the one fact the user needs: deletions happened with no audit trail.
      auditView = { ...auditView, healthy: false, lastError: errorMessage(error) }
    }
    return ok({
      generatedAt,
      dshHome: dshHome(),
      // The three optional capabilities of SPEC §3/§4.1: plain booleans, never undefined, so a
      // client can hide a surface without guessing.
      capabilities: {
        usage: usageCapabilityAvailable(),
        projectionCache: projectionCacheAvailable(),
        openPath: openSupported(openPlatform()),
      },
      trash: {
        root: trash.root,
        entries: trash.entries,
        bytes: trash.bytes,
        oldestMovedAt: trash.oldestMovedAt,
        overRetention: trash.overRetention,
        overCapacity: trash.overCapacity,
        suggestedEntryIds: trash.suggestedEntryIds,
        ...(trash.truncated === true ? { truncated: true } : {}),
        // An unreadable entry meta contributes 0 bytes, so the total is a lower bound: the overview
        // header must be able to say so, exactly like trash.list does.
        ...(trash.bytesComplete === false ? { bytesComplete: false } : {}),
        ...(trash.unavailable === true ? { unavailable: true, code: trash.code ?? 'TRASH_UNAVAILABLE' } : {}),
      },
      deferred,
      audit: {
        ...auditView,
        // 0.6.6: the page reads the health block (a log that cannot be written is a silent data-loss
        // mode). The flat fields stay for older clients and are always the same values.
        health: {
          healthy: auditView.healthy === true,
          writeFailures: auditView.writeFailures,
          lastWriteAt: auditView.lastWriteAt,
          lastError: auditView.lastError,
          lastRotationError: auditView.lastRotationError,
        },
      },
      workspaces,
      sessions,
      truncated: storedSessions.length > SESSION_LIST_CAP,
      sessionListCap: SESSION_LIST_CAP,
    })
  }

  /**
   * Classify a persistence snapshot by the artifact it exposes.
   *
   * The shipped JSONL backend reports a `location` for every materialized log. Other backends (for
   * example the SQLite store) keep the events in a shared database: their snapshots carry backend
   * metadata (`formatStatus`/`eventCount`) but no per-Session `location`, so there is no file this
   * plugin could delete and no independent byte size. A snapshot with none of those fields is a
   * genuinely unmaterialized JSONL Session (header + revision only), which keeps the old
   * registration-only semantics.
   *
   * @param {object} snapshot - persistence snapshot.
   * @returns {{ kind: 'jsonl' | 'persisted-no-path' | 'unmaterialized', locationPath: string | null }}
   */
  function sessionArtifactOf(snapshot) {
    const locationPath = typeof snapshot?.location?.path === 'string' && snapshot.location.path !== ''
      ? snapshot.location.path
      : null
    if (locationPath !== null) return { kind: 'jsonl', locationPath }
    const backendMetadata =
      snapshot?.formatStatus === 'current' ||
      snapshot?.formatStatus === 'migration-required' ||
      typeof snapshot?.eventCount === 'number' ||
      typeof snapshot?.sizeBytes === 'number'
    return { kind: backendMetadata ? 'persisted-no-path' : 'unmaterialized', locationPath: null }
  }

  /**
   * Project one persistence snapshot onto the inventory session row.
   * @param {object} snapshot - persistence snapshot.
   * @param {Map<string, string>} membership - session → workspace id.
   * @param {Set<string>} archivedSet - archived session ids.
   * @param {Set<string>} pinnedSet - pinned session ids.
   * @returns {object}
   */
  function summarizeSession(snapshot, membership, archivedSet, pinnedSet) {
    const header = isPlainObject(snapshot?.header) ? snapshot.header : {}
    const id = typeof header.id === 'string' ? header.id : ''
    const { live, running } = livenessOf(id)
    /** @type {object[]} */
    const blockers = []
    const liveBlocker = sessionBlockerFor(id)
    if (liveBlocker !== null) blockers.push(liveBlocker)
    const artifact = sessionArtifactOf(snapshot)
    if (artifact.locationPath !== null && !sessionDirectoryFromLocation(artifact.locationPath).ok) {
      blockers.push(
        blocker(
          'SESSION_NOT_DELETABLE',
          id,
          null,
          'The stored log is not in a recognizable session directory, so this plugin will not delete it.',
        ),
      )
    }
    if (artifact.kind === 'persisted-no-path') {
      blockers.push(
        blocker(
          'SESSION_NOT_DELETABLE',
          id,
          null,
          'This Session is stored by a backend without an independent log file, so this plugin cannot delete its data safely.',
        ),
      )
    }
    const sharedStorage = artifact.kind === 'persisted-no-path'
    const sizeBytes = !sharedStorage && Number.isFinite(snapshot?.sizeBytes) && snapshot.sizeBytes >= 0 ? snapshot.sizeBytes : null
    return {
      id,
      workspaceId: membership.get(id) ?? null,
      cwd: typeof header.cwd === 'string' ? header.cwd : null,
      createdAt: epochMs(header.createdAt) ?? 0,
      eventCount: typeof snapshot?.eventCount === 'number' ? snapshot.eventCount : null,
      sizeBytes,
      bytesSource: sizeBytes === null ? 'none' : 'snapshot',
      ...(sharedStorage ? { sharedStorage: true } : {}),
      origin: typeof header.origin === 'string' ? header.origin : null,
      parentSessionId: typeof header.parentSession === 'string' ? header.parentSession : null,
      live,
      running,
      archived: archivedSet.has(id),
      pinned: pinnedSet.has(id),
      deletable: blockers.length === 0,
      blockerCodes: blockers.map((entry) => entry.code),
    }
  }

  /**
   * Trash totals for the inventory header.
   * @returns {Promise<{ root: string, entries: number, bytes: number }>}
   */
  async function trashSummary() {
    const summary = {
      root: config.trashRoot,
      entries: 0,
      bytes: 0,
      oldestMovedAt: null,
      overRetention: false,
      overCapacity: false,
      suggestedEntryIds: [],
    }
    let root
    try {
      root = await currentTrashRoot()
    } catch (error) {
      // The overview stays total; it reports that the configured trash cannot be used instead of
      // showing a misleading "0 entries, 0 bytes".
      return {
        ...summary,
        unavailable: true,
        code: error instanceof DomainError ? error.code : 'TRASH_UNAVAILABLE',
      }
    }
    if (!root.exists) return summary
    let listed
    try {
      listed = await listTrashDirectories({ cap: TRASH_LIST_CAP, root })
    } catch (error) {
      return {
        ...summary,
        unavailable: true,
        code: error instanceof DomainError ? error.code : 'TRASH_UNAVAILABLE',
      }
    }
    summary.entries = listed.entryDirs.length
    // Backlog 2.3: bounded enumeration; counts and bytes are lower bounds when truncated.
    if (listed.truncated === true) summary.truncated = true
    /** @type {Array<{ id: string, movedAt: number, bytes: number }>} */
    const sized = []
    for (let index = 0; index < listed.entryDirs.length; index += 1) {
      const meta = await readTrashMeta(listed.entryDirs[index])
      if (meta === null || meta.bytesTruncated === true) summary.bytesComplete = false
      const bytes = meta !== null && typeof meta.bytes === 'number' && Number.isFinite(meta.bytes) ? meta.bytes : 0
      const movedAt = meta !== null && typeof meta.movedAt === 'number' && Number.isFinite(meta.movedAt)
        ? meta.movedAt
        : Math.floor(Number((await lstatOrNull(listed.entryDirs[index]))?.mtimeMs) || 0)
      summary.bytes += bytes
      sized.push({ id: listed.names[index], movedAt, bytes })
    }
    if (sized.length > 0) {
      sized.sort((left, right) => left.movedAt - right.movedAt)
      summary.oldestMovedAt = sized[0].movedAt
      if (config.trashRetentionDays > 0) {
        summary.overRetention = sized[0].movedAt > 0 && now() - sized[0].movedAt > config.trashRetentionDays * 86_400_000
      }
      if (config.trashMaxBytes > 0 && summary.bytes > config.trashMaxBytes) {
        summary.overCapacity = true
        // Oldest-first list whose purge would bring the trash under the configured cap (bounded).
        let remaining = summary.bytes
        for (const entry of sized) {
          if (remaining <= config.trashMaxBytes || summary.suggestedEntryIds.length >= 50) break
          summary.suggestedEntryIds.push(entry.id)
          remaining -= entry.bytes
        }
      }
    }
    return summary
  }

  // #endregion

  // #region measure ---------------------------------------------------------------------------

  /** Folder-size previews are advisory: cached briefly so re-planning does not re-walk the tree. */
  const PREVIEW_CACHE_TTL_MS = 30_000
  const PREVIEW_CACHE_MAX = 64
  /** @type {Map<string, { at: number, device: number | null, inode: number | null, stats: object }>} */
  const previewCache = new Map()

  /** @returns {void} */
  function clearPreviewCache() {
    previewCache.clear()
  }

  /**
   * Walk one workspace directory with a short-lived cache (SPEC §5.10). The cache key includes the
   * directory's device/inode, so a replaced folder is never answered from a stale walk; any mutation
   * clears the cache, and the deletion path never trusts a cached size.
   * @param {string} directoryPath - workspace path.
   * @param {{ signal?: { aborted?: boolean } }} [options] - caller cancellation.
   * @returns {Promise<object>} `walkTree` stats.
   */
  async function previewWorkspaceStats(directoryPath, options = {}) {
    throwIfAborted(options.signal, 'The workspace measurement was cancelled.')
    let key = directoryPath
    let device = null
    let inode = null
    try {
      const canonical = await canonicalizeDirectory(directoryPath)
      if (canonical.ok) {
        key = canonical.path
        const stat = await fs.lstat(canonical.path)
        if (typeof stat.dev === 'number') device = stat.dev
        if (typeof stat.ino === 'number') inode = stat.ino
      }
    } catch {
      /* fall back to an uncached walk for a path that vanished mid-preview */
    }
    const cached = previewCache.get(key)
    if (cached !== undefined && cached.device === device && cached.inode === inode && now() - cached.at < PREVIEW_CACHE_TTL_MS) {
      return cached.stats
    }
    const stats = await walkTree(directoryPath, { signal: options.signal })
    previewCache.set(key, { at: now(), device, inode, stats })
    if (previewCache.size > PREVIEW_CACHE_MAX) {
      const oldest = previewCache.keys().next().value
      if (oldest !== undefined) previewCache.delete(oldest)
    }
    return stats
  }

  /**
   * `POST /api/cleanup.measure` payload (SPEC §4.2). Unknown ids are simply absent; walks are bounded
   * per directory and never follow symlinks.
   * @param {object} request - `{ workspaceIds?, sessionIds? }`.
   * @param {{ signal?: { aborted?: boolean } }} [options] - caller cancellation.
   * @returns {Promise<object>} envelope.
   */
  async function measure(request, options = {}) {
    if (options.signal?.aborted === true) {
      return fail('CANCELLED', 'The measure request was cancelled before it started.')
    }
    const validation = validateIdListRequest(request)
    if (!validation.ok) return validation.envelope
    const { workspaceIds, sessionIds } = validation.value
    // Backlog 2.2: bound per-request work; the client measures in chunks well below this.
    const requested = workspaceIds.length + sessionIds.length
    if (requested > MAX_MEASURE_IDS) {
      return fail('BAD_REQUEST', `At most ${MAX_MEASURE_IDS} ids may be measured per request.`, { limit: MAX_MEASURE_IDS, count: requested })
    }
    /** @type {Record<string, object>} */
    const workspaces = {}
    /** @type {Record<string, object>} */
    const sessions = {}
    try {
      for (const id of workspaceIds) {
        throwIfAborted(options.signal, 'The measure request was cancelled.')
        const entity = registry().get(id)
        if (!entity) continue
        const workspacePath = workspaceDirectoryInfo(entity).main
        if (workspacePath === '') continue
        const stats = await previewWorkspaceStats(workspacePath, { signal: options.signal })
        workspaces[id] = stats.missing
          ? { bytes: 0, files: 0, dirs: 0, truncated: false, missing: true }
          : {
            bytes: stats.bytes,
            files: stats.files,
            dirs: stats.dirs,
            newestMtime: stats.newestMtime,
            truncated: stats.truncated,
          }
      }
      // Locate every requested session from ONE persistence listing. The JSONL backend's
      // `stat(id)` scans all project directories, so a per-id loop costs seconds on a large history.
      let sessionById = null
      if (sessionIds.length > 0) {
        sessionById = new Map()
        for (const snapshot of await listStoredSessions({ signal: options.signal })) {
          const snapshotId = snapshot?.header?.id
          if (typeof snapshotId === 'string') sessionById.set(snapshotId, snapshot)
        }
      }
      for (const id of sessionIds) {
        throwIfAborted(options.signal, 'The measure request was cancelled.')
        const snapshot = sessionById?.get(id)
        if (snapshot === undefined || snapshot === null) continue
        const artifact = sessionArtifactOf(snapshot)
        const locationPath = artifact.locationPath
        if (locationPath === null) {
          // A backend that persists events without a per-Session file (for example SQLite) has no
          // walkable artifact and no snapshot size: report capacity as unknown instead of claiming
          // an empty Session. A genuinely unmaterialized JSONL row keeps the old zeroes.
          sessions[id] = artifact.kind === 'persisted-no-path'
            ? { bytes: null, files: 0, bytesSource: 'none', unknown: true }
            : { bytes: 0, files: 0 }
          continue
        }
        // Backlog 2.2: validate the JSONL layout before walking, so an odd location can never make
        // this read-only route walk a shared parent directory.
        const layout = sessionDirectoryFromLocation(locationPath)
        if (!layout.ok) {
          sessions[id] = { bytes: 0, files: 0, unmeasured: layout.code }
          continue
        }
        const stats = await walkTree(layout.sessionDir, { signal: options.signal })
        sessions[id] = {
          bytes: stats.bytes,
          files: stats.files,
          bytesSource: 'walk',
          ...(stats.truncated ? { truncated: true } : {}),
          ...(stats.missing ? { missing: true } : {}),
        }
      }
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message)
      throw error
    }
    return ok({ workspaces, sessions })
  }

  /**
   * Validate the shared optional-id-list request used by `measure`.
   * @param {object} request - request body.
   * @returns {{ ok: true, value: { workspaceIds: string[], sessionIds: string[] } } | { ok: false, envelope: object }}
   */
  function validateIdListRequest(request) {
    if (!isPlainObject(request)) return { ok: false, envelope: fail('BAD_REQUEST', 'The request body must be a JSON object.') }
    const workspaceIds = request.workspaceIds
    const sessionIds = request.sessionIds
    if (workspaceIds !== undefined && !isStringArray(workspaceIds)) {
      return { ok: false, envelope: fail('BAD_REQUEST', '"workspaceIds" must be an array of strings.') }
    }
    if (sessionIds !== undefined && !isStringArray(sessionIds)) {
      return { ok: false, envelope: fail('BAD_REQUEST', '"sessionIds" must be an array of strings.') }
    }
    return {
      ok: true,
      value: {
        workspaceIds: dedupeStrings(workspaceIds ?? []),
        sessionIds: dedupeStrings(sessionIds ?? []),
      },
    }
  }

  // #endregion

  // #region usage ------------------------------------------------------------------------------

  /** @type {ReturnType<typeof createUsageReader> | null} */
  let usageReader = null

  /**
   * One usage reader per engine, so a successful fold is cached across requests and repeated usage
   * calls cost one read per changed Session (SPEC §4.10/§5.11).
   * @returns {ReturnType<typeof createUsageReader>}
   */
  function usageReaderOf() {
    if (usageReader === null) {
      usageReader = createUsageReader({
        observeSession(id, options) {
          const query = deps.sessionQuery
          // No exact observation on this Host: `undefined` tells the reader to use readSession.
          if (query === null || query === undefined || typeof query.observeSession !== 'function') return undefined
          return query.observeSession(id, options)
        },
        readSession(id) {
          const query = deps.sessionQuery
          if (query === null || query === undefined || typeof query.readSession !== 'function') {
            throw new Error('The session query service is unavailable.')
          }
          return query.readSession(id)
        },
        limit: MAX_USAGE_SESSION_IDS,
      })
    }
    return usageReader
  }

  /**
   * Whether the optional `sessionQuery` seam can fold usage at all (SPEC §3/§4.10). An optional
   * `available()` lets `index.js` report a lazily-resolved service that has not loaded yet; a seam
   * without it is usable when it exposes either the exact `observeSession` (0.2.3+) or the legacy
   * `readSession`.
   * @returns {boolean}
   */
  function usageCapabilityAvailable() {
    const query = deps.sessionQuery
    if (query === null || query === undefined) return false
    // Both probes live inside the try: a service whose `readSession`/`available` is a throwing
    // property accessor must degrade to "no capability", not fail the inventory (SPEC §3).
    try {
      if (typeof query.available === 'function' && query.available() !== true) return false
      return typeof query.observeSession === 'function' || typeof query.readSession === 'function'
    } catch {
      return false
    }
  }

  /**
   * Whether the optional projection-cache seam can drop a deleted Session's record (SPEC §3/§5.5).
   * A throwing capability probe degrades to `false`: the overview must still render, and the missing
   * capability is reported once here instead of warning on every plan.
   * @returns {boolean}
   */
  function projectionCacheAvailable() {
    const cache = deps.projectionCache
    if (cache === null || cache === undefined) return false
    try {
      return typeof cache.available === 'function' && cache.available() === true
    } catch {
      return false
    }
  }

  /**
   * Validate one `POST /api/cleanup.usage` request (SPEC §4.10): 1 to 200 ids, each a non-empty
   * string. Duplicate ids are de-duplicated silently, and the cap counts distinct ids — the same
   * order `measure` uses, so repeating an id never turns into a refusal.
   * @param {unknown} request - request body.
   * @returns {{ ok: true, value: { sessionIds: string[] } } | { ok: false, envelope: object }}
   */
  function validateUsageRequest(request) {
    if (!isPlainObject(request)) {
      return { ok: false, envelope: fail('BAD_REQUEST', 'The request body must be a JSON object.') }
    }
    const sessionIds = request.sessionIds
    if (!Array.isArray(sessionIds)) {
      return { ok: false, envelope: fail('BAD_REQUEST', '"sessionIds" must be an array of session ids.') }
    }
    if (sessionIds.length === 0) {
      return { ok: false, envelope: fail('BAD_REQUEST', '"sessionIds" must name at least one session.') }
    }
    for (const id of sessionIds) {
      if (typeof id !== 'string' || id === '') {
        return { ok: false, envelope: fail('BAD_REQUEST', 'Each session id must be a non-empty string.') }
      }
    }
    const distinct = dedupeStrings(sessionIds)
    if (distinct.length > MAX_USAGE_SESSION_IDS) {
      return {
        ok: false,
        envelope: fail('BAD_REQUEST', `"sessionIds" accepts at most ${String(MAX_USAGE_SESSION_IDS)} entries.`),
      }
    }
    return { ok: true, value: { sessionIds: distinct } }
  }

  /**
   * Index one persistence listing by session id so usage cache keys come from the same cheap
   * snapshot the inventory already reads. The reader keys on the snapshot's opaque `revision` (the
   * real JSONL backend's change token) or, for a backend without one, `(eventCount, sizeBytes)`.
   * @param {object[]} snapshots - stored session snapshots.
   * @returns {Map<string, object>}
   */
  function indexSessionSnapshots(snapshots) {
    /** @type {Map<string, object>} */
    const index = new Map()
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const id = snapshot?.header?.id
      if (typeof id === 'string' && !index.has(id)) index.set(id, snapshot)
    }
    return index
  }

  /**
   * `POST /api/cleanup.usage` payload (SPEC §4.10 + §5.11).
   *
   * Usage is folded from the Host's `sessionQuery` seam, never by opening a log file. One unreadable
   * Session becomes that id's `failed` entry while every other id still folds; a Host without the
   * seam answers `available: false` with an empty map, which is what hides the client surface.
   *
   * An aborted request that has not started reading any log answers `CANCELLED`; an abort that lands
   * while the batch is underway makes the reader stop starting new reads and answer with whatever it
   * already folded (a partial map is still a valid usage payload, not a failure).
   *
   * @param {object} request - `{ sessionIds }`.
   * @param {{ signal?: { aborted?: boolean } }} [options] - request cancellation.
   * @returns {Promise<object>} envelope.
   */
  async function usage(request, options = {}) {
    if (options.signal?.aborted === true) {
      return fail('CANCELLED', 'The usage request was cancelled before it started.')
    }
    const validation = validateUsageRequest(request)
    if (!validation.ok) return validation.envelope
    const { sessionIds } = validation.value
    if (!usageCapabilityAvailable()) return ok({ available: false, usage: {} })
    // The snapshot listing only feeds the cache key. An unreadable listing costs a re-fold, not a
    // failed request: the per-id seam is still the authority on whether a Session exists.
    /** @type {Map<string, object> | null} */
    let snapshotById = null
    try {
      snapshotById = indexSessionSnapshots(await listStoredSessions({ signal: options.signal }))
    } catch {
      snapshotById = null
    }
    // The listing is the last thing before the first log read; an abort that arrived meanwhile means
    // nothing was read yet, so the documented CANCELLED answer is still available.
    if (options.signal?.aborted === true) {
      return fail('CANCELLED', 'The usage request was cancelled before any session log was read.')
    }
    const folded = await usageReaderOf().readMany(sessionIds, {
      snapshotOf: (id) => (snapshotById === null ? null : (snapshotById.get(id) ?? null)),
      ...(options.signal === undefined || options.signal === null ? {} : { signal: options.signal }),
    })
    const payload = { available: true, usage: folded.usage }
    if (Object.keys(folded.failed).length > 0) payload.failed = folded.failed
    return ok(payload)
  }

  // #endregion

  // #region plan ------------------------------------------------------------------------------

  /**
   * `POST /api/cleanup.plan` (SPEC §4.3 + §5). Resolution failures are `ok: false` domain failures;
   * everything resolvable produces a plan whose `blockers` gate execution.
   * @param {object} request - plan request.
   * @returns {Promise<object>} envelope.
   */
  async function plan(request, options = {}) {
    if (options.signal?.aborted === true) return fail('CANCELLED', 'The plan request was cancelled before it started.')
    const validation = validatePlanRequest(request)
    if (!validation.ok) return validation.envelope
    const { targets, mode, includeSessions, includeDescendants, force } = validation.value
    if (mode === 'permanent' && config.allowPermanentDeletion === false) {
      return fail('PERMANENT_DISABLED', 'Permanent deletion is disabled by configuration; only the trash mode is available.')
    }
    try {
      return await buildPlan({ targets, mode, includeSessions, includeDescendants, force }, options)
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
  }

  /**
   * Validate and normalize a plan request body.
   * @param {object} request - request body.
   * @returns {{ ok: true, value: { targets: { kind: 'workspace' | 'session', id: string }[], mode: 'trash' | 'permanent', includeSessions: boolean, includeDescendants: boolean, force: boolean } } | { ok: false, envelope: object }}
   */
  function validatePlanRequest(request) {
    if (!isPlainObject(request)) return { ok: false, envelope: fail('BAD_REQUEST', 'The request body must be a JSON object.') }
    if (!Array.isArray(request.targets) || request.targets.length === 0) {
      return { ok: false, envelope: fail('BAD_REQUEST', '"targets" must be a non-empty array.') }
    }
    if (request.targets.length > MAX_PLAN_TARGETS) {
      return { ok: false, envelope: fail('BAD_REQUEST', `"targets" accepts at most ${MAX_PLAN_TARGETS} entries.`) }
    }
    /** @type {{ kind: 'workspace' | 'session', id: string }[]} */
    const targets = []
    for (const raw of request.targets) {
      if (!isPlainObject(raw)) return { ok: false, envelope: fail('BAD_REQUEST', 'Each target must be an object.') }
      if (raw.kind !== 'workspace' && raw.kind !== 'session') {
        return { ok: false, envelope: fail('BAD_REQUEST', 'Each target kind must be "workspace" or "session".') }
      }
      if (typeof raw.id !== 'string' || raw.id.trim() === '') {
        return { ok: false, envelope: fail('BAD_REQUEST', 'Each target needs a non-empty string id.') }
      }
      targets.push({ kind: raw.kind, id: raw.id })
    }
    let mode = 'trash'
    if (request.mode !== undefined) {
      if (request.mode !== 'trash' && request.mode !== 'permanent') {
        return { ok: false, envelope: fail('BAD_REQUEST', '"mode" must be "trash" or "permanent".') }
      }
      mode = request.mode
    }
    let includeSessions = true
    if (request.includeSessions !== undefined) {
      if (typeof request.includeSessions !== 'boolean') {
        return { ok: false, envelope: fail('BAD_REQUEST', '"includeSessions" must be a boolean.') }
      }
      includeSessions = request.includeSessions
    }
    let includeDescendants = true
    if (request.includeDescendants !== undefined) {
      if (typeof request.includeDescendants !== 'boolean') {
        return { ok: false, envelope: fail('BAD_REQUEST', '"includeDescendants" must be a boolean.') }
      }
      includeDescendants = request.includeDescendants
    }
    let force = false
    if (request.force !== undefined) {
      if (typeof request.force !== 'boolean') {
        return { ok: false, envelope: fail('BAD_REQUEST', '"force" must be a boolean.') }
      }
      force = request.force
    }
    if (force && targets.some((target) => target.kind !== 'session')) {
      return {
        ok: false,
        envelope: fail('BAD_REQUEST', '"force" is only available for session targets; workspace directories cannot be force-deleted.'),
      }
    }
    return { ok: true, value: { targets, mode, includeSessions, includeDescendants, force } }
  }

  /**
   * Resolve the plan's deletion set and decide every block/warning (SPEC §5.1-§5.4).
   * @param {{ targets: { kind: string, id: string }[], mode: 'trash' | 'permanent', includeSessions: boolean, includeDescendants: boolean, force?: boolean }} input
   * @returns {Promise<object>} envelope.
   */
  async function buildPlan(input, options = {}) {
    throwIfAborted(options.signal, 'The plan request was cancelled.')
    const { targets, mode, includeSessions, includeDescendants, force = false } = input
    // `retain: false` is a validation-only build (used when queueing a permanent deletion so its
    // typed name can be checked): it must not insert a plan record, and must not prune — pruning with
    // a full plan table would evict the plan the user is actually reviewing.
    const retain = options.retain !== false

    /** @type {Map<string, object>} */
    const workspaceEntities = new Map()
    /** @type {Map<string, object>} */
    const sessionTargets = new Map()
    /** @type {object[]} */
    const requestedTargets = []

    for (const target of targets) {
      throwIfAborted(options.signal, 'The plan request was cancelled.')
      if (target.kind === 'workspace') {
        const entity = registry().get(target.id)
        if (entity === undefined || entity === null) return fail('UNKNOWN_WORKSPACE', `Unknown workspace "${target.id}".`)
        if (!workspaceEntities.has(target.id)) {
          workspaceEntities.set(target.id, entity)
          const workspacePath = workspaceDirectoryInfo(entity).main
          requestedTargets.push({
            kind: 'workspace',
            id: target.id,
            title: typeof entity.title === 'string' ? entity.title : lastSegment(workspacePath),
            path: workspacePath !== '' ? workspacePath : null,
          })
        }
      } else {
        if (sessionTargets.has(target.id)) continue
        const resolved = await resolveSession(target.id, undefined, { signal: options.signal })
        if (!resolved.ok) return resolved.envelope
        sessionTargets.set(target.id, { ...resolved.value, isDescendant: false })
        requestedTargets.push({ kind: 'session', id: target.id, title: null, path: resolved.value.dirPath })
      }
    }

    // A session target needs the listing even with includeDescendants off: the workspaceId
    // projection inherits a subagent's ancestor membership from this one snapshot.
    const needsStoredList = workspaceEntities.size > 0 || sessionTargets.size > 0
    /** @type {object[]} */
    const storedSessions = needsStoredList ? await listStoredSessions({ signal: options.signal }) : []
    const membership = workspaceMembershipWithInheritance(storedSessions, sessionWorkspaceMembership())
    /**
     * Sessions whose backend has no per-Session file (SQLite-style). They are never swept into a
     * workspace plan: their data does not live inside the directory, so treating them as targets
     * would fabricate blockers, inflate the 1000-item hard cap and produce one warning per row.
     * An explicitly selected Session is still kept (and blocked) later in the session loop.
     * @type {Set<string>}
     */
    const sharedBackendSessionIds = new Set()
    for (const snapshot of storedSessions) {
      const id = snapshot?.header?.id
      if (typeof id === 'string' && sessionArtifactOf(snapshot).kind === 'persisted-no-path') sharedBackendSessionIds.add(id)
    }

    // Inspect the workspace directories first. A missing directory takes the registration-only
    // path (SPEC §5.3), so it must NOT sweep stored sessions whose recorded cwd merely spells that
    // path — the plan's warning and its item list used to disagree about that.
    // One bucketing pass for every targeted workspace.
    const planInsideIndex = buildInsideIndex(
      [...workspaceEntities.values()].map((entity) => workspaceDirectoryInfo(entity).main).filter((value) => typeof value === 'string' && value !== ''),
      storedSessions,
    )
    /** @type {Map<string, object>} */
    const workspaceInspections = new Map()
    // One read-only Git probe budget/cache per plan (nested workspaces share a repository).
    const gitProbe = { deadline: now() + GIT_PLAN_BUDGET_MS, cache: new Map(), now }
    for (const [workspaceId, entity] of workspaceEntities) {
      throwIfAborted(options.signal, 'The plan request was cancelled.')
      const workspacePath = workspaceDirectoryInfo(entity).main
      workspaceInspections.set(
        workspaceId,
        await inspectWorkspace(entity, {
          mode,
          storedSessions,
          insideSessionIds: workspacePath !== '' ? planInsideIndex.get(workspacePath) : undefined,
          probeGit: true,
          gitProbe,
          crossProcessProbe: true,
          signal: options.signal,
        }),
      )
    }

    // Sessions pulled in by workspace targets depend on the Host model. DSH 0.4 owns workspace
    // membership in the durable registry (`entity.sessionIds`), not in the Session header's `cwd`;
    // sweeping by `cwd` there would delete sessions that merely started inside the folder while
    // belonging to another workspace (or to none). DSH 0.3 has no environment model and its
    // `sessionIds` is only the exact-cwd list, while deleting a folder has always swept every stored
    // session whose recorded cwd is inside it, subdirectories included — keep that rule there so a
    // 0.3 Host does not silently stop deleting nested session logs. The `cwd`-based set stays
    // available as `insideSessionIds` for display, local liveness and the cross-process write-lease
    // probe, which must still cover every session whose log may be touched or whose recorded
    // directory is inside.
    const useEnvironmentMembership = workspaceEnvironmentModel()
    /** @type {Map<string, Set<string>>} */
    const workspaceInside = new Map()
    for (const [workspaceId, entity] of workspaceEntities) {
      const workspacePath = workspaceDirectoryInfo(entity).main
      const inspection = workspaceInspections.get(workspaceId)
      const inside = new Set()
      if (workspacePath !== '' && inspection.missing !== true) {
        for (const snapshot of storedSessions) {
          const sessionId = snapshot?.header?.id
          if (typeof sessionId !== 'string' || sessionId === '') continue
          // No independent file means nothing inside this directory: SESSIONS_FROM_DIR explains that
          // it survives, rather than making it a fake deletion target.
          if (sharedBackendSessionIds.has(sessionId)) continue
          if (useEnvironmentMembership) {
            if (membership.get(sessionId) === workspaceId) inside.add(sessionId)
            continue
          }
          // DSH 0.3 path model: a subdirectory session is still part of the folder's stored history.
          const cwd = snapshot?.header?.cwd
          if (typeof cwd === 'string' && cwd !== '' && isInside(workspacePath, cwd)) inside.add(sessionId)
        }
      }
      workspaceInside.set(workspaceId, inside)
    }

    // Descendant roots: explicitly targeted sessions only when `includeDescendants` is on, and the
    // sessions pulled in by `includeSessions` (their subagent children are part of the folder's
    // stored history and always included with it).
    /** @type {object[]} */
    const items = []
    /** @type {object[]} */
    const warnings = []
    /** @type {object[]} */
    const blockers = []

    // Deleting one registered workspace also deletes any other registered workspace nested
    // inside it. Warn always; refuse in permanent mode, where the collateral directory cannot be
    // recovered from the trash.
    let registeredWorkspaces = []
    try {
      registeredWorkspaces = registry().list().map((entity) => {
        let sessionIds = []
        try {
          const ids = entity?.sessionIds
          if (Array.isArray(ids)) sessionIds = ids.filter((id) => typeof id === 'string')
        } catch {
          /* an unreadable member list only means no member/order snapshot is recorded */
        }
        const info = workspaceDirectoryInfo(entity)
        return {
          id: typeof entity?.id === 'string' ? entity.id : null,
          title: typeof entity?.title === 'string' ? entity.title : '',
          path: info.main || null,
          paths: info.directories.length > 0 ? info.directories : (info.main !== '' ? [info.main] : []),
          sessionIds,
        }
      }).filter((entity) => entity.id !== null)
    } catch {
      registeredWorkspaces = []
    }
    const registeredOrderIds = registeredWorkspaces.map((entity) => entity.id)
    /**
     * Registered order at review time, bounded to one durable-order window that contains the deleted
     * workspace itself. A plain prefix would omit a workspace past the bound, leaving restore with no
     * recorded anchor at all; a window keeps the same ordered-id contract while always naming the
     * anchor (the deleted original id) and the neighbours that can re-place it.
     * @param {string} workspaceId - registration being snapshotted.
     * @returns {string[]} ordered workspace ids.
     */
    const workspaceOrderWindow = (workspaceId) => {
      if (registeredOrderIds.length <= MAX_RESTORE_WORKSPACE_ORDER) return registeredOrderIds
      const at = registeredOrderIds.indexOf(workspaceId)
      if (at < 0) return registeredOrderIds.slice(0, MAX_RESTORE_WORKSPACE_ORDER)
      const before = Math.floor((MAX_RESTORE_WORKSPACE_ORDER - 1) / 2)
      let start = Math.max(0, at - before)
      const end = Math.min(registeredOrderIds.length, start + MAX_RESTORE_WORKSPACE_ORDER)
      start = Math.max(0, end - MAX_RESTORE_WORKSPACE_ORDER)
      return registeredOrderIds.slice(start, end)
    }
    /** @type {Map<string, { id: string, title: string, path: string | null, paths: string[], sessionIds: string[] }>} */
    const registeredById = new Map(registeredWorkspaces.map((entity) => [entity.id, entity]))
    for (const outer of requestedTargets) {
      if (outer.kind !== 'workspace' || typeof outer.path !== 'string' || outer.path === '') continue
      for (const inner of registeredWorkspaces) {
        if (inner.id === outer.id) continue
        const contained = inner.paths.filter((directory) => isInside(outer.path, directory))
        if (contained.length === 0) continue
        // A separately registered workspace's ADDITIONAL directory (DSH 0.4 environments) inside the
        // target is collateral even in trash mode: moving it away leaves that workspace pointing at a
        // directory that is no longer there, and emptying the trash later would delete it without the
        // user ever reviewing it. Only a contained main directory keeps the old warning-only rule for
        // the recoverable trash mode.
        const collateralExtras = contained.filter((directory) => inner.path === null || !samePath(directory, inner.path))
        const listed = contained.join(', ')
        warnings.push(
          warning(
            'WORKSPACE_CONTAINS_WORKSPACE',
            null,
            outer.id,
            `The reviewed workspace "${outer.title}" contains the separately registered workspace "${inner.title}" (${listed}); deleting it removes ${contained.length === 1 ? 'that directory' : 'those directories'} too.`,
          ),
        )
        if (collateralExtras.length > 0) {
          blockers.push(
            blocker(
              'WORKSPACE_CONTAINS_WORKSPACE',
              null,
              outer.id,
              `Deleting this directory would also remove ${collateralExtras.length === 1 ? 'an additional directory' : 'additional directories'} (${collateralExtras.join(', ')}) of the separately registered workspace "${inner.title}". Remove ${collateralExtras.length === 1 ? 'it' : 'them'} from that workspace first.`,
            ),
          )
        } else if (mode === 'permanent') {
          blockers.push(
            blocker(
              'WORKSPACE_CONTAINS_WORKSPACE',
              null,
              outer.id,
              `Permanent deletion would remove the separately registered workspace "${inner.title}" inside this directory. Delete that workspace first, or use the trash mode.`,
            ),
          )
        }
      }
    }

    const roots = new Set()
    if (includeDescendants) for (const id of sessionTargets.keys()) roots.add(id)
    if (includeSessions) for (const inside of workspaceInside.values()) for (const id of inside) roots.add(id)
    const perRootDescendants = roots.size > 0 ? descendantClosure(storedSessions, roots) : new Map()
    // Bound the work before the per-session resolve/scan loop below. The later, authoritative check
    // counts the items that actually made it into the plan; this one stops a huge sweep from doing
    // thousands of file-system reads only to be refused afterwards.
    const candidateSessionIds = new Set(sessionTargets.keys())
    if (includeSessions) for (const inside of workspaceInside.values()) for (const id of inside) candidateSessionIds.add(id)
    for (const descendantIds of perRootDescendants.values()) {
      for (const id of descendantIds) {
        if (!sharedBackendSessionIds.has(id)) candidateSessionIds.add(id)
      }
    }
    if (candidateSessionIds.size > MAX_PLAN_SESSION_ITEMS) {
      return sessionLimitFailure(candidateSessionIds.size)
    }
    /** @type {Map<string, { snapshot: object, locationPath: string | null, dirPath: string | null, isDescendant: boolean }>} */
    const sessionItemsById = new Map()

    // Explicit targets keep their freshly stat'ed snapshot.
    for (const [id, resolved] of sessionTargets) {
      sessionItemsById.set(id, {
        snapshot: resolved.snapshot,
        locationPath: resolved.locationPath,
        dirPath: resolved.dirPath,
        dirCanonical: resolved.dirCanonical,
        dirDevice: resolved.dirDevice,
        dirInode: resolved.dirInode,
        dirMissing: resolved.dirMissing,
        isDescendant: false,
      })
    }
    if (needsStoredList) {
      /** @type {Map<string, object>} */
      const storedById = new Map()
      for (const snapshot of storedSessions) {
        const id = snapshot?.header?.id
        if (typeof id === 'string') storedById.set(id, snapshot)
      }
      // Sessions reached through the workspace's `cwd` predicate are directly included; only the
      // subagent closure marks `isDescendant` (SPEC §4.3 item field).
      const insideIncluded = new Set()
      if (includeSessions) for (const inside of workspaceInside.values()) for (const id of inside) insideIncluded.add(id)
      const included = new Set(insideIncluded)
      for (const descendantIds of perRootDescendants.values()) for (const id of descendantIds) included.add(id)
      for (const id of included) {
        if (sessionItemsById.has(id) || sharedBackendSessionIds.has(id)) continue
        const snapshot = storedById.get(id)
        if (snapshot === undefined) continue
        const resolved = await resolveSession(id, snapshot, { signal: options.signal })
        if (!resolved.ok) {
          // An indirectly swept session (cwd predicate or subagent closure) with an
          // unrecognizable stored layout must not abort the whole workspace plan. Skip it and say so;
          // an explicitly targeted session still fails the plan.
          warnings.push(
            warning(
              'SESSION_NOT_DELETABLE',
              id,
              null,
              'This session log is not in a recognizable stored layout, so it is left untouched and skipped; its workspace record may keep the id.',
            ),
          )
          continue
        }
        sessionItemsById.set(id, {
          snapshot: resolved.value.snapshot,
          locationPath: resolved.value.locationPath,
          dirPath: resolved.value.dirPath,
          dirCanonical: resolved.value.dirCanonical,
          dirDevice: resolved.value.dirDevice,
          dirInode: resolved.value.dirInode,
          dirMissing: resolved.value.dirMissing,
          isDescendant: !insideIncluded.has(id),
        })
      }
    }


    // Workspace items first (they are what the user selected), then session items oldest-first.
    /** @type {{ kind: 'workspace-dir', id: string, title: string, path: string, bytes: number, files: number, dirs: number, truncated: boolean, missing: boolean, entity: object, memberSessionIds: string[], memberTotal: number | null }[]} */
    const workspaceItems = []
    for (const [workspaceId, entity] of workspaceEntities) {
      throwIfAborted(options.signal, 'The plan request was cancelled.')
      const workspacePath = workspaceDirectoryInfo(entity).main
      const title = typeof entity.title === 'string' ? entity.title : lastSegment(workspacePath)
      const inspected = workspaceInspections.get(workspaceId) ?? (await inspectWorkspace(entity, {
        mode,
        storedSessions,
        crossProcessProbe: true,
        signal: options.signal,
      }))
      blockers.push(...inspected.blockers)
      warnings.push(...inspected.warnings)
      const stats = inspected.missing
        ? { bytes: 0, files: 0, dirs: 0, newestMtime: 0, truncated: false, missing: true }
        : await walkTree(workspacePath, { signal: options.signal })
      if (stats.truncated) {
        warnings.push(warning('SCAN_TRUNCATED', null, workspaceId, 'The directory scan hit its budget; the reported size is a lower bound.'))
      }
      if (stats.bytes > LARGE_TARGET_BYTES) {
        warnings.push(warning('LARGE_TARGET', null, workspaceId, 'This workspace directory is larger than 1 GiB.'))
      }
      // Sessions that reference this folder but will survive the deletion end up ungrouped once the
      // registration is deleted; that is worth telling the user before they lose the grouping.
      const survivingInside = inspected.missing === true ? [] : [...inspected.insideSessionIds].filter((id) => !sessionItemsById.has(id))
      if (survivingInside.length > 0) {
        warnings.push(
          warning(
            'SESSIONS_FROM_DIR',
            null,
            workspaceId,
            `${survivingInside.length} stored session(s) reference this directory but their logs live elsewhere; deleting the folder leaves them ungrouped.`,
          ),
        )
      }
      let memberSessionIds = []
      let memberTotal = null
      try {
        const ids = entity?.sessionIds
        if (Array.isArray(ids)) {
          const recordedIds = dedupeStrings(ids.filter((id) => typeof id === 'string'))
          memberSessionIds = recordedIds.slice(0, MAX_RESTORE_MEMBERS)
          if (recordedIds.length > memberSessionIds.length) memberTotal = recordedIds.length
        }
      } catch {
        /* an unreadable member list only means the restore snapshot records no members */
      }
      workspaceItems.push({
        kind: 'workspace-dir',
        id: workspaceId,
        title,
        path: workspacePath,
        bytes: stats.bytes,
        files: stats.files,
        dirs: stats.dirs,
        truncated: stats.truncated,
        missing: inspected.missing,
        device: inspected.device,
        inode: inspected.inode,
        entity,
        memberSessionIds,
        memberTotal,
      })
    }
    // SPEC §4.3: one typed folder name must never authorize deleting several folders, so a permanent
    // plan may name at most one directory that still exists. Batch deletion belongs to the trash mode.
    if (mode === 'permanent') {
      const existingDirs = workspaceItems.filter((item) => !item.missing)
      if (existingDirs.length > 1) {
        return fail(
          'PERMANENT_MULTIPLE_DIRECTORIES',
          'Permanent deletion accepts one workspace directory per plan; delete them one at a time, or use the trash mode for a batch.',
          { workspaceIds: existingDirs.map((item) => item.id) },
        )
      }
    }
    for (const item of workspaceItems) {
      items.push({ kind: 'workspace-dir', id: item.id, title: item.title, path: item.path, bytes: item.bytes, files: item.files, dirs: item.dirs, truncated: item.truncated })
    }

    /** @type {{ kind: 'session', id: string, workspaceId: string | null, path: string | null, bytes: number, files: number, dirs: number, parentSessionId: string | null, isDescendant: boolean, locationPath: string | null, trashTitle: string, snapshot: object }[]} */
    const sessionItems = []
    const sortedSessionIds = [...sessionItemsById.entries()]
      .sort((left, right) => {
        const leftCreated = epochMs(left[1].snapshot?.header?.createdAt) ?? 0
        const rightCreated = epochMs(right[1].snapshot?.header?.createdAt) ?? 0
        if (leftCreated !== rightCreated) return leftCreated - rightCreated
        return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
      })
    // Bound one reviewed operation. A workspace with thousands of sessions is deleted in batches:
    // the user clears sessions from the Sessions tab first, then removes the directory without
    // sweeping sessions. This keeps a single execute call's duration and risk bounded.
    if (sortedSessionIds.length > MAX_PLAN_SESSION_ITEMS) {
      return sessionLimitFailure(sortedSessionIds.length)
    }
    // One trash-volume probe per plan: a Session log directory on a different volume cannot be moved
    // atomically into the trash, and discovering that only at execution time (after the user
    // confirmed) is a needless failure. Workspace targets already get this check in §5.3 and a
    // workspace plan with an unusable trash also gets TRASH_UNAVAILABLE there; a session-only plan
    // must report the same unusable trash here instead of failing every item at execution.
    const sessionTrashDevice = mode === 'trash' && sortedSessionIds.length > 0
      ? await nearestExistingDevice(config.trashRoot)
      : null
    if (mode === 'trash' && sortedSessionIds.length > 0 && sessionTrashDevice === null && workspaceEntities.size === 0) {
      blockers.push(
        blocker('TRASH_UNAVAILABLE', null, null, 'The cleanup trash location cannot be inspected; the trash mode is unavailable.'),
      )
    }
    for (const [sessionId, entry] of sortedSessionIds) {
      throwIfAborted(options.signal, 'The plan request was cancelled.')
      const header = isPlainObject(entry.snapshot?.header) ? entry.snapshot.header : {}
      const artifact = sessionArtifactOf(entry.snapshot)
      const explicitTarget = sessionTargets.has(sessionId)
      let alreadyNotDeletable = false
      if (artifact.kind === 'persisted-no-path') {
        // The events live in a shared backend (for example SQLite), not in a per-Session file this
        // plugin can move or remove. An explicitly reviewed Session must block the plan so execute
        // refuses before touching the registry, the pin/archive sets or the projection cache. A
        // Session merely swept in by a workspace is skipped with a warning: its data is not inside
        // the directory being deleted, so it must not block an otherwise valid folder cleanup.
        if (explicitTarget) {
          blockers.push(
            blocker(
              'SESSION_NOT_DELETABLE',
              sessionId,
              null,
              'This Session is stored by a backend without an independent log file, so this plugin cannot delete its data safely.',
            ),
          )
          alreadyNotDeletable = true
        } else {
          // Defensive: the sweep above already excludes shared-backend rows, so this path should not
          // be reached with a stored backend. Skip silently rather than warn once per row.
          continue
        }
      }
      // A backend that reports `capabilities().delete === false` (the SQLite store) cannot delete its
      // data at all. An explicitly reviewed Session must be refused before the user confirms, not
      // discovered per-item at execution. Sessions swept in by a workspace are already skipped above
      // through the persisted-no-path rule, so this only blocks an explicit target.
      if (!alreadyNotDeletable && explicitTarget && sessionDeletionUnsupported()) {
        blockers.push(
          blocker(
            'SESSION_NOT_DELETABLE',
            sessionId,
            null,
            'The session persistence backend reports that it does not support deletion, so this Session cannot be deleted safely.',
          ),
        )
      }
      const liveState = livenessOf(sessionId)
      const liveBlocker = sessionBlockerFor(sessionId, { forceLive: force && forceClosable(sessionId, liveState) })
      if (liveBlocker !== null) {
        blockers.push(liveBlocker)
      } else if (force && liveState.live) {
        // The user explicitly accepted closing the live Agent and deleting its log. The closer will
        // dispose the captured AgentHandle before the first file mutation, so the row leaves the
        // session list with the usual session/disposed path.
        warnings.push(
          warning(
            'FORCED_LIVE_SESSION',
            sessionId,
            null,
            'This session is open in a live agent; force deletion closes that agent and removes its log now, so the session leaves this app run\'s list.',
          ),
        )
      }
      // Cross-process liveness for explicitly reviewed sessions: another Host sharing `$DSH_HOME`
      // can hold the persistence write claim even though this process' `sessions`/`agents` services
      // cannot see it. Swept-in sessions are probed one by one immediately before their mutation
      // instead; probing thousands during planning would be O(sessions x project dirs).
      if (
        liveBlocker === null &&
        !liveState.live &&
        options.probeSessionWritability !== false &&
        sessionTargets.has(sessionId) &&
        entry.dirPath !== null &&
        entry.dirMissing !== true
      ) {
        const writability = await probeSessionWritability([sessionId], { signal: options.signal })
        if (writability !== null) {
          // Force closes only Agents in THIS process; it cannot release another Host's write lease.
          // A cross-process writer is therefore always a blocker, never a downgraded warning.
          blockers.push(blocker(writability.code, sessionId, null, writability.message))
        }
      }
      // Backlog 2.2: the persistence snapshot already carries the log size; walk only when it is missing.
      const snapshotBytes = typeof entry.snapshot?.sizeBytes === 'number' && Number.isFinite(entry.snapshot.sizeBytes) && entry.snapshot.sizeBytes >= 0
        ? entry.snapshot.sizeBytes
        : null
      const bytesSource = entry.dirPath === null ? 'none' : (snapshotBytes !== null ? 'snapshot' : 'walk')
      const stats = entry.dirPath === null
        ? { bytes: 0, files: 0, dirs: 0, newestMtime: 0, truncated: false, missing: false }
        : snapshotBytes !== null
          ? { bytes: snapshotBytes, files: 1, dirs: 0, newestMtime: 0, truncated: false, missing: entry.dirMissing === true }
          : await walkTree(entry.dirPath, { signal: options.signal })
      if (sessionTrashDevice !== null && entry.dirPath !== null && entry.dirMissing !== true) {
        const sessionDevice = await fs.lstat(entry.dirPath).then(
          (stat) => (typeof stat.dev === 'number' ? stat.dev : null),
          () => null,
        )
        if (sessionDevice !== null && sessionDevice !== sessionTrashDevice) {
          blockers.push(
            blocker(
              'TRASH_CROSS_DEVICE',
              sessionId,
              null,
              'The trash is on a different volume, so this session log cannot be moved atomically. Use permanent deletion or configure trashRoot on the same volume.',
            ),
          )
        }
      }
      if (stats.truncated) {
        warnings.push(warning('SCAN_TRUNCATED', sessionId, null, 'The session directory scan hit its budget; the reported size is a lower bound.'))
      }
      if (stats.bytes > LARGE_TARGET_BYTES) {
        warnings.push(warning('LARGE_TARGET', sessionId, null, 'This session log is larger than 1 GiB.'))
      }
      const workspaceId = membership.get(sessionId) ?? null
      const workspaceInfo = workspaceId !== null ? registeredById.get(workspaceId) : undefined
      let workspaceMemberBefore = null
      let workspaceMemberAfter = null
      if (workspaceInfo !== undefined) {
        const at = workspaceInfo.sessionIds.indexOf(sessionId)
        if (at >= 0) {
          workspaceMemberBefore = at > 0 ? workspaceInfo.sessionIds[at - 1] : null
          workspaceMemberAfter = at + 1 < workspaceInfo.sessionIds.length ? workspaceInfo.sessionIds[at + 1] : null
        }
      }
      sessionItems.push({
        kind: 'session',
        id: sessionId,
        workspaceId,
        workspacePath: workspaceInfo?.path ?? null,
        workspaceMemberBefore,
        workspaceMemberAfter,
        path: entry.dirPath,
        bytes: stats.bytes,
        bytesSource,
        ...(artifact.kind === 'persisted-no-path' ? { bytesUnknown: true } : {}),
        files: stats.files,
        dirs: stats.dirs,
        truncated: stats.truncated === true,
        missing: stats.missing === true,
        parentSessionId: typeof header.parentSession === 'string' ? header.parentSession : null,
        isDescendant: entry.isDescendant,
        locationPath: entry.locationPath,
        dirCanonical: entry.dirCanonical,
        dirDevice: entry.dirDevice ?? null,
        dirInode: entry.dirInode ?? null,
        dirMissing: entry.dirMissing === true,
        trashTitle: sessionTrashTitle(entry.snapshot, sessionId),
        snapshot: entry.snapshot,
      })
    }
    for (const item of sessionItems) {
      items.push({
        kind: 'session',
        id: item.id,
        workspaceId: item.workspaceId,
        title: null,
        path: item.path,
        bytes: item.bytes,
        bytesSource: item.bytesSource,
        ...(item.bytesUnknown === true ? { bytesUnknown: true } : {}),
        files: item.files,
        ...(item.truncated === true ? { truncated: true } : {}),
        ...(item.missing === true ? { missing: true } : {}),
        parentSessionId: item.parentSessionId,
        isDescendant: item.isDescendant,
      })
    }

    // Informational descendant counts for explicitly requested session targets.
    for (const target of requestedTargets) {
      if (target.kind !== 'session') continue
      const descendants = perRootDescendants.get(target.id)
      if (descendants !== undefined && descendants.size > 0) {
        warnings.push(
          warning(
            'SESSION_HAS_DESCENDANTS',
            target.id,
            null,
            `${descendants.size} subagent session log(s) will also be deleted with this session.`,
          ),
        )
      }
    }

    const totals = {
      workspaces: workspaceItems.length,
      sessions: sessionItems.length,
      files: workspaceItems.reduce((sum, item) => sum + item.files, 0) + sessionItems.reduce((sum, item) => sum + item.files, 0),
      dirs: workspaceItems.reduce((sum, item) => sum + item.dirs, 0) + sessionItems.reduce((sum, item) => sum + (Number(item.dirs) || 0), 0),
      bytes: workspaceItems.reduce((sum, item) => sum + item.bytes, 0) + sessionItems.reduce((sum, item) => sum + item.bytes, 0),
    }

    const confirmation = buildConfirmation(mode, workspaceItems)
    const createdAt = now()
    const expiresAt = createdAt + config.planTtlMs
    const planId = randomUUID()
    const planPayload = {
      planId,
      createdAt,
      expiresAt,
      mode,
      allowPermanentDeletion: config.allowPermanentDeletion,
      // Present only when this review explicitly accepted deleting sessions that are open in this
      // app run (SPEC §4.3 / §5.2). Keeping the flag on the plan makes execute follow the reviewed
      // choice instead of trusting a second request body.
      ...(force ? { force: true } : {}),
      targets: requestedTargets,
      items,
      totals,
      warnings,
      blockers,
      confirmation,
    }

    if (retain) {
      prunePlans()
      plans.set(planId, {
        plan: planPayload,
        // Internal records carry what execution needs and must never leak: location paths for the
        // admission compare, session dirs, and measured trash metadata.
        items: [
          ...workspaceItems.map((item) => ({
            kind: 'workspace-dir',
            id: item.id,
            title: item.title,
            path: item.path,
            bytes: item.bytes,
            files: item.files,
            dirs: item.dirs,
            truncated: item.truncated === true,
            missingDir: item.missing,
            // The exact directory the user reviewed: a same-path replacement keeps the canonical
            // spelling but changes this identity.
            device: item.device ?? null,
            inode: item.inode ?? null,
            // Sessions whose recorded cwd lies inside this directory at plan time. The pre-mutation
            // check re-probes the whole set for another Host's write lease, so a directory that was
            // safe to review cannot be deleted while a second process is writing inside it.
            insideSessionIds: workspaceInspections.get(item.id)?.insideSessionIds ?? [],
            // Restore-state snapshot for the trash entry (never on the wire plan): the members and
            // durable registry order at review time, so a later restore can put both back even after
            // the member Session entries have moved independently.
            memberSessionIds: item.memberSessionIds,
            memberTotal: item.memberTotal,
            workspaceOrder: workspaceOrderWindow(item.id),
          })),
          ...sessionItems.map((item) => ({
            kind: 'session',
            id: item.id,
            workspaceId: item.workspaceId,
            path: item.path,
            locationPath: item.locationPath,
            dirPath: item.path,
            // The canonical directory captured at plan time is what admission and the
            // pre-mutation check compare against; without it a swapped parent symlink passes.
            dirCanonical: item.dirCanonical ?? null,
            // A same-path replacement keeps the canonical spelling but not the file identity.
            dirDevice: item.dirDevice ?? null,
            dirInode: item.dirInode ?? null,
            dirMissing: item.dirMissing === true,
            bytes: item.bytes,
            bytesSource: item.bytesSource,
            files: item.files,
            dirs: item.dirs,
            truncated: item.truncated === true,
            trashTitle: item.trashTitle,
            // Session family bookkeeping travels with the plan so the executed trash entry can record
            // it (SPEC §4.5); it never reaches the wire plan payload.
            origin: sessionOriginOf(item),
            parentSessionId: typeof item.parentSessionId === 'string' ? item.parentSessionId : null,
            // Workspace membership is not inferable after restore (the registration may get a new
            // id), so freeze the workspace path and the two recorded neighbours in the entry.
            workspacePath: item.workspacePath ?? null,
            workspaceMemberBefore: item.workspaceMemberBefore ?? null,
            workspaceMemberAfter: item.workspaceMemberAfter ?? null,
          })),
        ],
        mode,
        expiresAt,
        confirmation,
        force: force === true,
      })
      prunePlans()
    }
    return ok({ plan: planPayload })
  }

  /**
   * The typed-name confirmation requirement (SPEC §4.3): non-null exactly when exactly one existing
   * workspace directory is deleted permanently. Deliberately independent of plan blockers — a blocked
   * plan cannot execute now, but the typed name is also the deliberation gate the deferred route and
   * its start-up run re-validate.
   * @param {'trash' | 'permanent'} mode - plan mode.
   * @param {{ path: string, missing: boolean, title: string }[]} workspaceItems - workspace items.
   * @returns {{ kind: 'typed-name', expected: string, label: string } | null}
   */
  function buildConfirmation(mode, workspaceItems) {
    if (mode !== 'permanent') return null
    // Deliberately independent of `blockers`: a blocked plan cannot execute now, but the user can
    // still choose the deferred route, and the typed folder name is exactly the deliberation gate that
    // the startup run re-validates. Suppressing it here made every blocked permanent directory
    // deletion queueable but unexecutable forever.
    const deletableDirs = workspaceItems.filter((item) => !item.missing && typeof item.path === 'string' && item.path !== '')
    if (deletableDirs.length === 0) return null
    // At most one existing directory is reachable here: buildPlan refuses a permanent plan over
    // several of them (PERMANENT_MULTIPLE_DIRECTORIES), so the typed name always names the one folder.
    const target = deletableDirs[0]
    const expected = lastSegment(target.path)
    return { kind: 'typed-name', expected, label: target.title || expected }
  }

  /**
   * Enforce `maxPlans` by evicting the oldest retained plan. Expiry is deliberately NOT handled here:
   * `execute` classifies an expired plan as `PLAN_EXPIRED` (SPEC §4.4), which it could not do if a
   * later `plan()` call had already dropped the record.
   */
  function prunePlans() {
    while (plans.size > config.maxPlans) {
      const oldest = plans.keys().next().value
      if (oldest === undefined) break
      plans.delete(oldest)
    }
  }

  /**
   * Bound the reviewed purge plans: expired records are useless, and the oldest live record is
   * evicted once `maxPlans` is exceeded. Expiry is not classified here, so a later execution of an
   * evicted-but-unexpired plan answers `PLAN_UNKNOWN` rather than guessing it expired.
   * @returns {void}
   */
  function prunePurgePlans() {
    const reference = now()
    for (const [planId, record] of purgePlans) {
      if (reference > record.expiresAt) purgePlans.delete(planId)
    }
    while (purgePlans.size > config.maxPlans) {
      const oldest = purgePlans.keys().next().value
      if (oldest === undefined) break
      purgePlans.delete(oldest)
    }
  }

  // #endregion

  // #region execute ---------------------------------------------------------------------------

  /**
   * `POST /api/cleanup.delete` (SPEC §4.4 + §5.5 + §5.6).
   *
   * The plan is consumed by this call even when it fails, so a retry needs a fresh review. Admission
   * re-derives every session's `stat.location.path` and every workspace's §5.3 checks before the
   * first mutation; any difference returns `STATE_CHANGED` with nothing touched. After admission
   * each item succeeds or fails on its own — one failure never rolls back another item.
   *
   * @param {object} request - `{ planId, confirmationText? }`.
   * @returns {Promise<object>} envelope.
   */
  async function execute(request, options = {}) {
    if (!isPlainObject(request)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    if (typeof request.planId !== 'string' || request.planId === '') {
      return fail('BAD_REQUEST', '"planId" must be a non-empty string.')
    }
    if (request.confirmationText !== undefined && request.confirmationText !== null && typeof request.confirmationText !== 'string') {
      return fail('BAD_REQUEST', '"confirmationText" must be a string.')
    }
    const record = plans.get(request.planId)
    if (record === undefined) return fail('PLAN_UNKNOWN', 'Unknown plan. Create a new plan and review it again.')
    // Single-use: consume before any check so a failed call cannot be replayed with a different body.
    plans.delete(request.planId)
    if (now() > record.expiresAt) {
      return fail('PLAN_EXPIRED', 'This plan has expired. Create a new plan and review it again.')
    }
    // The setting can be turned off after the plan was produced; the plan keeps its mode, so the
    // execution boundary must re-read the switch instead of trusting the plan-time copy (SPEC §4.8).
    // Checked before the typed confirmation so a disabled mode answers the precise reason.
    if (record.mode === 'permanent' && config.allowPermanentDeletion === false) {
      return fail('PERMANENT_DISABLED', 'Permanent deletion is disabled by configuration; only the trash mode is available.')
    }
    if (record.confirmation !== null) {
      const typed = typeof request.confirmationText === 'string' ? request.confirmationText : ''
      if (typed === '') {
        return fail('CONFIRMATION_REQUIRED', `Type "${record.confirmation.expected}" to confirm permanent deletion.`)
      }
      if (typed !== record.confirmation.expected) {
        return fail('CONFIRMATION_MISMATCH', `The typed confirmation does not match "${record.confirmation.expected}".`)
      }
    }
    if (options.signal?.aborted === true) {
      return fail('CANCELLED', 'The request was cancelled before any deletion started, so nothing was deleted.')
    }
    try {
      return await withMutationLock(async (lease) => {
        const changed = await checkAdmission(record, { signal: options.signal })
        if (changed !== null) {
          return fail('STATE_CHANGED', 'The state changed since the plan was created, so nothing was deleted. Create a new plan.', changed)
        }
        // Re-read the permanent switch AFTER the admission pass and while the cross-process lock is
        // held: a settings save that landed during admission must still stop the first mutation.
        if (record.mode === 'permanent' && config.allowPermanentDeletion === false) {
          return fail('PERMANENT_DISABLED', 'Permanent deletion is disabled by configuration; only the trash mode is available.')
        }
        const executed = await runPlan(record, {
          signal: options.signal,
          skipSessionWritabilityProbe: options.skipSessionWritabilityProbe === true,
          lease,
        })
        clearPreviewCache()
        // The start-up run emits its own `source:"startup"` record for the same execution; auditing it
        // here as well would write two lines for one deletion (SPEC §5.9: one line per action).
        if (options.audit !== false) await recordExecutedPlan(record, executed)
        return executed
      })
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
  }

  /**
   * Record one executed plan in the audit log (SPEC §5.9), aggregated per plan.
   * @param {object} record - retained plan record.
   * @param {object} executed - `{ ok: true, result }` envelope from `runPlan`.
   * @returns {Promise<void>}
   */
  async function recordExecutedPlan(record, executed) {
    if (!isPlainObject(executed) || executed.ok !== true || !isPlainObject(executed.result)) return
    const items = Array.isArray(executed.result.items) ? executed.result.items : []
    const failed = items.filter((item) => item.status === 'failed')
    const trashed = items.filter((item) => item.status === 'trashed').length
    const entryIds = items
      .map((item) => item?.entryId)
      .filter((entryId) => typeof entryId === 'string' && entryId !== '')
    // What the user actually pointed at, known before execution: the wire result does not carry the
    // path/title, but a later reader of the audit log must be able to answer "which log was
    // permanently deleted?" without reverse-engineering an opaque id (P2-9).
    /** @type {Map<string, { path: string | null, title: string | null }>} */
    const plannedDetails = new Map()
    for (const planned of Array.isArray(record.items) ? record.items : []) {
      if (typeof planned?.kind !== 'string' || typeof planned?.id !== 'string') continue
      const plannedPath = typeof planned.path === 'string' && planned.path !== '' ? planned.path : null
      const plannedTitle = planned.kind === 'workspace-dir'
        ? (typeof planned.title === 'string' ? planned.title : null)
        : (typeof planned.trashTitle === 'string' ? planned.trashTitle : null)
      plannedDetails.set(`${planned.kind}:${planned.id}`, { path: plannedPath, title: plannedTitle })
    }
    await recordAudit({
      source: 'immediate',
      action: 'delete',
      mode: record.mode,
      targets: (record.plan.targets ?? []).map((target) => ({ kind: target.kind, id: target.id })),
      status: failed.length === items.length ? 'failed' : (trashed > 0 ? 'trashed' : 'deleted'),
      code: failed.length > 0 ? (failed[0].error?.code ?? 'IO_ERROR') : null,
      bytes: typeof executed.result.totals?.bytes === 'number' ? executed.result.totals.bytes : 0,
      // A force deletion is a deliberate exception to the live-session rule; keep that fact in the
      // audit trail so a later reader can tell it from an ordinary deletion.
      ...(record.force === true ? { forced: true } : {}),
      // Per-item detail so "which of the five failed, and why" stays answerable after the fact.
      items: items.map((item) => {
        const kind = typeof item?.kind === 'string' ? item.kind : 'unknown'
        const id = typeof item?.id === 'string' ? item.id : ''
        const detail = plannedDetails.get(`${kind}:${id}`)
        return {
          kind,
          id,
          status: typeof item?.status === 'string' ? item.status : 'unknown',
          code: typeof item?.error?.code === 'string' ? item.error.code : null,
          ...(detail?.path ? { path: detail.path } : {}),
          ...(detail?.title ? { title: detail.title } : {}),
          ...(typeof item?.error?.message === 'string' && item.error.message !== '' ? { message: item.error.message } : {}),
        }
      }),
      ...(entryIds.length === 0 ? {} : { entryIds: entryIds.slice(0, 64) }),
    })
  }

  /**
   * Admission re-check (SPEC §5.6). Returns the changed-world reasons, or null when the plan is still
   * exactly valid.
   * @param {{ items: object[], mode: string, plan: object }} record - retained plan record.
   * @returns {Promise<{ reasons: object[] } | null>}
   */
  async function checkAdmission(record, options = {}) {
    throwIfAborted(options.signal, 'The admission check was cancelled before any deletion started.')
    /** @type {object[]} */
    const reasons = []
    /** @type {Set<string>} */
    const reasonKeys = new Set()
    const reasonKey = (code, sessionId, workspaceId) => `${code}:${sessionId ?? ''}:${workspaceId ?? ''}`
    /**
     * Record one changed-world reason. A reason the plan already reported is not repeated, and a new
     * one is always a change relative to the reviewed plan.
     * @param {string} code - wire code.
     * @param {string} message - explanation.
     * @param {string | null} sessionId - session attribution.
     * @param {string | null} workspaceId - workspace attribution.
     */
    const pushReason = (code, message, sessionId, workspaceId) => {
      const key = reasonKey(code, sessionId, workspaceId)
      if (reasonKeys.has(key)) return
      reasonKeys.add(key)
      reasons.push({ code, message, sessionId: sessionId ?? null, workspaceId: workspaceId ?? null })
    }
    for (const planned of record.plan.blockers) {
      reasonKeys.add(reasonKey(planned.code, planned.sessionId, planned.workspaceId))
      reasons.push({ code: planned.code, message: 'The plan still reports a blocker.', sessionId: planned.sessionId, workspaceId: planned.workspaceId })
    }
    let storedSessions = null
    let storedById = null
    /**
     * One persistence listing serves every session item: the JSONL backend locates a session by
     * scanning all project directories, so calling `stat()` per planned session makes admission
     * O(sessions x projects) — seconds to tens of seconds on a large history before anything happens.
     * @returns {Promise<Map<string, object>>}
     */
    const storedSessionMap = async () => {
      if (storedById === null) {
        storedSessions = await listStoredSessions({ signal: options.signal })
        storedById = new Map()
        for (const snapshot of storedSessions) {
          const id = snapshot?.header?.id
          if (typeof id === 'string') storedById.set(id, snapshot)
        }
      }
      return storedById
    }
    for (const item of record.items) {
      throwIfAborted(options.signal, 'The admission check was cancelled before any deletion started.')
      if (item.kind === 'session') {
        const byId = await storedSessionMap()
        const snapshot = byId.get(item.id)
        if (snapshot === undefined || snapshot === null) {
          pushReason('UNKNOWN_SESSION', `Session "${item.id}" no longer exists.`, item.id, null)
          continue
        }
        // The backend may report a different capability set by the time the plan executes (a
        // profile restart, a backend swap). An explicitly reviewed Session whose backend cannot
        // delete data must stop here instead of falling through to a file-level removal.
        const explicitTarget = Array.isArray(record.plan.targets)
          && record.plan.targets.some((target) => target.kind === 'session' && target.id === item.id)
        if (explicitTarget && sessionDeletionUnsupported()) {
          pushReason(
            'SESSION_NOT_DELETABLE',
            `Session "${item.id}" is now stored by a backend that does not support deletion.`,
            item.id,
            null,
          )
          continue
        }
        // Re-classify, not just re-compare the location string: an unmaterialized Session that gained
        // backend metadata but still no independent path (a backend migration) would otherwise look
        // unchanged (null === null) and execute the old registration-only path, clearing pin/archive
        // for data this plugin cannot delete.
        if (sessionArtifactOf(snapshot).kind === 'persisted-no-path') {
          pushReason(
            'SESSION_NOT_DELETABLE',
            `Session "${item.id}" is now stored by a backend without an independent log file, so it cannot be deleted safely.`,
            item.id,
            null,
          )
          continue
        }
        const locationPath = typeof snapshot.location?.path === 'string' ? snapshot.location.path : null
        if (locationPath !== item.locationPath) {
          pushReason('PATH_CHANGED', `The stored log location of session "${item.id}" changed.`, item.id, null)
          continue
        }
        if (locationPath !== null) {
          const layout = sessionDirectoryFromLocation(locationPath)
          if (!layout.ok || layout.sessionDir !== item.dirPath) {
            pushReason('PATH_CHANGED', `The stored log directory of session "${item.id}" changed.`, item.id, null)
            continue
          }
          // The persisted path string is not enough — the directory itself must still be the
          // planned, canonical, non-symlink directory or the deletion could be redirected.
          const inspectedDir = await inspectSessionDirectory(item.dirPath)
          if (inspectedDir.state === 'unsafe') {
            pushReason('PATH_CHANGED', `The session directory of "${item.id}" changed: ${inspectedDir.message}`, item.id, null)
            continue
          }
          if (inspectedDir.state === 'missing') {
            pushReason('PATH_CHANGED', `The session directory of "${item.id}" disappeared after planning.`, item.id, null)
            continue
          }
          if (item.dirCanonical !== null && typeof item.dirCanonical === 'string' && inspectedDir.canonical !== item.dirCanonical) {
            pushReason('PATH_CHANGED', `The canonical session directory of "${item.id}" changed.`, item.id, null)
            continue
          }
          if (!sameDirectoryIdentity(item.dirDevice, item.dirInode, inspectedDir.device, inspectedDir.inode)) {
            pushReason('PATH_CHANGED', `The session directory of "${item.id}" was replaced by a different directory.`, item.id, null)
            continue
          }
        }
        // A force plan reviewed the live-session risk explicitly, but admission only bypasses a
        // definite idle local session while this Host can still close it (SPEC §5.2).
        const forceLive = record.force === true && forceClosable(item.id, livenessOf(item.id))
        const liveBlocker = sessionBlockerFor(item.id, { forceLive })
        if (liveBlocker !== null) {
          pushReason(liveBlocker.code, liveBlocker.message, item.id, null)
        }
        continue
      }
      // Workspace-directory admission: the registration must still exist and the directory must
      // still be exactly the planned one, or the plan stops here before any mutation.
      const entity = registry().get(item.id)
      if (entity === undefined || entity === null) {
        pushReason('UNKNOWN_WORKSPACE', `Workspace "${item.id}" no longer exists.`, null, item.id)
        continue
      }
      const entityPath = workspaceDirectoryInfo(entity).main
      if (entityPath !== item.path) {
        pushReason('PATH_CHANGED', `The canonical path of workspace "${item.id}" changed.`, null, item.id)
        continue
      }
      if (storedSessions === null) storedSessions = await listStoredSessions({ signal: options.signal })
      const inspected = await inspectWorkspace(entity, {
        mode: record.mode,
        storedSessions,
        crossProcessProbe: true,
        signal: options.signal,
      })
      if (item.missingDir) {
        // The plan said "registration only"; a directory that reappeared means the world changed.
        if (!inspected.missing) {
          pushReason('PATH_CHANGED', `The missing workspace directory of "${item.id}" reappeared.`, null, item.id)
        }
        continue
      }
      if (inspected.missing) {
        pushReason('WORKSPACE_MISSING', `The workspace directory of "${item.id}" disappeared after planning.`, null, item.id)
        continue
      }
      if (!sameDirectoryIdentity(item.device, item.inode, inspected.device, inspected.inode)) {
        pushReason('PATH_CHANGED', `The workspace directory of "${item.id}" was replaced by a different directory.`, null, item.id)
        continue
      }
      // Every blocker the re-inspection finds that the reviewed plan did not report is a
      // changed-world reason (a live session, a moved path, a vanished trash volume, ...).
      for (const entry of inspected.blockers) {
        pushReason(entry.code, `Workspace "${item.id}" is no longer in the planned state: ${entry.message}`, null, item.id)
      }
    }
    return reasons.length > 0 ? { reasons } : null
  }

  /**
   * Close the local live Agent behind one Session before a reviewed force deletion removes its log.
   * A Session live in this Host without a usable closer is failed instead of deleting files under it
   * (which would leave its row in the session list); a cross-process-only writer is not local and is
   * handled by the ordinary force warning path.
   * @param {string} id - session id.
   * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
   */
  async function closeLiveSessionForForce(id) {
    const closer = deps.liveSessionCloser
    if (closer === undefined || closer === null || typeof closer.close !== 'function') {
      const state = livenessOf(id)
      if (state.running) return { ok: false, code: 'SESSION_RUNNING', message: 'This session is running; stop it before force deletion.' }
      if (state.live) {
        return {
          ok: false,
          code: 'SESSION_LIVE',
          message: 'This session is open but this Host provides no live-session closer, so nothing was deleted. Restart DSH and retry.',
        }
      }
      return { ok: true }
    }
    try {
      const outcome = await closer.close(id)
      if (outcome === null || typeof outcome !== 'object' || outcome.ok !== true) {
        const code = typeof outcome?.code === 'string' && outcome.code !== '' ? outcome.code : 'IO_ERROR'
        const message = typeof outcome?.message === 'string' && outcome.message !== ''
          ? outcome.message
          : 'The live session could not be closed before deletion.'
        return { ok: false, code, message }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'IO_ERROR', message: `The live session could not be closed before deletion: ${errorMessage(error)}` }
    }
  }

  /**
   * Mutate one admitted plan. Sessions first, then workspace directories.
   *
   * Registry sets are dropped for every session **before any file is touched**: a crash must not
   * leave a pinned or archived id pointing at a deleted log (SPEC §5.5 step 2). A session whose set
   * drop fails keeps its files and is reported failed instead of being half-deleted.
   * @param {{ items: object[], mode: 'trash' | 'permanent', plan: object }} record - admitted plan.
   * @returns {Promise<object>} envelope.
   */
  async function runPlan(record, options = {}) {
    /** @type {Map<string, object>} */
    const results = new Map()
    const sessionItems = record.items.filter((item) => item.kind === 'session')
    const workspaceItems = record.items.filter((item) => item.kind === 'workspace-dir')
    const aborted = () => options.signal?.aborted === true
    /**
     * A mutation must not run on a lease another Host has taken over. The check is repeated per
     * item, so a lost lock stops later items instead of continuing under stale authority.
     * @returns {Promise<{ code: string, message: string } | null>}
     */
    const leaseRefusal = async () => {
      if (options.lease === undefined || options.lease === null) return null
      const verdict = await options.lease.assertHeld()
      return verdict.ok === true ? null : { code: verdict.code, message: verdict.message }
    }
    const cancelledResult = (item, message = 'The request was cancelled; this item was not attempted.') => ({
      kind: item.kind,
      id: item.id,
      status: 'failed',
      error: { code: 'CANCELLED', message },
      movedTo: null,
      entryId: null,
      bytes: 0,
    })

    // Admission validates the world once for the whole batch, but a large batch spends seconds
    // deleting, and a session can be resumed or a directory replaced inside that window. Re-check
    // each item immediately before its mutation; a changed item fails alone instead of being deleted.
    //
    // The order is deliberate and follows SPEC §5.5:
    //   1. local liveness/identity re-check (a reviewed force plan first closes its idle local
    //      Agent and re-checks, so a close failure leaves every registry entry intact);
    //   2. take the official deletion reservation (cross-process write lock) for a session that has
    //      a directory; an older Host falls back to the write-lease probe;
    //   3. re-check again while the reservation is held;
    //   4. drop the pin/archive/workspace-membership registry state;
    //   5. re-check once more (the registry write is an external surface too);
    //   6. execute the mutation, then release the reservation in `finally` whatever happened.
    // Any failure before step 6 releases the reservation and touches no session file.
    for (const item of sessionItems) {
      if (aborted()) {
        results.set(resultKey(item), cancelledResult(item))
        continue
      }
      const leaseFailure = await leaseRefusal()
      if (leaseFailure !== null) {
        results.set(resultKey(item), failedItemResult(item, leaseFailure))
        continue
      }
      // 1. Local liveness/identity. A force plan may close one idle local Agent here; the second
      // re-check proves it is really gone before any write lease or registry state is touched.
      let recheck = await recheckBeforeMutation(item, {
        signal: options.signal,
        forceLive: record.force === true && forceClosable(item.id, livenessOf(item.id)),
      })
      if (!recheck.ok) {
        results.set(resultKey(item), failedItemResult(item, recheck.failure))
        continue
      }
      if (record.force === true) {
        const closed = await closeLiveSessionForForce(item.id)
        if (!closed.ok) {
          results.set(resultKey(item), failedItemResult(item, closed))
          continue
        }
        recheck = await recheckBeforeMutation(item, { signal: options.signal, forceLive: false })
        if (!recheck.ok) {
          results.set(resultKey(item), failedItemResult(item, recheck.failure))
          continue
        }
      }
      // 2. A session without a stored directory has nothing to move or remove: only its registry
      // bookkeeping remains, so no write reservation is taken for it.
      /** @type {object | null} */
      let reservation = null
      try {
        if (item.locationPath !== null && item.dirMissing !== true && recheck.dirGone !== true) {
          let acquired
          try {
            acquired = await acquireDeletionReservation(item.id, {
              signal: options.signal,
              // Force no longer skips the cross-process lease; the old-host fallback probe only stays
              // skippable for the start-up run, which already proved every session writable at plan.
              skipProbe: options.skipSessionWritabilityProbe === true && record.force !== true,
            })
          } catch (error) {
            // Cancellation while waiting for the write reservation is an item-level result, not a
            // top-level failure: earlier items in this batch already ran, and `execute` must still
            // return them and write the audit record (P2-9). Every later item is marked cancelled by
            // the `aborted()` check at the loop head. Real I/O failures keep bubbling unchanged.
            if (error instanceof DomainError && error.code === 'CANCELLED') {
              results.set(resultKey(item), cancelledResult(
                item,
                'The request was cancelled while waiting for the session deletion reservation; this item was not attempted.',
              ))
              continue
            }
            throw error
          }
          if (!acquired.ok) {
            results.set(resultKey(item), failedItemResult(item, acquired))
            continue
          }
          reservation = acquired.reservation
        }
        // 3. Re-check while the write lease is held: the reservation closes the cross-process
        // window, and this proves the local world did not change while we waited for it.
        recheck = await recheckBeforeMutation(item, { signal: options.signal, forceLive: false })
        if (!recheck.ok) {
          results.set(resultKey(item), failedItemResult(item, recheck.failure))
          continue
        }
        // 4. Registry state is dropped only after the mutation is proven safe, and before any file
        // is touched: a crash must never leave a pin/archive/membership id pointing at a deleted
        // log (SPEC §5.5 step 2). A failure keeps the reservation released and the files untouched.
        const registrySets = sessionRegistrySetsOf(item.id)
        // Captured before the drop so a later failure can restore exactly what was removed: the
        // pin/archive sets and, where the Host exposes `detachSession`, the owning workspace's
        // member entry (P2-8). A subagent that only inherited membership is not an explicit member,
        // so there is nothing to re-attach for it.
        const wasMember = workspaceAccountsSession(item.workspaceId, item.id)
        const registrySetFailure = await dropSessionRegistryState(item.id, item.workspaceId)
        if (registrySetFailure !== null) {
          // A partial drop (for example unpin succeeded, detach failed) must not strip the Session's
          // durable state while its log stays in place. Restore what was removed, best effort, and
          // append any rollback trouble to the original (unchanged) failure.
          const rollbackFailures = await restoreDroppedSessionRegistryState(item, registrySets, wasMember)
          results.set(resultKey(item), withRegistryRollbackFailures({
            kind: 'session',
            id: item.id,
            status: 'failed',
            error: {
              code: 'IO_ERROR',
              message: `The session registry sets could not be updated, so its log was left untouched: ${errorMessage(registrySetFailure)}`,
            },
            movedTo: null,
            entryId: null,
            bytes: 0,
          }, rollbackFailures))
          continue
        }
        // 5. One final local re-check after the registry write: dropping the sets is an external
        // surface too, and a Host whose registry hook resumes the Session (or a concurrent removal
        // of the directory) must still fail this item instead of deleting under a new live writer.
        // The reservation stays held throughout.
        recheck = await recheckBeforeMutation(item, { signal: options.signal, forceLive: false })
        if (!recheck.ok) {
          // The registry state is already dropped; the log is untouched, so put the state back.
          const rollbackFailures = await restoreDroppedSessionRegistryState(item, registrySets, wasMember)
          results.set(resultKey(item), withRegistryRollbackFailures(failedItemResult(item, recheck.failure), rollbackFailures))
          continue
        }
        // 6. Move or delete the log while the reservation is held.
        const itemResult = await executeSessionItem(
          item,
          record.mode,
          null,
          recheck.dirGone === true,
          registrySets,
          options.signal,
          reservation,
        )
        // A failed file mutation whose payload did not move (and whose directory still exists) left
        // the log in place: restore the registry state dropped in step 4. A moved payload, or a
        // directory that is already gone, must keep the sets cleared (P2-8).
        let finalized = itemResult
        if (
          itemResult.status === 'failed'
          && itemResult.movedTo === null
          && typeof item.locationPath === 'string'
          && item.locationPath !== ''
          && typeof item.dirPath === 'string'
          && item.dirPath !== ''
          && item.dirMissing !== true
          && await sessionDirectoryRemains(item.dirPath)
          && await sessionLogRemains(item.locationPath)
        ) {
          const rollbackFailures = await restoreDroppedSessionRegistryState(item, registrySets, wasMember)
          finalized = withRegistryRollbackFailures(itemResult, rollbackFailures)
        }
        results.set(resultKey(item), await finalizeSessionRemoval(item, finalized))
      } finally {
        if (reservation !== null) {
          try {
            await reservation.release()
          } catch {
            /* releasing the write lease is best effort; a later attempt can take it over */
          }
        }
      }
    }
    for (const item of workspaceItems) {
      if (aborted()) {
        results.set(resultKey(item), cancelledResult(item))
        continue
      }
      const leaseFailure = await leaseRefusal()
      if (leaseFailure !== null) {
        results.set(resultKey(item), failedItemResult(item, leaseFailure))
        continue
      }
      const recheck = await recheckBeforeMutation(item, { signal: options.signal })
      if (!recheck.ok) {
        results.set(resultKey(item), failedItemResult(item, recheck.failure))
        continue
      }
      results.set(resultKey(item), await executeWorkspaceItem(item, record.mode, recheck.dirGone === true))
    }

    /** @type {object[]} */
    const itemResults = []
    const totals = { trashed: 0, deleted: 0, failed: 0, bytes: 0 }
    for (const item of record.items) {
      const result = results.get(resultKey(item)) ?? {
        kind: item.kind,
        id: item.id,
        status: 'failed',
        error: { code: 'INTERNAL', message: 'The item was not executed.' },
        movedTo: null,
        entryId: null,
        bytes: 0,
      }
      itemResults.push(result)
      if (result.status === 'trashed') totals.trashed += 1
      else if (result.status === 'deleted') totals.deleted += 1
      else totals.failed += 1
      if (result.status !== 'failed') totals.bytes += result.bytes
    }
    return ok({ result: { items: itemResults, totals } })
  }

  /**
   * One-plan session sweep limit refusal (SPEC §4.3/§5.1).
   * @param {number} sessionCount - how many session logs the plan would contain.
   * @returns {object} failure envelope.
   */
  function sessionLimitFailure(sessionCount) {
    return fail(
      'BAD_REQUEST',
      `This plan would delete ${String(sessionCount)} session logs, which exceeds the ${String(MAX_PLAN_SESSION_ITEMS)}-session limit of one plan. Delete the sessions in batches from the Sessions tab first, then delete the directory with "include sessions" unchecked.`,
      { sessionCount, maxSessions: MAX_PLAN_SESSION_ITEMS },
    )
  }

  /**
   * The wire result for an item refused by the pre-mutation re-check. Nothing was mutated for it, so
   * it contributes no bytes and reports the precise reason.
   * @param {object} item - planned item.
   * @param {{ code: string, message: string }} failure - refusal.
   * @returns {object} item result.
   */
  function failedItemResult(item, failure) {
    return {
      kind: item.kind,
      id: item.id,
      status: 'failed',
      error: { code: failure.code, message: failure.message },
      movedTo: null,
      entryId: null,
      bytes: 0,
    }
  }

  /**
   * Re-derive an item's safety immediately before its mutation.
   *
   * A plan is a review of a moment; this closes the window between that moment and the destructive
   * call for the cases a local change can create: a session becoming live, a session or workspace
   * directory being replaced (including by a symlink), a workspace directory losing its canonical
   * spelling, or a live Agent's effective working directory moving inside the target folder.
   * @param {object} item - planned session or workspace item.
   * @param {{ signal?: { aborted?: boolean }, forceLive?: boolean }} [options] - caller cancellation
   *   for write-lease probes and the reviewed force-delete flag for session items.
   * @returns {Promise<{ ok: true, dirGone?: boolean } | { ok: false, failure: { code: string, message: string } }>}
   */
  async function recheckBeforeMutation(item, options = {}) {
    if (item.kind === 'session') {
      const liveBlocker = sessionBlockerFor(item.id, { forceLive: options.forceLive === true })
      if (liveBlocker !== null) return { ok: false, failure: { code: liveBlocker.code, message: liveBlocker.message } }
      if (item.dirPath === null) return { ok: true }
      const inspected = await inspectSessionDirectory(item.dirPath)
      if (inspected.state === 'unsafe') {
        return { ok: false, failure: { code: 'PATH_CHANGED', message: `The session directory changed before deletion: ${inspected.message}` } }
      }
      if (inspected.state === 'missing') return { ok: true, dirGone: true }
      if (item.dirCanonical !== null && typeof item.dirCanonical === 'string' && inspected.canonical !== item.dirCanonical) {
        return { ok: false, failure: { code: 'PATH_CHANGED', message: 'The canonical session directory changed before deletion.' } }
      }
      if (!sameDirectoryIdentity(item.dirDevice, item.dirInode, inspected.device, inspected.inode)) {
        return { ok: false, failure: { code: 'PATH_CHANGED', message: 'The session directory was replaced by a different directory before deletion.' } }
      }
      return { ok: true }
    }
    if (item.missingDir) return { ok: true, dirGone: true }
    if (typeof item.path !== 'string' || item.path === '') {
      return { ok: false, failure: { code: 'PATH_PROTECTED', message: 'The workspace has no directory to delete.' } }
    }
    let entry
    try {
      entry = await fs.lstat(item.path)
    } catch (error) {
      if (isMissingError(error)) return { ok: true, dirGone: true }
      return { ok: false, failure: { code: 'IO_ERROR', message: `The workspace directory cannot be inspected before deletion: ${errorMessage(error)}` } }
    }
    if (entry.isSymbolicLink()) {
      return { ok: false, failure: { code: 'PATH_CHANGED', message: 'The workspace path is a symbolic link now; refusing to follow or delete it.' } }
    }
    if (!entry.isDirectory()) {
      return { ok: false, failure: { code: 'PATH_CHANGED', message: 'The workspace path is no longer a directory.' } }
    }
    let canonical
    try {
      canonical = await fs.realpath(item.path)
    } catch (error) {
      return { ok: false, failure: { code: 'IO_ERROR', message: `The workspace directory cannot be resolved before deletion: ${errorMessage(error)}` } }
    }
    if (!samePath(canonical, item.path)) {
      return { ok: false, failure: { code: 'PATH_CHANGED', message: 'The workspace directory no longer resolves to the reviewed canonical path; it was moved or replaced.' } }
    }
    if (!sameDirectoryIdentity(item.device, item.inode, entry.dev, entry.ino)) {
      return { ok: false, failure: { code: 'PATH_CHANGED', message: 'The workspace directory was replaced by a different directory before deletion.' } }
    }
    const liveInside = liveSessionsInside(item.path)
    if (liveInside.probeFailed) {
      return { ok: false, failure: { code: 'IO_ERROR', message: 'Whether a live session is using this directory could not be verified before deletion.' } }
    }
    if (liveInside.ids.length > 0) {
      return {
        ok: false,
        failure: {
          code: 'WORKSPACE_HAS_LIVE_SESSIONS',
          message: `A live session started using this workspace directory (${liveInside.ids.join(', ')}); close it and retry.`,
        },
      }
    }
    // Another Host process can hold the write lease of a Session stored inside the directory even
    // though this process' agent registry cannot see it. Re-probe the whole planned inside set
    // immediately before the mutation, in chunked order within the inspection budget.
    const insideIds = Array.isArray(item.insideSessionIds) ? item.insideSessionIds : []
    if (insideIds.length > 0) {
      const probed = await probeWorkspaceSessions(insideIds, { signal: options.signal })
      const writability = probed.refusal
      if (writability !== null) {
        return {
          ok: false,
          failure: {
            code: !probed.timedOut && writability.code === 'SESSION_LIVE' ? 'WORKSPACE_HAS_LIVE_SESSIONS' : writability.code,
            message: !probed.timedOut && writability.code === 'SESSION_LIVE'
              ? `Another Host process is writing the session ("${String(writability.sessionId ?? '')}") stored inside this workspace directory; close it and retry.`
              : (probed.timedOut
                ? writability.message
                : `Whether the sessions inside this workspace directory are in use could not be verified before deletion: ${writability.message}`),
          },
        }
      }
    }
    return { ok: true }
  }

  /** @param {object} item @returns {string} */
  function resultKey(item) {
    return `${item.kind}:${item.id}`
  }

  /**
   * Snapshot one session's pin/archive registry sets before deletion drops them, so a trash restore
   * can put them back (SPEC §4.5 v2 metadata). A registry without the corresponding array degrades to
   * "not recorded" rather than guessing; a throwing surface is treated the same way.
   * @param {string} sessionId - session id.
   * @returns {{ pinned: boolean, archived: boolean } | null}
   */
  function sessionRegistrySetsOf(sessionId) {
    try {
      const pinned = Array.isArray(registry().pinnedSessionIds) && registry().pinnedSessionIds.includes(sessionId)
      const archived = Array.isArray(registry().archivedSessionIds) && registry().archivedSessionIds.includes(sessionId)
      return { pinned, archived }
    } catch {
      return null
    }
  }

  /**
   * Drop the durable registry state that points at one session before its files are deleted:
   * pin, archive, and the owning Workspace's member list via `detachSession` where the Host exposes
   * it (a 0.3.0-rc.4 Workspace entity already does; a build without it needs no separate membership
   * bookkeeping).
   *
   * The workspace account matters for the same reason as pin/archive: `Workspace.sessionIds` is
   * built from an in-process header cache that an external directory removal does not update, so
   * leaving the id behind makes the sidebar (and any client re-reading the registry) keep showing a
   * Session whose log is gone. "Not found"/"not pinned"/"not archived" answers are the documented
   * idempotent outcomes and are ignored; anything else is a real storage failure the caller must
   * surface and which keeps the files untouched.
   * @param {string} sessionId - session id.
   * @param {string | null} workspaceId - owning workspace id at plan time, when known.
   * @returns {Promise<unknown | null>} the first real failure, or null when every drop is clean.
   */
  async function dropSessionRegistryState(sessionId, workspaceId) {
    let failure = null
    // The shipped registry documents unpin/unarchive of an absent id as an idempotent no-op that
    // RESOLVES, so any rejection here is a real storage failure. The previous substring matcher was
    // production-dead and could hide a genuine failure whose message contained "not found".
    try {
      await registry().unpinSession(sessionId)
    } catch (error) {
      if (failure === null) failure = error
    }
    try {
      await registry().unarchiveSession(sessionId)
    } catch (error) {
      if (failure === null) failure = error
    }
    if (typeof workspaceId === 'string' && workspaceId !== '') {
      try {
        const entity = registry().get(workspaceId)
        // A Host without `detachSession` derives membership from the session header and needs no
        // separate bookkeeping. Only a real failure of a present surface is fatal.
        if (entity !== undefined && entity !== null && typeof entity.detachSession === 'function') {
          await entity.detachSession(sessionId)
        }
      } catch (error) {
        if (failure === null) failure = error
      }
    }
    return failure
  }

  /**
   * Whether one workspace's durable member list currently accounts a Session. Used to capture the
   * pre-deletion membership for rollback and to check what a partial drop removed before
   * re-attaching, so a failed detach does not trigger a second attach.
   * @param {string | null} workspaceId - owning workspace id at plan time, when known.
   * @param {string} sessionId - session id.
   * @returns {boolean}
   */
  function workspaceAccountsSession(workspaceId, sessionId) {
    if (typeof workspaceId !== 'string' || workspaceId === '') return false
    try {
      const entity = registry().get(workspaceId)
      return Array.isArray(entity?.sessionIds) && entity.sessionIds.includes(sessionId)
    } catch {
      return false
    }
  }

  /**
   * Best-effort restore of the durable registry state a Session item dropped before a later step
   * failed (P2-8). Called only when the Session log is still at its original path, so an
   * `attachSession` can still read its header. Every surface is re-read first: a drop that failed
   * halfway may not have removed a set at all, and re-adding an existing pin/archive/membership is
   * needless (attaching a Session that another workspace already owns throws).
   * @param {object} item - internal session item.
   * @param {{ pinned: boolean, archived: boolean } | null} registrySets - pin/archive state captured
   *   before the drop; null when it could not be read (then only membership can be restored).
   * @param {boolean} wasMember - whether the owning workspace accounted the Session before the drop.
   * @returns {Promise<string[]>} one message per failed restore; empty when nothing needs restoring.
   */
  async function restoreDroppedSessionRegistryState(item, registrySets, wasMember) {
    /** @type {string[]} */
    const failures = []
    const current = sessionRegistrySetsOf(item.id)
    if (registrySets !== null && registrySets.pinned === true && current?.pinned !== true) {
      try {
        if (typeof registry().pinSession !== 'function') throw new Error('pinSession is unavailable')
        await registry().pinSession(item.id)
      } catch (error) {
        failures.push(`pin: ${errorMessage(error)}`)
      }
    }
    if (registrySets !== null && registrySets.archived === true && current?.archived !== true) {
      try {
        if (typeof registry().archiveSession !== 'function') throw new Error('archiveSession is unavailable')
        await registry().archiveSession(item.id)
      } catch (error) {
        failures.push(`archive: ${errorMessage(error)}`)
      }
    }
    if (wasMember === true && !workspaceAccountsSession(item.workspaceId, item.id)) {
      try {
        const entity = registry().get(item.workspaceId)
        if (entity === undefined || entity === null || typeof entity.attachSession !== 'function') {
          throw new Error('attachSession is unavailable')
        }
        await entity.attachSession(item.id)
      } catch (error) {
        failures.push(`workspace membership: ${errorMessage(error)}`)
      }
    }
    return failures
  }

  /**
   * Keep an item's original failure code and message intact and append what a best-effort registry
   * rollback could not restore. The item fails for its original reason either way; the residual state
   * is visible instead of silent.
   * @param {object} result - failed item result.
   * @param {string[]} failures - restore failure messages from {@link restoreDroppedSessionRegistryState}.
   * @returns {object}
   */
  function withRegistryRollbackFailures(result, failures) {
    if (!Array.isArray(failures) || failures.length === 0) return result
    if (result?.error === null || typeof result?.error !== 'object') return result
    return {
      ...result,
      error: {
        ...result.error,
        message: `${String(result.error.message ?? '')} Restoring the session registry state also failed: ${failures.join('; ')}`,
      },
    }
  }

  /**
   * Whether a planned Session directory is still present after a failed mutation. A missing entry is
   * "gone" (nothing to restore); any other probe failure counts as "still there", so a registry
   * rollback is not skipped when the directory's absence cannot be proven.
   * @param {string} dirPath - absolute session directory.
   * @returns {Promise<boolean>}
   */
  async function sessionDirectoryRemains(dirPath) {
    try {
      await fs.lstat(dirPath)
      return true
    } catch (error) {
      return !isMissingError(error)
    }
  }

  /**
   * Whether the stored log file a failed item still names is present. A directory can remain after
   * a permanent backend deletion removed the log file (for example a residue directory); restoring
   * pin/archive/workspace membership then would point registry state at data that is gone.
   * @param {string} locationPath - absolute stored log path.
   * @returns {Promise<boolean>}
   */
  async function sessionLogRemains(locationPath) {
    if (typeof locationPath !== 'string' || locationPath === '') return false
    try {
      await fs.lstat(locationPath)
      return true
    } catch (error) {
      return !isMissingError(error)
    }
  }

  /**
   * Drop one deleted Session's shipped projection-cache record (SPEC §5.5 step 7). The record is a
   * disposable fold shortcut, so an absent seam, a closed domain, or a throwing delete is only
   * `cacheDropped: false`; it never fails the deletion and adds no plan warning. A record that was
   * already absent is the desired end state, so the injected view reports that as success.
   * @param {string} sessionId - deleted session id.
   * @returns {Promise<boolean>} true only when the record is gone after the drop.
   */
  async function dropProjectionCache(sessionId) {
    const cache = deps.projectionCache
    if (cache === null || cache === undefined || typeof cache.drop !== 'function') return false
    try {
      return Boolean(await cache.drop(sessionId))
    } catch {
      return false
    }
  }

  /**
   * Emit the shipped `api-session/removed` event after a Session item succeeded (SPEC §3/§5.5
   * step 8). Best effort: a minimal Host or a test context may have no emitter, and a throw (or a
   * rejected promise) must never change the deletion result.
   * @param {string} sessionId - deleted session id.
   * @returns {void}
   */
  function notifySessionRemoved(sessionId) {
    const emit = deps.emitSessionRemoved
    if (typeof emit !== 'function') return
    try {
      const returned = emit(sessionId)
      if (returned !== null && typeof returned === 'object' && typeof returned.catch === 'function') {
        returned.catch(() => {})
      }
    } catch {
      /* the removal notice is advisory: the sidebar row can still be refreshed manually */
    }
  }

  /**
   * Complete one successful Session item: drop its projection-cache record, then announce the
   * removal (SPEC §5.5 steps 7-8). Neither step may change the item's status, bytes or any other
   * field, so only the additive `cacheDropped` flag is set; a failed or cancelled item keeps the
   * exact shape it had before (the field is absent, not false).
   * @param {object} item - planned session item.
   * @param {object} result - wire item result from `executeSessionItem`.
   * @returns {Promise<object>} the wire item, with `cacheDropped` when its directory is gone.
   */
  async function finalizeSessionRemoval(item, result) {
    if (result.status !== 'trashed' && result.status !== 'deleted') return result
    const cacheDropped = await dropProjectionCache(item.id)
    notifySessionRemoved(item.id)
    return { ...result, cacheDropped }
  }

  /**
   * Execute one session item.
   * @param {object} item - internal session item.
   * @param {'trash' | 'permanent'} mode - deletion mode.
   * @param {unknown | null} registrySetFailure - set-drop failure that must keep the files in place.
   * @param {boolean} dirGone - the directory vanished after admission.
   * @param {{ pinned: boolean, archived: boolean } | null} registrySets - pin/archive state captured
   *   before the drop, recorded in a trash entry so a restore can put the sets back.
   * @param {object | null} reservation - held deletion reservation, or null on a Host without one.
   * @returns {Promise<object>} wire item result.
   */
  async function executeSessionItem(item, mode, registrySetFailure, dirGone, registrySets, signal, reservation) {
    const base = { kind: 'session', id: item.id, status: 'failed', error: null, movedTo: null, entryId: null, bytes: item.bytes }
    if (registrySetFailure !== null) {
      return {
        ...base,
        error: {
          code: 'IO_ERROR',
          message: `The session registry sets could not be updated, so its log was left untouched: ${errorMessage(registrySetFailure)}`,
        },
      }
    }
    try {
      if (item.locationPath === null || item.dirMissing === true || dirGone === true) {
        // Never materialized, planned as already-gone, or gone by the time we got here: the registry
        // sets were dropped above and no filesystem work remains. Report deleted with zero bytes so
        // the totals never claim data was removed that was already absent.
        return { ...base, status: 'deleted', bytes: 0 }
      }
      if (mode === 'trash') {
        // Preview may use the active log's size. Record the entire directory being moved, including
        // historical generations. An incomplete walk keeps a known lower bound in the metadata.
        const stats = item.bytesSource === 'snapshot'
          ? await walkTree(item.dirPath, { signal })
          : item
        if (item.bytesSource === 'snapshot') {
          const checked = await recheckBeforeMutation(item, { signal })
          if (!checked.ok) return failedItemResult(item, checked.failure)
          if (checked.dirGone) return { ...base, status: 'deleted', bytes: 0 }
        }
        const bytes = stats.bytes
        const entry = await moveIntoTrash({
          kind: 'session',
          title: item.trashTitle,
          originalPath: item.dirPath,
          workspaceId: item.workspaceId,
          sessionId: item.id,
          bytes,
          files: stats.files,
          dirs: stats.dirs,
          bytesTruncated: stats.truncated === true,
          origin: typeof item.origin === 'string' ? item.origin : null,
          parentSessionId: typeof item.parentSessionId === 'string' ? item.parentSessionId : null,
          sessionState: registrySets === undefined ? null : registrySets,
          workspaceMemberState: typeof item.workspacePath === 'string' && item.workspacePath !== ''
            ? {
                workspacePath: item.workspacePath,
                before: typeof item.workspaceMemberBefore === 'string' ? item.workspaceMemberBefore : null,
                after: typeof item.workspaceMemberAfter === 'string' ? item.workspaceMemberAfter : null,
              }
            : null,
        })
        return { ...base, status: 'trashed', bytes, movedTo: entry.entryDir, entryId: entry.entryId }
      }
      if (reservation !== null) {
        // The official deletion path: it renames the directory out of every lookup and makes the
        // backend forget its cached listing entries, all while the write lease is held. Verify the
        // directory is really gone instead of trusting `delete()`: the JSONL backend returns without
        // finding a generation file when the log moved behind its back, leaving the tree in place. A
        // directory that still exists is removed by this plugin (through the same safety walk) and
        // only then reported deleted; one that cannot be removed fails the item instead of reporting
        // a false success. A directory that is already gone is never an error.
        await reservation.delete()
        if (!(await sessionDirectoryRemains(item.dirPath))) return { ...base, status: 'deleted' }
        await removeTree(item.dirPath)
        if (await sessionDirectoryRemains(item.dirPath)) {
          return {
            ...base,
            error: {
              code: 'IO_ERROR',
              message: 'The session log directory still exists after permanent deletion; it was left in place.',
            },
          }
        }
        return { ...base, status: 'deleted' }
      }
      await removeTree(item.dirPath)
      return { ...base, status: 'deleted' }
    } catch (error) {
      const failure = itemFailure(error)
      return { ...base, movedTo: typeof failure.movedTo === 'string' ? failure.movedTo : null, error: failure }
    }
  }

  /**
   * Execute one workspace-directory item: directory first, registration second.
   * @param {object} item - internal workspace item.
   * @param {'trash' | 'permanent'} mode - deletion mode.
   * @returns {Promise<object>} wire item result.
   */
  async function executeWorkspaceItem(item, mode, dirGone) {
    const bytes = item.missingDir || dirGone === true ? 0 : item.bytes
    const base = { kind: 'workspace-dir', id: item.id, status: 'failed', error: null, movedTo: null, entryId: null, bytes }
    let status = 'deleted'
    let movedTo = null
    let entryId = null
    try {
      if (!item.missingDir && dirGone !== true) {
        if (mode === 'trash') {
          const entry = await moveIntoTrash({
            kind: 'workspace-dir',
            title: item.title,
            originalPath: item.path,
            workspaceId: item.id,
            sessionId: null,
            bytes: item.bytes,
            files: item.files,
            dirs: item.dirs,
            bytesTruncated: item.truncated === true,
            // v2 metadata: the display title a later restore re-registers with, plus the member and
            // workspace-order snapshot captured at review time. The registration id itself is already
            // in `meta.workspaceId`.
            workspaceState: {
              title: typeof item.title === 'string' ? item.title : null,
              sessionIds: Array.isArray(item.memberSessionIds) ? item.memberSessionIds : [],
              memberTotal: Number.isSafeInteger(item.memberTotal) ? item.memberTotal : null,
              workspaceOrder: Array.isArray(item.workspaceOrder) ? item.workspaceOrder : [],
            },
          })
          status = 'trashed'
          movedTo = entry.entryDir
          entryId = entry.entryId
        } else {
          await removeTree(item.path)
        }
      }
    } catch (error) {
      // The directory may be untouched, or already inside a kept trash entry when only the metadata
      // write failed. Either way keep the registration so the user can retry, and report the location.
      const failure = itemFailure(error)
      return { ...base, movedTo: typeof failure.movedTo === 'string' ? failure.movedTo : null, error: failure }
    }
    try {
      await registry().delete(item.id)
    } catch (error) {
      // The directory is already gone or trashed; reporting a rollback would be a lie. Say exactly
      // what happened (SPEC §5.5 step 4).
      const where = status === 'trashed' ? 'moved to the trash' : 'deleted'
      return {
        ...base,
        // The payload really is in the trash; the failed item must still tell the user where it went
        // (SPEC §4.4 keeps `movedTo` meaningful on a failed item).
        movedTo,
        entryId,
        error: {
          code: 'IO_ERROR',
          message: `The workspace directory was ${where} but the workspace registration could not be removed: ${errorMessage(error)}`,
        },
      }
    }
    return { ...base, status, movedTo, entryId }
  }

  // #endregion

  // #region trash routes ----------------------------------------------------------------------

  /**
   * `POST /api/cleanup.trash.list` payload (SPEC §4.5). Unreadable entries are listed with
   * `restorable: false`, never omitted. The optional query/filter/sort/paging fields let the page
   * search and paginate without reading every entry into the browser first; totals always describe
   * the whole matching set, never just the returned page.
   * @param {object} [request] - `{ offset?, limit?, sort?, query? }`.
   * @returns {Promise<object>} envelope.
   */
  async function trashList(request, options = {}) {
    const body = request === undefined || request === null ? {} : request
    if (!isPlainObject(body)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    for (const key of Object.keys(body)) {
      if (key !== 'offset' && key !== 'limit' && key !== 'sort' && key !== 'query') {
        return fail('BAD_REQUEST', `Unknown request field "${key}".`, { field: key })
      }
    }
    const offset = body.offset === undefined ? 0 : body.offset
    if (!Number.isInteger(offset) || offset < 0) {
      return fail('BAD_REQUEST', '"offset" must be a non-negative integer.', { field: 'offset' })
    }
    const limit = body.limit === undefined ? TRASH_LIST_PAGE_MAX : body.limit
    if (!Number.isInteger(limit) || limit < 1 || limit > TRASH_LIST_PAGE_MAX) {
      return fail('BAD_REQUEST', `"limit" must be an integer between 1 and ${TRASH_LIST_PAGE_MAX}.`, { field: 'limit' })
    }
    const sort = body.sort === undefined ? 'newest' : body.sort
    if (!TRASH_LIST_SORTS.includes(sort)) {
      return fail('BAD_REQUEST', '"sort" must be "newest", "oldest", "largest" or "title".', { field: 'sort' })
    }
    const query = body.query === undefined ? '' : body.query
    if (typeof query !== 'string' || query.length > TRASH_LIST_QUERY_MAX) {
      return fail('BAD_REQUEST', `"query" must be a string of at most ${TRASH_LIST_QUERY_MAX} characters.`, { field: 'query' })
    }
    try {
      const root = await currentTrashRoot()
      const listed = await listTrashDirectories({ root, signal: options.signal })
      /** @type {object[]} */
      const entries = []
      for (let index = 0; index < listed.entryDirs.length; index += 1) {
        throwIfAborted(options.signal, 'The trash listing was cancelled.')
        const entryDir = listed.entryDirs[index]
        const entryId = listed.names[index]
        const meta = await readTrashMeta(entryDir)
        const recordedAt = meta === null ? null : epochMs(meta.movedAt)
        const entryStat = recordedAt === null ? await lstatOrNull(entryDir) : null
        const bytes = meta !== null && typeof meta.bytes === 'number' && Number.isFinite(meta.bytes) ? meta.bytes : 0
        entries.push({
          entryDir,
          meta,
          id: entryId,
          kind: meta !== null && typeof meta.kind === 'string' ? meta.kind : null,
          title: meta !== null && typeof meta.title === 'string' ? meta.title : entryId,
          originalPath: meta !== null && typeof meta.originalPath === 'string' ? meta.originalPath : null,
          movedAt: recordedAt ?? (entryStat !== null ? Math.floor(Number(entryStat.mtimeMs) || 0) : 0),
          bytes,
          files: meta !== null && typeof meta.files === 'number' ? meta.files : 0,
          dirs: meta !== null && typeof meta.dirs === 'number' ? meta.dirs : 0,
          // The writer never stores empty strings; a hand-edited/legacy meta.json must still report
          // the documented null instead of leaking "" to API consumers (SPEC §4.5).
          origin: meta !== null && typeof meta.origin === 'string' && meta.origin !== '' ? meta.origin : null,
          parentSessionId: meta !== null && typeof meta.parentSessionId === 'string' && meta.parentSessionId !== '' ? meta.parentSessionId : null,
          ...(meta?.bytesTruncated === true ? { bytesTruncated: true } : {}),
        })
      }
      const needle = query.trim().toLowerCase()
      const matched = needle === ''
        ? entries
        : entries.filter((entry) => {
            const haystack = `${entry.id}\n${entry.title}\n${entry.originalPath ?? ''}`.toLowerCase()
            return haystack.includes(needle)
          })
      matched.sort(trashListComparator(sort))
      let totalBytes = 0
      for (const entry of matched) totalBytes += entry.bytes
      const page = []
      for (const { entryDir, meta, ...entry } of matched.slice(offset, offset + limit)) {
        throwIfAborted(options.signal, 'The trash listing was cancelled.')
        const restorable = await restorabilityOf(entryDir, meta)
        const partialPurge = await lstatOrNull(path.join(entryDir, TRASH_PURGE_TOMBSTONE)) !== null || (
          !restorable.restorable && (await lstatOrNull(path.join(entryDir, TRASH_PURGE_MARKER)))?.isFile() === true
          && await lstatOrNull(path.join(entryDir, 'payload')) === null
        )
        page.push({
          ...entry,
          ...restorable,
          ...(partialPurge ? { partialPurge: true } : {}),
        })
      }
      const truncated = offset + page.length < matched.length
      return ok({
        entries: page,
        total: matched.length,
        totals: { entries: matched.length, bytes: totalBytes },
        ...(matched.some((entry) => entry.meta === null || entry.bytesTruncated === true) ? { bytesComplete: false } : {}),
        offset,
        limit,
        returned: page.length,
        truncated,
        nextOffset: truncated ? offset + page.length : null,
        sort,
        query,
      })
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
  }

  /**
   * Comparator for one `trash.list` sort order. Every order falls back to the entry id so the page
   * boundary is deterministic even when the primary key ties.
   * @param {'newest' | 'oldest' | 'largest' | 'title'} sort - requested order.
   * @returns {(left: object, right: object) => number}
   */
  function trashListComparator(sort) {
    const byId = (left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    if (sort === 'oldest') return (left, right) => left.movedAt - right.movedAt || byId(left, right)
    if (sort === 'largest') return (left, right) => right.bytes - left.bytes || byId(left, right)
    if (sort === 'title') {
      return (left, right) => {
        const leftTitle = String(left.title).toLowerCase()
        const rightTitle = String(right.title).toLowerCase()
        return leftTitle < rightTitle ? -1 : leftTitle > rightTitle ? 1 : byId(left, right)
      }
    }
    return (left, right) => right.movedAt - left.movedAt || byId(left, right)
  }

  /**
   * @param {string} targetPath - path to lstat.
   * @returns {Promise<import('node:fs').Stats | null>}
   */
  async function lstatOrNull(targetPath) {
    try {
      return await fs.lstat(targetPath)
    } catch {
      return null
    }
  }

  /**
   * Find a free sibling spelling for a workspace restored as a copy: `<name> (restored)`, then
   * `<name> (restored 2)`, ... The caller only ever passes a Host-resolved original path; the
   * returned path is generated here, so the client still never names a filesystem path (SPEC §4.5).
   * @param {string} originalPath - absolute original path of one trash entry.
   * @returns {Promise<string | null>} a free path, or null when every spelling is taken.
   */
  async function allocateSiblingRestorePath(originalPath) {
    for (let attempt = 1; attempt <= MAX_RESTORE_SIBLING_ATTEMPTS; attempt += 1) {
      const suffix = attempt === 1 ? ' (restored)' : ` (restored ${String(attempt)})`
      const candidate = `${originalPath}${suffix}`
      if (await lstatOrNull(candidate) === null) return candidate
    }
    return null
  }

  /**
   * Append one structured restore warning while bounding the response size. Member restores can
   * fail for many sessions; a page-facing warning list must not grow without bound.
   * @param {{ code: string, message: string }[]} warnings - warning sink.
   * @param {string} code - stable warning code.
   * @param {string} message - English explanation.
   * @returns {void}
   */
  function pushRestoreWarning(warnings, code, message) {
    if (warnings.length >= MAX_RESTORE_WARNINGS) return
    warnings.push({ code, message })
  }

  /**
   * Whether a stored Session's log is really present right now. The trash path is authoritative here:
   * a workspace restored before its Session entries must not try to attach a log that is still sitting
   * in another trash entry (the live `attachSession` would reject it anyway, noisily).
   * @param {string} sessionId - stored session id.
   * @returns {Promise<boolean>}
   */
  async function sessionLogPresent(sessionId) {
    let snapshot
    try {
      snapshot = await statStoredSession(sessionId)
    } catch {
      return false
    }
    if (!isPlainObject(snapshot)) return false
    const locationPath = snapshot.location?.path
    if (typeof locationPath !== 'string' || !path.isAbsolute(locationPath)) return true
    return await lstatOrNull(locationPath) !== null
  }

  /**
   * Find the workspace registration a restored Session belonged to. The recorded id is used first;
   * a workspace restored as a new registration has a new id, so the recorded path and the stored
   * header's cwd are the fallbacks (SPEC §4.5: the client never sends a path).
   * @param {Record<string, any>} meta - session entry metadata.
   * @param {string | null} sessionId - stored session id.
   * @returns {Promise<object | undefined>}
   */
  async function findWorkspaceForSession(meta, sessionId) {
    if (typeof meta.workspaceId === 'string' && meta.workspaceId !== '') {
      try {
        const found = registry().get(meta.workspaceId)
        if (found !== undefined && found !== null) return found
      } catch {
        /* fall through to the path/header lookups */
      }
    }
    let listed
    try {
      const value = registry().list()
      listed = Array.isArray(value) ? value : []
    } catch {
      return undefined
    }
    if (typeof meta.workspacePath === 'string' && path.isAbsolute(meta.workspacePath)) {
      const match = listed.find((entity) => workspaceMatchesDirectory(entity, meta.workspacePath))
      if (match !== undefined) return match
    }
    if (sessionId !== null) {
      try {
        const snapshot = await statStoredSession(sessionId)
        const cwd = snapshot?.header?.cwd
        if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
          const match = listed.find((entity) => workspaceMatchesDirectory(entity, cwd))
          if (match !== undefined) return match
        }
      } catch {
        /* the log was restored already; a persistence miss only means there is no fallback */
      }
    }
    return undefined
  }

  /**
   * Put a re-registered workspace back into its recorded relative position using the live
   * `workspaceRegistry.insertBefore` order API. The recorded order names the deleted registration's
   * original id, which is the anchor; the restored entity may have a different id.
   * @param {object} entity - workspace returned by `workspaceRegistry.create`.
   * @param {Record<string, any>} state - recorded `workspaceState`.
   * @param {unknown} originalWorkspaceId - `meta.workspaceId` of the deleted registration.
   * @param {{ code: string, message: string }[]} warnings - warning sink.
   * @returns {Promise<boolean | null>} true/false, or null when no order was recorded.
   */
  async function restoreWorkspaceOrder(entity, state, originalWorkspaceId, warnings) {
    const recorded = Array.isArray(state.workspaceOrder)
      ? dedupeStrings(state.workspaceOrder.filter((id) => typeof id === 'string')).slice(0, MAX_RESTORE_WORKSPACE_ORDER)
      : []
    if (recorded.length === 0) return null
    const originalId = typeof originalWorkspaceId === 'string' ? originalWorkspaceId : null
    if (originalId === null) return null
    const at = recorded.indexOf(originalId)
    if (at < 0) return null
    let listed
    try {
      const value = registry().list()
      listed = Array.isArray(value) ? value : []
    } catch (error) {
      pushRestoreWarning(
        warnings,
        'RESTORE_ORDER_FAILED',
        `The directory was restored, but the workspace order could not be read: ${errorMessage(error)}`,
      )
      return false
    }
    const current = new Set(listed.map((entry) => entry?.id).filter((id) => typeof id === 'string'))
    const selfId = typeof entity?.id === 'string' ? entity.id : null
    let after = null
    for (let index = at + 1; index < recorded.length; index += 1) {
      if (recorded[index] === selfId) continue
      if (current.has(recorded[index])) { after = recorded[index]; break }
    }
    let before = null
    for (let index = at - 1; index >= 0; index -= 1) {
      if (recorded[index] === selfId) continue
      if (current.has(recorded[index])) { before = recorded[index]; break }
    }
    if (after === null && before === null) {
      // With no other workspace left the relative order is trivially preserved.
      if (current.size <= 1) return true
      pushRestoreWarning(
        warnings,
        'RESTORE_ORDER_ANCHOR_MISSING',
        'The workspace was registered again, but none of the workspaces that surrounded it are still registered, so its original position could not be restored.',
      )
      return false
    }
    if (typeof registry().insertBefore !== 'function') {
      pushRestoreWarning(
        warnings,
        'RESTORE_ORDER_UNSUPPORTED',
        'The workspace was registered again, but this Host cannot reorder workspaces (workspaceRegistry.insertBefore is unavailable).',
      )
      return false
    }
    try {
      if (after !== null) {
        await registry().insertBefore(entity.id, after)
      } else {
        const order = listed.map((entry) => entry?.id).filter((id) => typeof id === 'string')
        const beforeAt = order.indexOf(before)
        const successor = beforeAt >= 0 && beforeAt + 1 < order.length ? order[beforeAt + 1] : undefined
        await registry().insertBefore(entity.id, successor)
      }
      return true
    } catch (error) {
      pushRestoreWarning(
        warnings,
        'RESTORE_ORDER_FAILED',
        `The workspace was registered again, but its original order could not be restored: ${errorMessage(error)}`,
      )
      return false
    }
  }

  /**
   * Reorder the already-attached members of a restored workspace to the recorded session order.
   * Only members that are actually accounted now take part; a missing member's slot is skipped so
   * the restored ones keep their relative order.
   * @param {object} entity - workspace entity.
   * @param {string[]} recorded - recorded member order.
   * @param {{ code: string, message: string }[]} warnings - warning sink.
   * @returns {Promise<boolean | null>} true/false, or null when at most one member is present.
   */
  async function reorderWorkspaceMembers(entity, recorded, warnings) {
    const accounted = new Set(Array.isArray(entity?.sessionIds) ? entity.sessionIds : [])
    const wanted = recorded.filter((id) => accounted.has(id))
    if (wanted.length < 2) return wanted.length === 1 ? true : null
    if (typeof entity.insertSessionBefore !== 'function') {
      pushRestoreWarning(
        warnings,
        'RESTORE_MEMBER_ORDER_UNSUPPORTED',
        'The workspace was registered again, but this Host cannot reorder its sessions (insertSessionBefore is unavailable).',
      )
      return false
    }
    let anchor
    for (let index = wanted.length - 1; index >= 0; index -= 1) {
      const sessionId = wanted[index]
      try {
        await entity.insertSessionBefore(sessionId, anchor)
        anchor = sessionId
      } catch (error) {
        pushRestoreWarning(
          warnings,
          'RESTORE_MEMBER_ORDER_FAILED',
          `The workspace was registered again, but the order of its sessions could not be restored: ${errorMessage(error)}`,
        )
        return false
      }
    }
    return true
  }

  /**
   * Attach the members a workspace recorded when it was deleted, then put them in their recorded
   * order (SPEC §4.5). A member whose log is still in another trash entry is `missing` rather than a
   * failure; restoring that entry later attaches it.
   * @param {object} entity - re-registered workspace.
   * @param {Record<string, any>} state - recorded `workspaceState`.
   * @param {{ code: string, message: string }[]} warnings - warning sink.
   * @returns {Promise<{ total: number, omitted?: number, attached: number, missing: number, failed: number } | null>}
   */
  async function restoreWorkspaceMembers(entity, state, warnings) {
    if (!Array.isArray(state.sessionIds)) return null
    const recorded = dedupeStrings(state.sessionIds.filter((id) => typeof id === 'string')).slice(0, MAX_RESTORE_MEMBERS)
    const memberTotal = Number.isSafeInteger(state.memberTotal) && state.memberTotal >= recorded.length
      ? state.memberTotal
      : recorded.length
    const result = { total: memberTotal, attached: 0, missing: 0, failed: 0 }
    if (memberTotal > recorded.length) result.omitted = memberTotal - recorded.length
    for (const sessionId of recorded) {
      if (Array.isArray(entity.sessionIds) && entity.sessionIds.includes(sessionId)) {
        result.attached += 1
        continue
      }
      if (!(await sessionLogPresent(sessionId))) {
        result.missing += 1
        continue
      }
      if (typeof entity.attachSession !== 'function') {
        result.failed += 1
        pushRestoreWarning(
          warnings,
          'RESTORE_MEMBER_ATTACH_FAILED',
          `The workspace was registered again, but this Host cannot attach session "${sessionId}" to it (attachSession is unavailable).`,
        )
        continue
      }
      try {
        await entity.attachSession(sessionId)
        result.attached += 1
      } catch (error) {
        result.failed += 1
        pushRestoreWarning(
          warnings,
          'RESTORE_MEMBER_ATTACH_FAILED',
          `The workspace was registered again, but session "${sessionId}" could not be attached: ${errorMessage(error)}`,
        )
      }
    }
    await reorderWorkspaceMembers(entity, recorded, warnings)
    return result
  }

  /**
   * Put a restored Session back just before/after the member neighbors recorded at deletion time.
   * @param {object} entity - current workspace registration.
   * @param {string} sessionId - restored session id.
   * @param {Record<string, any>} meta - session entry metadata.
   * @param {{ code: string, message: string }[]} warnings - warning sink.
   * @returns {Promise<boolean | null>} true/false, or null when no neighbor is accounted.
   */
  async function restoreSessionMemberOrder(entity, sessionId, meta, warnings) {
    const state = isPlainObject(meta.workspaceMemberState) ? meta.workspaceMemberState : null
    if (state === null) return null
    const after = typeof state.after === 'string' && state.after !== '' && state.after !== sessionId ? state.after : null
    const before = typeof state.before === 'string' && state.before !== '' && state.before !== sessionId ? state.before : null
    let accounted
    try {
      accounted = Array.isArray(entity?.sessionIds) ? entity.sessionIds.slice() : []
    } catch {
      accounted = []
    }
    const hasAfter = after !== null && accounted.includes(after)
    const hasBefore = before !== null && accounted.includes(before)
    if (!hasAfter && !hasBefore) return null
    if (typeof entity.insertSessionBefore !== 'function') {
      pushRestoreWarning(
        warnings,
        'RESTORE_MEMBER_ORDER_UNSUPPORTED',
        'The session log was restored and attached, but this Host cannot reorder workspace sessions (insertSessionBefore is unavailable).',
      )
      return false
    }
    try {
      if (hasAfter) {
        await entity.insertSessionBefore(sessionId, after)
      } else {
        const at = accounted.indexOf(before)
        const successor = at >= 0 && at + 1 < accounted.length ? accounted[at + 1] : undefined
        await entity.insertSessionBefore(sessionId, successor)
      }
      return true
    } catch (error) {
      pushRestoreWarning(
        warnings,
        'RESTORE_MEMBER_ORDER_FAILED',
        `The session log was restored and attached, but its order in the workspace could not be restored: ${errorMessage(error)}`,
      )
      return false
    }
  }

  /**
   * Put back the registry state a trash entry recorded when its target was deleted (SPEC §4.5 v2):
   * a workspace directory is registered again and its members/order are restored; a Session gets its
   * pin/archive set and workspace membership back. These are best-effort: the files are already
   * restored, so a registry failure is reported as a structured warning on a successful restore,
   * never as a failed restore.
   * @param {Record<string, any>} meta - parsed v1/v2 metadata (v1 entries carry no state).
   * @param {string} restoredTo - path the payload was moved back to.
   * @returns {Promise<{ reRegistered: boolean | null, stateRestored: { pinned: boolean, archived: boolean } | null, orderRestored: boolean | null, membersRestored: { total: number, omitted?: number, attached: number, missing: number, failed: number } | null, workspaceAttached: boolean | null, memberOrderRestored: boolean | null, warnings: { code: string, message: string }[] }>}
   */
  async function restoreRecordedState(meta, restoredTo) {
    /** @type {{ code: string, message: string }[]} */
    const warnings = []
    let reRegistered = null
    let stateRestored = null
    let orderRestored = null
    let membersRestored = null
    let workspaceAttached = null
    let memberOrderRestored = null
    if (meta.kind === 'workspace-dir') {
      reRegistered = false
      const state = isPlainObject(meta.workspaceState) ? meta.workspaceState : null
      const title = state !== null && typeof state.title === 'string' && state.title !== ''
        ? state.title
        : (typeof meta.title === 'string' && meta.title !== '' ? meta.title : lastSegment(restoredTo))
      if (typeof registry().create !== 'function') {
        pushRestoreWarning(
          warnings,
          'RESTORE_REGISTER_UNSUPPORTED',
          'The directory was restored, but this Host cannot register a workspace again (workspaceRegistry.create is unavailable).',
        )
        return { reRegistered, stateRestored, orderRestored, membersRestored, workspaceAttached, memberOrderRestored, warnings }
      }
      let entity = null
      try {
        entity = await registry().create(restoredTo, title)
        reRegistered = true
      } catch (error) {
        pushRestoreWarning(
          warnings,
          'RESTORE_REGISTER_FAILED',
          `The directory was restored, but the workspace could not be registered again: ${errorMessage(error)}`,
        )
      }
      if (reRegistered && entity !== null && entity !== undefined && state !== null) {
        orderRestored = await restoreWorkspaceOrder(entity, state, meta.workspaceId, warnings)
        membersRestored = await restoreWorkspaceMembers(entity, state, warnings)
      }
      return { reRegistered, stateRestored, orderRestored, membersRestored, workspaceAttached, memberOrderRestored, warnings }
    }
    if (meta.kind === 'session') {
      const sessionId = Array.isArray(meta.sessionIds) && typeof meta.sessionIds[0] === 'string' ? meta.sessionIds[0] : null
      if (isPlainObject(meta.sessionState)) {
        const wanted = {
          pinned: meta.sessionState.pinned === true,
          archived: meta.sessionState.archived === true,
        }
        stateRestored = { pinned: false, archived: false }
        if (sessionId === null) {
          pushRestoreWarning(
            warnings,
            'RESTORE_SESSION_ID_MISSING',
            'The session log was restored, but the entry records no session id, so its pin/archive state could not be restored.',
          )
        } else {
          if (wanted.pinned) {
            if (typeof registry().pinSession !== 'function') {
              pushRestoreWarning(
                warnings,
                'RESTORE_PIN_UNSUPPORTED',
                'The session log was restored, but this Host cannot pin a session again; it was pinned before deletion.',
              )
            } else {
              try {
                await registry().pinSession(sessionId)
                stateRestored.pinned = true
              } catch (error) {
                pushRestoreWarning(
                  warnings,
                  'RESTORE_PIN_FAILED',
                  `The session log was restored, but it could not be pinned again: ${errorMessage(error)}`,
                )
              }
            }
          }
          if (wanted.archived) {
            if (typeof registry().archiveSession !== 'function') {
              pushRestoreWarning(
                warnings,
                'RESTORE_ARCHIVE_UNSUPPORTED',
                'The session log was restored, but this Host cannot archive a session again; it was archived before deletion.',
              )
            } else {
              try {
                await registry().archiveSession(sessionId)
                stateRestored.archived = true
              } catch (error) {
                pushRestoreWarning(
                  warnings,
                  'RESTORE_ARCHIVE_FAILED',
                  `The session log was restored, but it could not be archived again: ${errorMessage(error)}`,
                )
              }
            }
          }
        }
      }
      if (sessionId !== null) {
        const entity = await findWorkspaceForSession(meta, sessionId)
        if (entity !== undefined) {
          workspaceAttached = false
          const alreadyAttached = Array.isArray(entity.sessionIds) && entity.sessionIds.includes(sessionId)
          if (alreadyAttached) {
            workspaceAttached = true
          } else if (typeof entity.attachSession !== 'function') {
            pushRestoreWarning(
              warnings,
              'RESTORE_MEMBER_ATTACH_FAILED',
              `The session log was restored, but this Host cannot attach it to workspace "${String(meta.workspaceId ?? meta.workspacePath ?? '')}" (attachSession is unavailable).`,
            )
          } else {
            try {
              await entity.attachSession(sessionId)
              workspaceAttached = true
            } catch (error) {
              pushRestoreWarning(
                warnings,
                'RESTORE_MEMBER_ATTACH_FAILED',
                `The session log was restored, but it could not be attached to its workspace: ${errorMessage(error)}`,
              )
            }
          }
          if (workspaceAttached === true) {
            memberOrderRestored = await restoreSessionMemberOrder(entity, sessionId, meta, warnings)
          }
        }
      }
    }
    return { reRegistered, stateRestored, orderRestored, membersRestored, workspaceAttached, memberOrderRestored, warnings }
  }

  /**
   * `POST /api/cleanup.trash.restore` (SPEC §4.5/§5.7), serialized with destructive executions so a
   * restore cannot race the payload move of an executing plan (which would leave an orphan payload).
   * @param {object} request - `{ entryId }`.
   * @returns {Promise<object>} envelope.
   */
  function trashRestore(request) {
    return withMutationLock((lease) => trashRestoreLocked(request, lease))
  }

  /**
   * `POST /api/cleanup.trash.restore` (SPEC §4.5/§5.7): move `payload/` back to its original path
   * (or beside it, for a workspace restored as a copy) only when the target does not exist and its
   * parent does, then put the recorded registry sets back and remove the entry.
   * @param {object} request - `{ entryId, restoreMode? }`.
   * @returns {Promise<object>} envelope.
   */
  async function trashRestoreLocked(request, lease) {
    if (!isPlainObject(request)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    if (typeof request.entryId !== 'string' || request.entryId === '') {
      return fail('BAD_REQUEST', '"entryId" must be a non-empty string.')
    }
    let restoreMode = 'original'
    if (request.restoreMode !== undefined) {
      if (request.restoreMode !== 'original' && request.restoreMode !== 'sibling') {
        return fail('BAD_REQUEST', '"restoreMode" must be "original" or "sibling".')
      }
      restoreMode = request.restoreMode
    }
    if (!isValidTrashEntryId(request.entryId)) {
      return fail('TRASH_ENTRY_UNKNOWN', 'Unknown trash entry.')
    }
    try {
      const root = await currentTrashRoot()
      if (!root.exists) return fail('TRASH_ENTRY_UNKNOWN', 'Unknown trash entry.')
      const entryDir = path.join(root.root, request.entryId)
      const entryStat = await lstatOrNull(entryDir)
      if (entryStat === null || entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        return fail('TRASH_ENTRY_UNKNOWN', 'Unknown trash entry.')
      }
      // Ownership: a directory that merely lives under `trashRoot` is not a trash entry (SPEC §5.7).
      if (!(await isOwnedTrashEntry(entryDir))) {
        return fail('TRASH_ENTRY_UNKNOWN', 'Unknown trash entry.')
      }
      const meta = await readTrashMeta(entryDir)
      if (meta === null) return fail('RESTORE_FAILED', 'The trash entry metadata is missing or unreadable, so it cannot be restored automatically.')
      const originalPath = meta.originalPath
      if (typeof originalPath !== 'string' || !path.isAbsolute(originalPath) || samePath(originalPath, path.parse(originalPath).root)) {
        return fail('RESTORE_FAILED', 'The trash entry does not name a restorable original path.')
      }
      const payloadPath = path.join(entryDir, 'payload')
      const payloadStat = await lstatOrNull(payloadPath)
      if (payloadStat === null) return fail('RESTORE_FAILED', 'The trash entry payload is missing.')
      // The list reports a symlink payload as not restorable, so restore must refuse it too —
      // otherwise the API plants a link at the original path and disagrees with the UI.
      if (payloadStat.isSymbolicLink() || !payloadStat.isDirectory()) {
        return fail('RESTORE_FAILED', 'The trash entry payload is not a directory and cannot be restored automatically.')
      }
      if (restoreMode === 'sibling' && meta.kind !== 'workspace-dir') {
        // A Session log directory is located by its DSH layout; renaming it to "<name> (restored)"
        // would make the Session undiscoverable. Only a workspace directory has a free-form name.
        return fail('RESTORE_FAILED', 'Only a workspace-directory entry can be restored beside its original path; a session log directory cannot be renamed.')
      }
      const parentStat = await lstatOrNull(path.dirname(originalPath))
      if (parentStat === null || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return fail('RESTORE_FAILED', `The parent directory of "${originalPath}" no longer exists, so it cannot be restored.`)
      }
      let restoredTo = originalPath
      if (restoreMode === 'sibling') {
        const candidate = await allocateSiblingRestorePath(originalPath)
        if (candidate === null) {
          return fail('RESTORE_FAILED', `No free "(restored)" path could be found beside "${originalPath}".`)
        }
        restoredTo = candidate
      } else {
        const existing = await lstatOrNull(originalPath)
        if (existing !== null) return fail('RESTORE_ORIGINAL_EXISTS', `"${originalPath}" already exists; move or delete it before restoring.`)
      }
      // The rename below is the point where the payload leaves the trash. If this Host no longer
      // owns the cross-process mutation lock (a manually replaced lock, another Host), stop here:
      // the entry stays fully restorable and the same request can be retried after the lock clears.
      const verdict = await lease.assertHeld()
      if (verdict.ok !== true) return fail(verdict.code, verdict.message, { entryId: request.entryId })
      try {
        await fs.rename(payloadPath, restoredTo)
      } catch (error) {
        const code = errorCode(error)
        if (code === 'EEXIST' || code === 'ENOTEMPTY') {
          return fail('RESTORE_ORIGINAL_EXISTS', `"${restoredTo}" already exists; move or delete it before restoring.`)
        }
        return fail('RESTORE_FAILED', `The restore move failed: ${errorMessage(error)}`)
      }
      try {
        await removeTree(entryDir)
      } catch {
        // The restore itself succeeded; a stale metadata-only entry is a lesser problem and must not
        // turn a successful restore into a reported failure.
      }
      clearPreviewCache()
      let restoredState
      try {
        restoredState = await restoreRecordedState(meta, restoredTo)
      } catch (error) {
        // The payload is already back in place; an unexpected registry failure must be reported as a
        // warning on a successful restore, never as a failure the user cannot act on.
        restoredState = {
          reRegistered: null,
          stateRestored: null,
          orderRestored: null,
          membersRestored: null,
          workspaceAttached: null,
          memberOrderRestored: null,
          warnings: [{
            code: 'RESTORE_STATE_UNREADABLE',
            message: `The files were restored, but the recorded registry state could not be applied: ${errorMessage(error)}`,
          }],
        }
      }
      await recordAudit({ source: 'immediate', action: 'restore', status: 'restored', targets: [], entryIds: [request.entryId] })
      return ok({
        restoredTo,
        reRegistered: restoredState.reRegistered,
        stateRestored: restoredState.stateRestored,
        orderRestored: restoredState.orderRestored,
        membersRestored: restoredState.membersRestored,
        workspaceAttached: restoredState.workspaceAttached,
        memberOrderRestored: restoredState.memberOrderRestored,
        warnings: restoredState.warnings,
      })
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
  }

  /**
   * `POST /api/cleanup.trash.purge` (SPEC §4.5), serialized with destructive executions so a purge
   * cannot delete a just-prepared entry (marker/metadata written, payload move pending).
   * Emptying the whole trash is a two-step reviewed action: a preview returns a bounded-lived plan
   * id for the exact entry set, and only `{ all: true, purgePlanId }` may execute it. A bare
   * `{ all: true }` is refused. Explicit `entryIds` keeps the old one-step operation.
   * @param {object} request - `{ entryIds }` | `{ all: true, preview: true }` | `{ all: true, purgePlanId }`.
   * @returns {Promise<object>} envelope.
   */
  function trashPurge(request) {
    if (isPlainObject(request) && request.all === true && request.preview === true) {
      return withMutationLock((lease) => trashPurgePreview(request, lease))
    }
    return withMutationLock((lease) => trashPurgeLocked(request, lease))
  }

  /**
   * Validate and freeze the current trash set for a later `{ all: true, purgePlanId }` execution.
   * The plan records the root's identity and every entry directory's identity, so execution can
   * only ever remove the objects the user actually reviewed.
   * @param {object} request - `{ all: true, preview: true }`.
   * @returns {Promise<object>} envelope.
   */
  async function trashPurgePreview(request, lease) {
    if (!isPlainObject(request)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    for (const key of Object.keys(request)) {
      if (key !== 'all' && key !== 'preview' && key !== 'purgePlanId' && key !== 'entryIds') {
        return fail('BAD_REQUEST', `Unknown request field "${key}".`, { field: key })
      }
    }
    if (request.all !== true) return fail('BAD_REQUEST', 'A purge preview requires "all": true.')
    if (request.preview !== true) return fail('BAD_REQUEST', 'A purge preview requires "preview": true.')
    if (request.purgePlanId !== undefined || request.entryIds !== undefined) {
      return fail('BAD_REQUEST', 'A purge preview cannot also name entryIds or a purgePlanId.')
    }
    try {
      const verdict = await lease.assertHeld()
      if (verdict.ok !== true) return fail(verdict.code, verdict.message)
      const root = await currentTrashRoot()
      const listed = await listTrashDirectories({ root })
      /** @type {{ id: string, dev: number | null, ino: number | null }[]} */
      const entries = []
      let bytes = 0
      for (let index = 0; index < listed.entryDirs.length; index += 1) {
        const entryDir = listed.entryDirs[index]
        const stat = await lstatOrNull(entryDir)
        // A directory that vanished between enumeration and this lstat was never part of the
        // reviewed set; omitting it is safer than authorizing an id whose object we cannot name.
        if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue
        const meta = await readTrashMeta(entryDir)
        if (meta !== null && typeof meta.bytes === 'number' && Number.isFinite(meta.bytes)) bytes += meta.bytes
        entries.push({
          id: listed.names[index],
          dev: typeof stat.dev === 'number' ? stat.dev : null,
          ino: typeof stat.ino === 'number' ? stat.ino : null,
        })
      }
      const planId = randomUUID()
      const createdAt = now()
      const expiresAt = createdAt + config.planTtlMs
      purgePlans.set(planId, {
        planId,
        createdAt,
        expiresAt,
        root: {
          path: root.root,
          exists: root.exists,
          realPath: root.realPath,
          dev: root.dev,
          ino: root.ino,
        },
        entries,
      })
      prunePurgePlans()
      return ok({ purgePlanId: planId, entries: entries.length, bytes, expiresAt })
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
  }

  /**
   * `POST /api/cleanup.trash.purge` (SPEC §4.5): execute a reviewed purge plan, or purge the named
   * entries. A whole-trash execution is refused without a reviewed `purgePlanId`; an explicit
   * `entryIds` request keeps returning one outcome per requested id.
   * @param {object} request - `{ all: true, purgePlanId }` | `{ entryIds }`.
   * @returns {Promise<object>} envelope.
   */
  async function trashPurgeLocked(request, lease) {
    if (!isPlainObject(request)) return fail('BAD_REQUEST', 'The request body must be a JSON object.')
    for (const key of Object.keys(request)) {
      if (key !== 'all' && key !== 'preview' && key !== 'purgePlanId' && key !== 'entryIds') {
        return fail('BAD_REQUEST', `Unknown request field "${key}".`, { field: key })
      }
    }
    if (request.all !== undefined && typeof request.all !== 'boolean') {
      return fail('BAD_REQUEST', '"all" must be a boolean.')
    }
    if (request.preview !== undefined && typeof request.preview !== 'boolean') {
      return fail('BAD_REQUEST', '"preview" must be a boolean.')
    }
    if (request.all === true) {
      if (request.entryIds !== undefined) {
        return fail('BAD_REQUEST', 'Name either "entryIds" or "all", not both.')
      }
      if (typeof request.purgePlanId !== 'string' || request.purgePlanId === '') {
        // The old `{ all: true }` used to empty the trash in one irreversible call. It now requires
        // the preview token so the client can show the count and bytes the user is authorizing.
        return fail(
          'BAD_REQUEST',
          'Emptying the trash requires a review: send {"all": true, "preview": true} first, then send the returned "purgePlanId".',
        )
      }
      return executePurgePlan(request.purgePlanId, lease)
    }
    if (request.purgePlanId !== undefined) {
      return fail('BAD_REQUEST', '"purgePlanId" is only valid with "all": true.')
    }
    if (request.preview === true) {
      return fail('BAD_REQUEST', 'A purge preview requires "all": true.')
    }
    if (request.entryIds !== undefined && !isStringArray(request.entryIds)) {
      return fail('BAD_REQUEST', '"entryIds" must be an array of strings.')
    }
    if (request.entryIds === undefined) {
      return fail('BAD_REQUEST', 'Purging requires "entryIds", or a reviewed whole-trash purge plan.')
    }
    return purgeExplicitEntries(dedupeStrings(request.entryIds), lease)
  }

  /**
   * Execute one reviewed whole-trash purge plan. The plan is consumed only when no entry failed, so
   * a partial failure can be retried with the same plan id and can never widen the authorized set.
   * @param {string} planId - reviewed plan id.
   * @returns {Promise<object>} envelope.
   */
  async function executePurgePlan(planId, lease) {
    const record = purgePlans.get(planId)
    if (record === undefined) return fail('PLAN_UNKNOWN', 'Unknown purge plan. Preview the trash again.')
    if (now() > record.expiresAt) {
      purgePlans.delete(planId)
      return fail('PLAN_EXPIRED', 'This purge plan has expired. Preview the trash again.')
    }
    let root
    try {
      root = await currentTrashRoot()
    } catch (error) {
      purgePlans.delete(planId)
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
    if (!purgeRootStillMatches(root, record.root)) {
      purgePlans.delete(planId)
      return fail(
        'STATE_CHANGED',
        'The cleanup trash location changed since the purge preview, so nothing was deleted. Preview the trash again.',
      )
    }
    /** @type {object[]} */
    const results = []
    /** @type {object[]} */
    const removed = []
    for (const planned of record.entries) {
      const outcome = await purgeOneEntry(root, planned.id, planned, removed, lease)
      results.push(outcome)
    }
    const response = purgeResultEnvelope(results, { purgePlanId: planId })
    await recordPurgeAudit(response, removed)
    if (response.failed === 0) purgePlans.delete(planId)
    else record.entries = record.entries.filter((_, index) => results[index].status === 'failed')
    return response
  }

  /**
   * Purge exactly the named entries and return one outcome per unique requested id. Unknown ids are
   * `missing`, not a failure: a stale UI can retry the same list safely.
   * @param {string[]} entryIds - deduplicated requested ids.
   * @returns {Promise<object>} envelope.
   */
  async function purgeExplicitEntries(entryIds, lease) {
    try {
      const root = await currentTrashRoot()
      /** @type {object[]} */
      const results = []
      /** @type {object[]} */
      const removed = []
      for (const entryId of entryIds) {
        if (!isValidTrashEntryId(entryId)) {
          results.push({
            id: entryId,
            status: 'missing',
            bytes: 0,
            code: 'TRASH_ENTRY_UNKNOWN',
            message: 'Unknown trash entry.',
          })
          continue
        }
        results.push(await purgeOneEntry(root, entryId, null, removed, lease))
      }
      const response = purgeResultEnvelope(results)
      await recordPurgeAudit(response, removed)
      return response
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
  }

  /**
   * Delete one entry if it still is the reviewed object. Returns the per-entry outcome instead of
   * throwing, so one failure never aborts the rest of the sweep.
   * @param {{ root: string, exists: boolean }} root - validated current root.
   * @param {string} entryId - entry id.
   * @param {{ id: string, dev: number | null, ino: number | null } | null} planned - frozen identity, or null for an explicit id.
   * @param {object[]} removed - audit sink for successfully purged entries.
   * @returns {Promise<object>} one result row.
   */
  async function purgeOneEntry(root, entryId, planned, removed, lease) {
    const missing = (code, message) => ({ id: entryId, status: 'missing', bytes: 0, code, message })
    const entryDir = path.join(root.root, entryId)
    const stat = await lstatOrNull(entryDir)
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      return missing('TRASH_ENTRY_UNKNOWN', 'Unknown trash entry.')
    }
    if (planned !== null) {
      const dev = typeof stat.dev === 'number' ? stat.dev : null
      const ino = typeof stat.ino === 'number' ? stat.ino : null
      if (
        (planned.dev !== null && dev !== null && planned.dev !== dev)
        || (planned.ino !== null && ino !== null && planned.ino !== ino)
      ) {
        // A different object now sits at the same path: the reviewed target is gone, and the
        // replacement was never authorized. Never delete it.
        return missing('STATE_CHANGED', 'The trash entry changed since the purge preview, so it was left untouched.')
      }
    }
    if (!(await isOwnedTrashEntry(entryDir))) {
      return missing('TRASH_ENTRY_UNKNOWN', 'Unknown trash entry.')
    }
    const meta = await readTrashMeta(entryDir)
    const bytes = meta !== null && typeof meta.bytes === 'number' && Number.isFinite(meta.bytes) ? meta.bytes : 0
    // Everything above is read-only. Assert the lease immediately before the first irreversible
    // step (`purgeEntryDir`), so a lost lock fails this entry alone: it stays listed and retryable,
    // and the frozen purge plan is retained because it reports a failure.
    const verdict = await lease.assertHeld()
    if (verdict.ok !== true) {
      return { id: entryId, status: 'failed', bytes: 0, code: verdict.code, message: verdict.message }
    }
    try {
      await purgeEntryDir(entryDir)
      removed.push({
        id: entryId,
        kind: meta !== null && typeof meta.kind === 'string' ? meta.kind : null,
        title: meta !== null && typeof meta.title === 'string' ? meta.title : null,
        originalPath: meta !== null && typeof meta.originalPath === 'string' ? meta.originalPath : null,
      })
      return { id: entryId, status: 'purged', bytes }
    } catch (error) {
      return {
        id: entryId,
        status: 'failed',
        bytes: 0,
        code: error instanceof DomainError ? error.code : 'IO_ERROR',
        message: error instanceof DomainError ? error.message : `The trash entry could not be removed: ${errorMessage(error)}`,
      }
    }
  }

  /**
   * Remove one plugin-owned entry in crash-safe order: payload first (after an atomic rename to a
   * tombstone), metadata and ownership marker second, entry directory last. Any interruption leaves
   * either a fully restorable entry or a plainly unrestorable one — never a partial tree presented as
   * a complete restore.
   * @param {string} entryDir - plugin-owned entry directory.
   * @returns {Promise<void>}
   */
  async function purgeEntryDir(entryDir) {
    const payloadPath = path.join(entryDir, 'payload')
    const tombstonePath = path.join(entryDir, TRASH_PURGE_TOMBSTONE)
    const markerPath = path.join(entryDir, TRASH_PURGE_MARKER)
    const markPurging = async () => {
      try {
        await fs.writeFile(markerPath, '', { flag: 'wx', mode: 0o600 })
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error
      }
    }
    const stale = await lstatOrNull(tombstonePath)
    if (stale !== null) {
      await markPurging()
      if (stale.isSymbolicLink() || !stale.isDirectory()) await fs.unlink(tombstonePath)
      else await removeTree(tombstonePath)
    }
    const payloadStat = await lstatOrNull(payloadPath)
    if (payloadStat !== null) {
      if (payloadStat.isSymbolicLink() || !payloadStat.isDirectory()) {
        // A symlink payload is only the link; unlinking it never follows into the target.
        await fs.unlink(payloadPath)
      } else {
        // Pre-collect the whole payload while it is still named `payload`. A budget refusal (or any
        // read failure) must happen before the tombstone rename: the entry is still fully restorable
        // because not one byte has been removed and the metadata is untouched.
        const scan = await collectTree(payloadPath)
        if (scan.truncated) {
          throw new DomainError(
            'IO_ERROR',
            `Refusing to purge "${payloadPath}": the payload exceeds the configured scan budget (maxScanEntries=${config.maxScanEntries}), so the trash entry was left recoverable.`,
          )
        }
        // Only now mark the payload as being purged. The pre-collected manifest is reused below, so
        // a second preflight cannot fail after the rename.
        await fs.rename(payloadPath, tombstonePath)
        const progress = { removed: 0 }
        try {
          await markPurging()
          await removeScannedTree(tombstonePath, payloadPath, scan, progress)
        } catch (error) {
          // Nothing was deleted yet (the first unlink/rmdir failed): put the payload name back so
          // the entry stays restorable. After at least one deletion a retry is a partial purge; the
          // tombstone marker is exactly what the list reports for that.
          if (progress.removed === 0) {
            try {
              await fs.rename(tombstonePath, payloadPath)
              await unlinkIfExists(markerPath)
            } catch {
              /* keep the original failure; the tombstone marks the unrestorable remainder */
            }
          }
          throw error
        }
      }
    }
    // Only now is the payload unrecoverable; the metadata may follow.
    await unlinkIfExists(path.join(entryDir, 'meta.json'))
    await unlinkIfExists(markerPath)
    await unlinkIfExists(path.join(entryDir, TRASH_ENTRY_MARKER))
    try {
      await fs.rmdir(entryDir)
    } catch (error) {
      if (isMissingError(error)) return
      // The payload and metadata are already gone; a leftover unowned directory is cosmetic. Remove
      // it best-effort without turning a completed purge back into a failure.
      try {
        await removeTree(entryDir)
      } catch {
        /* nothing recoverable remains; an empty directory must not resurrect the entry */
      }
    }
  }

  /**
   * Delete exactly the tree collected before the payload became a tombstone.
   *
   * Reusing the manifest from `collectTree` is deliberate: the payload rename must not introduce a
   * second budget/read preflight that can fail after the entry stopped being restorable. Paths are
   * remapped from the reviewed `payload/` root onto the tombstone root.
   * @param {string} tombstonePath - renamed payload directory.
   * @param {string} payloadPath - original payload spelling the manifest used.
   * @param {{ files: string[], dirs: string[] }} scan - collected manifest.
   * @param {{ removed: number }} progress - increments after every successful removal.
   * @returns {Promise<void>}
   */
  async function removeScannedTree(tombstonePath, payloadPath, scan, progress) {
    const remap = (target) => path.join(tombstonePath, path.relative(payloadPath, target))
    for (const filePath of scan.files) {
      const target = remap(filePath)
      try {
        await fs.unlink(target)
        progress.removed += 1
      } catch (error) {
        if (isMissingError(error)) continue
        throw new DomainError('IO_ERROR', `Failed to remove "${target}": ${errorMessage(error)}`)
      }
    }
    for (let index = scan.dirs.length - 1; index >= 0; index -= 1) {
      const target = remap(scan.dirs[index])
      try {
        await fs.rmdir(target)
        progress.removed += 1
      } catch (error) {
        if (isMissingError(error)) continue
        throw new DomainError('IO_ERROR', `Failed to remove "${target}": ${errorMessage(error)}`)
      }
    }
    try {
      await fs.rmdir(tombstonePath)
      progress.removed += 1
    } catch (error) {
      if (isMissingError(error)) return
      throw new DomainError('IO_ERROR', `Failed to remove "${tombstonePath}": ${errorMessage(error)}`)
    }
  }

  /** @param {string} target @returns {Promise<void>} */
  async function unlinkIfExists(target) {
    try {
      await fs.unlink(target)
    } catch (error) {
      if (!isMissingError(error)) throw error
    }
  }

  /**
   * Whether the current root is still the one the preview was taken against. A root that disappeared
   * without being replaced authorizes nothing new (the frozen entries are simply gone); a root that
   * appeared, changed path identity, or was replaced by another object is a different trash.
   * @param {{ root: string, exists: boolean, realPath: string | null, dev: number | null, ino: number | null }} current - current root observation.
   * @param {{ path: string, exists: boolean, realPath: string | null, dev: number | null, ino: number | null }} recorded - reviewed root identity.
   * @returns {boolean}
   */
  function purgeRootStillMatches(current, recorded) {
    if (!recorded.exists) return current.exists === false
    if (!current.exists) return true
    if (recorded.realPath !== null && current.realPath !== null && !samePath(recorded.realPath, current.realPath)) return false
    if (recorded.dev !== null && current.dev !== null && recorded.dev !== current.dev) return false
    if (recorded.ino !== null && current.ino !== null && recorded.ino !== current.ino) return false
    return true
  }

  /**
   * Build the shared purge response: totals plus one structured outcome per entry.
   * @param {object[]} results - per-entry outcomes in review/request order.
   * @param {{ purgePlanId?: string }} [extra] - plan id to echo for a retryable reviewed purge.
   * @returns {object}
   */
  function purgeResultEnvelope(results, extra = {}) {
    let purged = 0
    let bytes = 0
    let failed = 0
    let missing = 0
    for (const result of results) {
      if (result.status === 'purged') {
        purged += 1
        bytes += result.bytes
      } else if (result.status === 'failed') failed += 1
      else missing += 1
    }
    return ok({
      purged,
      bytes,
      results,
      failed,
      missing,
      retryable: failed > 0,
      ...(typeof extra.purgePlanId === 'string' ? { purgePlanId: extra.purgePlanId } : {}),
    })
  }

  /**
   * Record one purge action. The metadata disappears with the entry, so the audit keeps the actual
   * removed ids and their recognizable fields (SPEC §5.9).
   * @param {object} response - purge result envelope.
   * @param {object[]} removed - successfully removed entry summaries.
   * @returns {Promise<void>}
   */
  async function recordPurgeAudit(response, removed) {
    const firstFailure = response.results.find((result) => result.status === 'failed')
    await recordAudit({
      source: 'immediate',
      action: 'purge',
      // A partial failure stays diagnosable: the record keeps the count and first stable code even
      // when some entries were removed successfully.
      status: response.failed > 0 && response.purged === 0 ? 'failed' : 'purged',
      ...(firstFailure === undefined ? {} : { code: firstFailure.code }),
      bytes: response.bytes,
      targets: [],
      entryIds: removed.map((entry) => entry.id),
      entries: removed,
      failed: response.failed,
      skipped: response.missing,
    })
  }

  // #endregion

  // #region open -------------------------------------------------------------------------------

  /**
   * The platform the open-path capability and the opener use. Overridable through `deps.platform`
   * so a Host test can exercise the unsupported-platform branch without touching `process.platform`.
   * @returns {string}
   */
  function openPlatform() {
    return typeof deps.platform === 'string' && deps.platform !== '' ? deps.platform : process.platform
  }

  /**
   * Whether one caller-supplied id is a usable single path segment. Ids are never joined into a path
   * by this route (the Host resolves every directory itself), but a path-shaped id is a hostile
   * caller, not an unknown entry (SPEC §4.11: a malformed id answers `BAD_REQUEST`).
   * @param {unknown} value - candidate id.
   * @returns {boolean}
   */
  function isSafeIdSegment(value) {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= MAX_OPEN_ID_LENGTH &&
      value !== '.' &&
      value !== '..' &&
      !value.includes('/') &&
      !value.includes('\\') &&
      path.basename(value) === value
    )
  }

  /**
   * Resolve a Session id to the stored directory to reveal (SPEC §5.1 §4.11). Never accepts a path
   * from the caller: the persistence seam names the directory.
   * @param {string} id - session id.
   * @returns {Promise<{ ok: true, path: string } | { ok: false, envelope: object }>}
   */
  async function resolveOpenSession(id) {
    const resolved = await resolveSession(id)
    if (!resolved.ok) return resolved
    const value = resolved.value
    if (value.dirPath === null) {
      return { ok: false, envelope: fail('IO_ERROR', 'The session has no stored directory to open.') }
    }
    if (value.dirMissing === true) {
      return { ok: false, envelope: fail('IO_ERROR', 'The session directory no longer exists.') }
    }
    // `dirCanonical` is the planned realpath; the immediate directory is never a symlink (§5.1).
    const dirPath = typeof value.dirCanonical === 'string' && value.dirCanonical !== '' ? value.dirCanonical : value.dirPath
    return { ok: true, path: dirPath }
  }

  /**
   * Resolve a registered Workspace id to its stored directory (SPEC §4.11).
   *
   * Opening is read-only, so the §5.3 deletion safety rules deliberately do **not** apply: a
   * registered workspace is opened even when deleting it would be refused. Only "the registry does
   * not know it", "the stored path is not absolute" and "the directory is gone / not a real
   * directory" are errors.
   * @param {string} id - workspace id.
   * @returns {Promise<{ ok: true, path: string } | { ok: false, envelope: object }>}
   */
  async function resolveOpenWorkspace(id) {
    let entity
    try {
      entity = registry().get(id)
    } catch (error) {
      throw new DomainError('IO_ERROR', `Failed to resolve workspace "${id}": ${errorMessage(error)}`)
    }
    if (entity === undefined || entity === null) {
      return { ok: false, envelope: fail('UNKNOWN_WORKSPACE', `Unknown workspace "${id}".`) }
    }
    const directoryInfo = workspaceDirectoryInfo(entity)
    const workspacePath = directoryInfo.main
    if (workspacePath === '' || !path.isAbsolute(workspacePath)) {
      if (directoryInfo.error !== null) {
        return {
          ok: false,
          envelope: fail(directoryInfo.error, `The workspace environment of "${id}" could not be read, so its directory cannot be opened.`),
        }
      }
      return {
        ok: false,
        envelope: fail('PATH_NOT_ABSOLUTE', `The stored path of workspace "${id}" is not absolute, so it cannot be opened.`),
      }
    }
    let entry
    try {
      entry = await fs.lstat(workspacePath)
    } catch (error) {
      if (isMissingError(error)) {
        return { ok: false, envelope: fail('IO_ERROR', 'The workspace directory no longer exists.') }
      }
      return {
        ok: false,
        envelope: fail('IO_ERROR', `The workspace directory cannot be inspected: ${errorMessage(error)}`),
      }
    }
    if (entry.isSymbolicLink()) {
      return { ok: false, envelope: fail('IO_ERROR', 'The workspace directory is a symbolic link; refusing to open it.') }
    }
    if (!entry.isDirectory()) {
      return { ok: false, envelope: fail('IO_ERROR', 'The workspace directory is no longer a directory.') }
    }
    return { ok: true, path: workspacePath }
  }

  /**
   * Resolve one trash entry id to its entry directory through the same owned-entry enumeration the
   * trash routes use, so a foreign directory under `trashRoot` is not openable (SPEC §4.11/§5.7).
   * @param {string} id - trash entry id.
   * @returns {Promise<{ ok: true, path: string } | { ok: false, envelope: object }>}
   */
  async function resolveOpenTrash(id) {
    const listed = await listTrashDirectories()
    const index = listed.names.indexOf(id)
    if (index < 0) return { ok: false, envelope: fail('TRASH_ENTRY_UNKNOWN', 'Unknown trash entry.') }
    return { ok: true, path: listed.entryDirs[index] }
  }

  /**
   * Resolve the Host's projection-cache directory (SPEC §4.11).
   * @returns {Promise<{ ok: true, path: string } | { ok: false, envelope: object }>}
   */
  async function resolveOpenCache() {
    // Prefer the injected projection-cache view's own location (backlog 2.6); fall back to the shipped layout.
    let cacheDir = null
    try {
      const located = typeof deps.projectionCache?.directoryOf === 'function' ? deps.projectionCache.directoryOf() : null
      if (typeof located === 'string' && path.isAbsolute(located)) cacheDir = path.resolve(located)
    } catch {
      cacheDir = null
    }
    if (cacheDir === null) cacheDir = path.join(dshHome(), 'storages', 'session_projcache')
    let entry
    try {
      entry = await fs.stat(cacheDir)
    } catch (error) {
      if (isMissingError(error)) {
        return { ok: false, envelope: fail('IO_ERROR', 'The projection-cache directory does not exist.') }
      }
      return {
        ok: false,
        envelope: fail('IO_ERROR', `The projection-cache directory cannot be inspected: ${errorMessage(error)}`),
      }
    }
    if (!entry.isDirectory()) {
      return { ok: false, envelope: fail('IO_ERROR', 'The projection-cache path is not a directory.') }
    }
    return { ok: true, path: cacheDir }
  }

  /**
   * Validate one `POST /api/cleanup.open` request (SPEC §4.11).
   * @param {unknown} request - request body.
   * @returns {{ ok: true, value: { kind: 'session' | 'workspace' | 'trash' | 'cache', id: string | null } } | { ok: false, envelope: object }}
   */
  function validateOpenRequest(request) {
    if (!isPlainObject(request)) {
      return { ok: false, envelope: fail('BAD_REQUEST', 'The request body must be a JSON object.') }
    }
    const kind = request.kind
    if (kind !== 'session' && kind !== 'workspace' && kind !== 'trash' && kind !== 'cache') {
      return { ok: false, envelope: fail('BAD_REQUEST', '"kind" must be "session", "workspace", "trash" or "cache".') }
    }
    // The cache directory is Host-resolved, so its id is ignored (SPEC §4.11).
    if (kind === 'cache') return { ok: true, value: { kind, id: null } }
    const id = request.id
    if (typeof id !== 'string' || id === '') {
      return { ok: false, envelope: fail('BAD_REQUEST', `Opening a ${kind} requires a non-empty string id.`) }
    }
    if (!isSafeIdSegment(id)) {
      return { ok: false, envelope: fail('BAD_REQUEST', '"id" must be a single identifier, not a path.') }
    }
    return { ok: true, value: { kind, id } }
  }

  /**
   * `POST /api/cleanup.open` (SPEC §4.11).
   *
   * The Host resolves the directory itself from an id — a caller-supplied path is never accepted —
   * then hands it to the platform opener as one argument vector element. The answer reports the
   * resolved path even when a file manager never takes focus; only "no opener on this platform"
   * (`OPEN_UNAVAILABLE`) and "the opener could not be started" (`OPEN_FAILED`) fail.
   *
   * @param {object} request - `{ kind, id? }`.
   * @returns {Promise<object>} envelope.
   */
  async function open(request) {
    const validation = validateOpenRequest(request)
    if (!validation.ok) return validation.envelope
    const { kind, id } = validation.value
    const platform = openPlatform()
    if (!openSupported(platform)) {
      return fail('OPEN_UNAVAILABLE', `Opening a folder is not supported on the "${platform}" platform.`)
    }
    try {
      let resolved
      if (kind === 'session') resolved = await resolveOpenSession(String(id))
      else if (kind === 'workspace') resolved = await resolveOpenWorkspace(String(id))
      else if (kind === 'trash') resolved = await resolveOpenTrash(String(id))
      else resolved = await resolveOpenCache()
      if (!resolved.ok) return resolved.envelope
      const opener = typeof deps.openDirectory === 'function' ? deps.openDirectory : openDirectory
      try {
        await opener(resolved.path, { platform })
      } catch (error) {
        const code = errorCode(error)
        if (code === 'OPEN_UNAVAILABLE' || code === 'OPEN_FAILED') return fail(code, errorMessage(error))
        return fail('OPEN_FAILED', `The folder could not be opened: ${errorMessage(error)}`)
      }
      return ok({ path: resolved.path })
    } catch (error) {
      if (error instanceof DomainError) return fail(error.code, error.message, error.details)
      throw error
    }
  }

  // #endregion

  return {
    inventory,
    measure,
    usage,
    plan,
    execute,
    open,
    trashList,
    trashRestore,
    trashPurge,
    defer,
    deferredList,
    deferredCancel,
    deferredRequeue,
    runDeferred,
    deferredState,
    settingsGet,
    settingsSet,
    candidates,
  }
}

/**
 * Bind the engine's filesystem surface to injected overrides, falling back per-method to
 * `node:fs/promises`.
 * @param {object | undefined} overrides - `deps.fsOps`.
 * @returns {Record<string, (...args: any[]) => Promise<any>>}
 */
function resolveFsOps(overrides) {
  /** @type {Record<string, (...args: any[]) => Promise<any>>} */
  const ops = {}
  for (const name of FS_METHODS) {
    const hasOverride = overrides !== undefined && overrides !== null && typeof overrides[name] === 'function'
    const source = hasOverride ? overrides : nodeFs
    ops[name] = (...args) => source[name](...args)
  }
  return ops
}

/** @param {unknown} value @returns {boolean} */
function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

/**
 * De-duplicate a string array while preserving order.
 * @param {string[]} values - candidate ids.
 * @returns {string[]} unique ids.
 */
function dedupeStrings(values) {
  /** @type {Set<string>} */
  const seen = new Set()
  /** @type {string[]} */
  const unique = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    unique.push(value)
  }
  return unique
}

/**
 * Contract tests for lib/engine.js (Host domain half).
 *
 * The engine is always built through `createEngine(deps)` with injected fakes for
 * `workspaceRegistry`, `sessionPersistence`, `sessions`, `agents` and `now`; only `node:fs/promises`
 * touches a real disk, and that disk is a throw-away mkdtemp root created below. Nothing outside
 * that root is read or written and `$HOME`/`~/.dsh` are never touched (the only test that sets
 * `DSH_HOME` points it inside the temp root and restores it).
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import * as nodeFs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { createEngine } from '../lib/engine.js'
import { createAuditLog } from '../lib/audit.js'
import { DEFERRED_CLAIM_STALE_MS, DEFERRED_EMPTY_LOCK_GRACE_MS } from '../lib/deferred.js'

const execFile = promisify(execFileCallback)

/** Shared per-file temp root. */
let TMP
let caseId = 0
/** Extra temp roots created outside `TMP` by individual tests. */
const EXTRA_TEMP_DIRS = []

before(async () => {
  TMP = await fsp.realpath(await fsp.mkdtemp(os.tmpdir() + '/dsh-cleanup-test-engine-'))
})

after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true })
  await Promise.all(EXTRA_TEMP_DIRS.map((dir) => fsp.rm(dir, { recursive: true, force: true })))
})

// #region fixtures and helpers ----------------------------------------------------------------

/** A controllable clock: `now()` is a number, `advance`/`set` move it. */
function makeClock(start = 1_000_000) {
  let value = start
  return {
    now: () => value,
    advance(ms) {
      value += ms
      return value
    },
    set(next) {
      value = next
      return value
    },
  }
}

/** @returns {Promise<boolean>} whether a path exists (any type). */
async function exists(target) {
  try {
    await fsp.lstat(target)
    return true
  } catch {
    return false
  }
}

/** Fail unless `target` is gone. */
async function assertGone(target, label = target) {
  assert.equal(await exists(target), false, `expected ${label} to be gone`)
}

/** Fail unless `target` exists. */
async function assertExists(target, label = target) {
  assert.equal(await exists(target), true, `expected ${label} to exist`)
}

/** Collect and parse every trash entry under the world's trash root. */
async function trashEntries(world) {
  let names
  try {
    names = await fsp.readdir(world.trashRoot)
  } catch {
    return []
  }
  const entries = []
  for (const name of names) {
    const entryDir = path.join(world.trashRoot, name)
    const entry = { entryDir, entryId: name }
    try {
      entry.meta = JSON.parse(await fsp.readFile(path.join(entryDir, 'meta.json'), 'utf8'))
    } catch {
      entry.meta = null
    }
    entries.push(entry)
  }
  entries.sort((left, right) => String(left.entryId).localeCompare(String(right.entryId)))
  return entries
}

/** Deep-walk a value and fail on anything that is not pure JSON. */
function assertPureJson(value, at = '$') {
  if (value === undefined) assert.fail(`${at} is undefined`)
  if (value instanceof Date) assert.fail(`${at} is a Date`)
  if (typeof value === 'function') assert.fail(`${at} is a function`)
  if (typeof value === 'number') assert.ok(Number.isFinite(value), `${at} is not a finite number`)
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertPureJson(entry, `${at}[${index}]`))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) assertPureJson(value[key], `${at}.${key}`)
  }
}

const WORKSPACE_ITEM_KEYS = ['bytes', 'dirs', 'files', 'id', 'kind', 'path', 'title', 'truncated']
const SESSION_ITEM_KEYS = ['bytes', 'bytesSource', 'files', 'id', 'isDescendant', 'kind', 'parentSessionId', 'path', 'title', 'workspaceId']

test('trash capacity accounts for files beyond the snapshot log while keeping previews cheap', async () => {
  const world = await makeWorld({
    sessions: [{ id: 'with-generations', content: 'abc', sizeBytes: 3 }],
    config: { trashMaxBytes: 20 },
  })
  const engine = world.engine({ config: { trashMaxBytes: 20 } })
  const dir = world.dirOfSession('with-generations')
  await fsp.writeFile(path.join(dir, 'prior.jsonl'), 'x'.repeat(50))
  const reviewed = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'with-generations' }] }))
  assert.equal(reviewed.items[0].bytesSource, 'snapshot')
  assert.equal(reviewed.items[0].bytes, 3)
  const executed = await engine.execute({ planId: reviewed.planId })
  assert.equal(executed.result.totals.bytes, 53)
  const listed = await engine.trashList()
  assert.equal(listed.entries[0].bytes, 53)
  assert.equal(listed.entries[0].files, 2)
  assert.equal((await engine.inventory()).trash.overCapacity, true)
})
const PLAN_KEYS = [
  'allowPermanentDeletion',
  'blockers',
  'confirmation',
  'createdAt',
  'expiresAt',
  'items',
  'mode',
  'planId',
  'targets',
  'totals',
  'warnings',
]
const TARGET_KEYS = ['id', 'kind', 'path', 'title']
const TOTALS_KEYS = ['bytes', 'dirs', 'files', 'sessions', 'workspaces']
const MESSAGE_KEYS = ['code', 'message', 'sessionId', 'workspaceId']
const RESULT_ITEM_KEYS = ['bytes', 'entryId', 'error', 'id', 'kind', 'movedTo', 'status']
const RESULT_TOTALS_KEYS = ['bytes', 'deleted', 'failed', 'trashed']
const TRASH_ENTRY_KEYS = ['bytes', 'dirs', 'files', 'id', 'kind', 'movedAt', 'origin', 'originalPath', 'parentSessionId', 'restorable', 'restorableCode', 'title']

/** Assert a plan envelope is ok and return the plan. */
function planOf(response, label = 'plan') {
  assert.equal(response.ok, true, `${label} should be ok: ${JSON.stringify(response)}`)
  return response.plan
}

/** Assert an engine envelope is a domain failure with `code`. */
function assertFail(response, code, label = '') {
  assert.equal(response.ok, false, `${label} should fail: ${JSON.stringify(response)}`)
  assert.equal(response.error?.code, code, `${label} code: ${JSON.stringify(response)}`)
  return response.error
}

/**
 * Empty the trash through the reviewed two-step protocol (preview, then execute the frozen plan).
 * @param {object} engine - cleanup engine.
 * @returns {Promise<object>} the execution envelope.
 */
async function purgeAll(engine) {
  const preview = await engine.trashPurge({ all: true, preview: true })
  assert.equal(preview.ok, true, `purge preview: ${JSON.stringify(preview)}`)
  const executed = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
  assert.equal(executed.ok, true, `purge execution: ${JSON.stringify(executed)}`)
  return executed
}

/**
 * Create one isolated case world under the per-file temp root.
 *
 * Workspaces and sessions are materialized on disk (unless disabled) and their registry/persistence
 * snapshots are exposed through fakes so the engine can run without any Harness package.
 */
async function makeWorld(spec = {}) {
  const root = path.join(TMP, `case-${++caseId}`)
  await fsp.mkdir(root, { recursive: true })
  const trashRoot = spec.trashRoot ?? path.join(root, 'trash')
  // Every engine gets its own deferred-deletion queue inside the case root, so no test (and no
  // start-up hook) can read or write the real $DSH_HOME/cleanup/deferred.json.
  const deferredFile = spec.deferredFile ?? path.join(root, 'cleanup', 'deferred.json')
  /** @type {Map<string, object>} */
  const entities = new Map()
  /** @type {Map<string, string>} */
  const workspaceDirs = new Map()
  /** @type {object[]} */
  const workspaceSpecs = []
  const workspaceFormat = spec.workspaceFormat === 'env' ? 'env' : 'path'

  for (const workspace of spec.workspaces ?? []) {
    const dir = workspace.dir ?? path.join(root, 'workspaces', workspace.id)
    const extraDirs = Array.isArray(workspace.extraDirs)
      ? workspace.extraDirs.filter((entry) => typeof entry === 'string' && entry !== '')
      : []
    if (workspace.create !== false) {
      await fsp.mkdir(dir, { recursive: true })
      for (const [relative, content] of Object.entries(workspace.files ?? {})) {
        const filePath = path.join(dir, relative)
        await fsp.mkdir(path.dirname(filePath), { recursive: true })
        await fsp.writeFile(filePath, content)
      }
      if (workspace.git === true) await fsp.mkdir(path.join(dir, '.git'), { recursive: true })
      for (const extraDir of extraDirs) await fsp.mkdir(extraDir, { recursive: true })
    }
    workspaceSpecs.push({
      id: workspace.id,
      path: workspace.registryPath ?? dir,
      extraPaths: extraDirs,
      envId: workspaceFormat === 'env' ? `env-${workspace.id}` : null,
      title: workspace.title ?? workspace.id,
      sessionIds: workspace.sessionIds ?? [],
    })
    workspaceDirs.set(workspace.id, dir)
  }

  /** @type {Map<string, object>} */
  const environments = new Map()
  for (const workspace of workspaceSpecs) {
    if (workspaceFormat !== 'env') continue
    environments.set(workspace.envId, {
      id: workspace.envId,
      resources: [
        { kind: 'dir', path: workspace.path },
        ...workspace.extraPaths.map((extraPath) => ({ kind: 'dir', path: extraPath })),
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  }

  /** @type {Map<string, object>} */
  const snapshots = new Map()
  /** @type {Map<string, string>} */
  const sessionDirs = new Map()
  for (const session of spec.sessions ?? []) {
    const project = session.project ?? '--test-project--'
    const dir = session.dir ?? path.join(root, 'sessions', project, session.id)
    /** @type {{ path: string } | undefined} */
    let location
    if (session.unborn !== true) {
      if (session.materialize !== false) {
        await fsp.mkdir(dir, { recursive: true })
        await fsp.writeFile(path.join(dir, session.fileName ?? 'log.jsonl'), session.content ?? 'x\n')
      }
      location = { path: session.locationPath ?? path.join(dir, session.fileName ?? 'log.jsonl') }
    }
    const header = { id: session.id, createdAt: session.createdAt ?? 1000 }
    if ('cwd' in session) header.cwd = session.cwd
    if ('origin' in session) header.origin = session.origin
    if ('parentSession' in session) header.parentSession = session.parentSession
    if (session.isSeeded === true) header.isSeeded = true
    const snapshot = { header }
    if (location !== undefined) snapshot.location = location
    // The shipped JSONL backend's lightweight snapshot shape: an opaque `revision` (and usually
    // `sizeBytes`) but no `eventCount`; both shapes must drive the usage cache identity.
    if ('revision' in session) snapshot.revision = session.revision
    if ('formatStatus' in session) snapshot.formatStatus = session.formatStatus
    if ('eventCount' in session) snapshot.eventCount = session.eventCount
    if ('sizeBytes' in session) snapshot.sizeBytes = session.sizeBytes
    snapshots.set(session.id, snapshot)
    sessionDirs.set(session.id, dir)
  }

  /**
   * The shipped Workspace entity surface a trash restore uses: ordered `sessionIds`, member
   * attach, and DOM-like session reordering. The DSH 0.3 fake validates the session's stored
   * header cwd and the log's presence; the DSH 0.4 fake attaches any existing session and checks
   * only the log's presence, matching the environment-era membership rule.
   * @param {{ id: string, path: string, title: string, sessionIds: string[], envId?: string | null }} record - entity row.
   * @returns {object}
   */
  function makeWorkspaceEntity(record) {
    const entity = {
      id: record.id,
      ...(workspaceFormat === 'env' ? { defaultEnvironmentId: record.envId } : { path: record.path }),
      title: record.title,
      sessionIds: [...record.sessionIds],
      async attachSession(sessionId) {
        registryCalls.push(['attachSession', record.id, sessionId])
        const snapshot = snapshots.get(sessionId)
        if (snapshot === undefined) throw new Error(`unknown session '${sessionId}'`)
        if (workspaceFormat !== 'env') {
          const cwd = snapshot.header?.cwd
          if (typeof cwd !== 'string') throw new Error(`session '${sessionId}' carries no cwd`)
          if (path.resolve(cwd) !== path.resolve(record.path)) {
            throw new Error(`session '${sessionId}' cwd resolves to '${cwd}'`)
          }
        }
        const locationPath = snapshot.location?.path
        if (typeof locationPath === 'string') {
          try {
            await fsp.access(locationPath)
          } catch {
            throw new Error(`session '${sessionId}' log is not stored right now`)
          }
        }
        if (!entity.sessionIds.includes(sessionId)) entity.sessionIds.unshift(sessionId)
      },
      async insertSessionBefore(sessionId, beforeSessionId) {
        registryCalls.push(['insertSessionBefore', record.id, sessionId, beforeSessionId ?? null])
        if (!entity.sessionIds.includes(sessionId)) throw new Error(`session '${sessionId}' is not accounted`)
        if (beforeSessionId !== undefined && !entity.sessionIds.includes(beforeSessionId)) {
          throw new Error(`anchor session '${beforeSessionId}' is not accounted`)
        }
        if (beforeSessionId === sessionId) return
        const without = entity.sessionIds.filter((id) => id !== sessionId)
        const at = beforeSessionId === undefined ? without.length : without.indexOf(beforeSessionId)
        without.splice(at, 0, sessionId)
        entity.sessionIds.splice(0, entity.sessionIds.length, ...without)
      },
    }
    return entity
  }

  for (const workspace of workspaceSpecs) entities.set(workspace.id, makeWorkspaceEntity(workspace))

  /** @type {Map<string, object>} */
  const liveStore = new Map()
  for (const id of spec.live ?? []) liveStore.set(id, { id })
  /** @type {Map<string, object>} */
  const agentStore = new Map()
  for (const id of spec.running ?? []) agentStore.set(id, { status: 'running' })
  for (const id of spec.idleAgents ?? []) agentStore.set(id, { status: 'idle' })

  /** @type {unknown[][]} */
  const registryCalls = []
  const workspaceMainPath = (entity) => workspaceFormat === 'env'
    ? environments.get(entity?.defaultEnvironmentId)?.resources?.[0]?.path
    : entity?.path
  /** Rebuild the registry order while keeping the same Map instance (tests hold a reference). */
  const rebuildEntityOrder = (order) => {
    const rows = order.map((id) => [id, entities.get(id)])
    entities.clear()
    for (const [id, entity] of rows) entities.set(id, entity)
  }
  let restoredWorkspaceSeq = 0
  const registry = {
    list: () => [...entities.values()],
    get: (id) => entities.get(id),
    delete: async (id) => {
      registryCalls.push(['delete', id])
      const entity = entities.get(id)
      if (entity?.defaultEnvironmentId !== undefined) environments.delete(entity.defaultEnvironmentId)
      entities.delete(id)
    },
    create: async (workspacePath, title) => {
      registryCalls.push(['create', workspacePath, title ?? null])
      for (const entity of entities.values()) {
        const existingMain = workspaceMainPath(entity)
        if (typeof existingMain === 'string' && path.resolve(existingMain) === path.resolve(workspacePath)) return entity
      }
      restoredWorkspaceSeq += 1
      const id = `restored-ws-${restoredWorkspaceSeq}`
      let envId = null
      if (workspaceFormat === 'env') {
        envId = `env-${id}`
        environments.set(envId, {
          id: envId,
          resources: [{ kind: 'dir', path: workspacePath }],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        })
      }
      const entity = makeWorkspaceEntity({
        id,
        title: title ?? path.basename(workspacePath),
        path: workspacePath,
        sessionIds: [],
        envId,
      })
      // The live registry prepends a newly created workspace to the durable order.
      const existingOrder = [...entities.keys()]
      entities.set(id, entity)
      rebuildEntityOrder([id, ...existingOrder])
      return entity
    },
    insertBefore: async (id, beforeId) => {
      registryCalls.push(['insertBefore', id, beforeId ?? null])
      if (!entities.has(id)) throw new Error(`unknown workspace '${id}'`)
      if (beforeId !== undefined && !entities.has(beforeId)) throw new Error(`unknown workspace '${beforeId}'`)
      if (beforeId === id) return [...entities.keys()]
      const order = [...entities.keys()].filter((candidate) => candidate !== id)
      const at = beforeId === undefined ? order.length : order.indexOf(beforeId)
      order.splice(at, 0, id)
      rebuildEntityOrder(order)
      return order
    },
    unpinSession: async (id) => {
      registryCalls.push(['unpin', id])
    },
    pinSession: async (id) => {
      registryCalls.push(['pin', id])
    },
    unarchiveSession: async (id) => {
      registryCalls.push(['unarchive', id])
    },
    archiveSession: async (id) => {
      registryCalls.push(['archive', id])
    },
    archivedSessionIds: [...(spec.archived ?? [])],
    pinnedSessionIds: [...(spec.pinned ?? [])],
  }
  if (workspaceFormat === 'env') {
    const requireEnvironment = (id) => {
      const environment = environments.get(id)
      if (environment === undefined) throw new Error(`unknown environment '${id}'`)
      return environment
    }
    registry.environments = {
      get: (id) => environments.get(id),
      require: requireEnvironment,
      mainDirectory: (id) => {
        const environment = requireEnvironment(id)
        const main = Array.isArray(environment.resources) ? environment.resources[0] : undefined
        if (main === undefined || main.kind !== 'dir' || typeof main.path !== 'string') {
          throw new Error(`environment '${id}' has no main directory`)
        }
        return main.path
      },
      setResources: async (id, resources) => {
        const environment = requireEnvironment(id)
        environment.resources = resources.map((resource) => ({ ...resource }))
        environment.updatedAt = '2026-01-01T00:00:00.000Z'
        return environment
      },
      unavailable: async () => [],
    }
  }
  const persistence = {
    list: async () => [...snapshots.values()],
    stat: async (id) => snapshots.get(id),
  }

  const stateDir = path.dirname(deferredFile)
  const world = {
    root,
    trashRoot,
    deferredFile,
    stateDir,
    settingsFile: path.join(stateDir, 'settings.json'),
    auditFile: path.join(stateDir, 'audit.jsonl'),
    entities,
    environments,
    workspaceFormat,
    workspaceDirs,
    snapshots,
    sessionDirs,
    liveStore,
    agentStore,
    registry,
    persistence,
    registryCalls,
    clock: makeClock(spec.startClock ?? 1_000_000),
    entity(id) {
      return entities.get(id)
    },
    setWorkspaceMainPath(id, newPath) {
      const entity = entities.get(id)
      if (workspaceFormat === 'env' && entity?.defaultEnvironmentId !== undefined) {
        const environment = environments.get(entity.defaultEnvironmentId)
        if (environment !== undefined) {
          environment.resources[0] = { kind: 'dir', path: newPath }
          environment.updatedAt = '2026-01-01T00:00:00.000Z'
        }
        return
      }
      if (entity !== undefined) entity.path = newPath
    },
    snapshot(id) {
      return snapshots.get(id)
    },
    dirOf(id) {
      return workspaceDirs.get(id)
    },
    dirOfSession(id) {
      return sessionDirs.get(id)
    },
    /** Build an engine bound to this world; every dep can be overridden. */
    engine(options = {}) {
      const config = { trashRoot, deferredFile, ...(options.config ?? {}) }
      const deps = {
        workspaceRegistry: options.workspaceRegistry ?? registry,
        sessionPersistence: options.sessionPersistence ?? persistence,
        // `baseConfig` is the loader-row config (Settings "defaults"); without overrides it is the
        // effective config, and tests may pass a different one.
        baseConfig: options.baseConfig ?? config,
        config,
        now: options.now ?? world.clock.now,
      }
      const sessions = 'sessions' in options ? options.sessions : { get: (id) => liveStore.get(id) }
      const agents = 'agents' in options ? options.agents : { get: (id) => agentStore.get(id) }
      if (sessions !== null) deps.sessions = sessions
      if (agents !== null) deps.agents = agents
      if (options.fsOps !== undefined) deps.fsOps = options.fsOps
      if (options.liveSessionCloser !== undefined) deps.liveSessionCloser = options.liveSessionCloser
      // 0.6.0 optional seams (SPEC §3, §4.10, §4.11, §5.5): each is absent by default so the
      // capability flags start false and no test can launch a real file manager.
      for (const name of ['sessionQuery', 'projectionCache', 'emitSessionRemoved', 'platform', 'openDirectory', 'workingDirectory']) {
        if (options[name] !== undefined) deps[name] = options[name]
      }
      return createEngine(deps)
    },
  }
  return world
}

/** Wrap the mutating fs methods so a test can observe engine ordering. */
function loggingFsOps(log) {
  const wrap = (name) => async (...args) => {
    log.push({ type: 'fs', name, from: String(args[0]), to: args[1] === undefined ? undefined : String(args[1]) })
    return nodeFs[name](...args)
  }
  return {
    rename: wrap('rename'),
    mkdir: wrap('mkdir'),
    writeFile: wrap('writeFile'),
    unlink: wrap('unlink'),
    rmdir: wrap('rmdir'),
  }
}

/** Install registry fakes that push into a shared ordering log. */
function logRegistry(world, log) {
  world.registry.delete = async (id) => {
    log.push({ type: 'registry', name: 'delete', id })
    world.entities.delete(id)
  }
  world.registry.unpinSession = async (id) => {
    log.push({ type: 'registry', name: 'unpin', id })
  }
  world.registry.unarchiveSession = async (id) => {
    log.push({ type: 'registry', name: 'unarchive', id })
  }
}

// #endregion

// #region inventory (SPEC §4.1) ---------------------------------------------------------------

describe('inventory', () => {
  test('returns the SPEC §4.1 shape with workspace and session rows', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['s1'], git: true }],
      sessions: [
        { id: 's1', cwd: undefined, eventCount: 7, sizeBytes: 123 },
        { id: 's2', cwd: '/somewhere', origin: 'subagent', parentSession: 's1' },
      ],
    })
    world.snapshot('s1').header.cwd = world.dirOf('ws1')
    world.snapshot('s1').header.createdAt = 1730000000000
    world.registry.archivedSessionIds = ['s2']
    world.registry.pinnedSessionIds = ['s1']
    const engine = world.engine()

    const response = await engine.inventory()
    assert.equal(response.ok, true)
    assertPureJson(response)
    assert.deepEqual(Object.keys(response).sort(), [
      'audit',
      'capabilities',
      'deferred',
      'dshHome',
      'generatedAt',
      'ok',
      'sessionListCap',
      'sessions',
      'trash',
      'truncated',
      'workspaces',
    ])
    assert.equal(response.generatedAt, world.clock.now())
    assert.equal(typeof response.dshHome, 'string')
    assert.ok(path.isAbsolute(response.dshHome))
    // SPEC §3/§4.1: the three capability flags are plain booleans; without the optional seams only
    // the platform fact can be true.
    assert.deepEqual(response.capabilities, {
      usage: false,
      projectionCache: false,
      openPath: ['darwin', 'win32', 'linux'].includes(process.platform),
    })
    assert.deepEqual(response.trash, {
      root: world.trashRoot,
      entries: 0,
      bytes: 0,
      oldestMovedAt: null,
      overRetention: false,
      overCapacity: false,
      suggestedEntryIds: [],
    })
    assert.deepEqual(response.deferred, { count: 0, retained: 0, lastRun: null })
    assert.deepEqual(response.audit, {
      enabled: true, healthy: true, writeFailures: 0, lastWriteAt: null,
      lastError: null, lastRotationError: null, lastStartup: null, recent: [],
      // 0.6.6: the page reads the block; the flat fields stay for older clients.
      health: { healthy: true, writeFailures: 0, lastWriteAt: null, lastError: null, lastRotationError: null },
    })
    assert.equal(response.truncated, false)
    // SPEC §4.1: the cap is on the wire so consumers never hardcode it.
    assert.equal(response.sessionListCap, 2000)
    // SPEC §4.1/§4.7: the overview carries counts and the previous start-up results, not entries.
    assert.deepEqual(response.deferred.entries, undefined)
    assert.equal(response.deferred.retained, 0)

    const [workspace] = response.workspaces
    assert.deepEqual(Object.keys(workspace).sort(), [
      'blockerCodes',
      'deletable',
      'extraPaths',
      'hasGit',
      'id',
      'liveSessions',
      'path',
      'sessionCount',
      'sessionsInside',
      'state',
      'stateCode',
      'title',
    ])
    assert.equal(workspace.id, 'ws1')
    assert.equal(workspace.path, world.dirOf('ws1'))
    assert.deepEqual(workspace.extraPaths, [])
    assert.equal(workspace.title, 'proj')
    assert.equal(workspace.state, 'ok')
    assert.equal(workspace.stateCode, null)
    assert.equal(workspace.sessionCount, 1)
    assert.equal(workspace.hasGit, true)
    assert.equal(workspace.deletable, true)
    assert.deepEqual(workspace.blockerCodes, [])

    const byId = new Map(response.sessions.map((row) => [row.id, row]))
    assert.equal(byId.size, 2)
    assert.deepEqual(Object.keys(byId.get('s1')).sort(), [
      'archived',
      'blockerCodes',
      'bytesSource',
      'createdAt',
      'cwd',
      'deletable',
      'eventCount',
      'id',
      'live',
      'origin',
      'parentSessionId',
      'pinned',
      'running',
      'sizeBytes',
      'workspaceId',
    ])
    assert.equal(byId.get('s1').workspaceId, 'ws1')
    assert.equal(byId.get('s1').cwd, world.dirOf('ws1'))
    assert.equal(byId.get('s1').createdAt, 1730000000000)
    assert.equal(byId.get('s1').eventCount, 7)
    assert.equal(byId.get('s1').sizeBytes, 123)
    assert.equal(byId.get('s1').origin, null)
    assert.equal(byId.get('s1').parentSessionId, null)
    assert.equal(byId.get('s1').live, false)
    assert.equal(byId.get('s1').running, false)
    assert.equal(byId.get('s1').archived, false)
    assert.equal(byId.get('s1').pinned, true)
    assert.equal(byId.get('s1').deletable, true)
    assert.equal(byId.get('s2').workspaceId, 'ws1', 'a subagent inherits its known ancestor workspace')
    assert.equal(byId.get('s2').origin, 'subagent')
    assert.equal(byId.get('s2').parentSessionId, 's1')
    assert.equal(byId.get('s2').archived, true)
    assert.equal(byId.get('s2').pinned, false)
  })

  test('counts only sessions whose header.cwd is at or below the workspace path', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }],
      sessions: [
        { id: 'equal', cwd: undefined },
        { id: 'inside', cwd: undefined },
        { id: 'sibling', cwd: undefined },
        { id: 'prefix', cwd: undefined },
        { id: 'no-cwd' },
      ],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('equal').header.cwd = ws
    world.snapshot('inside').header.cwd = path.join(ws, 'deep', 'dir')
    world.snapshot('sibling').header.cwd = path.join(world.root, 'other')
    world.snapshot('prefix').header.cwd = `${ws}-evil`
    const engine = world.engine()
    const response = await engine.inventory()
    assert.equal(response.workspaces[0].sessionsInside, 2)
  })

  test('reports live and running sessions and the blockers they cause', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }],
      sessions: [
        { id: 'open', cwd: undefined },
        { id: 'busy', cwd: undefined },
        { id: 'idle', cwd: undefined },
      ],
      live: ['open', 'idle'],
      running: ['busy'],
      idleAgents: ['idle'],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('open').header.cwd = ws
    world.snapshot('busy').header.cwd = ws
    world.snapshot('idle').header.cwd = '/elsewhere'
    const engine = world.engine()
    const response = await engine.inventory()
    const workspace = response.workspaces[0]
    assert.equal(workspace.deletable, false)
    assert.ok(workspace.blockerCodes.includes('WORKSPACE_HAS_LIVE_SESSIONS'))
    assert.deepEqual([...workspace.liveSessions].sort(), ['busy', 'open'])
    const byId = new Map(response.sessions.map((row) => [row.id, row]))
    assert.equal(byId.get('open').live, true)
    assert.equal(byId.get('open').running, false)
    assert.deepEqual(byId.get('open').blockerCodes, ['SESSION_LIVE'])
    assert.equal(byId.get('busy').live, true)
    assert.equal(byId.get('busy').running, true)
    assert.deepEqual(byId.get('busy').blockerCodes, ['SESSION_RUNNING'])
    assert.equal(byId.get('idle').live, true)
    assert.equal(byId.get('idle').blockerCodes[0], 'SESSION_LIVE')
    assert.equal(byId.get('idle').deletable, false)
  })

  test('marks a missing workspace as state missing and stays deletable (registration-only)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', create: false, title: 'gone' }] })
    const engine = world.engine()
    const response = await engine.inventory()
    const [workspace] = response.workspaces
    assert.equal(workspace.state, 'missing')
    assert.equal(workspace.stateCode, 'WORKSPACE_MISSING')
    assert.equal(workspace.deletable, true)
    assert.deepEqual(workspace.blockerCodes, [])
    assert.equal(workspace.sessionsInside, 0)
  })

  test('marks a symlinked workspace as unsafe and still populates the inside-session fields', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }], sessions: [{ id: 's-inside' }] })
    const link = path.join(world.root, 'link')
    await fsp.symlink(world.dirOf('ws1'), link, 'dir')
    world.entity('ws1').path = link
    world.snapshot('s-inside').header.cwd = link
    const engine = world.engine()
    const response = await engine.inventory()
    const [workspace] = response.workspaces
    assert.equal(workspace.state, 'unsafe')
    assert.equal(workspace.stateCode, 'WORKSPACE_SYMLINK')
    assert.equal(workspace.sessionsInside, 1)
    assert.deepEqual(workspace.liveSessions, [])
    assert.equal(workspace.deletable, false)
    assert.deepEqual(workspace.blockerCodes, ['WORKSPACE_SYMLINK'])
  })

  test('reports a session whose stored log is not in a session layout as not deletable', async () => {
    // `stat` resolves it, but the location is not a recognized JSONL session directory.
    const weirdRoot = path.join(TMP, 'weird-layout')
    await fsp.mkdir(weirdRoot, { recursive: true })
    await fsp.writeFile(path.join(weirdRoot, 'log.jsonl'), 'x\n')
    const world = await makeWorld({
      sessions: [{ id: 'weird', dir: weirdRoot, locationPath: path.join(weirdRoot, 'log.jsonl'), materialize: false }],
    })
    const engine = world.engine()
    const response = await engine.inventory()
    const row = response.sessions[0]
    assert.equal(row.id, 'weird')
    assert.equal(row.deletable, false)
    assert.deepEqual(row.blockerCodes, ['SESSION_NOT_DELETABLE'])
  })

  test('marks a persisted backend without an artifact path as blocked with an unknown size', async () => {
    const world = await makeWorld({
      sessions: [
        { id: 'sqlite', unborn: true, formatStatus: 'current', eventCount: 7 },
        { id: 'pending', unborn: true },
      ],
    })
    const response = await world.engine().inventory()
    const byId = new Map(response.sessions.map((row) => [row.id, row]))
    const sqlite = byId.get('sqlite')
    assert.equal(sqlite.deletable, false)
    assert.deepEqual(sqlite.blockerCodes, ['SESSION_NOT_DELETABLE'])
    assert.equal(sqlite.sizeBytes, null)
    assert.equal(sqlite.bytesSource, 'none')
    // A truly never-materialized JSONL row is not blocked by the same rule.
    const pending = byId.get('pending')
    assert.equal(pending.deletable, true)
    assert.deepEqual(pending.blockerCodes, [])
    assert.equal(pending.bytesSource, 'none')
  })

  test('projects an unregistered subagent into its nearest explicit ancestor workspace', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws1', sessionIds: ['root'] },
        { id: 'ws2', sessionIds: ['adopted'] },
      ],
      sessions: [
        { id: 'root', createdAt: 1000 },
        { id: 'child', createdAt: 1100, origin: 'subagent', parentSession: 'root' },
        { id: 'adopted', createdAt: 1200, origin: 'subagent', parentSession: 'root' },
        { id: 'side', createdAt: 1300, origin: 'side', parentSession: 'root' },
      ],
    })
    const response = await world.engine().inventory()
    const byId = new Map(response.sessions.map((row) => [row.id, row]))
    assert.equal(byId.get('child').workspaceId, 'ws1')
    assert.equal(byId.get('adopted').workspaceId, 'ws2', 'explicit membership wins over the ancestor')
    assert.equal(byId.get('side').workspaceId, null)
  })

  test('truncates the session list at 2000 and reports it', async () => {
    const sessions = []
    for (let index = 0; index < 2001; index += 1) sessions.push({ id: `s${String(index).padStart(4, '0')}`, unborn: true })
    const world = await makeWorld({ sessions })
    const engine = world.engine()
    const response = await engine.inventory()
    assert.equal(response.sessions.length, 2000)
    assert.equal(response.truncated, true)
    assert.equal(response.sessionListCap, 2000)
  })

  test('summarizes the trash root entries and bytes', async () => {
    const world = await makeWorld({})
    await fsp.mkdir(path.join(world.trashRoot, 'entry-a'), { recursive: true })
    await fsp.writeFile(
      path.join(world.trashRoot, 'entry-a', 'meta.json'),
      `${JSON.stringify({ version: 1, kind: 'session', title: 't', originalPath: path.join(world.root, 'gone'), movedAt: 5, bytes: 7, files: 1, dirs: 0 })}\n`,
    )
    await fsp.mkdir(path.join(world.trashRoot, 'entry-b'), { recursive: true })
    // entry-b is an owned but unreadable entry (marker without metadata): still listed and counted.
    await fsp.writeFile(path.join(world.trashRoot, 'entry-b', '.dsh-cleanup-entry'), '{}\n')
    const engine = world.engine()
    const response = await engine.inventory()
    assert.deepEqual(response.trash, {
      root: world.trashRoot,
      entries: 2,
      bytes: 7,
      // entry-a carries an explicit movedAt; entry-b falls back to its directory mtime (newer).
      oldestMovedAt: 5,
      overRetention: false,
      overCapacity: false,
      suggestedEntryIds: [],
      // entry-b has no readable meta, so its 0 bytes make the total a lower bound.
      bytesComplete: false,
    })
  })

  test('keeps the informational inside/live fields for a missing workspace, but its plan is registration-only', async () => {
    // SPEC §4.1 defines both fields as pure path facts with no existence qualifier; the scan runs
    // before the ENOENT early return. A missing directory deletes nothing, so a live session whose
    // cwd is inside it is reported but is not a blocker.
    const missing = path.join(TMP, 'missing-workspace-r10')
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', create: false, dir: missing }],
      sessions: [{ id: 's-inside', cwd: missing }, { id: 's-live', cwd: missing }],
      live: ['s-live'],
    })
    const engine = world.engine()
    const inventory = await engine.inventory()
    const workspace = inventory.workspaces[0]
    assert.equal(workspace.state, 'missing')
    assert.equal(workspace.stateCode, 'WORKSPACE_MISSING')
    assert.equal(workspace.sessionsInside, 2)
    assert.deepEqual(workspace.liveSessions, ['s-live'])
    assert.deepEqual(workspace.blockerCodes, [])
    assert.equal(workspace.deletable, true)
    // SPEC §5.3: a missing directory short-circuits §5.3, so `includeSessions` sweeps no
    // stored sessions and the plan really is registration-only.
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.items, [
      { kind: 'workspace-dir', id: 'ws1', title: 'ws1', path: missing, bytes: 0, files: 0, dirs: 0, truncated: false },
    ])
    assert.deepEqual(plan.totals, { workspaces: 1, sessions: 0, files: 0, dirs: 0, bytes: 0 })
    assert.deepEqual(plan.blockers, [])
    assert.deepEqual(plan.warnings.map((entry) => entry.code), ['WORKSPACE_MISSING'])
  })

  test('returns IO_ERROR when the workspace registry cannot list', async () => {
    const world = await makeWorld({})
    const engine = world.engine({
      workspaceRegistry: {
        list: () => {
          throw new Error('registry down')
        },
        get: () => undefined,
        delete: async () => { },
        unpinSession: async () => { },
        unarchiveSession: async () => { },
      },
    })
    const response = await engine.inventory()
    assertFail(response, 'IO_ERROR')
  })

  test('returns IO_ERROR when stored sessions cannot be listed', async () => {
    const world = await makeWorld({})
    const engine = world.engine({
      sessionPersistence: {
        list: async () => {
          throw new Error('storage down')
        },
        stat: async () => undefined,
      },
    })
    const response = await engine.inventory()
    assertFail(response, 'IO_ERROR')
  })

  test('reports the three capability flags from the optional seams (SPEC §3)', async () => {
    const world = await makeWorld({})
    // usage: the sessionQuery seam resolves and exposes readSession.
    const withUsage = await world.engine({ sessionQuery: { readSession: async () => null } }).inventory()
    assert.deepEqual(withUsage.capabilities, {
      usage: true,
      projectionCache: false,
      openPath: ['darwin', 'win32', 'linux'].includes(process.platform),
    })
    const withoutReadSession = await world.engine({ sessionQuery: {} }).inventory()
    assert.equal(withoutReadSession.capabilities.usage, false, 'a seam without readSession is not a usage capability')
    const throwingUsage = await world.engine({
      sessionQuery: {
        get readSession() {
          throw new Error('service wedged')
        },
      },
    }).inventory()
    assert.equal(throwingUsage.capabilities.usage, false, 'a throwing capability probe degrades, never fails inventory')

    // projectionCache: the seam reports availability itself.
    const withCache = await world.engine({ projectionCache: { available: () => true, drop: async () => true } }).inventory()
    assert.equal(withCache.capabilities.projectionCache, true)
    const withoutCache = await world.engine({ projectionCache: { available: () => false, drop: async () => true } }).inventory()
    assert.equal(withoutCache.capabilities.projectionCache, false)
    const throwingCache = await world.engine({
      projectionCache: {
        available() {
          throw new Error('domain closed')
        },
        drop: async () => false,
      },
    }).inventory()
    assert.equal(throwingCache.capabilities.projectionCache, false, 'a closed domain is a missing capability, not an error')

    // openPath is a platform fact, so the seam is the injectable platform.
    for (const platform of ['darwin', 'win32', 'linux']) {
      assert.equal((await world.engine({ platform }).inventory()).capabilities.openPath, true, platform)
    }
    for (const platform of ['freebsd', 'aix', 'sunos']) {
      assert.equal((await world.engine({ platform }).inventory()).capabilities.openPath, false, platform)
    }
    // The response is still pure JSON: plain booleans, no wrappers.
    const capabilities = (await world.engine({ platform: 'freebsd' }).inventory()).capabilities
    assert.deepEqual(Object.keys(capabilities).sort(), ['openPath', 'projectionCache', 'usage'])
    for (const value of Object.values(capabilities)) assert.equal(typeof value, 'boolean')
  })
})

// #endregion

// #region measure (SPEC §4.2) -----------------------------------------------------------------

describe('measure', () => {
  test('a cancelled measure answers CANCELLED before walking anything', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const response = await engine.measure({ workspaceIds: ['ws1'] }, { signal: { aborted: true } })
    assertFail(response, 'CANCELLED')
  })

  test('measures workspaces and sessions with bounded walks', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'abc', 'sub/b.txt': 'defg' } }],
      sessions: [{ id: 's1' }],
    })
    const engine = world.engine()
    const response = await engine.measure({ workspaceIds: ['ws1'], sessionIds: ['s1'] })
    assert.equal(response.ok, true)
    assertPureJson(response)
    const workspace = response.workspaces.ws1
    assert.deepEqual(Object.keys(workspace).sort(), ['bytes', 'dirs', 'files', 'newestMtime', 'truncated'])
    assert.equal(workspace.bytes, 7)
    assert.equal(workspace.files, 2)
    assert.equal(workspace.dirs, 1)
    assert.ok(workspace.newestMtime > 0)
    assert.equal(workspace.truncated, false)
    assert.deepEqual(response.sessions.s1, { bytes: 2, files: 1, bytesSource: 'walk' })
  })

  test('reports a missing workspace with the exact missing shape from SPEC §4.2', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', create: false }] })
    const engine = world.engine()
    const response = await engine.measure({ workspaceIds: ['ws1'] })
    assert.deepEqual(response.workspaces.ws1, { bytes: 0, files: 0, dirs: 0, truncated: false, missing: true })
  })

  test('omits unknown ids and a session without a location reports zeroes', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', unborn: true }] })
    const engine = world.engine()
    const response = await engine.measure({ workspaceIds: ['nope'], sessionIds: ['s1', 'nope'] })
    assert.deepEqual(response.workspaces, {})
    assert.deepEqual(response.sessions, { s1: { bytes: 0, files: 0 } })
  })

  test('a persisted backend without an artifact path is unknown capacity, not an empty session', async () => {
    const world = await makeWorld({
      sessions: [
        { id: 'jsonl' },
        // SQLite snapshot shape: backend metadata but no location/sizeBytes.
        { id: 'sqlite', unborn: true, formatStatus: 'current', eventCount: 4 },
        // Truly unmaterialized legacy JSONL keeps the old zeroes.
        { id: 'pending', unborn: true },
        // A JSONL location whose artifact is already gone is a missing measurement, not zero bytes.
        { id: 'gone', materialize: false },
      ],
    })
    const engine = world.engine()
    const response = await engine.measure({ sessionIds: ['jsonl', 'sqlite', 'pending', 'gone'] })
    assert.equal(response.ok, true)
    assertPureJson(response)
    assert.deepEqual(response.sessions.jsonl, { bytes: 2, files: 1, bytesSource: 'walk' })
    assert.deepEqual(response.sessions.sqlite, { bytes: null, files: 0, bytesSource: 'none', unknown: true })
    assert.deepEqual(response.sessions.pending, { bytes: 0, files: 0 })
    assert.deepEqual(response.sessions.gone, { bytes: 0, files: 0, bytesSource: 'walk', missing: true })
  })

  test('a session walk that hits the scan budget reports truncated (a size lower bound)', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'abc' }] })
    await fsp.writeFile(path.join(world.dirOfSession('s1'), 'extra.bin'), '12345')
    const engine = world.engine({ config: { maxScanEntries: 1 } })
    const response = await engine.measure({ sessionIds: ['s1'] })
    assert.equal(response.sessions.s1.truncated, true)
    assert.equal(response.sessions.s1.bytesSource, 'walk')
  })

  test('an unreadable subtree makes a measurement a lower bound instead of silently complete', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'abc' } }],
      sessions: [{ id: 's1', content: 'x' }],
    })
    await fsp.mkdir(path.join(world.dirOf('ws1'), 'locked'))
    const fsOps = {
      readdir: async (target, ...rest) => {
        if (path.basename(String(target)) === 'locked') {
          const error = new Error('permission denied')
          error.code = 'EACCES'
          throw error
        }
        return nodeFs.readdir(target, ...rest)
      },
    }
    const engine = world.engine({ fsOps })
    const response = await engine.measure({ workspaceIds: ['ws1'] })
    assert.equal(response.workspaces.ws1.truncated, true, 'a skipped unreadable subtree is a lower bound')
    assert.equal(response.workspaces.ws1.bytes, 3, 'the readable file is still counted')
    assert.equal(response.workspaces.ws1.missing, undefined)
  })

  test('does not follow symlinks while measuring', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'abc' } }] })
    const outside = path.join(world.root, 'outside')
    await fsp.mkdir(outside)
    await fsp.writeFile(path.join(outside, 'huge.bin'), 'x'.repeat(4096))
    await fsp.symlink(outside, path.join(world.dirOf('ws1'), 'link'), 'dir')
    const engine = world.engine()
    const response = await engine.measure({ workspaceIds: ['ws1'] })
    const workspace = response.workspaces.ws1
    assert.equal(workspace.files, 2, 'the symlink itself is counted as a leaf file')
    assert.equal(workspace.dirs, 0)
    assert.ok(workspace.bytes < 4096, 'the symlink target contents must not be counted')
  })

  test('truncates a walk that exceeds maxScanEntries and reports it', async () => {
    const files = {}
    for (let index = 0; index < 6; index += 1) files[`f${index}.txt`] = 'x'
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files }] })
    const engine = world.engine({ config: { maxScanEntries: 2 } })
    const response = await engine.measure({ workspaceIds: ['ws1'] })
    const workspace = response.workspaces.ws1
    assert.equal(workspace.truncated, true)
    assert.ok(workspace.files <= 2)
  })

  test('rejects malformed id-list requests', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    for (const body of [null, 'x', 42, [], { workspaceIds: 'ws1' }, { sessionIds: [1] }]) {
      assertFail(await engine.measure(body), 'BAD_REQUEST')
    }
  })
})

// #endregion

// #region plan: session targets (SPEC §5.1/§5.2) ----------------------------------------------

describe('plan: session targets', () => {
  test('builds a plan with the documented top-level shape', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', cwd: '/proj', eventCount: 3, sizeBytes: 99 }] })
    world.registry.list = () => [{ id: 'ws1', path: world.root, title: 'root-ws', sessionIds: ['s1'] }]
    const engine = world.engine({ config: { planTtlMs: 5000 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))

    assert.deepEqual(Object.keys(plan).sort(), PLAN_KEYS)
    assert.equal(typeof plan.planId, 'string')
    assert.ok(plan.planId.length > 0)
    assert.equal(plan.createdAt, world.clock.now())
    assert.equal(plan.expiresAt, plan.createdAt + 5000)
    assert.equal(plan.mode, 'trash')
    assert.equal(plan.allowPermanentDeletion, true)
    assert.equal(plan.confirmation, null)
    assert.deepEqual(plan.targets, [{ kind: 'session', id: 's1', title: null, path: world.dirOfSession('s1') }])
    assert.deepEqual(Object.keys(plan.targets[0]).sort(), TARGET_KEYS)
    assert.deepEqual(Object.keys(plan.totals).sort(), TOTALS_KEYS)
    // 0.6.5 (backlog 2.2): the snapshot's sizeBytes is authoritative; no directory walk.
    assert.deepEqual(plan.totals, { workspaces: 0, sessions: 1, files: 1, dirs: 0, bytes: 99 })
    assert.deepEqual(plan.warnings, [])
    assert.deepEqual(plan.blockers, [])

    const [item] = plan.items
    assert.deepEqual(Object.keys(item).sort(), SESSION_ITEM_KEYS)
    assert.deepEqual(item, {
      kind: 'session',
      id: 's1',
      workspaceId: 'ws1',
      title: null,
      path: world.dirOfSession('s1'),
      bytes: 99,
      bytesSource: 'snapshot',
      files: 1,
      parentSessionId: null,
      isDescendant: false,
    })
  })

  test('applies the SPEC §3 defaults: trash mode, 5 minute TTL, permanent allowed', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }] }))
    assert.equal(plan.mode, 'trash')
    assert.equal(plan.expiresAt - plan.createdAt, 300000)
    assert.equal(plan.allowPermanentDeletion, true)
  })

  test('includeDescendants collects the subagent closure and never ordinary forks', async () => {
    const world = await makeWorld({
      sessions: [
        { id: 'root', cwd: '/proj' },
        { id: 'child', cwd: '/x', origin: 'subagent', parentSession: 'root', createdAt: 1001 },
        { id: 'grandchild', cwd: '/x', origin: 'subagent', parentSession: 'child', createdAt: 1002 },
        { id: 'fork', cwd: '/x', isSeeded: true, createdAt: 1003 },
        { id: 'elsewhere', cwd: '/x', origin: 'subagent', parentSession: 'other-root', createdAt: 1004 },
        { id: 'ordinary', cwd: '/x', createdAt: 1005 },
      ],
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'root' }], mode: 'trash' }))
    assert.deepEqual(plan.items.map((item) => [item.id, item.isDescendant]), [
      ['root', false],
      ['child', true],
      ['grandchild', true],
    ])
    assert.equal(plan.totals.sessions, 3)
    assert.deepEqual(plan.items[1].parentSessionId, 'root')
    assert.equal(plan.items[2].parentSessionId, 'child')
    const warning = plan.warnings.find((entry) => entry.code === 'SESSION_HAS_DESCENDANTS')
    assert.ok(warning, 'expected a SESSION_HAS_DESCENDANTS warning')
    assert.equal(warning.sessionId, 'root')
    assert.match(warning.message, /2 subagent/)
    assert.deepEqual(Object.keys(warning).sort(), MESSAGE_KEYS)
  })

  test('includeDescendants: false keeps only the requested session', async () => {
    const world = await makeWorld({
      sessions: [
        { id: 'root', cwd: '/proj' },
        { id: 'child', cwd: '/x', origin: 'subagent', parentSession: 'root' },
      ],
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'root' }], mode: 'trash', includeDescendants: false }))
    assert.deepEqual(plan.items.map((item) => item.id), ['root'])
    assert.deepEqual(plan.warnings, [])
  })

  test('a session plan projects an unregistered subagent into its ancestor workspace', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['root'] }],
      sessions: [
        { id: 'root', createdAt: 1 },
        { id: 'mid', createdAt: 2, origin: 'subagent', parentSession: 'root' },
        { id: 'leaf', createdAt: 3, origin: 'subagent', parentSession: 'mid' },
      ],
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'leaf' }], mode: 'trash' }))
    assert.equal(plan.items.find((item) => item.id === 'leaf').workspaceId, 'ws1')
    // Even when descendants are not included (the plan does not otherwise need the full listing),
    // the projection still comes from the one loaded snapshot rather than a cwd guess.
    const single = planOf(
      await engine.plan({ targets: [{ kind: 'session', id: 'mid' }], mode: 'trash', includeDescendants: false }),
    )
    assert.equal(single.items.find((item) => item.id === 'mid').workspaceId, 'ws1')
  })

  test('a session with no stored location is a registration-only item', async () => {
    const world = await makeWorld({ sessions: [{ id: 'unborn', unborn: true }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'unborn' }], mode: 'trash' }))
    assert.equal(plan.items[0].path, null)
    assert.equal(plan.items[0].bytes, 0)
    assert.equal(plan.items[0].files, 0)
    assert.deepEqual(plan.totals, { workspaces: 0, sessions: 1, files: 0, dirs: 0, bytes: 0 })
  })

  test('a persisted backend without an artifact path is blocked at plan time; execute changes nothing', async () => {
    const world = await makeWorld({
      sessions: [
        { id: 'sqlite', unborn: true, formatStatus: 'current', eventCount: 5 },
        { id: 'pending', unborn: true },
      ],
    })
    const drops = []
    const engine = world.engine({
      projectionCache: {
        available: () => true,
        drop: async (id) => {
          drops.push(id)
          return true
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'sqlite' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['SESSION_NOT_DELETABLE'])
    assert.equal(plan.blockers[0].sessionId, 'sqlite')
    const [item] = plan.items
    assert.equal(item.path, null, 'no file path means no file deletion')
    assert.equal(item.bytes, 0)
    assert.equal(item.bytesSource, 'none')
    assert.equal(item.bytesUnknown, true, 'capacity is explicitly unknown, not zero bytes')
    // The blocker is re-checked at admission, so a confirmed execute refuses the whole plan before
    // touching the registry, the projection cache, the trash or the backing store.
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.deepEqual(world.registryCalls, [])
    assert.deepEqual(drops, [])
    assert.deepEqual(await trashEntries(world), [])
    assert.notEqual(world.snapshot('sqlite'), undefined)
    // Truly unmaterialized JSONL keeps the registration-only plan/execute semantics.
    const pendingPlan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'pending' }], mode: 'trash' }))
    assert.deepEqual(pendingPlan.blockers, [])
    assert.equal(pendingPlan.items[0].bytesSource, 'none')
    assert.equal('bytesUnknown' in pendingPlan.items[0], false)
    const executed = await engine.execute({ planId: pendingPlan.planId })
    assert.equal(executed.ok, true)
    assert.deepEqual(executed.result.items.map((entry) => [entry.id, entry.status]), [['pending', 'deleted']])
  })

  test('a workspace sweep leaves a persisted backend session to the SESSIONS_FROM_DIR explanation', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }],
      sessions: [{ id: 'sqlite', unborn: true, formatStatus: 'current', eventCount: 2 }],
    })
    world.snapshot('sqlite').header.cwd = world.dirOf('ws1')
    const drops = []
    const engine = world.engine({
      projectionCache: {
        available: () => true,
        drop: async (id) => {
          drops.push(id)
          return true
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [], 'the directory itself is still deletable')
    assert.deepEqual(plan.items.map((entry) => entry.kind), ['workspace-dir'])
    assert.equal(
      plan.warnings.some((entry) => entry.code === 'SESSION_NOT_DELETABLE'),
      false,
      'a swept shared-backend row is not a per-item fake blocker or warning',
    )
    const warning = plan.warnings.find((entry) => entry.code === 'SESSIONS_FROM_DIR')
    assert.ok(warning, 'the surviving stored session is still explained')
    assert.match(warning.message, /\b1\b/, 'the explanation names the session left ungrouped')
    assert.equal(drops.length, 0)
  })

  test('a workspace sweep excludes 1,001 shared-backend sessions from the real candidates and the hard cap', async () => {
    const sessions = [{ id: 'jsonl', cwd: undefined }]
    for (let index = 0; index < 1001; index += 1) {
      sessions.push({ id: `sqlite-${index}`, unborn: true, formatStatus: 'current', eventCount: 1 })
    }
    const world = await makeWorld({ workspaces: [{ id: 'ws1', sessionIds: ['jsonl'] }], sessions })
    const ws = world.dirOf('ws1')
    world.snapshot('jsonl').header.cwd = ws
    for (let index = 0; index < 1001; index += 1) {
      world.snapshot(`sqlite-${index}`).header.cwd = ws
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(
      plan.items.filter((item) => item.kind === 'session').map((item) => item.id),
      ['jsonl'],
      'only the real file-backed session is a deletion target',
    )
    assert.equal(plan.totals.sessions, 1)
    assert.equal(
      plan.warnings.some((entry) => entry.code === 'SESSION_NOT_DELETABLE'),
      false,
      'no one warning per shared-backend row',
    )
    const explanation = plan.warnings.find((entry) => entry.code === 'SESSIONS_FROM_DIR')
    assert.ok(explanation)
    assert.match(explanation.message, /\b1001\b/)
  })

  test('uses $DSH_HOME/trash/dsh-cleanup as the default trash root (SPEC §3)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const fakeHome = path.join(world.root, 'profile-home')
    const saved = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = fakeHome
      const engine = createEngine({
        workspaceRegistry: world.registry,
        sessionPersistence: world.persistence,
        now: world.clock.now,
      })
      const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
      assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
      const entries = await fsp.readdir(path.join(fakeHome, 'trash', 'dsh-cleanup'))
      assert.equal(entries.length, 1)
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })

  test('refuses an unknown session', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    assertFail(await engine.plan({ targets: [{ kind: 'session', id: 'nope' }], mode: 'trash' }), 'UNKNOWN_SESSION')
  })

  test('refuses a stored log whose directory is not the recognized session layout', async () => {
    const world = await makeWorld({ sessions: [{ id: 'bad', dir: path.join(TMP, 'elsewhere-session'), project: 'elsewhere' }] })
    // Point the location into a directory whose parent is not --…--/_no-cwd.
    const weirdDir = path.join(world.root, 'random', 'dir')
    await fsp.mkdir(weirdDir, { recursive: true })
    await fsp.writeFile(path.join(weirdDir, 'log.jsonl'), 'x\n')
    world.snapshot('bad').location = { path: path.join(weirdDir, 'log.jsonl') }
    const engine = world.engine()
    assertFail(await engine.plan({ targets: [{ kind: 'session', id: 'bad' }], mode: 'trash' }), 'IO_ERROR')
  })

  test('blocks a live session with SESSION_LIVE and keeps it in the plan', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }], live: ['s1'] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.items.map((item) => item.id), ['s1'])
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['SESSION_LIVE'])
    const [blocker] = plan.blockers
    assert.deepEqual(Object.keys(blocker).sort(), MESSAGE_KEYS)
    assert.equal(blocker.sessionId, 's1')
    assert.equal(blocker.workspaceId, null)
    assert.match(blocker.message, /another page|restart the app/)
  })

  test('reports SESSION_RUNNING (not SESSION_LIVE) for a running agent', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }], running: ['s1'] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['SESSION_RUNNING'])
  })

  test('an idle agent entry counts as live but not running', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }], idleAgents: ['s1'] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['SESSION_LIVE'])
  })

  test('degrades to "not live" when optional liveness services are absent', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine({ sessions: null, agents: null })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
  })

  test('a throwing optional liveness probe fails closed (SESSION_LIVE) at plan and at admission', async () => {
    // SPEC §5.2: only a resolved absence counts as absent. A probe that throws means "unknown", which
    // is refused as SESSION_LIVE instead of being deleted (the old fail-open behaviour).
    const throwingWorld = await makeWorld({ sessions: [{ id: 's1' }] })
    const throwing = {
      get() {
        throw new Error('agent registry offline')
      },
    }
    const planned = planOf(await throwingWorld.engine({ sessions: throwing, agents: throwing }).plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(planned.items.map((item) => item.id), ['s1'], 'the refused session stays reviewable in the plan')
    assert.deepEqual(planned.blockers.map((entry) => entry.code), ['SESSION_LIVE'])
    assert.equal(planned.blockers[0].sessionId, 's1')
    assert.match(planned.blockers[0].message, /could not be verified/)

    // The same gate runs at admission: plan while the probe answers, execute once it throws.
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    let wedged = false
    const flaky = {
      get() {
        if (wedged) throw new Error('agent registry offline')
        return undefined
      },
    }
    const engine = world.engine({ sessions: flaky, agents: flaky })
    const healthy = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(healthy.blockers, [])
    wedged = true
    const response = await engine.execute({ planId: healthy.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'SESSION_LIVE' && reason.sessionId === 's1'))
    await assertExists(world.dirOfSession('s1'), 'the session log is left intact')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('returns IO_ERROR when the stored-session list cannot be read', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine({
      sessionPersistence: {
        list: async () => {
          throw new Error('storage down')
        },
        stat: async (id) => world.snapshot(id),
      },
    })
    assertFail(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }), 'IO_ERROR')
  })
})

// #endregion

// #region plan: force-delete idle live sessions (SPEC §4.3/§5.2) -------------------------------

describe('plan: force-delete idle live sessions', () => {
  /** A persistence fake whose write claim is held by "another process". */
  function heldPersistence(world, counters = { opens: 0 }) {
    const ownershipError = new Error('session is already owned by another process')
    ownershipError.name = 'SessionAlreadyOwnedError'
    return {
      list: async () => [...world.snapshots.values()],
      stat: async (id) => world.snapshots.get(id),
      open: async () => {
        counters.opens += 1
        throw ownershipError
      },
    }
  }

  /** A live-session closer fake: removes the idle fake Agent, like disposing the real AgentHandle. */
  function closerFor(world, options = {}) {
    const calls = []
    return {
      calls,
      canClose(id) {
        const agent = world.agentStore.get(id)
        return agent !== undefined && agent.status !== 'running'
      },
      async close(id) {
        calls.push(id)
        if (options.closeFails === true) return { ok: false, code: 'IO_ERROR', message: 'simulated close failure' }
        const agent = world.agentStore.get(id)
        if (agent === undefined) return { ok: true, closed: false }
        if (agent.status === 'running') return { ok: false, code: 'SESSION_RUNNING', message: 'running' }
        world.agentStore.delete(id)
        return { ok: true, closed: true }
      },
    }
  }

  test('turns an idle SESSION_LIVE into a warning and execute removes the log now', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }], idleAgents: ['s1'] })
    const closer = closerFor(world)
    const close = closer.close
    let dirExistedAtClose = null
    closer.close = async (id) => {
      dirExistedAtClose = await exists(world.dirOfSession(id))
      return close(id)
    }
    const engine = world.engine({ liveSessionCloser: closer })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.equal(plan.force, true, 'the reviewed force flag travels on the plan')
    assert.deepEqual(plan.blockers, [], 'the idle live blocker is bypassed by the reviewed choice')
    assert.deepEqual(plan.warnings.map((entry) => entry.code), ['FORCED_LIVE_SESSION'])
    assert.equal(plan.warnings[0].sessionId, 's1')
    assert.match(plan.warnings[0].message, /closes that agent/)

    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true, JSON.stringify(executed))
    assert.equal(executed.result.items[0].status, 'trashed')
    assert.deepEqual(closer.calls, ['s1'])
    assert.equal(dirExistedAtClose, true, 'the live Agent is closed before its directory is removed')
    assert.equal(world.agentStore.has('s1'), false, 'the fake live Agent was closed')
    await assertGone(world.dirOfSession('s1'))
    const entries = await trashEntries(world)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].meta.originalPath, world.dirOfSession('s1'))

    const lines = (await fsp.readFile(world.auditFile, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    assert.equal(lines.at(-1).forced, true, 'the audit trail records that this deletion was forced')
  })

  test('force works with permanent session deletion too', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }], idleAgents: ['s1'] })
    const closer = closerFor(world)
    const engine = world.engine({ liveSessionCloser: closer })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent', force: true }))
    assert.deepEqual(plan.blockers, [])
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true, JSON.stringify(executed))
    assert.equal(executed.result.items[0].status, 'deleted')
    assert.deepEqual(closer.calls, ['s1'])
    assert.equal(world.agentStore.has('s1'), false)
    await assertGone(world.dirOfSession('s1'))
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a Session opened after the force plan is closed before deletion too', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const closer = closerFor(world)
    const engine = world.engine({ liveSessionCloser: closer })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(plan.blockers, [])
    world.agentStore.set('s1', { status: 'idle' })
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true, JSON.stringify(executed))
    assert.deepEqual(closer.calls, ['s1'])
    assert.equal(world.agentStore.has('s1'), false)
    await assertGone(world.dirOfSession('s1'))
  })

  test('force never overrides a running session, at plan or at admission', async () => {
    const running = await makeWorld({ sessions: [{ id: 's1' }], running: ['s1'] })
    const runningEngine = running.engine()
    const blockedPlan = planOf(await runningEngine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(blockedPlan.blockers.map((entry) => entry.code), ['SESSION_RUNNING'])
    assert.deepEqual(blockedPlan.warnings, [])
    assertFail(await runningEngine.execute({ planId: blockedPlan.planId }), 'STATE_CHANGED')
    await assertExists(running.dirOfSession('s1'))

    // A session that was idle when reviewed but starts running before execute: the reviewed force
    // flag does not cover active work.
    const world = await makeWorld({ sessions: [{ id: 's1' }], idleAgents: ['s1'] })
    const closer = closerFor(world)
    const engine = world.engine({ liveSessionCloser: closer })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(plan.blockers, [])
    world.agentStore.set('s1', { status: 'running' })
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'SESSION_RUNNING' && reason.sessionId === 's1'))
    assert.deepEqual(closer.calls, [], 'a session that started running is never closed')
    await assertExists(world.dirOfSession('s1'), 'a running session blocks the forced deletion')
  })

  test('force stays blocked when the Host cannot close a locally live session', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }], live: ['s1'] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['SESSION_LIVE'], 'a ghost row is never created by deleting under an uncloseable live Agent')
    assert.deepEqual(plan.warnings, [])
    assertFail(await engine.execute({ planId: plan.planId }), 'STATE_CHANGED')
    await assertExists(world.dirOfSession('s1'))
  })

  test('a closer failure leaves the log in place and reports the item failure', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }], idleAgents: ['s1'] })
    const closer = closerFor(world, { closeFails: true })
    const engine = world.engine({ liveSessionCloser: closer })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(plan.blockers, [])
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true, 'execute reports the per-item failure')
    assert.equal(response.result.items[0].status, 'failed')
    assert.equal(response.result.items[0].error.code, 'IO_ERROR')
    assert.equal(response.result.items[0].error.message, 'simulated close failure')
    assert.deepEqual(closer.calls, ['s1'])
    await assertExists(world.dirOfSession('s1'))
    assert.deepEqual(await trashEntries(world), [])
    // P2-8.4: the pin/archive/membership cleanup now runs only AFTER the force close and final
    // re-check; a failed close must not leave the user's registry state silently cleared.
    assert.deepEqual(world.registryCalls, [], 'a failed force close must not drop registry state first')
  })

  test('force never overrides an unverifiable liveness probe', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const throwing = {
      get() {
        throw new Error('agent registry offline')
      },
    }
    const engine = world.engine({ sessions: throwing, agents: throwing })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['SESSION_LIVE'])
    assert.deepEqual(plan.warnings, [])
    assertFail(await engine.execute({ planId: plan.planId }), 'STATE_CHANGED')
    await assertExists(world.dirOfSession('s1'))
  })

  test('force is rejected for workspace targets and for the deferred queue', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }], sessions: [{ id: 's1' }] })
    const engine = world.engine()
    assertFail(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', force: true }), 'BAD_REQUEST')
    assertFail(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: 'yes' }), 'BAD_REQUEST')
    assertFail(await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }), 'BAD_REQUEST')
  })

  test('force never bypasses another process writer: blocker at plan, item failure at execution', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const counters = { opens: 0 }
    let held = true
    const ownershipError = new Error('session is already owned by another process')
    ownershipError.name = 'SessionAlreadyOwnedError'
    const persistence = {
      list: async () => [...world.snapshots.values()],
      stat: async (id) => world.snapshots.get(id),
      open: async () => {
        counters.opens += 1
        if (held) throw ownershipError
        return { close: async () => {} }
      },
    }
    const engine = world.engine({ sessionPersistence: persistence })
    // `force` closes only Agents in THIS process; another Host's write lease is never downgraded to a
    // warning. The plan blocks like an ordinary cross-process writer.
    const blocked = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(blocked.blockers.map((entry) => entry.code), ['SESSION_LIVE'])
    assert.deepEqual(blocked.warnings, [])
    assert.equal(counters.opens, 1, 'the explicit plan target is probed once')
    assertFail(await engine.execute({ planId: blocked.planId }), 'STATE_CHANGED')
    await assertExists(world.dirOfSession('s1'), 'a blocked force plan deletes nothing')

    // The lease was free at plan time but another process takes it before execution: force no longer
    // skips the execution-time probe, so the item fails with its log untouched.
    held = false
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash', force: true }))
    assert.deepEqual(plan.blockers, [])
    assert.deepEqual(plan.warnings, [])
    held = true
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true, JSON.stringify(executed))
    assert.equal(executed.result.items[0].status, 'failed')
    assert.equal(executed.result.items[0].error.code, 'SESSION_LIVE')
    assert.equal(counters.opens, 3, 'one probe at each plan plus one at execution')
    await assertExists(world.dirOfSession('s1'), 'the other writer keeps its log')
  })
})

// #endregion

// #region 0.4 membership sweep and official session deletion reservation (P1-1/P1-2/P1-4) ----

describe('workspace membership sweep (DSH 0.4)', () => {
  test('deletes member sessions only and leaves a cwd-inside non-member untouched', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', sessionIds: ['member'] }],
      sessions: [
        { id: 'member', cwd: undefined, content: 'm\n' },
        { id: 'stranger', cwd: undefined, content: 's\n' },
      ],
    })
    const ws = world.dirOf('ws1')
    // The member started elsewhere (0.4 membership is not derived from cwd); the stranger started
    // inside the folder but belongs to no workspace.
    world.snapshot('member').header.cwd = path.join(world.root, 'elsewhere-member')
    world.snapshot('stranger').header.cwd = ws
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.items.filter((item) => item.kind === 'session').map((item) => item.id), ['member'])
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true, JSON.stringify(executed))
    await assertGone(world.dirOfSession('member'), 'the workspace member was deleted with the folder')
    await assertExists(world.dirOfSession('stranger'), 'a cwd match alone never authorizes deleting a non-member session')
    assert.equal(world.snapshots.has('stranger'), true)
  })
})

describe('session deletion reservation (official reserveDeletion API)', () => {
  test('trash mode moves the log while the reservation is held, then releases it', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const calls = []
    let dirExistedAtRelease = null
    world.persistence.open = async (id, mode) => {
      calls.push(['open', id, mode])
      return { close: async () => {} }
    }
    world.persistence.capabilities = () => ({ delete: true })
    world.persistence.reserveDeletion = async (id, options) => {
      calls.push(['reserve', id, options])
      return {
        async delete() {
          calls.push(['delete'])
          throw new Error('trash mode must move the directory, not call reservation.delete()')
        },
        async release() {
          calls.push(['release'])
          dirExistedAtRelease = await exists(world.dirOfSession('s1'))
        },
      }
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.result.items[0].status, 'trashed')
    assert.deepEqual(calls.map((call) => call[0]), ['open', 'reserve', 'release'])
    assert.equal('signal' in calls[1][2], true, 'the reservation receives the caller signal')
    assert.equal(dirExistedAtRelease, false, 'the log is moved before the reservation is released')
    assert.equal((await trashEntries(world)).length, 1)
  })

  test('permanent mode delegates to reservation.delete() and never runs the plugin removeTree', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    let opens = 0
    let deleted = 0
    let released = 0
    world.persistence.open = async () => {
      opens += 1
      return { close: async () => {} }
    }
    world.persistence.capabilities = () => ({ delete: true })
    world.persistence.reserveDeletion = async () => ({
      async delete() {
        deleted += 1
        await fsp.rm(world.dirOfSession('s1'), { recursive: true, force: true })
      },
      async release() {
        released += 1
      },
    })
    // The plugin's own removeTree would fail loudly: its deletion must go through the reservation.
    const fsOps = {
      unlink: async () => {
        throw new Error('removeTree ran after reservation.delete()')
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.result.items[0].status, 'deleted', JSON.stringify(executed))
    assert.equal(deleted, 1)
    assert.equal(released, 1)
    assert.equal(opens, 1, 'execution holds the reservation instead of probing again')
    await assertGone(world.dirOfSession('s1'))
    assert.deepEqual(await trashEntries(world), [])
  })

  test('capabilities().delete === false blocks an explicit session at plan and at admission', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    let deleteSupported = false
    world.persistence.capabilities = () => ({ delete: deleteSupported })
    const engine = world.engine()
    const blocked = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(blocked.blockers.map((entry) => entry.code), ['SESSION_NOT_DELETABLE'])
    assert.equal(blocked.blockers[0].sessionId, 's1')
    assertFail(await engine.execute({ planId: blocked.planId }), 'STATE_CHANGED')
    await assertExists(world.dirOfSession('s1'))

    // The capability can flip after review; admission must stop the plan before any mutation.
    deleteSupported = true
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
    deleteSupported = false
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'SESSION_NOT_DELETABLE' && reason.sessionId === 's1'))
    await assertExists(world.dirOfSession('s1'))
  })

  test('a capability-less shared backend swept by a workspace never becomes a blocker', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['shared'] }],
      sessions: [{ id: 'shared', unborn: true, formatStatus: 'current', eventCount: 2, cwd: undefined }],
    })
    world.snapshot('shared').header.cwd = world.dirOf('ws1')
    world.persistence.capabilities = () => ({ delete: false })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
    assert.deepEqual(plan.items.map((item) => item.kind), ['workspace-dir'])
    const warning = plan.warnings.find((entry) => entry.code === 'SESSIONS_FROM_DIR')
    assert.ok(warning, 'the shared-backend session survives with the existing SESSIONS_FROM_DIR explanation')
  })

  test('an older Host without reserveDeletion keeps the open/close probe at execution', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const opens = []
    world.persistence.open = async (id, mode) => {
      opens.push([id, mode])
      return { close: async () => {} }
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.result.items[0].status, 'trashed')
    assert.deepEqual(opens, [['s1', 'write'], ['s1', 'write']], 'plan plus execution-time fallback probe')
  })

  test('reservation errors map to SESSION_LIVE, SESSION_NOT_DELETABLE or IO_ERROR without touching files', async () => {
    const cases = [
      { kind: 'owned', code: 'SESSION_LIVE' },
      { kind: 'unsupported', code: 'SESSION_NOT_DELETABLE' },
      { kind: 'boom', code: 'IO_ERROR' },
    ]
    for (const entry of cases) {
      const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
      world.persistence.open = async () => ({ close: async () => {} })
      world.persistence.capabilities = () => ({ delete: true })
      world.persistence.reserveDeletion = async () => {
        if (entry.kind === 'owned') {
          const error = new Error('session is already owned by an active write handle')
          error.name = 'SessionAlreadyOwnedError'
          throw error
        }
        if (entry.kind === 'unsupported') {
          const error = new Error('Session persistence does not support deletion')
          error.code = 'SESSION_DELETE_UNSUPPORTED'
          throw error
        }
        throw new Error('the reservation store is wedged')
      }
      const engine = world.engine()
      const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
      assert.deepEqual(plan.blockers, [], 'the plan itself can still be reviewed')
      const response = await engine.execute({ planId: plan.planId })
      assert.equal(response.ok, true, JSON.stringify(response))
      const [item] = response.result.items
      assert.equal(item.status, 'failed', entry.kind)
      assert.equal(item.error.code, entry.code, entry.kind)
      await assertExists(world.dirOfSession('s1'), `${entry.kind} leaves the log in place`)
      assert.deepEqual(
        world.registryCalls.filter((call) => call[0] === 'unpin' || call[0] === 'unarchive'),
        [],
        'a failed reservation must precede any registry state change',
      )
    }
  })
})

describe('workspace account detach (P1-4)', () => {
  test('a deleted session is detached from its owning workspace', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['s1'] }],
      sessions: [{ id: 's1', content: 'log\n' }],
    })
    const detached = []
    const entity = world.entity('ws1')
    entity.detachSession = async (sessionId) => {
      detached.push(sessionId)
      entity.sessionIds = entity.sessionIds.filter((id) => id !== sessionId)
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.result.items[0].status, 'trashed')
    assert.deepEqual(detached, ['s1'])
    assert.deepEqual(entity.sessionIds, [])
    await assertGone(world.dirOfSession('s1'))
  })

  test('a failing detachSession fails the item and keeps the log untouched', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['s1'] }],
      sessions: [{ id: 's1', content: 'log\n' }],
    })
    world.entity('ws1').detachSession = async () => {
      throw new Error('detach failed')
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.equal(response.result.items[0].status, 'failed')
    assert.equal(response.result.items[0].error.code, 'IO_ERROR')
    assert.match(response.result.items[0].error.message, /detach failed/)
    await assertExists(world.dirOfSession('s1'), 'a failed detach must prevent the file move')
    assert.deepEqual(await trashEntries(world), [])
  })
})

// #endregion

// #region plan: workspace targets (SPEC §5.1/§5.3/§5.4) ---------------------------------------

describe('plan: workspace targets', () => {
  test('includeSessions sweeps registry member sessions plus their subagent descendants, not cwd-inside strangers', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['sEqual'], files: { 'a.txt': 'abc', 'sub/b.txt': 'de' } }],
      sessions: [
        { id: 'sEqual', cwd: undefined, createdAt: 10 },
        { id: 'sDeep', cwd: undefined, createdAt: 11 },
        { id: 'sSibling', cwd: undefined, createdAt: 12 },
        { id: 'sChild', cwd: '/x', origin: 'subagent', parentSession: 'sEqual', createdAt: 13 },
        { id: 'sGrandchild', cwd: '/x', origin: 'subagent', parentSession: 'sChild', createdAt: 14 },
        { id: 'sStray', cwd: '/x', origin: 'subagent', parentSession: 'other', createdAt: 15 },
      ],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('sEqual').header.cwd = ws
    world.snapshot('sDeep').header.cwd = path.join(ws, 'sub', 'deep')
    world.snapshot('sSibling').header.cwd = `${ws}-sibling`
    const engine = world.engine()
    const plan = planOf(
      await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: true, includeDescendants: false }),
    )

    assert.deepEqual(plan.targets, [{ kind: 'workspace', id: 'ws1', title: 'proj', path: ws }])
    const workspaceItem = plan.items.find((item) => item.kind === 'workspace-dir')
    assert.deepEqual(Object.keys(workspaceItem).sort(), WORKSPACE_ITEM_KEYS)
    assert.deepEqual(workspaceItem, {
      kind: 'workspace-dir',
      id: 'ws1',
      title: 'proj',
      path: ws,
      bytes: 5,
      files: 2,
      dirs: 1,
      truncated: false,
    })
    const sessions = plan.items.filter((item) => item.kind === 'session')
    // DSH 0.4 membership is the durable registry's `sessionIds` (plus the subagent inheritance
    // projection), never the Session header's cwd. sDeep merely started inside the directory but is
    // not a member, so it must survive and be explained by SESSIONS_FROM_DIR instead of being deleted.
    assert.deepEqual(sessions.map((item) => [item.id, item.isDescendant]), [
      ['sEqual', false],
      // The inherited membership projection makes them workspace members, so they are swept
      // directly (not only through the explicit subagent closure).
      ['sChild', false],
      ['sGrandchild', false],
    ])
    assert.equal(sessions[0].workspaceId, 'ws1')
    assert.equal(sessions[1].workspaceId, 'ws1', 'the subagent descendant inherits its parent workspace')
    assert.equal(sessions[2].workspaceId, 'ws1', 'the grandchild inherits through the known ancestor chain')
    assert.deepEqual(plan.totals, { workspaces: 1, sessions: 3, files: 5, dirs: 1, bytes: 11 })
    const surviving = plan.warnings.find((entry) => entry.code === 'SESSIONS_FROM_DIR')
    assert.ok(surviving, 'a cwd-inside session that is not a member survives and is explained')
    assert.match(surviving.message, /\b1 stored session/)
    assert.match(surviving.message, /left ungrouped|leaves them ungrouped/)
  })

  test('includeSessions: false leaves the sessions alone and warns SESSIONS_FROM_DIR', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }],
      sessions: [
        { id: 's1', cwd: undefined },
        { id: 's2', cwd: undefined },
      ],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('s1').header.cwd = ws
    world.snapshot('s2').header.cwd = path.join(ws, 'sub')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.deepEqual(plan.items.map((item) => item.kind), ['workspace-dir'])
    const warning = plan.warnings.find((entry) => entry.code === 'SESSIONS_FROM_DIR')
    assert.ok(warning, 'expected SESSIONS_FROM_DIR')
    assert.equal(warning.workspaceId, 'ws1')
    assert.match(warning.message, /2 stored session/)
  })

  test('a missing workspace is a registration-only plan with a WORKSPACE_MISSING warning', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', create: false, title: 'gone' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.items.map((item) => item), [
      { kind: 'workspace-dir', id: 'ws1', title: 'gone', path: world.entity('ws1').path, bytes: 0, files: 0, dirs: 0, truncated: false },
    ])
    assert.deepEqual(plan.warnings.map((entry) => entry.code), ['WORKSPACE_MISSING'])
    assert.deepEqual(plan.blockers, [])
    assert.equal(plan.confirmation, null)
  })

  test('warns WORKSPACE_HAS_GIT when a .git directory is present', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', git: true }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.deepEqual(plan.warnings.map((entry) => entry.code), ['WORKSPACE_HAS_GIT'])
  })

  test('blocks a workspace that became a symlink', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const link = path.join(world.root, 'ws-link')
    await fsp.symlink(world.dirOf('ws1'), link, 'dir')
    world.entity('ws1').path = link
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['WORKSPACE_SYMLINK'])
    assert.equal(plan.blockers[0].workspaceId, 'ws1')
  })

  test('blocks a workspace path that is no longer a directory', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', create: false }] })
    const filePath = path.join(world.root, 'not-a-dir')
    await fsp.writeFile(filePath, 'x')
    world.entity('ws1').path = filePath
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['PATH_PROTECTED'])
  })

  test('blocks a path whose realpath differs from the registered canonical path (PATH_CHANGED)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const real = world.dirOf('ws1')
    await fsp.mkdir(path.join(real, 'sub'), { recursive: true })
    const link = path.join(world.root, 'link-to-ws')
    await fsp.symlink(real, link, 'dir')
    world.entity('ws1').path = path.join(link, 'sub')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['PATH_CHANGED'])
  })

  test('blocks a workspace containing the DSH profile home (CONTAINS_DSH_HOME)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const ws = world.dirOf('ws1')
    const fakeHome = path.join(ws, 'dsh-home')
    await fsp.mkdir(fakeHome, { recursive: true })
    const saved = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = fakeHome
      const engine = world.engine()
      const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
      assert.deepEqual(plan.blockers.map((entry) => entry.code), ['CONTAINS_DSH_HOME'])
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })

  test('blocks a workspace inside the DSH profile home (PATH_PROTECTED)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const fakeHome = path.join(world.root, 'profile-home')
    const ws = path.join(fakeHome, 'work')
    await fsp.mkdir(ws, { recursive: true })
    world.entity('ws1').path = ws
    const saved = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = fakeHome
      const engine = world.engine()
      const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
      assert.deepEqual(plan.blockers.map((entry) => entry.code), ['PATH_PROTECTED'])
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })

  test('blocks any live session whose cwd is inside the workspace, even when not in the deletion set', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }],
      sessions: [{ id: 'open', cwd: undefined }],
      live: ['open'],
    })
    world.snapshot('open').header.cwd = world.dirOf('ws1')
    const engine = world.engine()
    const plan = planOf(
      await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }),
    )
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['WORKSPACE_HAS_LIVE_SESSIONS'])
    assert.match(plan.blockers[0].message, /open/)
  })

  test('blocks the trash mode when the trash volume differs (TRASH_CROSS_DEVICE)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const fsOps = { stat: async () => ({ dev: -424242 }) }
    const engine = world.engine({ fsOps })
    const trashPlan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(trashPlan.blockers.map((entry) => entry.code), ['TRASH_CROSS_DEVICE'])
    assert.match(trashPlan.blockers[0].message, /different volume/)
    const permanentPlan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent' }))
    assert.deepEqual(permanentPlan.blockers, [])
  })

  test('blocks the trash mode when the trash device cannot be determined (TRASH_UNAVAILABLE)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({
      fsOps: {
        stat: async () => {
          throw new Error('cannot stat')
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['TRASH_UNAVAILABLE'])
  })

  test('refuses the permanent mode when allowPermanentDeletion is false', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({ config: { allowPermanentDeletion: false } })
    assertFail(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent' }), 'PERMANENT_DISABLED')
    const trashPlan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.equal(trashPlan.allowPermanentDeletion, false)
  })

  test('requires typed confirmation for a present workspace directory in permanent mode', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', title: 'My Project' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    assert.deepEqual(plan.confirmation, {
      kind: 'typed-name',
      expected: path.basename(world.dirOf('ws1')),
      label: 'My Project',
    })
  })

  test('refuses a permanent plan over more than one existing workspace directory', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws-a', title: 'Alpha' }, { id: 'ws-b' }] })
    const engine = world.engine()
    const response = await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws-a' }, { kind: 'workspace', id: 'ws-b' }],
      mode: 'permanent',
      includeSessions: false,
    })
    assertFail(response, 'PERMANENT_MULTIPLE_DIRECTORIES')
    assert.deepEqual(response.error.details, { workspaceIds: ['ws-a', 'ws-b'] })
    assert.equal('plan' in response, false, 'a refused permanent plan must not allocate a plan')
    assert.equal(response.error.details.planId, undefined)
    // Nothing mutated: directories, registrations, registry sets and trash are untouched.
    await assertExists(world.dirOf('ws-a'), 'ws-a directory')
    await assertExists(world.dirOf('ws-b'), 'ws-b directory')
    assert.equal(world.entities.has('ws-a'), true)
    assert.equal(world.entities.has('ws-b'), true)
    assert.deepEqual(world.registryCalls, [])
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a symlink or file target counts as an existing directory for the multi-directory refusal', async () => {
    // SPEC §4.3: an "existing workspace directory" is a target the plan does not report
    // WORKSPACE_MISSING for, so unsafe targets (symlink, file) count toward the refusal too.
    const world = await makeWorld({ workspaces: [{ id: 'ws-real' }, { id: 'ws-link' }, { id: 'ws-file', create: false }] })
    const linkTarget = path.join(world.root, 'link-target')
    await fsp.mkdir(linkTarget)
    const link = path.join(world.root, 'ws-alias')
    await fsp.symlink(linkTarget, link, 'dir')
    world.entity('ws-link').path = link
    const plainFile = path.join(world.root, 'plain-file')
    await fsp.writeFile(plainFile, 'x')
    world.entity('ws-file').path = plainFile
    const engine = world.engine()
    const response = await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws-real' }, { kind: 'workspace', id: 'ws-link' }, { kind: 'workspace', id: 'ws-file' }],
      mode: 'permanent',
      includeSessions: false,
    })
    assertFail(response, 'PERMANENT_MULTIPLE_DIRECTORIES')
    assert.deepEqual(response.error.details, { workspaceIds: ['ws-real', 'ws-link', 'ws-file'] })
    // A single blocked target keeps its blockers on a plan that stays single (SPEC §4.3).
    const single = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws-link' }], mode: 'permanent', includeSessions: false }))
    assert.deepEqual(single.blockers.map((entry) => entry.code), ['WORKSPACE_SYMLINK'])
    // SPEC §4.3: the typed name is the deliberation gate for the deferred route, so a blocked
    // (unsafe) target still carries it; only trash mode, session-only or a missing directory are null.
    assert.deepEqual(single.confirmation, {
      kind: 'typed-name',
      expected: path.basename(link),
      label: world.entity('ws-link').title,
    })
  })

  test('PERMANENT_DISABLED is decided before the multi-directory refusal', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws-a' }, { id: 'ws-b' }] })
    const engine = world.engine({ config: { allowPermanentDeletion: false } })
    assertFail(
      await engine.plan({ targets: [{ kind: 'workspace', id: 'ws-a' }, { kind: 'workspace', id: 'ws-b' }], mode: 'permanent' }),
      'PERMANENT_DISABLED',
    )
  })

  test('confirmation label falls back to the directory name when the workspace title is empty', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', title: '' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    assert.deepEqual(plan.confirmation, {
      kind: 'typed-name',
      expected: path.basename(world.dirOf('ws1')),
      label: path.basename(world.dirOf('ws1')),
    })
  })

  test('a permanent plan over one existing and one missing workspace directory is allowed', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws-a', title: 'Alpha' }, { id: 'ws-gone', create: false }] })
    const engine = world.engine()
    const plan = planOf(
      await engine.plan({
        targets: [{ kind: 'workspace', id: 'ws-a' }, { kind: 'workspace', id: 'ws-gone' }],
        mode: 'permanent',
        includeSessions: false,
      }),
    )
    assert.deepEqual(plan.confirmation, {
      kind: 'typed-name',
      expected: path.basename(world.dirOf('ws-a')),
      label: 'Alpha',
    })
    assert.equal(plan.items.filter((item) => item.kind === 'workspace-dir').length, 2)
  })

  test('no typed confirmation for trash mode, session-only or missing directories', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }, { id: 'gone', create: false }],
      sessions: [{ id: 's1' }],
    })
    const engine = world.engine()
    const trash = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.equal(trash.confirmation, null)
    const sessionOnly = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
    assert.equal(sessionOnly.confirmation, null)
    const missing = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'gone' }], mode: 'permanent', includeSessions: false }))
    assert.equal(missing.confirmation, null)
  })

  test('a blocked permanent plan still carries the typed confirmation', async () => {
    // SPEC §4.3 (amended): confirmation is deliberately independent of blockers — the typed folder
    // name is the deliberation gate for the deferred route, which is the only way a blocked deletion
    // can ever run. The blockers still prevent any in-process execution.
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', title: 'proj' }],
      sessions: [{ id: 'open', cwd: undefined }],
      live: ['open'],
    })
    world.snapshot('open').header.cwd = world.dirOf('ws1')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    assert.ok(plan.blockers.length > 0)
    assert.deepEqual(plan.confirmation, {
      kind: 'typed-name',
      expected: path.basename(world.dirOf('ws1')),
      label: 'proj',
    })
    // The confirmation gate is checked before admission, but the blocked plan still mutates nothing.
    assertFail(await engine.execute({ planId: plan.planId, confirmationText: plan.confirmation.expected }), 'STATE_CHANGED')
    await assertExists(world.dirOf('ws1'), 'blocked workspace directory')
  })

  test('deduplicates targets and items', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['s1'] }],
      sessions: [{ id: 's1', cwd: undefined }],
    })
    world.snapshot('s1').header.cwd = world.dirOf('ws1')
    const engine = world.engine()
    const plan = planOf(
      await engine.plan({
        targets: [
          { kind: 'workspace', id: 'ws1' },
          { kind: 'workspace', id: 'ws1' },
          { kind: 'session', id: 's1' },
          { kind: 'session', id: 's1' },
        ],
        mode: 'trash',
      }),
    )
    assert.equal(plan.targets.length, 2)
    assert.equal(plan.items.filter((item) => item.kind === 'workspace-dir').length, 1)
    assert.equal(plan.items.filter((item) => item.kind === 'session').length, 1)
  })

  test('warns SCAN_TRUNCATED and marks the item truncated when the walk budget is hit', async () => {
    const files = {}
    for (let index = 0; index < 5; index += 1) files[`f${index}.txt`] = 'x'
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files }] })
    const engine = world.engine({ config: { maxScanEntries: 2 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal(plan.items[0].truncated, true)
    assert.ok(plan.warnings.some((entry) => entry.code === 'SCAN_TRUNCATED'))
  })

  test('a session walk that hits its budget carries truncated on the item and a SCAN_TRUNCATED warning', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    await fsp.writeFile(path.join(world.dirOfSession('s1'), 'extra.bin'), '12345')
    const engine = world.engine({ config: { maxScanEntries: 1 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal(plan.items[0].truncated, true)
    assert.equal(plan.items[0].bytesSource, 'walk')
    const warning = plan.warnings.find((entry) => entry.code === 'SCAN_TRUNCATED')
    assert.ok(warning, 'a lower-bound session size is reported')
    assert.equal(warning.sessionId, 's1')
  })

  test('a session whose artifact is already missing carries missing on the item', async () => {
    const world = await makeWorld({ sessions: [{ id: 'gone', materialize: false }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'gone' }], mode: 'trash' }))
    assert.equal(plan.items[0].missing, true)
    assert.equal(plan.items[0].bytes, 0)
    assert.equal(plan.items[0].bytesSource, 'walk')
  })

  test('warns LARGE_TARGET for a target larger than 1 GiB', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'big.bin': 'x' } }] })
    const fsOps = {
      lstat: async (target) => {
        const stats = await nodeFs.lstat(target)
        if (path.basename(String(target)) === 'big.bin') {
          return { size: 1024 ** 3 + 1, mtimeMs: stats.mtimeMs, dev: stats.dev, isSymbolicLink: () => false, isDirectory: () => false }
        }
        return stats
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.ok(plan.warnings.some((entry) => entry.code === 'LARGE_TARGET'))
  })

  test('emits the paths.js PATH_NOT_ABSOLUTE blocker code for a relative workspace path', async () => {
    // SPEC §4.6: of the newly listed lib/paths.js codes only PATH_NOT_ABSOLUTE is emitted; the engine
    // maps PATH_NOT_DIRECTORY to PATH_PROTECTED and PATH_NOT_SESSION_DIR to IO_ERROR. It emits this
    // one as-is for a registry entity whose stored path is relative.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    world.entity('ws1').path = 'relative/workspace'
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['PATH_NOT_ABSOLUTE'])
  })

  test('marks the scan truncated when the wall-clock budget is exceeded (scanTimeoutMs)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { a: '1', b: '2', c: '3' } }] })
    let tick = 1_000_000
    const engine = world.engine({ now: () => (tick += 50), config: { scanTimeoutMs: 1 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal(plan.items[0].truncated, true)
    assert.ok(plan.warnings.some((entry) => entry.code === 'SCAN_TRUNCATED'))
  })

  test('refuses an unknown workspace', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    assertFail(await engine.plan({ targets: [{ kind: 'workspace', id: 'nope' }], mode: 'trash' }), 'UNKNOWN_WORKSPACE')
  })

  test('rejects malformed plan requests', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const bodies = [
      null,
      'x',
      {},
      { targets: 'ws1' },
      { targets: [] },
      { targets: [null] },
      { targets: [{ kind: 'nope', id: 'ws1' }] },
      { targets: [{ kind: 'workspace' }] },
      { targets: [{ kind: 'workspace', id: '' }] },
      { targets: [{ kind: 'workspace', id: 42 }] },
      { targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'delete' },
      { targets: [{ kind: 'workspace', id: 'ws1' }], includeSessions: 'yes' },
      { targets: [{ kind: 'workspace', id: 'ws1' }], includeDescendants: 1 },
    ]
    for (const body of bodies) {
      const response = await engine.plan(body)
      assert.equal(response.ok, false, JSON.stringify(body))
      assert.equal(response.error.code, 'BAD_REQUEST', JSON.stringify(body))
    }
  })
})

// #endregion

// #region execute: trash mode (SPEC §4.4/§5.5) -------------------------------------------------

describe('session trash cross-device precheck (0.6.3)', () => {
  test('a session log directory on another device is refused at plan time', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n' }] })
    const sessionDir = world.dirOfSession('s1')
    const fsOps = {
      lstat: async (target, ...rest) => {
        const real = await nodeFs.lstat(target, ...rest)
        if (path.resolve(String(target)) !== path.resolve(sessionDir)) return real
        // Only the `dev` value differs: every other Stat operation stays the real one (the walk
        // still needs isDirectory/readdir semantics).
        return new Proxy(real, {
          get(inner, property) {
            if (property === 'dev') return 999_999_999
            const value = Reflect.get(inner, property, inner)
            return typeof value === 'function' ? value.bind(inner) : value
          },
        })
      },
    }
    const engine = world.engine({ fsOps })
    const trashPlan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(trashPlan.blockers.map((entry) => entry.code), ['TRASH_CROSS_DEVICE'])
    const permanentPlan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
    assert.deepEqual(permanentPlan.blockers, [], 'permanent deletion does not need the trash volume')
  })
})

describe('execute: trash mode', () => {
  test('moves a workspace and its inside sessions into the trash with metadata', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['sIn'], files: { 'a.txt': 'hello', 'sub/b.txt': 'world!' } }],
      sessions: [
        { id: 'sIn', cwd: undefined, createdAt: 1 },
        { id: 'sChild', cwd: '/x', origin: 'subagent', parentSession: 'sIn', createdAt: 2 },
      ],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('sIn').header.cwd = ws
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    const planned = plan.items.length
    assert.equal(planned, 3)

    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assertPureJson(response)
    const result = response.result
    assert.deepEqual(result.items.map((item) => [item.id, item.status]), [
      ['ws1', 'trashed'],
      ['sIn', 'trashed'],
      ['sChild', 'trashed'],
    ])
    for (const item of result.items) {
      // SPEC §4.4 additive contract: a session item reports `cacheDropped`; a workspace item never does.
      const expectedKeys = item.kind === 'session' ? [...RESULT_ITEM_KEYS, 'cacheDropped'].sort() : [...RESULT_ITEM_KEYS].sort()
      assert.deepEqual(Object.keys(item).sort(), expectedKeys)
      assert.equal(item.error, null)
      assert.ok(path.isAbsolute(item.movedTo))
    }
    assert.deepEqual(Object.keys(result.totals).sort(), RESULT_TOTALS_KEYS)
    assert.deepEqual(result.totals, { trashed: 3, deleted: 0, failed: 0, bytes: 15 })

    await assertGone(ws, 'workspace directory')
    await assertGone(world.dirOfSession('sIn'), 'session directory')
    await assertGone(world.dirOfSession('sChild'), 'session directory')

    const entries = await trashEntries(world)
    assert.equal(entries.length, 3)
    const byKind = new Map()
    for (const entry of entries) {
      assert.ok(entry.meta, `meta.json missing for ${entry.entryId}`)
      byKind.set(entry.meta.kind, entry)
      assert.equal(entry.meta.version, 2)
      assert.ok(path.isAbsolute(entry.meta.originalPath))
      assert.equal(typeof entry.meta.movedAt, 'number')
      await assertExists(path.join(entry.entryDir, 'payload'), 'payload directory')
    }
    const workspaceEntry = byKind.get('workspace-dir')
    assert.equal(workspaceEntry.meta.title, 'proj')
    assert.equal(workspaceEntry.meta.originalPath, ws)
    assert.equal(workspaceEntry.meta.workspaceId, 'ws1')
    assert.deepEqual(workspaceEntry.meta.workspaceState, { title: 'proj', sessionIds: ['sIn'] })
    assert.equal(workspaceEntry.meta.bytes, 11)
    assert.equal(workspaceEntry.meta.files, 2)
    assert.equal(workspaceEntry.meta.dirs, 1)
    await assertExists(path.join(workspaceEntry.entryDir, 'payload', 'sub', 'b.txt'), 'moved workspace file')
    const sessionEntry = entries.find((entry) => entry.meta.kind === 'session' && entry.meta.sessionIds?.[0] === 'sIn')
    assert.ok(sessionEntry, 'expected the sIn session entry')
    assert.equal(sessionEntry.meta.workspaceId, 'ws1')
    assert.deepEqual(sessionEntry.meta.sessionState, { pinned: false, archived: false })
    assert.equal(sessionEntry.meta.originalPath, world.dirOfSession('sIn'))
    // A trashed item carries the trash entry id, so the client can offer a one-click undo.
    const entryIdByItem = new Map()
    for (const item of result.items) entryIdByItem.set(`${item.kind}:${item.id}`, item.entryId)
    assert.equal(entryIdByItem.get('workspace-dir:ws1'), workspaceEntry.entryId)
    assert.equal(entryIdByItem.get('session:sIn'), sessionEntry.entryId)
    for (const item of result.items) assert.equal(typeof item.entryId, 'string', `expected entryId for ${item.id}`)

    const calls = world.registryCalls
    assert.deepEqual(calls.filter(([name]) => name !== 'delete').map(([name, id]) => `${name}:${id}`), [
      'unpin:sIn',
      'unarchive:sIn',
      'unpin:sChild',
      'unarchive:sChild',
    ])
    assert.deepEqual(calls.at(-1), ['delete', 'ws1'])
  })

  test('a cancellation that lands mid-plan leaves later items unattempted', async () => {
    const world = await makeWorld({
      sessions: [{ id: 's1', content: 'a\n' }, { id: 's2', content: 'b\n' }],
    })
    const signal = { aborted: false }
    const fsOps = {
      rename: async (...args) => {
        const result = await nodeFs.rename(...args)
        signal.aborted = true
        return result
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({
      targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      mode: 'trash',
    }))
    const response = await engine.execute({ planId: plan.planId }, { signal })
    assert.equal(response.ok, true)
    const byId = new Map(response.result.items.map((item) => [item.id, item]))
    assert.equal(byId.get('s1').status, 'trashed')
    assert.equal(byId.get('s2').status, 'failed')
    assert.equal(byId.get('s2').error.code, 'CANCELLED')
    await assertExists(world.dirOfSession('s2'), 'the cancelled item is untouched')
  })

  test('a workspace item whose payload moved but whose registration delete failed reports its entryId', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    const wedgedRegistry = {
      ...world.registry,
      delete: async () => { throw new Error('registry is wedged') },
    }
    const engine = world.engine({ workspaceRegistry: wedgedRegistry })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    const item = response.result.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.equal(typeof item.movedTo, 'string')
    assert.equal(typeof item.entryId, 'string', 'the payload is recoverable, so its entry id must travel with the failure')
    const [entry] = await trashEntries(world)
    assert.equal(entry.entryId, item.entryId)
  })

  test('drops registry sets before touching files and deletes sessions before directories', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['sA', 'sB'] }],
      sessions: [
        { id: 'sA', cwd: undefined, createdAt: 1 },
        { id: 'sB', cwd: undefined, createdAt: 2 },
      ],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('sA').header.cwd = ws
    world.snapshot('sB').header.cwd = ws
    const log = []
    logRegistry(world, log)
    const engine = world.engine({ fsOps: loggingFsOps(log) })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    log.length = 0
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)

    // Each Session's registry sets are dropped immediately before that Session's own log moves, so a
    // refused item never loses its pin and a crash cannot leave a set pointing at a deleted log.
    const renameIndex = (dir) => log.findIndex((entry) => entry.type === 'fs' && entry.name === 'rename' && entry.from === dir)
    const setIndex = (name, id) => log.findIndex((entry) => entry.type === 'registry' && entry.name === name && entry.id === id)
    const sessionRenames = new Map([
      ['sA', renameIndex(world.dirOfSession('sA'))],
      ['sB', renameIndex(world.dirOfSession('sB'))],
    ])
    for (const [id, rename] of sessionRenames) {
      assert.ok(rename > -1, `${id} log must be moved`)
      assert.ok(setIndex('unpin', id) > -1 && setIndex('unpin', id) < rename, `${id} unpin before its log moves`)
      assert.ok(setIndex('unarchive', id) > -1 && setIndex('unarchive', id) < rename, `${id} unarchive before its log moves`)
    }
    const workspaceRename = log.findIndex((entry) => entry.type === 'fs' && entry.name === 'rename' && entry.from === ws)
    assert.ok(workspaceRename > Math.max(...sessionRenames.values()), 'sessions must be moved before the workspace directory')
    // The still-earlier Session's log must not move before its own sets are dropped either: the order
    // is per item (drop, re-check, mutate), not "all sets, then all files".
    assert.ok(sessionRenames.get('sA') < setIndex('unpin', 'sB'), 'items are executed one at a time')
    const registryDelete = log.findIndex((entry) => entry.type === 'registry' && entry.name === 'delete')
    assert.ok(registryDelete > workspaceRename, 'workspaceRegistry.delete must run after the directory is gone')
  })

  test('a session without a location is reported deleted with no filesystem work', async () => {
    const world = await makeWorld({ sessions: [{ id: 'unborn', unborn: true }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'unborn' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.deepEqual(response.result.items, [
      { kind: 'session', id: 'unborn', status: 'deleted', error: null, movedTo: null, entryId: null, bytes: 0, cacheDropped: false },
    ])
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual(world.registryCalls, [
      ['unpin', 'unborn'],
      ['unarchive', 'unborn'],
    ])
  })

  test('admission blocks a session that became a persisted no-path backend after review', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', unborn: true }] })
    const drops = []
    const engine = world.engine({
      projectionCache: {
        available: () => true,
        drop: async (id) => {
          drops.push(id)
          return true
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [], 'the reviewed unmaterialized row has no file path to block')
    // A backend migration between review and execute: the same header now carries backend metadata
    // but still no independent location, so the old "null === null" comparison would wrongly pass.
    world.snapshot('s1').formatStatus = 'current'
    world.snapshot('s1').eventCount = 3
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    const reason = response.error.details.reasons.find((entry) => entry.code === 'SESSION_NOT_DELETABLE')
    assert.ok(reason, 'admission re-classifies the snapshot instead of comparing only location')
    assert.equal(reason.sessionId, 's1')
    // Nothing mutated: no pin/archive clear, no projection-cache drop, no trash entry.
    assert.deepEqual(world.registryCalls, [])
    assert.deepEqual(drops, [])
    assert.deepEqual(await trashEntries(world), [])
    assert.notEqual(world.snapshot('s1'), undefined)
  })

  test('a session directory that vanished between plan and execute answers STATE_CHANGED with nothing mutated', async () => {
    // SPEC §5.1/§5.6: admission now validates the planned session directory (lstat + realpath), so a
    // directory that disappeared after review stops the whole plan before any item mutates.
    const world = await makeWorld({ sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }], mode: 'trash' }))
    await fsp.rm(world.dirOfSession('s2'), { recursive: true })
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'PATH_CHANGED' && reason.sessionId === 's2'))
    // Nothing at all was touched: the healthy session stays, no entry was created, no set dropped.
    await assertExists(path.join(world.dirOfSession('s1'), 'log.jsonl'), 'the healthy session log')
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual(world.registryCalls, [])
    assertFail(await engine.execute({ planId: plan.planId }), 'PLAN_UNKNOWN')
  })

  test('rolls the payload back and leaves no entry when meta.json cannot be written', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    const fsOps = {
      writeFile: async (target, ...rest) => {
        if (String(target).endsWith('meta.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return nodeFs.writeFile(target, ...rest)
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const response = await engine.execute({ planId: plan.planId })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /nothing was moved/)
    await assertExists(path.join(world.dirOf('ws1'), 'a.txt'), 'rolled-back workspace file')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('maps an EXDEV rename failure to TRASH_CROSS_DEVICE for that item', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const fsOps = {
      rename: async () => {
        const error = new Error('EXDEV: cross-device link not permitted')
        error.code = 'EXDEV'
        throw error
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'TRASH_CROSS_DEVICE')
    assert.match(item.error.message, /different volume/)
    await assertExists(world.dirOfSession('s1'), 'session directory')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('reports a workspace item as failed when registry.delete throws, and says the files are gone', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    world.registry.delete = async () => {
      throw new Error('registry boom')
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /moved to the trash/)
    assert.match(item.error.message, /registry boom/)
    await assertGone(world.dirOf('ws1'), 'workspace directory')
    const entries = await trashEntries(world)
    assert.equal(entries.length, 1)
    // The directory really is in the trash, so the failed item must say where it went (SPEC §4.4).
    assert.equal(typeof item.movedTo, 'string')
    assert.ok(path.isAbsolute(item.movedTo))
    assert.equal(item.movedTo, entries[0].entryDir)
    await assertExists(path.join(item.movedTo, 'payload'), 'trash payload directory')
    assert.equal(entries[0].meta.originalPath, world.dirOf('ws1'))
    // SPEC §4.4: totals.bytes counts only trashed+deleted items.
    assert.deepEqual(response.result.totals, { trashed: 0, deleted: 0, failed: 1, bytes: 0 })
  })

  test('a permanent deletion that fails only at registry.delete keeps movedTo null', async () => {
    // SPEC §4.4: a permanent deletion that failed after the directory was removed has nowhere to
    // recover from, so movedTo stays null (unlike the trashed-then-registry-failure case).
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    world.registry.delete = async () => {
      throw new Error('registry boom')
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    const response = await engine.execute({ planId: plan.planId, confirmationText: plan.confirmation.expected })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /deleted but/)
    assert.equal(item.movedTo, null)
    await assertGone(world.dirOf('ws1'), 'workspace directory')
    assert.deepEqual(response.result.totals, { trashed: 0, deleted: 0, failed: 1, bytes: 0 })
  })

  test('keeps session files in place when the registry sets cannot be dropped', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    world.registry.unpinSession = async () => {
      throw new Error('storage boom')
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /left untouched/)
    await assertExists(world.dirOfSession('s1'), 'session directory')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a rejected unpin/unarchive answer is a real failure now that the benign matcher is gone', async () => {
    // The shipped registry resolves unpin/unarchive of an absent id, so any rejection is a storage
    // failure. The removed substring matcher used to swallow a rejection whose message merely
    // contained "not pinned"/"not archived", hiding a genuine failure.
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    world.registry.unpinSession = async () => {
      throw new Error('not pinned')
    }
    world.registry.unarchiveSession = async () => {
      throw Object.assign(new Error('not archived'), { code: 'ENOENT' })
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /left untouched/)
    assert.match(item.error.message, /not pinned/)
    await assertExists(world.dirOfSession('s1'), 'the session log is kept in place')
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual(response.result.totals, { trashed: 0, deleted: 0, failed: 1, bytes: 0 })
  })
})

// #endregion

// #region execute: permanent mode + typed confirmation ---------------------------------------

describe('execute: permanent mode and typed confirmation', () => {
  test('requires, validates and applies typed confirmation; every failure consumes the plan', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', title: 'proj' }] })
    const engine = world.engine()
    const expected = path.basename(world.dirOf('ws1'))

    const first = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    assert.deepEqual(first.confirmation, { kind: 'typed-name', expected, label: 'proj' })
    const missing = await engine.execute({ planId: first.planId })
    assertFail(missing, 'CONFIRMATION_REQUIRED')
    assertFail(await engine.execute({ planId: first.planId }), 'PLAN_UNKNOWN')
    await assertExists(world.dirOf('ws1'), 'workspace directory')

    const second = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    const empty = await engine.execute({ planId: second.planId, confirmationText: '' })
    assertFail(empty, 'CONFIRMATION_REQUIRED')
    const third = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    const wrong = await engine.execute({ planId: third.planId, confirmationText: 'nope' })
    assertFail(wrong, 'CONFIRMATION_MISMATCH')
    await assertGone(world.dirOf('ws1') + '-wrong', 'nothing should be deleted')
    await assertExists(world.dirOf('ws1'), 'workspace directory')

    const fourth = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    const okResponse = await engine.execute({ planId: fourth.planId, confirmationText: expected })
    assert.equal(okResponse.ok, true)
    assert.deepEqual(okResponse.result.items, [
      { kind: 'workspace-dir', id: 'ws1', status: 'deleted', error: null, movedTo: null, entryId: null, bytes: 0 },
    ])
    await assertGone(world.dirOf('ws1'), 'workspace directory')
    assert.equal(world.entities.has('ws1'), false)
    assert.deepEqual(await trashEntries(world), [])
  })

  test('permanently deletes session logs without typed confirmation', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }], mode: 'permanent' }))
    assert.equal(plan.confirmation, null)
    const response = await engine.execute({ planId: plan.planId })
    assert.deepEqual(response.result.items.map((item) => [item.id, item.status]), [
      ['s1', 'deleted'],
      ['s2', 'deleted'],
    ])
    assert.deepEqual(response.result.totals, { trashed: 0, deleted: 2, failed: 0, bytes: 4 })
    await assertGone(world.dirOfSession('s1'), 'session directory')
    await assertGone(world.dirOfSession('s2'), 'session directory')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('refuses a permanently requested walk that exceeds the delete budget, leaving the tree intact', async () => {
    const files = {}
    for (let index = 0; index < 6; index += 1) files[`f${index}.txt`] = 'x'
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files }] })
    const engine = world.engine({ config: { maxScanEntries: 3 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    const response = await engine.execute({ planId: plan.planId, confirmationText: path.basename(world.dirOf('ws1')) })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /scan budget/)
    await assertExists(world.dirOf('ws1'), 'workspace directory')
    assert.equal(world.entities.has('ws1'), true)
  })
})

// #endregion

// #region admission re-check (SPEC §5.6) ------------------------------------------------------

describe('admission re-check', () => {
  test('STATE_CHANGED when a planned session becomes live; nothing is mutated and the plan is consumed', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    world.liveStore.set('s1', { id: 's1' })
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    await assertExists(world.dirOfSession('s1'), 'session directory')
    assert.deepEqual(await trashEntries(world), [])
    assertFail(await engine.execute({ planId: plan.planId }), 'PLAN_UNKNOWN')
  })

  test('STATE_CHANGED when a session log location changed after planning', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    world.snapshot('s1').location = {
      path: path.join(world.root, 'sessions', '--moved--', 's1', 'log.jsonl'),
    }
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    await assertExists(world.dirOfSession('s1'), 'session directory')
  })

  test('STATE_CHANGED when the workspace canonical path changed after planning', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const other = path.join(world.root, 'other-dir')
    await fsp.mkdir(other)
    world.entity('ws1').path = other
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    await assertExists(world.dirOf('ws1'), 'workspace directory')
  })

  test('STATE_CHANGED when a workspace directory is replaced in place with the same path', async () => {
    // A canonical-path comparison alone cannot see this: the replacement has the same realpath.
    // Only the planned device/inode identity proves it is a different directory.
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'reviewed.txt': 'keep' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const reviewed = world.dirOf('ws1')
    await fsp.rename(reviewed, path.join(world.root, 'reviewed-moved-away'))
    await fsp.mkdir(reviewed)
    await fsp.writeFile(path.join(reviewed, 'replacement.txt'), 'different directory')
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'PATH_CHANGED' && reason.workspaceId === 'ws1'))
    assert.equal(await fsp.readFile(path.join(reviewed, 'replacement.txt'), 'utf8'), 'different directory')
    assert.equal(world.entities.has('ws1'), true, 'the registration must survive a rejected admission')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('STATE_CHANGED when a session directory is replaced in place with the same path', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const reviewed = world.dirOfSession('s1')
    await fsp.rename(reviewed, path.join(world.root, 'reviewed-session-moved-away'))
    await fsp.mkdir(reviewed)
    await fsp.writeFile(path.join(reviewed, 'log.jsonl'), 'replacement\n')
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'PATH_CHANGED' && reason.sessionId === 's1'))
    assert.equal(await fsp.readFile(path.join(reviewed, 'log.jsonl'), 'utf8'), 'replacement\n')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('STATE_CHANGED when a planned-missing workspace directory reappears', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', create: false }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    await fsp.mkdir(world.entity('ws1').path, { recursive: true })
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.equal(world.entities.has('ws1'), true, 'the registration must survive a rejected admission')
  })

  test('STATE_CHANGED when the workspace directory disappears after planning', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    await fsp.rm(world.dirOf('ws1'), { recursive: true })
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.equal(world.entities.has('ws1'), true)
  })

  test('executing an already-blocked plan answers STATE_CHANGED', async () => {
    // SPEC §5.5 (amended): a plan created with blockers can never mutate; admission re-seeds every
    // planned blocker as a changed-world reason, so execute answers STATE_CHANGED even when nothing
    // in the world actually changed.
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }],
      sessions: [{ id: 'open', cwd: undefined }],
      live: ['open'],
    })
    world.snapshot('open').header.cwd = world.dirOf('ws1')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.ok(plan.blockers.length > 0)
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'WORKSPACE_HAS_LIVE_SESSIONS'))
    assert.ok(response.error.details.reasons.some((reason) => reason.message === 'The plan still reports a blocker.'))
    await assertExists(world.dirOf('ws1'), 'workspace directory')
  })
})

// #endregion

// #region defensive target identity and lock fencing (0.6.5 hardening) ------------------------

describe('directory identity immediately before mutation', () => {
  test('a workspace replaced after admission fails alone with PATH_CHANGED', async () => {
    // Admission proves the whole batch once; a folder can still be swapped inside the execution
    // window. The per-item re-check must use the planned device/inode, not just the canonical path.
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'reviewed.txt': 'keep' } }],
      sessions: [{ id: 's1' }],
    })
    const reviewedWs = world.dirOf('ws1')
    let replaced = false
    const fsOps = {
      rename: async (from, to) => {
        await nodeFs.rename(from, to)
        if (replaced || String(from) !== world.dirOfSession('s1')) return
        replaced = true
        await nodeFs.rename(reviewedWs, path.join(world.root, 'ws-reviewed-away'))
        await nodeFs.mkdir(reviewedWs)
        await nodeFs.writeFile(path.join(reviewedWs, 'replacement.txt'), 'different directory')
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws1' }, { kind: 'session', id: 's1' }],
      mode: 'trash',
      includeSessions: false,
    }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(replaced, true, 'the test must replace the workspace inside the execution window')
    const byId = new Map(response.result.items.map((item) => [`${item.kind}:${item.id}`, item]))
    assert.equal(byId.get('session:s1').status, 'trashed')
    const workspaceItem = byId.get('workspace-dir:ws1')
    assert.equal(workspaceItem.status, 'failed')
    assert.equal(workspaceItem.error.code, 'PATH_CHANGED')
    assert.equal(await fsp.readFile(path.join(reviewedWs, 'replacement.txt'), 'utf8'), 'different directory')
    assert.equal(world.entities.has('ws1'), true, 'a refused item keeps its registration')
  })

  test('a session directory replaced after admission fails alone with PATH_CHANGED', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }] })
    const reviewedS2 = world.dirOfSession('s2')
    let replaced = false
    const fsOps = {
      rename: async (from, to) => {
        await nodeFs.rename(from, to)
        if (replaced || String(from) !== world.dirOfSession('s1')) return
        replaced = true
        await nodeFs.rename(reviewedS2, path.join(world.root, 's2-reviewed-away'))
        await nodeFs.mkdir(reviewedS2)
        await nodeFs.writeFile(path.join(reviewedS2, 'log.jsonl'), 'replacement\n')
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(replaced, true)
    const byId = new Map(response.result.items.map((item) => [item.id, item]))
    assert.equal(byId.get('s1').status, 'trashed')
    assert.equal(byId.get('s2').status, 'failed')
    assert.equal(byId.get('s2').error.code, 'PATH_CHANGED')
    assert.equal(await fsp.readFile(path.join(reviewedS2, 'log.jsonl'), 'utf8'), 'replacement\n')
  })

  /**
   * Seed `count` stored sessions whose recorded cwd is the workspace directory, without materializing
   * logs: the write-lease probe still has to verify every one of them.
   */
  function seedInsideSessions(world, count) {
    for (let index = 0; index < count; index += 1) {
      world.snapshots.set(`inside-${index}`, { header: { id: `inside-${index}`, cwd: world.dirOf('ws1'), createdAt: index } })
    }
  }

  test('33 writer-free inside sessions are exhaustively verified and the directory is deleted', async () => {
    // The old probe stopped after 32 sessions and refused the plan. A normal workspace with a few
    // dozen historical sessions must still be deletable when every lease is free.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    seedInsideSessions(world, 33)
    const opened = []
    world.persistence.open = async (id) => {
      opened.push(id)
      return { close: async () => {} }
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal(plan.blockers.some((entry) => entry.code === 'IO_ERROR' || entry.code === 'WORKSPACE_HAS_LIVE_SESSIONS'), false)
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.deepEqual(response.result.items.map((item) => item.status), ['trashed'])
    assert.equal(new Set(opened).size, 33, 'every inside session was probed, not just the first 32')
    await assertGone(world.dirOf('ws1'), 'the workspace directory')
  })

  test('a busy 33rd session blocks the workspace only after the whole set is probed', async () => {
    // The lease conflict is on the last session, beyond the old 32-session window. The chunked probe
    // must reach it and fail closed instead of deleting while an unseen writer holds it.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    seedInsideSessions(world, 33)
    const opened = []
    world.persistence.open = async (id) => {
      opened.push(id)
      if (id === 'inside-32') {
        const error = new Error('Session log is already owned by another writer')
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      return { close: async () => {} }
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const blocker = plan.blockers.find((entry) => entry.workspaceId === 'ws1' && entry.code === 'WORKSPACE_HAS_LIVE_SESSIONS')
    assert.ok(blocker, `expected a live-writer blocker: ${JSON.stringify(plan.blockers)}`)
    assert.match(blocker.message, /inside-32/)
    assert.equal(opened.length, 33, 'the probe reached the last session')
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
    assert.equal(world.entities.has('ws1'), true)
  })

  test('a writer probe that exceeds the verified budget fails closed', async () => {
    // Exhaustive probing is bounded by the existing scan budget. A slow backend must block the plan
    // (IO_ERROR) instead of deleting after a partial check.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    seedInsideSessions(world, 33)
    world.persistence.open = async () => {
      world.clock.advance(60_000)
      return { close: async () => {} }
    }
    const engine = world.engine({ config: { scanTimeoutMs: 1 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const blocker = plan.blockers.find((entry) => entry.workspaceId === 'ws1' && entry.code === 'IO_ERROR')
    assert.ok(blocker, `expected an IO_ERROR blocker: ${JSON.stringify(plan.blockers)}`)
    assert.match(blocker.message, /budget/i)
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
  })
})

describe('mutation lock hardening inside the engine', () => {
  test('a lock held by a live process answers BUSY even when its timestamp is ancient', async () => {
    // The holder may be paused (debugger, suspended laptop) rather than dead. A live PID is a
    // confirmed owner, so age alone must never let this Host take the lock and delete concurrently.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    await fsp.mkdir(world.stateDir, { recursive: true })
    const lockPath = path.join(world.stateDir, 'mutation.lock')
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: 0, token: 'old-live-holder' }))
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'BUSY')
    assert.equal(response.error.details.holderPid, process.ppid)
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
    assert.equal(world.entities.has('ws1'), true)
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'old-live-holder', 'the live claim is untouched')
  })

  test('a lock path that cannot be created answers IO_ERROR and mutates nothing', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    await fsp.rm(world.stateDir, { recursive: true, force: true })
    await fsp.writeFile(world.stateDir, 'not a directory')
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'IO_ERROR')
    assert.match(response.error.message, /lock/i)
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
    assert.equal(world.entities.has('ws1'), true)
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a lost lock lease stops every remaining item before it mutates', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const lockPath = path.join(world.stateDir, 'mutation.lock')
    const originalList = world.persistence.list
    let swapped = false
    world.persistence.list = async () => {
      const snapshots = await originalList()
      if (!swapped) {
        swapped = true
        // Simulate another Host taking the (stale) lock over after this Host acquired it.
        await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now(), token: 'foreign-holder' }))
      }
      return snapshots
    }
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(swapped, true)
    assert.equal(response.ok, true, 'execution reports per-item failures rather than throwing')
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'BUSY')
    assert.match(item.error.message, /lock/i)
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
    assert.equal(world.entities.has('ws1'), true)
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a BUSY answer names the lock file so a stuck claim can be inspected', async () => {
    // A live holder is never taken over, so a claim left behind by a crashed Host whose PID was
    // reused by an unrelated process stays BUSY forever. The user needs the path to inspect it.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    await fsp.mkdir(world.stateDir, { recursive: true })
    const lockPath = path.join(world.stateDir, 'mutation.lock')
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: 0, token: 'stuck-live-holder' }))
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'BUSY')
    assert.equal(response.error.details.lockPath, lockPath)
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
  })

  test('the permanent switch is re-read under the mutation lock before the first mutation', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    const expected = plan.confirmation.expected
    let pendingSettings = null
    let flipped = false
    const originalGet = world.registry.get
    world.registry.get = (id) => {
      const entity = originalGet(id)
      if (!flipped) {
        flipped = true
        // A settings save that lands after the pre-lock switch check but while the plan is being
        // admitted: the execution boundary must notice it under the lock.
        pendingSettings = engine.settingsSet({ patch: { allowPermanentDeletion: false } })
      }
      return entity
    }
    const response = await engine.execute({ planId: plan.planId, confirmationText: expected })
    if (pendingSettings !== null) await pendingSettings
    assertFail(response, 'PERMANENT_DISABLED')
    assert.equal(flipped, true)
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
    assert.equal(world.entities.has('ws1'), true, 'the registration is untouched')
  })
})

// #endregion

// #region plan lifetime (SPEC §4.4, config) ---------------------------------------------------

describe('plan lifetime', () => {
  test('an already-cancelled plan answers CANCELLED without touching the world', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const response = await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }, { signal: { aborted: true } })
    assertFail(response, 'CANCELLED')
    await assertExists(world.dirOf('ws1'), 'a cancelled plan reads nothing that matters and deletes nothing')
  })

  test('a cancellation raised during the scan aborts the plan instead of finishing it', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x', 'sub/b.txt': 'y' } }] })
    const signal = { aborted: false }
    const fsOps = {
      readdir: async (...args) => {
        signal.aborted = true
        return nodeFs.readdir(...args)
      },
    }
    const engine = world.engine({ fsOps })
    const response = await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }, { signal })
    assertFail(response, 'CANCELLED')
  })

  test('a plan is single-use', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    assertFail(await engine.execute({ planId: plan.planId }), 'PLAN_UNKNOWN')
  })

  test('an expired plan answers PLAN_EXPIRED and is consumed', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({ config: { planTtlMs: 1000 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    world.clock.advance(1001)
    assertFail(await engine.execute({ planId: plan.planId }), 'PLAN_EXPIRED')
    assertFail(await engine.execute({ planId: plan.planId }), 'PLAN_UNKNOWN')
  })

  test('a plan is still valid at exactly expiresAt (the check is strictly greater)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({ config: { planTtlMs: 1000 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    world.clock.set(plan.expiresAt)
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
  })

  test('an expired plan survives a later plan creation and answers PLAN_EXPIRED', async () => {
    // SPEC §4.4: expiry is classified at execute time, so an expired plan is still found until the
    // maxPlans bound evicts it; creating another plan must not drop it.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({ config: { planTtlMs: 1000 } })
    const stale = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    world.clock.advance(1001)
    planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assertFail(await engine.execute({ planId: stale.planId }), 'PLAN_EXPIRED')
    // Consumed even when it failed.
    assertFail(await engine.execute({ planId: stale.planId }), 'PLAN_UNKNOWN')
  })

  test('the maxPlans bound still evicts an expired plan (answers PLAN_UNKNOWN)', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }, { id: 'ws2' }] })
    const engine = world.engine({ config: { maxPlans: 2, planTtlMs: 1000 } })
    const requestFor = (id) => ({ targets: [{ kind: 'workspace', id }], mode: 'trash', includeSessions: false })
    const stale = planOf(await engine.plan(requestFor('ws1')))
    world.clock.advance(1001)
    planOf(await engine.plan(requestFor('ws2')))
    planOf(await engine.plan(requestFor('ws2'))) // evicts the oldest (expired) retained plan
    assertFail(await engine.execute({ planId: stale.planId }), 'PLAN_UNKNOWN')
  })

  test('maxPlans evicts the oldest retained plan', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }, { id: 'ws2' }, { id: 'ws3' }] })
    const engine = world.engine({ config: { maxPlans: 2 } })
    const requestFor = (id) => ({ targets: [{ kind: 'workspace', id }], mode: 'trash', includeSessions: false })
    const first = planOf(await engine.plan(requestFor('ws1')))
    const second = planOf(await engine.plan(requestFor('ws2')))
    const third = planOf(await engine.plan(requestFor('ws3')))
    assertFail(await engine.execute({ planId: first.planId }), 'PLAN_UNKNOWN')
    assert.equal((await engine.execute({ planId: second.planId })).ok, true)
    assert.equal((await engine.execute({ planId: third.planId })).ok, true)
  })

  test('a malformed execute request does not consume the plan', async () => {
    // SPEC §4.4 (amended): only a plan that was actually looked up is consumed; a BAD_REQUEST for an
    // invalid request shape (e.g. a non-string confirmationText) leaves the plan usable.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'permanent', includeSessions: false }))
    assertFail(await engine.execute({ planId: plan.planId, confirmationText: 42 }), 'BAD_REQUEST')
    // Still retained: the same id now reaches the confirmation check instead of PLAN_UNKNOWN.
    assertFail(await engine.execute({ planId: plan.planId }), 'CONFIRMATION_REQUIRED')
  })

  test('rejects malformed execute requests', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    for (const body of [null, 'x', {}, { planId: '' }, { planId: 42 }, { planId: 'nope', confirmationText: 42 }]) {
      assertFail(await engine.execute(body), 'BAD_REQUEST')
    }
  })
})

// #endregion

// #region trash routes (SPEC §4.5/§5.7) -------------------------------------------------------

describe('trash routes', () => {
  test('lists a healthy entry with its metadata and restorability', { skip: process.platform === 'win32' }, async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', title: 'proj', files: { 'a.txt': 'hello' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const response = await engine.trashList()
    assert.equal(response.ok, true)
    assertPureJson(response)
    assert.deepEqual(Object.keys(response).sort(), [
      'entries',
      'limit',
      'nextOffset',
      'offset',
      'ok',
      'query',
      'returned',
      'sort',
      'total',
      'totals',
      'truncated',
    ])
    assert.deepEqual(Object.keys(response.totals).sort(), ['bytes', 'entries'])
    assert.equal(response.entries.length, 1)
    const [entry] = response.entries
    assert.deepEqual(Object.keys(entry).sort(), TRASH_ENTRY_KEYS)
    assert.match(entry.id, /^[0-9]{8}T[0-9]{6}Z-proj-[0-9a-f]{4}$/)
    assert.equal(entry.kind, 'workspace-dir')
    assert.equal(entry.title, 'proj')
    assert.equal(entry.originalPath, world.dirOf('ws1'))
    assert.equal(entry.movedAt, world.clock.now())
    assert.equal(entry.bytes, 5)
    assert.equal(entry.files, 1)
    assert.equal(entry.dirs, 0)
    assert.equal(entry.restorable, true)
    assert.equal(entry.restorableCode, null)
    assert.equal(entry.origin, null, 'a folder entry has no session origin')
    assert.equal(entry.parentSessionId, null)
    assert.deepEqual(response.totals, { entries: 1, bytes: 5 })
    const entryStat = await fsp.stat(path.join(world.trashRoot, entry.id))
    assert.equal(entryStat.mode & 0o777, 0o700, 'trash entry directories are created with mode 0o700')
  })

  test('records the session family so a subagent log stays recognizable in the trash', async () => {
    const world = await makeWorld({
      sessions: [
        { id: 'root', cwd: '/proj', createdAt: 1000 },
        { id: 'child', cwd: '/proj', origin: 'subagent', parentSession: 'root', createdAt: 1001 },
      ],
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'root' }], mode: 'trash', includeDescendants: true }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const response = await engine.trashList()
    assert.equal(response.entries.length, 2)
    const child = response.entries.find((entry) => entry.origin === 'subagent')
    assert.ok(child, 'the subagent entry keeps its origin')
    assert.equal(child.parentSessionId, 'root')
    const root = response.entries.find((entry) => entry.origin === null)
    assert.ok(root, 'the root entry carries no origin')
    assert.equal(root.parentSessionId, null)
  })

  test('reports empty-string family fields from a hand-edited meta.json as null', async () => {
    const world = await makeWorld({ sessions: [{ id: 'solo', cwd: '/proj', createdAt: 1000 }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'solo' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    const metaPath = path.join(world.trashRoot, entry.id, 'meta.json')
    const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'))
    meta.origin = ''
    meta.parentSessionId = ''
    await fsp.writeFile(metaPath, JSON.stringify(meta))
    const [patched] = (await engine.trashList()).entries
    assert.equal(patched.origin, null, 'an empty origin string is reported as null')
    assert.equal(patched.parentSessionId, null, 'an empty parent id is reported as null')
    assert.equal(patched.restorable, true, 'the entry stays listable/restorable')
  })

  test('lists an unreadable entry instead of omitting it', async () => {
    const world = await makeWorld({})
    await fsp.mkdir(path.join(world.trashRoot, 'junk-entry', 'payload'), { recursive: true })
    await fsp.writeFile(path.join(world.trashRoot, 'junk-entry', '.dsh-cleanup-entry'), '{}\n')
    const engine = world.engine()
    const response = await engine.trashList()
    const [entry] = response.entries
    assert.equal(entry.id, 'junk-entry')
    assert.equal(entry.restorable, false)
    assert.equal(entry.restorableCode, 'RESTORE_ENTRY_UNREADABLE')
    assert.equal(entry.kind, null)
    assert.equal(entry.originalPath, null)
    assert.equal(entry.bytes, 0)
    const entryStat = await fsp.stat(path.join(world.trashRoot, 'junk-entry'))
    assert.equal(entry.movedAt, Math.floor(entryStat.mtimeMs), 'movedAt falls back to the entry directory mtime')
  })

  test('reports RESTORE_ORIGINAL_EXISTS for an entry whose original path came back', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    await fsp.mkdir(world.dirOf('ws1'))
    const list = await engine.trashList()
    assert.equal(list.entries[0].restorable, false)
    assert.equal(list.entries[0].restorableCode, 'RESTORE_ORIGINAL_EXISTS')
    const restore = await engine.trashRestore({ entryId: list.entries[0].id })
    assertFail(restore, 'RESTORE_ORIGINAL_EXISTS')
  })

  test('restores a trashed workspace directory, re-registers it and removes the entry', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello', 'sub/b.txt': 'world!' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [trashed] = await trashEntries(world)
    assert.equal(trashed.meta.version, 2)
    assert.deepEqual(trashed.meta.workspaceState, { title: 'ws1' })
    const [entry] = (await engine.trashList()).entries
    const response = await engine.trashRestore({ entryId: entry.id })
    assert.equal(response.ok, true)
    assert.deepEqual(response, {
      ok: true,
      restoredTo: entry.originalPath,
      reRegistered: true,
      stateRestored: null,
      orderRestored: null,
      membersRestored: null,
      workspaceAttached: null,
      memberOrderRestored: null,
      warnings: [],
    })
    assert.deepEqual(world.registryCalls.filter((call) => call[0] === 'create'), [['create', entry.originalPath, 'ws1']])
    await assertExists(path.join(world.dirOf('ws1'), 'a.txt'), 'restored file')
    await assertExists(path.join(world.dirOf('ws1'), 'sub', 'b.txt'), 'restored nested file')
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual((await engine.trashList()).entries, [])
  })

  test('restores a workspace as a sibling copy when its original path came back', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    await fsp.mkdir(world.dirOf('ws1'), { recursive: true })
    const [entry] = (await engine.trashList()).entries
    assert.equal(entry.restorableCode, 'RESTORE_ORIGINAL_EXISTS')
    const response = await engine.trashRestore({ entryId: entry.id, restoreMode: 'sibling' })
    assert.equal(response.ok, true)
    const sibling = `${entry.originalPath} (restored)`
    assert.equal(response.restoredTo, sibling)
    assert.equal(response.reRegistered, true)
    await assertExists(path.join(sibling, 'a.txt'), 'restored sibling file')
    assert.deepEqual(world.registryCalls.filter((call) => call[0] === 'create'), [['create', sibling, 'ws1']])
  })

  test('restores the pin or archive registry set a trashed session recorded', async () => {
    for (const [state, expectedCall] of [['pinned', ['pin', 's1']], ['archived', ['archive', 's1']]]) {
      const world = await makeWorld({
        sessions: [{ id: 's1', content: 'log\n' }],
        pinned: state === 'pinned' ? ['s1'] : [],
        archived: state === 'archived' ? ['s1'] : [],
      })
      const engine = world.engine()
      const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
      assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
      const [trashed] = await trashEntries(world)
      assert.deepEqual(trashed.meta.sessionState, {
        pinned: state === 'pinned',
        archived: state === 'archived',
      })
      const [entry] = (await engine.trashList()).entries
      const response = await engine.trashRestore({ entryId: entry.id })
      assert.equal(response.ok, true)
      assert.deepEqual(response.stateRestored, {
        pinned: state === 'pinned',
        archived: state === 'archived',
      })
      assert.deepEqual(response.warnings, [])
      assert.ok(world.registryCalls.some((call) => call[0] === expectedCall[0] && call[1] === 's1'), `expected ${expectedCall[0]} call`)
    }
  })

  test('refuses a sibling restore for a session log directory', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    const response = await engine.trashRestore({ entryId: entry.id, restoreMode: 'sibling' })
    assertFail(response, 'RESTORE_FAILED')
    assert.match(response.error.message, /workspace-directory/)
    await assertExists(path.join(world.trashRoot, entry.id, 'payload'), 'payload stays in the trash')
  })

  test('rejects an unknown restoreMode instead of guessing', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    const response = await engine.trashRestore({ entryId: entry.id, restoreMode: 'copy' })
    assertFail(response, 'BAD_REQUEST')
    assert.match(response.error.message, /restoreMode/)
  })

  test('restores a v1 entry written by 0.6.2 and reports no recorded state', async () => {
    const world = await makeWorld({})
    const entryId = '2026-01-01-000000-legacy'
    const entryDir = path.join(world.trashRoot, entryId)
    const originalPath = path.join(world.root, 'legacy-workspace')
    await fsp.mkdir(path.join(entryDir, 'payload'), { recursive: true })
    await fsp.writeFile(path.join(entryDir, 'payload', 'file.txt'), 'legacy\n')
    await fsp.writeFile(path.join(entryDir, '.dsh-cleanup-entry'), `${JSON.stringify({ plugin: 'dsh-cleanup', version: 1 })}\n`)
    await fsp.writeFile(path.join(entryDir, 'meta.json'), `${JSON.stringify({
      version: 1,
      kind: 'workspace-dir',
      title: 'legacy',
      originalPath,
      movedAt: 1000,
      bytes: 7,
      files: 1,
      dirs: 0,
      workspaceId: 'ws-legacy',
    })}\n`)
    await fsp.mkdir(path.dirname(originalPath), { recursive: true })
    const engine = world.engine()
    const list = await engine.trashList()
    assert.equal(list.entries.length, 1)
    assert.equal(list.entries[0].restorable, true)
    const response = await engine.trashRestore({ entryId })
    assert.equal(response.ok, true)
    assert.equal(response.restoredTo, originalPath)
    assert.equal(response.reRegistered, true)
    assert.equal(response.stateRestored, null)
    await assertExists(path.join(originalPath, 'file.txt'), 'legacy payload restored')
  })

  test('a restore whose Host cannot re-register the workspace still restores the files and warns', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    const legacyRegistry = {
      list: () => [...world.entities.values()],
      get: (id) => world.entities.get(id),
      delete: async (id) => {
        world.registryCalls.push(['delete', id])
        world.entities.delete(id)
      },
      unpinSession: async (id) => {
        world.registryCalls.push(['unpin', id])
      },
      unarchiveSession: async (id) => {
        world.registryCalls.push(['unarchive', id])
      },
      archivedSessionIds: [],
      pinnedSessionIds: [],
    }
    const engine = world.engine({ workspaceRegistry: legacyRegistry })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    const response = await engine.trashRestore({ entryId: entry.id })
    assert.equal(response.ok, true)
    assert.equal(response.reRegistered, false)
    assert.equal(response.warnings.length, 1)
    assert.equal(response.warnings[0].code, 'RESTORE_REGISTER_UNSUPPORTED')
    assert.match(response.warnings[0].message, /cannot register a workspace again/)
    await assertExists(path.join(world.dirOf('ws1'), 'a.txt'), 'the files are restored even when re-registration is unavailable')
  })

  test('refuses to restore when the original parent directory is gone', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    await fsp.rm(path.join(world.root, 'workspaces'), { recursive: true, force: true })
    const response = await engine.trashRestore({ entryId: entry.id })
    assertFail(response, 'RESTORE_FAILED')
    assert.match(response.error.message, /parent directory/)
  })

  test('rejects unknown and malformed trash entry ids', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    assertFail(await engine.trashRestore({ entryId: 'nope' }), 'TRASH_ENTRY_UNKNOWN')
    assertFail(await engine.trashRestore({ entryId: '..' }), 'TRASH_ENTRY_UNKNOWN')
    assertFail(await engine.trashRestore({ entryId: 'a/b' }), 'TRASH_ENTRY_UNKNOWN')
    assertFail(await engine.trashRestore({}), 'BAD_REQUEST')
    assertFail(await engine.trashRestore('x'), 'BAD_REQUEST')
    assertFail(await engine.trashRestore({ entryId: '' }), 'BAD_REQUEST')
  })

  test('an unreadable entry cannot be restored', async () => {
    const world = await makeWorld({})
    await fsp.mkdir(path.join(world.trashRoot, 'junk-entry', 'payload'), { recursive: true })
    await fsp.writeFile(path.join(world.trashRoot, 'junk-entry', '.dsh-cleanup-entry'), '{}\n')
    const engine = world.engine()
    assertFail(await engine.trashRestore({ entryId: 'junk-entry' }), 'RESTORE_FAILED')
  })

  test('purging requires explicit entryIds or a reviewed purge plan, never a bare body', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }, { id: 'ws2', files: { 'b.txt': 'world' } }] })
    const engine = world.engine()
    const plan1 = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan1.planId })).ok, true)
    const plan2 = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws2' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan2.planId })).ok, true)
    const entries = (await engine.trashList()).entries
    assert.equal(entries.length, 2)
    const [first, second] = entries
    // "no entryIds" used to mean "empty the whole trash"; it is now a BAD_REQUEST.
    assertFail(await engine.trashPurge({}), 'BAD_REQUEST')
    assert.equal((await engine.trashList()).entries.length, 2, 'an implicit purge must not remove anything')
    // The old bare `{ all: true }` is refused too: emptying the trash needs a preview token.
    assertFail(await engine.trashPurge({ all: true }), 'BAD_REQUEST')
    assert.equal((await engine.trashList()).entries.length, 2, 'a bare all must not remove anything')
    const partial = await engine.trashPurge({ entryIds: [first.id] })
    assert.equal(partial.ok, true)
    assert.equal(partial.purged, 1)
    assert.equal(partial.bytes, first.bytes)
    assert.deepEqual(partial.results, [{ id: first.id, status: 'purged', bytes: first.bytes }])
    assert.equal(partial.failed, 0)
    assert.equal(partial.missing, 0)
    assert.deepEqual((await engine.trashList()).entries.map((entry) => entry.id), [second.id])
    const rest = await purgeAll(engine)
    assert.equal(rest.purged, 1)
    assert.equal(rest.bytes, second.bytes)
    assert.equal(typeof rest.purgePlanId, 'string')
    assert.deepEqual(rest.results, [{ id: second.id, status: 'purged', bytes: second.bytes }])
    assert.deepEqual((await engine.trashList()).entries, [])
    assert.deepEqual(await trashEntries(world), [])
  })

  test('purge reports unknown ids as missing and treats an empty list as "purge nothing"', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const missing = await engine.trashPurge({ entryIds: ['nope'] })
    assert.equal(missing.ok, true)
    assert.equal(missing.purged, 0)
    assert.equal(missing.bytes, 0)
    assert.equal(missing.missing, 1)
    assert.equal(missing.results[0].status, 'missing')
    assert.equal(missing.results[0].code, 'TRASH_ENTRY_UNKNOWN')
    assert.equal((await engine.trashList()).entries.length, 1)
    const empty = await engine.trashPurge({ entryIds: [] })
    assert.equal(empty.ok, true)
    assert.equal(empty.purged, 0)
    assert.deepEqual(empty.results, [])
    assert.equal((await engine.trashList()).entries.length, 1)
  })

  test('rejects malformed purge requests', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    for (const body of [
      null,
      'x',
      {},
      { all: 'yes' },
      { entryIds: 'a' },
      { entryIds: [1] },
      { all: true, preview: 'yes' },
      { all: true, preview: true, entryIds: [] },
      { all: true, preview: true, purgePlanId: 'x' },
      { all: true, purgePlanId: '' },
      { all: true, purgePlanId: 42 },
      { all: false, preview: true },
      { all: true, entryIds: [] },
      { all: true, purgePlanId: 'x', extra: true },
    ]) {
      assertFail(await engine.trashPurge(body), 'BAD_REQUEST')
    }
  })

  test('an absent trash root lists no entries and refuses an implicit purge', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    const listed = await engine.trashList()
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.entries, [])
    assert.deepEqual(listed.totals, { entries: 0, bytes: 0 })
    assert.equal(listed.total, 0)
    const preview = await engine.trashPurge({ all: true, preview: true })
    assert.equal(preview.ok, true)
    assert.equal(preview.entries, 0)
    assert.equal(preview.bytes, 0)
    assert.equal(typeof preview.purgePlanId, 'string')
    assert.ok(preview.expiresAt > world.clock.now())
    const purged = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(purged.ok, true)
    assert.equal(purged.purged, 0)
    assert.equal(purged.bytes, 0)
    assertFail(await engine.trashPurge({}), 'BAD_REQUEST')
  })
})

// #endregion

// #region trash reliability (0.6.5 item 2) ----------------------------------------------------

describe('trash list query and pagination', () => {
  test('sorts, filters and pages with exact totals', async () => {
    const world = await makeWorld({})
    await writeTrashEntry(world, 'entry-a', { bytes: 10, movedAt: 1000 })
    await writeTrashEntry(world, 'entry-b', { bytes: 20, movedAt: 2000 })
    await writeTrashEntry(world, 'entry-c', { bytes: 30, movedAt: 3000 })
    const engine = world.engine()

    const defaults = await engine.trashList()
    assert.deepEqual(defaults.entries.map((entry) => entry.id), ['entry-c', 'entry-b', 'entry-a'])
    assert.deepEqual(defaults.totals, { entries: 3, bytes: 60 })
    assert.equal(defaults.total, 3)
    assert.equal(defaults.offset, 0)
    assert.equal(defaults.limit, 2000)
    assert.equal(defaults.returned, 3)
    assert.equal(defaults.truncated, false)
    assert.equal(defaults.nextOffset, null)
    assert.equal(defaults.sort, 'newest')
    assert.equal(defaults.query, '')

    const oldestPage = await engine.trashList({ sort: 'oldest', offset: 1, limit: 1 })
    assert.deepEqual(oldestPage.entries.map((entry) => entry.id), ['entry-b'])
    assert.deepEqual(oldestPage.totals, { entries: 3, bytes: 60 })
    assert.equal(oldestPage.returned, 1)
    assert.equal(oldestPage.truncated, true)
    assert.equal(oldestPage.nextOffset, 2)

    const largest = await engine.trashList({ sort: 'largest', limit: 2 })
    assert.deepEqual(largest.entries.map((entry) => entry.id), ['entry-c', 'entry-b'])
    assert.deepEqual(largest.totals, { entries: 3, bytes: 60 })
    assert.equal(largest.truncated, true)

    const byTitle = await engine.trashList({ sort: 'title', limit: 2 })
    assert.deepEqual(byTitle.entries.map((entry) => entry.id), ['entry-a', 'entry-b'])

    const filtered = await engine.trashList({ query: 'ENTRY-B' })
    assert.deepEqual(filtered.entries.map((entry) => entry.id), ['entry-b'])
    assert.deepEqual(filtered.totals, { entries: 1, bytes: 20 })
    assert.equal(filtered.total, 1)
    assert.equal(filtered.truncated, false)
    assert.equal(filtered.query, 'ENTRY-B')

    const beyond = await engine.trashList({ offset: 10, limit: 5 })
    assert.deepEqual(beyond.entries, [])
    assert.equal(beyond.total, 3)
    assert.equal(beyond.truncated, false)
    assert.equal(beyond.nextOffset, null)
  })

  test('rejects malformed list queries', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    for (const body of [
      'x',
      { offset: -1 },
      { offset: 1.5 },
      { limit: 0 },
      { limit: 2001 },
      { sort: 'biggest' },
      { query: 42 },
      { query: 'x'.repeat(201) },
      { unknown: true },
    ]) {
      assertFail(await engine.trashList(body), 'BAD_REQUEST', JSON.stringify(body))
    }
  })

  test('inventory keeps its bounded cap while trash.list pages past it with exact totals', async () => {
    const world = await makeWorld({})
    for (let index = 0; index < 2001; index += 1) {
      const entryDir = path.join(world.trashRoot, `cap-${String(index).padStart(4, '0')}`)
      await fsp.mkdir(entryDir, { recursive: true })
      await fsp.writeFile(path.join(entryDir, '.dsh-cleanup-entry'), '{}\n')
    }
    const engine = world.engine()
    const inventory = await engine.inventory()
    assert.equal(inventory.trash.entries, 2000, 'the overview stays bounded')
    assert.equal(inventory.trash.truncated, true, 'the overview says its counts are lower bounds')

    const first = await engine.trashList()
    assert.equal(first.total, 2001, 'the trash list totals the whole trash, not just the page')
    assert.equal(first.returned, 2000)
    assert.equal(first.truncated, true)
    assert.equal(first.nextOffset, 2000)
    const rest = await engine.trashList({ offset: 2000 })
    assert.equal(rest.returned, 1)
    assert.equal(rest.total, 2001)
    assert.equal(rest.truncated, false)
    assert.equal(rest.nextOffset, null)
  })

  test('inventory.trash marks an unreadable entry meta as an incomplete byte total', async () => {
    // The overview header prints `>=` when the byte total is a lower bound. An entry whose meta
    // cannot be read contributes 0 bytes, so the total must be reported as incomplete rather than
    // exact — the same fact trash.list already reports.
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'abc' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = await trashEntries(world)
    await fsp.rm(path.join(entry.entryDir, 'meta.json'))
    const inventory = await engine.inventory()
    assert.equal(inventory.trash.entries, 1)
    assert.equal(inventory.trash.bytesComplete, false, 'the overview reports its byte total as a lower bound')
    const listed = await engine.trashList()
    assert.equal(listed.bytesComplete, false, 'trash.list already reported the same fact')
  })
})

describe('trash current-root validation', () => {
  test('a not-yet-created legitimate trash root is an empty trash, not an error', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    const listed = await engine.trashList()
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.entries, [])
    assert.equal(listed.total, 0)
    assert.equal((await engine.inventory()).trash.entries, 0)
    const preview = await engine.trashPurge({ all: true, preview: true })
    assert.equal(preview.ok, true)
    assert.equal(preview.entries, 0)
  })

  test('list, inventory, restore, purge and open all validate the current root', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const trashRoot = path.join(world.dirOf('ws1'), '.trash')
    const engine = world.engine({
      config: { trashRoot },
      platform: 'darwin',
      openDirectory: async () => {},
    })
    assertFail(await engine.trashList(), 'TRASH_UNAVAILABLE')
    assertFail(await engine.trashRestore({ entryId: 'nope' }), 'TRASH_UNAVAILABLE')
    assertFail(await engine.trashPurge({ entryIds: [] }), 'TRASH_UNAVAILABLE')
    assertFail(await engine.trashPurge({ all: true, preview: true }), 'TRASH_UNAVAILABLE')
    assertFail(await engine.open({ kind: 'trash', id: 'nope' }), 'TRASH_UNAVAILABLE')
    const inventory = await engine.inventory()
    assert.equal(inventory.ok, true)
    assert.equal(inventory.trash.entries, 0)
    assert.equal(inventory.trash.unavailable, true)
    assert.equal(inventory.trash.code, 'TRASH_UNAVAILABLE')
  })
})

describe('trash purge review protocol', () => {
  test('preview freezes the set and execution does not grow it', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws1', files: { 'a.txt': 'a' } },
        { id: 'ws2', files: { 'b.txt': 'b' } },
        { id: 'ws3', files: { 'c.txt': 'c' } },
      ],
    })
    const engine = world.engine()
    for (const id of ['ws1', 'ws2']) {
      const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id }], mode: 'trash', includeSessions: false }))
      assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    }
    assertFail(await engine.trashPurge({ all: true }), 'BAD_REQUEST')
    assert.equal((await engine.trashList()).entries.length, 2)

    const preview = await engine.trashPurge({ all: true, preview: true })
    assert.equal(preview.ok, true)
    assert.equal(typeof preview.purgePlanId, 'string')
    assert.equal(preview.entries, 2)
    assert.equal(preview.bytes, 2)
    assert.ok(preview.expiresAt > world.clock.now())
    assert.equal((await engine.trashList()).entries.length, 2, 'a preview deletes nothing')

    const latePlan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws3' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: latePlan.planId })).ok, true)
    assert.equal((await engine.trashList()).entries.length, 3)

    const executed = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(executed.ok, true)
    assert.equal(executed.purged, 2)
    assert.equal(executed.bytes, 2)
    assert.equal(executed.failed, 0)
    assert.equal(executed.missing, 0)
    assert.equal(executed.retryable, false)
    assert.equal(executed.purgePlanId, preview.purgePlanId)
    const remaining = (await engine.trashList()).entries
    assert.deepEqual(remaining.map((entry) => entry.title), ['ws3'], 'an entry created after the preview was not authorized')
    assertFail(await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId }), 'PLAN_UNKNOWN', 'the completed plan is single-use')
  })

  test('expired purge plans are refused without deleting anything', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'a' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const preview = await engine.trashPurge({ all: true, preview: true })
    world.clock.advance(300_001)
    assertFail(await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId }), 'PLAN_EXPIRED')
    assert.equal((await engine.trashList()).entries.length, 1, 'an expired plan deletes nothing')
  })

  test('a replaced trash root invalidates the plan and never deletes from the new root', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws1', files: { 'a.txt': 'a' } },
        { id: 'ws2', files: { 'b.txt': 'b' } },
      ],
    })
    const engine = world.engine()
    const first = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: first.planId })).ok, true)
    const preview = await engine.trashPurge({ all: true, preview: true })
    assert.equal(preview.entries, 1)

    // Replace the trash directory with a different object at the same path.
    await fsp.rm(world.trashRoot, { recursive: true, force: true })
    const second = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws2' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: second.planId })).ok, true)
    assert.equal((await engine.trashList()).entries.length, 1)

    assertFail(await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId }), 'STATE_CHANGED')
    assert.equal((await engine.trashList()).entries.length, 1, 'the new root entry survives')
    assertFail(await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId }), 'PLAN_UNKNOWN', 'a root-bound plan is discarded')
  })

  test('a first-delete failure is rolled back to a restorable entry and retries on the same plan', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    let failTombstone = true
    const engine = world.engine({
      fsOps: {
        unlink: async (target, ...rest) => {
          if (failTombstone && String(target).includes(`${path.sep}payload.purging${path.sep}`)) {
            failTombstone = false
            throw Object.assign(new Error('EIO: injected unlink failure'), { code: 'EIO' })
          }
          return nodeFs.unlink(target, ...rest)
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    const entryDir = path.join(world.trashRoot, entry.id)
    const preview = await engine.trashPurge({ all: true, preview: true })
    assert.equal(preview.entries, 1)

    const failed = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(failed.ok, true)
    assert.equal(failed.purged, 0)
    assert.equal(failed.failed, 1)
    assert.equal(failed.retryable, true)
    assert.equal(failed.results[0].status, 'failed')
    assert.equal(failed.results[0].code, 'IO_ERROR')
    const failedAudit = (await readAudit(world)).filter((record) => record.action === 'purge').pop()
    assert.equal(failedAudit.status, 'failed')
    assert.equal(failedAudit.code, 'IO_ERROR')
    assert.equal(failedAudit.failed, 1)
    assert.equal(failedAudit.skipped, 0)
    // The injected failure hit before any file was removed, so the payload rename is rolled back:
    // the entry stays fully restorable instead of becoming an unrestorable tombstone for nothing.
    await assertExists(path.join(entryDir, 'payload', 'a.txt'))
    await assertGone(path.join(entryDir, 'payload.purging'))
    await assertExists(path.join(entryDir, 'meta.json'))
    await assertExists(path.join(entryDir, '.dsh-cleanup-entry'))

    const [partial] = (await engine.trashList()).entries
    assert.equal(partial.id, entry.id)
    assert.equal(partial.restorable, true)
    assert.equal(partial.restorableCode, null)
    assert.equal(partial.partialPurge, undefined)

    const retried = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(retried.ok, true)
    assert.equal(retried.purged, 1)
    assert.equal(retried.failed, 0)
    assert.equal(retried.retryable, false)
    assert.deepEqual(await engine.trashList(), {
      ok: true,
      entries: [],
      totals: { entries: 0, bytes: 0 },
      total: 0,
      offset: 0,
      limit: 2000,
      returned: 0,
      truncated: false,
      nextOffset: null,
      sort: 'newest',
      query: '',
    })
    assertFail(await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId }), 'PLAN_UNKNOWN')
    await assertGone(entryDir)
  })

  test('a purge interrupted while removing metadata retries only the failed entry', async () => {
    const world = await makeWorld({ sessions: [{ id: 'left' }, { id: 'right' }] })
    let failedEntryDir = null
    let blockMetadata = false
    const engine = world.engine({
      fsOps: {
      unlink: async (target, ...rest) => {
        if (blockMetadata && target === path.join(failedEntryDir, 'meta.json')) {
          throw Object.assign(new Error('metadata temporarily unavailable'), { code: 'EIO' })
        }
        return nodeFs.unlink(target, ...rest)
      },
      }
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'left' }, { kind: 'session', id: 'right' }] }))
    const done = await engine.execute({ planId: plan.planId })
    const [left, right] = done.result.items
    failedEntryDir = left.movedTo
    const preview = await engine.trashPurge({ all: true, preview: true })
    blockMetadata = true
    const first = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(first.results.find((item) => item.id === right.entryId).status, 'purged')
    assert.equal(first.results.find((item) => item.id === left.entryId).status, 'failed')
    const [partial] = (await engine.trashList()).entries
    assert.equal(partial.id, left.entryId)
    assert.equal(partial.partialPurge, true)
    assert.equal(partial.restorable, false)
    blockMetadata = false
    const retried = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.deepEqual(retried.results.map((item) => [item.id, item.status]), [[left.entryId, 'purged']])
  })

  test('explicit entryIds return a per-entry outcome in request order', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws1', files: { 'a.txt': 'a' } },
        { id: 'ws2', files: { 'b.txt': 'b' } },
      ],
    })
    const engine = world.engine()
    for (const id of ['ws1', 'ws2']) {
      const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id }], mode: 'trash', includeSessions: false }))
      assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    }
    const [first, second] = (await engine.trashList()).entries
    const response = await engine.trashPurge({ entryIds: [first.id, 'nope', second.id] })
    assert.equal(response.ok, true)
    assert.equal(response.purged, 2)
    assert.equal(response.bytes, first.bytes + second.bytes)
    assert.equal(response.failed, 0)
    assert.equal(response.missing, 1)
    assert.deepEqual(response.results.map((result) => result.status), ['purged', 'missing', 'purged'])
    assert.deepEqual(response.results.map((result) => result.id), [first.id, 'nope', second.id])
    assert.deepEqual((await engine.trashList()).entries, [])
  })
})

describe('trash restore: workspace order and members', () => {
  test('restores the workspace order and attaches members restored afterwards', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws-a', files: { 'a.txt': 'a' } },
        { id: 'ws-b', files: { 'b.txt': 'b' }, sessionIds: ['s1', 's2'] },
        { id: 'ws-c', files: { 'c.txt': 'c' } },
      ],
      sessions: [
        { id: 's1', content: 's1\n', createdAt: 1000 },
        { id: 's2', content: 's2\n', createdAt: 1001 },
      ],
    })
    for (const id of ['s1', 's2']) world.snapshot(id).header.cwd = world.dirOf('ws-b')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws-b' }], mode: 'trash', includeSessions: true }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)

    const entries = await trashEntries(world)
    const workspaceEntry = entries.find((entry) => entry.meta?.kind === 'workspace-dir')
    assert.ok(workspaceEntry)
    assert.deepEqual(workspaceEntry.meta.workspaceState, {
      title: 'ws-b',
      sessionIds: ['s1', 's2'],
      workspaceOrder: ['ws-a', 'ws-b', 'ws-c'],
    })
    const sessionEntries = entries.filter((entry) => entry.meta?.kind === 'session')
    assert.equal(sessionEntries.length, 2)
    assert.deepEqual(sessionEntries.map((entry) => entry.meta.workspaceMemberState?.workspacePath), [world.dirOf('ws-b'), world.dirOf('ws-b')])

    const restoredWorkspace = await engine.trashRestore({ entryId: workspaceEntry.entryId })
    assert.equal(restoredWorkspace.ok, true)
    assert.equal(restoredWorkspace.reRegistered, true)
    assert.equal(restoredWorkspace.orderRestored, true)
    assert.deepEqual(restoredWorkspace.membersRestored, { total: 2, attached: 0, missing: 2, failed: 0 })
    assert.deepEqual([...world.entities.keys()], ['ws-a', 'restored-ws-1', 'ws-c'])

    for (const entry of sessionEntries) {
      const response = await engine.trashRestore({ entryId: entry.entryId })
      assert.equal(response.ok, true)
      assert.equal(response.workspaceAttached, true)
    }
    assert.deepEqual(world.entities.get('restored-ws-1').sessionIds, ['s1', 's2'])
  })

  test('a restored workspace attaches its already-restored members in the recorded order', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws-a' },
        { id: 'ws-b', sessionIds: ['s2', 's1'] },
      ],
      sessions: [
        { id: 's1', content: 's1\n', createdAt: 1000 },
        { id: 's2', content: 's2\n', createdAt: 1001 },
      ],
    })
    for (const id of ['s1', 's2']) world.snapshot(id).header.cwd = world.dirOf('ws-b')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws-b' }], mode: 'trash', includeSessions: true }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const entries = await trashEntries(world)
    const workspaceEntry = entries.find((entry) => entry.meta?.kind === 'workspace-dir')
    const sessionEntries = entries.filter((entry) => entry.meta?.kind === 'session')
    for (const entry of sessionEntries) {
      const response = await engine.trashRestore({ entryId: entry.entryId })
      assert.equal(response.ok, true)
      assert.equal(response.workspaceAttached, null, 'the workspace registration is still absent')
    }
    const restored = await engine.trashRestore({ entryId: workspaceEntry.entryId })
    assert.equal(restored.ok, true)
    assert.equal(restored.orderRestored, true)
    assert.deepEqual(restored.membersRestored, { total: 2, attached: 2, missing: 0, failed: 0 })
    assert.deepEqual(world.entities.get('restored-ws-1').sessionIds, ['s2', 's1'])
  })

  test('a workspace past the order cap still records the anchor window around itself', async () => {
    const workspaces = Array.from({ length: 502 }, (_, index) => ({
      id: `ws-${String(index).padStart(3, '0')}`,
      // Only the reviewed workspace needs a real directory; every other registration supplies order.
      create: index === 500,
    }))
    const world = await makeWorld({ workspaces })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws-500' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const workspaceEntry = (await trashEntries(world)).find((entry) => entry.meta?.kind === 'workspace-dir')
    assert.ok(workspaceEntry)
    const recordedOrder = workspaceEntry.meta.workspaceState.workspaceOrder
    assert.ok(recordedOrder.includes('ws-500'), 'the recorded window must name the deleted registration')
    assert.ok(recordedOrder.length <= 500)

    const restored = await engine.trashRestore({ entryId: workspaceEntry.entryId })
    assert.equal(restored.ok, true)
    assert.equal(restored.orderRestored, true)
    const order = [...world.entities.keys()]
    assert.equal(order.indexOf('restored-ws-1'), order.indexOf('ws-499') + 1)
    assert.equal(order.indexOf('ws-501'), order.indexOf('restored-ws-1') + 1)
  })

  test('a member snapshot beyond the cap reports the real total and the omitted count', async () => {
    const members = Array.from({ length: 1001 }, (_, index) => `m-${index}`)
    const world = await makeWorld({ workspaces: [{ id: 'ws-big', sessionIds: members }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws-big' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const workspaceEntry = (await trashEntries(world)).find((entry) => entry.meta?.kind === 'workspace-dir')
    assert.ok(workspaceEntry)
    assert.equal(workspaceEntry.meta.workspaceState.sessionIds.length, 1000)
    assert.equal(workspaceEntry.meta.workspaceState.memberTotal, 1001)

    const restored = await engine.trashRestore({ entryId: workspaceEntry.entryId })
    assert.equal(restored.ok, true)
    assert.deepEqual(restored.membersRestored, { total: 1001, omitted: 1, attached: 0, missing: 1000, failed: 0 })
  })

  test('a session outside the first 1000 members keeps its registry neighbours', async () => {
    const members = Array.from({ length: 1002 }, (_, index) => `m-${index}`)
    const world = await makeWorld({
      workspaces: [{ id: 'ws-big', sessionIds: members }],
      sessions: [{ id: 'm-1001', content: 'tail\n' }],
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 'm-1001' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const sessionEntry = (await trashEntries(world)).find((entry) => entry.meta?.kind === 'session')
    assert.ok(sessionEntry)
    assert.deepEqual(sessionEntry.meta.workspaceMemberState, {
      workspacePath: world.dirOf('ws-big'),
      before: 'm-1000',
      after: null,
    })
  })

  test('an unavailable workspace ordering API restores the files and reports a structured warning', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws-a', files: { 'a.txt': 'a' } },
        { id: 'ws-b', files: { 'b.txt': 'b' } },
      ],
    })
    const legacyRegistry = {
      list: world.registry.list,
      get: world.registry.get,
      delete: world.registry.delete,
      create: world.registry.create,
      unpinSession: world.registry.unpinSession,
      unarchiveSession: world.registry.unarchiveSession,
      archivedSessionIds: [],
      pinnedSessionIds: [],
    }
    const engine = world.engine({ workspaceRegistry: legacyRegistry })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws-b' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    const response = await engine.trashRestore({ entryId: entry.id })
    assert.equal(response.ok, true)
    assert.equal(response.reRegistered, true)
    assert.equal(response.orderRestored, false)
    assert.equal(response.warnings.length, 1)
    assert.equal(response.warnings[0].code, 'RESTORE_ORDER_UNSUPPORTED')
    await assertExists(path.join(world.dirOf('ws-b'), 'b.txt'))
  })

  test('a v2 title-only workspace entry restores without claiming member or order state', async () => {
    const world = await makeWorld({})
    const entryId = 'legacy-v2-workspace'
    const entryDir = path.join(world.trashRoot, entryId)
    const originalPath = path.join(world.root, 'workspaces', 'legacy-v2')
    await fsp.mkdir(path.join(entryDir, 'payload'), { recursive: true })
    await fsp.writeFile(path.join(entryDir, 'payload', 'file.txt'), 'legacy\n')
    await fsp.writeFile(path.join(entryDir, '.dsh-cleanup-entry'), `${JSON.stringify({ plugin: 'dsh-cleanup', version: 2 })}\n`)
    await fsp.writeFile(path.join(entryDir, 'meta.json'), `${JSON.stringify({
      version: 2,
      kind: 'workspace-dir',
      title: 'legacy-v2',
      originalPath,
      movedAt: 1000,
      bytes: 7,
      files: 1,
      dirs: 0,
      workspaceId: 'ws-legacy',
      workspaceState: { title: 'legacy-v2' },
    })}\n`)
    await fsp.mkdir(path.dirname(originalPath), { recursive: true })
    const engine = world.engine()
    const response = await engine.trashRestore({ entryId })
    assert.equal(response.ok, true)
    assert.equal(response.reRegistered, true)
    assert.equal(response.orderRestored, null)
    assert.equal(response.membersRestored, null)
    assert.deepEqual(response.warnings, [])
  })
})

// #endregion

// #region hardening regressions ----------------------------------------------------------------

describe('hardening regressions (0.4.0)', () => {
  test('a trash-entry metadata write failure moves nothing and reports it (prepare before move)', async () => {
    // The entry is fully prepared (ownership marker + metadata) before the payload moves. A failed
    // metadata write therefore happens while the user's data is still in place: the allocation is
    // discarded and the error says nothing moved. This supersedes the old rollback design, whose
    // double-fault case could leave the only copy of the data in an unreadable entry.
    const world = await makeWorld({ workspaces: [{ id: 'ws1', title: 'proj', files: { 'a.txt': 'important' } }] })
    const fsOps = {
      writeFile: async (target, ...rest) => {
        if (String(target).endsWith('meta.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return nodeFs.writeFile(target, ...rest)
      },
    }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const response = await engine.execute({ planId: plan.planId })
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /nothing was moved/)
    // The user's directory is untouched, no trash entry is left behind, and the registration stays.
    await assertExists(path.join(world.dirOf('ws1'), 'a.txt'), 'the workspace directory is untouched')
    assert.equal(await fsp.readFile(path.join(world.dirOf('ws1'), 'a.txt'), 'utf8'), 'important')
    assert.deepEqual(await trashEntries(world), [])
    assert.equal(world.entities.has('ws1'), true)
    assert.deepEqual(response.result.totals, { trashed: 0, deleted: 0, failed: 1, bytes: 0 })
  })

  test('a project directory swapped for a symlink after planning answers STATE_CHANGED and deletes nothing', async () => {
    // A plan is a promise about a directory. Moving the project directory away and replacing it with
    // a symlink to a victim tree must not redirect the deletion into the victim.
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'real-log\n' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const realSessionDir = world.dirOfSession('s1')
    const projectDir = path.dirname(realSessionDir)
    const movedDir = path.join(world.root, 'moved-project')
    await fsp.rename(projectDir, movedDir)
    const victim = path.join(world.root, 'victim')
    await fsp.mkdir(path.join(victim, 's1'), { recursive: true })
    await fsp.writeFile(path.join(victim, 's1', 'victim.txt'), 'keep me')
    await fsp.symlink(victim, projectDir, 'dir')
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.ok(response.error.details.reasons.some((reason) => reason.code === 'PATH_CHANGED' && reason.sessionId === 's1'))
    assert.equal(await fsp.readFile(path.join(victim, 's1', 'victim.txt'), 'utf8'), 'keep me', 'the victim tree is untouched')
    assert.match(await fsp.readFile(path.join(movedDir, 's1', 'log.jsonl'), 'utf8'), /real-log/, 'the real log is intact')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a trashRoot inside a workspace is refused before use and permanent deletion of that workspace stays blocked', async () => {
    // 0.6.5 (backlog 2.5): a trash root overlapping a registered workspace is rejected at use, so no
    // recoverable entry can ever land inside a workspace; the containment blocker remains as defence in depth.
    const world = await makeWorld({ workspaces: [{ id: 'outer', files: { 'keep.txt': 'x' } }, { id: 'other', files: { 'o.txt': 'y' } }] })
    const trashRoot = path.join(world.dirOf('outer'), '.trash')
    const engine = world.engine({ config: { trashRoot } })
    const otherPlan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'other' }], mode: 'trash', includeSessions: false }))
    const executed = await engine.execute({ planId: otherPlan.planId })
    const codes = executed.ok
      ? executed.result.items.map((item) => item.error?.code)
      : [executed.error.code]
    assert.ok(codes.includes('TRASH_UNAVAILABLE'), `expected TRASH_UNAVAILABLE, got ${JSON.stringify(executed)}`)
    await assertExists(path.join(world.dirOf('other'), 'o.txt'), 'nothing moved')
    await assert.rejects(fsp.stat(trashRoot), { code: 'ENOENT' })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'outer' }], mode: 'permanent', includeSessions: false }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['PATH_PROTECTED'])
    assert.match(plan.blockers[0].message, /contains the cleanup trash/)
    assertFail(await engine.execute({ planId: plan.planId, confirmationText: plan.confirmation.expected }), 'STATE_CHANGED')
    await assertExists(world.dirOf('outer'), 'workspace holding the trash')
  })

  test('a session that becomes live after admission fails alone with SESSION_LIVE and keeps its log', async () => {
    // Admission is a snapshot; the session can be resumed while a batch is executing. The per-item
    // re-check immediately before the mutation must catch it.
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    world.registry.unpinSession = async (id) => {
      world.liveStore.set(id, { id })
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true, 'one item failing must not fail the whole batch')
    const [item] = response.result.items
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'SESSION_LIVE')
    await assertExists(world.dirOfSession('s1'), 'the live session log is left in place')
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual(response.result.totals, { trashed: 0, deleted: 0, failed: 1, bytes: 0 })
  })

  test('admitting an 8-session plan costs one persistence listing and no per-session stat()', async () => {
    // The JSONL backend locates a session by scanning every project directory, so a stat() per
    // planned session stalls the destructive flow. Admission must build the id map from one list().
    const specs = []
    for (let index = 1; index <= 8; index += 1) specs.push({ id: `s${index}`, content: 'x', createdAt: index })
    const world = await makeWorld({ sessions: specs })
    const counters = { list: 0, stat: 0 }
    const persistence = {
      list: async () => {
        counters.list += 1
        return [...world.snapshots.values()]
      },
      stat: async (id) => {
        counters.stat += 1
        return world.snapshots.get(id)
      },
    }
    const engine = world.engine({ sessionPersistence: persistence })
    const plan = planOf(await engine.plan({ targets: specs.map((spec) => ({ kind: 'session', id: spec.id })), mode: 'trash' }))
    assert.equal(plan.items.length, 8)
    counters.list = 0
    counters.stat = 0
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.equal(counters.stat, 0, 'admission must not stat() per planned session')
    assert.ok(counters.list <= 2, `admission used ${counters.list} persistence listings`)
    assert.ok(response.result.items.every((item) => item.status === 'trashed'))
  })

  test('nested registered workspaces warn on delete and block the permanent mode', async () => {
    // Deleting the outer workspace also deletes the separately registered inner one; that collateral
    // deletion must be reviewed, and is unrecoverable in permanent mode.
    const world = await makeWorld({ workspaces: [{ id: 'outer', title: 'Outer', files: { 'a.txt': 'x' } }] })
    const innerDir = path.join(world.dirOf('outer'), 'inner')
    await fsp.mkdir(innerDir, { recursive: true })
    world.entities.set('inner', { id: 'inner', path: innerDir, title: 'Inner', sessionIds: [] })
    const engine = world.engine()
    const trashPlan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'outer' }], mode: 'trash', includeSessions: false }))
    const nestedWarning = trashPlan.warnings.find((entry) => entry.code === 'WORKSPACE_CONTAINS_WORKSPACE')
    assert.ok(nestedWarning, 'the trash plan must warn about the nested registered workspace')
    assert.match(nestedWarning.message, /Inner/)
    assert.deepEqual(trashPlan.blockers, [])
    const permanentPlan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'outer' }], mode: 'permanent', includeSessions: false }))
    assert.deepEqual(permanentPlan.blockers.map((entry) => entry.code), ['WORKSPACE_CONTAINS_WORKSPACE'])
    assert.match(permanentPlan.blockers[0].message, /Inner/)
    assert.deepEqual(permanentPlan.confirmation, {
      kind: 'typed-name',
      expected: path.basename(world.dirOf('outer')),
      label: 'Outer',
    })
    assertFail(await engine.execute({ planId: permanentPlan.planId, confirmationText: permanentPlan.confirmation.expected }), 'STATE_CHANGED')
    await assertExists(innerDir, 'the nested workspace directory')
    assert.equal(world.entities.has('inner'), true)
  })

  test('a missing workspace with includeSessions:true plans only the registration', async () => {
    // SPEC §5.3: a missing directory short-circuits the section and sweeps no stored sessions, so the
    // warning ("only its registration will be removed") and the item list finally agree.
    const missing = path.join(TMP, 'missing-workspace-r10-plan')
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', create: false, dir: missing, title: 'gone' }],
      sessions: [{ id: 's-inside', cwd: missing }, { id: 's-other', cwd: '/elsewhere' }],
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: true }))
    assert.deepEqual(plan.items.map((item) => item.kind), ['workspace-dir'])
    assert.deepEqual(plan.items[0], { kind: 'workspace-dir', id: 'ws1', title: 'gone', path: missing, bytes: 0, files: 0, dirs: 0, truncated: false })
    const warningCodes = plan.warnings.map((entry) => entry.code)
    assert.deepEqual(warningCodes, ['WORKSPACE_MISSING'])
    assert.ok(!warningCodes.includes('SESSIONS_FROM_DIR'), 'a missing directory has no surviving sessions to ungroup')
    assert.deepEqual(plan.blockers, [])
    assert.deepEqual(plan.totals, { workspaces: 1, sessions: 0, files: 0, dirs: 0, bytes: 0 })
  })

  test('maxPlans: 0 is clamped to at least 1 so fresh plans stay executable', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }] })
    const engine = world.engine({ config: { maxPlans: 0 } })
    const first = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const firstRun = await engine.execute({ planId: first.planId })
    assert.equal(firstRun.ok, true, 'a zero maxPlans must not evict the plan that was just created')
    assert.deepEqual(firstRun.result.items.map((item) => item.status), ['trashed'])
    const second = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's2' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: second.planId })).ok, true)
  })

  test('a session directory removed after admission is deleted with bytes 0, not the planned bytes', async () => {
    // The per-item re-check notices the directory is already gone; the totals must not claim bytes
    // were removed that never existed on disk at deletion time.
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    world.registry.unpinSession = async (id) => {
      await fsp.rm(world.dirOfSession(id), { recursive: true, force: true })
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
    assert.ok(plan.items[0].bytes > 0, 'the plan measured the log before it disappeared')
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.deepEqual(response.result.items, [{ kind: 'session', id: 's1', status: 'deleted', error: null, movedTo: null, entryId: null, bytes: 0, cacheDropped: false }])
    assert.deepEqual(response.result.totals, { trashed: 0, deleted: 1, failed: 0, bytes: 0 })
    assert.deepEqual(await trashEntries(world), [])
    await assertGone(world.dirOfSession('s1'))
  })

  test('a symlink or file trash payload is listed as not restorable and restore refuses it', async () => {
    // The list already reported RESTORE_PAYLOAD_INVALID for a symlink; restore used to rename the
    // symlink over the original path anyway. A regular-file payload must agree on both sides too:
    // list says not restorable, restore refuses, and neither path is written.
    const world = await makeWorld({})
    const victim = path.join(world.root, 'victim')
    await fsp.mkdir(victim, { recursive: true })
    await fsp.writeFile(path.join(victim, 'keep.txt'), 'keep')
    const linkEntryId = '20261104T101500Z-link-entry-0000'
    const linkEntryDir = path.join(world.trashRoot, linkEntryId)
    await fsp.mkdir(linkEntryDir, { recursive: true })
    const linkOriginalPath = path.join(world.root, 'restore-here')
    await fsp.writeFile(
      path.join(linkEntryDir, 'meta.json'),
      JSON.stringify({ version: 1, kind: 'workspace-dir', title: 'link', originalPath: linkOriginalPath, movedAt: 5, bytes: 9, files: 1, dirs: 0 }),
    )
    await fsp.symlink(victim, path.join(linkEntryDir, 'payload'), 'dir')
    const fileEntryId = '20261104T101500Z-file-entry-0000'
    const fileEntryDir = path.join(world.trashRoot, fileEntryId)
    await fsp.mkdir(fileEntryDir, { recursive: true })
    const fileOriginalPath = path.join(world.root, 'restore-file-here')
    await fsp.writeFile(
      path.join(fileEntryDir, 'meta.json'),
      JSON.stringify({ version: 1, kind: 'session', title: 'file', originalPath: fileOriginalPath, movedAt: 4, bytes: 3, files: 1, dirs: 0 }),
    )
    await fsp.writeFile(path.join(fileEntryDir, 'payload'), 'not a directory')
    const engine = world.engine()
    const list = await engine.trashList()
    assert.equal(list.entries.length, 2)
    const byId = new Map(list.entries.map((entry) => [entry.id, entry]))
    assert.equal(byId.get(linkEntryId).restorable, false)
    assert.equal(byId.get(linkEntryId).restorableCode, 'RESTORE_PAYLOAD_INVALID')
    assert.equal(byId.get(fileEntryId).restorable, false, 'a file payload is not restorable either')
    assert.equal(byId.get(fileEntryId).restorableCode, 'RESTORE_PAYLOAD_INVALID')
    assertFail(await engine.trashRestore({ entryId: linkEntryId }), 'RESTORE_FAILED')
    assertFail(await engine.trashRestore({ entryId: fileEntryId }), 'RESTORE_FAILED')
    await assertGone(linkOriginalPath, 'no link is planted at the original path')
    await assertGone(fileOriginalPath, 'no file is planted at the original path')
    assert.equal(await fsp.readFile(path.join(victim, 'keep.txt'), 'utf8'), 'keep', 'the symlink target is untouched')
    assert.equal(await fsp.readFile(path.join(fileEntryDir, 'payload'), 'utf8'), 'not a directory', 'the file payload is untouched')
    assert.equal((await engine.trashList()).entries.length, 2, 'both refused entries survive')
  })

  test('the second registry.list() failure inside inventory is an IO_ERROR envelope, not a throw', async () => {
    // The membership map used a second registry listing; a failure there escaped as HTTP 500 before.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    let calls = 0
    const registry = {
      ...world.registry,
      list: () => {
        calls += 1
        if (calls === 1) return [...world.entities.values()]
        throw new Error('registry flaked')
      },
    }
    const engine = world.engine({ workspaceRegistry: registry })
    const response = await engine.inventory()
    assertFail(response, 'IO_ERROR')
    assert.match(response.error.message, /registry flaked/)
    assert.ok(calls >= 2)
  })

  test('totals.dirs counts the nested directories found inside each deleted session directory', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const sessionDir = world.dirOfSession('s1')
    await fsp.mkdir(path.join(sessionDir, 'sub'), { recursive: true })
    await fsp.writeFile(path.join(sessionDir, 'sub', 'child.jsonl'), 'x')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal(plan.totals.sessions, 1)
    assert.equal(plan.totals.dirs, 1, 'the directory inside the session directory gets counted')
  })

  test('an unexpected readdir error during a walk is reported as truncated, not silently skipped', async () => {
    // EIO/ELOOP are neither ENOENT nor EACCES: the size becomes a lower bound and must say so.
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x', 'sub/b.txt': 'y' } }] })
    const fsOps = {
      readdir: async (target, ...rest) => {
        if (path.basename(String(target)) === 'sub') throw Object.assign(new Error('device io error'), { code: 'EIO' })
        return nodeFs.readdir(target, ...rest)
      },
    }
    const engine = world.engine({ fsOps })
    const response = await engine.measure({ workspaceIds: ['ws1'] })
    assert.equal(response.ok, true)
    assert.equal(response.workspaces.ws1.truncated, true)
    assert.ok(response.workspaces.ws1.files >= 1)
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.ok(plan.warnings.some((entry) => entry.code === 'SCAN_TRUNCATED'))
  })
})

// #endregion

// #region deferred deletions (SPEC §4.7/§5.8) -------------------------------------------------

const DEFERRED_PROCESSED_MARKER = '__dshCleanupDeferredProcessedFiles'
let deferredEntrySeq = 0

/**
 * The start-up guard is a process-global Set of queue-file paths (per-file semantics: a hot reload of
 * the same queue is skipped, independent homes are not). Tests clear it, and the legacy boolean, so
 * every case is independent.
 */
function resetDeferredMarker() {
  delete globalThis.__dshCleanupDeferredProcessed
  const processed = globalThis[DEFERRED_PROCESSED_MARKER]
  if (processed instanceof Set) processed.clear()
  else delete globalThis[DEFERRED_PROCESSED_MARKER]
}

/** One plausible queued entry (as a previous process would have left it on disk). */
function queueEntry(overrides = {}) {
  return {
    id: `queued-entry-${++deferredEntrySeq}`,
    queuedAt: 900,
    mode: 'trash',
    includeSessions: true,
    includeDescendants: true,
    confirmationText: null,
    targets: [{ kind: 'session', id: 's1' }],
    ...overrides,
  }
}

/** Write a queue document directly, bypassing defer() (fixture for "left by the last process"). */
async function writeQueueFile(filePath, entries, lastRun = null) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  await fsp.writeFile(filePath, `${JSON.stringify({ version: 1, entries, lastRun }, null, 2)}\n`)
}

/** Read the queue document. */
async function readQueueFile(filePath) {
  return JSON.parse(await fsp.readFile(filePath, 'utf8'))
}

describe('deferred deletions (SPEC §4.7/§5.8)', () => {
  beforeEach(resetDeferredMarker)
  afterEach(resetDeferredMarker)

  test('defer queues a session in trash mode with the reviewed options and no typed name', { skip: process.platform === 'win32' }, async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const response = await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
    assert.equal(response.ok, true)
    assert.deepEqual(Object.keys(response.deferred).sort(), ['count', 'entryIds', 'replaced'])
    assert.equal(response.deferred.count, 1)
    assert.equal(response.deferred.replaced, false)
    assert.equal(response.deferred.entryIds.length, 1)
    assert.match(response.deferred.entryIds[0], /^[0-9a-f-]{36}$/)
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.version, 2)
    assert.equal(document.entries.length, 1)
    assert.deepEqual(document.retained, [])
    const [entry] = document.entries
    assert.equal(entry.id, response.deferred.entryIds[0])
    assert.equal(entry.queuedAt, world.clock.now())
    assert.equal(entry.mode, 'trash')
    assert.equal(entry.includeSessions, true)
    assert.equal(entry.includeDescendants, true)
    assert.equal(entry.confirmationText, null, 'trash mode stores no typed name')
    assert.deepEqual(entry.targets, [{ kind: 'session', id: 's1' }])
    // SPEC §5.8: the document is owner-only and written atomically (no temporary file left behind).
    assert.equal((await fsp.stat(world.deferredFile)).mode & 0o777, 0o600)
    assert.equal((await fsp.stat(path.dirname(world.deferredFile))).mode & 0o777, 0o700)
    assert.deepEqual((await fsp.readdir(path.dirname(world.deferredFile))).sort(), ['audit.jsonl', 'deferred.json'])
    // The list projection never exposes the internal typed-name field.
    const listed = await engine.deferredList()
    assert.equal(listed.ok, true)
    assert.deepEqual(Object.keys(listed.deferred).sort(), ['entries', 'lastRun', 'retained'])
    assert.deepEqual(listed.deferred.retained, [])
    assert.deepEqual(Object.keys(listed.deferred.entries[0]).sort(), [
      'id',
      'includeDescendants',
      'includeSessions',
      'mode',
      'queuedAt',
      'targets',
    ])
    // The overview carries the count (and the previous run), not the entries.
    const inventory = await engine.inventory()
    assert.deepEqual(inventory.deferred, { count: 1, retained: 0, lastRun: null })
  })

  test('the default queue document lives at $DSH_HOME/cleanup/deferred.json', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const saved = process.env.DSH_HOME
    const fakeHome = path.join(world.root, 'profile-home')
    try {
      process.env.DSH_HOME = fakeHome
      // No `deferredFile` config: the documented default applies.
      const engine = createEngine({
        workspaceRegistry: world.registry,
        sessionPersistence: world.persistence,
        now: world.clock.now,
      })
      const response = await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
      assert.equal(response.ok, true)
      const document = await readQueueFile(path.join(fakeHome, 'cleanup', 'deferred.json'))
      assert.equal(document.version, 2)
      assert.equal(document.entries.length, 1)
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })

  test('queueing the same target set again replaces its mode and options instead of duplicating it', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }, { id: 's2' }] })
    const engine = world.engine()
    const first = await engine.defer({
      targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      mode: 'trash',
    })
    assert.equal(first.deferred.replaced, false)
    const firstId = first.deferred.entryIds[0]
    // Same set, different order and different options: it is the same reviewed deletion.
    const second = await engine.defer({
      targets: [{ kind: 'session', id: 's2' }, { kind: 'session', id: 's1' }],
      mode: 'permanent',
      includeSessions: false,
      includeDescendants: false,
    })
    assert.equal(second.ok, true)
    assert.equal(second.deferred.replaced, true)
    assert.equal(second.deferred.count, 1)
    assert.deepEqual(second.deferred.entryIds, [firstId])
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1, 'a repeated request must not stack up entries')
    assert.equal(document.entries[0].id, firstId)
    assert.equal(document.entries[0].mode, 'permanent')
    assert.equal(document.entries[0].includeSessions, false)
    assert.equal(document.entries[0].includeDescendants, false)
    assert.deepEqual(document.entries[0].targets.map((target) => `${target.kind}:${target.id}`), ['session:s2', 'session:s1'])
  })

  test('defer rejects unknown targets and malformed bodies without writing the queue', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }], sessions: [{ id: 's1' }] })
    const engine = world.engine()
    assertFail(await engine.defer({ targets: [{ kind: 'session', id: 'nope' }], mode: 'trash' }), 'UNKNOWN_SESSION')
    assertFail(await engine.defer({ targets: [{ kind: 'workspace', id: 'nope' }], mode: 'trash' }), 'UNKNOWN_WORKSPACE')
    const malformed = [
      null,
      'x',
      {},
      { targets: [] },
      { targets: [{ kind: 'session', id: 's1' }], mode: 'shred' },
      { targets: [{ kind: 'nope', id: 's1' }] },
      { targets: [{ kind: 'session', id: '' }] },
      { targets: [{ kind: 'session', id: 's1' }], includeSessions: 'yes' },
    ]
    for (const body of malformed) assertFail(await engine.defer(body), 'BAD_REQUEST', JSON.stringify(body))
    assert.equal(await exists(world.deferredFile), false, 'a rejected request must not create the queue')
  })

  test('defer refuses a full queue with DEFERRED_FULL but still allows replacing an entry', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }, { id: 's2' }] })
    /** @type {object[]} */
    const full = []
    for (let index = 0; index < 100; index += 1) full.push(queueEntry({ targets: [{ kind: 'session', id: `ghost-${index}` }] }))
    await writeQueueFile(world.deferredFile, full)
    const engine = world.engine()
    assertFail(await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }), 'DEFERRED_FULL')
    assert.equal((await readQueueFile(world.deferredFile)).entries.length, 100, 'a refused request must not touch the full queue')
    // Replacing an already-queued target set is still allowed at the cap.
    const withS2 = full.slice(0, 99).concat(queueEntry({ targets: [{ kind: 'session', id: 's2' }] }))
    await writeQueueFile(world.deferredFile, withS2)
    const replaced = await engine.defer({ targets: [{ kind: 'session', id: 's2' }], mode: 'trash', includeSessions: false })
    assert.equal(replaced.ok, true)
    assert.equal(replaced.deferred.replaced, true)
    assert.equal(replaced.deferred.count, 100)
  })

  test('queueing a permanent workspace directory requires the name validated at queue time', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const targets = [{ kind: 'workspace', id: 'ws1' }]
    const expected = path.basename(world.dirOf('ws1'))
    const missing = await engine.defer({ targets, mode: 'permanent', includeSessions: false })
    assertFail(missing, 'CONFIRMATION_REQUIRED')
    assert.match(missing.error.message, new RegExp(expected))
    assert.equal(await exists(world.deferredFile), false, 'nothing is queued without the typed name')
    assertFail(
      await engine.defer({ targets, mode: 'permanent', includeSessions: false, confirmationText: 'nope' }),
      'CONFIRMATION_MISMATCH',
    )
    assert.equal(await exists(world.deferredFile), false, 'nothing is queued on a mismatch')
    const queued = await engine.defer({ targets, mode: 'permanent', includeSessions: false, confirmationText: expected })
    assert.equal(queued.ok, true)
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries[0].confirmationText, expected, 'the reviewed name is retained for the start-up run')
    const listed = await engine.deferredList()
    assert.equal('confirmationText' in listed.deferred.entries[0], false, 'the list never projects the typed name')
  })

  test('deferredList projects entries without internal fields and passes lastRun through', async () => {
    const world = await makeWorld({})
    const lastRun = { at: 555, results: [{ entryId: 'old', status: 'trashed' }] }
    await writeQueueFile(
      world.deferredFile,
      [queueEntry({ targets: [{ kind: 'session', id: 'ghost' }], mode: 'permanent', confirmationText: 'secret' })],
      lastRun,
    )
    const response = await world.engine().deferredList()
    assert.equal(response.ok, true)
    assert.deepEqual(Object.keys(response.deferred).sort(), ['entries', 'lastRun', 'retained'])
    assert.deepEqual(response.deferred.lastRun, lastRun)
    assert.deepEqual(response.deferred.retained, [])
    const [entry] = response.deferred.entries
    assert.deepEqual(Object.keys(entry).sort(), ['id', 'includeDescendants', 'includeSessions', 'mode', 'queuedAt', 'targets'])
    assert.equal(entry.mode, 'permanent')
    assert.deepEqual(entry.targets, [{ kind: 'session', id: 'ghost' }])
    // The internal field is still on disk because the start-up run needs it.
    assert.equal((await readQueueFile(world.deferredFile)).entries[0].confirmationText, 'secret')
  })

  test('deferredCancel removes named or all entries and is idempotent for unknown ids', async () => {
    const world = await makeWorld({})
    const entries = [
      queueEntry({ targets: [{ kind: 'session', id: 'a' }] }),
      queueEntry({ targets: [{ kind: 'session', id: 'b' }] }),
      queueEntry({ targets: [{ kind: 'session', id: 'c' }] }),
    ]
    await writeQueueFile(world.deferredFile, entries)
    const engine = world.engine()
    const cancelledOne = await engine.deferredCancel({ entryIds: [entries[1].id] })
    assert.deepEqual(cancelledOne, { ok: true, cancelled: 1 })
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries.map((entry) => entry.id), [entries[0].id, entries[2].id])
    const unknown = await engine.deferredCancel({ entryIds: ['no-such-entry'] })
    assert.deepEqual(unknown, { ok: true, cancelled: 0 })
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries.map((entry) => entry.id), [entries[0].id, entries[2].id])
    const all = await engine.deferredCancel({ all: true })
    assert.deepEqual(all, { ok: true, cancelled: 2 })
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
    for (const body of [null, 'x', {}, { entryIds: 'a' }, { entryIds: [1] }, { all: 'yes' }]) {
      assertFail(await engine.deferredCancel(body), 'BAD_REQUEST', JSON.stringify(body))
    }
    assert.deepEqual(await engine.deferredCancel({ entryIds: [] }), { ok: true, cancelled: 0 })
  })

  test('runDeferred applies a queued trash session at start and records lastRun', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const entry = queueEntry({ targets: [{ kind: 'session', id: 's1' }] })
    await writeQueueFile(world.deferredFile, [entry])
    const engine = world.engine()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results.length, 1)
    const [result] = outcome.results
    assert.equal(result.entryId, entry.id)
    assert.equal(result.mode, 'trash')
    assert.equal(result.status, 'trashed')
    assert.deepEqual(result.items, [{ kind: 'session', id: 's1', status: 'trashed' }])
    await assertGone(world.dirOfSession('s1'), 'the queued session directory')
    const trash = await trashEntries(world)
    assert.equal(trash.length, 1)
    assert.equal(trash[0].meta.kind, 'session')
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [], 'the queue is cleared after a successful run')
    assert.equal(document.lastRun.at, world.clock.now())
    assert.deepEqual(document.lastRun.results, outcome.results)
    assert.deepEqual((await engine.inventory()).deferred, { count: 0, retained: 0, lastRun: document.lastRun })
  })

  test('runDeferred applies a queued permanent session deletion without a typed name', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ mode: 'permanent', targets: [{ kind: 'session', id: 's1' }] })])
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'deleted')
    await assertGone(world.dirOfSession('s1'))
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('runDeferred skips a queued session that is still live and keeps its log', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }], live: ['s1'] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const engine = world.engine()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'skipped')
    assert.equal(outcome.results[0].code, 'SESSION_LIVE')
    await assertExists(world.dirOfSession('s1'), 'the still-live session log')
    assert.deepEqual(await trashEntries(world), [])
    // A skip cannot be retried later: the queue is cleared and the outcome recorded.
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.lastRun.results[0].code, 'SESSION_LIVE')
  })

  test('runDeferred skips an entry whose workspace is still blocked', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const link = path.join(world.root, 'ws-link')
    await fsp.symlink(world.dirOf('ws1'), link, 'dir')
    world.entity('ws1').path = link
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'workspace', id: 'ws1' }] })])
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'skipped')
    assert.equal(outcome.results[0].code, 'WORKSPACE_SYMLINK')
    await assertExists(world.dirOf('ws1'), 'the symlink target stays untouched')
    assert.equal(world.entities.has('ws1'), true)
  })

  test('runDeferred skips a permanent workspace entry whose stored typed name no longer matches', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    await writeQueueFile(world.deferredFile, [
      queueEntry({ mode: 'permanent', targets: [{ kind: 'workspace', id: 'ws1' }], confirmationText: 'not-the-name' }),
    ])
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'skipped')
    assert.equal(outcome.results[0].code, 'CONFIRMATION_REQUIRED')
    await assertExists(world.dirOf('ws1'), 'the workspace directory survives the refusal')
    assert.equal(world.entities.has('ws1'), true)
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('a queued permanent workspace deletion executes with the name validated at queue time', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'keep' } }] })
    const expected = path.basename(world.dirOf('ws1'))
    const queuer = world.engine()
    const queued = await queuer.defer({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'permanent',
      includeSessions: false,
      confirmationText: expected,
    })
    assert.equal(queued.ok, true)
    // A fresh engine instance stands in for the next Host start.
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'deleted')
    assert.equal(outcome.results[0].mode, 'permanent')
    await assertGone(world.dirOf('ws1'), 'the permanently deleted workspace directory')
    assert.equal(world.entities.has('ws1'), false, 'the registration is gone as well')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('runDeferred records a vanished target as failed and still clears the queue', async () => {
    const world = await makeWorld({ sessions: [] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 'ghost' }] })])
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'failed')
    assert.equal(outcome.results[0].code, 'UNKNOWN_SESSION')
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.lastRun.results[0].code, 'UNKNOWN_SESSION')
  })

  test('runDeferred applies only once per process; later queue additions stay queued', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }, { id: 's2' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const engine = world.engine()
    const first = await engine.runDeferred()
    assert.equal(first.ran, true)
    assert.equal(first.results[0].status, 'trashed')
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's2' }] })])
    const second = await engine.runDeferred()
    assert.deepEqual(second, { ran: false, results: [] })
    assert.equal((await readQueueFile(world.deferredFile)).entries.length, 1, 'the second call must not touch the queue')
    await assertExists(world.dirOfSession('s2'), 'the late entry is not consumed in this process')
  })

  test('a second engine instance in the same process (hot reload) does not consume the queue', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }, { id: 's2' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    assert.equal((await world.engine().runDeferred()).ran, true)
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's2' }] })])
    // Re-entering apply() in the same process (hot reload) builds a fresh engine with live Agents.
    const reloaded = world.engine()
    assert.deepEqual(await reloaded.runDeferred(), { ran: false, results: [] })
    assert.equal((await readQueueFile(world.deferredFile)).entries.length, 1)
    await assertExists(world.dirOfSession('s2'))
    // The guard is a Set keyed by the queue file: the same queue is skipped, an independent one is not.
    const processed = globalThis[DEFERRED_PROCESSED_MARKER]
    assert.ok(processed instanceof Set, 'the once-per-process guard is a Set')
    assert.equal(processed.has(world.deferredFile), true, 'the guard records the applied queue file')
    assert.equal(processed.size, 1)
    // Proving the per-file marker is the cause: clearing it lets the same engine drain.
    resetDeferredMarker()
    assert.equal(globalThis[DEFERRED_PROCESSED_MARKER].has(world.deferredFile), false)
    const drained = await reloaded.runDeferred()
    assert.equal(drained.ran, true)
    await assertGone(world.dirOfSession('s2'))
  })

  test('an unwritable queue directory makes the start-up run back off before deleting anything', { skip: process.platform === 'win32' }, async () => {
    // The cross-process claim file cannot be created, so the run must not even attempt the deletions
    // (safer than deleting and then failing to persist the results).
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const queueDir = path.dirname(world.deferredFile)
    const lockPath = `${world.deferredFile}.lock`
    await fsp.chmod(queueDir, 0o500)
    try {
      const outcome = await world.engine().runDeferred()
      assert.deepEqual(outcome, { ran: false, results: [] }, 'no claim means no deletion attempt')
      await assertExists(world.dirOfSession('s1'), 'the target is untouched when the queue cannot be claimed')
      const document = await readQueueFile(world.deferredFile)
      assert.equal(document.entries.length, 1, 'the queue is kept')
      assert.equal(document.lastRun, null)
      assert.equal(await exists(lockPath), false, 'no lock file may be left behind')
    } finally {
      await fsp.chmod(queueDir, 0o700)
    }
    // The next start can claim the queue and actually applies it.
    resetDeferredMarker()
    const retried = await world.engine().runDeferred()
    assert.equal(retried.ran, true)
    assert.equal(retried.results[0].status, 'trashed')
    await assertGone(world.dirOfSession('s1'))
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
    assert.equal(await exists(lockPath), false, 'the claim is released after the run')
  })

  test('a corrupt queue document degrades on reads but write paths refuse to overwrite it', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    await fsp.mkdir(path.dirname(world.deferredFile), { recursive: true })
    await fsp.writeFile(world.deferredFile, '{not json')
    const engine = world.engine()
    assert.deepEqual((await engine.inventory()).deferred, { count: 0, retained: 0, lastRun: null })
    assert.deepEqual(await engine.deferredList(), { ok: true, deferred: { entries: [], retained: [], lastRun: null } })
    // A write path must not interpret the damaged document as an empty queue and replace it: that
    // would silently erase every queued deletion it still holds.
    const cancel = await engine.deferredCancel({ all: true })
    assert.equal(cancel.ok, false)
    assert.equal(cancel.error.code, 'IO_ERROR')
    const queued = await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
    assert.equal(queued.ok, false)
    assert.equal(queued.error.code, 'IO_ERROR')
    const requeued = await engine.deferredRequeue({ all: true })
    assert.equal(requeued.ok, false)
    assert.equal(requeued.error.code, 'IO_ERROR')
    assert.deepEqual(await engine.runDeferred(), { ran: false, results: [] })
    // Loss of the queue may cancel work but must never delete anything.
    assert.equal(await fsp.readFile(world.deferredFile, 'utf8'), '{not json')
  })

  test('an unreadable queue path degrades to an empty deferred view', async () => {
    const world = await makeWorld({})
    const notADirectory = path.join(world.root, 'cleanup-file')
    await fsp.writeFile(notADirectory, 'x')
    const engine = world.engine({ config: { deferredFile: path.join(notADirectory, 'deferred.json') } })
    assert.deepEqual((await engine.inventory()).deferred, { count: 0, retained: 0, lastRun: null })
    const listed = await engine.deferredList()
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.deferred.entries, [])
    assert.deepEqual(listed.deferred.retained, [])
    assert.deepEqual(await engine.deferredCancel({ all: true }), { ok: true, cancelled: 0 })
    assert.deepEqual(await engine.runDeferred(), { ran: false, results: [] })
  })

  test('structurally corrupt queue entries are ignored on every route instead of failing', async () => {
    // SPEC §5.8: entries whose targets are not well-formed {kind,id} pairs are dropped at read time, so
    // a hand-edited document degrades to "nothing scheduled" — never a partial IO_ERROR/500.
    const world = await makeWorld({})
    await writeQueueFile(world.deferredFile, [{ targets: [null] }, { targets: 'x' }, {}])
    const engine = world.engine()
    assert.deepEqual(await engine.deferredList(), { ok: true, deferred: { entries: [], retained: [], lastRun: null } })
    assert.deepEqual((await engine.inventory()).deferred, { count: 0, retained: 0, lastRun: null })
    assert.deepEqual(await engine.runDeferred(), { ran: false, results: [] })
    // A usable target with no id is kept and given a deterministic recovered id, not dropped.
    await writeQueueFile(world.deferredFile, [{ targets: [{ kind: 'session', id: 's1' }] }])
    const listed = await world.engine().deferredList()
    assert.equal(listed.ok, true)
    assert.equal(listed.deferred.entries.length, 1)
    assert.equal(listed.deferred.entries[0].id, 'recovered-session:s1')
    assert.equal(listed.deferred.entries[0].mode, 'trash')
    assert.deepEqual(listed.deferred.entries[0].targets, [{ kind: 'session', id: 's1' }])
  })

  test('queueing a permanent deletion never evicts the plan under review (maxPlans: 1)', async () => {
    // Permanent-mode defer() only validates the typed name; it must not retain a plan record, because
    // retaining (and pruning) there evicted the plan the user was reviewing.
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({ config: { maxPlans: 1 } })
    const reviewed = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const expected = path.basename(world.dirOf('ws1'))
    const queued = await engine.defer({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'permanent',
      includeSessions: false,
      confirmationText: expected,
    })
    assert.equal(queued.ok, true, 'queueing itself must succeed')
    assert.equal((await engine.deferredList()).deferred.entries.length, 1)
    const executed = await engine.execute({ planId: reviewed.planId })
    assert.equal(executed.ok, true, 'the reviewed plan must survive queueing')
    assert.deepEqual(executed.result.items.map((item) => item.status), ['trashed'])
  })

  test('lastRun status describes the outcome: an unmaterialized session is deleted, not trashed', async () => {
    // SPEC §4.7: status says what actually happened. A session without a stored location is deleted
    // with bytes 0 and no trash entry exists, so the entry summary must not claim "trashed".
    const world = await makeWorld({ sessions: [{ id: 'unborn', unborn: true }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 'unborn' }] })])
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    const [result] = outcome.results
    assert.deepEqual(result.items, [{ kind: 'session', id: 'unborn', status: 'deleted' }])
    assert.equal(result.status, 'deleted')
    assert.deepEqual(await trashEntries(world), [], 'nothing was moved to the trash')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.lastRun.results[0].status, 'deleted')
  })

  test('a blocked permanent workspace deletion queues with the typed name and executes at next start', async () => {
    // A live session inside the workspace blocks the plan, but the typed name is
    // the deferred-route gate. It must be captured now and still match when the queue runs.
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['sIn'] }],
      sessions: [{ id: 'sIn', cwd: undefined, createdAt: 1 }],
      live: ['sIn'],
    })
    world.snapshot('sIn').header.cwd = world.dirOf('ws1')
    const engine = world.engine()
    const targets = [{ kind: 'workspace', id: 'ws1' }]
    const expected = path.basename(world.dirOf('ws1'))
    const blockedPlan = planOf(await engine.plan({ targets, mode: 'permanent' }))
    assert.ok(blockedPlan.blockers.length > 0)
    assert.deepEqual(blockedPlan.blockers.map((entry) => entry.code).sort(), ['SESSION_LIVE', 'WORKSPACE_HAS_LIVE_SESSIONS'])
    assert.deepEqual(blockedPlan.confirmation, { kind: 'typed-name', expected, label: 'proj' })
    // The name is required even though the plan is blocked.
    assertFail(await engine.defer({ targets, mode: 'permanent' }), 'CONFIRMATION_REQUIRED')
    assertFail(await engine.defer({ targets, mode: 'permanent', confirmationText: 'nope' }), 'CONFIRMATION_MISMATCH')
    assert.equal(await exists(world.deferredFile), false, 'a refused queueing attempt writes nothing')
    const queued = await engine.defer({ targets, mode: 'permanent', confirmationText: expected })
    assert.equal(queued.ok, true)
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries[0].confirmationText, expected, 'the reviewed name is captured for the start-up run')

    // Next Host start: the blocking session/agent does not exist yet, and the stored name matches the
    // re-derived confirmation, so the permanent deletion finally runs.
    resetDeferredMarker()
    const startup = world.engine({
      sessions: { get: () => undefined, list: () => [] },
      agents: { get: () => undefined, list: () => [] },
    })
    const outcome = await startup.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].mode, 'permanent')
    assert.equal(outcome.results[0].status, 'deleted')
    await assertGone(world.dirOf('ws1'), 'workspace directory')
    await assertGone(world.dirOfSession('sIn'), 'swept session log')
    assert.deepEqual(world.registryCalls.filter(([name]) => name === 'delete'), [['delete', 'ws1']])
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('concurrent queueing loses no updates', async () => {
    // Queue mutations are serialized in-process (SPEC §5.8); without the lock the concurrent
    // read-modify-write requests overwrite each other and entries disappear.
    const specs = []
    for (let index = 0; index < 12; index += 1) specs.push({ id: `c${index}`, createdAt: index })
    const world = await makeWorld({ sessions: specs })
    const engine = world.engine()
    const responses = await Promise.all(
      specs.map((spec) => engine.defer({ targets: [{ kind: 'session', id: spec.id }], mode: 'trash' })),
    )
    assert.equal(responses.length, 12)
    assert.ok(responses.every((response) => response.ok === true), 'every concurrent request must succeed')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 12, 'no read-modify-write update may be lost')
    const persistedIds = document.entries.map((entry) => entry.id).sort()
    assert.deepEqual(persistedIds, responses.map((response) => response.deferred.entryIds[0]).sort())
    assert.equal(new Set(persistedIds).size, 12)
    assert.equal((await engine.deferredList()).deferred.entries.length, 12)

    // A concurrent replace + cancel must also settle to one consistent, parseable document.
    const [replaced, cancelled] = await Promise.all([
      engine.defer({ targets: [{ kind: 'session', id: 'c0' }], mode: 'trash', includeSessions: false }),
      engine.deferredCancel({ entryIds: [responses[1].deferred.entryIds[0]] }),
    ])
    assert.equal(replaced.ok, true)
    assert.equal(replaced.deferred.replaced, true)
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.cancelled, 1)
    const finalDocument = await readQueueFile(world.deferredFile)
    assert.equal(finalDocument.entries.length, 11, 'one replace (+0) and one cancel (-1) from 12')
    assert.equal(new Set(finalDocument.entries.map((entry) => entry.id)).size, 11, 'ids stay unique')
    const keys = finalDocument.entries.map((entry) => entry.targets.map((target) => `${target.kind}:${target.id}`).join('|'))
    assert.equal(keys.includes('session:c1'), false, 'the cancelled entry is gone')
    const kept = finalDocument.entries.find((entry) => entry.targets.map((target) => `${target.kind}:${target.id}`).join('|') === 'session:c0')
    assert.ok(kept)
    assert.equal(kept.includeSessions, false, 'the replacement options were persisted')
    assert.equal((await engine.deferredList()).deferred.entries.length, 11)
  })

  test('a permanent queued deletion of a directory replaced in place is skipped with PATH_CHANGED', async () => {
    // The typed name alone would accept a folder swapped in place; the stored device/inode identity
    // must stop the startup run.
    const world = await makeWorld({ workspaces: [{ id: 'ws1', title: 'proj', files: { 'reviewed.txt': 'keep' } }] })
    const expected = path.basename(world.dirOf('ws1'))
    const queuer = world.engine()
    const queued = await queuer.defer({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'permanent',
      includeSessions: false,
      confirmationText: expected,
    })
    assert.equal(queued.ok, true)
    const stored = (await readQueueFile(world.deferredFile)).entries[0]
    assert.equal(stored.confirmedDirectory.workspaceId, 'ws1')
    assert.equal(stored.confirmedDirectory.path, world.dirOf('ws1'))
    assert.equal(typeof stored.confirmedDirectory.inode, 'number', 'the review freezes the directory inode')

    // Replace the folder in place: the reviewed directory moves aside (so its inode stays alive and
    // cannot be reused) and a different directory is created at the same canonical path.
    const reviewedDir = world.dirOf('ws1')
    const movedAside = path.join(world.root, 'reviewed-moved-away')
    await fsp.rename(reviewedDir, movedAside)
    await fsp.mkdir(reviewedDir, { recursive: true })
    await fsp.writeFile(path.join(reviewedDir, 'replacement.txt'), 'different directory')
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    const [result] = outcome.results
    assert.equal(result.status, 'skipped')
    assert.equal(result.code, 'PATH_CHANGED')
    assert.equal(await fsp.readFile(path.join(reviewedDir, 'replacement.txt'), 'utf8'), 'different directory')
    assert.equal(await fsp.readFile(path.join(movedAside, 'reviewed.txt'), 'utf8'), 'keep')
    assert.equal(world.entities.has('ws1'), true, 'a skip must not delete the registration')
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.lastRun.results[0].code, 'PATH_CHANGED')
  })

  test('a queued permanent deletion does not follow the typed name to another workspace with the same basename', async () => {
    // Only A exists when queued (B is a registration without a directory). At startup A has vanished
    // and B points at a directory whose final segment matches the confirmed name.
    const world = await makeWorld({ workspaces: [{ id: 'ws-a', title: 'Alpha' }] })
    const aDir = world.dirOf('ws-a')
    const bDir = path.join(world.root, 'elsewhere', path.basename(aDir))
    world.entities.set('ws-b', { id: 'ws-b', path: bDir, title: 'Beta', sessionIds: [] })
    const expected = path.basename(aDir)
    const queued = await world.engine().defer({
      targets: [{ kind: 'workspace', id: 'ws-a' }, { kind: 'workspace', id: 'ws-b' }],
      mode: 'permanent',
      includeSessions: false,
      confirmationText: expected,
    })
    assert.equal(queued.ok, true)
    // Startup world: A's directory is gone, B now has a real directory with the same segment.
    await fsp.rename(aDir, path.join(world.root, 'a-moved-away'))
    await fsp.mkdir(bDir, { recursive: true })
    await fsp.writeFile(path.join(bDir, 'b-marker.txt'), 'B content')
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    const [result] = outcome.results
    assert.equal(result.status, 'skipped')
    assert.equal(result.code, 'PATH_CHANGED')
    assert.equal(await fsp.readFile(path.join(bDir, 'b-marker.txt'), 'utf8'), 'B content', 'the other workspace is untouched')
    assert.equal(world.entities.has('ws-a'), true)
    assert.equal(world.entities.has('ws-b'), true)
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('a queued workspace deletion is skipped if an unreviewed session appeared inside it', async () => {
    // The reviewed item set is frozen at queue time: a session created afterwards is not covered.
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['sOld'] }],
      sessions: [{ id: 'sOld', cwd: undefined, createdAt: 1 }],
    })
    world.snapshot('sOld').header.cwd = world.dirOf('ws1')
    const engine = world.engine()
    const queued = await engine.defer({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: true })
    assert.equal(queued.ok, true)
    const reviewed = (await readQueueFile(world.deferredFile)).entries[0].reviewedItems
      .map((item) => `${item.kind}:${item.id}`)
      .sort()
    assert.deepEqual(reviewed, ['session:sOld', 'workspace-dir:ws1'])
    // A session created after the review lives in the same directory.
    const newDir = path.join(world.root, 'sessions', '--test-project--', 'sNew')
    await fsp.mkdir(newDir, { recursive: true })
    await fsp.writeFile(path.join(newDir, 'log.jsonl'), 'new\n')
    world.snapshots.set('sNew', {
      header: { id: 'sNew', cwd: world.dirOf('ws1'), createdAt: 2 },
      location: { path: path.join(newDir, 'log.jsonl') },
    })
    // Membership is what sweeps a session with a workspace (0.4): attach the new session so the
    // re-derived plan would delete it although the user never reviewed it.
    world.entity('ws1').sessionIds.push('sNew')
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    const [result] = outcome.results
    assert.equal(result.status, 'skipped')
    assert.equal(result.code, 'DEFERRED_TARGETS_CHANGED')
    await assertExists(world.dirOf('ws1'), 'the workspace directory is untouched')
    await assertExists(world.dirOfSession('sOld'), 'the reviewed session is untouched')
    await assertExists(newDir, 'the unreviewed session is untouched')
    assert.deepEqual(await trashEntries(world), [])
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.lastRun.results[0].code, 'DEFERRED_TARGETS_CHANGED')
  })

  test('a reviewed item that vanished before the start-up run does not block the rest', async () => {
    // Guard against over-blocking: the drift check only refuses *unreviewed* items; an item deleted
    // meanwhile simply cannot be part of the re-derived plan.
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', title: 'proj' }],
      sessions: [{ id: 'sOld', cwd: undefined, createdAt: 1 }],
    })
    world.snapshot('sOld').header.cwd = world.dirOf('ws1')
    const queued = await world.engine().defer({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: true })
    assert.equal(queued.ok, true)
    // Another process deleted the reviewed session before our start-up run.
    world.snapshots.delete('sOld')
    await fsp.rm(world.dirOfSession('sOld'), { recursive: true, force: true })
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'trashed')
    const trash = await trashEntries(world)
    assert.equal(trash.length, 1, 'the remaining reviewed item is applied')
    assert.equal(trash[0].meta.kind, 'workspace-dir')
    await assertGone(world.dirOf('ws1'))
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('queue claims: the run lock makes a run busy and the mutation lock makes queue edits DEFERRED_BUSY; a stale run claim is taken over', async () => {
    // SPEC §5.9: the start-up run holds a claim for the whole run (`<queue>.run.lock`); the queue
    // document itself is only locked per step (`<queue>.lock`), so a long run does not block edits.
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const runLockPath = `${world.deferredFile}.run.lock`
    const mutationLockPath = `${world.deferredFile}.lock`
    // A live pid: a dead one is now taken over immediately (0.4.0), so the busy case must name a
    // process that actually exists.
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: process.pid, at: Date.now() }))
    const engine = world.engine()
    resetDeferredMarker()
    const busy = await engine.runDeferred()
    assert.deepEqual(busy, { ran: false, busy: true, results: [] })
    await assertExists(world.dirOfSession('s1'), 'a busy queue is not applied')
    assert.equal((await readQueueFile(world.deferredFile)).entries.length, 1)
    // A concurrently held mutation lock makes edits answer DEFERRED_BUSY instead of overwriting.
    await fsp.writeFile(mutationLockPath, JSON.stringify({ pid: 424242, at: Date.now() }))
    assertFail(await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }), 'DEFERRED_BUSY')
    assertFail(await engine.deferredCancel({ all: true }), 'DEFERRED_BUSY')
    // A run claim whose recorded process no longer exists belongs to a crashed process: take it over.
    // A live claim is never taken over by age (see the dedicated live/aged cases below).
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: 999999999, at: Date.now() }))
    await fsp.unlink(mutationLockPath)
    resetDeferredMarker()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'trashed')
    await assertGone(world.dirOfSession('s1'))
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
    assert.equal(await exists(runLockPath), false, 'the stale run claim and the fresh one are released')
    assert.equal(await exists(mutationLockPath), false, 'the per-step mutation lock is released')
  })

  test('the start-up run probes cross-process session writability through sessionPersistence.open', async () => {
    // (a) another Host holds the session's write handle: skip SESSION_LIVE and keep the log.
    const busyWorld = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(busyWorld.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const opened = []
    const ownershipError = new Error('session is already owned by another process')
    ownershipError.name = 'SessionAlreadyOwnedError'
    const busyEngine = busyWorld.engine({
      sessionPersistence: {
        list: async () => [...busyWorld.snapshots.values()],
        stat: async (id) => busyWorld.snapshots.get(id),
        open: async (id, mode) => {
          opened.push([id, mode])
          throw ownershipError
        },
      },
    })
    const busy = await busyEngine.runDeferred()
    assert.equal(busy.ran, true)
    assert.equal(busy.results[0].status, 'skipped')
    assert.equal(busy.results[0].code, 'SESSION_LIVE')
    assert.deepEqual(opened, [['s1', 'write']])
    await assertExists(busyWorld.dirOfSession('s1'), 'the log is left alone under another writer')
    assert.deepEqual(await trashEntries(busyWorld), [])

    // (b) a free session: the probe closes its handle and the deletion executes.
    const freeWorld = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(freeWorld.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    let closed = 0
    const freeEngine = freeWorld.engine({
      sessionPersistence: {
        list: async () => [...freeWorld.snapshots.values()],
        stat: async (id) => freeWorld.snapshots.get(id),
        open: async () => ({ close: async () => { closed += 1 } }),
      },
    })
    const free = await freeEngine.runDeferred()
    assert.equal(free.ran, true)
    assert.equal(free.results[0].status, 'trashed')
    assert.equal(closed, 1, 'the probe write claim is released')
    await assertGone(freeWorld.dirOfSession('s1'))

    // (c) a backend without open(): the probe is skipped and the deletion still executes.
    const plainWorld = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(plainWorld.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const plain = await plainWorld.engine().runDeferred()
    assert.equal(plain.ran, true)
    assert.equal(plain.results[0].status, 'trashed')
    await assertGone(plainWorld.dirOfSession('s1'))
  })

  test('unknown queue schema versions are empty, while a v1 document migrates to v2', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const document = {
      version: 99,
      entries: [{ id: 'future-entry', queuedAt: 1, mode: 'trash', targets: [{ kind: 'session', id: 's1' }] }],
      lastRun: null,
    }
    await fsp.mkdir(path.dirname(world.deferredFile), { recursive: true })
    await fsp.writeFile(world.deferredFile, JSON.stringify(document))
    const engine = world.engine()
    assert.deepEqual((await engine.inventory()).deferred, { count: 0, retained: 0, lastRun: null })
    assert.deepEqual(await engine.deferredList(), { ok: true, deferred: { entries: [], retained: [], lastRun: null } })
    resetDeferredMarker()
    assert.deepEqual(await engine.runDeferred(), { ran: false, results: [] })
    await assertExists(world.dirOfSession('s1'), 'an unknown schema never schedules a deletion')
    assert.deepEqual(JSON.parse(await fsp.readFile(world.deferredFile, 'utf8')), document, 'the document is left untouched')

    // A v1 document (no retained list / claims) reads as v2 with empty retained, and the next write
    // upgrades it in place.
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const migrated = await world.engine().deferredList()
    assert.equal(migrated.ok, true)
    assert.equal(migrated.deferred.entries.length, 1)
    assert.deepEqual(migrated.deferred.retained, [])
    await world.engine().deferredCancel({ entryIds: [migrated.deferred.entries[0].id] })
    const upgraded = await readQueueFile(world.deferredFile)
    assert.equal(upgraded.version, 2)
    assert.deepEqual(upgraded.retained, [])
  })

  test('a hand-written queue is capped at 100 entries on read and the boot run is bounded too', async () => {
    const world = await makeWorld({})
    /** @type {object[]} */
    const entries = []
    for (let index = 0; index < 150; index += 1) entries.push(queueEntry({ targets: [{ kind: 'session', id: `ghost-${index}` }] }))
    await writeQueueFile(world.deferredFile, entries)
    const engine = world.engine()
    assert.equal((await engine.deferredList()).deferred.entries.length, 100)
    assert.equal((await engine.inventory()).deferred.count, 100)
    resetDeferredMarker()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results.length, 100, 'the boot run is bounded by the same cap')
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.lastRun.results.length, 100)
  })

  test('defer counts entries not targets, caps targets at 64 and rejects a non-string confirmationText', async () => {
    const specs = []
    for (let index = 0; index < 64; index += 1) specs.push({ id: `c${index}`, createdAt: index })
    const world = await makeWorld({ sessions: specs })
    const engine = world.engine()
    const all = specs.map((spec) => ({ kind: 'session', id: spec.id }))
    const accepted = await engine.defer({ targets: all, mode: 'trash' })
    assert.equal(accepted.ok, true)
    assert.equal(accepted.deferred.count, 1, 'count is queued entries, not the 64 targets')
    assert.equal((await readQueueFile(world.deferredFile)).entries.length, 1)
    assert.equal((await readQueueFile(world.deferredFile)).entries[0].reviewedItems.length, 64)
    const tooMany = [...all, { kind: 'session', id: 'c-extra' }]
    assertFail(await engine.defer({ targets: tooMany, mode: 'trash' }), 'BAD_REQUEST')
    assertFail(
      await engine.defer({ targets: [{ kind: 'session', id: 'c0' }], mode: 'trash', confirmationText: 123 }),
      'BAD_REQUEST',
    )
    assert.equal((await readQueueFile(world.deferredFile)).entries.length, 1, 'rejected requests write nothing')
  })

  test('defer on an unusable queue location degrades to an IO_ERROR envelope', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const notADirectory = path.join(world.root, 'cleanup-file')
    await fsp.writeFile(notADirectory, 'x')
    const engine = world.engine({ config: { deferredFile: path.join(notADirectory, 'deferred.json') } })
    assertFail(await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }), 'IO_ERROR')
    await assertExists(world.dirOfSession('s1'), 'nothing is deleted when the queue cannot be located')
  })
})

// #endregion

// #region P1 feature regressions: audit + settings (SPEC §5.9/§4.8) ---------------------------

/** Read the audit log as parsed records (append order = oldest first). */
async function readAudit(world) {
  let text
  try {
    text = await fsp.readFile(world.auditFile, 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

/** Write one trash entry directory with a metadata file (lifecycle/audit fixtures). */
async function writeTrashEntry(world, id, { bytes = 0, movedAt = 0, kind = 'session' } = {}) {
  const directory = path.join(world.trashRoot, id)
  await fsp.mkdir(directory, { recursive: true })
  await fsp.writeFile(
    path.join(directory, 'meta.json'),
    `${JSON.stringify({ version: 1, kind, title: id, originalPath: path.join(world.root, 'gone', id), movedAt, bytes, files: 1, dirs: 0 })}\n`,
  )
  return directory
}

/** Write a v2 queue document directly (claims/retained fixtures). */
async function writeQueueDocument(world, document) {
  await fsp.mkdir(path.dirname(world.deferredFile), { recursive: true })
  await fsp.writeFile(
    world.deferredFile,
    `${JSON.stringify({ version: 2, entries: [], retained: [], lastRun: null, ...document }, null, 2)}\n`,
  )
}

describe('session trash availability precheck (0.6.3)', () => {
  test('an unusable trash location blocks a session-only trash plan at plan time', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n' }] })
    const fsOps = { stat: async () => { throw new Error('EIO: trash volume unavailable') } }
    const engine = world.engine({ fsOps })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['TRASH_UNAVAILABLE'])
  })
})

describe('effective working-directory probe (0.6.3)', () => {
  test('a throwing effective-cwd probe blocks the workspace instead of falling back to the header', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    world.agentStore.set('s1', {
      status: 'idle',
      session: { id: 's1', header: { cwd: path.join(world.root, 'elsewhere') } },
    })
    const agents = { list: () => [...world.agentStore.entries()].map(([id, agent]) => ({ id, ...agent })) }
    const engine = world.engine({
      agents,
      workingDirectory: { get() { throw new Error('working-directory service is wedged') } },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['IO_ERROR'])
    assert.match(plan.blockers[0].message, /could not be verified/)
  })
})

describe('deferred in-flight ownership (0.6.3)', () => {
  beforeEach(resetDeferredMarker)

  test('a fresh in-flight entry is not overwritten by defer or removed by cancel', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const entry = queueEntry({ targets: [{ kind: 'session', id: 's1' }], inFlightAt: world.clock.now() - 1000 })
    await writeQueueDocument(world, { entries: [entry] })
    const engine = world.engine()
    assertFail(await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }), 'DEFERRED_BUSY')
    assertFail(await engine.deferredCancel({ entryIds: [entry.id] }), 'DEFERRED_BUSY')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.equal(document.entries[0].id, entry.id, 'the in-flight entry survives untouched')
  })

  test('a stale in-flight entry may be replaced, matching the claim takeover window', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const stale = queueEntry({
      targets: [{ kind: 'session', id: 's1' }],
      inFlightAt: world.clock.now() - DEFERRED_CLAIM_STALE_MS - 1000,
    })
    await writeQueueDocument(world, { entries: [stale] })
    const response = await world.engine().defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
    assert.equal(response.ok, true)
    assert.equal(response.deferred.replaced, true)
    assert.equal(response.deferred.count, 1)
  })

  test('an ownerless run claim older than the short grace releases an old in-flight entry', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const stale = queueEntry({
      targets: [{ kind: 'session', id: 's1' }],
      inFlightAt: world.clock.now() - DEFERRED_CLAIM_STALE_MS - 1000,
    })
    await writeQueueDocument(world, { entries: [stale] })
    const runLockPath = `${world.deferredFile}.run.lock`
    await fsp.writeFile(runLockPath, '')
    const old = new Date(world.clock.now() - DEFERRED_EMPTY_LOCK_GRACE_MS - 1000)
    await fsp.utimes(runLockPath, old, old)
    const response = await world.engine().defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(response.deferred.replaced, true)
  })
})

describe('deferred partial execution (0.6.3)', () => {
  beforeEach(resetDeferredMarker)

  test('a blocked root stays queued while the rest of the entry is deleted', async () => {
    const world = await makeWorld({
      sessions: [{ id: 's1', content: 'a\n' }, { id: 's2', content: 'b\n' }],
      live: ['s1'],
    })
    await writeQueueDocument(world, {
      entries: [queueEntry({ targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }] })],
    })
    const engine = world.engine()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results.length, 1, 'the partially executed entry is not retried in the same run')
    const result = outcome.results[0]
    assert.equal(result.status, 'trashed')
    assert.equal(result.code, 'SESSION_LIVE')
    assert.deepEqual(result.retainedTargets, [{ kind: 'session', id: 's1' }])
    assert.match(result.reason, /still blocked/)
    await assertGone(world.dirOfSession('s2'), 'the executable root was deleted')
    await assertExists(world.dirOfSession('s1'), 'the blocked root is untouched')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.deepEqual(document.entries[0].targets, [{ kind: 'session', id: 's1' }])
    assert.equal(document.entries[0].inFlightAt, null)
    assert.deepEqual(document.lastRun.results[0].retainedTargets, [{ kind: 'session', id: 's1' }])
    const startupAudit = (await readAudit(world)).filter((record) => record.source === 'startup' && record.action === 'delete')
    assert.equal(startupAudit.length, 1)
    // P2-9: the start-up audit names the planned path for each executed item so an irreversible
    // deletion stays traceable. The `lastRun` result itself keeps its frozen 3-field item shape.
    assert.deepEqual(startupAudit[0].items, [
      { kind: 'session', id: 's2', status: 'trashed', code: null, path: world.dirOfSession('s2'), title: 's2' },
    ])
    // The audit must describe what was actually executed, not every root the entry named.
    assert.deepEqual(startupAudit[0].targets, [{ kind: 'session', id: 's2' }])
    assert.ok(startupAudit[0].bytes > 0)
    assert.equal(startupAudit[0].entryIds.length, 1)
    assert.equal(typeof startupAudit[0].entryIds[0], 'string')

    // The next start retries only the blocked remainder, now that it is no longer live.
    world.liveStore.delete('s1')
    world.clock.advance(10)
    resetDeferredMarker()
    const second = await world.engine().runDeferred()
    assert.equal(second.ran, true)
    await assertGone(world.dirOfSession('s1'))
    const after = await readQueueFile(world.deferredFile)
    assert.deepEqual(after.entries, [])
    assert.deepEqual(after.retained, [])
  })

  test('a wall-clock rollback does not starve a requeued remainder', async () => {
    const world = await makeWorld({
      sessions: [{ id: 's1', content: 'a\n' }, { id: 's2', content: 'b\n' }],
      live: ['s1'],
      startClock: 1_000_000,
    })
    await writeQueueDocument(world, {
      entries: [queueEntry({ targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }] })],
    })
    const first = await world.engine().runDeferred()
    assert.equal(first.ran, true)
    await assertExists(world.dirOfSession('s1'))
    // The next Host starts with a clock far in the past (timezone/VN snapshot/restored VM). A
    // wall-clock eligibility filter would skip the entry forever; the run-start id snapshot does
    // not care about time at all.
    world.clock.set(1)
    world.liveStore.delete('s1')
    resetDeferredMarker()
    const second = await world.engine().runDeferred()
    assert.equal(second.ran, true)
    await assertGone(world.dirOfSession('s1'))
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('a queue write failure after execution is reported as persistenceError', { skip: process.platform === 'win32' }, async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n' }] })
    await writeQueueDocument(world, { entries: [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })] })
    // The queue document is written by lib/deferred.js directly (not through the engine's fsOps), so
    // the failure is induced by making the queue directory read-only right after the payload moved —
    // exactly the window where a real ENOSPC/EACCES would hit the finalization.
    const fsOps = {
      rename: async (...args) => {
        const result = await nodeFs.rename(...args)
        await fsp.chmod(world.stateDir, 0o500)
        return result
      },
    }
    try {
      const outcome = await world.engine({ fsOps }).runDeferred()
      assert.equal(outcome.ran, false, 'the last-run summary could not be written')
      assert.equal(outcome.results.length, 1)
      const result = outcome.results[0]
      assert.equal(result.status, 'trashed')
      assert.match(String(result.persistenceError), /could not be updated/)
      // 0.6.5: the unreleased claim is reported instead of implying an immediate retry.
      assert.equal(result.claimReleased, false)
      assert.match(String(result.persistenceError), /claim could not be released/)
      await assertGone(world.dirOfSession('s1'), 'the deletion itself succeeded')
    } finally {
      await fsp.chmod(world.stateDir, 0o700)
    }
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1, 'the entry is kept for the next start')
    assert.equal(typeof document.entries[0].inFlightAt, 'number', 'a failed release leaves the stale claim to be taken over next run')
  })

  test('a failed queued root is kept with the blocked remainder instead of being lost', async () => {
    const world = await makeWorld({
      sessions: [{ id: 's1', content: 'a\n' }, { id: 's2', content: 'b\n' }, { id: 's3', content: 'c\n' }],
      live: ['s1'],
    })
    const failingS2 = {
      rename: async (from, to) => {
        if (String(from).includes(`${path.sep}s2`)) throw new Error('EIO: simulated failure')
        return nodeFs.rename(from, to)
      },
    }
    await writeQueueDocument(world, {
      entries: [queueEntry({ targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }, { kind: 'session', id: 's3' }] })],
    })
    const outcome = await world.engine({ fsOps: failingS2 }).runDeferred()
    assert.equal(outcome.ran, true)
    const result = outcome.results[0]
    assert.equal(result.status, 'trashed')
    assert.deepEqual(
      result.retainedTargets.map((target) => target.id).sort(),
      ['s1', 's2'],
      'the blocked and the failed root both stay retryable',
    )
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries[0].targets.map((target) => target.id).sort(), ['s1', 's2'])
    await assertGone(world.dirOfSession('s3'))
  })

  test('a requeued remainder drops the permanent typed-name anchor it no longer names', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }],
      sessions: [{ id: 's1', content: 'log\n' }],
      live: ['s1'],
    })
    await writeQueueDocument(world, {
      entries: [queueEntry({
        mode: 'permanent',
        includeSessions: false,
        targets: [{ kind: 'workspace', id: 'ws1' }, { kind: 'session', id: 's1' }],
        confirmationText: 'ws1',
        confirmedDirectory: { workspaceId: 'ws1', path: world.dirOf('ws1'), device: null, inode: null },
      })],
    })
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'deleted')
    await assertGone(world.dirOf('ws1'))
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries[0].targets, [{ kind: 'session', id: 's1' }])
    assert.equal(document.entries[0].confirmedDirectory, null)
    assert.equal(document.entries[0].confirmationText, null)
    // The next start can retry the remainder without the stale "type the folder name" gate.
    world.liveStore.delete('s1')
    world.clock.advance(10)
    resetDeferredMarker()
    const second = await world.engine().runDeferred()
    assert.equal(second.ran, true)
    await assertGone(world.dirOfSession('s1'))
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('a blocker on a swept-in session keeps the whole entry untouched', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }],
      sessions: [{ id: 's1', content: 'log\n' }],
      live: ['s1'],
    })
    world.snapshot('s1').header.cwd = world.dirOf('ws1')
    await writeQueueDocument(world, {
      entries: [queueEntry({ targets: [{ kind: 'workspace', id: 'ws1' }], includeSessions: true })],
    })
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'skipped')
    // The workshop-level blocker attributes to the queued root, but the swept session's own
    // SESSION_LIVE blocker cannot be isolated without changing what the user reviewed, so the entry
    // is never split. The reported code is the first blocker in plan order.
    assert.equal(outcome.results[0].code, 'WORKSPACE_HAS_LIVE_SESSIONS')
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [], 'nothing was executed and the entry moved to retained')
    assert.equal(document.retained.length, 1)
    await assertExists(world.dirOf('ws1'), 'the workspace directory is untouched')
    await assertExists(world.dirOfSession('s1'), 'the swept session log is untouched')
  })
})

describe('audit log (SPEC §5.9)', () => {
  test('an immediate trash deletion appends one delete record and the inventory shows it newest-first', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }, { id: 's2' }] })
    const engine = world.engine()
    for (const id of ['s1', 's2']) {
      const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id }], mode: 'trash' }))
      assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    }
    const records = await readAudit(world)
    assert.equal(records.length, 2)
    assert.deepEqual(records.map((record) => record.action), ['delete', 'delete'])
    assert.deepEqual(records[0].targets, [{ kind: 'session', id: 's1' }])
    assert.equal(records[0].source, 'immediate')
    const inventory = await engine.inventory()
    assert.equal(inventory.audit.enabled, true)
    assert.equal(inventory.audit.recent.length, 2)
    assert.deepEqual(Object.keys(inventory.audit.recent[0]).sort(), ['action', 'at', 'bytes', 'code', 'entryIds', 'items', 'mode', 'source', 'status', 'targets'])
    assert.deepEqual(inventory.audit.recent[0].targets, [{ kind: 'session', id: 's2' }], 'newest record first')
    assert.equal(inventory.audit.recent[0].action, 'delete')
    assert.equal(inventory.audit.recent[0].source, 'immediate')
    assert.equal(inventory.audit.recent[0].mode, 'trash')
    assert.equal(inventory.audit.recent[0].status, 'trashed')
    assert.ok(inventory.audit.recent[0].bytes > 0)
    // 0.6.3: per-item detail and the trash entry ids travel with the record.
    assert.deepEqual(inventory.audit.recent[0].items, [{ kind: 'session', id: 's2', status: 'trashed', code: null }])
    assert.equal(inventory.audit.recent[0].entryIds.length, 1)
    assert.equal(typeof inventory.audit.recent[0].entryIds[0], 'string')
    assert.equal(inventory.audit.healthy, true)
    assert.equal(inventory.audit.writeFailures, 0)
    assert.equal(typeof inventory.audit.lastWriteAt, 'number')
  })

  test('inventory.audit carries the write-health block as `health` next to the flat fields', async () => {
    // The page reads `inventory.audit.health`; the flat fields stay for older clients. Both must
    // describe the same log, so the block can never disagree with the top-level values.
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const healthy = await engine.inventory()
    assert.equal(healthy.audit.healthy, true)
    assert.deepEqual(healthy.audit.health, {
      healthy: true,
      writeFailures: 0,
      lastWriteAt: null,
      lastError: null,
      lastRotationError: null,
    })
  })

  test('a failed audit write is reported through inventory.audit.health', async () => {
    // A log that cannot be written is a silent data-loss mode: the deletion still happens, so the
    // only trace is the health block. The page must be able to show it.
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'abc' }] })
    const blocker = path.join(world.root, 'not-a-directory')
    await fsp.writeFile(blocker, 'x')
    const engine = world.engine({ config: { auditFile: path.join(blocker, 'audit.jsonl') } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true, 'auditing never blocks the deletion')
    const inventory = await engine.inventory()
    assert.equal(inventory.audit.healthy, false)
    assert.equal(inventory.audit.health.healthy, false, 'the health block says the log is broken')
    assert.equal(inventory.audit.health.writeFailures, 1)
    assert.equal(typeof inventory.audit.health.lastError, 'string')
    assert.equal(inventory.audit.health.lastError, inventory.audit.lastError, 'block and flat field agree')
  })

  test('a trash purge records the entries it actually removed', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }],
      sessions: [{ id: 's1', content: 'log\n' }],
    })
    const engine = world.engine()
    const planWs = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: planWs.planId })).ok, true)
    const planS = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: planS.planId })).ok, true)
    const purged = await purgeAll(engine)
    assert.equal(purged.ok, true)
    const records = await readAudit(world)
    const purge = records.find((record) => record.action === 'purge')
    assert.ok(purge)
    assert.equal(purge.entryIds.length, 2, 'the actual removed entry ids are recorded')
    assert.equal(purge.entries.length, 2)
    const paths = purge.entries.map((entry) => entry.originalPath)
    assert.ok(paths.some((target) => String(target).endsWith('s1')), 'session entry path recorded')
    assert.ok(paths.some((target) => String(target).endsWith('ws1')), 'workspace entry path recorded')
    assert.ok(purge.entries.every((entry) => typeof entry.title === 'string' && entry.title !== ''))
    const inventory = await engine.inventory()
    assert.equal(inventory.audit.recent[0].action, 'purge')
    assert.equal(inventory.audit.recent[0].entryIds.length, 2)
    assert.equal(inventory.audit.recent[0].entries.length, 2)
  })

  test('a start-up run records per-entry skip/delete records plus one startup-run summary', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }, { id: 's2', content: 'y' }], live: ['s2'] })
    await writeQueueDocument(world, {
      entries: [
        queueEntry({ targets: [{ kind: 'session', id: 's1' }] }),
        queueEntry({ targets: [{ kind: 'session', id: 's2' }] }),
        queueEntry({ targets: [{ kind: 'session', id: 'ghost' }] }),
      ],
    })
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results.length, 3)
    const records = await readAudit(world)
    const startupRecords = records.filter((record) => record.source === 'startup')
    assert.deepEqual(startupRecords.map((record) => record.action), ['delete', 'skip', 'delete', 'startup-run'])
    assert.equal(startupRecords[0].status, 'trashed')
    assert.equal(startupRecords[1].code, 'SESSION_LIVE')
    assert.equal(startupRecords[2].status, 'failed')
    assert.equal(startupRecords[3].applied, 1)
    assert.equal(startupRecords[3].skipped, 1)
    assert.equal(startupRecords[3].failed, 1)
    const inventory = await world.engine().inventory()
    assert.deepEqual(inventory.audit.lastStartup, { at: world.clock.now(), applied: 1, skipped: 1, failed: 1 })
    assert.deepEqual(inventory.deferred, { count: 0, retained: 2, lastRun: (await readQueueFile(world.deferredFile)).lastRun })
  })

  test('trash restore/purge and queue defer/cancel/requeue are all audited', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }, { id: 's2', content: 'y' }] })
    const engine = world.engine()
    // defer -> cancel (queue write paths)
    const queued = await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
    assert.equal(queued.ok, true)
    const queuedId = queued.deferred.entryIds[0]
    assert.deepEqual(await engine.deferredCancel({ entryIds: [queuedId] }), { ok: true, cancelled: 1 })
    // immediate delete -> restore
    const firstPlan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: firstPlan.planId })).ok, true)
    const [entry] = (await engine.trashList()).entries
    assert.equal((await engine.trashRestore({ entryId: entry.id })).ok, true)
    // immediate delete -> purge
    const secondPlan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's2' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: secondPlan.planId })).ok, true)
    const [purgeEntry] = (await engine.trashList()).entries
    const purged = await engine.trashPurge({ entryIds: [purgeEntry.id] })
    assert.equal(purged.ok, true)
    assert.ok(purged.bytes > 0)
    // requeue (retained fixture)
    await writeQueueDocument(world, {
      retained: [{ at: 1, status: 'skipped', code: 'SESSION_LIVE', reason: 'busy', entry: queueEntry({ mode: 'trash', targets: [{ kind: 'session', id: 's1' }] }) }],
      entries: [],
    })
    const requeued = await engine.deferredRequeue({ all: true })
    assert.equal(requeued.ok, true)
    assert.equal(requeued.requeued, 1)
    const records = await readAudit(world)
    const actions = records.map((record) => record.action)
    for (const action of ['defer', 'cancel', 'delete', 'restore', 'purge', 'requeue']) {
      assert.ok(actions.includes(action), `expected an audit record for ${action}; got ${actions.join(',')}`)
    }
    assert.ok(records.some((record) => record.action === 'restore' && Array.isArray(record.entryIds)))
    assert.ok(records.some((record) => record.action === 'purge' && record.bytes > 0))
  })

  test('auditEnabled:false records nothing and the inventory reports enabled:false', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine({ config: { auditEnabled: false } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    assert.equal(await exists(world.auditFile), false, 'a disabled audit writes no file')
    const inventory = await engine.inventory()
    assert.deepEqual(inventory.audit, {
      enabled: false, healthy: true, writeFailures: 0, lastWriteAt: null,
      lastError: null, lastRotationError: null, lastStartup: null, recent: [],
      health: { healthy: true, writeFailures: 0, lastWriteAt: null, lastError: null, lastRotationError: null },
    })
  })

  test('the audit log rotates to one generation past auditMaxBytes', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine({ config: { auditMaxBytes: 250 } })
    for (let index = 0; index < 10; index += 1) {
      const queued = await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
      assert.equal(queued.ok, true)
    }
    const rotated = `${world.auditFile}.1`
    assert.equal(await exists(rotated), true, 'the previous generation exists')
    const current = await fsp.stat(world.auditFile)
    assert.ok(current.size > 0)
    const currentRecords = await readAudit(world)
    assert.ok(currentRecords.length >= 1)
    const rotatedText = await fsp.readFile(rotated, 'utf8')
    assert.ok(rotatedText.split('\n').filter((line) => line.trim() !== '').length >= 1)
    assert.ok((await engine.inventory()).audit.recent.length <= 10)
  })

  test('an unwritable audit log never fails the deletion and the inventory still answers', { skip: process.platform === 'win32' }, async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    const engine = world.engine()
    // Only the audit log is made unwritable (a directory where the JSONL file should be): auditing
    // is diagnostic, while the mutation lock in the same state directory stays usable. A lock I/O
    // failure is a different, safety-critical refusal (see the mutation-lock hardening tests).
    await fsp.mkdir(world.stateDir, { recursive: true })
    await fsp.mkdir(world.auditFile)
    try {
      const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
      const executed = await engine.execute({ planId: plan.planId })
      assert.equal(executed.ok, true, 'auditing is diagnostic, never load-bearing')
      assert.deepEqual(executed.result.items.map((item) => item.status), ['trashed'])
      const inventory = await engine.inventory()
      assert.equal(inventory.ok, true)
      assert.equal(inventory.audit.enabled, true)
      assert.ok(Array.isArray(inventory.audit.recent), 'the overview stays total')
      // Nothing reached the unwritable file: the log is diagnostic and never persisted a torn state.
      assert.deepEqual(await readAudit(world), [])
      // 0.6.3: the failure is visible instead of the page pretending an audit trail exists.
      assert.equal(inventory.audit.healthy, false)
      assert.ok(inventory.audit.writeFailures >= 1)
      assert.equal(typeof inventory.audit.lastError, 'string')
    } finally {
      await fsp.rm(world.auditFile, { recursive: true, force: true })
    }
  })
})

describe('audit detail for executed plans (P2-9)', () => {
  test('records the planned path and title of every item and the failure message', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'Proj', sessionIds: ['s1', 's2'] }],
      sessions: [
        { id: 's1', content: 'a\n', createdAt: 1 },
        { id: 's2', content: 'b\n', createdAt: 2 },
      ],
    })
    world.snapshot('s1').header.cwd = path.join(world.root, 'projects', 'alpha')
    world.snapshot('s2').header.cwd = path.join(world.root, 'projects', 'beta')
    const unpin = world.registry.unpinSession
    world.registry.unpinSession = async (id) => {
      if (id === 's1') throw new Error('registry storage is read-only')
      return unpin(id)
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true)
    const record = (await readAudit(world)).filter((entry) => entry.action === 'delete').at(-1)
    assert.ok(record)
    assert.equal(record.items.length, 3)
    assert.equal('itemsTotal' in record, false, 'all three items fit under the raised cap')
    const workspaceItem = record.items.find((item) => item.kind === 'workspace-dir')
    assert.equal(workspaceItem.path, world.dirOf('ws1'))
    assert.equal(workspaceItem.title, 'Proj')
    const failed = record.items.find((item) => item.id === 's1')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.path, world.dirOfSession('s1'))
    assert.equal(failed.title, 'alpha', 'the session title is the trash title')
    assert.match(failed.message, /registry sets could not be updated/)
    const succeeded = record.items.find((item) => item.id === 's2')
    assert.equal(succeeded.status, 'trashed')
    assert.equal(succeeded.path, world.dirOfSession('s2'))
    assert.equal(succeeded.title, 'beta')
    assert.equal('message' in succeeded, false, 'only failed items carry a message')
  })

  test('keeps every item detail when a plan executes more than 64 items', async () => {
    const sessionIds = []
    const sessions = []
    for (let index = 0; index < 70; index += 1) {
      sessionIds.push(`s${index}`)
      sessions.push({ id: `s${index}`, content: 'x\n', sizeBytes: 2, createdAt: index })
    }
    const world = await makeWorld({ workspaceFormat: 'env', workspaces: [{ id: 'ws1', title: 'Big', sessionIds }], sessions })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true, JSON.stringify(executed))
    assert.equal(executed.result.items.length, 71)
    const record = (await readAudit(world)).filter((entry) => entry.action === 'delete').at(-1)
    assert.equal(record.items.length, 71, 'the audit keeps more than the old 64-item cap')
    assert.equal('itemsTotal' in record, false)
    for (const sessionId of ['s0', 's69']) {
      const item = record.items.find((entry) => entry.id === sessionId)
      assert.ok(item, `${sessionId} is recorded`)
      assert.equal(item.path, world.dirOfSession(sessionId))
    }
  })
})

describe('audit module serialization and health (0.6.3)', () => {
  test('concurrent appends are serialized and health reports the last write', async () => {
    const root = path.join(TMP, `audit-module-${++caseId}`)
    await fsp.mkdir(root, { recursive: true })
    const filePath = path.join(root, 'audit.jsonl')
    const log = await createAuditLog({ filePath, maxBytes: 0, enabled: true, now: () => 1234 })
    await Promise.all(Array.from({ length: 25 }, (_, index) => log.append({
      source: 'immediate',
      action: 'delete',
      status: 'trashed',
      targets: [{ kind: 'session', id: `s${index}` }],
    })))
    const text = await fsp.readFile(filePath, 'utf8')
    assert.equal(text.split('\n').filter((line) => line.trim() !== '').length, 25, 'no lost or interleaved lines')
    const health = log.health()
    assert.deepEqual({ ...health, lastError: null, lastRotationError: null }, {
      healthy: true,
      writeFailures: 0,
      lastWriteAt: 1234,
      lastError: null,
      lastRotationError: null,
    })
  })

  test('a write failure is reported through health without throwing', { skip: process.platform === 'win32' }, async () => {
    const root = path.join(TMP, `audit-failure-${++caseId}`)
    await fsp.mkdir(root, { recursive: true })
    const log = await createAuditLog({ filePath: path.join(root, 'audit.jsonl'), maxBytes: 0, enabled: true, now: () => 5 })
    await fsp.chmod(root, 0o500)
    try {
      const appended = await log.append({ action: 'delete', status: 'trashed', targets: [] })
      assert.equal(appended, false)
      const health = log.health()
      assert.equal(health.healthy, false)
      assert.equal(health.writeFailures, 1)
      assert.equal(typeof health.lastError, 'string')
    } finally {
      await fsp.chmod(root, 0o700)
    }
  })

  test('a write failure that is followed by a success becomes healthy again', { skip: process.platform === 'win32' }, async () => {
    const root = path.join(TMP, `audit-recovery-${++caseId}`)
    await fsp.mkdir(root, { recursive: true })
    const log = await createAuditLog({ filePath: path.join(root, 'audit.jsonl'), maxBytes: 0, enabled: true, now: () => 9 })
    await fsp.chmod(root, 0o500)
    try {
      assert.equal(await log.append({ action: 'delete', status: 'trashed', targets: [] }), false)
      assert.equal(log.health().healthy, false)
    } finally {
      await fsp.chmod(root, 0o700)
    }
    assert.equal(await log.append({ action: 'delete', status: 'trashed', targets: [] }), true)
    const health = log.health()
    assert.equal(health.healthy, true, 'the current state recovered')
    assert.equal(health.lastError, null)
    assert.equal(health.writeFailures, 1, 'the historical failure count is kept')
  })

  test('a rotation failure is reported separately and does not drop the record', async () => {
    const root = path.join(TMP, `audit-rotation-${++caseId}`)
    await fsp.mkdir(root, { recursive: true })
    const filePath = path.join(root, 'audit.jsonl')
    // A directory at the rotated path makes the rename fail while the current file stays writable.
    await fsp.mkdir(`${filePath}.1`, { recursive: true })
    await fsp.writeFile(filePath, 'x\n')
    const log = await createAuditLog({ filePath, maxBytes: 1, enabled: true, now: () => 11 })
    assert.equal(await log.append({ action: 'delete', status: 'trashed', targets: [] }), true)
    const health = log.health()
    assert.equal(health.healthy, true, 'appending still works')
    assert.equal(typeof health.lastRotationError, 'string')
    assert.ok((await fsp.readFile(filePath, 'utf8')).includes('"action":"delete"'), 'the record reached the file')
  })

  test('per-record item and entry detail is bounded', async () => {
    const root = path.join(TMP, `audit-bounds-${++caseId}`)
    await fsp.mkdir(root, { recursive: true })
    const filePath = path.join(root, 'audit.jsonl')
    const log = await createAuditLog({ filePath, maxBytes: 0, enabled: true, now: () => 7 })
    const items = Array.from({ length: 600 }, (_, index) => ({ kind: 'session', id: `s${index}`, status: 'trashed', code: null }))
    const entries = Array.from({ length: 80 }, (_, index) => ({ id: `e${index}`, kind: 'session', title: `t${index}`, originalPath: `/p/${index}` }))
    assert.equal(await log.append({ action: 'delete', status: 'trashed', targets: [], items, entries }), true)
    const record = JSON.parse((await fsp.readFile(filePath, 'utf8')).trim())
    assert.equal(record.items.length, 512)
    assert.equal(record.itemsTotal, 600)
    assert.equal(record.entries.length, 50)
  })
})

describe('settings (SPEC §4.8)', () => {
  const SETTING_KEYS = [
    'allowPermanentDeletion',
    'auditEnabled',
    'auditMaxBytes',
    'gitSafetyCheck',
    'maxPlans',
    'maxScanEntries',
    'planTtlMs',
    'scanTimeoutMs',
    'trashMaxBytes',
    'trashRetentionDays',
    'trashRoot',
  ]

  test('settings.get reports effective settings, loader-row defaults, overrides and writability', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    await fsp.mkdir(path.dirname(world.settingsFile), { recursive: true })
    await fsp.writeFile(world.settingsFile, JSON.stringify({ version: 1, overrides: { maxPlans: 9, auditEnabled: false } }))
    const engine = world.engine({ config: { maxPlans: 7, auditEnabled: false }, baseConfig: { maxPlans: 5 } })
    const response = await engine.settingsGet()
    assert.equal(response.ok, true)
    assert.deepEqual(Object.keys(response).sort(), ['defaults', 'ok', 'overrides', 'persisted', 'settings'])
    assert.deepEqual(Object.keys(response.settings).sort(), SETTING_KEYS)
    assert.deepEqual(Object.keys(response.defaults).sort(), SETTING_KEYS)
    assert.equal(response.settings.maxPlans, 7)
    assert.equal(response.defaults.maxPlans, 5)
    assert.deepEqual(response.overrides, { auditEnabled: false, maxPlans: 9 })
    assert.equal(response.persisted, true)
  })

  test('settings.set applies at runtime and persists version-1 overrides next to the queue', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello world' } }] })
    const engine = world.engine()
    const set = await engine.settingsSet({ patch: { trashMaxBytes: 1, auditEnabled: false } })
    assert.equal(set.ok, true)
    assert.equal(set.persisted, true)
    assert.equal(set.settings.trashMaxBytes, 1)
    assert.equal(set.settings.auditEnabled, false)
    assert.deepEqual(Object.keys(set.warnings ?? {}), [])
    const persisted = JSON.parse(await fsp.readFile(world.settingsFile, 'utf8'))
    assert.equal(persisted.version, 1)
    assert.deepEqual(persisted.overrides, { auditEnabled: false, trashMaxBytes: 1 })
    // The runtime change is effective, not just persisted.
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const inventory = await engine.inventory()
    assert.equal(inventory.trash.overCapacity, true)
    assert.equal(inventory.audit.enabled, false)
    assert.deepEqual(await readAudit(world), [], 'turning auditing off stops writes immediately')
  })

  test('settings.set rejects unknown fields and every documented bound with details.field', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    const invalid = [
      { nope: 1 },
      { maxScanEntries: 0 },
      { maxScanEntries: 5_000_001 },
      { scanTimeoutMs: 0 },
      { scanTimeoutMs: 600_001 },
      { planTtlMs: 999 },
      { planTtlMs: 86_400_001 },
      { maxPlans: 0 },
      { maxPlans: 1_001 },
      { auditMaxBytes: -1 },
      { auditMaxBytes: 1_073_741_825 },
      { trashRetentionDays: 3651 },
      { trashMaxBytes: -1 },
      { allowPermanentDeletion: 'yes' },
      { trashRoot: 'relative/trash' },
    ]
    for (const patch of invalid) {
      const field = Object.keys(patch)[0]
      const response = await engine.settingsSet({ patch })
      assert.equal(response.ok, false, JSON.stringify(patch))
      assert.equal(response.error.code, 'BAD_REQUEST', JSON.stringify(patch))
      assert.equal(response.error.details.field, field, JSON.stringify(patch))
    }
    assertFail(await engine.settingsSet({}), 'BAD_REQUEST')
    assertFail(await engine.settingsSet(null), 'BAD_REQUEST')
    // The documented bounds are inclusive.
    const lower = await engine.settingsSet({
      patch: { maxScanEntries: 1, scanTimeoutMs: 1, planTtlMs: 1_000, maxPlans: 1, auditMaxBytes: 0, trashRetentionDays: 0, trashMaxBytes: 0 },
    })
    assert.equal(lower.ok, true)
    const upper = await engine.settingsSet({
      patch: { maxScanEntries: 5_000_000, scanTimeoutMs: 600_000, planTtlMs: 86_400_000, maxPlans: 1_000, auditMaxBytes: 1_073_741_824, trashRetentionDays: 3_650, trashMaxBytes: 1e15 },
    })
    assert.equal(upper.ok, true)
  })

  test('a trashRoot change is accepted with the EXISTING_DATA_STAYS warning', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    const newTrashRoot = path.join(world.root, 'new-trash')
    const response = await engine.settingsSet({ patch: { trashRoot: newTrashRoot } })
    assert.equal(response.ok, true)
    assert.equal(response.settings.trashRoot, newTrashRoot)
    assert.deepEqual(response.warnings.map((warning) => [warning.field, warning.code]), [['trashRoot', 'EXISTING_DATA_STAYS']])
    assert.match(response.warnings[0].message, /old location/)
  })

  test('a trashRoot change invalidates every retained plan', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.settingsSet({ patch: { trashRoot: path.join(world.root, 'moved-trash') } })).ok, true)
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'PLAN_UNKNOWN')
    await assertExists(world.dirOf('ws1'), 'the directory was not touched by a stale plan')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('execute re-checks the permanent-deletion switch instead of trusting the plan', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
    assert.equal(plan.mode, 'permanent')
    // A non-path setting keeps the reviewed plan alive, so the switch must be re-read at execute.
    assert.equal((await engine.settingsSet({ patch: { allowPermanentDeletion: false } })).ok, true)
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'PERMANENT_DISABLED')
    await assertExists(world.dirOfSession('s1'), 'the log survives a disabled permanent deletion')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('auditMaxBytes applies to the already-instantiated audit log', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine({ config: { auditMaxBytes: 10_000 } })
    // inventory() instantiates the audit instance with the original (large) ceiling.
    assert.equal((await engine.inventory()).ok, true)
    assert.equal((await engine.settingsSet({ patch: { auditMaxBytes: 1 } })).ok, true)
    for (let index = 0; index < 3; index += 1) {
      const queued = await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
      assert.equal(queued.ok, true)
    }
    const rotated = `${world.auditFile}.1`
    assert.equal(await exists(rotated), true, 'the rebuilt log now rotates at the new ceiling')
    assert.equal((await readAudit(world)).length, 1, 'only the newest record stays in the current generation')
  })

  test('an unwritable settings location answers persisted:false with persistError while applying at runtime', async () => {
    const world = await makeWorld({})
    const blocked = path.join(world.root, 'blocked-settings-parent')
    await fsp.writeFile(blocked, 'x')
    const engine = world.engine({ config: { settingsFile: path.join(blocked, 'settings.json') } })
    const before = await engine.settingsGet()
    assert.equal(before.persisted, false)
    const response = await engine.settingsSet({ patch: { maxPlans: 9 } })
    assert.equal(response.ok, true)
    assert.equal(response.persisted, false)
    assert.equal(response.persistError.code, 'IO_ERROR')
    assert.equal(response.settings.maxPlans, 9, 'the runtime change still applies')
  })
})

// #endregion

// #region P1 feature regressions: trash lifecycle + retained queue + claims (SPEC §5.9/§4.7) --

describe('trash lifecycle warnings (SPEC §5.9)', () => {
  test('trashMaxBytes reports overCapacity and oldest-first suggested purge ids (bounded at 50)', async () => {
    const world = await makeWorld({})
    const ids = []
    for (let index = 0; index < 52; index += 1) {
      const id = `entry-${String(index).padStart(2, '0')}`
      ids.push(id)
      await writeTrashEntry(world, id, { bytes: 1, movedAt: 100 + index })
    }
    const engine = world.engine({ config: { trashMaxBytes: 1 } })
    const inventory = await engine.inventory()
    assert.equal(inventory.trash.entries, 52)
    assert.equal(inventory.trash.bytes, 52)
    assert.equal(inventory.trash.oldestMovedAt, 100)
    assert.equal(inventory.trash.overCapacity, true)
    assert.equal(inventory.trash.overRetention, false)
    assert.equal(inventory.trash.suggestedEntryIds.length, 50, 'the suggestion list is bounded at 50')
    assert.deepEqual(inventory.trash.suggestedEntryIds, ids.slice(0, 50), 'oldest entries first')
    // Warnings only: nothing is ever deleted by the inventory.
    assert.equal((await engine.trashList()).entries.length, 52)
  })

  test('trashRetentionDays reports only what is past retention; zero disables both warnings', async () => {
    // Use a clock far enough in the epoch that whole-day offsets stay positive.
    const world = await makeWorld({ startClock: 10 * 86_400_000 })
    await writeTrashEntry(world, 'old-entry', { bytes: 5, movedAt: world.clock.now() - 2 * 86_400_000 })
    await writeTrashEntry(world, 'fresh-entry', { bytes: 5, movedAt: world.clock.now() })
    const aging = world.engine({ config: { trashRetentionDays: 1 } })
    const aged = await aging.inventory()
    assert.equal(aged.trash.oldestMovedAt, world.clock.now() - 2 * 86_400_000)
    assert.equal(aged.trash.overRetention, true)
    assert.equal(aged.trash.overCapacity, false)
    assert.deepEqual(aged.trash.suggestedEntryIds, [])
    const quiet = world.engine({ config: { trashRetentionDays: 0, trashMaxBytes: 0 } })
    assert.equal((await quiet.inventory()).trash.overRetention, false)
    assert.equal((await quiet.inventory()).trash.overCapacity, false)
    assert.equal((await quiet.trashList()).entries.length, 2)
  })
})

describe('retained queue (SPEC §4.7)', () => {
  test('skipped and failed entries are retained with code/reason and projected without internals', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }, { id: 's2', content: 'y' }], live: ['s2'] })
    await writeQueueDocument(world, {
      entries: [
        queueEntry({ queuedAt: 1, targets: [{ kind: 'session', id: 's1' }] }),
        queueEntry({ queuedAt: 2, targets: [{ kind: 'session', id: 's2' }] }),
        queueEntry({ queuedAt: 3, targets: [{ kind: 'session', id: 'ghost' }] }),
      ],
    })
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results.length, 3)
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.retained.length, 2)
    assert.deepEqual(document.retained.map((record) => record.status), ['skipped', 'failed'])
    assert.equal(document.retained[0].code, 'SESSION_LIVE')
    assert.equal(document.retained[1].code, 'UNKNOWN_SESSION')
    const listed = await world.engine().deferredList()
    const retained = listed.deferred.retained
    assert.equal(retained.length, 2)
    for (const record of retained) {
      assert.deepEqual(Object.keys(record).sort(), ['at', 'code', 'id', 'mode', 'reason', 'status', 'targets'])
      assert.equal('entry' in record, false)
      assert.equal('confirmationText' in record, false)
    }
    assert.deepEqual(retained.map((record) => record.id), document.retained.map((record) => record.entry.id))
    const inventory = await world.engine().inventory()
    assert.deepEqual(inventory.deferred, {
      count: 0,
      retained: 2,
      lastRun: (await readQueueFile(world.deferredFile)).lastRun,
    })
  })

  test('the retained list is bounded to the newest 20 skipped/failed entries', async () => {
    const world = await makeWorld({})
    const entries = []
    for (let index = 0; index < 21; index += 1) entries.push(queueEntry({ queuedAt: index + 1, targets: [{ kind: 'session', id: `ghost-${index}` }] }))
    await writeQueueDocument(world, { entries })
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.results.length, 21)
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.retained.length, 20)
    // Newest last: the oldest record was dropped.
    assert.deepEqual(document.retained.map((record) => record.entry.targets[0].id), entries.slice(1).map((entry) => entry.targets[0].id))
  })

  test('deferred.requeue moves retained entries back and replaces equivalent target sets', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }, { id: 's2' }] })
    const active = queueEntry({ id: 'active-entry', queuedAt: 5, targets: [{ kind: 'session', id: 's1' }] })
    const retainedOne = { at: 1, status: 'skipped', code: 'SESSION_LIVE', reason: 'busy', entry: queueEntry({ id: 'retained-one', targets: [{ kind: 'session', id: 's1' }] }) }
    const retainedTwo = { at: 2, status: 'failed', code: 'UNKNOWN_SESSION', reason: 'gone', entry: queueEntry({ id: 'retained-two', targets: [{ kind: 'session', id: 's2' }] }) }
    await writeQueueDocument(world, { entries: [active], retained: [retainedOne, retainedTwo] })
    const engine = world.engine()
    const requeued = await engine.deferredRequeue({ entryIds: ['retained-one'] })
    assert.equal(requeued.ok, true)
    assert.equal(requeued.requeued, 1)
    assert.equal(requeued.count, 1, 'an equivalent target set is replaced, not duplicated')
    let document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.equal(document.entries[0].id, 'active-entry', 'the active entry id is kept on replacement')
    assert.equal(document.entries[0].queuedAt, world.clock.now())
    assert.equal(document.retained.length, 1)
    assert.equal(document.retained[0].entry.id, 'retained-two')
    const all = await engine.deferredRequeue({ all: true })
    assert.equal(all.ok, true)
    assert.equal(all.requeued, 1)
    assert.equal(all.count, 2)
    document = await readQueueFile(world.deferredFile)
    assert.equal(document.retained.length, 0)
    assert.equal(document.entries.length, 2)
    assert.deepEqual(await engine.deferredRequeue({ entryIds: ['unknown'] }), { ok: true, requeued: 0, count: 2 })
    for (const body of [null, 'x', {}, { entryIds: 'a' }, { entryIds: [1] }, { all: 'yes' }]) {
      assertFail(await engine.deferredRequeue(body), 'BAD_REQUEST', JSON.stringify(body))
    }
  })

  test('deferred.cancel can forget retained entries with the same control', async () => {
    const world = await makeWorld({})
    const retainedOne = { at: 1, status: 'skipped', code: 'SESSION_LIVE', reason: 'busy', entry: queueEntry({ id: 'keep-me', targets: [{ kind: 'session', id: 'a' }] }) }
    const retainedTwo = { at: 2, status: 'failed', code: 'UNKNOWN_SESSION', reason: 'gone', entry: queueEntry({ id: 'forget-me', targets: [{ kind: 'session', id: 'b' }] }) }
    await writeQueueDocument(world, { entries: [queueEntry({ targets: [{ kind: 'session', id: 'c' }] })], retained: [retainedOne, retainedTwo] })
    const engine = world.engine()
    const cancelled = await engine.deferredCancel({ entryIds: ['forget-me'] })
    assert.deepEqual(cancelled, { ok: true, cancelled: 1 })
    let document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.retained.map((record) => record.entry.id), ['keep-me'])
    assert.equal(document.entries.length, 1, 'active entries are untouched by a retained-only cancel')
    const all = await engine.deferredCancel({ all: true })
    assert.deepEqual(all, { ok: true, cancelled: 2 })
    document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.deepEqual(document.retained, [])
  })

  test('a retained entry survives a defer, an unrelated cancel, and a later requeue (all write paths)', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }, { id: 's2', content: 'y' }] })
    const engine = world.engine()
    // 1. Retain a failed entry through a startup run.
    await writeQueueDocument(world, { entries: [queueEntry({ targets: [{ kind: 'session', id: 'ghost-1' }] })] })
    resetDeferredMarker()
    assert.equal((await engine.runDeferred()).results[0].status, 'failed')
    let document = await readQueueFile(world.deferredFile)
    assert.equal(document.retained.length, 1)
    const retainedId = document.retained[0].entry.id
    // 2. A new defer must not wipe the retained list.
    assert.equal((await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })).ok, true)
    document = await readQueueFile(world.deferredFile)
    assert.equal(document.retained.length, 1)
    assert.equal(document.retained[0].entry.id, retainedId)
    // 3. Cancelling the (unrelated) active entry must not wipe it either.
    const activeId = document.entries[0].id
    assert.deepEqual(await engine.deferredCancel({ entryIds: [activeId] }), { ok: true, cancelled: 1 })
    document = await readQueueFile(world.deferredFile)
    assert.equal(document.retained.length, 1)
    assert.equal(document.retained[0].entry.id, retainedId)
    // 4. A second startup run appends another retained entry and keeps the first.
    await writeQueueDocument(world, { entries: [queueEntry({ targets: [{ kind: 'session', id: 'ghost-2' }] })], retained: document.retained })
    resetDeferredMarker()
    await engine.runDeferred()
    document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.retained.map((record) => record.entry.id), [retainedId, document.retained[1].entry.id])
    const secondRetainedId = document.retained[1].entry.id
    // 5. Requeueing the first entry moves it into the active queue and keeps the second retained.
    const requeued = await engine.deferredRequeue({ entryIds: [retainedId] })
    assert.equal(requeued.ok, true)
    assert.equal(requeued.requeued, 1)
    document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.deepEqual(document.retained.map((record) => record.entry.id), [secondRetainedId])
  })
})

describe('deferred crash recovery and busy startup (P2-8.1/P2-8.3)', () => {
  beforeEach(resetDeferredMarker)
  afterEach(resetDeferredMarker)

  test('a busy run does not mark this process as processed; clearing the claim lets a retry run', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const runLockPath = `${world.deferredFile}.run.lock`
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: process.pid, at: Date.now() }))
    const engine = world.engine()
    const busy = await engine.runDeferred()
    assert.deepEqual(busy, { ran: false, busy: true, results: [] })
    const processed = globalThis[DEFERRED_PROCESSED_MARKER]
    assert.equal(processed instanceof Set && processed.has(world.deferredFile), false, 'a busy run must not mark the queue processed')
    await assertExists(world.dirOfSession('s1'), 'the busy queue is not applied')
    await fsp.unlink(runLockPath)
    const retried = await engine.runDeferred()
    assert.equal(retried.ran, true, 'the same process retries once the other runner releases the claim')
    assert.equal(retried.results[0].status, 'trashed')
    await assertGone(world.dirOfSession('s1'))
  })

  test('a reclaimed in-flight entry whose targets vanished completes instead of failing', async () => {
    for (const mode of ['trash', 'permanent']) {
      const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
      await writeQueueFile(world.deferredFile, [
        queueEntry({ mode, inFlightAt: world.clock.now(), targets: [{ kind: 'session', id: 's1' }] }),
      ])
      // The crashed runner deleted the log (and the backend already forgot it) before finalizing.
      world.snapshots.delete('s1')
      await fsp.rm(world.dirOfSession('s1'), { recursive: true, force: true })
      await fsp.writeFile(`${world.deferredFile}.run.lock`, JSON.stringify({ pid: 999999999, at: world.clock.now() }))
      const outcome = await world.engine().runDeferred()
      assert.equal(outcome.ran, true, mode)
      const [result] = outcome.results
      assert.equal(result.status, mode === 'permanent' ? 'deleted' : 'trashed', mode)
      assert.equal(result.code, 'DEFERRED_ALREADY_APPLIED', mode)
      const document = await readQueueFile(world.deferredFile)
      assert.deepEqual(document.entries, [], 'the applied entry leaves the queue')
      assert.deepEqual(document.retained, [], 'an already-applied entry is not reported as a failed remainder')
      const audit = await readAudit(world)
      const applied = audit.find((record) => record.source === 'startup' && record.action === 'delete')
      assert.ok(applied, 'the recovered completion is still audited')
      assert.equal(applied.code, 'DEFERRED_ALREADY_APPLIED')
    }
  })

  test('a reclaimed in-flight entry with a surviving target keeps the ordinary failure/retained path', async () => {
    const world = await makeWorld({ sessions: [{ id: 's2', content: 'y' }] })
    await writeQueueFile(world.deferredFile, [
      queueEntry({
        inFlightAt: world.clock.now(),
        targets: [{ kind: 'session', id: 'gone' }, { kind: 'session', id: 's2' }],
      }),
    ])
    await fsp.writeFile(`${world.deferredFile}.run.lock`, JSON.stringify({ pid: 999999999, at: world.clock.now() }))
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'failed')
    assert.equal(outcome.results[0].code, 'UNKNOWN_SESSION')
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.retained.length, 1, 'the entry stays retained for review/requeue')
    assert.equal(document.retained[0].entry.id, outcome.results[0].entryId)
    await assertExists(world.dirOfSession('s2'), 'a surviving target is never deleted by the recovery path')
  })
})

describe('queue claims and the chunked start-up run (SPEC §5.9)', () => {
  test('a recently claimed entry is skipped by the run and the queue stays intact', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueDocument(world, {
      entries: [queueEntry({ id: 'claimed', queuedAt: 1, inFlightAt: world.clock.now(), targets: [{ kind: 'session', id: 's1' }] })],
    })
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.deepEqual(outcome, { ran: false, results: [] })
    await assertExists(world.dirOfSession('s1'), 'a claimed entry is not executed twice')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.equal(document.entries[0].id, 'claimed')
    const listed = await world.engine().deferredList()
    assert.equal(listed.ok, true)
    assert.equal(listed.deferred.entries.length, 1)
    assert.deepEqual((await world.engine().inventory()).deferred.count, 1)
  })

  test('a stale in-flight claim (older than 10 minutes) is retried and applied', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    const staleAt = world.clock.now() - 11 * 60_000
    await writeQueueDocument(world, {
      entries: [queueEntry({ id: 'stale', queuedAt: 1, inFlightAt: staleAt, targets: [{ kind: 'session', id: 's1' }] })],
    })
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'trashed')
    await assertGone(world.dirOfSession('s1'))
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.deepEqual(document.retained, [])
  })

  test('an entry deferred while the start-up run is executing survives for the next start', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }, { id: 's2', content: 'y' }] })
    const clock = makeClock(1_000_000)
    let releaseGate
    const gate = new Promise((resolve) => {
      releaseGate = resolve
    })
    let signalGateReached
    const gateReached = new Promise((resolve) => {
      signalGateReached = resolve
    })
    let gated = false
    const fsOps = {
      rename: async (from, to) => {
        if (!gated && String(from) === world.dirOfSession('s1')) {
          gated = true
          signalGateReached()
          await gate
        }
        return nodeFs.rename(from, to)
      },
    }
    const engine = world.engine({ now: clock.now, fsOps })
    await writeQueueDocument(world, {
      entries: [queueEntry({ id: 'pre-run-entry', queuedAt: 100, targets: [{ kind: 'session', id: 's1' }] })],
    })
    resetDeferredMarker()
    const runPromise = engine.runDeferred()
    await gateReached
    // A page reconnects while the run is mid-flight and queues new work.
    clock.set(2_000_000)
    const midRun = await engine.defer({ targets: [{ kind: 'session', id: 's2' }], mode: 'trash' })
    assert.equal(midRun.ok, true)
    releaseGate()
    const outcome = await runPromise
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results.length, 1, 'only entries that existed when the run started are applied')
    assert.equal(outcome.results[0].entryId, 'pre-run-entry')
    await assertGone(world.dirOfSession('s1'), 'the pre-run entry is applied')
    await assertExists(world.dirOfSession('s2'), 'the mid-run entry is not touched')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.deepEqual(document.entries[0].targets, [{ kind: 'session', id: 's2' }])
    assert.deepEqual(document.retained, [])
    assert.equal(document.lastRun.results.length, 1)
    const startupRecords = (await readAudit(world)).filter((record) => record.action === 'startup-run')
    assert.equal(startupRecords.length, 1)
    assert.equal(startupRecords[0].applied, 1)
    assert.equal(startupRecords[0].skipped, 0)
    assert.equal(startupRecords[0].failed, 0)
    assert.equal((await engine.inventory()).deferred.count, 1)
  })
})

describe('state-file colocation (SPEC §3)', () => {
  test('default settings and audit files live next to a configured queue file', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    assert.equal(world.settingsFile, path.join(world.stateDir, 'settings.json'))
    assert.equal(world.auditFile, path.join(world.stateDir, 'audit.jsonl'))
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    assert.equal(await exists(world.auditFile), true, 'the audit log is colocated with the queue')
    assert.equal(path.dirname(world.auditFile), world.stateDir)
    assert.equal((await engine.settingsSet({ patch: { maxPlans: 9 } })).persisted, true)
    assert.equal(await exists(world.settingsFile), true, 'settings.json is colocated with the queue')
    assert.equal(path.dirname(world.settingsFile), world.stateDir)
    assert.ok(world.auditFile.startsWith(`${world.root}${path.sep}`), 'never the real profile home')
    assert.ok(world.settingsFile.startsWith(`${world.root}${path.sep}`), 'never the real profile home')
    assert.deepEqual((await readAudit(world)).map((record) => record.action), ['delete'])
  })

  test('explicit settingsFile/auditFile configuration overrides the colocated defaults', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    const customAudit = path.join(world.root, 'custom', 'audit.jsonl')
    const customSettings = path.join(world.root, 'custom', 'settings.json')
    const engine = world.engine({ config: { auditFile: customAudit, settingsFile: customSettings } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    assert.equal(await exists(customAudit), true)
    assert.equal(await exists(world.auditFile), false)
    const set = await engine.settingsSet({ patch: { maxPlans: 9 } })
    assert.equal(set.persisted, true)
    assert.equal(await exists(customSettings), true)
    assert.equal(await exists(world.settingsFile), false)
  })
})

// #endregion

// #region Git safety probe (SPEC §4.8 gitSafetyCheck / §5.4) ---------------------------------

/** Run one Git command in an isolated test repository (identity via env, no user config). */
async function git(dir, args) {
  const { stdout } = await execFile('git', ['-C', dir, ...args], {
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'dsh-cleanup-test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'dsh-cleanup-test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return String(stdout).trim()
}

/** Whether a usable git binary is on PATH (tests skip gracefully when it is not). */
let gitAvailableCache = null
async function gitAvailable() {
  if (gitAvailableCache === null) {
    try {
      await execFile('git', ['--version'], { timeout: 10_000 })
      gitAvailableCache = true
    } catch {
      gitAvailableCache = false
    }
  }
  return gitAvailableCache
}

/** Initialise a repository in one workspace directory and make the first commit. */
async function makeGitRepository(world, workspaceId) {
  const dir = world.dirOf(workspaceId)
  await git(dir, ['init'])
  await fsp.writeFile(path.join(dir, 'tracked.txt'), 'one\n')
  await git(dir, ['add', '--', '.'])
  await git(dir, ['commit', '-m', 'initial'])
  return dir
}

describe('Git safety probe (SPEC §4.8/§5.4)', () => {
  test('a dirty repository warns WORKSPACE_GIT_DIRTY with the change count and never blocks', async (t) => {
    if (!(await gitAvailable())) return t.skip('git is not available')
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const repo = await makeGitRepository(world, 'ws1')
    // One uncommitted modification plus one untracked file.
    await fsp.writeFile(path.join(repo, 'tracked.txt'), 'modified\n')
    await fsp.writeFile(path.join(repo, 'untracked.txt'), 'new\n')
    const plan = planOf(await world.engine().plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const codes = plan.warnings.map((entry) => entry.code)
    assert.ok(codes.includes('WORKSPACE_HAS_GIT'), 'the cheap .git presence warning stays')
    const dirty = plan.warnings.find((entry) => entry.code === 'WORKSPACE_GIT_DIRTY')
    assert.ok(dirty, 'the dirty-work warning is missing')
    assert.equal(dirty.workspaceId, 'ws1')
    assert.match(dirty.message, /\b2\b/, 'the message names the changed/untracked count')
    // Warnings only: the plan stays executable and the item list is normal.
    assert.deepEqual(plan.blockers, [])
    const item = plan.items.find((candidate) => candidate.kind === 'workspace-dir')
    assert.ok(item !== undefined)
    assert.ok(item.files >= 2)
    assert.equal(plan.totals.workspaces, 1)
    assert.equal(plan.totals.sessions, 0)
  })

  test('a clean repository has WORKSPACE_HAS_GIT but no dirty or unpushed warning', async (t) => {
    if (!(await gitAvailable())) return t.skip('git is not available')
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    await makeGitRepository(world, 'ws1')
    const plan = planOf(await world.engine().plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const codes = plan.warnings.map((entry) => entry.code)
    assert.ok(codes.includes('WORKSPACE_HAS_GIT'))
    assert.equal(codes.includes('WORKSPACE_GIT_DIRTY'), false)
    assert.equal(codes.includes('WORKSPACE_GIT_UNPUSHED'), false, 'a repository without a remote has nothing to compare')
  })

  test('commits not on any remote warn WORKSPACE_GIT_UNPUSHED with the count', async (t) => {
    if (!(await gitAvailable())) return t.skip('git is not available')
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const repo = await makeGitRepository(world, 'ws1')
    // A bare remote elsewhere, with the first commit pushed.
    const bareRemote = path.join(world.root, 'origin.git')
    await fsp.mkdir(bareRemote, { recursive: true })
    await git(bareRemote, ['init', '--bare'])
    await git(repo, ['remote', 'add', 'origin', bareRemote])
    const branch = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
    await git(repo, ['push', '-u', 'origin', branch])
    // One additional local-only commit.
    await fsp.writeFile(path.join(repo, 'second.txt'), 'two\n')
    await git(repo, ['add', '--', 'second.txt'])
    await git(repo, ['commit', '-m', 'second'])
    const plan = planOf(await world.engine().plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const codes = plan.warnings.map((entry) => entry.code)
    assert.equal(codes.includes('WORKSPACE_GIT_DIRTY'), false, 'the working tree is clean')
    const unpushed = plan.warnings.find((entry) => entry.code === 'WORKSPACE_GIT_UNPUSHED')
    assert.ok(unpushed, 'the unpushed-commit warning is missing')
    assert.match(unpushed.message, /\b1\b/, 'the message names the unpushed commit count')
    assert.deepEqual(plan.blockers, [])
  })

  test('gitSafetyCheck:false keeps WORKSPACE_HAS_GIT but skips both detail probes', async (t) => {
    if (!(await gitAvailable())) return t.skip('git is not available')
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const repo = await makeGitRepository(world, 'ws1')
    await fsp.writeFile(path.join(repo, 'tracked.txt'), 'dirty\n')
    const enabledCodes = planOf(await world.engine().plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
      .warnings.map((entry) => entry.code)
    assert.ok(enabledCodes.includes('WORKSPACE_GIT_DIRTY'), 'the default is enabled')
    const mutedCodes = planOf(
      await world.engine({ config: { gitSafetyCheck: false } }).plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }),
    ).warnings.map((entry) => entry.code)
    assert.ok(mutedCodes.includes('WORKSPACE_HAS_GIT'), 'the cheap presence warning is independent of the setting')
    assert.equal(mutedCodes.includes('WORKSPACE_GIT_DIRTY'), false)
    assert.equal(mutedCodes.includes('WORKSPACE_GIT_UNPUSHED'), false)
  })

  test('a non-repository directory plans normally without any Git warning', async (t) => {
    if (!(await gitAvailable())) return t.skip('git is not available')
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    const plan = planOf(await world.engine().plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.deepEqual(plan.warnings.map((entry) => entry.code).filter((code) => code.startsWith('WORKSPACE_GIT')), [])
    assert.deepEqual(plan.blockers, [])
    assert.equal(plan.items.filter((item) => item.kind === 'workspace-dir').length, 1)
  })

  test('inventory never spawns git; only plan() runs the read-only probe', { skip: process.platform === 'win32' }, async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    // A .git marker makes hasGit true without needing a real repository, plus a fake git that records calls.
    await fsp.mkdir(path.join(world.dirOf('ws1'), '.git'), { recursive: true })
    const fakeBin = path.join(world.root, 'fake-bin')
    await fsp.mkdir(fakeBin, { recursive: true })
    const marker = path.join(world.root, 'git-invocations.txt')
    await fsp.writeFile(path.join(fakeBin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${marker}'\nexit 1\n`, { mode: 0o755 })
    const savedPath = process.env.PATH
    process.env.PATH = fakeBin
    try {
      const engine = world.engine()
      const inventory = await engine.inventory()
      assert.equal(inventory.workspaces[0].hasGit, true)
      assert.equal(await exists(marker), false, 'inventory must stay cheap and never run git')
      const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
      assert.equal(await exists(marker), true, 'plan() runs the advisory probe')
      assert.deepEqual(plan.warnings.map((entry) => entry.code).filter((code) => code.startsWith('WORKSPACE_GIT')), [], 'a failing/missing git is silently skipped')
      assert.deepEqual(plan.blockers, [])
    } finally {
      process.env.PATH = savedPath
    }
  })

  test('gitSafetyCheck is a live setting: set(false) mutes later plans and its type is validated', async (t) => {
    if (!(await gitAvailable())) return t.skip('git is not available')
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const repo = await makeGitRepository(world, 'ws1')
    await fsp.writeFile(path.join(repo, 'tracked.txt'), 'dirty\n')
    const engine = world.engine()
    const before = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.ok(before.warnings.some((entry) => entry.code === 'WORKSPACE_GIT_DIRTY'))
    const set = await engine.settingsSet({ patch: { gitSafetyCheck: false } })
    assert.equal(set.ok, true)
    assert.equal(set.settings.gitSafetyCheck, false)
    assert.equal((await engine.settingsGet()).settings.gitSafetyCheck, false)
    const after = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const details = after.warnings.map((entry) => entry.code).filter((code) => code === 'WORKSPACE_GIT_DIRTY' || code === 'WORKSPACE_GIT_UNPUSHED')
    assert.deepEqual(details, [], 'the runtime setting disables the detail probes')
    assert.ok(after.warnings.some((entry) => entry.code === 'WORKSPACE_HAS_GIT'))
    for (const invalid of ['yes', 1, null]) {
      const response = await engine.settingsSet({ patch: { gitSafetyCheck: invalid } })
      assert.equal(response.ok, false, JSON.stringify(invalid))
      assert.equal(response.error.code, 'BAD_REQUEST')
      assert.equal(response.error.details.field, 'gitSafetyCheck')
    }
  })
})

// #endregion

// #region cleanup wizard candidates (SPEC §4.9) -----------------------------------------------

describe('cleanup wizard candidates (SPEC §4.9)', () => {
  /** Sessions used by most candidate tests: mixed ages, sizes, origins, archive/live state. */
  async function makeCandidateWorld(spec = {}) {
    const now = 40 * 86_400_000
    const world = await makeWorld({
      startClock: now,
      workspaces: [
        { id: 'ws1', sessionIds: ['sOld'] },
        { id: 'wsEmpty', sessionIds: [] },
      ],
      sessions: [
        { id: 'sOld', createdAt: now - 10 * 86_400_000, sizeBytes: 200 },
        { id: 'sRecent', createdAt: now - 2 * 86_400_000, sizeBytes: 50 },
        { id: 'sUnknown', createdAt: 0, sizeBytes: 100 },
        { id: 'sArchived', createdAt: now - 5 * 86_400_000, sizeBytes: 10 },
        { id: 'sSubagent', createdAt: now - 20 * 86_400_000, sizeBytes: 150, origin: 'subagent', parentSession: 'sOld' },
        { id: 'sImplicitRoot', createdAt: now - 30 * 86_400_000, sizeBytes: 25 },
        { id: 'sNoSize', createdAt: now - 40 * 86_400_000 },
      ],
      archived: ['sArchived'],
      live: ['sRecent'],
      ...spec,
    })
    const archivedSnapshot = world.snapshot('sArchived')
    if (archivedSnapshot !== undefined) archivedSnapshot.header.cwd = world.dirOf('wsEmpty')
    return { world, now }
  }

  test('defaults: all sessions, oldest-first with unknown createdAt last, exact shapes and totals', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['s1'] }],
      sessions: [
        { id: 's1', createdAt: 3000, sizeBytes: 100 },
        { id: 's2', createdAt: 1000, sizeBytes: 50 },
        { id: 's3', createdAt: 0 },
        { id: 's4', createdAt: 2000, sizeBytes: 25 },
      ],
      archived: ['s4'],
      pinned: ['s1'],
      live: ['s2'],
    })
    const response = await world.engine().candidates({})
    assert.equal(response.ok, true)
    assert.deepEqual(Object.keys(response).sort(), [
      'candidates',
      'filters',
      'nextOffset',
      'offset',
      'ok',
      'sort',
      'total',
      'totalComplete',
      'totals',
      'truncated',
    ])
    assert.deepEqual(response.filters, {
      olderThanDays: 0,
      archived: 'all',
      minBytes: 0,
      workspaceId: null,
      origin: 'all',
      requireDeletable: false,
      excludePinned: false,
      inactiveForDays: 0,
    })
    assert.equal(response.sort, 'oldest')
    assert.equal(response.total, 4)
    assert.equal(response.totalComplete, true)
    assert.equal(response.offset, 0)
    assert.equal(response.nextOffset, null)
    assert.equal(response.truncated, false)
    // Known sizes only: 100 + 50 + 25; the session with an unknown size contributes nothing and
    // makes the byte total an explicit lower bound.
    assert.deepEqual(response.totals, { count: 4, bytes: 175, bytesComplete: false, unknownSizeCount: 1 })
    // createdAt 0 (unknown) must sort LAST, never as the oldest.
    assert.deepEqual(response.candidates.map((candidate) => candidate.id), ['s2', 's4', 's1', 's3'])
    for (const candidate of response.candidates) {
      assert.deepEqual(Object.keys(candidate).sort(), [
        'activityAt',
        'activitySource',
        'archived',
        'blockerCodes',
        'bytesSource',
        'createdAt',
        'cwd',
        'deletable',
        'id',
        'live',
        'origin',
        'pinned',
        'running',
        'sizeBytes',
        'workspaceId',
      ])
    }
    const byId = new Map(response.candidates.map((candidate) => [candidate.id, candidate]))
    assert.equal(byId.get('s1').workspaceId, 'ws1')
    assert.equal(byId.get('s1').pinned, true)
    assert.equal(byId.get('s2').live, true)
    assert.equal(byId.get('s2').deletable, false)
    assert.deepEqual(byId.get('s2').blockerCodes, ['SESSION_LIVE'])
    assert.equal(byId.get('s2').bytesSource, 'snapshot')
    assert.equal(byId.get('s2').activityAt, null)
    assert.equal(byId.get('s2').activitySource, null)
    assert.equal(byId.get('s3').createdAt, 0)
    assert.equal(byId.get('s3').sizeBytes, null)
    assert.equal(byId.get('s3').bytesSource, 'none')
    assert.equal(byId.get('s4').archived, true)
  })

  test('olderThanDays: measured from createdAt; unknown/future creation times never match', async () => {
    const baseNow = 40 * 86_400_000
    const { world } = await makeCandidateWorld({
      sessions: [
        { id: 'sOld', createdAt: baseNow - 10 * 86_400_000, sizeBytes: 200 },
        { id: 'sRecent', createdAt: baseNow - 2 * 86_400_000, sizeBytes: 50 },
        { id: 'sUnknown', createdAt: 0, sizeBytes: 100 },
        { id: 'sFuture', createdAt: baseNow + 86_400_000, sizeBytes: 75 },
      ],
    })
    const response = await world.engine().candidates({ filters: { olderThanDays: 5 } })
    assert.deepEqual(response.candidates.map((candidate) => candidate.id), ['sOld'])
    assert.equal(response.total, 1)
    const boundary = await world.engine().candidates({ filters: { olderThanDays: 10 } })
    assert.deepEqual(boundary.candidates.map((candidate) => candidate.id), ['sOld'], 'the age bound is inclusive')
    const zero = await world.engine().candidates({ filters: { olderThanDays: 0 } })
    assert.equal(zero.total, 4, '0 disables the age filter')
  })

  test('archived all/only/exclude and minBytes (unknown size never matches a positive bound)', async () => {
    const { world } = await makeCandidateWorld()
    const engine = world.engine()
    assert.equal((await engine.candidates({ filters: { archived: 'all' } })).total, 7)
    assert.deepEqual(
      (await engine.candidates({ filters: { archived: 'only' } })).candidates.map((candidate) => candidate.id),
      ['sArchived'],
    )
    const excluded = await engine.candidates({ filters: { archived: 'exclude' } })
    assert.equal(excluded.total, 6)
    assert.equal(excluded.candidates.some((candidate) => candidate.id === 'sArchived'), false)
    const sized = await engine.candidates({ filters: { minBytes: 100 } })
    assert.deepEqual(sized.candidates.map((candidate) => candidate.id).sort(), ['sOld', 'sSubagent', 'sUnknown'])
    assert.equal(sized.candidates.some((candidate) => candidate.id === 'sNoSize'), false, 'an unknown size is not a match')
    const exact = await engine.candidates({ filters: { minBytes: 25 } })
    assert.ok(exact.candidates.some((candidate) => candidate.id === 'sImplicitRoot'), 'the bound is inclusive')
    assert.equal((await engine.candidates({ filters: { minBytes: 0 } })).total, 7)
  })

  test('workspaceId, origin and requireDeletable filters, plus combinations', async () => {
    const { world } = await makeCandidateWorld()
    const engine = world.engine()
    assert.deepEqual(
      (await engine.candidates({ filters: { workspaceId: 'ws1' } })).candidates.map((candidate) => candidate.id),
      ['sSubagent', 'sOld'],
    )
    const emptyWorkspace = await engine.candidates({ filters: { workspaceId: 'wsEmpty' } })
    assert.deepEqual(emptyWorkspace.candidates, [])
    assert.equal(emptyWorkspace.total, 0)
    assert.equal((await engine.candidates({ filters: { workspaceId: 'nope' } })).total, 0)
    assert.deepEqual(
      (await engine.candidates({ filters: { origin: 'subagent' } })).candidates.map((candidate) => candidate.id),
      ['sSubagent'],
    )
    const roots = await engine.candidates({ filters: { origin: 'root' } })
    assert.equal(roots.total, 6)
    assert.equal(roots.candidates.some((candidate) => candidate.id === 'sSubagent'), false)
    const deletable = await engine.candidates({ filters: { requireDeletable: true } })
    assert.equal(deletable.candidates.some((candidate) => candidate.id === 'sRecent'), false, 'a live session is not deletable')
    assert.equal(deletable.total, 6)
    const combined = await engine.candidates({
      filters: { olderThanDays: 5, archived: 'exclude', minBytes: 25, origin: 'root', requireDeletable: true },
    })
    assert.deepEqual(combined.candidates.map((candidate) => candidate.id), ['sImplicitRoot', 'sOld'])
    assert.equal(combined.total, 2)
    assert.deepEqual(combined.filters, {
      olderThanDays: 5,
      archived: 'exclude',
      minBytes: 25,
      workspaceId: null,
      origin: 'root',
      requireDeletable: true,
      excludePinned: false,
      inactiveForDays: 0,
    })
  })

  test('sort:largest orders by known size (unknown last, id tie-break); limit truncates but totals cover all matches', async () => {
    const now = 40 * 86_400_000
    const world = await makeWorld({
      startClock: now,
      sessions: [
        { id: 'la', createdAt: now - 5 * 86_400_000, sizeBytes: 500 },
        { id: 'lb', createdAt: now - 4 * 86_400_000, sizeBytes: 100 },
        { id: 'lc', createdAt: now - 3 * 86_400_000 },
        { id: 'ld', createdAt: now - 2 * 86_400_000, sizeBytes: 100 },
        { id: 'le', createdAt: now - 86_400_000, sizeBytes: 300 },
      ],
    })
    const engine = world.engine()
    const largest = await engine.candidates({ sort: 'largest' })
    assert.deepEqual(largest.candidates.map((candidate) => candidate.id), ['la', 'le', 'lb', 'ld', 'lc'])
    assert.equal(largest.sort, 'largest')
    const limited = await engine.candidates({ sort: 'largest', limit: 2 })
    assert.deepEqual(limited.candidates.map((candidate) => candidate.id), ['la', 'le'])
    assert.equal(limited.truncated, true)
    assert.equal(limited.nextOffset, 2)
    assert.equal(limited.total, 5)
    assert.deepEqual(
      limited.totals,
      { count: 5, bytes: 1000, bytesComplete: false, unknownSizeCount: 1 },
      'totals cover all matches, not just the page, and stay an explicit lower bound',
    )
    const oldestLimited = await engine.candidates({ limit: 1 })
    assert.deepEqual(oldestLimited.candidates.map((candidate) => candidate.id), ['la'])
    assert.equal(oldestLimited.truncated, true)
    assert.deepEqual(oldestLimited.totals, { count: 5, bytes: 1000, bytesComplete: false, unknownSizeCount: 1 })
  })

  test('validates every documented bound and reports details.field exactly', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    const cases = [
      [{ filters: { olderThanDays: -1 } }, 'filters.olderThanDays'],
      [{ filters: { olderThanDays: 3651 } }, 'filters.olderThanDays'],
      [{ filters: { olderThanDays: 1.5 } }, 'filters.olderThanDays'],
      [{ filters: { olderThanDays: '5' } }, 'filters.olderThanDays'],
      [{ filters: { archived: 'some' } }, 'filters.archived'],
      [{ filters: { minBytes: -1 } }, 'filters.minBytes'],
      [{ filters: { minBytes: 1.5 } }, 'filters.minBytes'],
      [{ filters: { workspaceId: '' } }, 'filters.workspaceId'],
      [{ filters: { workspaceId: 42 } }, 'filters.workspaceId'],
      [{ filters: { origin: 'x' } }, 'filters.origin'],
      [{ filters: { requireDeletable: 'yes' } }, 'filters.requireDeletable'],
      [{ filters: { excludePinned: 'yes' } }, 'filters.excludePinned'],
      [{ filters: { inactiveForDays: -1 } }, 'filters.inactiveForDays'],
      [{ filters: { inactiveForDays: 3651 } }, 'filters.inactiveForDays'],
      [{ filters: { inactiveForDays: 1.5 } }, 'filters.inactiveForDays'],
      [{ sort: 'newest' }, 'sort'],
      [{ limit: 0 }, 'limit'],
      [{ limit: 501 }, 'limit'],
      [{ limit: 1.5 }, 'limit'],
      [{ offset: -1 }, 'offset'],
      [{ offset: 1.5 }, 'offset'],
      [{ offset: '1' }, 'offset'],
      [{ filters: { nope: 1 } }, 'filters.nope'],
      [{ nope: 1 }, 'nope'],
    ]
    for (const [body, field] of cases) {
      const response = await engine.candidates(body)
      assert.equal(response.ok, false, JSON.stringify(body))
      assert.equal(response.error.code, 'BAD_REQUEST', JSON.stringify(body))
      assert.equal(response.error.details?.field, field, JSON.stringify(body))
    }
    for (const body of ['x', 42, [], true]) {
      const response = await engine.candidates(body)
      assert.equal(response.ok, false, JSON.stringify(body))
      assert.equal(response.error.code, 'BAD_REQUEST', JSON.stringify(body))
    }
    assert.equal((await engine.candidates({ filters: 'x' })).error.code, 'BAD_REQUEST')
    assert.equal((await engine.candidates(undefined)).ok, true, 'an absent body is the default preview')
    assert.equal((await engine.candidates(null)).ok, true)
  })

  test('is read-only, reads the persistence listing once, and reflects a session removed between calls', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['s1'] }],
      sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }, { id: 's3', createdAt: 3 }],
    })
    const counters = { list: 0, readdir: 0 }
    const engine = world.engine({
      sessionPersistence: {
        list: async () => {
          counters.list += 1
          return [...world.snapshots.values()]
        },
        stat: async (id) => world.snapshots.get(id),
      },
      fsOps: {
        readdir: async (...args) => {
          counters.readdir += 1
          return nodeFs.readdir(...args)
        },
      },
    })
    const first = await engine.candidates({})
    assert.equal(first.total, 3)
    assert.equal(counters.list, 1, 'one inventory snapshot serves the whole preview')
    assert.equal(counters.readdir, 0, 'candidates never probes workspaces, the trash, the queue or the audit log')
    // No destructive or registry side effects.
    assert.deepEqual(world.registryCalls, [])
    assert.deepEqual(await trashEntries(world), [])
    assert.equal(await exists(world.deferredFile), false)
    await assertExists(world.dirOfSession('s2'), 'candidates never deletes logs')
    // A session removed between two calls disappears from the second preview.
    world.snapshots.delete('s2')
    const second = await engine.candidates({})
    assert.deepEqual(second.candidates.map((candidate) => candidate.id).sort(), ['s1', 's3'])
    assert.equal(second.total, 2)
    assert.equal(counters.list, 2, 'each preview reads one fresh listing')
  })

  test('derives liveness once per session for the whole candidates request', async () => {
    const world = await makeWorld({
      sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }, { id: 's3', createdAt: 3 }],
    })
    let sessionProbes = 0
    let agentProbes = 0
    const engine = world.engine({
      sessions: {
        get: () => {
          sessionProbes += 1
          return undefined
        },
      },
      agents: {
        get: () => {
          agentProbes += 1
          return undefined
        },
      },
    })
    assert.equal((await engine.candidates({})).total, 3)
    assert.equal(sessionProbes, 3, 'one SessionStore probe per session')
    assert.equal(agentProbes, 3, 'one AgentRegistry probe per session')
  })

  test('offset + nextOffset paginate the full ordered match set without losing totals', async () => {
    const sessions = Array.from({ length: 5 }, (_, index) => ({ id: `p${index}`, createdAt: 1000 + index, sizeBytes: index + 1 }))
    const world = await makeWorld({ sessions })
    const engine = world.engine()
    const first = await engine.candidates({ limit: 2 })
    assert.deepEqual(first.candidates.map((candidate) => candidate.id), ['p0', 'p1'])
    assert.equal(first.offset, 0)
    assert.equal(first.nextOffset, 2)
    assert.equal(first.truncated, true)
    assert.equal(first.total, 5)
    const second = await engine.candidates({ limit: 2, offset: 2 })
    assert.deepEqual(second.candidates.map((candidate) => candidate.id), ['p2', 'p3'])
    assert.equal(second.offset, 2)
    assert.equal(second.nextOffset, 4)
    const third = await engine.candidates({ limit: 2, offset: 4 })
    assert.deepEqual(third.candidates.map((candidate) => candidate.id), ['p4'])
    assert.equal(third.offset, 4)
    assert.equal(third.nextOffset, null)
    assert.equal(third.truncated, false, 'the last page is not truncated')
    const past = await engine.candidates({ limit: 2, offset: 99 })
    assert.deepEqual(past.candidates, [])
    assert.equal(past.offset, 99)
    assert.equal(past.nextOffset, null)
    assert.equal(past.total, 5)
    assert.deepEqual(past.totals, { count: 5, bytes: 15, bytesComplete: true, unknownSizeCount: 0 })
  })

  test('excludePinned and sort:deletable move blocked rows out of the way', async () => {
    const now = 40 * 86_400_000
    const world = await makeWorld({
      startClock: now,
      sessions: [
        { id: 'blockedOld', createdAt: now - 35 * 86_400_000, sizeBytes: 10 },
        { id: 'blockedNew', createdAt: now - 30 * 86_400_000, sizeBytes: 20 },
        { id: 'freeOld', createdAt: now - 20 * 86_400_000, sizeBytes: 30 },
        { id: 'freeNew', createdAt: now - 10 * 86_400_000, sizeBytes: 40 },
        { id: 'pinnedFree', createdAt: now - 5 * 86_400_000, sizeBytes: 50 },
      ],
      live: ['blockedOld', 'blockedNew'],
      pinned: ['pinnedFree'],
    })
    const engine = world.engine()
    // Pinned rows are included by default and excluded only when asked.
    assert.equal((await engine.candidates({})).total, 5)
    const excluded = await engine.candidates({ filters: { excludePinned: true } })
    assert.deepEqual(excluded.candidates.map((candidate) => candidate.id), ['blockedOld', 'blockedNew', 'freeOld', 'freeNew'])
    assert.equal(excluded.total, 4)
    assert.equal(excluded.filters.excludePinned, true)
    // `deletable` sorts every deletable row (oldest first) before the blocked ones, so a client that
    // selects "the first N" never trips over an unlucky run of SESSION_LIVE rows.
    const ordered = await engine.candidates({ sort: 'deletable' })
    assert.equal(ordered.sort, 'deletable')
    assert.deepEqual(ordered.candidates.map((candidate) => candidate.id), [
      'freeOld',
      'freeNew',
      'pinnedFree',
      'blockedOld',
      'blockedNew',
    ])
    assert.deepEqual(ordered.candidates.slice(0, 3).map((candidate) => candidate.deletable), [true, true, true])
    assert.deepEqual(ordered.candidates.slice(3).map((candidate) => candidate.deletable), [false, false])
    const deletableOnly = await engine.candidates({ sort: 'deletable', filters: { excludePinned: true, requireDeletable: true } })
    assert.deepEqual(deletableOnly.candidates.map((candidate) => candidate.id), ['freeOld', 'freeNew'])
  })

  test('a persisted backend without a file artifact is blocked, while an unmaterialized JSONL row keeps old semantics', async () => {
    const world = await makeWorld({
      sessions: [
        { id: 'jsonl', createdAt: 1000, sizeBytes: 12 },
        // SQLite snapshot shape: formatStatus + eventCount, no location/sizeBytes.
        { id: 'sqlite', unborn: true, formatStatus: 'current', eventCount: 9 },
        // Truly unmaterialized legacy JSONL: only header + revision.
        { id: 'pending', unborn: true },
      ],
    })
    const engine = world.engine()
    const response = await engine.candidates({ sort: 'deletable' })
    assert.equal(response.ok, true)
    const byId = new Map(response.candidates.map((candidate) => [candidate.id, candidate]))
    assert.equal(byId.get('sqlite').deletable, false)
    assert.deepEqual(byId.get('sqlite').blockerCodes, ['SESSION_NOT_DELETABLE'])
    assert.equal(byId.get('sqlite').sizeBytes, null)
    assert.equal(byId.get('sqlite').bytesSource, 'none')
    assert.equal(byId.get('sqlite').createdAt, 1000)
    assert.equal(byId.get('pending').deletable, true, 'a never-materialized JSONL session keeps its old semantics')
    assert.deepEqual(byId.get('pending').blockerCodes, [])
    assert.equal(byId.get('pending').bytesSource, 'none')
    // Deletable first, then the blocked SQLite row.
    assert.deepEqual(response.candidates.map((candidate) => candidate.id), ['jsonl', 'pending', 'sqlite'])
    assert.deepEqual(response.totals, { count: 3, bytes: 12, bytesComplete: false, unknownSizeCount: 2 })
    const deletable = await engine.candidates({ filters: { requireDeletable: true } })
    assert.deepEqual(deletable.candidates.map((candidate) => candidate.id).sort(), ['jsonl', 'pending'])
  })

  test('a subagent without explicit registry membership inherits its nearest known ancestor workspace', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws1', sessionIds: ['root'] },
        { id: 'ws2', sessionIds: ['adopted'] },
      ],
      sessions: [
        { id: 'root', createdAt: 1000 },
        { id: 'mid', createdAt: 1100, origin: 'subagent', parentSession: 'root' },
        { id: 'leaf', createdAt: 1200, origin: 'subagent', parentSession: 'mid' },
        { id: 'adopted', createdAt: 1300, origin: 'subagent', parentSession: 'root' },
        { id: 'side', createdAt: 1400, origin: 'side', parentSession: 'root' },
        { id: 'orphan', createdAt: 1500, origin: 'subagent', parentSession: 'missing' },
        { id: 'cycleA', createdAt: 1600, origin: 'subagent', parentSession: 'cycleB' },
        { id: 'cycleB', createdAt: 1700, origin: 'subagent', parentSession: 'cycleA' },
      ],
    })
    const engine = world.engine()
    const response = await engine.candidates({})
    const byId = new Map(response.candidates.map((candidate) => [candidate.id, candidate]))
    assert.equal(byId.get('root').workspaceId, 'ws1')
    assert.equal(byId.get('mid').workspaceId, 'ws1', 'a direct subagent inherits the explicit parent membership')
    assert.equal(byId.get('leaf').workspaceId, 'ws1', 'the nearest known ancestor is inherited transitively')
    assert.equal(byId.get('adopted').workspaceId, 'ws2', 'explicit registry membership always wins')
    assert.equal(byId.get('side').workspaceId, null, 'a non-subagent Session is never guessed into a workspace')
    assert.equal(byId.get('orphan').workspaceId, null, 'an unknown parent chain contributes nothing')
    assert.equal(byId.get('cycleA').workspaceId, null, 'a parent cycle never hangs or inherits')
    assert.equal(byId.get('cycleB').workspaceId, null)
    // The workspace filter must use the same projection, otherwise the UI cannot select the family.
    const inWs1 = await engine.candidates({ filters: { workspaceId: 'ws1' } })
    assert.deepEqual(inWs1.candidates.map((candidate) => candidate.id), ['root', 'mid', 'leaf'])
    assert.equal(inWs1.total, 3)
    const inWs2 = await engine.candidates({ filters: { workspaceId: 'ws2' } })
    assert.deepEqual(inWs2.candidates.map((candidate) => candidate.id), ['adopted'])
  })

  test('ancestor inheritance stops at the chain depth ceiling', async () => {
    const sessions = [{ id: 'c0', unborn: true, createdAt: 1000 }]
    for (let index = 1; index <= 130; index += 1) {
      sessions.push({
        id: `c${index}`,
        unborn: true,
        createdAt: 1000 + index,
        origin: 'subagent',
        parentSession: `c${index - 1}`,
      })
    }
    const world = await makeWorld({ workspaces: [{ id: 'ws1', sessionIds: ['c0'] }], sessions })
    const response = await world.engine().candidates({ limit: 500 })
    const byId = new Map(response.candidates.map((candidate) => [candidate.id, candidate]))
    assert.equal(byId.get('c128').workspaceId, 'ws1', '128 parent hops are still followed')
    assert.equal(byId.get('c129').workspaceId, null, 'the chain depth ceiling stops the walk')
    assert.equal(byId.get('c130').workspaceId, null)
  })

  test('inactiveForDays uses only a labelled JSONL artifact mtime; unreliable sources are skipped', async () => {
    const now = 40 * 86_400_000
    const world = await makeWorld({
      startClock: now,
      sessions: [
        { id: 'old', createdAt: 1000, sizeBytes: 10 },
        { id: 'recent', createdAt: 2000, sizeBytes: 20 },
        { id: 'sqlite', unborn: true, formatStatus: 'current', eventCount: 3 },
        { id: 'pending', unborn: true },
      ],
    })
    const oldPath = world.snapshot('old').location.path
    const recentPath = world.snapshot('recent').location.path
    await fsp.utimes(oldPath, new Date(now - 20 * 86_400_000), new Date(now - 20 * 86_400_000))
    await fsp.utimes(recentPath, new Date(now - 2 * 86_400_000), new Date(now - 2 * 86_400_000))
    let statCalls = 0
    const engine = world.engine({
      fsOps: {
        lstat: async (...args) => {
          statCalls += 1
          return nodeFs.lstat(...args)
        },
      },
    })
    // Fast path: no inactivity filter means no mtime scan at all.
    const unfiltered = await engine.candidates({})
    assert.equal(statCalls, 0)
    for (const candidate of unfiltered.candidates) {
      assert.equal(candidate.activityAt, null)
      assert.equal(candidate.activitySource, null)
    }
    const filtered = await engine.candidates({ filters: { inactiveForDays: 10 } })
    assert.equal(statCalls, 2, 'only the sessions with a JSONL artifact path are stat-ed')
    assert.deepEqual(filtered.candidates.map((candidate) => candidate.id), ['old'])
    assert.equal(filtered.total, 1)
    assert.deepEqual(filtered.activity, {
      source: 'jsonl-mtime',
      scanned: 2,
      known: 2,
      unknown: 2,
      truncated: false,
    })
    assert.equal(filtered.totalComplete, true)
    assert.equal(filtered.filters.inactiveForDays, 10)
    // The age bound is inclusive, like olderThanDays.
    await fsp.utimes(oldPath, new Date(now - 10 * 86_400_000), new Date(now - 10 * 86_400_000))
    const boundary = await engine.candidates({ filters: { inactiveForDays: 10 } })
    assert.deepEqual(boundary.candidates.map((candidate) => candidate.id), ['old'])
  })

  test('inactiveForDays stops the mtime scan at the time budget and reports unknown rows', async () => {
    const now = 40 * 86_400_000
    const sessions = Array.from({ length: 5 }, (_, index) => ({ id: `m${index}`, createdAt: 1000 + index }))
    const world = await makeWorld({ startClock: now, sessions })
    for (const session of sessions) {
      const file = world.snapshot(session.id).location.path
      await fsp.utimes(file, new Date(now - 20 * 86_400_000), new Date(now - 20 * 86_400_000))
    }
    let tick = now
    const engine = world.engine({ now: () => (tick += 3), config: { scanTimeoutMs: 10 } })
    const response = await engine.candidates({ filters: { inactiveForDays: 10 } })
    assert.equal(response.ok, true)
    assert.equal(response.activity.truncated, true)
    assert.equal(response.activity.scanned, 3, 'three stats fit the 10 ms budget')
    assert.equal(response.activity.known, 3)
    assert.equal(response.activity.unknown, 2, 'the rows the budget skipped stay unknown, never "inactive"')
    assert.deepEqual(response.candidates.map((candidate) => candidate.id), ['m0', 'm1', 'm2'])
    assert.equal(response.total, 3)
    assert.equal(response.totalComplete, false, 'a truncated activity scan makes the total a lower bound')
  })

  test('2,001 stored sessions keep an exact total and paginate past the inventory list cap', async () => {
    const sessions = Array.from({ length: 2001 }, (_, index) => ({
      id: `q${String(index).padStart(4, '0')}`,
      materialize: false,
      createdAt: 1000 + index,
      sizeBytes: 1,
    }))
    const world = await makeWorld({ sessions })
    let listCalls = 0
    const engine = world.engine({
      sessionPersistence: {
        list: async () => {
          listCalls += 1
          return [...world.snapshots.values()]
        },
        stat: async (id) => world.snapshots.get(id),
      },
    })
    // The overview still caps its (bounded) session list and says so.
    const inventory = await engine.inventory()
    assert.equal(inventory.sessions.length, 2000)
    assert.equal(inventory.truncated, true)
    assert.equal(inventory.sessionListCap, 2000)
    // Candidates are a projection of the complete listing: no cap, exact total, offset by 2000.
    const page = await engine.candidates({ limit: 500, offset: 2000 })
    assert.equal(page.total, 2001)
    assert.equal(page.candidates.length, 1)
    assert.equal(page.candidates[0].id, 'q2000')
    assert.equal(page.nextOffset, null)
    assert.deepEqual(page.totals, { count: 2001, bytes: 2001, bytesComplete: true, unknownSizeCount: 0 })
    assert.equal(listCalls, 2, 'inventory and candidates each read the listing once')
    const head = await engine.candidates({ limit: 500 })
    assert.equal(head.candidates.length, 500)
    assert.equal(head.candidates[0].id, 'q0000')
    assert.equal(head.nextOffset, 500)
  })

  test('cancellation stops a candidates request before or during the mtime scan', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', createdAt: 1000 }] })
    let listCalls = 0
    const preAborted = new AbortController()
    preAborted.abort()
    const engine = world.engine({
      sessionPersistence: {
        list: async () => {
          listCalls += 1
          return [...world.snapshots.values()]
        },
        stat: async (id) => world.snapshots.get(id),
      },
    })
    assertFail(await engine.candidates({}, { signal: preAborted.signal }), 'CANCELLED')
    assert.equal(listCalls, 0, 'an aborted preview never lists sessions')
    const during = new AbortController()
    const slowEngine = world.engine({
      fsOps: {
        lstat: async (...args) => {
          during.abort()
          return nodeFs.lstat(...args)
        },
      },
    })
    assertFail(await slowEngine.candidates({ filters: { inactiveForDays: 10 } }, { signal: during.signal }), 'CANCELLED')
  })

  test('an empty world answers the exact empty envelope', async () => {
    const world = await makeWorld({})
    const response = await world.engine().candidates({})
    assert.deepEqual(response, {
      ok: true,
      candidates: [],
      total: 0,
      totalComplete: true,
      offset: 0,
      nextOffset: null,
      truncated: false,
      totals: { count: 0, bytes: 0, bytesComplete: true, unknownSizeCount: 0 },
      filters: {
        olderThanDays: 0,
        archived: 'all',
        minBytes: 0,
        workspaceId: null,
        origin: 'all',
        requireDeletable: false,
        excludePinned: false,
        inactiveForDays: 0,
      },
      sort: 'oldest',
    })
  })
})

// #endregion

// #region preview cache (SPEC §5.10) -----------------------------------------------------------

describe('preview cache (SPEC §5.10)', () => {
  /** Wrap readdir so a test can count directory walks. */
  function countingFsOps(counter) {
    return {
      readdir: async (...args) => {
        counter.walks += 1
        return nodeFs.readdir(...args)
      },
    }
  }

  test('measure serves the same walk within 30 s and re-walks after the TTL', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'abc', 'sub/b.txt': 'defg' } }] })
    const clock = makeClock(1_000_000)
    const counter = { walks: 0 }
    const engine = world.engine({ fsOps: countingFsOps(counter), now: clock.now })
    const first = await engine.measure({ workspaceIds: ['ws1'] })
    assert.equal(first.ok, true)
    const firstWalks = counter.walks
    assert.ok(firstWalks > 0)
    const second = await engine.measure({ workspaceIds: ['ws1'] })
    assert.deepEqual(second, first, 'the cached preview is byte-identical')
    assert.equal(counter.walks, firstWalks, 'no second walk inside the 30 s window')
    clock.advance(30_001)
    const third = await engine.measure({ workspaceIds: ['ws1'] })
    assert.deepEqual(third, first)
    assert.ok(counter.walks > firstWalks, 'the cache expires after 30 s')
  })

  test('a replaced directory (new device/inode) is never served from the cache', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'old.txt': '1234567' } }] })
    const counter = { walks: 0 }
    const engine = world.engine({ fsOps: countingFsOps(counter) })
    const warm = await engine.measure({ workspaceIds: ['ws1'] })
    assert.equal(warm.workspaces.ws1.bytes, 7)
    const walksAfterWarm = counter.walks
    // Replace the directory in place: move the reviewed one aside so its inode cannot be reused.
    const directory = world.dirOf('ws1')
    await fsp.rename(directory, path.join(world.root, 'old-moved-away'))
    await fsp.mkdir(directory, { recursive: true })
    await fsp.writeFile(path.join(directory, 'new.txt'), '1234')
    const refreshed = await engine.measure({ workspaceIds: ['ws1'] })
    assert.ok(counter.walks > walksAfterWarm, 'the replaced directory triggers a fresh walk')
    assert.equal(refreshed.workspaces.ws1.bytes, 4, 'the new directory is measured, not the cached old one')
    assert.equal(refreshed.workspaces.ws1.files, 1)
  })

  test('a deletion mutation clears the preview cache', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'abc' } }],
      sessions: [{ id: 's1', content: 'x' }],
    })
    const counter = { walks: 0 }
    const engine = world.engine({ fsOps: countingFsOps(counter) })
    const warm = await engine.measure({ workspaceIds: ['ws1'] })
    assert.equal(warm.workspaces.ws1.bytes, 3)
    const walksAfterWarm = counter.walks
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    // Count only the preview walk (the plan/execute above walk the session directory too).
    counter.walks = 0
    const after = await engine.measure({ workspaceIds: ['ws1'] })
    assert.ok(counter.walks > 0, 'execute() clears the cache, so the next preview walks again')
    assert.deepEqual(after, warm)
  })

  test('a warm preview never feeds the deletion path: real on-disk bytes win', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    const counter = { walks: 0 }
    const engine = world.engine({ fsOps: countingFsOps(counter) })
    const warm = await engine.measure({ workspaceIds: ['ws1'] })
    assert.equal(warm.workspaces.ws1.bytes, 5)
    // Grow the file after warming the preview: plan/execute must report the real size.
    await fsp.writeFile(path.join(world.dirOf('ws1'), 'a.txt'), 'hello world!!')
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const item = plan.items.find((candidate) => candidate.kind === 'workspace-dir')
    assert.equal(item.bytes, 13, 'the plan measures the real files, not the cached preview')
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true)
    assert.equal(executed.result.items[0].bytes, 13, 'the executed result reports the bytes really removed')
    assert.deepEqual(executed.result.totals, { trashed: 1, deleted: 0, failed: 0, bytes: 13 })
  })

  test('the cache is per engine instance and keys distinct workspace paths separately', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws1', files: { 'a.txt': 'abc' } },
        { id: 'ws2', files: { 'b.txt': 'defg' } },
      ],
    })
    const counter = { walks: 0 }
    const firstEngine = world.engine({ fsOps: countingFsOps(counter) })
    const twoPaths = await firstEngine.measure({ workspaceIds: ['ws1', 'ws2'] })
    assert.ok(counter.walks >= 2, 'two distinct workspace paths are walked separately')
    const walksAfterBoth = counter.walks
    await firstEngine.measure({ workspaceIds: ['ws1'] })
    assert.equal(counter.walks, walksAfterBoth, 'the same engine reuses both cached entries')
    // A second engine instance has its own cache: a hot reload must re-walk rather than trust memory.
    const secondEngine = world.engine({ fsOps: countingFsOps(counter) })
    const fresh = await secondEngine.measure({ workspaceIds: ['ws1'] })
    assert.ok(counter.walks > walksAfterBoth, 'a new engine instance starts with an empty cache')
    assert.deepEqual(fresh, { ok: true, workspaces: { ws1: twoPaths.workspaces.ws1 }, sessions: {} })
  })
})

// #endregion

// #region release hardening (0.4.0) ---------------------------------------------------------

describe('release hardening: cross-process liveness (SPEC §5.2)', () => {
  /** A persistence fake whose write claim is held by "another process". */
  function heldPersistence(world, counters = { opens: 0 }) {
    const ownershipError = new Error('session is already owned by another process')
    ownershipError.name = 'SessionAlreadyOwnedError'
    return {
      list: async () => [...world.snapshots.values()],
      stat: async (id) => world.snapshots.get(id),
      open: async () => {
        counters.opens += 1
        throw ownershipError
      },
    }
  }

  test('an explicit target held by another process is a plan blocker and execute mutates nothing', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const counters = { opens: 0 }
    const engine = world.engine({ sessionPersistence: heldPersistence(world, counters) })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['SESSION_LIVE'])
    assert.equal(counters.opens, 1, 'the explicit plan target is probed once')
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    assert.equal(response.error.details.reasons.find((entry) => entry.code === 'SESSION_LIVE')?.sessionId, 's1')
    await assertExists(world.dirOfSession('s1'), 'the live log is left alone')
    assert.deepEqual(await trashEntries(world), [])
    assert.deepEqual(world.registryCalls, [], 'a blocked plan drops no registry sets')
  })

  test('a swept-in session held by another process blocks the workspace plan', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }],
      sessions: [{ id: 's1', content: 'log\n' }],
    })
    world.snapshot('s1').header.cwd = world.dirOf('ws1')
    const counters = { opens: 0 }
    const engine = world.engine({ sessionPersistence: heldPersistence(world, counters) })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    // A workspace whose directory is in use by a Session owned by another Host process is refused
    // up front: deleting the folder under a live writer must not wait for the per-item execution
    // re-check, because the folder itself is the shared resource.
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['WORKSPACE_HAS_LIVE_SESSIONS'])
    assert.equal(counters.opens, 1, 'the plan probes the sessions stored inside the directory once')
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    await assertExists(world.dirOf('ws1'), 'the workspace directory is left alone')
    await assertExists(world.dirOfSession('s1'), 'the log is left alone')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a probe error other than ownership fails closed as IO_ERROR', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const engine = world.engine({
      sessionPersistence: {
        list: async () => [...world.snapshots.values()],
        stat: async (id) => world.snapshots.get(id),
        open: async () => {
          throw new Error('the persistence store is wedged')
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['IO_ERROR'])
    assertFail(await engine.execute({ planId: plan.planId }), 'STATE_CHANGED')
    await assertExists(world.dirOfSession('s1'))
  })

  test('a backend without open() keeps the in-process behavior', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'log\n' }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.equal(response.result.items[0].status, 'trashed')
  })
})

describe('release hardening: trash entry ownership (SPEC §5.7)', () => {
  test('a foreign directory under trashRoot is ignored and survives list/restore/purge-all', async () => {
    const world = await makeWorld({})
    const foreign = path.join(world.trashRoot, 'foreign', 'sub')
    await fsp.mkdir(foreign, { recursive: true })
    await fsp.writeFile(path.join(world.trashRoot, 'foreign', 'keep.txt'), 'keep me')
    const engine = world.engine()
    assert.deepEqual((await engine.trashList()).entries, [])
    assert.equal((await engine.inventory()).trash.entries, 0)
    assertFail(await engine.trashRestore({ entryId: 'foreign' }), 'TRASH_ENTRY_UNKNOWN')
    const purged = await purgeAll(engine)
    assert.equal(purged.purged, 0)
    assert.equal(purged.bytes, 0)
    assert.equal(await fsp.readFile(path.join(world.trashRoot, 'foreign', 'keep.txt'), 'utf8'), 'keep me')
  })

  test('a moved entry carries the ownership marker and is purgeable', { skip: process.platform === 'win32' }, async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = await trashEntries(world)
    const markerStat = await fsp.stat(path.join(entry.entryDir, '.dsh-cleanup-entry'))
    assert.equal(markerStat.mode & 0o777, 0o600, 'the ownership marker is owner-only')
    assert.equal((await engine.trashList()).entries.length, 1)
    const purged = await purgeAll(engine)
    assert.equal(purged.purged, 1)
    assert.equal(purged.bytes, 5)
    await assertGone(entry.entryDir)
  })

  test('a legacy 0.3.0 metadata-only entry stays listed and purgeable', async () => {
    const world = await makeWorld({})
    const entryDir = await writeTrashEntry(world, 'legacy-entry', { bytes: 5 })
    await fsp.mkdir(path.join(entryDir, 'payload'), { recursive: true })
    await fsp.writeFile(path.join(entryDir, 'payload', 'a.txt'), 'hello')
    await assertGone(path.join(entryDir, '.dsh-cleanup-entry'))
    const engine = world.engine()
    const entries = (await engine.trashList()).entries
    assert.deepEqual(entries.map((entry) => entry.id), ['legacy-entry'])
    const purged = await purgeAll(engine)
    assert.equal(purged.purged, 1)
    assert.equal(purged.bytes, 5)
  })

  test('purge-all removes owned entries but leaves a foreign directory alone', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    await fsp.mkdir(path.join(world.trashRoot, 'not-ours'), { recursive: true })
    await fsp.writeFile(path.join(world.trashRoot, 'not-ours', 'keep.txt'), 'keep')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const purged = await purgeAll(engine)
    assert.equal(purged.purged, 1)
    assert.equal(purged.bytes, 5)
    await assertExists(path.join(world.trashRoot, 'not-ours', 'keep.txt'), 'the foreign directory is untouched')
    assert.deepEqual((await engine.trashList()).entries, [])
  })
})

describe('release hardening: queue and execution bounds (SPEC §5.5/§5.6/§5.8)', () => {
  beforeEach(resetDeferredMarker)
  afterEach(resetDeferredMarker)

  test('requeue refuses to overflow the active queue instead of evicting the oldest entry', async () => {
    const world = await makeWorld({})
    const entries = []
    for (let index = 0; index < 100; index += 1) entries.push(queueEntry({ targets: [{ kind: 'session', id: `queued-${index}` }] }))
    const retained = [{
      at: 5,
      status: 'skipped',
      code: 'SESSION_LIVE',
      reason: 'held live',
      entry: queueEntry({ targets: [{ kind: 'session', id: 'retained-1' }] }),
    }]
    await writeQueueDocument(world, { entries, retained })
    const engine = world.engine()
    assertFail(await engine.deferredRequeue({ all: true }), 'DEFERRED_FULL')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 100)
    assert.equal(document.entries[0].id, entries[0].id, 'no queued entry was evicted')
    assert.equal(document.retained.length, 1, 'the retained list is unchanged')
  })

  test('a dead start-up run claim is taken over instead of silently skipping the queue', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    // A crash leaves the claim behind; the pid no longer exists.
    await fsp.writeFile(`${world.deferredFile}.run.lock`, `${JSON.stringify({ pid: 999999999, at: world.clock.now() })}\n`)
    const engine = world.engine()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'trashed')
    await assertGone(`${world.deferredFile}.run.lock`)
    await assertGone(world.dirOfSession('s1'))
  })

  test('a live run claim keeps the queue for the other process', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    await fsp.writeFile(`${world.deferredFile}.run.lock`, `${JSON.stringify({ pid: process.pid, at: world.clock.now() })}\n`)
    const engine = world.engine()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, false)
    assert.equal(outcome.busy, true)
    await assertExists(world.dirOfSession('s1'), 'the other process still owns the run')
    await assertExists(`${world.deferredFile}.run.lock`, 'the live claim is kept')
  })

  test('an aged run claim held by a live process is still respected', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const claimPath = `${world.deferredFile}.run.lock`
    const elevenMinutesAgo = Date.now() - 11 * 60_000
    await fsp.writeFile(claimPath, JSON.stringify({ pid: process.pid, at: elevenMinutesAgo }))
    const old = new Date(elevenMinutesAgo)
    await fsp.utimes(claimPath, old, old)
    const engine = world.engine()
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, false)
    assert.equal(outcome.busy, true)
    await assertExists(world.dirOfSession('s1'), 'a live owner may run past the stale window')
    await assertExists(claimPath)
  })

  test('an aged claim without a usable pid is taken over', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    await writeQueueFile(world.deferredFile, [queueEntry({ targets: [{ kind: 'session', id: 's1' }] })])
    const claimPath = `${world.deferredFile}.run.lock`
    await fsp.writeFile(claimPath, '') // crash between create and write
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60_000)
    await fsp.utimes(claimPath, elevenMinutesAgo, elevenMinutesAgo)
    // Real wall clock, so the claim file's mtime age is comparable to `now()`.
    const engine = world.engine({ now: Date.now })
    const outcome = await engine.runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'trashed')
    await assertGone(claimPath)
  })

  test('one plan may sweep at most 1000 session logs', async () => {
    const sessions = []
    for (let index = 0; index < 1001; index += 1) sessions.push({ id: `s${index}`, unborn: true })
    const world = await makeWorld({ workspaces: [{ id: 'ws1', sessionIds: sessions.map((session) => session.id) }], sessions })
    const workspaceDir = world.dirOf('ws1')
    for (const snapshot of world.snapshots.values()) snapshot.header.cwd = workspaceDir
    const engine = world.engine()
    const response = await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' })
    assertFail(response, 'BAD_REQUEST')
    assert.match(response.error.message, /1000-session limit/)
    assert.equal(response.error.details.sessionCount, 1001)
  })

  test('concurrent executions serialize and the loser reports STATE_CHANGED', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    const engine = world.engine()
    const first = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const second = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const [left, right] = await Promise.all([
      engine.execute({ planId: first.planId }),
      engine.execute({ planId: second.planId }),
    ])
    const outcomes = [left, right].map((response) => (response.ok ? 'trashed' : response.error.code)).sort()
    assert.deepEqual(outcomes, ['STATE_CHANGED', 'trashed'])
    await assertGone(world.dirOf('ws1'))
    assert.equal((await trashEntries(world)).length, 1, 'the target is trashed exactly once')
  })

  test('an aborted execute deletes nothing and answers CANCELLED', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const controller = new AbortController()
    controller.abort()
    assertFail(await engine.execute({ planId: plan.planId }, { signal: controller.signal }), 'CANCELLED')
    await assertExists(world.dirOf('ws1'), 'nothing is deleted')
    assert.deepEqual(await trashEntries(world), [])
  })

  test('an aborted plan answers CANCELLED', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine()
    const controller = new AbortController()
    controller.abort()
    assertFail(
      await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }, { signal: controller.signal }),
      'CANCELLED',
    )
  })
})

// #endregion

// #region release hardening: probe classification and trash serialization (0.4.0 P2 fixes) -----

describe('release hardening: probe error classification (SPEC §5.2)', () => {
  test('a vanished log is not blocked, and a directory gone by execution reports deleted with bytes 0', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n' }] })
    let opens = 0
    const engine = world.engine({
      sessionPersistence: {
        list: async () => [...world.snapshots.values()],
        stat: async (id) => world.snapshots.get(id),
        open: async () => {
          opens += 1
          // The real JSONL backend fails `open('write')` when the stored log is gone. The plan-time
          // probe (first call) only refuses the claim; the directory disappears between admission and
          // the per-item probe (second call), which is the SPEC §5.5 "deleted with bytes 0" path.
          if (opens === 2) await fsp.rm(world.dirOfSession('s1'), { recursive: true, force: true })
          const error = new Error('no stored log for this session')
          error.name = 'SessionPersistenceNotFoundError'
          throw error
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [], 'a missing log is not a live writer and must not block')
    assert.ok(opens >= 1)
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.deepEqual(response.result.items, [
      { kind: 'session', id: 's1', status: 'deleted', error: null, movedTo: null, entryId: null, bytes: 0, cacheDropped: false },
    ])
    assert.deepEqual(await trashEntries(world), [])
  })

  test('a corrupt log stays deletable instead of becoming permanently blocked', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'broken\n' }] })
    const engine = world.engine({
      sessionPersistence: {
        list: async () => [...world.snapshots.values()],
        stat: async (id) => world.snapshots.get(id),
        open: async () => {
          const error = new Error('the stored log is corrupt')
          error.name = 'SessionPersistenceCorruptionError'
          throw error
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.equal(response.result.items[0].status, 'trashed')
    await assertGone(world.dirOfSession('s1'))
  })

  test('a log in a newer format stays deletable in trash mode', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'future\n' }] })
    const engine = world.engine({
      sessionPersistence: {
        list: async () => [...world.snapshots.values()],
        stat: async (id) => world.snapshots.get(id),
        open: async () => {
          const error = new Error('session "s1" uses log format v9, but this harness reads only v1')
          error.name = 'SessionFormatUnsupportedError'
          throw error
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers, [])
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    assert.equal(response.result.items[0].status, 'trashed')
  })

  test('an unreadable store (permission) still fails closed', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n' }] })
    const engine = world.engine({
      sessionPersistence: {
        list: async () => [...world.snapshots.values()],
        stat: async (id) => world.snapshots.get(id),
        open: async () => {
          const error = new Error('permission denied while opening the store')
          error.name = 'SessionPersistenceError'
          throw error
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['IO_ERROR'])
  })
})

describe('release hardening: trash operations are serialized with deletions', () => {
  test('purge waits for an in-flight deletion instead of orphaning the prepared entry', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }] })
    let signalRename
    const renameStarted = new Promise((resolve) => { signalRename = resolve })
    let releaseRename
    const gate = new Promise((resolve) => { releaseRename = resolve })
    const engine = world.engine({
      fsOps: {
        rename: async (from, to) => {
          if (String(from) === world.dirOf('ws1')) {
            signalRename()
            await gate
          }
          return nodeFs.rename(from, to)
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const execution = engine.execute({ planId: plan.planId })
    await renameStarted
    // The read-only preview is serialized with the in-flight deletion, so it reviews the entry that
    // deletion is about to move rather than the empty trash it sees mid-move.
    const previewing = engine.trashPurge({ all: true, preview: true })
    releaseRename()
    const [executed, preview] = await Promise.all([execution, previewing])
    assert.equal(executed.ok, true)
    assert.equal(executed.result.items[0].status, 'trashed')
    assert.equal(preview.ok, true)
    assert.equal(preview.entries, 1)
    assert.equal(preview.bytes, 1)
    const purged = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(purged.ok, true)
    assert.equal(purged.purged, 1)
    assert.equal(purged.bytes, 1)
    assert.deepEqual(await fsp.readdir(world.trashRoot).catch(() => []), [], 'no orphan payload remains')
    await assertGone(world.dirOf('ws1'))
  })
})

describe('trash restore/purge hold the mutation lease at the irreversible point', () => {
  /** Replace the live lock with another live owner's claim (the engine's assertHeld then fails). */
  async function stealLease(world) {
    const lockPath = path.join(world.stateDir, 'mutation.lock')
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now(), token: 'foreign-lease' }))
    return lockPath
  }

  test('restore checks the lease before its rename and leaves the entry retryable', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'hello' } }] })
    const mover = world.engine()
    const plan = planOf(await mover.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await mover.execute({ planId: plan.planId })).ok, true)
    const [entry] = await trashEntries(world)
    let armed = true
    let lockPath = null
    let renames = 0
    const restoreEngine = world.engine({
      fsOps: {
        readFile: async (target, ...rest) => {
          const text = await nodeFs.readFile(target, ...rest)
          if (armed && String(target).endsWith('meta.json')) {
            armed = false
            lockPath = await stealLease(world)
          }
          return text
        },
        rename: async (from, to) => {
          renames += 1
          return nodeFs.rename(from, to)
        },
      },
    })
    const blocked = await restoreEngine.trashRestore({ entryId: entry.entryId })
    assertFail(blocked, 'BUSY')
    assert.equal(renames, 0, 'the payload was not renamed under a lost lease')
    await assertExists(path.join(entry.entryDir, 'payload', 'a.txt'), 'the payload stays in the trash')
    await assertGone(world.dirOf('ws1'), 'the original path was not recreated')
    await fsp.unlink(lockPath)
    const retried = await restoreEngine.trashRestore({ entryId: entry.entryId })
    assert.equal(retried.ok, true)
    assert.equal(await fsp.readFile(path.join(world.dirOf('ws1'), 'a.txt'), 'utf8'), 'hello')
    assert.equal(renames, 1)
  })

  test('a frozen purge plan keeps a lease-failed entry and succeeds on retry with the same plan', async () => {
    const world = await makeWorld({})
    const entryDir = await writeTrashEntry(world, 'entry-a', { bytes: 3 })
    await fsp.mkdir(path.join(entryDir, 'payload'), { recursive: true })
    await fsp.writeFile(path.join(entryDir, 'payload', 'a.txt'), 'abc')
    let armed = false
    let lockPath = null
    const engine = world.engine({
      fsOps: {
        readFile: async (target, ...rest) => {
          const text = await nodeFs.readFile(target, ...rest)
          if (armed && String(target).endsWith('meta.json')) {
            armed = false
            lockPath = await stealLease(world)
          }
          return text
        },
      },
    })
    const preview = await engine.trashPurge({ all: true, preview: true })
    assert.equal(preview.ok, true)
    assert.equal(preview.entries, 1)
    armed = true
    const blocked = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(blocked.ok, true)
    assert.equal(blocked.failed, 1)
    assert.equal(blocked.retryable, true)
    assert.equal(blocked.purgePlanId, preview.purgePlanId)
    assert.equal(blocked.results[0].code, 'BUSY')
    await assertExists(path.join(entryDir, 'payload', 'a.txt'), 'the affected entry is untouched')
    await fsp.unlink(lockPath)
    const retried = await engine.trashPurge({ all: true, purgePlanId: preview.purgePlanId })
    assert.equal(retried.ok, true)
    assert.equal(retried.purged, 1)
    assert.equal(retried.failed, 0)
    await assertGone(entryDir, 'the reviewed entry is purged on retry')
  })

  test('explicit purge fails only the lease-lost item and keeps it retryable', async () => {
    const world = await makeWorld({})
    const firstDir = await writeTrashEntry(world, 'entry-a', { bytes: 1 })
    const secondDir = await writeTrashEntry(world, 'entry-b', { bytes: 2 })
    let lockPath = null
    const engine = world.engine({
      fsOps: {
        readFile: async (target, ...rest) => {
          const text = await nodeFs.readFile(target, ...rest)
          if (lockPath === null && String(target).includes(`${path.sep}entry-b${path.sep}`) && String(target).endsWith('meta.json')) {
            lockPath = await stealLease(world)
          }
          return text
        },
      },
    })
    const blocked = await engine.trashPurge({ entryIds: ['entry-a', 'entry-b'] })
    assert.equal(blocked.ok, true)
    assert.deepEqual(blocked.results.map((row) => [row.id, row.status, row.code ?? null]), [
      ['entry-a', 'purged', null],
      ['entry-b', 'failed', 'BUSY'],
    ])
    assert.equal(blocked.failed, 1)
    assert.equal(blocked.retryable, true)
    await assertGone(firstDir)
    await assertExists(secondDir, 'the affected entry is left in the trash')
    await fsp.unlink(lockPath)
    const retried = await engine.trashPurge({ entryIds: ['entry-b'] })
    assert.equal(retried.ok, true)
    assert.equal(retried.purged, 1)
    await assertGone(secondDir)
  })
})

describe('workspace identity probe failures are explicit', () => {
  test('a throwing identity lstat blocks the workspace instead of silently dropping identity', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({
      fsOps: {
        lstat: async (target, ...rest) => {
          if (String(target) === world.dirOf('ws1')) throw Object.assign(new Error('EIO: identity probe failed'), { code: 'EIO' })
          return nodeFs.lstat(target, ...rest)
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const blocker = plan.blockers.find((entry) => entry.workspaceId === 'ws1' && entry.code === 'IO_ERROR')
    assert.ok(blocker, `expected an IO_ERROR blocker: ${JSON.stringify(plan.blockers)}`)
    assert.match(blocker.message, /identity/)
    const response = await engine.execute({ planId: plan.planId })
    assertFail(response, 'STATE_CHANGED')
    await assertExists(world.dirOf('ws1'), 'the workspace directory')
  })

  test('a missing identity lstat keeps the registration-only missing-directory rule', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const engine = world.engine({
      fsOps: {
        lstat: async (target, ...rest) => {
          if (String(target) === world.dirOf('ws1')) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
          return nodeFs.lstat(target, ...rest)
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal(plan.blockers.some((entry) => entry.code === 'IO_ERROR'), false)
    assert.ok(plan.warnings.some((entry) => entry.code === 'WORKSPACE_MISSING'))
  })
})

describe('purge preflight keeps the trash entry recoverable', () => {
  test('a scan-budget refusal happens before the payload is marked purging', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'a', 'b.txt': 'b' } }],
    })
    const engine = world.engine({ config: { maxScanEntries: 1 } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = await trashEntries(world)
    const purged = await engine.trashPurge({ entryIds: [entry.entryId] })
    assert.equal(purged.ok, true)
    assert.equal(purged.failed, 1)
    assert.equal(purged.results[0].code, 'IO_ERROR')
    assert.match(purged.results[0].message, /scan budget/)
    await assertExists(path.join(entry.entryDir, 'payload', 'a.txt'), 'the payload was not renamed or removed')
    await assertGone(path.join(entry.entryDir, 'payload.purging'), 'the payload was never marked purging')
    const listed = (await engine.trashList()).entries.find((candidate) => candidate.id === entry.entryId)
    assert.equal(listed.restorable, true)
    assert.equal(listed.partialPurge, undefined)
    // The failed purge left a fully restorable entry: a normal retry path can recover it.
    const restoreEngine = world.engine()
    const restored = await restoreEngine.trashRestore({ entryId: entry.entryId })
    assert.equal(restored.ok, true)
    assert.equal(await fsp.readFile(path.join(world.dirOf('ws1'), 'a.txt'), 'utf8'), 'a')
  })

  test('a first-delete permission failure renames the payload back and stays restorable', { skip: process.platform === 'win32' }, async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1', files: { 'a.txt': 'a' } }] })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const [entry] = await trashEntries(world)
    const payloadDir = path.join(entry.entryDir, 'payload')
    await fsp.chmod(payloadDir, 0o500)
    try {
      const purged = await engine.trashPurge({ entryIds: [entry.entryId] })
      assert.equal(purged.ok, true)
      assert.equal(purged.failed, 1)
      assert.equal(purged.results[0].code, 'IO_ERROR')
      await assertGone(path.join(entry.entryDir, 'payload.purging'), 'the tombstone rename was rolled back')
      await assertExists(path.join(payloadDir, 'a.txt'), 'not one payload byte was removed')
      const listed = (await engine.trashList()).entries.find((candidate) => candidate.id === entry.entryId)
      assert.equal(listed.restorable, true)
      assert.equal(listed.partialPurge, undefined)
    } finally {
      await fsp.chmod(payloadDir, 0o700)
    }
    const restored = await engine.trashRestore({ entryId: entry.entryId })
    assert.equal(restored.ok, true)
    assert.equal(await fsp.readFile(path.join(world.dirOf('ws1'), 'a.txt'), 'utf8'), 'a')
  })
})

// #endregion

// #region usage route (SPEC §4.10/§5.11) -------------------------------------------------------

/** A SessionQuery-shaped fake: `readSession(id)` resolves a stored log or throws. */
function makeSessionQuery(sessions = new Map()) {
  /** @type {string[]} */
  const calls = []
  return {
    calls,
    /** @type {Map<string, object | Error>} */
    sessions,
    query: {
      async readSession(id) {
        calls.push(id)
        const value = sessions.get(id)
        if (value === undefined) {
          const error = new Error(`Session "${id}" was not found`)
          error.name = 'SessionNotFoundError'
          throw error
        }
        if (value instanceof Error) throw value
        return value
      },
    },
  }
}

/** One readable session log returned by `readSession` (SPEC §5.11). */
function readableSession(id, events, inheritedEventCount = 0) {
  return { session: { id }, inheritedEventCount, events }
}

/**
 * One caller-owned exact observation as the installed 0.2.3+ `sessionQuery.observeSession` returns
 * it (`@deepseek-ai/dsh-session-query`): header, exact event cut, optional inherited prefix, and a
 * `[Symbol.dispose]` the caller must run.
 * @param {string} id - session id.
 * @param {object[]} events - observed events.
 * @param {number} [inheritedEventCount] - fork-inherited prefix length.
 * @param {() => void} [release] - release recorder.
 * @returns {object}
 */
function observedSession(id, events, inheritedEventCount = 0, release = () => {}) {
  return {
    source: 'prepared',
    header: { id },
    events,
    inheritedEventCount,
    persistedEventCount: events.length,
    revision: `rev-${id}`,
    [Symbol.dispose]() {
      release()
    },
  }
}

/** One counted `assistant/message` event for the fold. */
function usageEvent(messageId, inputTokens = 100, cacheReadTokens = 10, cacheWriteTokens = 1, outputTokens = 5) {
  return {
    type: 'assistant/message',
    data: {
      message: { id: messageId },
      usage: { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens },
    },
  }
}

describe('usage (SPEC §4.10/§5.11)', () => {
  test('answers available:false and an empty usage map without a sessionQuery seam', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const response = await engine.usage({ sessionIds: ['s1'] })
    assertPureJson(response)
    assert.deepEqual(response, { ok: true, available: false, usage: {} })
    assert.equal('failed' in response, false, 'failed is omitted when the Host cannot fold usage')
  })

  test('validates the id list: empty, non-array, non-string, empty string, over 200, malformed body (BAD_REQUEST)', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine()
    const cases = [
      undefined,
      null,
      {},
      { sessionIds: [] },
      { sessionIds: 's1' },
      { sessionIds: [42] },
      { sessionIds: ['s1', null] },
      { sessionIds: [''] },
      { sessionIds: [{}] },
      { sessionIds: Array.from({ length: 201 }, (_, index) => `session-${index}`) },
    ]
    for (const body of cases) {
      const response = await engine.usage(body)
      assertFail(response, 'BAD_REQUEST', `usage(${JSON.stringify(body)?.slice(0, 80)})`)
    }
  })

  test('accepts exactly 200 ids and de-duplicates repeated ones silently', async () => {
    const world = await makeWorld({})
    const sessionQuery = makeSessionQuery()
    for (let index = 0; index < 200; index += 1) {
      const id = `session-${index}`
      sessionQuery.sessions.set(id, readableSession(id, [usageEvent(`m-${index}`, 1, 0, 0, 1)]))
    }
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    const ids = [...sessionQuery.sessions.keys()]
    const response = await engine.usage({ sessionIds: ids })
    assert.equal(response.ok, true)
    assert.equal(response.available, true)
    assert.equal(Object.keys(response.usage).length, 200)
    const deduped = await engine.usage({ sessionIds: [ids[0], ids[0], ids[0], ids[1]] })
    assert.equal(deduped.ok, true)
    assert.deepEqual(Object.keys(deduped.usage).sort(), [ids[0], ids[1]].sort())
    assert.equal(deduped.usage[ids[0]].requestCount, 1, 'a duplicate id is one row, not two requests')
  })

  test('de-duplicates before the 200-id cap, so 201 repeated ids are accepted', async () => {
    // SPEC §4.10 promises "1 to 200 ids … duplicate ids are de-duplicated silently". The cap counts
    // distinct ids, exactly like `measure`, so a client that repeats an id is not punished for it.
    const world = await makeWorld({})
    const sessionQuery = makeSessionQuery()
    sessionQuery.sessions.set('s1', readableSession('s1', [usageEvent('m-1', 1, 0, 0, 1)]))
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    const response = await engine.usage({ sessionIds: Array.from({ length: 201 }, () => 's1') })
    assert.equal(response.ok, true, `201 repeated ids are one distinct id: ${JSON.stringify(response)}`)
    assert.deepEqual(Object.keys(response.usage), ['s1'])
    const overCap = await engine.usage({ sessionIds: Array.from({ length: 201 }, (_, index) => `session-${index}`) })
    assertFail(overCap, 'BAD_REQUEST', '201 distinct ids are still refused')
  })

  test('folds through the seam and omits an empty failed map', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', eventCount: 2, sizeBytes: 64 }] })
    const sessionQuery = makeSessionQuery()
    sessionQuery.sessions.set('s1', readableSession('s1', [
      usageEvent('m1', 900, 50, 100, 20),
      usageEvent('m2', 100, 0, 0, 5),
    ]))
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    const response = await engine.usage({ sessionIds: ['s1'] })
    assertPureJson(response)
    assert.deepEqual(Object.keys(response).sort(), ['available', 'ok', 'usage'])
    assert.equal(response.available, true)
    assert.deepEqual(response.usage.s1, {
      cacheReadInputTokens: 50,
      cacheMissInputTokens: 1000 + 100,
      cacheWriteTokens: 100,
      outputTokens: 25,
      totalTokens: 1100 + 50 + 25,
      requestCount: 2,
      complete: true,
      note: null,
      inheritedEvents: 0,
      duplicateRequests: 0,
    })
  })

  test('reports per-id failures (UNKNOWN_SESSION / READ_FAILED) while every other id still folds', async () => {
    const world = await makeWorld({})
    const sessionQuery = makeSessionQuery()
    sessionQuery.sessions.set('ok', readableSession('ok', [usageEvent('m1', 10, 1, 0, 2)]))
    sessionQuery.sessions.set('broken', new Error('the log is corrupt'))
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    const response = await engine.usage({ sessionIds: ['ok', 'ghost', 'broken'] })
    assertPureJson(response)
    assert.equal(response.ok, true)
    assert.equal(response.available, true)
    assert.deepEqual(Object.keys(response.usage), ['ok'])
    assert.deepEqual({ ...response.failed }, { ghost: 'UNKNOWN_SESSION', broken: 'READ_FAILED' })
    assert.equal(response.usage.ok.totalTokens, 10 + 0 + 1 + 2)
  })

  test('reuses the folded value across calls while the snapshot key is unchanged', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', eventCount: 1, sizeBytes: 9 }] })
    const sessionQuery = makeSessionQuery()
    sessionQuery.sessions.set('s1', readableSession('s1', [usageEvent('m1')]))
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    await engine.usage({ sessionIds: ['s1'] })
    await engine.usage({ sessionIds: ['s1'] })
    assert.deepEqual(sessionQuery.calls, ['s1'], 'one read per unchanged Session')
  })

  test('caches by the real JSONL snapshot revision (no eventCount) and re-folds when it changes', async () => {
    // Real DSH `list()` snapshots carry { header, formatStatus, revision, sizeBytes, location } and no
    // eventCount; a cache keyed only on eventCount would never hit on a real Host.
    const world = await makeWorld({
      sessions: [{ id: 's1', revision: 'rev-1', sizeBytes: 64, formatStatus: 'current' }],
    })
    const sessionQuery = makeSessionQuery()
    sessionQuery.sessions.set('s1', readableSession('s1', [usageEvent('m1')]))
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    await engine.usage({ sessionIds: ['s1'] })
    await engine.usage({ sessionIds: ['s1'] })
    assert.deepEqual(sessionQuery.calls, ['s1'], 'an unchanged revision answers from memory')
    world.snapshots.get('s1').revision = 'rev-2'
    await engine.usage({ sessionIds: ['s1'] })
    assert.deepEqual(sessionQuery.calls, ['s1', 's1'], 'a changed revision re-folds')
  })

  test('answers CANCELLED when the request was aborted before it started, without reading a log', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', revision: 'rev-1' }] })
    const sessionQuery = makeSessionQuery()
    sessionQuery.sessions.set('s1', readableSession('s1', [usageEvent('m1')]))
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    const controller = new AbortController()
    controller.abort()
    const response = await engine.usage({ sessionIds: ['s1'] }, { signal: controller.signal })
    assertFail(response, 'CANCELLED')
    assert.deepEqual(sessionQuery.calls, [], 'nothing was read')
    // The same request without a signal still folds: the CANCELLED answer is the abort, not a bug.
    const okResponse = await engine.usage({ sessionIds: ['s1'] })
    assert.equal(okResponse.ok, true)
    assert.equal(okResponse.usage.s1.requestCount, 1)
  })

  test('stops starting reads when the request aborts mid-flight and keeps what it has', async () => {
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6']
    const world = await makeWorld({ sessions: ids.map((id) => ({ id, revision: `rev-${id}` })) })
    const controller = new AbortController()
    /** @type {(() => void)[]} */
    const releases = []
    let started = 0
    /** @type {() => void} */
    let signalAllStarted
    const allStarted = new Promise((resolve) => { signalAllStarted = resolve })
    const sessionQuery = makeSessionQuery()
    sessionQuery.query.readSession = async (id) => {
      started += 1
      if (started === 4) signalAllStarted()
      await new Promise((resolve) => releases.push(resolve))
      return readableSession(id, [usageEvent(`m-${id}`)])
    }
    const engine = world.engine({ sessionQuery: sessionQuery.query })
    const pending = engine.usage({ sessionIds: ids }, { signal: controller.signal })
    await allStarted
    controller.abort()
    for (const release of releases) release()
    const response = await pending
    assert.equal(response.ok, true)
    assert.equal(response.available, true)
    assert.deepEqual(
      Object.keys(response.usage).sort(),
      ['s1', 's2', 's3', 's4'],
      'the four in-flight reads finish; no further read starts',
    )
    assert.equal(response.usage.s5, undefined)
    assert.equal(response.usage.s6, undefined)
  })

  test('folds through exact observations: one batch listing and one stat per id, no per-id readSession', async () => {
    // The installed SessionObservationReader stats the exact id and opens the cut; it never lists
    // persistence. The old readSession -> SessionCorpus.load path listed persistence for every cold
    // Session, which is the N+1 this case pins.
    const ids = ['s1', 's2', 's3']
    const world = await makeWorld({ sessions: ids.map((id) => ({ id, revision: `rev-${id}` })) })
    let listCalls = 0
    /** @type {string[]} */
    const statCalls = []
    const persistence = {
      list: async () => {
        listCalls += 1
        return [...world.snapshots.values()]
      },
      stat: async (id) => {
        statCalls.push(id)
        return world.snapshots.get(id)
      },
    }
    /** @type {{ id: string, options: object }[]} */
    const observed = []
    /** @type {string[]} */
    const released = []
    const sessionQuery = {
      async observeSession(id, options) {
        observed.push({ id, options })
        await persistence.stat(id)
        return observedSession(id, [usageEvent(`m-${id}`, 10, 1, 2, 3)], 0, () => released.push(id))
      },
      async readSession() {
        throw new Error('readSession must not be used when the exact observation seam is available')
      },
    }
    const engine = world.engine({ sessionPersistence: persistence, sessionQuery })
    const response = await engine.usage({ sessionIds: ids })
    assertPureJson(response)
    assert.equal(response.ok, true)
    assert.equal(response.available, true)
    assert.equal(listCalls, 1, 'the whole usage request takes exactly one persistence snapshot')
    assert.deepEqual([...statCalls].sort(), [...ids].sort(), 'one exact stat per Session instead of a listing each')
    assert.equal(observed.length, 3)
    assert.deepEqual([...released].sort(), [...ids].sort(), 'every caller-owned observation is released')
    for (const entry of observed) {
      assert.deepEqual(entry.options, { projectionMode: 'none' }, 'usage never asks for projection work')
    }
    for (const id of ids) assert.equal(response.usage[id].totalTokens, 10 + 2 + 1 + 3)
  })

  test('a Host exposing only the exact observation seam is still a usage capability', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', revision: 'rev-1' }] })
    const engine = world.engine({
      sessionQuery: {
        async observeSession(id) {
          return observedSession(id, [usageEvent('m1', 10, 1, 0, 2)])
        },
      },
    })
    const inventory = await engine.inventory()
    assert.equal(inventory.capabilities.usage, true, 'observeSession alone can fold usage')
    const response = await engine.usage({ sessionIds: ['s1'] })
    assert.equal(response.available, true)
    assert.equal(response.usage.s1.totalTokens, 10 + 0 + 1 + 2)
  })

  test('forwards the request AbortSignal to the exact observation seam', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', revision: 'rev-1' }] })
    /** @type {unknown} */
    let seenSignal
    const engine = world.engine({
      sessionQuery: {
        async observeSession(id, options) {
          seenSignal = options.signal
          return observedSession(id, [])
        },
      },
    })
    const controller = new AbortController()
    const response = await engine.usage({ sessionIds: ['s1'] }, { signal: controller.signal })
    assert.equal(response.ok, true)
    assert.equal(seenSignal, controller.signal)
  })

  test('refuses a giant cold log from the batched snapshot before observing it', async () => {
    const world = await makeWorld({ sessions: [{ id: 'huge', eventCount: 60_000, sizeBytes: 64 }] })
    let observations = 0
    const engine = world.engine({
      sessionQuery: {
        async observeSession() {
          observations += 1
          throw new Error('a log known to exceed the event ceiling must not be observed')
        },
      },
    })
    const response = await engine.usage({ sessionIds: ['huge'] })
    assert.equal(response.ok, true)
    assert.deepEqual({ ...response.failed }, { huge: 'LOG_TOO_LARGE' })
    assert.equal(observations, 0)
  })

  test('reports a stored reply without usage as partial while an empty log stays a measured zero', async () => {
    const world = await makeWorld({ sessions: [{ id: 'partial', revision: 'rev-p' }, { id: 'empty', revision: 'rev-e' }] })
    const engine = world.engine({
      sessionQuery: {
        async observeSession(id) {
          return observedSession(id, id === 'partial'
            ? [{ type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'm1' }, stream: [] } }]
            : [])
        },
      },
    })
    const response = await engine.usage({ sessionIds: ['partial', 'empty'] })
    assertPureJson(response)
    assert.equal(response.ok, true)
    assert.equal(response.usage.partial.totalTokens, 0, 'no token number is invented')
    assert.equal(response.usage.partial.requestCount, 1, 'the reply is still a counted request')
    assert.equal(response.usage.partial.complete, false, 'missing usage is partial, never a measured zero')
    assert.equal(typeof response.usage.partial.note, 'string')
    assert.match(response.usage.partial.note, /token accounting/i)
    assert.deepEqual(
      [response.usage.empty.totalTokens, response.usage.empty.requestCount, response.usage.empty.complete, response.usage.empty.note],
      [0, 0, true, null],
      'a genuinely empty log remains a complete measured zero',
    )
  })
})

// #endregion

// #region open route (SPEC §4.11) -------------------------------------------------------------

/** An injectable opener seam that records the directory it was asked to open. */
function makeOpener() {
  /** @type {{ dirPath: string, options: object }[]} */
  const calls = []
  return {
    calls,
    async openDirectory(dirPath, options = {}) {
      calls.push({ dirPath, options })
      return undefined
    },
  }
}

describe('open (SPEC §4.11)', () => {
  test('resolves a stored Session directory exactly like §5.1 and opens it', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    const response = await engine.open({ kind: 'session', id: 's1' })
    assertPureJson(response)
    assert.deepEqual(response, { ok: true, path: world.dirOfSession('s1') })
    assert.equal(opener.calls.length, 1)
    assert.equal(opener.calls[0].dirPath, world.dirOfSession('s1'))
  })

  test('answers UNKNOWN_SESSION for an id the persistence seam does not know', async () => {
    const world = await makeWorld({})
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    assertFail(await engine.open({ kind: 'session', id: 'ghost' }), 'UNKNOWN_SESSION')
    assert.deepEqual(opener.calls, [], 'nothing may be opened for an unknown id')
  })

  test('answers IO_ERROR with "the directory no longer exists" for a vanished session directory', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    await fsp.rm(world.dirOfSession('s1'), { recursive: true })
    const web = makeOpener()
    const engine = world.engine({ openDirectory: web.openDirectory })
    const error = assertFail(await engine.open({ kind: 'session', id: 's1' }), 'IO_ERROR')
    assert.match(error.message, /no longer exists/i)
    assert.deepEqual(web.calls, [])
  })

  test('refuses a Session layout it does not recognize instead of opening an arbitrary directory', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', dir: null }] })
    // A stored log whose project directory is not the JSONL layout (§5.1 => IO_ERROR).
    world.snapshots.get('s1').location = { path: path.join(world.root, 'plain-project', 's1', 'log.jsonl') }
    await fsp.mkdir(path.join(world.root, 'plain-project', 's1'), { recursive: true })
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    assertFail(await engine.open({ kind: 'session', id: 's1' }), 'IO_ERROR')
    assert.deepEqual(opener.calls, [])
  })

  test('answers IO_ERROR when the session cannot be inspected', async () => {
    const world = await makeWorld({})
    const engine = world.engine({
      sessionPersistence: {
        list: async () => [],
        stat: async () => {
          throw new Error('persistence wedged')
        },
      },
      openDirectory: makeOpener().openDirectory,
    })
    assertFail(await engine.open({ kind: 'session', id: 's1' }), 'IO_ERROR')
  })

  test('refuses a session directory replaced by a symlink', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const elsewhere = path.join(world.root, 'elsewhere')
    await fsp.mkdir(elsewhere, { recursive: true })
    await fsp.rm(world.dirOfSession('s1'), { recursive: true })
    await fsp.symlink(elsewhere, world.dirOfSession('s1'))
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    assertFail(await engine.open({ kind: 'session', id: 's1' }), 'IO_ERROR')
    assert.deepEqual(opener.calls, [], 'a symlink must never be followed and opened')
  })

  test('resolves a registered Workspace directory through the registry, never a caller path', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    const response = await engine.open({ kind: 'workspace', id: 'ws1' })
    assert.deepEqual(response, { ok: true, path: world.dirOf('ws1') })
    assert.equal(opener.calls[0].dirPath, world.dirOf('ws1'))
    // A caller cannot smuggle a path in: SPEC §4.11 calls a path-shaped id malformed (BAD_REQUEST).
    assertFail(await engine.open({ kind: 'workspace', id: world.dirOf('ws1') }), 'BAD_REQUEST')
    assert.equal(opener.calls.length, 1)
  })

  test('workspace answers UNKNOWN_WORKSPACE, PATH_NOT_ABSOLUTE, IO_ERROR for missing/symlinked/file paths', async () => {
    const world = await makeWorld({
      workspaces: [
        { id: 'ws1' },
        { id: 'missing', create: false },
        { id: 'link' },
        { id: 'file' },
      ],
    })
    // ws1 keeps its real directory; the other three exercise one refusal each.
    await fsp.rm(world.dirOf('link'), { recursive: true })
    await fsp.symlink(world.dirOf('ws1'), world.dirOf('link'))
    world.entities.set('relative', { id: 'relative', path: 'relative/path', title: 'relative', sessionIds: [] })
    await fsp.rm(world.dirOf('file'), { recursive: true })
    await fsp.writeFile(world.dirOf('file'), 'not a directory')
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })

    assertFail(await engine.open({ kind: 'workspace', id: 'ghost' }), 'UNKNOWN_WORKSPACE')
    assertFail(await engine.open({ kind: 'workspace', id: 'relative' }), 'PATH_NOT_ABSOLUTE')
    assertFail(await engine.open({ kind: 'workspace', id: 'missing' }), 'IO_ERROR')
    assertFail(await engine.open({ kind: 'workspace', id: 'link' }), 'IO_ERROR')
    assertFail(await engine.open({ kind: 'workspace', id: 'file' }), 'IO_ERROR')
    assert.equal(opener.calls.length, 0, 'no refused target may be opened')
  })

  test('opens a workspace read-only even when §5.3 protection would block deleting it', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1' }],
      sessions: [{ id: 'live-inside', cwd: undefined }],
      live: ['live-inside'],
    })
    world.snapshot('live-inside').header.cwd = world.dirOf('ws1')
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    // Deletion would be refused: a live session is using the folder.
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    assert.ok(plan.blockers.some((entry) => entry.code === 'WORKSPACE_HAS_LIVE_SESSIONS'))
    // Opening is read-only and must still work.
    const response = await engine.open({ kind: 'workspace', id: 'ws1' })
    assert.deepEqual(response, { ok: true, path: world.dirOf('ws1') })
    assert.equal(opener.calls.length, 1)
  })

  test('resolves one owned trash entry directory; unknown ids answer TRASH_ENTRY_UNKNOWN', async () => {
    const world = await makeWorld({})
    const entryDir = await writeTrashEntry(world, 'entry-a')
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    const response = await engine.open({ kind: 'trash', id: 'entry-a' })
    assert.deepEqual(response, { ok: true, path: entryDir })
    assert.equal(opener.calls[0].dirPath, entryDir)
    assertFail(await engine.open({ kind: 'trash', id: 'nope' }), 'TRASH_ENTRY_UNKNOWN')
  })

  test('does not let a hostile path-shaped entry id escape the trash root', async () => {
    const world = await makeWorld({})
    await writeTrashEntry(world, 'entry-a')
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    for (const id of ['../escape', '..', '/etc', 'a/b', 'a\\b']) {
      const response = await engine.open({ kind: 'trash', id })
      assert.equal(response.ok, false, `path-shaped id ${JSON.stringify(id)} must not open anything`)
      assert.ok(['BAD_REQUEST', 'TRASH_ENTRY_UNKNOWN'].includes(response.error.code), response.error.code)
    }
    assert.deepEqual(opener.calls, [], 'no path-shaped id reaches the opener')
  })

  test('resolves the projection-cache directory from the Host profile home', async () => {
    const world = await makeWorld({})
    const fakeHome = path.join(world.root, 'fake-dsh-home')
    const cacheDir = path.join(fakeHome, 'storages', 'session_projcache')
    await fsp.mkdir(cacheDir, { recursive: true })
    const saved = process.env.DSH_HOME
    const opener = makeOpener()
    try {
      process.env.DSH_HOME = fakeHome
      const engine = world.engine({ openDirectory: opener.openDirectory })
      const response = await engine.open({ kind: 'cache', id: 'ignored-for-cache' })
      assert.deepEqual(response, { ok: true, path: cacheDir })
      assert.equal(opener.calls[0].dirPath, cacheDir)
      // A missing cache directory answers IO_ERROR (it is not created/guessed at).
      await fsp.rm(cacheDir, { recursive: true })
      assertFail(await engine.open({ kind: 'cache' }), 'IO_ERROR')
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })

  test('opens the projection-cache directory the facade capability resolved', async () => {
    const world = await makeWorld({})
    const cacheDir = path.join(world.root, 'facade-cache')
    await fsp.mkdir(cacheDir, { recursive: true })
    const opener = makeOpener()
    const engine = world.engine({
      projectionCache: { available: () => true, drop: async () => true, directoryOf: () => cacheDir },
      openDirectory: opener.openDirectory,
    })
    const response = await engine.open({ kind: 'cache' })
    assert.deepEqual(response, { ok: true, path: cacheDir })
    assert.equal(opener.calls.length, 1)
    assert.equal(opener.calls[0].dirPath, cacheDir)
  })

  test('ignores a non-absolute or throwing facade location and keeps the documented fallback', async () => {
    const world = await makeWorld({})
    const fakeHome = path.join(world.root, 'fallback-home')
    const cacheDir = path.join(fakeHome, 'storages', 'session_projcache')
    await fsp.mkdir(cacheDir, { recursive: true })
    const saved = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = fakeHome
      const providers = [
        () => 'relative/cache',
        () => 42,
        () => {
          throw new Error('the Host exposes no location')
        },
      ]
      for (const directoryOf of providers) {
        const opener = makeOpener()
        const engine = world.engine({
          projectionCache: { available: () => true, drop: async () => true, directoryOf },
          openDirectory: opener.openDirectory,
        })
        const response = await engine.open({ kind: 'cache' })
        assert.deepEqual(response, { ok: true, path: cacheDir })
        assert.equal(opener.calls[0].dirPath, cacheDir)
      }
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })

  test('the host-derived storage root reaches the open route through the real facade', async () => {
    const world = await makeWorld({})
    const storageRoot = path.join(world.root, 'custom-storage-root')
    const cacheDir = path.join(storageRoot, 'session_projcache')
    await fsp.mkdir(cacheDir, { recursive: true })
    const { lazyProjectionCacheView } = await import('../index.js')
    const facadeCtx = {
      get(name) {
        if (name !== 'loader') return undefined
        return {
          entries: () => [{
            options: { id: 'storage-json', name: '@deepseek-ai/dsh-storage-json' },
            // The loader-evaluated config object, exactly what the storage plugin received.
            fiber: { effectiveConfig: { root: storageRoot } },
          }],
        }
      },
    }
    const opener = makeOpener()
    const engine = world.engine({
      projectionCache: lazyProjectionCacheView(facadeCtx),
      openDirectory: opener.openDirectory,
    })
    const response = await engine.open({ kind: 'cache' })
    assert.deepEqual(response, { ok: true, path: cacheDir })
    assert.equal(opener.calls.length, 1)
    assert.equal(opener.calls[0].dirPath, cacheDir)
  })

  test('validates kind and id: unknown kind, missing id, malformed id answer BAD_REQUEST', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }], sessions: [{ id: 's1' }] })
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    for (const body of [
      undefined,
      null,
      {},
      { kind: 'nope', id: 's1' },
      { kind: 'session' },
      { kind: 'session', id: 42 },
      { kind: 'session', id: '' },
      { kind: 'workspace', id: null },
      { kind: 'trash' },
      { kind: 'trash', id: {} },
    ]) {
      const response = await engine.open(body)
      assertFail(response, 'BAD_REQUEST', JSON.stringify(body))
    }
    assert.deepEqual(opener.calls, [])
  })

  test('answers OPEN_UNAVAILABLE on a platform with no opener (capability false)', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    // No injected opener: the real lib/open.js platform check refuses before spawning anything.
    const engine = world.engine({ platform: 'freebsd' })
    assertFail(await engine.open({ kind: 'session', id: 's1' }), 'OPEN_UNAVAILABLE')
  })

  test('answers OPEN_FAILED when the opener cannot be started; the resolved path is otherwise reported', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const failure = Object.assign(new Error('the launcher could not be started'), { code: 'OPEN_FAILED' })
    const engine = world.engine({
      openDirectory: async () => {
        throw failure
      },
    })
    const error = assertFail(await engine.open({ kind: 'session', id: 's1' }), 'OPEN_FAILED')
    assert.match(error.message, /launcher|start/i)
  })
})

// #endregion

// #region projection-cache drop + session-removed emit (SPEC §4.4/§5.5) -----------------------

/** A `projectionCache` engine seam fake per host-dev's interface. */
function makeProjectionCache(options = {}) {
  /** @type {string[]} */
  const dropped = []
  return {
    dropped,
    cache: {
      available: () => options.available ?? true,
      async drop(id) {
        dropped.push(id)
        if (options.throwOnDrop === true) throw new Error('the projection domain is closed')
        if (options.drop !== undefined) return options.drop(id)
        return options.dropResult ?? true
      },
    },
  }
}

describe('execute: projection-cache drop and api-session/removed (SPEC §4.4/§5.5)', () => {
  test('a trashed Session reports cacheDropped:true and emits api-session/removed', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const projection = makeProjectionCache()
    /** @type {string[]} */
    const emitted = []
    const engine = world.engine({
      projectionCache: projection.cache,
      emitSessionRemoved: (id) => emitted.push(id),
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    const [item] = response.result.items
    assert.deepEqual(Object.keys(item).sort(), [...RESULT_ITEM_KEYS, 'cacheDropped'].sort())
    assert.equal(item.status, 'trashed')
    assert.equal(item.cacheDropped, true)
    assert.deepEqual(projection.dropped, ['s1'])
    assert.deepEqual(emitted, ['s1'])
    await assertGone(world.dirOfSession('s1'))
  })

  test('without the projection-cache seam the item succeeds with cacheDropped:false and still emits', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    /** @type {string[]} */
    const emitted = []
    const engine = world.engine({ emitSessionRemoved: (id) => emitted.push(id) })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const [item] = (await engine.execute({ planId: plan.planId })).result.items
    assert.equal(item.status, 'trashed')
    assert.equal(item.cacheDropped, false)
    assert.deepEqual(emitted, ['s1'])
  })

  test('a throwing cache drop never fails the item and reports cacheDropped:false', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const projection = makeProjectionCache({ throwOnDrop: true })
    const engine = world.engine({ projectionCache: projection.cache, emitSessionRemoved: () => {} })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    const [item] = response.result.items
    assert.equal(item.status, 'trashed')
    assert.equal(item.cacheDropped, false)
    assert.deepEqual(projection.dropped, ['s1'])
    await assertGone(world.dirOfSession('s1'))
  })

  test('a cache drop that resolves falsy reports cacheDropped:false', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const engine = world.engine({
      projectionCache: makeProjectionCache({ dropResult: false }).cache,
      emitSessionRemoved: () => {},
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const [item] = (await engine.execute({ planId: plan.planId })).result.items
    assert.equal(item.status, 'trashed')
    assert.equal(item.cacheDropped, false)
  })

  test('a throwing or rejecting emitter never changes the result (best-effort, SPEC §3)', async () => {
    for (const emit of [
      () => {
        throw new Error('no connection')
      },
      () => Promise.reject(new Error('the event bus is gone')),
    ]) {
      const world = await makeWorld({ sessions: [{ id: 's1' }] })
      const engine = world.engine({ emitSessionRemoved: emit })
      const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
      const response = await engine.execute({ planId: plan.planId })
      assert.equal(response.ok, true)
      assert.equal(response.result.items[0].status, 'trashed')
      await assertGone(world.dirOfSession('s1'))
    }
  })

  test('a workspace deletion sweeps Sessions that each report cacheDropped and emit', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['inside'] }],
      sessions: [
        { id: 'inside', cwd: undefined },
        { id: 'child', cwd: '/x', origin: 'subagent', parentSession: 'inside' },
      ],
    })
    world.snapshot('inside').header.cwd = world.dirOf('ws1')
    const projection = makeProjectionCache()
    /** @type {string[]} */
    const emitted = []
    const engine = world.engine({
      projectionCache: projection.cache,
      emitSessionRemoved: (id) => emitted.push(id),
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    const items = (await engine.execute({ planId: plan.planId })).result.items
    const byKind = new Map(items.map((item) => [item.kind, item]))
    assert.equal(byKind.get('workspace-dir').cacheDropped, undefined, 'a workspace item never carries cacheDropped')
    for (const id of ['inside', 'child']) {
      const item = items.find((entry) => entry.id === id)
      assert.equal(item.status, 'trashed')
      assert.equal(item.cacheDropped, true)
    }
    // Sweep order inside one plan is an implementation detail; one drop/emit per Session is the contract.
    assert.deepEqual([...projection.dropped].sort(), ['child', 'inside'], 'one cache drop per swept Session')
    assert.deepEqual([...emitted].sort(), ['child', 'inside'], 'one api-session/removed per swept Session')
  })

  test('workspace items never report cacheDropped and never emit', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'ws1' }] })
    const projection = makeProjectionCache()
    /** @type {string[]} */
    const emitted = []
    const engine = world.engine({
      projectionCache: projection.cache,
      emitSessionRemoved: (id) => emitted.push(id),
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash', includeSessions: false }))
    const [item] = (await engine.execute({ planId: plan.planId })).result.items
    assert.equal(item.kind, 'workspace-dir')
    assert.equal(item.status, 'trashed')
    assert.deepEqual(Object.keys(item).sort(), [...RESULT_ITEM_KEYS].sort())
    assert.deepEqual(projection.dropped, [])
    assert.deepEqual(emitted, [])
  })

  test('failed Session items never report cacheDropped and never emit', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    world.registry.unpinSession = async () => {
      throw new Error('storage boom')
    }
    const projection = makeProjectionCache()
    /** @type {string[]} */
    const emitted = []
    const engine = world.engine({
      projectionCache: projection.cache,
      emitSessionRemoved: (id) => emitted.push(id),
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const [item] = (await engine.execute({ planId: plan.planId })).result.items
    assert.equal(item.status, 'failed')
    assert.equal('cacheDropped' in item, false, 'a failed item that touched no filesystem has no cacheDropped')
    assert.deepEqual(projection.dropped, [])
    assert.deepEqual(emitted, [])
    await assertExists(world.dirOfSession('s1'), 'the log is left untouched')
  })

  test('permanent Session deletion also drops the cache record and emits; only successes are emitted', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }] })
    // The second item is refused at its per-item cross-process probe, so only s1 completes.
    world.registry.unarchiveSession = async (id) => {
      if (id === 's2') throw new Error('storage boom')
    }
    const projection = makeProjectionCache()
    /** @type {string[]} */
    const emitted = []
    const engine = world.engine({
      projectionCache: projection.cache,
      emitSessionRemoved: (id) => emitted.push(id),
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }], mode: 'permanent' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true)
    const byId = new Map(response.result.items.map((item) => [item.id, item]))
    assert.equal(byId.get('s1').status, 'deleted')
    assert.equal(byId.get('s1').cacheDropped, true)
    assert.equal(byId.get('s2').status, 'failed')
    assert.equal('cacheDropped' in byId.get('s2'), false)
    assert.deepEqual(projection.dropped, ['s1'])
    assert.deepEqual(emitted, ['s1'], 'a failed Session must not tell the sidebar to drop its row')
  })
})

// #endregion

describe('cross-process mutation lock in the engine (0.6.5)', () => {
  test('delete/restore/purge answer BUSY while another live process holds the lock; reads still work', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    const engine = world.engine()
    await fsp.mkdir(world.stateDir, { recursive: true })
    const lockPath = path.join(world.stateDir, 'mutation.lock')
    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() }))
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, false)
    assert.equal(executed.error.code, 'BUSY')
    assert.equal(executed.error.details.holderPid, process.ppid)
    const purged = await engine.trashPurge({ all: true, preview: true })
    assert.equal(purged.error.code, 'BUSY')
    const restored = await engine.trashRestore({ entryId: 'x' })
    assert.equal(restored.error.code, 'BUSY')
    assert.equal((await engine.inventory()).ok, true, 'reads never take the lock')
    await fsp.unlink(lockPath)
    const retried = await engine.execute({ planId: planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })).planId })
    assert.equal(retried.ok, true)
    await assert.rejects(fsp.stat(lockPath), { code: 'ENOENT' }, 'released in finally')
  })
})

describe('state root validation (0.6.5, backlog 2.5)', () => {
  test('settings.set rejects trashRoot at a root, the home dir, containing DSH home, or overlapping a workspace', async () => {
    const world = await makeWorld({ workspaces: [{ id: 'w1', files: { 'a.txt': 'x' } }] })
    const engine = world.engine()
    const home = process.env.DSH_HOME
    const bad = [
      path.parse(world.dirOf('w1')).root,
      os.homedir(),
      ...(typeof home === 'string' && home !== '' ? [home, path.dirname(home)] : []),
      world.dirOf('w1'),
      path.join(world.dirOf('w1'), 'trash'),
      path.dirname(world.dirOf('w1')),
    ]
    for (const trashRoot of bad) {
      const response = await engine.settingsSet({ patch: { trashRoot } })
      assert.equal(response.ok, false, `refused: ${trashRoot}`)
      assert.equal(response.error.code, 'BAD_REQUEST')
      assert.equal(response.error.details.field, 'trashRoot')
      assert.equal(response.error.details.reason, 'STATE_ROOT_REJECTED')
    }
    const good = path.join(world.root, 'elsewhere-trash')
    assert.equal((await engine.settingsSet({ patch: { trashRoot: good } })).ok, true)
  })

  test('validateStateRoot compares both spellings through a symlink', async () => {
    const { validateStateRoot } = await import('../lib/paths.js')
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-sr-'))
    EXTRA_TEMP_DIRS.push(base)
    const real = path.join(base, 'real-ws')
    await fsp.mkdir(real)
    const link = path.join(base, 'link-ws')
    await fsp.symlink(real, link)
    const viaLink = validateStateRoot(path.join(link, 'trash'), { home: path.join(base, 'home'), workspaces: [real] })
    assert.equal(viaLink.ok, false)
    const homeInside = validateStateRoot(base, { home: path.join(base, 'home'), workspaces: [] })
    assert.equal(homeInside.ok, false, 'containing DSH home is refused')
    const inHome = validateStateRoot(path.join(base, 'home', 'trash', 'x'), { home: path.join(base, 'home'), workspaces: [] })
    assert.equal(inHome.ok, true, 'inside DSH home is the default and allowed')
  })
})

describe('settings persistence safety (0.6.5, backlog 2.4)', () => {
  test('concurrent settings.set calls on different fields never lose an update', async () => {
    const world = await makeWorld({})
    const a = world.engine()
    const b = world.engine()
    const results = await Promise.all([
      a.settingsSet({ patch: { maxPlans: 7 } }),
      b.settingsSet({ patch: { scanTimeoutMs: 1234 } }),
      a.settingsSet({ patch: { trashRetentionDays: 3 } }),
      b.settingsSet({ patch: { gitSafetyCheck: false } }),
    ])
    for (const result of results) assert.equal(result.persisted, true)
    const overrides = (await a.settingsGet()).overrides
    assert.deepEqual(
      { maxPlans: overrides.maxPlans, scanTimeoutMs: overrides.scanTimeoutMs, trashRetentionDays: overrides.trashRetentionDays, gitSafetyCheck: overrides.gitSafetyCheck },
      { maxPlans: 7, scanTimeoutMs: 1234, trashRetentionDays: 3, gitSafetyCheck: false },
    )
    const leftovers = (await fsp.readdir(world.stateDir)).filter((name) => /lock|probe|\.tmp$/u.test(name))
    assert.deepEqual(leftovers, [], 'no lock, probe or temp file is left behind')
  })

  test('settings.get never creates the state directory and concurrent probes agree', async () => {
    const world = await makeWorld({})
    await fsp.rm(world.stateDir, { recursive: true, force: true })
    const engine = world.engine()
    const responses = await Promise.all(Array.from({ length: 8 }, () => engine.settingsGet()))
    for (const response of responses) assert.equal(response.persisted, true)
    await assert.rejects(fsp.stat(world.stateDir), { code: 'ENOENT' }, 'get is read-only')
    await fsp.mkdir(world.stateDir, { recursive: true })
    const again = await Promise.all(Array.from({ length: 8 }, () => engine.settingsGet()))
    for (const response of again) assert.equal(response.persisted, true, 'unique probe names never race')
  })
})

describe('scan cost: plan data source (0.6.5, backlog 2.2)', () => {
  test('a session without snapshot sizeBytes is walked and reports bytesSource "walk"', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'abcd' }] })
    delete world.snapshot('s1').sizeBytes
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal(plan.items[0].bytesSource, 'walk')
    assert.equal(plan.items[0].bytes, 4)
  })

  test('a session with snapshot sizeBytes is not walked', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'abcd', sizeBytes: 1000 }] })
    let readdirs = 0
    const engine = world.engine({ fsOps: { readdir: async (...args) => { readdirs += 1; return fsp.readdir(...args) } } })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    assert.equal(plan.items[0].bytesSource, 'snapshot')
    assert.equal(plan.items[0].bytes, 1000)
    assert.equal(readdirs, 0, 'no directory walk for a sized snapshot')
  })
})

describe('scan cost: measure bounds (0.6.5, backlog 2.2)', () => {
  test('measure refuses more than 500 ids with a structured error', async () => {
    const world = await makeWorld({})
    const engine = world.engine()
    const response = await engine.measure({ sessionIds: Array.from({ length: 501 }, (_, i) => `s${i}`) })
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'BAD_REQUEST')
    assert.deepEqual(response.error.details, { limit: 500, count: 501 })
    assert.equal((await engine.measure({ sessionIds: Array.from({ length: 500 }, (_, i) => `s${i}`) })).ok, true)
  })

  test('measure never walks a session whose location is not a session directory', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    const shared = path.join(world.root, 'shared-parent')
    await fsp.mkdir(shared, { recursive: true })
    await fsp.writeFile(path.join(shared, 'big.bin'), 'y'.repeat(1000))
    world.snapshot('s1').location = { path: path.join(shared, 'log.jsonl') }
    const response = await world.engine().measure({ sessionIds: ['s1'] })
    assert.equal(response.ok, true)
    assert.deepEqual(response.sessions.s1, { bytes: 0, files: 0, unmeasured: 'PATH_NOT_SESSION_DIR' })
  })
})

describe('scan cost: inventory snapshot, liveness and trash caps (0.6.5, backlog 2.3)', () => {
  test('liveness is derived once per session per inventory request', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }, { id: 's2', content: 'y' }] })
    let probes = 0
    const engine = world.engine({ sessions: { get: (id) => { probes += 1; return undefined } } })
    assert.equal((await engine.inventory()).ok, true)
    assert.ok(probes <= 2, `at most one probe per session, saw ${probes}`)
  })

  test('an opted-in inventory reuses a fresh snapshot and any mutation or settings change invalidates it', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x' }] })
    let listings = 0
    const list = world.persistence.list.bind(world.persistence)
    world.persistence.list = async (...args) => { listings += 1; return list(...args) }
    const engine = world.engine()
    const first = await engine.inventory({ cache: true })
    const second = await engine.inventory({ cache: true })
    assert.equal(second, first, 'same snapshot within the cache window')
    assert.equal(listings, 1)
    await engine.inventory()
    assert.equal(listings, 2, 'the page route always reads fresh')
    await engine.settingsSet({ patch: { maxPlans: 9 } })
    await engine.inventory({ cache: true })
    assert.equal(listings, 3, 'a settings change bumps the revision')
    await engine.trashPurge({ entryIds: [] })
    await engine.inventory({ cache: true })
    assert.equal(listings, 4, 'a mutation bumps the revision')
    world.clock.advance(10_000)
    await engine.inventory({ cache: true })
    await engine.inventory({ cache: true })
    assert.equal(listings, 5, 'expired snapshot is re-read once')
  })
})

describe('0.6.3 batch-2 leftovers (0.6.5)', () => {
  test('audit records keep real totals when items/entries exceed the cap', async () => {
    const { normalizeAuditRecord } = await import('../lib/audit.js').then((m) => ({ normalizeAuditRecord: m.normalizeAuditRecord ?? m.normalizeRecord }))
    assert.equal(typeof normalizeAuditRecord, 'function', 'audit module exposes its record normalizer')
    const items = Array.from({ length: 600 }, (_, i) => ({ kind: 'session', id: `s${i}`, status: i % 3 === 0 ? 'failed' : 'trashed' }))
    const entries = Array.from({ length: 70 }, (_, i) => ({ id: `e${i}` }))
    const record = normalizeAuditRecord({ source: 'immediate', action: 'delete', items, entries }, 1)
    assert.equal(record.items.length, 512)
    assert.equal(record.itemsTotal, 600)
    assert.equal(record.itemsFailedTotal, 200)
    assert.equal(record.entries.length, 50)
    assert.equal(record.entriesTotal, 70)
    const small = normalizeAuditRecord({ source: 'immediate', action: 'delete', items: items.slice(0, 3) }, 1)
    assert.equal('itemsTotal' in small, false, 'an uncapped list carries no marker')
  })
})

describe('deferred claim liveness and startup snapshots (0.6.5 integration)', () => {
  beforeEach(resetDeferredMarker)
  afterEach(resetDeferredMarker)

  test('defer refuses to replace an old in-flight entry while the run claim pid is alive', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const claimedAt = world.clock.now() - DEFERRED_CLAIM_STALE_MS - 60_000
    await writeQueueDocument(world, {
      entries: [queueEntry({ id: 'active-entry', queuedAt: 900, inFlightAt: claimedAt, targets: [{ kind: 'session', id: 's1' }] })],
    })
    const runLockPath = `${world.deferredFile}.run.lock`
    // The timestamp is old, but the PID is alive: a long start-up run still owns this entry.
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: process.pid, at: claimedAt }))
    const engine = world.engine()
    assertFail(await engine.defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }), 'DEFERRED_BUSY')
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.equal(document.entries[0].id, 'active-entry')
    assert.equal(document.entries[0].inFlightAt, claimedAt)
    await assertExists(runLockPath)
  })

  test('cancel refuses an old-claimed entry while the run lock pid is alive, and an ESRCH owner releases it', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const claimedAt = world.clock.now() - DEFERRED_CLAIM_STALE_MS - 60_000
    await writeQueueDocument(world, {
      entries: [queueEntry({ id: 'active-entry', queuedAt: 900, inFlightAt: claimedAt })],
    })
    const runLockPath = `${world.deferredFile}.run.lock`
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: process.pid, at: claimedAt }))
    const engine = world.engine()
    assertFail(await engine.deferredCancel({ all: true }), 'DEFERRED_BUSY')
    assert.equal((await readQueueFile(world.deferredFile)).entries.length, 1)

    // A definitively dead (ESRCH) run owner is not live: cancel proceeds.
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: 999999999, at: claimedAt }))
    const cancelled = await engine.deferredCancel({ all: true })
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.cancelled, 1)
    assert.deepEqual((await readQueueFile(world.deferredFile)).entries, [])
  })

  test('requeue refuses fresh and live-claimed active entries but replaces after an ESRCH owner', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1' }] })
    const active = queueEntry({ id: 'active-entry', queuedAt: 900, inFlightAt: world.clock.now(), targets: [{ kind: 'session', id: 's1' }] })
    const retainedEntry = queueEntry({ id: 'retained-entry', queuedAt: 800, targets: [{ kind: 'session', id: 's1' }] })
    const retained = [{ at: 0, status: 'skipped', code: null, reason: '', entry: retainedEntry }]
    await writeQueueDocument(world, { entries: [active], retained })
    const engine = world.engine()
    // Fresh in-flight claim: requeue must not clear it (issue 1).
    assertFail(await engine.deferredRequeue({ all: true }), 'DEFERRED_BUSY')
    assert.equal((await readQueueFile(world.deferredFile)).entries[0].inFlightAt, world.clock.now())

    // Old timestamp + live run-lock pid: still busy (issue 2).
    const oldClaim = world.clock.now() - DEFERRED_CLAIM_STALE_MS - 60_000
    await writeQueueDocument(world, { entries: [{ ...active, inFlightAt: oldClaim }], retained })
    const runLockPath = `${world.deferredFile}.run.lock`
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: process.pid, at: oldClaim }))
    assertFail(await engine.deferredRequeue({ all: true }), 'DEFERRED_BUSY')

    // Only a confirmed-dead run owner lets requeue replace; the original active id is preserved.
    await fsp.writeFile(runLockPath, JSON.stringify({ pid: 999999999, at: oldClaim }))
    const requeued = await engine.deferredRequeue({ all: true })
    assert.equal(requeued.ok, true)
    assert.equal(requeued.requeued, 1)
    const document = await readQueueFile(world.deferredFile)
    assert.equal(document.entries.length, 1)
    assert.equal(document.entries[0].id, 'active-entry')
    assert.equal(document.entries[0].inFlightAt, null)
    assert.deepEqual(document.retained, [])
  })

  test('a same-id replacement queued during the startup run waits for the next start', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', createdAt: 1 }, { id: 's2', createdAt: 2 }] })
    await writeQueueFile(world.deferredFile, [
      queueEntry({ id: 'entry-a', queuedAt: 900, targets: [{ kind: 'session', id: 's1' }] }),
      queueEntry({ id: 'entry-b', queuedAt: 901, targets: [{ kind: 'session', id: 's2' }] }),
    ])
    let replaced = false
    const engine = world.engine({
      fsOps: {
        rename: async (from, to) => {
          await nodeFs.rename(from, to)
          if (!replaced && String(from) === world.dirOfSession('s1')) {
            replaced = true
            const document = await readQueueFile(world.deferredFile)
            document.entries = document.entries.map((entry) => (
              entry.id === 'entry-b'
                ? { ...entry, queuedAt: 5000, targets: [{ kind: 'session', id: 's2' }] }
                : entry
            ))
            await fsp.writeFile(world.deferredFile, `${JSON.stringify({ ...document, version: 2 }, null, 2)}\n`)
          }
        },
      },
    })
    resetDeferredMarker()
    const firstRun = await engine.runDeferred()
    assert.equal(firstRun.ran, true)
    assert.equal(firstRun.results.length, 1, 'the replaced entry was not claimed by this run')
    await assertExists(world.dirOfSession('s2'), 'the replacement waits for the next start')
    const after = await readQueueFile(world.deferredFile)
    assert.equal(after.entries.length, 1)
    assert.equal(after.entries[0].id, 'entry-b', 'the replacement keeps the original id')
    assert.equal(after.entries[0].queuedAt, 5000)

    resetDeferredMarker()
    const nextRun = await world.engine().runDeferred()
    assert.equal(nextRun.ran, true)
    assert.equal(nextRun.results.length, 1)
    await assertGone(world.dirOfSession('s2'), 'the replacement applies on the next start')
  })
})

// #region DSH 0.4 workspace environments (0.7.0) -----------------------------------------------

describe('DSH 0.4 workspace environments (0.7.0)', () => {
  /**
   * Add one directory to a workspace's default environment, optionally inside a chosen path.
   * @param {object} world - test world.
   * @param {string} workspaceId - workspace id.
   * @param {{ directory?: string, files?: Record<string, string> }} [options]
   * @returns {Promise<string>} the added directory.
   */
  const addExtraDirectory = async (world, workspaceId, options = {}) => {
    const entity = world.entity(workspaceId)
    const environment = world.environments.get(entity.defaultEnvironmentId)
    const directory = typeof options.directory === 'string'
      ? options.directory
      : path.join(world.root, `extra-${workspaceId}-${environment.resources.length}`)
    await fsp.mkdir(directory, { recursive: true })
    for (const [name, content] of Object.entries(options.files ?? {})) {
      await fsp.writeFile(path.join(directory, name), content)
    }
    environment.resources.push({ kind: 'dir', path: directory })
    return directory
  }

  test('resolves an environment-backed workspace from its default environment main directory', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['s1'], files: { 'a.txt': 'x' } }],
      sessions: [{ id: 's1' }],
    })
    world.snapshot('s1').header.cwd = world.dirOf('ws1')
    const engine = world.engine()
    const response = await engine.inventory()
    assertPureJson(response)
    const [workspace] = response.workspaces
    assert.equal('path' in world.entity('ws1'), false, 'the 0.4 entity carries no directory of its own')
    assert.equal(workspace.path, world.dirOf('ws1'))
    assert.deepEqual(workspace.extraPaths, [])
    assert.equal(workspace.state, 'ok')
    assert.equal(workspace.stateCode, null)
    assert.equal(workspace.deletable, true)
    assert.equal(workspace.sessionCount, 1)
    assert.equal(workspace.sessionsInside, 1)
  })

  test('blocks a workspace whose environment lists additional directories, before any mutation', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'proj', files: { 'a.txt': 'x' } }],
    })
    const extraPath = await addExtraDirectory(world, 'ws1')
    const engine = world.engine()
    const [workspace] = (await engine.inventory()).workspaces
    assert.equal(workspace.path, world.dirOf('ws1'))
    assert.deepEqual(workspace.extraPaths, [extraPath])
    assert.equal(workspace.state, 'unsafe')
    assert.equal(workspace.stateCode, 'WORKSPACE_HAS_EXTRA_DIRECTORIES')
    assert.equal(workspace.deletable, false)
    assert.deepEqual(workspace.blockerCodes, ['WORKSPACE_HAS_EXTRA_DIRECTORIES'])

    const plan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'trash',
      includeSessions: false,
    }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['WORKSPACE_HAS_EXTRA_DIRECTORIES'])
    assert.equal(plan.blockers[0].workspaceId, 'ws1')
    assert.equal(plan.items[0].path, world.dirOf('ws1'))
    assertFail(await engine.execute({ planId: plan.planId }), 'STATE_CHANGED')
    await assertExists(path.join(world.dirOf('ws1'), 'a.txt'), 'the main directory survives')
    await assertExists(extraPath, 'the extra directory survives')
    assert.equal(world.entities.has('ws1'), true)
    assert.deepEqual(await trashEntries(world), [])
  })

  test('keeps blocking a workspace with additional directories when its main directory is missing', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'gone', create: false }],
    })
    const extraPath = await addExtraDirectory(world, 'ws1')
    const engine = world.engine()
    const [workspace] = (await engine.inventory()).workspaces
    assert.equal(workspace.state, 'missing')
    assert.equal(workspace.stateCode, 'WORKSPACE_MISSING')
    assert.deepEqual(workspace.extraPaths, [extraPath])
    assert.equal(workspace.deletable, false)
    assert.deepEqual(workspace.blockerCodes, ['WORKSPACE_HAS_EXTRA_DIRECTORIES'])

    const plan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'trash',
      includeSessions: false,
    }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['WORKSPACE_HAS_EXTRA_DIRECTORIES'])
    assert.ok(plan.warnings.some((entry) => entry.code === 'WORKSPACE_MISSING'))
    assertFail(await engine.execute({ planId: plan.planId }), 'STATE_CHANGED')
    assert.equal(world.entities.has('ws1'), true)
    await assertExists(extraPath)
  })

  test('fails closed when an environment-backed workspace environment cannot be read', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }],
    })
    world.registry.environments.require = () => {
      throw new Error('environment store broken')
    }
    const engine = world.engine()
    const [workspace] = (await engine.inventory()).workspaces
    assert.equal(workspace.path, world.dirOf('ws1'), 'the main directory is still shown')
    assert.equal(workspace.state, 'unsafe')
    assert.equal(workspace.stateCode, 'WORKSPACE_ENVIRONMENT_UNREADABLE')
    assert.equal(workspace.deletable, false)
    assert.deepEqual(workspace.extraPaths, [])

    const plan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'trash',
      includeSessions: false,
    }))
    assert.deepEqual(plan.blockers.map((entry) => entry.code), ['WORKSPACE_ENVIRONMENT_UNREADABLE'])
    assertFail(await engine.execute({ planId: plan.planId }), 'STATE_CHANGED')
    await assertExists(path.join(world.dirOf('ws1'), 'a.txt'))
    assert.equal(world.entities.has('ws1'), true)
  })

  test('fails closed when the environment store is missing or the main directory cannot be resolved', async () => {
    const missingStore = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1' }],
    })
    delete missingStore.registry.environments
    const missingStoreEngine = missingStore.engine()
    const [missingStoreRow] = (await missingStoreEngine.inventory()).workspaces
    assert.equal(missingStoreRow.stateCode, 'WORKSPACE_ENVIRONMENT_UNREADABLE')
    assert.equal(missingStoreRow.deletable, false)
    const blockedPlan = planOf(await missingStoreEngine.plan({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'trash',
      includeSessions: false,
    }))
    assert.deepEqual(blockedPlan.blockers.map((entry) => entry.code), ['WORKSPACE_ENVIRONMENT_UNREADABLE'])

    const brokenMain = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1' }],
    })
    brokenMain.registry.environments.mainDirectory = () => {
      throw new Error('main directory is gone')
    }
    const opener = makeOpener()
    const brokenEngine = brokenMain.engine({ openDirectory: opener.openDirectory })
    const [brokenRow] = (await brokenEngine.inventory()).workspaces
    assert.equal(brokenRow.path, '')
    assert.equal(brokenRow.stateCode, 'WORKSPACE_ENVIRONMENT_UNREADABLE')
    const error = assertFail(await brokenEngine.open({ kind: 'workspace', id: 'ws1' }), 'WORKSPACE_ENVIRONMENT_UNREADABLE')
    assert.match(error.message, /environment/i)
    assert.deepEqual(opener.calls, [], 'nothing is opened when the directory cannot be proven')
  })

  test('nested workspace detection covers every directory of another workspace environment', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [
        { id: 'outer', title: 'outer', files: { 'o.txt': 'x' } },
        { id: 'inner', title: 'inner', files: { 'i.txt': 'y' } },
      ],
    })
    const nestedExtra = await addExtraDirectory(world, 'inner', {
      directory: path.join(world.dirOf('outer'), 'inner-extra'),
    })
    const engine = world.engine()
    const trashPlan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'outer' }],
      mode: 'trash',
      includeSessions: false,
    }))
    const nested = trashPlan.warnings.filter((entry) => entry.code === 'WORKSPACE_CONTAINS_WORKSPACE')
    assert.equal(nested.length, 1, 'the second workspace is found through its extra directory')
    assert.match(nested[0].message, /inner/)
    assert.ok(nested[0].message.includes(nestedExtra), 'the warning names the directory it found')
    // P2-1: an additional directory of another workspace is collateral even in trash mode (moving it
    // away breaks that workspace, and emptying the trash later would delete it unreviewed).
    const extraBlocker = trashPlan.blockers.find((entry) => entry.code === 'WORKSPACE_CONTAINS_WORKSPACE')
    assert.ok(extraBlocker, 'trash mode must block a contained additional directory too')
    assert.match(extraBlocker.message, /additional director/i)
    assert.ok(extraBlocker.message.includes(nestedExtra))

    const permanentPlan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'outer' }],
      mode: 'permanent',
      includeSessions: false,
    }))
    assert.ok(permanentPlan.blockers.some((entry) => entry.code === 'WORKSPACE_CONTAINS_WORKSPACE'))
  })

  test('warns and blocks permanent deletion when two workspaces share one main directory', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'first', title: 'First' }, { id: 'second', title: 'Second' }],
    })
    const shared = world.dirOf('first')
    world.environments.get(world.entity('second').defaultEnvironmentId).resources = [
      { kind: 'dir', path: shared },
    ]
    const engine = world.engine()
    const trashPlan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'first' }],
      mode: 'trash',
      includeSessions: false,
    }))
    const nested = trashPlan.warnings.filter((entry) => entry.code === 'WORKSPACE_CONTAINS_WORKSPACE')
    assert.equal(nested.length, 1, 'equality counts as containment for the collision warning')
    assert.match(nested[0].message, /Second/)

    const permanentPlan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'first' }],
      mode: 'permanent',
      includeSessions: false,
    }))
    assert.ok(permanentPlan.blockers.some((entry) => entry.code === 'WORKSPACE_CONTAINS_WORKSPACE'))
  })

  test('trash-deletes and restores an environment-backed workspace through its main directory', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'proj', files: { 'a.txt': 'important' } }],
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'trash',
      includeSessions: false,
    }))
    assert.equal(plan.items[0].path, world.dirOf('ws1'))
    const executed = await engine.execute({ planId: plan.planId })
    assert.equal(executed.ok, true)
    assert.equal(executed.result.items[0].status, 'trashed')
    await assertGone(world.dirOf('ws1'))
    assert.equal(world.entities.has('ws1'), false)
    const entries = await trashEntries(world)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].meta.originalPath, world.dirOf('ws1'))

    const restored = await engine.trashRestore({ entryId: entries[0].entryId })
    assert.equal(restored.ok, true)
    assert.equal(restored.reRegistered, true)
    assert.equal(restored.restoredTo, world.dirOf('ws1'))
    await assertExists(path.join(world.dirOf('ws1'), 'a.txt'))
    const restoredWorkspace = [...world.entities.values()].find((entity) => entity.id !== 'ws1')
    assert.ok(restoredWorkspace, 'the workspace is registered again')
    assert.equal(
      world.registry.environments.mainDirectory(restoredWorkspace.defaultEnvironmentId),
      world.dirOf('ws1'),
      'the restored registration owns an environment with the restored main directory',
    )
  })

  test('restores recorded members on DSH 0.4 regardless of their cwd', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['s1'], files: { 'a.txt': 'x' } }],
      sessions: [{ id: 's1', content: 's1\n' }],
    })
    // DSH 0.4 accounts a Session by id, not by whether its directory matches the workspace.
    world.snapshot('s1').header.cwd = path.join(world.root, 'somewhere-else')
    const engine = world.engine()
    const plan = planOf(await engine.plan({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'trash',
      includeSessions: false,
    }))
    assert.equal((await engine.execute({ planId: plan.planId })).ok, true)
    const entry = (await trashEntries(world)).find((candidate) => candidate.meta?.kind === 'workspace-dir')
    assert.ok(entry)
    assert.deepEqual(entry.meta.workspaceState.sessionIds, ['s1'])

    const restored = await engine.trashRestore({ entryId: entry.entryId })
    assert.equal(restored.ok, true)
    assert.equal(restored.reRegistered, true)
    assert.deepEqual(restored.membersRestored, { total: 1, attached: 1, missing: 0, failed: 0 })
    const restoredWorkspace = [...world.entities.values()].find((entity) => entity.id !== 'ws1')
    assert.deepEqual(restoredWorkspace.sessionIds, ['s1'])
  })

  test('measures the environment main directory, never unlisted extras', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', files: { 'a.txt': '12345' } }],
    })
    await addExtraDirectory(world, 'ws1', { files: { 'huge.txt': 'x'.repeat(1000) } })
    const engine = world.engine()
    const measured = await engine.measure({ workspaceIds: ['ws1'] })
    assert.equal(measured.ok, true)
    assert.equal(measured.workspaces.ws1.bytes, 5)
    assert.equal(measured.workspaces.ws1.files, 1)
  })

  test('protects additional environment directories from a conflicting cleanup state root', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', files: { 'a.txt': 'x' } }],
    })
    const extraPath = await addExtraDirectory(world, 'ws1')
    const engine = world.engine()
    for (const trashRoot of [extraPath, path.join(extraPath, 'trash')]) {
      const response = await engine.settingsSet({ patch: { trashRoot } })
      assert.equal(response.ok, false, `refused: ${trashRoot}`)
      assert.equal(response.error.code, 'BAD_REQUEST')
      assert.equal(response.error.details.reason, 'STATE_ROOT_REJECTED')
    }
    const good = path.join(world.root, 'elsewhere-trash')
    assert.equal((await engine.settingsSet({ patch: { trashRoot: good } })).ok, true)
  })

  test('opens an environment-backed workspace through its main directory', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1' }],
    })
    const opener = makeOpener()
    const engine = world.engine({ openDirectory: opener.openDirectory })
    const response = await engine.open({ kind: 'workspace', id: 'ws1' })
    assert.deepEqual(response, { ok: true, path: world.dirOf('ws1') })
    assert.equal(opener.calls[0].dirPath, world.dirOf('ws1'))
  })

  test('a deferred permanent workspace deletion resolves and applies the environment main directory', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'proj', files: { 'a.txt': 'keep' } }],
    })
    const expected = path.basename(world.dirOf('ws1'))
    const queued = await world.engine().defer({
      targets: [{ kind: 'workspace', id: 'ws1' }],
      mode: 'permanent',
      includeSessions: false,
      confirmationText: expected,
    })
    assert.equal(queued.ok, true)
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'deleted')
    assert.equal(outcome.results[0].mode, 'permanent')
    await assertGone(world.dirOf('ws1'))
    assert.equal(world.entities.has('ws1'), false)
    assert.deepEqual(await trashEntries(world), [])
  })
})

// #region second-round backend fixes (0.7.0) -------------------------------------------------

describe('workspace sweep compatibility: 0.3 path model vs 0.4 environments', () => {
  test('0.3 path model sweeps a session whose cwd is a subdirectory of the workspace', async () => {
    const world = await makeWorld({
      workspaceFormat: 'path',
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['sExact'], files: { 'a.txt': 'x' } }],
      sessions: [
        { id: 'sExact', createdAt: 1 },
        { id: 'sDeep', createdAt: 2 },
        { id: 'sOutside', createdAt: 3 },
      ],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('sExact').header.cwd = ws
    world.snapshot('sDeep').header.cwd = path.join(ws, 'sub', 'deep')
    world.snapshot('sOutside').header.cwd = `${ws}-other`
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(
      plan.items.filter((item) => item.kind === 'session').map((item) => item.id),
      ['sExact', 'sDeep'],
      'the pre-environment Host keeps the historical cwd-containment sweep',
    )
  })

  test('0.4 environment model sweeps explicit members and inherited subagents, not cwd-inside strangers', async () => {
    const world = await makeWorld({
      workspaceFormat: 'env',
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['sMember'], files: { 'a.txt': 'x' } }],
      sessions: [
        { id: 'sMember', createdAt: 1 },
        { id: 'sChild', createdAt: 2, origin: 'subagent', parentSession: 'sMember' },
        { id: 'sStranger', createdAt: 3 },
      ],
    })
    const ws = world.dirOf('ws1')
    world.snapshot('sMember').header.cwd = path.join(world.root, 'elsewhere-member')
    world.snapshot('sChild').header.cwd = '/x'
    world.snapshot('sStranger').header.cwd = path.join(ws, 'sub', 'stranger')
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'workspace', id: 'ws1' }], mode: 'trash' }))
    assert.deepEqual(
      plan.items.filter((item) => item.kind === 'session').map((item) => item.id),
      ['sMember', 'sChild'],
      'registry membership (with subagent inheritance) is the only 0.4 sweep criterion',
    )
  })
})

describe('registry state rollback after a failed session mutation (P2-8)', () => {
  /**
   * A world whose pin/archive arrays and workspace membership are real mutable state, with a
   * `detachSession` that removes the member and a permissive 0.3-style `attachSession`.
   * @returns {Promise<object>} test world.
   */
  async function makeRollbackWorld() {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', sessionIds: ['s1'] }],
      sessions: [{ id: 's1', content: 'log\n' }],
      pinned: ['s1'],
      archived: ['s1'],
    })
    // The 0.3-shaped fake validates the session's stored cwd against the workspace path.
    world.snapshot('s1').header.cwd = world.dirOf('ws1')
    const entity = world.entity('ws1')
    entity.detachSession = async (sessionId) => {
      world.registryCalls.push(['detachSession', 'ws1', sessionId])
      entity.sessionIds = entity.sessionIds.filter((id) => id !== sessionId)
    }
    const unpin = world.registry.unpinSession
    world.registry.unpinSession = async (id) => {
      await unpin(id)
      world.registry.pinnedSessionIds = world.registry.pinnedSessionIds.filter((candidate) => candidate !== id)
    }
    const unarchive = world.registry.unarchiveSession
    world.registry.unarchiveSession = async (id) => {
      await unarchive(id)
      world.registry.archivedSessionIds = world.registry.archivedSessionIds.filter((candidate) => candidate !== id)
    }
    const pin = world.registry.pinSession
    world.registry.pinSession = async (id) => {
      await pin(id)
      if (!world.registry.pinnedSessionIds.includes(id)) world.registry.pinnedSessionIds.push(id)
    }
    const archive = world.registry.archiveSession
    world.registry.archiveSession = async (id) => {
      await archive(id)
      if (!world.registry.archivedSessionIds.includes(id)) world.registry.archivedSessionIds.push(id)
    }
    return world
  }

  test('restores pin, archive and workspace membership when the log move fails after detach', async () => {
    const world = await makeRollbackWorld()
    const entity = world.entity('ws1')
    const engine = world.engine({
      fsOps: {
        rename: async () => {
          throw new Error('rename exploded')
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true, JSON.stringify(response))
    const item = response.result.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /rename exploded/)
    assert.equal(item.movedTo, null)
    await assertExists(world.dirOfSession('s1'), 'the log was never moved')
    assert.deepEqual(await trashEntries(world), [], 'no empty trash entry is left behind')
    assert.deepEqual(world.registry.pinnedSessionIds, ['s1'], 'the pin is restored')
    assert.deepEqual(world.registry.archivedSessionIds, ['s1'], 'the archive state is restored')
    assert.deepEqual(entity.sessionIds, ['s1'], 'the workspace membership is restored')
    assert.deepEqual(
      world.registryCalls.map(([name]) => name),
      ['unpin', 'unarchive', 'detachSession', 'pin', 'archive', 'attachSession'],
    )
  })

  test('rolls back pin and archive when the registry drop fails after unpin/unarchive', async () => {
    const world = await makeRollbackWorld()
    const entity = world.entity('ws1')
    entity.detachSession = async (sessionId) => {
      world.registryCalls.push(['detachSession', 'ws1', sessionId])
      throw new Error('detach failed')
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    const item = response.result.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /detach failed/)
    assert.equal(item.error.message.includes('Restoring the session registry state also failed'), false)
    await assertExists(world.dirOfSession('s1'), 'a failed drop keeps the log untouched')
    assert.deepEqual(world.registry.pinnedSessionIds, ['s1'])
    assert.deepEqual(world.registry.archivedSessionIds, ['s1'])
    assert.deepEqual(entity.sessionIds, ['s1'], 'the failed detach left the membership, so no attach is needed')
    assert.deepEqual(
      world.registryCalls.map(([name]) => name),
      ['unpin', 'unarchive', 'detachSession', 'pin', 'archive'],
    )
  })

  test('keeps the original error and appends what the rollback could not restore', async () => {
    const world = await makeRollbackWorld()
    const entity = world.entity('ws1')
    entity.detachSession = async (sessionId) => {
      world.registryCalls.push(['detachSession', 'ws1', sessionId])
      throw new Error('detach failed')
    }
    world.registry.pinSession = async () => {
      throw new Error('pin storage is read-only')
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    const item = response.result.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'IO_ERROR', 'the rollback failure never replaces the original code')
    assert.match(item.error.message, /detach failed/, 'the original failure stays in the message')
    assert.match(item.error.message, /Restoring the session registry state also failed: pin: pin storage is read-only/)
    await assertExists(world.dirOfSession('s1'))
    assert.deepEqual(world.registry.pinnedSessionIds, [], 'the pin could not be restored')
    assert.deepEqual(world.registry.archivedSessionIds, ['s1'], 'the archive state was still restored')
  })

  test('restores the registry state when the re-check after the drop refuses the item', async () => {
    const world = await makeRollbackWorld()
    const entity = world.entity('ws1')
    const detach = entity.detachSession
    entity.detachSession = async (sessionId) => {
      await detach(sessionId)
      // The Host resumes the Session through its registry hook: step 5 must refuse it.
      world.liveStore.set('s1', { id: 's1' })
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' }))
    const response = await engine.execute({ planId: plan.planId })
    const item = response.result.items[0]
    assert.equal(item.status, 'failed')
    assert.equal(item.error.code, 'SESSION_LIVE')
    await assertExists(world.dirOfSession('s1'), 'a post-drop refusal leaves the log untouched')
    assert.deepEqual(world.registry.pinnedSessionIds, ['s1'])
    assert.deepEqual(world.registry.archivedSessionIds, ['s1'])
    assert.deepEqual(entity.sessionIds, ['s1'])
    assert.deepEqual(
      world.registryCalls.map(([name]) => name),
      ['unpin', 'unarchive', 'detachSession', 'pin', 'archive', 'attachSession'],
    )
  })
})

describe('per-item cancellation while waiting for a reservation (P2-9)', () => {
  test('a cancellation during the second reservation keeps prior results and writes the audit', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'a\n' }, { id: 's2', content: 'b\n' }] })
    const controller = new AbortController()
    world.persistence.reserveDeletion = async (id) => {
      if (id === 's2') {
        controller.abort()
        throw new Error('the reservation wait was interrupted')
      }
      return {
        async delete() {
          await fsp.rm(world.dirOfSession(id), { recursive: true, force: true })
        },
        async release() {},
      }
    }
    const engine = world.engine()
    const plan = planOf(await engine.plan({
      targets: [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      mode: 'permanent',
    }))
    const response = await engine.execute({ planId: plan.planId }, { signal: controller.signal })
    assert.equal(response.ok, true, JSON.stringify(response))
    const byId = new Map(response.result.items.map((item) => [item.id, item]))
    assert.equal(byId.get('s1').status, 'deleted', 'the item that already ran keeps its result')
    assert.equal(byId.get('s2').status, 'failed')
    assert.equal(byId.get('s2').error.code, 'CANCELLED')
    assert.match(byId.get('s2').error.message, /waiting for the session deletion reservation/)
    await assertGone(world.dirOfSession('s1'))
    await assertExists(world.dirOfSession('s2'), 'the cancelled item is untouched')
    const audit = (await readAudit(world)).filter((record) => record.action === 'delete')
    assert.equal(audit.length, 1, 'the partial execution is still audited')
    assert.equal(audit[0].source, 'immediate')
    assert.equal(audit[0].status, 'deleted')
    assert.equal(audit[0].code, 'CANCELLED')
    assert.deepEqual(
      audit[0].items.map((item) => [item.id, item.status, item.code]),
      [['s1', 'deleted', null], ['s2', 'failed', 'CANCELLED']],
    )
  })
})

describe('deferred recovery reviewed set and audit detail (P2-10/P2-11)', () => {
  beforeEach(resetDeferredMarker)

  test('a vanished workspace root with a surviving reviewed member is not already applied', async () => {
    const world = await makeWorld({
      workspaces: [{ id: 'ws1', title: 'proj', sessionIds: ['sMember'] }],
      sessions: [{ id: 'sMember', content: 'x\n' }],
    })
    await writeQueueFile(world.deferredFile, [
      queueEntry({
        mode: 'trash',
        inFlightAt: world.clock.now(),
        targets: [{ kind: 'workspace', id: 'ws1' }],
        reviewedItems: [{ kind: 'workspace-dir', id: 'ws1' }, { kind: 'session', id: 'sMember' }],
      }),
    ])
    // The crashed run removed the workspace directory and registration but not the member log.
    world.entities.delete('ws1')
    await fsp.rm(world.dirOf('ws1'), { recursive: true, force: true })
    await fsp.writeFile(`${world.deferredFile}.run.lock`, JSON.stringify({ pid: 999999999, at: world.clock.now() }))
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    const [result] = outcome.results
    assert.equal(result.status, 'failed', 'a reviewed member still present is not a completed entry')
    assert.equal(result.code, 'UNKNOWN_WORKSPACE')
    const document = await readQueueFile(world.deferredFile)
    assert.deepEqual(document.entries, [])
    assert.equal(document.retained.length, 1, 'the surviving reviewed member stays retained for review')
    assert.equal(document.retained[0].entry.id, result.entryId)
    await assertExists(world.dirOfSession('sMember'), 'the recovery path never deletes the member log')
    const audit = (await readAudit(world)).filter((record) => record.source === 'startup' && record.action === 'delete')
    assert.equal(audit.at(-1).code, 'UNKNOWN_WORKSPACE')
  })

  test('already-applied recovery audits its reviewed targets instead of an empty item list', async () => {
    for (const mode of ['trash', 'permanent']) {
      const world = await makeWorld({
        workspaces: [{ id: 'ws1', title: 'proj' }],
        sessions: [{ id: 's1', content: 'x\n' }],
      })
      await writeQueueFile(world.deferredFile, [
        queueEntry({
          mode,
          inFlightAt: world.clock.now(),
          targets: [{ kind: 'workspace', id: 'ws1' }],
          reviewedItems: [{ kind: 'workspace-dir', id: 'ws1' }, { kind: 'session', id: 's1' }],
        }),
      ])
      world.entities.delete('ws1')
      await fsp.rm(world.dirOf('ws1'), { recursive: true, force: true })
      world.snapshots.delete('s1')
      await fsp.rm(world.dirOfSession('s1'), { recursive: true, force: true })
      await fsp.writeFile(`${world.deferredFile}.run.lock`, JSON.stringify({ pid: 999999999, at: world.clock.now() }))
      const outcome = await world.engine().runDeferred()
      assert.equal(outcome.ran, true, mode)
      assert.equal(outcome.results[0].code, 'DEFERRED_ALREADY_APPLIED', mode)
      const applied = (await readAudit(world)).find((record) => record.source === 'startup' && record.action === 'delete')
      assert.ok(applied, `already-applied recovery is audited (${mode})`)
      assert.equal(applied.code, 'DEFERRED_ALREADY_APPLIED')
      const expectedStatus = mode === 'permanent' ? 'deleted' : 'trashed'
      assert.deepEqual(applied.items, [
        { kind: 'workspace-dir', id: 'ws1', status: expectedStatus, code: null },
        { kind: 'session', id: 's1', status: expectedStatus, code: null },
      ])
    }
  })

  test('a start-up audit carries the session display name from the internal plan record', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n', cwd: '/projects/alpha' }] })
    const queued = await world.engine().defer({ targets: [{ kind: 'session', id: 's1' }], mode: 'trash' })
    assert.equal(queued.ok, true)
    resetDeferredMarker()
    const outcome = await world.engine().runDeferred()
    assert.equal(outcome.ran, true)
    assert.equal(outcome.results[0].status, 'trashed')
    const audit = (await readAudit(world)).filter((record) => record.source === 'startup' && record.action === 'delete')
    assert.equal(audit.length, 1)
    // `title` is the trash display name (the cwd's last segment), the same value immediate audits
    // use; the wire plan's session item deliberately keeps `title: null`.
    assert.deepEqual(audit[0].items, [
      { kind: 'session', id: 's1', status: 'trashed', code: null, path: world.dirOfSession('s1'), title: 'alpha' },
    ])
  })
})

describe('permanent deletion re-checks the directory after reservation.delete (P3)', () => {
  test('removes a directory that reservation.delete left behind and reports deleted', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n' }] })
    let deleted = 0
    world.persistence.reserveDeletion = async () => ({
      async delete() {
        deleted += 1
      },
      async release() {},
    })
    const engine = world.engine()
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true, JSON.stringify(response))
    const item = response.result.items[0]
    assert.equal(item.status, 'deleted')
    assert.equal(deleted, 1)
    await assertGone(world.dirOfSession('s1'), 'the fallback removeTree removes the leftover tree')
  })

  test('reports a failed item when a leftover directory cannot be removed', async () => {
    const world = await makeWorld({ sessions: [{ id: 's1', content: 'x\n' }] })
    world.persistence.reserveDeletion = async () => ({
      async delete() {},
      async release() {},
    })
    const engine = world.engine({
      fsOps: {
        rmdir: async (target) => {
          if (String(target) === world.dirOfSession('s1')) throw new Error('rmdir is blocked')
          return nodeFs.rmdir(target)
        },
      },
    })
    const plan = planOf(await engine.plan({ targets: [{ kind: 'session', id: 's1' }], mode: 'permanent' }))
    const response = await engine.execute({ planId: plan.planId })
    assert.equal(response.ok, true, JSON.stringify(response))
    const item = response.result.items[0]
    assert.equal(item.status, 'failed', 'a directory still present is never reported as deleted')
    assert.equal(item.error.code, 'IO_ERROR')
    assert.match(item.error.message, /rmdir is blocked/)
    await assertExists(world.dirOfSession('s1'))
  })
})

// #endregion

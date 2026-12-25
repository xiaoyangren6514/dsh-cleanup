/**
 * Browser-half contract and state-machine tests for dsh-cleanup.
 *
 * These run without React, DOM, or a browser: the module is loaded exactly as the Harness loads
 * it (`window.__ModuleLoader__.load({ id, factory })`), the captured factory is fed a stub React,
 * and `apply(fakeCtx)` is driven through the api objects it injects into its slot registrations.
 * That covers the frozen registration surface, the locale dictionaries, the context-menu
 * contributions, the review-dialog state machine and the settings-page store.
 *
 * What is deliberately NOT here: rendering, focus order, live-region announcement and scroll
 * locking. Those need a DOM; they were verified with a real React 18 + jsdom harness during the
 * 2026-11-04 review and must be re-checked by hand in the running Web UI before release.
 *
 * @module dsh-cleanup/test/client
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const CLIENT_PATH = new URL('../client.js', import.meta.url)
// Normalize line endings: a Windows checkout may hand us a CRLF client.js, and the static
// assertions below match multi-line source patterns.
const source = (await readFile(CLIENT_PATH, 'utf8')).replace(/\r\n/g, '\n')

// ---------------------------------------------------------------------------------------------
// A minimal browser shell: module-loader capture, stub React, fake client ctx, routed fetch.
// ---------------------------------------------------------------------------------------------

/** @returns {{ registrations: object[], injections: string[], menus: object[], dicts: object }} */
function createContext() {
  const registrations = []
  const injections = []
  const menus = []
  const effects = []
  let sessionRefreshGate = null
  const listeners = new Set()
  const localeState = { dicts: null, namespace: null }
  const calls = []
  const deferred = []
  let planResponse = () => ({ ok: true, plan: cleanPlan('trash') })
  let deleteResponse = () => ({ ok: true, result: { items: [], totals: { trashed: 1, deleted: 0, failed: 0, bytes: 10 } } })
  let restoreResponse = () => ({ ok: true, restoredTo: '/tmp/x' })
  let candidatesResponse = () => ({ ok: true, candidates: [], total: 0, truncated: false, totals: { count: 0, bytes: 0 } })
  let inventoryResponse = () => inventory
  let usageResponse = () => ({ ok: true, available: true, usage: {} })
  let openResponse = () => ({ ok: true, path: '/tmp/opened' })
  let measureResponse = () => ({ ok: true, workspaces: {}, sessions: { 'session-a': { bytes: 2048, files: 3 } } })
  /** Settings payloads (0.6.3 tests): one live object, patchable per test. */
  const settingsDefaults = {
    allowPermanentDeletion: true,
    auditEnabled: true,
    gitSafetyCheck: false,
    maxScanEntries: 200000,
    scanTimeoutMs: 10000,
    planTtlMs: 300000,
    maxPlans: 25,
    auditMaxBytes: 0,
    trashRetentionDays: 30,
    trashMaxBytes: 0,
    trashRoot: '/home/.dsh/trash/dsh-cleanup',
  }
  let settingsValues = Object.assign({}, settingsDefaults)
  let settingsSetResponse = null
  const notices = []
  const inventory = {
    ok: true,
    generatedAt: 1,
    dshHome: '/home/.dsh',
    trash: { root: '/home/.dsh/trash', entries: 0, bytes: 0 },
    workspaces: [],
    sessions: [
      { id: 'session-a', workspaceId: null, cwd: '/tmp/proj-a', createdAt: 100, eventCount: 3, sizeBytes: 2048, origin: null, parentSessionId: null, live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
      { id: 'session-b', workspaceId: null, cwd: '/tmp/proj-b', createdAt: 50, eventCount: 1, sizeBytes: 512, origin: null, parentSessionId: null, live: false, running: false, archived: true, pinned: false, deletable: true, blockerCodes: [] },
    ],
    truncated: false,
    sessionListCap: 2000,
  }
  const trash = {
    ok: true,
    entries: [
      { id: '20260101T000000Z-a-0001', kind: 'workspace-dir', title: 'a', originalPath: '/tmp/proj-a', movedAt: 1, bytes: 10, files: 1, dirs: 0, restorable: true, restorableCode: null },
    ],
    totals: { entries: 1, bytes: 10 },
  }
  let trashResponse = () => trash

  const ctx = {
    slots: {
      inject(slot, factory) {
        injections.push(slot)
        factory()
        return () => { }
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => { }
      },
    },
    locale: {
      register(namespace, dicts) {
        localeState.namespace = namespace
        localeState.dicts = dicts
        return () => { }
      },
      bind() {
        return (key, params) => {
          const dict = (localeState.dicts && localeState.dicts.zh) || {}
          let text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key
          if (params) for (const [name, value] of Object.entries(params)) text = text.replace('{' + name + '}', String(value))
          return text
        }
      },
    },
    contextMenus: {
      register(contribution) {
        menus.push(contribution)
        return () => { }
      },
      notify(text, success, action) {
        notices.push({ text, success, action })
      },
    },
    effect(factory) {
      const cleanup = factory()
      effects.push(() => cleanup?.())
      return () => cleanup?.()
    },
    get(name) {
      if (name !== 'sessions') return undefined
      const snapshot = {
        ids: ['session-a', 'session-b'],
        byId: {
          'session-a': { id: 'session-a', displayTitle: '重构登录流程', cwd: '/tmp/proj-a', updatedAt: 300, running: false },
          'session-b': { id: 'session-b', displayTitle: '旧会话', cwd: '/tmp/proj-b', updatedAt: 100, running: true },
        },
        phase: 'ready',
        projectionsBySession: {},
      }
      return {
        refresh: () => {
          calls.push({ url: 'session.refresh' })
          // A test can hold the first refresh open to observe the restore follow-up refresh.
          if (sessionRefreshGate !== null) return sessionRefreshGate()
          return Promise.resolve()
        },
        list: {
          getSnapshot: () => snapshot,
          subscribe: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        },
      }
    },
  }

  /** Route one POST exactly like the real authenticated `/api` channel. */
  globalThis.fetch = async (url, init) => {
    const path = String(url)
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ url: path, body, signal: init && init.signal })
    const respond = (payload) => ({
      ok: true,
      status: 200,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    })
    if (path.endsWith('cleanup.inventory')) return respond(await inventoryResponse())
    if (path.endsWith('cleanup.trash.list')) return respond(trashResponse())
    if (path.endsWith('cleanup.trash.restore')) return respond(restoreResponse())
    if (path.endsWith('cleanup.trash.purge') || path.endsWith('cleanup.trash.purge.review')) {
      const deferredResponse = deferred.shift()
      if (deferredResponse) return deferredResponse.promise
      if (body.preview === true) return respond({ ok: true, purgePlanId: 'reviewed-trash', entries: 3, bytes: 1024, expiresAt: Date.now() + 30_000 })
      return respond({ ok: true, purged: 1, bytes: 10 })
    }
    if (path.endsWith('cleanup.measure')) return respond(measureResponse(body))
    if (path.endsWith('cleanup.plan')) return respond(await planResponse(body))
    if (path.endsWith('cleanup.defer')) return respond({ ok: true, deferred: { count: 1, entryIds: ['entry-1'], replaced: false } })
    if (path.endsWith('cleanup.candidates')) return respond(candidatesResponse(body))
    if (path.endsWith('cleanup.usage')) return respond(await usageResponse(body))
    if (path.endsWith('cleanup.open')) return respond(await openResponse(body))
    if (path.endsWith('cleanup.delete')) return respond(deleteResponse(body))
    if (path.endsWith('cleanup.settings.get')) {
      return respond({ ok: true, settings: settingsValues, defaults: settingsDefaults, persisted: true, warnings: [] })
    }
    if (path.endsWith('cleanup.settings.set')) {
      if (settingsSetResponse !== null) return respond(settingsSetResponse(body))
      settingsValues = Object.assign({}, settingsValues, body.patch || {})
      return respond({ ok: true, settings: settingsValues, defaults: settingsDefaults, persisted: true, warnings: [] })
    }
    throw new Error('unrouted fetch ' + path)
  }

  return {
    ctx,
    registrations,
    injections,
    menus,
    notices,
    calls,
    deferred,
    localeState,
    setPlanResponse(fn) { planResponse = fn },
    setDeleteResponse(fn) { deleteResponse = fn },
    setRestoreResponse(fn) { restoreResponse = fn },
    setCandidatesResponse(fn) { candidatesResponse = fn },
    setInventoryResponse(fn) { inventoryResponse = fn },
    effects,
    /** Hold `ctx.get('sessions').refresh()` open until the returned resolver is called. */
    holdSessionRefresh() {
      let release = null
      const gate = new Promise((resolve) => { release = resolve })
      sessionRefreshGate = () => gate
      return function () {
        sessionRefreshGate = null
        release()
      }
    },
    /** Run every registered `ctx.effect` disposer (plugin unload). */
    disposeEffects() {
      for (const dispose of effects.splice(0)) {
        try { dispose() } catch (error) { /* the test asserts the guarded behaviour, not a throw */ }
      }
    },
    setSessions(fn) { inventory.sessions = fn() },
    setTrashEntries(fn) { trash.entries = fn() },
    setTrashResponse(fn) { trashResponse = fn },
    setTrashSummary(fn) { inventory.trash = fn() },
    setDeferredSummary(fn) { inventory.deferred = fn() },
    setWorkspaces(fn) { inventory.workspaces = fn() },
    /** 0.6.0 capability flags (SPEC §4.1 `inventory.capabilities`). */
    setCapabilities(value) { inventory.capabilities = value },
    setUsageResponse(fn) { usageResponse = fn },
    setOpenResponse(fn) { openResponse = fn },
    setMeasureResponse(fn) { measureResponse = fn },
    setAudit(fn) { inventory.audit = fn() },
    /** Next settings.set envelope (e.g. one carrying warnings); `null` restores the echo behaviour. */
    setSettingsSetResponse(fn) { settingsSetResponse = fn },
    settingsValues() { return settingsValues },
  }
}

/** The simplest valid review plan: one session, no blockers, trash mode. */
function cleanPlan(mode) {
  return {
    planId: 'plan-' + mode,
    createdAt: 1,
    expiresAt: 4102444800000,
    mode,
    allowPermanentDeletion: true,
    targets: [{ kind: 'session', id: 'session-a', title: '重构登录流程', path: null }],
    items: [{ kind: 'session', id: 'session-a', workspaceId: null, title: null, path: '/tmp/x', bytes: 2048, files: 3, parentSessionId: null, isDescendant: false }],
    totals: { workspaces: 0, sessions: 1, files: 3, dirs: 0, bytes: 2048 },
    warnings: [],
    blockers: [],
    confirmation: null,
  }
}

/** A plan whose targets/items mirror the request, like the real Host plan payload. */
function planEchoingTargets(body) {
  const targets = body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null }))
  const items = body.targets.map((target) => ({
    kind: target.kind === 'workspace' ? 'workspace-dir' : 'session',
    id: target.id,
    workspaceId: null,
    title: null,
    path: '/tmp/' + target.id,
    bytes: 10,
    files: 1,
    dirs: 0,
    parentSessionId: null,
    isDescendant: false,
    truncated: false,
  }))
  return Object.assign(cleanPlan(body.mode), {
    targets,
    items,
    totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length * 10 },
  })
}

/** Load a fresh copy of client.js with its own module-loader capture. */
async function loadClient() {
  let loaded = null
  globalThis.window = {
    __ModuleLoader__: { load(entry) { loaded = entry } },
    addEventListener() { },
    removeEventListener() { },
  }
  delete globalThis.document
  // Cache-bust so each test file run gets a pristine module instance and its own registrations.
  await import(new URL('../client.js?test=' + Math.random(), import.meta.url))
  assert.ok(loaded, 'client.js must register itself with window.__ModuleLoader__')
  // Record the hook call order per render so the P0 hook-order regression can be asserted even
  // though this shim never renders React itself.
  const hookCalls = []
  const recordHook = (name) => { hookCalls.push(name) }
  const ReactStub = new Proxy({}, {
    get(_target, key) {
      if (key === 'createElement') return (type, props, ...children) => ({ type, props: props || {}, children })
      if (key === 'Fragment') return 'Fragment'
      if (key === 'useId') return () => { recordHook('useId'); return ':r-cleanup:' }
      if (key === 'useState') return (initial) => { recordHook('useState'); return [typeof initial === 'function' ? initial() : initial, () => { }] }
      if (key === 'useRef') return (initial) => { recordHook('useRef'); return { current: initial } }
      if (key === 'useEffect') return () => { recordHook('useEffect') }
      if (key === 'useMemo') return (factory) => { recordHook('useMemo'); return factory() }
      if (key === 'useCallback') return (callback) => { recordHook('useCallback'); return callback }
      if (key === 'useSyncExternalStore') return (_subscribe, getSnapshot) => { recordHook('useSyncExternalStore'); return getSnapshot() }
      return undefined
    },
  })
  const mod = loaded.factory((id) => {
    if (id === 'react') return ReactStub
    throw new Error('client.js must only require react, got ' + id)
  })
  return {
    mod,
    loaded,
    hookCalls,
    resetHooks() { hookCalls.length = 0 },
  }
}

/** Wait until predicate holds, or fail with the last snapshot for debugging. */
async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('timed out waiting for ' + label)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Capture the dialog's auto-dismiss dwell timer instead of waiting 3.2s. Only timers scheduled with
 * a delay of at least 3s are captured (that is the dwell timer); everything else keeps running.
 * @returns {{ armed: Function, fire: Function, restore: Function }}
 */
function spyDoneTimer() {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const timers = []
  globalThis.setTimeout = function (callback, delay) {
    if (typeof delay === 'number' && delay >= 3000) {
      const handle = { callback: callback, cancelled: false, delay: delay }
      timers.push(handle)
      return handle
    }
    return realSetTimeout.apply(globalThis, arguments)
  }
  globalThis.clearTimeout = function (handle) {
    if (handle && typeof handle === 'object' && typeof handle.callback === 'function') {
      handle.cancelled = true
      return
    }
    return realClearTimeout.apply(globalThis, arguments)
  }
  return {
    armed: function () {
      return timers.filter(function (timer) { return timer.cancelled !== true })
    },
    fire: function () {
      const timer = this.armed()[0]
      if (timer) timer.callback()
    },
    /** Delays of the still-armed dwell timers (0.6.3 asserts the 8s window). */
    delays: function () {
      return this.armed().map(function (timer) { return timer.delay })
    },
    restore: function () {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
}
/** The api object a slot registration injects into its component. */
const slotApi = (world, slot) => world.registrations.find((entry) => entry.options.name === slot).options.inject().api

// ---------------------------------------------------------------------------------------------
// Module contract, registrations, locale, menus
// ---------------------------------------------------------------------------------------------

test('module contract: id, inject list, and the four slot registrations', async () => {
  const world = createContext()
  const { mod, loaded } = await loadClient()
  assert.equal(loaded.id, 'dsh-cleanup')
  assert.deepEqual(mod.inject, ['slots', 'locale', 'contextMenus'])
  mod.apply(world.ctx)

  assert.deepEqual(world.injections, ['contextMenu.icon', 'shell.overlay', 'settings.section', 'sidebar.workspaces.header.action'])
  const icon = world.registrations.find((entry) => entry.options.name === 'contextMenu.icon')
  assert.equal(icon.options.key, 'cleanup.trash')
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  assert.equal(overlay.options.id, 'dsh-cleanup-dialog')
  assert.equal(overlay.options.order, 900)
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  assert.equal(section.options.id, 'cleanup')
  assert.equal(section.options.order, 85)
  assert.equal(section.options.locale, 'cleanup')
  assert.equal(typeof section.options.label, 'function', 'the settings nav label resolves per locale')
  const headerAction = world.registrations.find((entry) => entry.options.name === 'sidebar.workspaces.header.action')
  assert.equal(headerAction.options.id, 'dsh-cleanup-expand-all')
  assert.equal(headerAction.options.order, 100)
  assert.equal(headerAction.options.locale, 'cleanup')
  assert.equal(typeof headerAction.options.inject, 'function', 'the official sidebar action receives the shared expansion controller')
})

test('context menus: three danger actions, correct targets, malformed targets declined', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  assert.equal(world.menus.length, 3)
  const sessionMenu = world.menus.find((entry) => entry.target === 'session')
  const workspaceMenu = world.menus.find((entry) => entry.target === 'workspace' && entry.id === 'delete-workspace-dir')
  const clearMenu = world.menus.find((entry) => entry.target === 'workspace' && entry.id === 'clear-workspace-sessions')
  assert.ok(sessionMenu && workspaceMenu && clearMenu)
  assert.equal(sessionMenu.id, 'delete-session')
  assert.equal(workspaceMenu.id, 'delete-workspace-dir')
  assert.equal(clearMenu.order, 350, 'the clear row sorts above the folder deletion')
  assert.deepEqual(sessionMenu.resolve({ displayTitle: 'no id' }), [])
  assert.deepEqual(workspaceMenu.resolve({ path: '/tmp/x' }), [])
  assert.deepEqual(clearMenu.resolve({ path: '/tmp/x' }), [])
  const [sessionAction] = sessionMenu.resolve({ sessionId: 'session-a', displayTitle: '重构登录流程' })
  assert.equal(sessionAction.danger, true)
  assert.equal(sessionAction.separatorBefore, true)
  assert.deepEqual(sessionAction.icon, { key: 'cleanup.trash' })
  assert.equal(typeof sessionAction.label, 'string', 'MenuActionView.label is rendered as a string')
  const [workspaceAction] = workspaceMenu.resolve({ workspaceId: 'ws-a', path: '/tmp/proj-a', displayTitle: 'proj-a' })
  assert.equal(workspaceAction.danger, true)
  assert.equal(workspaceAction.separatorBefore, undefined, 'the clear row owns the one separator above both')
  const [clearAction] = clearMenu.resolve({ workspaceId: 'ws-a', displayTitle: 'proj-a' })
  assert.equal(clearAction.danger, true)
  assert.equal(clearAction.separatorBefore, true)
  assert.equal(typeof clearAction.run, 'function')
})

test('locale: cleanup namespace, zh/en key + param parity, plural variants, new codes', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  assert.equal(world.localeState.namespace, 'cleanup')
  const { zh, en } = world.localeState.dicts
  assert.ok(zh && en)
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(enKeys, zhKeys, 'zh/en key sets diverge')
  for (const key of zhKeys) {
    const zhParams = [...String(zh[key]).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort()
    const enParams = [...String(en[key]).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort()
    assert.deepEqual(enParams, zhParams, 'param sets diverge for ' + key)
  }
  for (const code of ['error.WORKSPACE_CONTAINS_WORKSPACE', 'warn.WORKSPACE_CONTAINS_WORKSPACE', 'warn.SESSION_NOT_DELETABLE', 'error.PLAN_EXPIRED', 'error.STATE_CHANGED']) {
    assert.ok(Object.prototype.hasOwnProperty.call(en, code), 'missing localized code ' + code)
  }
  for (const base of ['count.file', 'count.dir']) {
    for (const suffix of ['_one', '_other']) {
      assert.ok(Object.prototype.hasOwnProperty.call(en, base + suffix), 'missing plural key ' + base + suffix)
      assert.ok(Object.prototype.hasOwnProperty.call(zh, base + suffix), 'missing zh plural key ' + base + suffix)
    }
  }
  assert.equal(zh['count.file_one'], zh['count.file_other'], 'Chinese uses one form for both plural categories')
})

// ---------------------------------------------------------------------------------------------
// Review dialog state machine
// ---------------------------------------------------------------------------------------------

test('dialog: planning -> review, then a clean confirm deletes with the reviewed plan id', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: cleanPlan(body.mode) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [{ kind: 'session', id: 'session-a', status: 'deleted', error: null, movedTo: null, bytes: 10 }],
      totals: { trashed: 0, deleted: 1, failed: 0, bytes: 10 },
    },
  }))
  const api = slotApi(world, 'shell.overlay')
  assert.equal(api.dialogStore.getSnapshot().phase, 'idle')

  api.openDialog([{ kind: 'session', id: 'session-a', title: '重构登录流程' }])
  assert.equal(api.dialogStore.getSnapshot().phase, 'planning')
  assert.equal(api.dialogStore.getSnapshot().mode, 'permanent', 'a session-only review defaults to permanent deletion')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().mode, 'permanent')
  assert.equal(world.calls.find((call) => call.url.endsWith('cleanup.plan')).body.mode, 'permanent')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success')
  const deleteCall = world.calls.find((call) => call.url.endsWith('cleanup.delete'))
  assert.deepEqual(deleteCall.body, { planId: 'plan-permanent' })
  assert.equal(world.calls.some((call) => call.url === 'session.refresh'), true, 'the session catalog is refreshed after a delete')
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1, 'success is reported with one toast')
  assert.match(successes[0].text, /已永久删除 1 项/)
  assert.equal(api.dialogStore.getSnapshot().result, null, 'no success description summary is kept')
  api.disposeDialog()
})

test('dialog: a blocked plan never issues a delete request', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((mode) => ({
    ok: true,
    plan: { ...cleanPlan(mode), blockers: [{ code: 'SESSION_LIVE', message: 'live', sessionId: 'session-a', workspaceId: null }] },
  }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'x' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await sleep(30)
  assert.equal(world.calls.some((call) => call.url.endsWith('cleanup.delete')), false)
  assert.equal(api.dialogStore.getSnapshot().phase, 'review')
  api.disposeDialog()
})

test('dialog: a failed delete offers a retry that re-plans instead of replaying the consumed plan', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeleteResponse(() => ({ ok: false, error: { code: 'STATE_CHANGED', message: 'changed' } }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'x' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase')
  assert.equal(api.dialogStore.getSnapshot().error.code, 'STATE_CHANGED')
  const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  api.retryDialog()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 're-planned review')
  const planCallsAfter = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  assert.equal(planCallsAfter, planCallsBefore + 1, 'retry must create a fresh plan')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 1, 'retry must not resend delete')
  api.disposeDialog()
})

test('dialog: changing the mode re-plans with the new mode and keeps the targets', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'x' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setDialogMode('permanent')
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && calls.at(-1).body.mode === 'permanent'
  }, 're-plan with permanent mode')
  const lastPlan = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.deepEqual(lastPlan.body.targets, [{ kind: 'session', id: 'session-a' }])
  api.disposeDialog()
})

test('dialog: the force toggle re-plans with force and a selection change clears it', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    const plan = planEchoingTargets(body)
    if (body.force === true) {
      return { ok: true, plan: { ...plan, force: true, blockers: [], warnings: [] } }
    }
    return {
      ok: true,
      plan: {
        ...plan,
        blockers: body.targets.map((target) => ({ code: 'SESSION_LIVE', message: 'live', sessionId: target.id, workspaceId: null })),
        warnings: [],
      },
    }
  })
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([
    { kind: 'session', id: 'session-a', title: 'A' },
    { kind: 'session', id: 'session-b', title: 'B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().force, false, 'force deletion starts off')

  api.setDialogForce(true)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.at(-1)?.body.force === true
      && api.dialogStore.getSnapshot().force === true
      && api.dialogStore.getSnapshot().refreshing !== true
  }, 'force re-plan')
  assert.equal(api.dialogStore.getSnapshot().plan.force, true, 'the plan carries the reviewed force flag')

  api.setDialogSelection('session:session-b', false)
  assert.equal(api.dialogStore.getSnapshot().force, false, 'changing the reviewed session set clears force')
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.at(-1)?.body.targets.length === 1
      && calls.at(-1)?.body.force === undefined
      && api.dialogStore.getSnapshot().refreshing !== true
  }, 'selection re-plan without force')
  api.disposeDialog()
})

/** Depth-first search for the first element a predicate accepts. */
function findElement(node, predicate) {
  if (!node) return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate)
      if (hit) return hit
    }
    return null
  }
  if (typeof node !== 'object') return null
  if (predicate(node)) return node
  return findElement(node.children, predicate)
}

test('dialog: the settings page hosts the review dialog in place, keeping the settings sheet open', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = section.options.inject().api
  let closed = 0
  const page = section.component({ api, t: api.t, close: () => { closed += 1 } })
  const inline = findElement(page, (element) => element && element.props && element.props.surface === 'settings')
  assert.ok(inline, 'the settings page renders the review dialog itself, inside the sheet')

  api.openDialog([{ kind: 'session', id: 'session-a', title: '重构登录流程' }], { surface: 'settings' })
  assert.equal(api.dialogStore.getSnapshot().surface, 'settings')
  assert.equal(closed, 0, 'opening the dialog must not dismiss the settings sheet')
  assert.ok(inline.type(inline.props), 'the sheet-hosted dialog renders while it is open')
  assert.equal(overlay.component({ api, t: api.t }), null, 'shell.overlay stands down for a sheet-hosted dialog')

  // The context-menu path keeps the overlay surface, and only the overlay entry renders it.
  api.openDialog([{ kind: 'session', id: 'session-a', title: '重构登录流程' }])
  assert.equal(api.dialogStore.getSnapshot().surface, 'overlay')
  assert.ok(overlay.component({ api, t: api.t }), 'a menu-opened dialog still renders in shell.overlay')
  assert.equal(inline.type(inline.props), null, 'the sheet-hosted copy stands down for an overlay dialog')
  api.disposeDialog()
})

/** Depth-first collection of every element a predicate accepts. */
function findAll(node, predicate, found) {
  const hits = found || []
  if (!node) return hits
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, hits)
    return hits
  }
  if (typeof node !== 'object') return hits
  if (predicate(node)) hits.push(node)
  findAll(node.children, predicate, hits)
  return hits
}

/** Elements whose className starts with the given token (rows carry modifier classes). */
function elementsByClass(tree, token) {
  return findAll(tree, (element) => {
    const className = element && element.props && element.props.className
    if (typeof className !== 'string') return false
    return className === token || className.indexOf(token + ' ') === 0
  })
}

/**
 * Evaluate function components so the tree reaches real DOM elements. The stub React never re-renders,
 * so a single pass is enough to assert what one mount produces.
 */
function renderDeep(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(renderDeep)
  if (typeof node.type === 'function') {
    // The stub createElement keeps children beside `props`; React itself puts them inside it.
    const props = Object.assign({}, node.props)
    if (node.children !== undefined) props.children = node.children.length === 1 ? node.children[0] : node.children
    return renderDeep(node.type(props))
  }
  return { type: node.type, props: node.props, children: renderDeep(node.children) }
}

/** Concatenated text of a rendered tree (for asserting badge/label copy). */
function collectText(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node !== 'object') return ''
  return collectText(node.children)
}

test('dialog: the review groups subagent logs under their own Session instead of listing them flat', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((mode) => ({
    ok: true,
    plan: {
      ...cleanPlan(mode),
      targets: [
        { kind: 'session', id: 'session-a', title: '会话 A', path: null },
        { kind: 'session', id: 'session-b', title: '会话 B', path: null },
      ],
      items: [
        { kind: 'session', id: 'session-a', workspaceId: null, title: '会话 A', path: '/tmp/a', bytes: 100, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
        { kind: 'session', id: 'child-1', workspaceId: null, title: '子会话 1', path: '/tmp/c1', bytes: 10, files: 1, dirs: 0, parentSessionId: 'session-a', isDescendant: true },
        { kind: 'session', id: 'child-2', workspaceId: null, title: '子会话 2', path: '/tmp/c2', bytes: 10, files: 1, dirs: 0, parentSessionId: 'child-1', isDescendant: true },
        { kind: 'session', id: 'session-b', workspaceId: null, title: '会话 B', path: '/tmp/b', bytes: 100, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
      ],
      totals: { workspaces: 0, sessions: 4, files: 4, dirs: 0, bytes: 220 },
    },
  }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'session', id: 'session-a', title: '会话 A' },
    { kind: 'session', id: 'session-b', title: '会话 B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const tree = overlay.component({ api, t: api.t })
  const rows = elementsByClass(tree, 'dsh-cleanup-target')
  assert.equal(rows.length, 2, 'one row per reviewed target, not one per plan item')
  const groups = elementsByClass(tree, 'dsh-cleanup-target-children')
  assert.equal(groups.length, 1, 'only the Session with subagent logs gets a collapsible group')
  const toggles = elementsByClass(tree, 'dsh-cleanup-target-more')
  assert.equal(toggles.length, 1)
  assert.equal(toggles[0].props['aria-expanded'], 'false', 'the subagent list starts collapsed')
  // Collapsed means the child rows are not rendered at all until the user asks for them.
  assert.equal(findAll(tree, (element) => element && element.props && element.props.title === '/tmp/c1').length, 0)
  api.disposeDialog()
})

test('dialog: un-checking a reviewed target re-plans without it, and the last row cannot be removed', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([
    { kind: 'session', id: 'session-a', title: '会话 A' },
    { kind: 'session', id: 'session-b', title: '会话 B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a', 'session:session-b'])

  api.setDialogSelection('session:session-b', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && calls.at(-1).body.targets.length === 1 && api.dialogStore.getSnapshot().refreshing !== true
  }, 're-plan without the un-checked row')
  assert.deepEqual(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1).body.targets, [{ kind: 'session', id: 'session-a' }])
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a'])

  // Un-checking the last row is allowed: the review keeps the row, drops the plan and disables the
  // destructive button instead of sending a target set the Host would reject.
  const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  api.setDialogSelection('session:session-a', false)
  // 0.6.3 D: the selection updates immediately, the plan is dropped after the debounce window.
  await waitFor(() => api.dialogStore.getSnapshot().plan === null, 'empty selection drops the plan')
  const cleared = api.dialogStore.getSnapshot()
  assert.deepEqual(cleared.selection, [])
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, planCallsBefore, 'an empty selection is never planned')

  // Re-checking one row produces a fresh plan again.
  api.setDialogSelection('session:session-a', true)
  await waitFor(() => api.dialogStore.getSnapshot().plan !== null, 'plan after re-check')
  api.disposeDialog()
})

test('dialog: the selection can be widened again and the subagent switch reaches the plan', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'shell.overlay')
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  api.openDialog([
    { kind: 'session', id: 'session-a', title: '会话 A' },
    { kind: 'session', id: 'session-b', title: '会话 B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setDialogSelection('session:session-a', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && calls.at(-1).body.targets.length === 1 && api.dialogStore.getSnapshot().refreshing !== true
  }, 'narrowed plan')
  api.selectAllDialogTargets()
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 3 && calls.at(-1).body.targets.length === 2 && api.dialogStore.getSnapshot().refreshing !== true
  }, 'widened plan')
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a', 'session:session-b'])

  api.setIncludeDescendants(false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 4 && calls.at(-1).body.includeDescendants === false
  }, 'plan without descendants')
  assert.equal(api.dialogStore.getSnapshot().includeDescendants, false)
  api.disposeDialog()
})

test('dialog: a single reviewed target still gets its checkbox, checked by default', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: '会话 A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const tree = overlay.component({ api, t: api.t })
  const rows = elementsByClass(tree, 'dsh-cleanup-target')
  assert.equal(rows.length, 1)
  const boxes = findAll(rows[0], (element) => element && element.type === 'input' && element.props && element.props.type === 'checkbox')
  assert.equal(boxes.length, 1, 'a lone target is still selectable')
  assert.equal(boxes[0].props.checked, true, 'the review starts with everything checked')
  api.disposeDialog()
})

test('dialog: invert flips every row and select-all restores them', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'shell.overlay')
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  api.openDialog([
    { kind: 'session', id: 'session-a', title: '会话 A' },
    { kind: 'session', id: 'session-b', title: '会话 B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')

  api.invertDialogTargetSelection()
  assert.deepEqual(api.dialogStore.getSnapshot().selection, [], 'inverting a full selection clears it')
  await waitFor(() => api.dialogStore.getSnapshot().plan === null, 'the inverted-away plan is dropped')

  api.invertDialogTargetSelection()
  await waitFor(() => api.dialogStore.getSnapshot().plan !== null, 'inverting back plans again')
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a', 'session:session-b'])

  api.setDialogSelection('session:session-a', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true, 'narrowed plan')
  const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  api.selectAllDialogTargets()
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length === planCallsBefore + 1 && calls.at(-1).body.targets.length === 2
  }, 'select-all restores every row')
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a', 'session:session-b'])
  api.disposeDialog()
})

test('dialog: un-checking a subagent row wins over descendant expansion', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    const items = [
      { kind: 'session', id: 'session-a', workspaceId: null, title: 'A', path: '/tmp/a', bytes: 100, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
    ]
    // The Host expands a checked Session into its subagent closure.
    if (body.includeDescendants === true) {
      items.push({ kind: 'session', id: 'session-b', workspaceId: null, title: 'B', path: '/tmp/b', bytes: 10, files: 1, dirs: 0, parentSessionId: 'session-a', isDescendant: true })
    }
    return {
      ok: true,
      plan: {
        ...cleanPlan(body.mode),
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items,
        totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: 110 },
      },
    }
  })
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([
    { kind: 'session', id: 'session-a', title: 'A' },
    { kind: 'session', id: 'session-b', title: 'B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')

  // Un-checking B must not let A's descendant closure delete it anyway.
  api.setDialogSelection('session:session-b', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 3 && api.dialogStore.getSnapshot().refreshing !== true
  }, 're-plan without descendants')

  const lastPlan = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.equal(lastPlan.body.includeDescendants, false, 'the checkbox wins over descendant expansion')
  assert.deepEqual(lastPlan.body.targets, [{ kind: 'session', id: 'session-a' }])
  const settled = api.dialogStore.getSnapshot()
  assert.equal(settled.includeDescendants, false)
  const itemIds = settled.plan.items.map((item) => item.id)
  assert.equal(itemIds.includes('session-b'), false, 'the un-checked row is not planned at all')
  assert.equal(settled.descendantsAutoOff, true, 'the forced-off switch is explained instead of silently flipping')
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const reviewText = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(reviewText, /已自动关闭/, 'the switch-off reason is visible next to the switch')
  api.disposeDialog()
})


test('dialog: widening a permanent selection falls back to trash instead of a plan the Host must refuse', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'workspace', id: 'ws-a', title: 'A', path: '/tmp/a' },
    { kind: 'workspace', id: 'ws-b', title: 'B', path: '/tmp/b' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'initial review')

  // Narrow to one folder so permanent becomes available, switch, then re-check the second row.
  api.setDialogSelection('workspace:ws-b', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 1, 'narrowed review')
  api.setDialogMode('permanent')
  await waitFor(() => api.dialogStore.getSnapshot().mode === 'permanent' && api.dialogStore.getSnapshot().refreshing !== true, 'permanent review')
  api.setDialogSelection('workspace:ws-b', true)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 2, 'widened review')

  const settled = api.dialogStore.getSnapshot()
  assert.equal(settled.mode, 'trash', 'the review falls back to trash instead of planning a permanent multi-folder deletion')
  assert.equal(settled.modeNotice, true, 'the fallback is explained')
  assert.equal(settled.failureStage, null, 'the fallback does not dead-end in failed')
  const lastPlan = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.equal(lastPlan.body.mode, 'trash')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /已自动改为移入回收站/)
  api.disposeDialog()
})

test('dialog: a re-checked row shows a pending state while the plan is in flight', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let delayMs = 0
  world.setPlanResponse(async (body) => {
    if (delayMs > 0) {
      const wait = delayMs
      delayMs = 0
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
    return { ok: true, plan: planEchoingTargets(body) }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'workspace', id: 'ws-a', title: 'A', path: '/tmp/a' },
    { kind: 'workspace', id: 'ws-b', title: 'B', path: '/tmp/b' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'initial review')
  api.setDialogSelection('workspace:ws-b', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 1, 'narrowed review')

  // The next plan response is slow: the re-checked row has no item yet while the request is open.
  delayMs = 400
  api.setDialogSelection('workspace:ws-b', true)
  await new Promise((resolve) => setTimeout(resolve, 80))
  const mid = api.dialogStore.getSnapshot()
  assert.equal(mid.refreshing, true, 'the test is observing the in-flight window')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /重新规划中/, 'a checked row without an item yet is rendered as pending')
  assert.doesNotMatch(text, /已取消选择/, 'the pending row must not claim the user un-checked it')
  assert.match(text, /正在重新计算复核结果/, 'the totals are withheld while the plan is stale')

  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 2, 'widened review settles')
  api.disposeDialog()
})

test('dialog: a plan that still contains an un-checked target fails closed without deleting', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  // The Host's folder sweep keeps bringing the un-checked Session back, even without descendants.
  world.setPlanResponse((body) => {
    const items = [
      { kind: 'workspace-dir', id: 'ws-a', workspaceId: null, title: 'A', path: '/tmp/a', bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
      { kind: 'session', id: 'session-a', workspaceId: 'ws-a', title: null, path: '/tmp/session-a', bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
    ]
    return {
      ok: true,
      plan: Object.assign(cleanPlan(body.mode), {
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items,
        totals: { workspaces: 1, sessions: 1, files: 2, dirs: 0, bytes: 2 },
      }),
    }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'workspace', id: 'ws-a', title: 'A', path: '/tmp/a' },
    { kind: 'session', id: 'session-a', title: '会话 A' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'initial review')
  api.setDialogSelection('session:session-a', false)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase')
  const settled = api.dialogStore.getSnapshot()
  assert.equal(settled.failureStage, 'plan')
  assert.equal(settled.error.code, 'UNCHECKED_TARGET_LEAK')
  assert.equal(settled.descendantsAutoOff, true, 'descendant expansion was dropped before refusing')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 0, 'the un-checked target is never deleted')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /已取消勾选的目标仍会被删除/)
  api.disposeDialog()
})

test('dialog: scheduling refuses a plan without targets instead of queueing un-checked rows', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({
    ok: true,
    plan: Object.assign(cleanPlan(body.mode), {
      targets: [],
      blockers: [{ code: 'SESSION_LIVE', message: 'live', sessionId: 'session-a', workspaceId: null }],
    }),
  }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: '会话 A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.deferPlan()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase')
  const settled = api.dialogStore.getSnapshot()
  assert.equal(settled.failureStage, 'defer')
  assert.deepEqual(settled.error, { transport: 'badResponse' })
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.defer')).length, 0, 'nothing is queued without reviewed targets')
  api.disposeDialog()
})

// ---------------------------------------------------------------------------------------------
// Clear workspace sessions
// ---------------------------------------------------------------------------------------------

/** Rows the candidates endpoint answers with, oldest first. */
function candidateRows(count, overrides) {
  const rows = []
  for (let index = 0; index < count; index += 1) {
    rows.push(Object.assign({ id: 'session-' + index, cwd: '/tmp/proj-' + index, deletable: true }, overrides || {}))
  }
  return rows
}

/** The workspace context-menu action that starts a clear. */
function clearMenuAction(world) {
  const menu = world.menus.find((entry) => entry.target === 'workspace' && entry.id === 'clear-workspace-sessions')
  return menu.resolve({ workspaceId: 'ws-a', displayTitle: 'proj-a' })[0]
}

test('workspace clear: the menu action pre-flights the workspace and reviews every Session', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: candidateRows(3),
    total: 3,
    truncated: false,
    totals: { count: 3, bytes: 0 },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.targets.length, 3)
  assert.equal(state.clear.total, 3)
  assert.equal(state.clear.deletable, 3)
  const preflight = world.calls.find((call) => call.url.endsWith('cleanup.candidates'))
  assert.deepEqual(preflight.body.filters.workspaceId, 'ws-a', 'the pre-flight is scoped to the workspace')
  assert.equal(preflight.body.filters.requireDeletable, false, 'in-use sessions are counted, not filtered away silently')

  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success')
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1, 'success is reported with one toast')
  assert.match(successes[0].text, /已移入回收站 1 项/)
  assert.equal(api.dialogStore.getSnapshot().result, null, 'a clear result comes from the folded batches')
  api.disposeDialog()
})

test('workspace clear: an all-in-use workspace explains itself in the dialog, not a toast', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: candidateRows(2, { deletable: false }),
    total: 2,
    truncated: false,
    totals: { count: 2, bytes: 0 },
  }))
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.clear.stop.code, 'empty')
  assert.equal(state.clear.total, 2)
  assert.equal(state.clear.skipped, 2)
  assert.equal(world.notices.length, 0, 'the dialog carries the explanation, not a toast')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /没有可清理的会话/)
  assert.match(text, /2 条会话正在本次启动中打开或运行/)
  api.disposeDialog()
})

test('workspace clear: a failed pre-flight keeps the dialog open and stays retryable', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => { throw new Error('candidates unavailable') })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase')
  const state = api.dialogStore.getSnapshot()
  assert.notEqual(state.clear, null, 'the clear context survives the failed pre-flight')
  assert.equal(world.notices.length, 0, 'a failed pre-flight is shown in the dialog, not a toast')

  const callsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.candidates')).length
  api.retryDialog()
  await waitFor(() => world.calls.filter((call) => call.url.endsWith('cleanup.candidates')).length > callsBefore, 'retry re-runs the pre-flight')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'still failed')
  api.disposeDialog()
})

test('workspace clear: more sessions than one plan holds are cleared in plan-sized batches', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let page = 0
  world.setCandidatesResponse(() => {
    page += 1
    // The first page is the whole workspace; after the batches run the workspace is empty.
    if (page === 1) return { ok: true, candidates: candidateRows(130), total: 130, truncated: false, totals: { count: 130, bytes: 0 } }
    return { ok: true, candidates: [], total: 0, truncated: false, totals: { count: 0, bytes: 0 } }
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().targets.length, 64, 'the review covers the first plan-sized batch')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
  const plans = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).map((call) => call.body.targets.length)
  assert.deepEqual(plans, [64, 64, 2], 'the workspace is walked in plan-sized batches')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 3)
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已移入回收站 3 项/)
  api.disposeDialog()
})

test('workspace clear: the review lists a checkbox per Session and honours un-checked rows', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let page = 0
  world.setCandidatesResponse(() => {
    page += 1
    // The first page is cut short, so the walk refills after the batch drains.
    if (page === 1) return { ok: true, candidates: candidateRows(3), total: 3, truncated: true, totals: { count: 3, bytes: 0 } }
    // Only the Session the user un-checked is still on disk after the batch ran.
    return { ok: true, candidates: [{ id: 'session-1', cwd: '/tmp/proj-1', deletable: true }], total: 1, truncated: false, totals: { count: 1, bytes: 0 } }
  })
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().targets.length, 3)

  const tree = overlay.component({ api, t: api.t })
  const boxes = findAll(tree, (element) => element && element.type === 'input' && element.props
    && element.props.type === 'checkbox' && element.props.className === 'dsh-cleanup-target-check')
  assert.equal(boxes.length, 3, 'a clear review is selectable row by row')
  assert.equal(boxes.every((box) => box.props.checked === true), true, 'the pre-flight batch starts fully checked')

  api.setDialogSelection('session:session-1', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && calls.at(-1).body.targets.length === 2 && api.dialogStore.getSnapshot().refreshing !== true
  }, 're-plan without the un-checked row')
  assert.deepEqual(api.dialogStore.getSnapshot().clear.excluded, { 'session:session-1': true })

  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
  const plannedIds = []
  // The first plan covers the whole pre-flight batch (it ran before the row was un-checked).
  const planCalls = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).slice(1)
  for (const call of planCalls) for (const target of call.body.targets) plannedIds.push(target.id)
  assert.equal(plannedIds.includes('session-1'), false, 'an un-checked row never reappears in a later batch')
  assert.equal(plannedIds.length, 2, 'only the two checked rows are planned')
  assert.equal(planCalls.length, 1, 'the refilled page yields nothing new to delete')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 1)
  assert.equal(api.dialogStore.getSnapshot().clear.done.count, 1)
  api.disposeDialog()
})

test('workspace clear: un-checking every row keeps the Session list on screen', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(3), total: 3, truncated: false, totals: { count: 3, bytes: 0 } }))
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')

  for (const id of ['session-0', 'session-1', 'session-2']) {
    api.setDialogSelection('session:' + id, false)
    await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true, 're-plan after ' + id)
  }
  assert.deepEqual(api.dialogStore.getSnapshot().selection, [])
  assert.equal(api.dialogStore.getSnapshot().plan, null)

  // The rows stay put: an empty selection dims them instead of collapsing the list.
  const tree = overlay.component({ api, t: api.t })
  assert.equal(elementsByClass(tree, 'dsh-cleanup-target').length, 3, 'every row is still rendered')
  const boxes = findAll(tree, (element) => element && element.type === 'input' && element.props
    && element.props.type === 'checkbox' && element.props.className === 'dsh-cleanup-target-check')
  assert.equal(boxes.length, 3, 'every row keeps its checkbox')
  assert.equal(boxes.every((box) => box.props.checked === false), true)
  assert.equal(elementsByClass(tree, 'dsh-cleanup-select-required').length, 1, 'the review asks for a selection')
  api.disposeDialog()
})

test('settings: the Sessions tab collapses subagent logs under their parent', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [
    { id: 'root', workspaceId: null, cwd: '/proj', createdAt: 2000, eventCount: 2, sizeBytes: 100, origin: null, parentSessionId: null, live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
    { id: 'child', workspaceId: null, cwd: '/proj', createdAt: 1000, eventCount: 1, sizeBytes: 10, origin: 'subagent', parentSessionId: 'root', live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
  ])
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  // The mounted page builds its own store; hand it the one this test already loaded.
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  const tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 1, 'only the parent row renders until expanded')
  const toggles = elementsByClass(tree, 'dsh-cleanup-target-more')
  assert.equal(toggles.length, 1)
  assert.equal(toggles[0].props['aria-expanded'], 'false')
  assert.match(collectText(tree), /1 个子代理会话/)
  store.dispose()
})

test('settings: the Trash tab badges a subagent entry and names its parent', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setTrashEntries(() => [
    { id: 'e1', kind: 'session', title: 'child log', originalPath: '/tmp/child', movedAt: 1, bytes: 5, files: 1, dirs: 0, origin: 'subagent', parentSessionId: 'root-1', restorable: true, restorableCode: null },
  ])
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  const tree = renderDeep(section.component({ api, t: api.t }))
  const text = collectText(tree)
  assert.match(text, /子代理/, 'a subagent entry is badged')
  assert.match(text, /父会话/, 'the parent Session is named')
  const parentLine = findAll(tree, (element) => element && element.props && element.props.title === 'root-1')
  assert.equal(parentLine.length, 1, 'the short parent id keeps the full id reachable as a hover title')
  store.dispose()
})

test('settings: the rule-based preview labels rows by Session title, not by id', () => {
  // The preview list is rendered from a debounced candidates request, so this stays a structural
  // assertion: the row must render `title`, and the raw id may only appear as a hover title.
  assert.match(source, /middleEllipsis\(title, 46\)/, 'the wizard row must render the Session label')
  assert.doesNotMatch(source, /middleEllipsis\(candidate\.id, 46\)/, 'the wizard row must not render the raw id as its title')
})

test('workspace clear: a refill page with nothing deletable reports what is left', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let page = 0
  world.setCandidatesResponse(() => {
    page += 1
    if (page === 1) return { ok: true, candidates: candidateRows(1), total: 1, truncated: true, totals: { count: 1, bytes: 0 } }
    // The remaining row is in use in this app run: nothing deletable, but the workspace is not empty.
    return { ok: true, candidates: [{ id: 'session-9', cwd: '/tmp/p9', deletable: false }], total: 1, truncated: false, totals: { count: 1, bytes: 0 } }
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
  const settled = api.dialogStore.getSnapshot().clear
  assert.equal(settled.stop.code, 'blocked', 'an empty deletable page is not a finished workspace')
  assert.equal(settled.stop.remaining, 1)
  assert.equal(settled.skipped, 1, 'the in-use row is still counted')
  api.disposeDialog()
})

test('workspace clear: a failed refill is retried instead of closing the result', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let page = 0
  world.setCandidatesResponse(() => {
    page += 1
    if (page === 1) return { ok: true, candidates: candidateRows(1), total: 1, truncated: true, totals: { count: 1, bytes: 0 } }
    throw new Error('candidates unavailable')
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase', 5000)
  assert.equal(api.dialogStore.getSnapshot().clear.done.count, 1, 'the finished batch is not forgotten')

  const callsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.candidates')).length
  api.retryDialog()
  await waitFor(() => world.calls.filter((call) => call.url.endsWith('cleanup.candidates')).length > callsBefore, 'retry refills the walk')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'still failed')
  assert.equal(api.dialogStore.getSnapshot().clear.done.count, 1, 'retry keeps the folded totals')
  api.disposeDialog()
})

test('workspace clear: logs held by this app run offer the next-start route instead of a dead end', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: [
      { id: 'session-a', cwd: '/tmp/a', deletable: false, blockerCodes: ['SESSION_LIVE'] },
      { id: 'session-b', cwd: '/tmp/b', deletable: false, blockerCodes: ['SESSION_RUNNING'] },
    ],
    total: 2,
    truncated: false,
    totals: { count: 2, bytes: 0 },
  }))
  world.setPlanResponse((body) => ({
    ok: true,
    plan: {
      ...cleanPlan(body.mode),
      targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
      items: body.targets.map((target) => ({
        kind: 'session', id: target.id, workspaceId: null, title: null, path: '/tmp/' + target.id,
        bytes: 10, files: 1, dirs: 0, parentSessionId: null, isDescendant: false,
      })),
      totals: { workspaces: 0, sessions: body.targets.length, files: body.targets.length, dirs: 0, bytes: 20 },
      blockers: [{ code: 'SESSION_LIVE', message: 'live', sessionId: 'session-a', workspaceId: null }],
    },
  }))
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.targets.length, 2, 'the in-use logs are listed, not hidden')
  assert.equal(state.clear.deletable, 0)
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /安排下次启动删除/, 'the next-start route is offered')
  assert.doesNotMatch(text, /没有可清理的会话/)

  api.deferPlan()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'deferred', 'deferred phase')
  api.disposeDialog()
})

test('settings: the Sessions tab filters by workspace, ahead of the sort control', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [
    { id: 's-a', workspaceId: 'ws-a', cwd: '/a', createdAt: 2000, eventCount: 1, sizeBytes: 10, origin: null, parentSessionId: null, live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
    { id: 's-b', workspaceId: 'ws-b', cwd: '/b', createdAt: 1000, eventCount: 1, sizeBytes: 10, origin: null, parentSessionId: null, live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
  ])
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')

  const tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 2, 'every workspace by default')
  const toolbars = elementsByClass(tree, 'dsh-cleanup-toolbar')
  const fields = elementsByClass(toolbars[0], 'dsh-cleanup-toolbar-field')
  assert.match(collectText(fields[0]), /工作区/, 'the workspace filter comes first')
  // 0.6.3: the free-text search sits between the workspace filter and the sort control.
  assert.match(collectText(fields[1]), /搜索/, 'the search box follows the workspace filter')
  assert.match(collectText(fields[2]), /排序/)

  store.showMoreSessions()
  assert.ok(store.getSnapshot().sessionLimit > 300, 'the page grew before filtering')
  store.setSessionWorkspace('ws-a')
  assert.equal(store.getSnapshot().sessionLimit, 300, 'a narrower filter restarts paging')
  const narrowed = elementsByClass(renderDeep(section.component({ api, t: api.t })), 'dsh-cleanup-item')
  assert.equal(narrowed.length, 1, 'only the matching workspace remains')
  store.dispose()
})

test('settings: a subagent log follows its parent into a workspace and is not "ungrouped"', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [
    { id: 'root', workspaceId: 'ws-a', cwd: '/a', createdAt: 2000, eventCount: 1, sizeBytes: 10, origin: null, parentSessionId: null, live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
    // A subagent log carries no membership of its own, but belongs to its parent's workspace.
    { id: 'child', workspaceId: null, cwd: '/a', createdAt: 1000, eventCount: 1, sizeBytes: 5, origin: 'subagent', parentSessionId: 'root', live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
  ])
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')

  store.setSessionWorkspace('__ungrouped__')
  let tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 0, 'a subagent log is not ungrouped when its parent has a workspace')

  store.setSessionWorkspace('ws-a')
  tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 1, 'only the parent row renders')
  assert.equal(elementsByClass(tree, 'dsh-cleanup-target-more').length, 1, 'the child folds under its parent')
  store.dispose()
})


test('workspace clear: a log deleted as a descendant is not planned again by a later batch', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(65), total: 65, truncated: false, totals: { count: 65, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => {
    const items = body.targets.map((target) => ({ kind: 'session', id: target.id, workspaceId: null, title: null, path: '/tmp/' + target.id, bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false }))
    // The first batch expands session-0's subagent closure, which also deletes session-64 (queued next).
    if (body.targets.some((target) => target.id === 'session-0') && body.includeDescendants === true) {
      items.push({ kind: 'session', id: 'session-64', workspaceId: null, title: null, path: '/tmp/session-64', bytes: 1, files: 1, dirs: 0, parentSessionId: 'session-0', isDescendant: true })
    }
    lastPlan = Object.assign(cleanPlan(body.mode), {
      targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
      items,
      totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length },
    })
    return { ok: true, plan: lastPlan }
  })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().targets.length, 64)
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, 1, 'the queued duplicate is pruned instead of planned again')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 1)
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已移入回收站 65 项/)
  api.disposeDialog()
})

test('workspace clear: an UNKNOWN_SESSION plan failure rebuilds the queue and continues', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let candidateCalls = 0
  world.setCandidatesResponse(() => {
    candidateCalls += 1
    if (candidateCalls === 1) return { ok: true, candidates: candidateRows(66), total: 66, truncated: false, totals: { count: 66, bytes: 0 } }
    // The second batch's target vanished between batches; only session-65 is still on disk.
    return { ok: true, candidates: [{ id: 'session-65', cwd: '/tmp/proj-65', deletable: true }], total: 1, truncated: false, totals: { count: 1, bytes: 0 } }
  })
  const plans = []
  let planCalls = 0
  world.setPlanResponse((body) => {
    planCalls += 1
    // The review plan is call 1; the first walk batch's plan (call 2) names a vanished target.
    if (planCalls === 2) return { ok: false, error: { code: 'UNKNOWN_SESSION', message: 'Unknown session "session-64".' } }
    const plan = planEchoingTargets(body)
    plans.push(plan)
    return { ok: true, plan }
  })
  world.setDeleteResponse(() => {
    const plan = plans.shift()
    return {
      ok: true,
      result: {
        items: plan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'deleted', error: null, movedTo: null, bytes: item.bytes })),
        totals: { trashed: 0, deleted: plan.items.length, failed: 0, bytes: plan.items.length },
      },
    }
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().targets.length, 64)
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
  assert.equal(candidateCalls, 2, 'the queue is rebuilt from fresh candidates')
  assert.equal(planCalls, 3)
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已永久删除 65 项/)
  api.disposeDialog()
})

test('workspace clear: an UNKNOWN_SESSION recovery is bounded and stays retryable', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let candidateCalls = 0
  world.setCandidatesResponse(() => {
    candidateCalls += 1
    return { ok: true, candidates: candidateRows(66), total: 66, truncated: false, totals: { count: 66, bytes: 0 } }
  })
  const plans = []
  let planCalls = 0
  world.setPlanResponse((body) => {
    planCalls += 1
    if (planCalls === 1) { const plan = planEchoingTargets(body); plans.push(plan); return { ok: true, plan } }
    return { ok: false, error: { code: 'UNKNOWN_SESSION', message: 'Unknown session "session-64".' } }
  })
  world.setDeleteResponse(() => {
    const plan = plans.shift()
    return {
      ok: true,
      result: {
        items: plan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'deleted', error: null, movedTo: null, bytes: item.bytes })),
        totals: { trashed: 0, deleted: plan.items.length, failed: 0, bytes: plan.items.length },
      },
    }
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase', 5000)
  let settled = api.dialogStore.getSnapshot()
  assert.equal(settled.failureStage, 'plan')
  assert.equal(settled.clear.resyncs, 2, 'the recovery is bounded')
  assert.equal(candidateCalls, 3, 'one pre-flight plus two rebuilds')
  assert.equal(planCalls, 4)
  // An explicit retry gets a fresh recovery budget: it rebuilds again, then fails bounded again.
  const plansBeforeRetry = planCalls
  api.retryDialog()
  await waitFor(() => planCalls > plansBeforeRetry + 2 && api.dialogStore.getSnapshot().phase === 'failed', 'retry rebuilds then fails bounded')
  settled = api.dialogStore.getSnapshot()
  assert.equal(settled.failureStage, 'plan')
  assert.equal(settled.clear.resyncs, 2, 'the retried walk is bounded again')
  assert.ok(candidateCalls > 3, 'the explicit retry attempts fresh rebuilds')
  api.disposeDialog()
})

test('workspace clear: a partial clear keeps the skipped-row summary on screen', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: candidateRows(3).concat([
      { id: 'live-1', cwd: '/tmp/live-1', deletable: false, blockerCodes: ['SESSION_LIVE'] },
      { id: 'live-2', cwd: '/tmp/live-2', deletable: false, blockerCodes: ['SESSION_LIVE'] },
    ]),
    total: 5,
    truncated: false,
    totals: { count: 5, bytes: 0 },
  }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().clear.skipped, 2, 'in-use rows are counted once')
  const timer = spyDoneTimer()
  try {
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    assert.equal(timer.armed().length, 0, 'a partial clear does not arm the auto-dismiss timer')
    assert.equal(api.dialogStore.getSnapshot().phase, 'done', 'a partial clear keeps its summary on screen')
  } finally {
    timer.restore()
  }
  api.disposeDialog()
})

test('workspace clear: the review note says how many logs the batch really covers', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(1), total: 1, truncated: false, totals: { count: 1, bytes: 0 } }))
  world.setPlanResponse((body) => {
    const items = [
      { kind: 'session', id: 'session-0', workspaceId: null, title: null, path: '/tmp/session-0', bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
      { kind: 'session', id: 'child-1', workspaceId: null, title: null, path: '/tmp/child-1', bytes: 1, files: 1, dirs: 0, parentSessionId: 'session-0', isDescendant: true },
    ]
    return {
      ok: true,
      plan: Object.assign(cleanPlan(body.mode), {
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items,
        totals: { workspaces: 0, sessions: 2, files: 2, dirs: 0, bytes: 2 },
      }),
    }
  })
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /本次复核包含 2 条日志/, 'the note distinguishes root Sessions from the logs a plan deletes')
  api.disposeDialog()
})

test('settings: changing a Sessions filter drops selections hidden by it', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [
    { id: 's-a', workspaceId: 'ws-a', cwd: '/a', createdAt: 2000, eventCount: 1, sizeBytes: 10, origin: null, parentSessionId: null, live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
    { id: 's-b', workspaceId: 'ws-b', cwd: '/b', createdAt: 1000, eventCount: 1, sizeBytes: 10, origin: null, parentSessionId: null, live: false, running: false, archived: true, pinned: false, deletable: true, blockerCodes: [] },
  ])
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.toggleSessionSelect('s-b')
  assert.deepEqual(store.getSnapshot().selectedSessions, ['s-b'])
  store.setSessionWorkspace('ws-a')
  assert.deepEqual(store.getSnapshot().selectedSessions, [], 'a narrower workspace filter drops hidden selections')

  store.toggleSessionSelect('s-a')
  assert.deepEqual(store.getSnapshot().selectedSessions, ['s-a'])
  store.setSessionFilter('archived')
  assert.deepEqual(store.getSnapshot().selectedSessions, [], 'the archive filter drops hidden selections too')
  store.dispose()
})

// ---------------------------------------------------------------------------------------------
// Settings page store
// ---------------------------------------------------------------------------------------------

test('page store: inventory, measurement merge across reloads, sort/filter/limit persistence', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  let state = store.getSnapshot()
  assert.equal(state.inventory.sessions.length, 2)
  assert.equal(state.inventory.sessionListCap, 2000)

  await store.measure({ sessionIds: ['session-a'] })
  assert.equal(store.getSnapshot().measured.sessions['session-a'].bytes, 2048)
  await store.loadInventory()
  assert.equal(store.getSnapshot().measured.sessions['session-a'].bytes, 2048, 'measured sizes survive a reload')

  store.setTab('sessions')
  store.setSessionSort('oldest')
  store.setSessionFilter('archived')
  store.showMoreSessions()
  const expanded = store.getSnapshot().sessionLimit
  assert.ok(expanded > 300, 'showMoreSessions grows the page size')
  store.setTab('workspaces')
  store.setTab('sessions')
  state = store.getSnapshot()
  assert.equal(state.sessionSort, 'oldest')
  assert.equal(state.sessionFilter, 'archived')
  assert.equal(state.sessionLimit, expanded, 'the expanded page size survives a tab switch')

  store.toggleSessionSelect('session-a')
  assert.deepEqual(store.getSnapshot().selectedSessions, ['session-a'])
  store.toggleSessionSelect('session-a')
  assert.deepEqual(store.getSnapshot().selectedSessions, [])
  store.dispose()
})

test('page store: emptying the trash executes only the scope returned by the preview', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()

  const purgeCalls = () => world.calls.filter((call) => call.url.endsWith('cleanup.trash.purge.review')).map((call) => call.body)
  await store.requestPurgeAll()
  assert.equal(store.getSnapshot().confirmPurge, 'all')
  assert.equal(store.getSnapshot().purgeReview?.entries, 3)
  assert.deepEqual(purgeCalls(), [{ preview: true }])

  await store.requestPurgeAll()
  assert.equal(purgeCalls().length, 1, 'a double-click inside the cooldown must not purge')

  await sleep(860)
  await store.requestPurgeAll()
  assert.deepEqual(purgeCalls(), [{ preview: true }, { purgePlanId: 'reviewed-trash' }])
  store.dispose()
})

test('page store: a legacy Host with no purge review route receives no purge request', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()
  world.deferred.push({ promise: Promise.resolve({ status: 404 }) })
  await store.requestPurgeAll()
  const calls = world.calls.filter((call) => call.url.includes('cleanup.trash.purge'))
  assert.deepEqual(calls.map((call) => [call.url, call.body]), [['api/cleanup.trash.purge.review', { preview: true }]])
  assert.equal(store.getSnapshot().confirmPurge, null)
  assert.equal(store.getSnapshot().actionError?.transport, 'purgeReviewUnavailable')
  store.dispose()
})

test('page store: late trash preview cannot arm a new confirmation after leaving the tab', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  let reply
  world.deferred.push({ promise: new Promise((resolve) => { reply = resolve }) })
  const preview = store.requestPurgeAll()
  store.setTab('sessions')
  reply({ json: async () => ({ ok: true, purgePlanId: 'late', entries: 2, bytes: 30, expiresAt: Date.now() + 30_000 }) })
  await preview
  assert.equal(store.getSnapshot().confirmPurge, null)
  assert.equal(store.getSnapshot().purgeReview, null)
  assert.equal(store.getSnapshot().purgePreviewLoading, false)
  store.dispose()
})

test('page store: a partial purge exposes failures and retries its frozen plan', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()
  await store.requestPurgeAll()
  const failure = { id: 'entry-2', status: 'failed', code: 'IO_ERROR', message: 'could not remove file' }
  world.deferred.push({
    promise: Promise.resolve({
      json: async () => ({
    ok: true, purged: 1, bytes: 10, missing: 1, failed: 1, results: [failure], purgePlanId: 'reviewed-trash', retryable: true,
      })
    })
  })
  await sleep(860)
  await store.requestPurgeAll()
  assert.deepEqual(store.getSnapshot().actionNotice.failures, [failure])
  assert.equal(store.getSnapshot().actionNotice.missing, 1)
  await store.retryPurgeFailures()
  assert.equal(store.getSnapshot().confirmPurge, 'retry')
  await store.retryPurgeFailures()
  assert.equal(world.calls.filter((call) => call.body?.purgePlanId === 'reviewed-trash').length, 1, 'fast repeat cannot confirm a permanent retry')
  await sleep(860)
  await store.retryPurgeFailures()
  const attempts = world.calls.filter((call) => call.url.endsWith('cleanup.trash.purge.review') && call.body.preview !== true)
  assert.deepEqual(attempts.map((call) => call.body), [
    { purgePlanId: 'reviewed-trash' }, { purgePlanId: 'reviewed-trash' },
  ])
  store.dispose()
})

test('page store: purge errors cannot replay a destructive request or follow a changed trash scope', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()
  const purges = () => world.calls.filter((call) => call.url.includes('cleanup.trash.purge'))
  await store.requestPurge('entry-1')
  await sleep(860)
  world.deferred.push({ promise: Promise.resolve({ json: async () => ({ ok: false, error: { code: 'IO_ERROR' } }) }) })
  await store.requestPurge('entry-1')
  assert.equal(store.getSnapshot().actionError.code, 'IO_ERROR')
  await store.retryAction()
  assert.equal(purges().length, 1, 'a purge with an unknown outcome only refreshes')
  world.deferred.push({ promise: Promise.resolve({ status: 404 }) })
  await store.requestPurgeAll()
  assert.ok(store.getSnapshot().actionError)
  store.setTrashQuery('something else')
  await store.loadTrash()
  assert.equal(store.getSnapshot().actionError, null)
  await store.retryAction()
  await store.requestPurgeAll()
  assert.equal(purges().length, 2, 'no stale retry or global preview while filtering')
  store.dispose()
})

test('page store: a trash list failure disarms pending single, suggested and empty-trash confirmations', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  const list = () => ({
    ok: true,
    entries: [
      { id: 'entry-1', kind: 'session', title: 'One', originalPath: '/tmp/one', movedAt: 1, bytes: 10, restorable: true },
      { id: 'entry-2', kind: 'session', title: 'Two', originalPath: '/tmp/two', movedAt: 2, bytes: 10, restorable: true },
    ],
    totals: { entries: 2, bytes: 20 },
  })
  const listFailure = { ok: false, error: { code: 'IO_ERROR', message: 'list failed' } }
  world.setTrashResponse(list)
  world.setTrashSummary(() => ({
    root: '/home/.dsh/trash', entries: 2, bytes: 20, overCapacity: true, suggestedEntryIds: ['entry-1', 'entry-2'],
  }))
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()

  await store.requestPurge('entry-1')
  assert.equal(store.getSnapshot().confirmPurge, 'entry-1')
  world.setTrashResponse(() => listFailure)
  await store.loadTrash()
  assert.equal(store.getSnapshot().confirmPurge, null, 'a failed list reload disarms a single-entry purge')
  assert.equal(store.getSnapshot().trashError.code, 'IO_ERROR')

  world.setTrashResponse(list)
  await store.loadTrash()
  assert.equal(store.getSnapshot().trashError, null)
  await store.requestPurgeSuggested()
  assert.equal(store.getSnapshot().confirmPurge, 'suggest')
  assert.deepEqual(store.getSnapshot().purgeSuggestedIds, ['entry-1', 'entry-2'])
  world.setTrashResponse(() => listFailure)
  await store.loadTrash()
  assert.equal(store.getSnapshot().confirmPurge, null, 'a failed list reload disarms the suggested purge')
  assert.deepEqual(store.getSnapshot().purgeSuggestedIds, [])

  world.setTrashResponse(list)
  await store.loadTrash()
  await store.requestPurgeAll()
  assert.equal(store.getSnapshot().confirmPurge, 'all')
  assert.ok(store.getSnapshot().purgeReview)
  world.setTrashResponse(() => listFailure)
  await store.loadTrash()
  assert.equal(store.getSnapshot().confirmPurge, null, 'a failed list reload disarms empty trash')
  assert.equal(store.getSnapshot().purgeReview, null)
  assert.equal(store.getSnapshot().purgePreviewLoading, false)
  store.dispose()
})

test('page store: preview retry reloads a failed trash list before re-requesting the preview', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()
  world.deferred.push({ promise: Promise.resolve({ status: 404 }) })
  await store.requestPurgeAll()
  assert.equal(store.getSnapshot().actionError?.transport, 'purgeReviewUnavailable')
  world.setTrashResponse(() => ({ ok: false, error: { code: 'IO_ERROR', message: 'list failed' } }))
  await store.loadTrash()
  assert.equal(store.getSnapshot().trashError.code, 'IO_ERROR')
  assert.equal(store.getSnapshot().actionError?.transport, 'purgeReviewUnavailable')
  const listCalls = () => world.calls.filter((call) => call.url.endsWith('cleanup.trash.list')).length
  const previewCalls = () => world.calls.filter((call) => call.url.endsWith('cleanup.trash.purge.review')).length
  const listCount = listCalls()

  await store.retryAction()
  assert.equal(store.getSnapshot().trashError.code, 'IO_ERROR', 'a still-failing list keeps the error')
  assert.equal(store.getSnapshot().actionError?.transport, 'purgeReviewUnavailable')
  assert.equal(previewCalls(), 1, 'the preview is not re-requested while the list is still unreadable')

  world.setTrashResponse(() => ({ ok: true, entries: [], totals: { entries: 0, bytes: 0 } }))
  await store.retryAction()
  assert.equal(listCalls(), listCount + 2)
  assert.equal(previewCalls(), 2)
  assert.equal(store.getSnapshot().trashError, null)
  assert.equal(store.getSnapshot().actionError, null)
  assert.equal(store.getSnapshot().confirmPurge, 'all')
  assert.ok(store.getSnapshot().purgeReview)
  store.dispose()
})

test('page store: restore failure -> retry re-enters the action state machine and settles', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()

  world.setRestoreResponse(() => ({ ok: false, error: { code: 'RESTORE_FAILED', message: 'boom' } }))
  await store.restoreEntry('20260101T000000Z-a-0001')
  assert.equal(store.getSnapshot().actionError.code, 'RESTORE_FAILED')
  const restoreCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).length

  world.setRestoreResponse(() => ({ ok: true, restoredTo: '/tmp/proj-a' }))
  await store.retryAction()
  await waitFor(() => store.getSnapshot().actionError === null, 'error cleared by the retried action')
  const restoreCallsAfter = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).length
  assert.equal(restoreCallsAfter, restoreCallsBefore + 1, 'retry must re-issue the request through runAction')
  assert.equal(store.getSnapshot().actionBusy, null)
  assert.equal(world.calls.some((call) => call.url === 'session.refresh'), true, 'a successful restore refreshes the session catalog')
  store.dispose()
})

test('page store: a trash mutation bumps the mutation emitter the page subscribes to', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const pageApi = slotApi(world, 'settings.section')
  const store = pageApi.createPageStore()
  // The mounted page component wires exactly this subscription; refresh it here so the store-only
  // test observes the same reload path a real mount uses.
  let mutations = 0
  const unsubscribe = pageApi.mutations.subscribe(() => {
    mutations += 1
    void store.refresh()
  })
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()
  world.calls.length = 0
  await store.restoreEntry('20260101T000000Z-a-0001')
  await waitFor(() => world.calls.filter((call) => call.url.endsWith('cleanup.inventory')).length >= 1, 'inventory reload after restore')
  assert.equal(mutations >= 1, true, 'a successful restore bumps the mutation emitter')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.trash.list')).length >= 1, true, 'trash reload after restore')
  unsubscribe()
  store.dispose()
})

test('teardown: disposed effects do not throw and a new instance can apply again', async () => {
  const first = createContext()
  const { mod } = await loadClient()
  mod.apply(first.ctx)
  slotApi(first, 'shell.overlay').disposeDialog()
  const store = slotApi(first, 'settings.section').createPageStore()
  store.dispose()
  // A second apply on a fresh context must still register everything (no module-level leakage that
  // prevents remounting the plugin).
  const second = createContext()
  mod.apply(second.ctx)
  assert.equal(second.registrations.length, 4)
  assert.equal(second.menus.length, 3)
})

test('plural selection is locale-aware and dictionary-driven (no fixed English rules)', () => {
  // The review found the plural helper pinned to `new Intl.PluralRules('en')`. A language pack that
  // activates `ru` must get `_few`/`_many`, so the helper must read the active locale and fall back
  // through the categories. Static assertions keep the capability from silently regressing.
  // The old implementation pinned one module-level `Intl.PluralRules('en')`; the new one resolves
  // per-locale rules from the ACTIVE locale id (an `en` instance may only remain as a last-resort
  // guard inside the resolver).
  assert.equal(/const pluralRules = \(function/.test(source), false, 'plural rules must not be a fixed singleton')
  assert.match(source, /let activeLocaleId/, 'the active locale id must be tracked')
  assert.match(source, /function pluralRulesFor\(/, 'per-locale plural rules resolver is missing')
  assert.match(source, /pluralRulesFor\(activeLocaleId\)/, 'the active locale must drive plural selection')
  assert.match(source, /_other|_one/, 'the category fallback chain is missing')
  // One dictionary map is registered, with the extra-locale extension point the language packs use.
  assert.match(source, /EXTRA_LOCALE_DICTIONARIES/)
  assert.match(source, /Object\.assign\(\{\}, \{ zh: zh, en: en \}, EXTRA_LOCALE_DICTIONARIES\)/)
})

test('apply stays orchestration-only after the client split refactor', () => {
  // The single module file is a loader constraint; the refactor keeps `apply` short by delegating to
  // focused factories, so a future edit cannot quietly grow it back into a monolith.
  const start = source.indexOf('    function apply(ctx) {')
  assert.ok(start >= 0, 'apply function not found')
  const open = source.indexOf('{', start)
  let depth = 0
  let end = -1
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) { end = index + 1; break }
    }
  }
  const body = source.slice(open, end)
  const lines = body.split('\n').length
  assert.ok(lines < 140, `apply grew to ${lines} lines; keep it orchestration-only`)
  const delegated = [...body.matchAll(/\b(register[A-Z][a-zA-Z]*|create[A-Z][a-zA-Z]*)\s*\(/g)].map((match) => match[1])
  assert.ok(new Set(delegated).size >= 4, `apply should delegate to focused factories, found ${[...new Set(delegated)].join(', ')}`)
})

test('locale dictionaries carry the Git safety warning and setting copy', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const { zh, en } = world.localeState.dicts
  for (const key of ['warn.WORKSPACE_GIT_DIRTY', 'warn.WORKSPACE_GIT_UNPUSHED', 'settings.field.gitSafetyCheck', 'settings.field.gitSafetyCheckHint']) {
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), `missing en key ${key}`)
    assert.ok(Object.prototype.hasOwnProperty.call(zh, key), `missing zh key ${key}`)
    const zhParams = [...String(zh[key]).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort()
    const enParams = [...String(en[key]).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort()
    assert.deepEqual(enParams, zhParams, `param mismatch for ${key}`)
  }
})

test('the module source never requires a Harness client package', () => {
  const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1])
  const unique = [...new Set(requires)]
  assert.deepEqual(unique, ['react'], 'client.js may only require react, found: ' + unique.join(', '))
  assert.equal(/@deepseek-ai\//.test(source.replace(/^[\s\S]*?\/\*[\s\S]*?\*\//, '')), false)
})

// =============================================================================================
// Review-round hardening: regressions for the 0.5.0 review findings and their edge cases.
// =============================================================================================

test('workspace clear: a residue-free clear closes immediately with a toast, not a dwell summary', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(3), total: 3, truncated: false, totals: { count: 3, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  const timer = spyDoneTimer()
  try {
    clearMenuAction(world).run()
    const api = slotApi(world, 'shell.overlay')
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
    const successes = world.notices.filter((notice) => notice.success === true)
    assert.equal(successes.length, 1)
    assert.match(successes[0].text, /已移入回收站 3 项/)
    assert.equal(timer.armed().length, 0, 'a clean clear arms no dwell timer')
    api.disposeDialog()
  } finally {
    timer.restore()
  }
})

test('workspace clear: a stopped walk keeps its summary', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let page = 0
  world.setCandidatesResponse(() => {
    page += 1
    if (page === 1) return { ok: true, candidates: candidateRows(1), total: 1, truncated: true, totals: { count: 1, bytes: 0 } }
    return { ok: true, candidates: [{ id: 'live-1', cwd: '/tmp/l1', deletable: false }], total: 1, truncated: false, totals: { count: 1, bytes: 0 } }
  })
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  const timer = spyDoneTimer()
  try {
    clearMenuAction(world).run()
    const api = slotApi(world, 'shell.overlay')
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    assert.equal(api.dialogStore.getSnapshot().clear.stop.code, 'blocked')
    assert.equal(timer.armed().length, 0, 'an early stop must not auto-dismiss')
    api.disposeDialog()
  } finally {
    timer.restore()
  }
})

test('workspace clear: an excluded row keeps the summary on screen', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(3), total: 3, truncated: false, totals: { count: 3, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'deleted', error: null, movedTo: null, bytes: item.bytes })),
      totals: { trashed: 0, deleted: lastPlan.items.length, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  const timer = spyDoneTimer()
  try {
    clearMenuAction(world).run()
    const api = slotApi(world, 'shell.overlay')
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.setDialogSelection('session:session-1', false)
    await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 2, 're-planned batch')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    const settled = api.dialogStore.getSnapshot().clear
    assert.equal(settled.done.count, 2)
    assert.deepEqual(settled.excluded, { 'session:session-1': true })
    assert.equal(timer.armed().length, 0, 'an excluded row must keep the summary')
    api.disposeDialog()
  } finally {
    timer.restore()
  }
})

test('review dialog: a clean clear closes with a toast even when the settings sheet unmounted', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(1), total: 1, truncated: false, totals: { count: 1, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  const timer = spyDoneTimer()
  try {
    clearMenuAction(world).run()
    const api = slotApi(world, 'shell.overlay')
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    // This is what the settings copy's unmount effect does while a request is in flight.
    api.dialogStore.setState({ keepSummary: true })
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
    assert.equal(timer.armed().length, 0, 'no summary or dwell timer survives the clean result')
    assert.equal(api.dialogStore.getSnapshot().keepSummary, false, 'closing resets the preserved-summary flag')
    const successes = world.notices.filter((notice) => notice.success === true)
    assert.equal(successes.length, 1)
    assert.match(successes[0].text, /已移入回收站 1 项/)
    api.disposeDialog()
  } finally {
    timer.restore()
  }
})

test('workspace clear: an UNKNOWN_SESSION rebuild keeps exclusions and folded totals', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let candidateCalls = 0
  world.setCandidatesResponse(() => {
    candidateCalls += 1
    if (candidateCalls === 1) return { ok: true, candidates: candidateRows(66), total: 66, truncated: false, totals: { count: 66, bytes: 0 } }
    // The rebuild returns the remaining queued roots; the excluded session is gone from the list.
    return { ok: true, candidates: [{ id: 'session-64', cwd: '/tmp/p64', deletable: true }, { id: 'session-65', cwd: '/tmp/p65', deletable: true }], total: 2, truncated: false, totals: { count: 2, bytes: 0 } }
  })
  let lastPlan = null
  let planCalls = 0
  world.setPlanResponse((body) => {
    planCalls += 1
    if (planCalls === 3) return { ok: false, error: { code: 'UNKNOWN_SESSION', message: 'gone' } }
    lastPlan = planEchoingTargets(body)
    return { ok: true, plan: lastPlan }
  })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setDialogSelection('session:session-5', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 63, 'excluded batch review')
  assert.deepEqual(api.dialogStore.getSnapshot().clear.excluded, { 'session:session-5': true })
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
  const settled = api.dialogStore.getSnapshot()
  assert.equal(candidateCalls, 2, 'one rebuild after the failed second batch')
  assert.equal(settled.clear.resyncs, 0, 'the rebuilt batch resets the recovery budget')
  assert.equal(settled.clear.done.count, 65, '63 from the reviewed batch plus 2 rebuilt targets')
  assert.deepEqual(settled.clear.excluded, { 'session:session-5': true }, 'the exclusion survives the rebuild')
  api.disposeDialog()
})

test('workspace clear: a rebuild that yields no targets settles normally', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let candidateCalls = 0
  world.setCandidatesResponse(() => {
    candidateCalls += 1
    if (candidateCalls === 1) return { ok: true, candidates: candidateRows(66), total: 66, truncated: false, totals: { count: 66, bytes: 0 } }
    return { ok: true, candidates: [], total: 0, truncated: false, totals: { count: 0, bytes: 0 } }
  })
  let lastPlan = null
  let planCalls = 0
  world.setPlanResponse((body) => {
    planCalls += 1
    if (planCalls === 2) return { ok: false, error: { code: 'UNKNOWN_SESSION', message: 'gone' } }
    lastPlan = planEchoingTargets(body)
    return { ok: true, plan: lastPlan }
  })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
  assert.equal(candidateCalls, 2)
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已移入回收站 64 项/)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 1)
  api.disposeDialog()
})

test('workspace clear: repeated in-use rows across refilled pages are counted once', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let page = 0
  world.setCandidatesResponse(() => {
    page += 1
    if (page === 1) return { ok: true, candidates: candidateRows(1).concat([{ id: 'live-1', cwd: '/tmp/l1', deletable: false }]), total: 2, truncated: true, totals: { count: 2, bytes: 0 } }
    // The refilled page repeats the same in-use Session and adds another deletable log.
    return { ok: true, candidates: [{ id: 'live-1', cwd: '/tmp/l1', deletable: false }, { id: 'session-1', cwd: '/tmp/p1', deletable: true }], total: 2, truncated: false, totals: { count: 2, bytes: 0 } }
  })
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
  const settled = api.dialogStore.getSnapshot().clear
  assert.equal(settled.skipped, 1, 'the same live Session is counted once across refills')
  assert.equal(settled.done.count, 2, 'both deletable logs were cleared')
  assert.equal(settled.stop, null, 'a repeated in-use row is not a block')
  api.disposeDialog()
})

test('workspace clear: the deferred view measures the remainder in root targets', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const rows = []
  for (let index = 0; index < 65; index += 1) rows.push({ id: 'live-' + index, cwd: '/tmp/live-' + index, deletable: false, blockerCodes: ['SESSION_LIVE'] })
  world.setCandidatesResponse(() => ({ ok: true, candidates: rows, total: 65, truncated: false, totals: { count: 65, bytes: 0 } }))
  world.setPlanResponse((body) => {
    const targets = body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null }))
    const items = targets.map((target) => ({ kind: 'session', id: target.id, workspaceId: null, title: null, path: '/tmp/' + target.id, bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false }))
    return {
      ok: true,
      plan: Object.assign(cleanPlan(body.mode), {
        targets,
        items,
        blockers: [{ code: 'SESSION_LIVE', message: 'live', sessionId: body.targets[0].id, workspaceId: null }],
        totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length },
      }),
    }
  })
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'deferred-route review')
  assert.equal(api.dialogStore.getSnapshot().clear.skipped, 65)
  assert.equal(api.dialogStore.getSnapshot().targets.length, 64)
  api.deferPlan()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'deferred', 'deferred phase')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /工作区还有 1 条会话未包含/, 'the remainder is measured in root targets, not expanded items')
  api.disposeDialog()
})

test('workspace clear: a later batch that brings back an excluded target re-plans without descendants', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  // The workspace has 65 member logs: session-kid is reviewed first, session-dad stays queued and is the
  // kid's parent. The user un-checks the kid; a later batch starting from dad would expand the child
  // closure back in.
  const rows = [{ id: 'session-kid', cwd: '/tmp/kid', deletable: true }]
  for (let index = 0; index < 63; index += 1) rows.push({ id: 'session-' + index, cwd: '/tmp/p' + index, deletable: true })
  rows.push({ id: 'session-dad', cwd: '/tmp/dad', deletable: true })
  world.setCandidatesResponse(() => ({ ok: true, candidates: rows, total: rows.length, truncated: false, totals: { count: rows.length, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => {
    const targets = body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null }))
    const items = body.targets.map((target) => ({ kind: 'session', id: target.id, workspaceId: null, title: null, path: '/tmp/' + target.id, bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false }))
    if (body.includeDescendants === true && body.targets.some((target) => target.id === 'session-dad')) {
      items.push({ kind: 'session', id: 'session-kid', workspaceId: null, title: null, path: '/tmp/kid', bytes: 1, files: 1, dirs: 0, parentSessionId: 'session-dad', isDescendant: true })
    }
    lastPlan = Object.assign(cleanPlan(body.mode), {
      targets,
      items,
      totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length },
    })
    return { ok: true, plan: lastPlan }
  })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setDialogSelection('session:session-kid', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 63, 'excluded batch review')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 8000)
  const settled = api.dialogStore.getSnapshot().clear
  assert.equal(settled.stop, null)
  assert.equal(settled.done.count, 64, 'the later batch deletes dad but not the excluded kid')
  const batchPlans = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).filter((call) => call.body.includeDescendants === true || call.body.includeDescendants === false)
  const lastTwo = batchPlans.slice(-2)
  assert.deepEqual(lastTwo.map((call) => call.body.includeDescendants), [true, false], 'the leaked batch drops descendant expansion')
  assert.equal(lastPlan.items.some((item) => item.id === 'session-kid'), false, 'the re-planned batch excludes the un-checked kid')
  assert.equal(api.dialogStore.getSnapshot().clear.excluded['session:session-kid'], true, 'the exclusion is still remembered')
  api.disposeDialog()
})

test('review dialog: a second review or clear cannot silently replace a clear in progress', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(3), total: 3, truncated: false, totals: { count: 3, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const before = api.dialogStore.getSnapshot()
  const plansBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  // A context-menu review and a second clear action both arrive while the walk owns the dialog.
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'other' }])
  await clearMenuAction(world).run()
  await sleep(40)
  const after = api.dialogStore.getSnapshot()
  assert.notEqual(after.clear, null, 'the clear still owns the dialog')
  assert.deepEqual(after.targets.map((target) => target.id), before.targets.map((target) => target.id))
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, plansBefore, 'the intruding actions sent no plan')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已移入回收站 3 项/)
  api.disposeDialog()
})

test('review dialog: a workspace plan may carry swept sessions that are not reviewed rows', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse(() => ({
    ok: true,
    plan: Object.assign(cleanPlan('trash'), {
      targets: [{ kind: 'workspace', id: 'ws-a', title: 'A', path: '/tmp/a' }],
      items: [
        { kind: 'workspace-dir', id: 'ws-a', workspaceId: null, title: 'A', path: '/tmp/a', bytes: 10, files: 2, dirs: 1, parentSessionId: null, isDescendant: false },
        { kind: 'session', id: 'swept-1', workspaceId: 'ws-a', title: null, path: '/tmp/a/s1', bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
        { kind: 'session', id: 'swept-2', workspaceId: 'ws-a', title: null, path: '/tmp/a/s2', bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
      ],
      totals: { workspaces: 1, sessions: 2, files: 4, dirs: 1, bytes: 12 },
    }),
  }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'workspace-dir', id: 'ws-a', status: 'trashed', error: null, movedTo: '/tmp/trash/ws-a', bytes: 10 },
        { kind: 'session', id: 'swept-1', status: 'trashed', error: null, movedTo: '/tmp/trash/swept-1', bytes: 1 },
        { kind: 'session', id: 'swept-2', status: 'trashed', error: null, movedTo: '/tmp/trash/swept-2', bytes: 1 },
      ],
      totals: { trashed: 3, deleted: 0, failed: 0, bytes: 12 },
    },
  }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'workspace', id: 'ws-a', title: 'Ȁ', path: '/tmp/a' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'review, not fail-closed')
  assert.equal(api.dialogStore.getSnapshot().failureStage, null, 'swept sessions are not an un-checked-row leak')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success')
  assert.equal(api.dialogStore.getSnapshot().error, null)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 1)
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已移入回收站 3 项/)
  api.disposeDialog()
})

test('review dialog: the manual permanent guard for several folders still refuses', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([
    { kind: 'workspace', id: 'ws-a', title: 'A', path: '/tmp/a' },
    { kind: 'workspace', id: 'ws-b', title: 'B', path: '/tmp/b' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'initial review')
  api.setDialogMode('permanent')
  await sleep(40)
  const settled = api.dialogStore.getSnapshot()
  assert.equal(settled.mode, 'trash', 'two planned folders keep permanent out of reach')
  assert.equal(settled.modeNotice, false, 'a refused manual switch is not explained as an automatic fallback')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan') && call.body.mode === 'permanent').length, 0)
  api.disposeDialog()
})

test('review dialog: the pending row state clears once the re-plan lands', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let delayMs = 0
  world.setPlanResponse(async (body) => {
    if (delayMs > 0) {
      const wait = delayMs
      delayMs = 0
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
    return { ok: true, plan: planEchoingTargets(body) }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'workspace', id: 'ws-a', title: 'A', path: '/tmp/a' },
    { kind: 'workspace', id: 'ws-b', title: 'B', path: '/tmp/b' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'initial review')
  api.setDialogSelection('workspace:ws-b', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 1, 'narrowed review')
  delayMs = 300
  api.setDialogSelection('workspace:ws-b', true)
  await sleep(60)
  assert.equal(api.dialogStore.getSnapshot().refreshing, true)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 2, 'settled review')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.doesNotMatch(text, /重新规划中/, 'the pending copy is gone once the plan lands')
  assert.doesNotMatch(text, /正在重新计算复核结果/, 'the stale-totals notice is gone once the plan lands')
  assert.match(text, /合计/, 'the real totals are back')
  api.disposeDialog()
})

test('workspace clear: a batch that still leaks an excluded target after dropping descendants fails closed', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const rows = [{ id: 'session-kid', cwd: '/tmp/kid', deletable: true }]
  for (let index = 0; index < 63; index += 1) rows.push({ id: 'session-' + index, cwd: '/tmp/p' + index, deletable: true })
  rows.push({ id: 'session-dad', cwd: '/tmp/dad', deletable: true })
  world.setCandidatesResponse(() => ({ ok: true, candidates: rows, total: rows.length, truncated: false, totals: { count: rows.length, bytes: 0 } }))
  // The Host keeps the un-checked kid in the plan even without descendant expansion: fail closed.
  let lastPlan = null
  world.setPlanResponse((body) => {
    const targets = body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null }))
    const items = body.targets.map((target) => ({ kind: 'session', id: target.id, workspaceId: null, title: null, path: '/tmp/' + target.id, bytes: 1, files: 1, dirs: 0, parentSessionId: null, isDescendant: false }))
    if (body.targets.some((target) => target.id === 'session-dad')) {
      items.push({ kind: 'session', id: 'session-kid', workspaceId: null, title: null, path: '/tmp/kid', bytes: 1, files: 1, dirs: 0, parentSessionId: 'session-dad', isDescendant: body.includeDescendants === true })
    }
    lastPlan = Object.assign(cleanPlan(body.mode), {
      targets,
      items,
      totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length },
    })
    return { ok: true, plan: lastPlan }
  })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setDialogSelection('session:session-kid', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.targets.length === 63, 'excluded batch review')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase', 8000)
  const settled = api.dialogStore.getSnapshot()
  assert.equal(settled.failureStage, 'plan')
  assert.equal(settled.error.code, 'UNCHECKED_TARGET_LEAK')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 1, 'only the reviewed batch was executed')
  assert.equal(settled.clear.done.count, 63, 'the leaked batch is never deleted')
  api.disposeDialog()
})

test('review dialog: a clean delete closes with a toast even when a summary was requested, and resets for the next dialog', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  world.setDeleteResponse(() => ({ ok: true, result: { items: [], totals: { trashed: 0, deleted: 1, failed: 0, bytes: 1 } } }))
  const api = slotApi(world, 'shell.overlay')
  const timer = spyDoneTimer()
  try {
    api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'review phase')
    // This is what the settings copy's unmount effect does while a request is in flight.
    api.dialogStore.setState({ keepSummary: true })
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success', 5000)
    assert.equal(timer.armed().length, 0, 'no summary or dwell timer survives the clean result')
    assert.equal(api.dialogStore.getSnapshot().keepSummary, false, 'closing resets the preserved-summary flag')
    assert.equal(world.notices.filter((notice) => notice.success === true).length, 1)

    world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
    api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'second review')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'second dialog closes after success', 5000)
    assert.equal(timer.armed().length, 0, 'the second clean delete arms no timer either')
    assert.equal(world.notices.filter((notice) => notice.success === true).length, 2)
    api.disposeDialog()
  } finally {
    timer.restore()
  }
})

// =============================================================================================
// 0.6.0: session usage (SPEC §10 "Usage (0.6.0)")
// =============================================================================================

/** Minimal inventory session row for the usage/open cases. */
function inventorySession(id, overrides) {
  return Object.assign({
    id: id,
    workspaceId: null,
    cwd: '/tmp/' + id,
    createdAt: 1000,
    eventCount: 1,
    sizeBytes: 10,
    origin: null,
    parentSessionId: null,
    live: false,
    running: false,
    archived: false,
    pinned: false,
    deletable: true,
    blockerCodes: [],
  }, overrides || {})
}

/** The usage rows the fake Host folds for the requested ids (id number encoded in tokens). */
function usageRowsFor(ids) {
  const usage = {}
  for (const id of ids) {
    const index = Number(String(id).split('-').pop())
    if (!Number.isFinite(index) || index === 0) continue
    usage[id] = {
      totalTokens: (index + 1) * 1000,
      cacheReadInputTokens: 800,
      cacheMissInputTokens: 200,
      cacheWriteTokens: 0,
      outputTokens: 100,
      requestCount: 1,
      complete: true,
      note: null,
    }
  }
  return usage
}

const usageCallsOf = (world) => world.calls.filter((call) => call.url.endsWith('cleanup.usage'))

test('usage: off by default, no fetch and no columns; the opt-in fetches in chunks', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const rows = []
  for (let index = 0; index < 205; index += 1) rows.push(inventorySession('session-' + index))
  world.setSessions(() => rows)
  world.setCapabilities({ usage: true, projectionCache: true, openPath: false })
  world.setUsageResponse((body) => ({ ok: true, available: true, usage: usageRowsFor(body.sessionIds) }))

  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')

  let tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(store.getSnapshot().usageEnabled, false, 'usage is opt-in and starts off')
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage').length, 0, 'no usage column while off')
  assert.equal(usageCallsOf(world).length, 0, 'nothing is fetched while usage is off')
  const toggles = elementsByClass(tree, 'dsh-cleanup-usage-toggle')
  assert.equal(toggles.length, 1, 'the opt-in toggle is offered when the Host supports usage')
  const toggleInputs = findAll(toggles[0], (element) => element && element.type === 'input' && element.props)
  assert.equal(toggleInputs[0].props.checked, false)

  await store.setUsageEnabled(true)
  await waitFor(() => usageCallsOf(world).length === 2, 'usage fetched in two chunks')
  const chunks = usageCallsOf(world).map((call) => call.body.sessionIds)
  assert.deepEqual(chunks.map((ids) => ids.length), [200, 5], 'at most 200 ids per request, sequential')
  const state = store.getSnapshot()
  assert.equal(state.usageAvailable, true)
  assert.equal(state.usage['session-1'].totalTokens, 2000, 'the merged map keeps the folded rows')
  assert.equal(state.usage['session-0'], undefined, 'an unknown fold stays unknown')
  assert.equal(typeof state.usageSignatures['session-1'], 'string', 'the fold is cached against its signature')

  tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage').length, 205, 'every visible row carries the columns')
  const text = collectText(tree)
  assert.match(text, /—/, 'an unknown usage renders the muted dash, never a zero')

  // `按用量排序` ranks known totals first and leaves unknown rows last.
  store.setSessionSort('usage')
  assert.equal(store.getSnapshot().sessionSort, 'usage')
  const sortedTree = renderDeep(section.component({ api, t: api.t }))
  const sortedRows = elementsByClass(sortedTree, 'dsh-cleanup-item').map(collectText)
  assert.match(sortedRows[0], /session-204/, 'the largest folded usage sorts first')
  assert.match(sortedRows[sortedRows.length - 1], /session-0/, 'the row with unknown usage sorts last')

  // A Session whose eventCount/sizeBytes changed has its cached fold dropped and re-fetched.
  rows[1].eventCount = 99
  world.setUsageResponse((body) => ({ ok: true, available: true, usage: usageRowsFor(body.sessionIds) }))
  await store.loadInventory()
  await waitFor(() => store.getSnapshot().usage['session-1'] !== undefined, 'the changed log is re-folded')
  store.dispose()
})

test('usage: a Host without the capability hides the surface and explains why', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [inventorySession('session-a')])
  world.setCapabilities({ usage: false, projectionCache: false, openPath: false })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  const tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage-toggle').length, 0, 'the toggle is hidden without the capability')
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage').length, 0)
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage-unavailable').length, 1, 'the reason is stated once')
  assert.match(collectText(tree), /未提供会话用量统计/)
  assert.equal(usageCallsOf(world).length, 0)
  store.dispose()
})

test('usage: available:false hides the columns and says why; a failed chunk keeps a retry', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [inventorySession('session-a'), inventorySession('session-b')])
  world.setCapabilities({ usage: true, projectionCache: true, openPath: false })
  world.setUsageResponse(() => ({ ok: true, available: false, usage: {} }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')

  await store.setUsageEnabled(true)
  await waitFor(() => store.getSnapshot().usageAvailable === false, 'available:false recorded')
  let tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage').length, 0, 'columns are hidden when the Host cannot fold usage')
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage-unavailable').length, 1)
  assert.match(collectText(tree), /未提供会话用量统计/)

  // A failed chunk never blocks the list; the row keeps the dash and the toolbar offers a retry.
  let fail = true
  world.setUsageResponse((body) => {
    if (fail) return { ok: false, error: { code: 'INTERNAL', message: 'boom' } }
    const usage = {}
    for (const id of body.sessionIds) usage[id] = { totalTokens: 1000, cacheReadInputTokens: 800, cacheMissInputTokens: 200, outputTokens: 0 }
    return { ok: true, available: true, usage }
  })
  await store.setUsageEnabled(false)
  await store.setUsageEnabled(true)
  await waitFor(() => store.getSnapshot().usageError !== null, 'the failed chunk is recorded')
  tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 2, 'the list still renders')
  assert.equal(elementsByClass(tree, 'dsh-cleanup-usage-error').length, 1, 'a retry affordance is shown')
  assert.match(collectText(tree), /重试用量/)

  fail = false
  await store.retryUsage()
  await waitFor(() => store.getSnapshot().usageError === null && store.getSnapshot().usage['session-a'] !== undefined, 'retry folds the chunk')
  assert.equal(store.getSnapshot().usage['session-a'].totalTokens, 1000)
  store.dispose()
})

test('usage: a parent row shows own/family tokens for the descendants on the page', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [
    inventorySession('session-a'),
    inventorySession('session-b', { parentSessionId: 'session-a', origin: 'subagent' }),
  ])
  world.setCapabilities({ usage: true, projectionCache: true, openPath: false })
  world.setUsageResponse((body) => {
    const usage = {}
    for (const id of body.sessionIds) {
      usage[id] = id === 'session-a'
        ? { totalTokens: 1000, cacheReadInputTokens: 500, cacheMissInputTokens: 500, outputTokens: 0 }
        : { totalTokens: 500, cacheReadInputTokens: 0, cacheMissInputTokens: 500, outputTokens: 0 }
    }
    return { ok: true, available: true, usage }
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  await store.setUsageEnabled(true)
  await waitFor(() => store.getSnapshot().usage['session-b'] !== undefined, 'both rows folded')
  const tree = renderDeep(section.component({ api, t: api.t }))
  const text = collectText(tree)
  assert.match(text, /1k\/1\.5k/, 'the parent reports its own and the family total')
  assert.match(text, /50%/, 'the cache-hit column renders the folded rate')
  store.dispose()
})

// =============================================================================================
// 0.6.0: open in the file manager (SPEC §10 "Open (0.6.0)")
// =============================================================================================

const openCallsOf = (world) => world.calls.filter((call) => call.url.endsWith('cleanup.open'))

function workspaceRow(id, title, path) {
  return {
    id: id,
    path: path,
    title: title,
    state: 'ok',
    stateCode: null,
    sessionCount: 1,
    sessionsInside: 0,
    hasGit: false,
    liveSessions: [],
    deletable: true,
    blockerCodes: [],
  }
}

test('open: workspace, session, trash-entry and cache controls post kind+id, never a path', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setWorkspaces(() => [workspaceRow('ws-a', 'proj', '/tmp/proj')])
  world.setSessions(() => [inventorySession('session-a', { workspaceId: 'ws-a' })])
  world.setTrashEntries(() => [
    { id: 'entry-1', kind: 'session', title: 'log', originalPath: '/tmp/log', movedAt: 1, bytes: 10, files: 1, dirs: 0, restorable: true, restorableCode: null },
  ])
  world.setCapabilities({ usage: false, projectionCache: true, openPath: true })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')

  store.setTab('workspaces')
  let tree = renderDeep(section.component({ api, t: api.t }))
  const workspaceOpen = elementsByClass(tree, 'dsh-cleanup-open')
  assert.equal(workspaceOpen.length, 1, 'one open control on the Workspaces row')
  assert.match(String(workspaceOpen[0].props['aria-label']), /proj/, 'the accessible name names the target')
  workspaceOpen[0].props.onClick()
  await waitFor(() => openCallsOf(world).length === 1, 'workspace open posted')
  assert.deepEqual(openCallsOf(world)[0].body, { kind: 'workspace', id: 'ws-a' }, 'workspace is opened by id, never a path')

  store.setTab('sessions')
  tree = renderDeep(section.component({ api, t: api.t }))
  const sessionOpen = elementsByClass(tree, 'dsh-cleanup-open')
  assert.equal(sessionOpen.length, 1)
  sessionOpen[0].props.onClick()
  await waitFor(() => openCallsOf(world).length === 2, 'session open posted')
  assert.deepEqual(openCallsOf(world)[1].body, { kind: 'session', id: 'session-a' })

  store.setTab('trash')
  await store.loadTrash()
  tree = renderDeep(section.component({ api, t: api.t }))
  const cacheOpen = elementsByClass(tree, 'dsh-cleanup-open').filter((button) => /缓存目录/.test(String(button.props['aria-label'])))
  assert.equal(cacheOpen.length, 1, 'the Trash tab header opens the cache directory')
  cacheOpen[0].props.onClick()
  await waitFor(() => openCallsOf(world).length === 3, 'cache open posted')
  assert.deepEqual(openCallsOf(world)[2].body, { kind: 'cache' }, 'cache is opened without an id')

  const trashOpen = elementsByClass(tree, 'dsh-cleanup-open').filter((button) => /「log」/.test(String(button.props['aria-label'])))
  assert.equal(trashOpen.length, 1, 'a trash entry opens its moved payload directory')
  trashOpen[0].props.onClick()
  await waitFor(() => openCallsOf(world).length === 4, 'trash-entry open posted')
  assert.deepEqual(openCallsOf(world)[3].body, { kind: 'trash', id: 'entry-1' })
  store.dispose()
})

test('open: hidden without the openPath capability; a failure is an inline page error with retry', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setWorkspaces(() => [workspaceRow('ws-a', 'proj', '/tmp/proj')])
  world.setCapabilities({ usage: false, projectionCache: true, openPath: false })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('workspaces')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  let tree = renderDeep(section.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-open').length, 0, 'no open control without the capability')
  assert.equal(openCallsOf(world).length, 0)

  const capable = createContext()
  const second = await loadClient()
  second.mod.apply(capable.ctx)
  capable.setWorkspaces(() => [workspaceRow('ws-a', 'proj', '/tmp/proj')])
  capable.setCapabilities({ usage: false, projectionCache: true, openPath: true })
  capable.setOpenResponse(() => ({ ok: false, error: { code: 'OPEN_FAILED', message: 'no opener' } }))
  const capableApi = slotApi(capable, 'settings.section')
  const capableStore = capableApi.createPageStore()
  await capableStore.loadInventory()
  capableApi.createPageStore = () => capableStore
  const capableSection = capable.registrations.find((entry) => entry.options.name === 'settings.section')
  capableStore.setTab('workspaces')
  await capableStore.openPath('workspace', 'ws-a')
  await waitFor(() => capableStore.getSnapshot().openError !== null, 'open error recorded')
  assert.equal(capableStore.getSnapshot().openError.code, 'OPEN_FAILED')
  tree = renderDeep(capableSection.component({ api: capableApi, t: capableApi.t }))
  const text = collectText(tree)
  assert.match(text, /系统无法启动文件管理器来打开该目录/, 'the page-level inline error is the localized code')
  assert.match(text, /重试打开/, 'the error offers a retry')
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 1, 'the list still renders under the error')

  capable.setOpenResponse(() => ({ ok: true, path: '/tmp/proj' }))
  await capableStore.retryOpen()
  await waitFor(() => capableStore.getSnapshot().openError === null, 'retry clears the error')
  capableStore.dispose()
  store.dispose()
})

test('open: the review summary carries the control for its one target; failures go to the toast', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  world.setCapabilities({ usage: false, projectionCache: true, openPath: true })
  await store.loadInventory()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const dialogApi = overlay.options.inject().api
  dialogApi.openDialog([{ kind: 'session', id: 'session-a', title: '会话 A' }])
  await waitFor(() => dialogApi.dialogStore.getSnapshot().phase === 'review', 'review phase')
  let tree = renderDeep(overlay.component({ api: dialogApi, t: dialogApi.t }))
  const open = elementsByClass(tree, 'dsh-cleanup-open')
  assert.equal(open.length, 1, 'the summary offers an open control for a single target')
  assert.match(String(open[0].props['aria-label']), /会话 A/)
  open[0].props.onClick()
  await waitFor(() => openCallsOf(world).length === 1, 'dialog open posted')
  assert.deepEqual(openCallsOf(world)[0].body, { kind: 'session', id: 'session-a' })

  world.setOpenResponse(() => ({ ok: false, error: { code: 'OPEN_UNAVAILABLE', message: 'no opener' } }))
  open[0].props.onClick()
  await waitFor(() => world.notices.length === 1, 'dialog open failure is reported through the toast')
  assert.match(world.notices[0].text, /当前平台没有可用的文件管理器打开方式/)
  assert.equal(dialogApi.dialogStore.getSnapshot().phase, 'review', 'an open failure never replaces the review')
  dialogApi.disposeDialog()
  store.dispose()
})

test('open: the review dialog hides the control when openPath is false', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const tree = renderDeep(overlay.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-open').length, 0)
  api.disposeDialog()
})

// =============================================================================================
// 0.6.0: the review-dialog family tree (SPEC §9 "The family tree (0.6.0)")
// =============================================================================================

/** Parent chain of the fake family used by the tree cases. */
const FAMILY_PARENT = { 'session-a': null, 'child-1': 'session-a', 'child-2': 'child-1' }

/** A plan whose `session-a` target expands into child-1 → child-2 when descendants are asked for. */
function familyPlanFor(body) {
  const ids = body.targets.map((target) => target.id)
  if (body.includeDescendants === true && ids.indexOf('session-a') !== -1) ids.push('child-1', 'child-2')
  const items = ids.map((id) => ({
    kind: 'session',
    id: id,
    workspaceId: null,
    title: id === 'session-a' ? '会话 A' : (id === 'child-1' ? '子会话 1' : '子会话 2'),
    path: '/tmp/' + id,
    bytes: 100,
    files: 1,
    dirs: 0,
    parentSessionId: FAMILY_PARENT[id] || null,
    isDescendant: FAMILY_PARENT[id] !== null,
  }))
  return Object.assign(cleanPlan(body.mode), {
    targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
    items: items,
    totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length * 100 },
  })
}

test('tree: depth-first render, tri-state node checkboxes and the explicit re-plan', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: familyPlanFor(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: '会话 A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().includeDescendants, true, 'the switch starts on with the family selected')

  api.toggleDialogGroup('session:session-a')
  let tree = renderDeep(overlay.component({ api, t: api.t }))
  let nodes = elementsByClass(tree, 'dsh-cleanup-tree-node')
  assert.equal(nodes.length, 2, 'one node per subagent log')
  assert.deepEqual(nodes.map((node) => node.props['data-depth']), [1, 2], 'ordered depth-first, one indent step per level')
  const text = collectText(tree)
  assert.match(text, /子代理/, 'a direct child carries the subagent badge')
  assert.match(text, /派生/, 'a deeper descendant carries the derived badge')
  assert.match(text, /已选 3\/3 条日志/, 'the group header counts the family')
  let checks = findAll(tree, (element) => element && element.type === 'input' && element.props && element.props.className === 'dsh-cleanup-tree-check')
  assert.equal(checks.length, 2)
  assert.equal(checks.every((input) => input.props.checked === true), true, 'switch on selects every node')

  // Un-checking the leaf switches the switch off and plans an explicit target set.
  api.setDialogNodeSelection('child-2', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && api.dialogStore.getSnapshot().refreshing !== true
  }, 'explicit re-plan')
  const lastPlan = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.equal(lastPlan.body.includeDescendants, false, 'an un-checked node wins over descendant expansion')
  assert.deepEqual(lastPlan.body.targets, [
    { kind: 'session', id: 'session-a' },
    { kind: 'session', id: 'child-1' },
  ], 'the plan names every checked row and checked node, and not the un-checked id')
  const settled = api.dialogStore.getSnapshot()
  assert.deepEqual(settled.nodeSelection, ['child-1'])
  assert.equal(settled.descendantsAutoOff, true, 'the auto-off explanation is reused')
  assert.equal(settled.plan.items.some((item) => item.id === 'child-2'), false, 'the un-checked log is not planned')

  tree = renderDeep(overlay.component({ api, t: api.t }))
  nodes = elementsByClass(tree, 'dsh-cleanup-tree-node')
  assert.equal(nodes.length, 2, 'the un-checked node stays on screen so it can be re-checked')
  checks = findAll(tree, (element) => element && element.type === 'input' && element.props && element.props.className === 'dsh-cleanup-tree-check')
  const child1 = checks.find((input) => input.props['aria-label'].indexOf('子会话 1') !== -1)
  const child2 = checks.find((input) => input.props['aria-label'].indexOf('子会话 2') !== -1)
  assert.equal(child1.props['aria-checked'], 'mixed', 'a partially selected subtree renders mixed')
  assert.equal(child2.props.checked, false)
  assert.match(collectText(tree), /已选 2\/3 条日志/)

  // Checking a node while the switch is off adds it and its subtree to the explicit set.
  api.setDialogNodeSelection('child-1', true)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 3 && api.dialogStore.getSnapshot().refreshing !== true && calls.at(-1).body.includeDescendants === false
  }, 'explicit re-plan after re-checking')
  assert.deepEqual(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1).body.targets, [
    { kind: 'session', id: 'session-a' },
    { kind: 'session', id: 'child-1' },
    { kind: 'session', id: 'child-2' },
  ])

  // Switching it back on re-checks every node and plans through includeDescendants.
  api.setIncludeDescendants(true)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 4 && api.dialogStore.getSnapshot().refreshing !== true && calls.at(-1).body.includeDescendants === true
  }, 'switch re-check re-plan')
  const switched = api.dialogStore.getSnapshot()
  assert.deepEqual(switched.nodeSelection, [], 'the switch owns the set again')
  assert.equal(switched.descendantsAutoOff, false)
  tree = renderDeep(overlay.component({ api, t: api.t }))
  checks = findAll(tree, (element) => element && element.type === 'input' && element.props && element.props.className === 'dsh-cleanup-tree-check')
  assert.equal(checks.every((input) => input.props.checked === true), true, 'switching back on re-checks every node')
  api.disposeDialog()
})

test('tree: checking the root re-plans the family but inverting covers rows and nodes', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: familyPlanFor(body) }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: '会话 A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.invertDialogTargetSelection()
  assert.deepEqual(api.dialogStore.getSnapshot().selection, [], 'invert drops the checked root row')
  assert.deepEqual(api.dialogStore.getSnapshot().nodeSelection, [], 'invert drops every checked node too')
  assert.equal(api.dialogStore.getSnapshot().includeDescendants, false)
  await waitFor(() => api.dialogStore.getSnapshot().plan === null, 'an empty selection keeps no plan')
  api.selectAllDialogTargets()
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan !== null, 'select-all plans again')
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a'])
  const lastPlan = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.equal(lastPlan.body.includeDescendants, false, 'select-all re-checks the nodes explicitly while the switch is off')
  assert.deepEqual(lastPlan.body.targets, [
    { kind: 'session', id: 'session-a' },
    { kind: 'session', id: 'child-1' },
    { kind: 'session', id: 'child-2' },
  ])
  api.disposeDialog()
})

test('tree: a plan that still contains an un-checked node fails closed (UNCHECKED_TARGET_LEAK)', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    if (body.includeDescendants === false) {
      // A misbehaving Host smuggles the un-checked node back into an explicit plan.
      const plan = familyPlanFor(body)
      plan.items.push({
        kind: 'session', id: 'child-2', workspaceId: null, title: '子会话 2', path: '/tmp/child-2',
        bytes: 100, files: 1, dirs: 0, parentSessionId: 'child-1', isDescendant: true,
      })
      return { ok: true, plan: plan }
    }
    return { ok: true, plan: familyPlanFor(body) }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: '会话 A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setDialogNodeSelection('child-2', false)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase')
  const settled = api.dialogStore.getSnapshot()
  assert.equal(settled.failureStage, 'plan')
  assert.equal(settled.error.code, 'UNCHECKED_TARGET_LEAK', 'a leaked node fails the review closed')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 0)
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /有已取消勾选的目标仍会被删除/)
  api.disposeDialog()
})

test('tree: a node un-checked in a workspace clear is recorded in clear.excluded', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: [{ id: 'session-0', cwd: '/tmp/p0', deletable: true }],
    total: 1,
    truncated: false,
    totals: { count: 1, bytes: 0 },
  }))
  world.setPlanResponse((body) => {
    const plan = familyPlanFor({
      mode: body.mode,
      targets: body.targets,
      includeDescendants: body.includeDescendants === true && body.targets.some((target) => target.id === 'session-0'),
    })
    // The clear's family lives under session-0 instead of session-a.
    plan.targets = body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null }))
    if (body.includeDescendants === true && body.targets.some((target) => target.id === 'session-0')) {
      plan.items.push({
        kind: 'session', id: 'child-x', workspaceId: null, title: '子会话 X', path: '/tmp/child-x',
        bytes: 10, files: 1, dirs: 0, parentSessionId: 'session-0', isDescendant: true,
      })
    }
    return { ok: true, plan: plan }
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.ok(api.dialogStore.getSnapshot().knownNodes['child-x'], 'the clear batch collected the tree node')

  api.setDialogNodeSelection('child-x', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && api.dialogStore.getSnapshot().refreshing !== true
  }, 'explicit clear batch re-plan')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.includeDescendants, false)
  assert.deepEqual(state.clear.excluded, { 'session:child-x': true }, 'the un-checked node is excluded like a row')
  assert.deepEqual(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1).body.targets, [
    { kind: 'session', id: 'session-0' },
  ], 'the batch plans the explicit checked set')

  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase')
  assert.deepEqual(api.dialogStore.getSnapshot().clear.excluded, { 'session:child-x': true }, 'the exclusion survives the walk')
  api.disposeDialog()
})

// =============================================================================================
// 0.6.0: permanent deletion prominence (SPEC §9)
// =============================================================================================

test('dialog: session reviews default to permanent; workspace reviews still default to trash', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  assert.equal(api.dialogStore.getSnapshot().mode, 'permanent', 'session deletion defaults to permanent')
  const sessionTree = renderDeep(overlay.component({ api, t: api.t }))
  assert.equal(elementsByClass(sessionTree, 'dsh-cleanup-perm-warning').length, 1, 'the irreversible note is visible with the default')
  assert.match(collectText(sessionTree), /永久删除会立即销毁数据，无法撤销，也不会进入回收站。/)
  api.closeDialog()

  api.openDialog([{ kind: 'workspace', id: 'ws-a', title: 'A', path: '/tmp/a' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'workspace review phase')
  assert.equal(api.dialogStore.getSnapshot().mode, 'trash', 'workspace reviews still start in the recoverable mode')
  assert.equal(elementsByClass(renderDeep(overlay.component({ api, t: api.t })), 'dsh-cleanup-perm-warning').length, 0)

  const plansBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  api.setDialogMode('permanent')
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length > plansBefore && api.dialogStore.getSnapshot().refreshing !== true && calls.at(-1).body.mode === 'permanent'
  }, 'permanent re-plan')
  const tree = renderDeep(overlay.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-perm-warning').length, 1, 'an explicit irreversible note is rendered')
  assert.match(collectText(tree), /永久删除会立即销毁数据，无法撤销，也不会进入回收站。/)
  api.disposeDialog()
})

test('dialog: a default permanent session review falls back to trash when permanent deletion is disabled', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    if (body.mode === 'permanent') {
      return { ok: false, error: { code: 'PERMANENT_DISABLED', message: 'Permanent deletion is disabled.' } }
    }
    return { ok: true, plan: planEchoingTargets(body) }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.mode, 'trash', 'the review falls back to the recoverable mode')
  assert.equal(state.modeNotice, true)
  assert.equal(state.modeNoticeReason, 'permanent-disabled')
  const plans = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
  assert.deepEqual(plans.map((call) => call.body.mode), ['permanent', 'trash'])
  assert.match(
    collectText(renderDeep(overlay.component({ api, t: api.t }))),
    /永久删除已被当前清理设置禁用，已自动改为移入回收站。/,
  )
  api.disposeDialog()
})

test('dialog: a mixed trash/permanent success toast reports both results', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: cleanPlan(body.mode) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'deleted', error: null, movedTo: null, bytes: 0 },
      ],
      totals: { trashed: 1, deleted: 1, failed: 0, bytes: 10 },
    },
  }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success')
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已移入回收站 1 项、永久删除 1 项/)
  assert.match(successes[0].text, /共 2 项/)
  api.disposeDialog()
})

test('dialog: a forced success toast keeps the in-process closure caveat', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: { ...cleanPlan(body.mode), force: true } }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: { items: [], totals: { trashed: 1, deleted: 0, failed: 0, bytes: 10 } },
  }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success')
  const successes = world.notices.filter((notice) => notice.success === true)
  assert.equal(successes.length, 1)
  assert.match(successes[0].text, /已移入回收站 1 项/)
  assert.match(successes[0].text, /强制删除会关闭本进程中的会话并移除日志/)
  api.disposeDialog()
})

test('usage: the opt-in preference is plugin-owned and a blocked localStorage cannot break the page', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  const savedStorage = globalThis.localStorage
  try {
    const memory = new Map()
    globalThis.localStorage = {
      getItem(key) { return memory.has(key) ? memory.get(key) : null },
      setItem(key, value) { memory.set(key, String(value)) },
    }
    assert.equal(store.getSnapshot().usageEnabled, false, 'the default is off')
    await store.setUsageEnabled(true)
    assert.equal(globalThis.localStorage.getItem('dsh-cleanup.usageEnabled'), 'true', 'the plugin-owned key is persisted')

    // A browser that blocks storage must degrade to the default instead of throwing.
    globalThis.localStorage = {
      getItem() { throw new Error('blocked') },
      setItem() { throw new Error('blocked') },
    }
    const blocked = slotApi(world, 'settings.section').createPageStore()
    assert.equal(blocked.getSnapshot().usageEnabled, false, 'a throwing storage keeps the default')
    await blocked.setUsageEnabled(true)
    await blocked.setUsageEnabled(false)
    blocked.dispose()
  } finally {
    globalThis.localStorage = savedStorage
  }
  store.dispose()
})

// =============================================================================================
// 0.6.0 code-review fixes (task-12)
// =============================================================================================

/** A plan over two root Sessions, each with one direct child, expanded when descendants are on. */
function twoRootFamilyPlanFor(body) {
  const parentOf = {
    'session-a': null, 'a-1': 'session-a',
    'session-b': null, 'b-1': 'session-b',
  }
  const ids = body.targets.map((target) => target.id)
  if (body.includeDescendants === true) {
    if (ids.indexOf('session-a') !== -1) ids.push('a-1')
    if (ids.indexOf('session-b') !== -1) ids.push('b-1')
  }
  const items = ids.map((id) => ({
    kind: 'session',
    id: id,
    workspaceId: null,
    title: id,
    path: '/tmp/' + id,
    bytes: 10,
    files: 1,
    dirs: 0,
    parentSessionId: parentOf[id] || null,
    isDescendant: parentOf[id] !== null,
  }))
  return Object.assign(cleanPlan(body.mode), {
    targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
    items: items,
    totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length * 10 },
  })
}

test('panel hook order: SessionsPanel runs the same hooks in the loading and loaded renders', async () => {
  const world = createContext()
  const { mod, hookCalls, resetHooks } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [inventorySession('session-a'), inventorySession('session-b')])
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')

  resetHooks()
  renderDeep(section.component({ api, t: api.t }))
  const loadingHooks = hookCalls.slice()
  assert.equal(store.getSnapshot().inventory, null, 'the first render is the loading state')

  await store.loadInventory()
  resetHooks()
  const tree = renderDeep(section.component({ api, t: api.t }))
  const loadedHooks = hookCalls.slice()
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 2, 'the loaded render shows the rows')
  assert.ok(loadingHooks.length > 0)
  assert.deepEqual(
    loadedHooks,
    loadingHooks,
    'the usage hook must run above the early return: every render calls the same hooks in the same order',
  )
  store.dispose()
})

test('tree: un-checking a row clears its node selection and disables its nodes', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: twoRootFamilyPlanFor(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'session', id: 'session-a', title: 'A' },
    { kind: 'session', id: 'session-b', title: 'B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')

  // Switch on: both families are expanded. Un-checking one leaf switches the switch off and
  // materializes an explicit set.
  api.setDialogNodeSelection('a-1', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && api.dialogStore.getSnapshot().refreshing !== true
  }, 'explicit re-plan after the node un-check')
  assert.deepEqual(api.dialogStore.getSnapshot().nodeSelection, ['b-1'])

  // Un-checking the owning row purges its subtree from the explicit node set.
  api.setDialogSelection('session:session-a', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 3 && api.dialogStore.getSnapshot().refreshing !== true
  }, 're-plan after the row un-check')
  const state = api.dialogStore.getSnapshot()
  assert.deepEqual(state.selection, ['session:session-b'])
  assert.deepEqual(state.nodeSelection, ['b-1'], 'the un-checked row subtree left the node selection')
  const lastPlan = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.deepEqual(lastPlan.body.targets, [
    { kind: 'session', id: 'session-b' },
    { kind: 'session', id: 'b-1' },
  ], 'an explicit plan never names a node whose root row is un-checked')

  // The un-checked row's tree stays on screen — unchecked, disabled, with the localized note.
  api.toggleDialogGroup('session:session-a')
  const tree = renderDeep(overlay.component({ api, t: api.t }))
  const nodes = elementsByClass(tree, 'dsh-cleanup-tree-node')
  assert.equal(nodes.length, 1, 'only the un-checked root is expanded')
  const checks = findAll(tree, (element) => element && element.type === 'input' && element.props && element.props.className === 'dsh-cleanup-tree-check')
  assert.equal(checks.length, 1)
  assert.equal(checks[0].props.checked, false, 'a node under an un-checked row renders unchecked')
  assert.equal(checks[0].props.disabled, true, 'a node under an un-checked row cannot be toggled')
  const text = collectText(tree)
  assert.match(text, /该会话已取消勾选，它的子代理会话不会被删除。/)
  assert.match(text, /已选 0\/1 条日志/, 'the family count only counts a checked root')
  api.disposeDialog()
})

test('plan cap: an oversized review fails locally with TOO_MANY_TARGETS and never hits the wire', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'shell.overlay')
  const targets = []
  for (let index = 0; index < 65; index += 1) targets.push({ kind: 'session', id: 'session-' + index, title: 'S' + index })
  api.openDialog(targets)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'local plan failure')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.failureStage, 'plan')
  assert.equal(state.error.code, 'TOO_MANY_TARGETS')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, 0, 'no doomed plan request is sent')
  const text = collectText(renderDeep(slotApi(world, 'shell.overlay') && (function () {
    const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    return overlay.component({ api, t: api.t })
  })()))
  assert.match(text, /64/, 'the copy names the cap')
  assert.match(text, /分批/, 'the copy tells the user to batch the work')

  api.retryDialog()
  await sleep(30)
  assert.equal(api.dialogStore.getSnapshot().phase, 'failed', 'retry re-plans and fails locally again')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, 0, 'retry never resends a doomed body')
  api.disposeDialog()
})

test('plan cap: explicit tree nodes count against the 64-target budget', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    const ids = body.targets.map((target) => target.id)
    const parentOf = { 'child-1': 'session-0', 'child-2': 'session-0' }
    if (body.includeDescendants === true) {
      if (ids.indexOf('session-0') !== -1) ids.push('child-1', 'child-2')
    }
    const items = ids.map((id) => ({
      kind: 'session', id: id, workspaceId: null, title: id, path: '/tmp/' + id,
      bytes: 10, files: 1, dirs: 0, parentSessionId: parentOf[id] || null, isDescendant: parentOf[id] !== undefined,
    }))
    return {
      ok: true,
      plan: Object.assign(cleanPlan(body.mode), {
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items: items,
        totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length * 10 },
      }),
    }
  })
  const api = slotApi(world, 'shell.overlay')
  const targets = []
  for (let index = 0; index < 63; index += 1) targets.push({ kind: 'session', id: 'session-' + index, title: 'S' + index })
  api.openDialog(targets)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'review phase')

  // 63 rows + one explicit node = 64 targets: still within the Host cap.
  api.setDialogNodeSelection('child-2', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && api.dialogStore.getSnapshot().refreshing !== true
  }, 'explicit re-plan at the 64 boundary')
  const boundary = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.equal(boundary.body.targets.length, 64)

  // Re-checking the second node would name 65 targets: fail locally, no request.
  const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  api.setDialogNodeSelection('child-2', true)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'over-budget failure')
  assert.equal(api.dialogStore.getSnapshot().error.code, 'TOO_MANY_TARGETS')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, planCallsBefore, '65 targets never reach the Host')
  api.retryDialog()
  await sleep(30)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, planCallsBefore, 'retry stays local')
  api.disposeDialog()
})

test('plan cap: a workspace-clear batch is trimmed and the overflow stays queued', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const rows = []
  for (let index = 0; index < 64; index += 1) rows.push({ id: 'session-' + index, cwd: '/tmp/p' + index, deletable: true })
  world.setCandidatesResponse(() => ({ ok: true, candidates: rows, total: rows.length, truncated: false, totals: { count: rows.length, bytes: 0 } }))
  world.setPlanResponse((body) => {
    const ids = body.targets.map((target) => target.id)
    const parentOf = { 'child-n0': 'session-0', 'child-n1': 'session-0' }
    if (body.includeDescendants === true && ids.indexOf('session-0') !== -1) ids.push('child-n0', 'child-n1')
    const items = ids.map((id) => ({
      kind: 'session', id: id, workspaceId: null, title: id, path: '/tmp/' + id,
      bytes: 1, files: 1, dirs: 0, parentSessionId: parentOf[id] || null, isDescendant: parentOf[id] !== undefined,
    }))
    return {
      ok: true,
      plan: Object.assign(cleanPlan(body.mode), {
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items: items,
        totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length },
      }),
    }
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')

  // 64 rows + one explicit node would be 65: trim to the longest fitting prefix (63 rows + node).
  api.setDialogNodeSelection('child-n1', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().phase === 'review'
  }, 'trimmed clear batch plan')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.phase, 'review', 'a clear batch trims instead of failing')
  const lastPlan = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.equal(lastPlan.body.includeDescendants, false)
  assert.equal(lastPlan.body.targets.length, 64, 'rows + explicit nodes fit the Host cap exactly')
  const plannedIds = lastPlan.body.targets.map((target) => target.id)
  assert.equal(plannedIds.indexOf('session-63'), -1, 'the overflow row is not planned yet')
  assert.notEqual(plannedIds.indexOf('child-n0'), -1, 'the checked node is named explicitly')
  assert.equal(plannedIds.indexOf('child-n1'), -1, 'the un-checked node is not named')
  assert.equal(state.targets.length, 63)
  assert.equal(state.clear.queued[0].id, 'session-63', 'the dropped row is queued for the next batch')
  const queuedIds = state.clear.queued.map((target) => target.id)
  assert.equal(new Set(queuedIds).size, queuedIds.length, 'the dropped row is queued once')
  api.disposeDialog()
})

test('plan cap: a single root whose nodes alone overflow fails with TOO_MANY_TARGETS', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: [{ id: 'session-0', cwd: '/tmp/p0', deletable: true }],
    total: 1,
    truncated: false,
    totals: { count: 1, bytes: 0 },
  }))
  const children = []
  for (let index = 0; index < 64; index += 1) children.push('child-' + index)
  world.setPlanResponse((body) => {
    const ids = body.targets.map((target) => target.id)
    if (body.includeDescendants === true && ids.indexOf('session-0') !== -1) ids.push.apply(ids, children)
    const items = ids.map((id) => ({
      kind: 'session', id: id, workspaceId: null, title: id, path: '/tmp/' + id,
      bytes: 1, files: 1, dirs: 0, parentSessionId: id === 'session-0' ? null : 'session-0',
      isDescendant: id !== 'session-0',
    }))
    return {
      ok: true,
      plan: Object.assign(cleanPlan(body.mode), {
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items: items,
        totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length },
      }),
    }
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  // 1 row + 63 explicit nodes = 64: fits and is sent.
  api.setDialogNodeSelection('child-63', false)
  await waitFor(() => {
    const calls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    return calls.length >= 2 && api.dialogStore.getSnapshot().refreshing !== true
  }, '64-target explicit plan')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1).body.targets.length, 64)
  // Re-checking the 64th node needs 65 targets: even one root cannot fit -> local failure.
  const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  api.setDialogNodeSelection('child-63', true)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'over-budget clear failure')
  assert.equal(api.dialogStore.getSnapshot().error.code, 'TOO_MANY_TARGETS')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, planCallsBefore, 'no doomed batch plan is sent')
  api.disposeDialog()
})

test('usage: a failed chunk retried through retryUsage is requested once per id', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [inventorySession('session-a'), inventorySession('session-b')])
  world.setCapabilities({ usage: true, projectionCache: true, openPath: false })
  let fail = true
  world.setUsageResponse((body) => {
    if (fail) return { ok: false, error: { code: 'INTERNAL', message: 'boom' } }
    const usage = {}
    for (const id of body.sessionIds) usage[id] = { totalTokens: 1000, cacheReadInputTokens: 800, cacheMissInputTokens: 200, outputTokens: 0 }
    return { ok: true, available: true, usage }
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  await store.setUsageEnabled(true)
  await waitFor(() => store.getSnapshot().usageError !== null, 'failed chunk')
  fail = false
  await store.retryUsage()
  await waitFor(() => store.getSnapshot().usageError === null && store.getSnapshot().usage['session-a'] !== undefined, 'retried chunk folded')
  const bodies = usageCallsOf(world).map((call) => call.body.sessionIds)
  for (const ids of bodies) {
    assert.equal(new Set(ids).size, ids.length, 'no request body repeats an id')
  }
  assert.deepEqual(bodies.at(-1).slice().sort(), ['session-a', 'session-b'], 'the retry asks each failed id exactly once')
  store.dispose()
})

test('tree: the auto-off notice only appears when a node toggle turns the switch off', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: familyPlanFor(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api

  // Manual switch-off, then checking a node: no auto-off notice (the user turned it off).
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setIncludeDescendants(false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true, 'manual off re-plan')
  api.setDialogNodeSelection('child-1', true)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true, 'node re-plan')
  assert.equal(api.dialogStore.getSnapshot().descendantsAutoOff, false, 'checking a node while already off is not an auto-off')
  api.disposeDialog()

  // Invert with nodes known: no auto-off notice either.
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'second review')
  api.invertDialogTargetSelection()
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true, 'invert re-plan')
  assert.equal(api.dialogStore.getSnapshot().descendantsAutoOff, false, 'invert never raises the auto-off notice')
  assert.equal(api.dialogStore.getSnapshot().plan, null, 'an inverted-empty selection keeps no plan')
  api.disposeDialog()

  // Un-checking a node while the switch is on is the one case that raises it, with the tree copy.
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'third review')
  api.setDialogNodeSelection('child-2', false)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'auto-off re-plan')
  assert.equal(api.dialogStore.getSnapshot().descendantsAutoOff, true)
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.match(text, /重新勾选子代理会话后可再开启/, 'the copy speaks about the tree, not a row')
  api.disposeDialog()
})

test('tree: the auto-off notice is never rendered inside a workspace clear', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: [{ id: 'session-0', cwd: '/tmp/p0', deletable: true }],
    total: 1,
    truncated: false,
    totals: { count: 1, bytes: 0 },
  }))
  world.setPlanResponse((body) => {
    const ids = body.targets.map((target) => target.id)
    if (body.includeDescendants === true && ids.indexOf('session-0') !== -1) ids.push('child-x')
    const items = ids.map((id) => ({
      kind: 'session', id: id, workspaceId: null, title: id, path: '/tmp/' + id,
      bytes: 1, files: 1, dirs: 0, parentSessionId: id === 'session-0' ? null : 'session-0',
      isDescendant: id !== 'session-0',
    }))
    return {
      ok: true,
      plan: Object.assign(cleanPlan(body.mode), {
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items: items,
        totals: { workspaces: 0, sessions: items.length, files: items.length, dirs: 0, bytes: items.length },
      }),
    }
  })
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setDialogNodeSelection('child-x', false)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'clear re-plan')
  assert.equal(api.dialogStore.getSnapshot().descendantsAutoOff, true, 'the forced-off state is still tracked')
  const text = collectText(renderDeep(overlay.component({ api, t: api.t })))
  assert.doesNotMatch(text, /已自动关闭/, 'the switch explanation never appears in a workspace clear')
  api.disposeDialog()
})

test('restore: one follow-up sessions.refresh runs after the first refresh settles, gated by dispose', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()
  const refreshCalls = () => world.calls.filter((call) => call.url === 'session.refresh').length

  const releaseFirst = world.holdSessionRefresh()
  await store.restoreEntry('20260101T000000Z-a-0001')
  assert.equal(refreshCalls(), 1, 'the restore refresh is in flight')
  assert.equal(store.getSnapshot().actionBusy, null, 'the restore itself settled')
  releaseFirst()
  await waitFor(() => refreshCalls() === 2, 'one follow-up refresh after the first settles')

  // The follow-up is gated by the plugin disposer: a restore after unload schedules nothing.
  const releaseSecond = world.holdSessionRefresh()
  await store.restoreEntry('20260101T000000Z-a-0001')
  assert.equal(refreshCalls(), 3)
  world.disposeEffects()
  releaseSecond()
  await sleep(30)
  assert.equal(refreshCalls(), 3, 'a disposed plugin never runs the follow-up refresh')
  store.dispose()
})

test('open: the activation capability probe fills the snapshot for context-menu reviews', async () => {
  const world = createContext()
  world.setCapabilities({ usage: false, projectionCache: true, openPath: true })
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  // The probe is fired at activation; wait for its inventory round trip to land.
  await waitFor(() => world.calls.some((call) => call.url.endsWith('cleanup.inventory')), 'capability probe request')
  await sleep(20)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const tree = renderDeep(overlay.component({ api, t: api.t }))
  assert.equal(elementsByClass(tree, 'dsh-cleanup-open').length, 1, 'a context-menu review now knows the Host can open folders')
  api.disposeDialog()
})

test('a11y: the usage columns expose accessible names', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [inventorySession('session-a')])
  world.setCapabilities({ usage: true, projectionCache: true, openPath: false })
  world.setUsageResponse((body) => {
    const usage = {}
    for (const id of body.sessionIds) usage[id] = { totalTokens: 12000, cacheReadInputTokens: 8700, cacheMissInputTokens: 1300, outputTokens: 0 }
    return { ok: true, available: true, usage }
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  await store.setUsageEnabled(true)
  await waitFor(() => store.getSnapshot().usage['session-a'] !== undefined, 'usage folded')
  const tree = renderDeep(section.component({ api, t: api.t }))
  const dict = world.localeState.dicts.zh
  const totals = elementsByClass(tree, 'dsh-cleanup-usage-total')
  const hits = elementsByClass(tree, 'dsh-cleanup-usage-hit')
  assert.equal(totals.length, 1)
  assert.equal(hits.length, 1)
  // Real text inside the cell, not an aria-label on a role-less span: generic spans are not
  // reliably named by author labels, so the label is a visually hidden prefix.
  const labelTexts = elementsByClass(tree, 'dsh-cleanup-sr').map(collectText)
  assert.ok(labelTexts.includes(dict['sessions.usage.total'] + ': '), 'the total cell carries a visually hidden label')
  assert.ok(labelTexts.includes(dict['sessions.usage.cacheHit'] + ': '), 'the cache-hit cell carries a visually hidden label')
  assert.ok(collectText(totals[0]).indexOf('12k') !== -1 || collectText(totals[0]).length > 0, 'the total value still renders')
  store.dispose()
})

test('state: the usage sort resets when usage becomes unavailable or loses its capability', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => [inventorySession('session-a')])
  world.setCapabilities({ usage: true, projectionCache: true, openPath: false })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  store.setSessionSort('usage')
  world.setUsageResponse(() => ({ ok: true, available: false, usage: {} }))
  await store.setUsageEnabled(true)
  await waitFor(() => store.getSnapshot().usageAvailable === false, 'available:false recorded')
  assert.equal(store.getSnapshot().sessionSort, 'newest', 'available:false drops the usage sort')

  // Losing the capability on a reload resets it too.
  store.setSessionSort('usage')
  world.setCapabilities({ usage: false, projectionCache: true, openPath: false })
  await store.loadInventory()
  assert.equal(store.getSnapshot().sessionSort, 'newest', 'a Host without usage resets the sort')
  store.dispose()
})

test('state: a tab switch clears the inline open error; the dialog Open label names the workspace', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setWorkspaces(() => [workspaceRow('ws-a', 'proj', '/tmp/proj')])
  world.setSessions(() => [inventorySession('session-a')])
  world.setCapabilities({ usage: false, projectionCache: true, openPath: true })
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  api.createPageStore = () => store

  store.setTab('workspaces')
  world.setOpenResponse(() => ({ ok: false, error: { code: 'OPEN_FAILED', message: 'no opener' } }))
  await store.openPath('workspace', 'ws-a')
  await waitFor(() => store.getSnapshot().openError !== null, 'open error recorded')
  store.setTab('sessions')
  assert.equal(store.getSnapshot().openError, null, 'switching tabs clears the page-level open error')

  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const dialogApi = overlay.options.inject().api
  dialogApi.openDialog([{ kind: 'workspace', id: 'ws-a', title: 'proj', path: '/tmp/proj' }])
  await waitFor(() => dialogApi.dialogStore.getSnapshot().phase === 'review', 'workspace review')
  const tree = renderDeep(overlay.component({ api: dialogApi, t: dialogApi.t }))
  const openButton = elementsByClass(tree, 'dsh-cleanup-open')[0]
  assert.ok(openButton)
  assert.match(String(openButton.props['aria-label']), /「proj」/, 'the accessible name names the workspace')
  assert.doesNotMatch(String(openButton.props['aria-label']), /\/tmp\/proj/, 'the raw path is not the accessible name')
  dialogApi.disposeDialog()
  store.dispose()
})

// =============================================================================================
// 0.6.3 review (§B): deadline, selection cap, result actions, search/sort.
// =============================================================================================

/** First button whose rendered text contains the needle. */
function findButtonByText(tree, needle) {
  return findAll(tree, (element) => element && element.type === 'button' && collectText(element).indexOf(needle) !== -1)[0] || null
}

/**
 * Force the next request deadline to fire immediately (0.6.3 H).
 *
 * The deadline guard is one manual `AbortController` + `setTimeout`; this stub intercepts that
 * timer (delay >= 1s), fires it on the next macrotask, and makes the stalled fetch reject when the
 * guard aborts it. Every other timer keeps running, and the patch is removed once `fn` settles.
 */
async function withImmediateRequestDeadline(fn) {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const realFetch = globalThis.fetch
  globalThis.setTimeout = function (callback, delay) {
    if (typeof delay === 'number' && delay >= 1000) {
      const handle = { cancelled: false }
      // Fire on a macrotask so the fetch call (same tick) is already in flight.
      realSetTimeout(function () { if (handle.cancelled !== true) callback() }, 0)
      return handle
    }
    return realSetTimeout.apply(globalThis, arguments)
  }
  globalThis.clearTimeout = function (handle) {
    if (handle && typeof handle === 'object' && typeof handle.cancelled === 'boolean') {
      handle.cancelled = true
      return
    }
    return realClearTimeout.apply(globalThis, arguments)
  }
  globalThis.fetch = function (url, init) {
    return new Promise(function (resolve, reject) {
      const signal = init && init.signal
      const abort = function () { reject(new DOMException('aborted', 'AbortError')) }
      if (signal && signal.aborted === true) { abort(); return }
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', abort)
    })
  }
  try {
    return await fn()
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    globalThis.fetch = realFetch
  }
}

/** Mount the settings page against a caller-owned store so a test can drive and render it. */
function mountSettingsPage(world, store) {
  const api = slotApi(world, 'settings.section')
  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  return {
    api,
    render() { return renderDeep(section.component({ api: api, t: api.t })) },
  }
}

test('0.6.3 request deadline: a stalled Host reports transport timeout and the localized retry copy', async () => {
  // The mapping and the per-operation budgets are static contract; assert them before the behaviour.
  assert.match(source, /const REQUEST_TIMEOUT_MS = 20000/, 'page reads default to 20s')
  assert.match(source, /const PLAN_TIMEOUT_MS = 60000/, 'plan/candidates/usage/defer allow 60s')
  assert.match(source, /const LONG_REQUEST_TIMEOUT_MS = 600000/, 'delete/measure allow 10 minutes')
  assert.match(source, /request\(ROUTE\.delete, body, signal, LONG_REQUEST_TIMEOUT_MS\)/)
  assert.match(source, /request\(ROUTE\.measure, payload, controller\.signal, LONG_REQUEST_TIMEOUT_MS\)/)
  assert.match(source, /if \(error\.transport === 'timeout'\) return t\('error\.timeout'\)/)
  // 0.6.3 H: one manual controller + setTimeout; the timer and listener are released in dispose().
  assert.match(source, /function requestTimeoutGuard\(signal, timeoutMs\)/)
  assert.equal(/AbortSignal\.timeout\(/.test(source), false, 'the guard must not depend on AbortSignal.timeout')
  assert.equal(/AbortSignal\.any\(/.test(source), false, 'the guard must not depend on AbortSignal.any')
  assert.match(source, /dispose: function \(\) \{\n          clearTimeout\(timer\)/)
  assert.match(source, /\} finally \{\n        guard\.dispose\(\)/)

  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('trash')
  await store.loadTrash()

  // Make the deadline fire immediately: the guard must report it as OUR deadline, not a caller abort.
  await withImmediateRequestDeadline(async function () {
    await store.restoreEntry('20260101T000000Z-a-0001')
  })
  assert.equal(store.getSnapshot().actionError.transport, 'timeout', 'a deadline is its own transport value')

  const page = mountSettingsPage(world, store)
  const text = collectText(page.render())
  assert.match(text, /操作超时，请重试/, 'the trash banner shows the localized timeout copy')
  assert.match(text, /删除可能仍在后台执行/, 'the copy warns that the Host may still be executing')
  store.dispose()
})

test('0.6.3 selection cap: the 65th row is refused with a notice, and removing one allows another', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setWorkspaces(() => Array.from({ length: 70 }, (_, index) => workspaceRow('ws-' + index, 'proj-' + index, '/tmp/proj-' + index)))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()

  for (let index = 0; index < 64; index += 1) store.toggleSelect('ws-' + index)
  assert.equal(store.getSnapshot().selected.length, 64)
  assert.equal(store.getSnapshot().selectionNotice, false)
  store.toggleSelect('ws-64')
  assert.equal(store.getSnapshot().selected.length, 64, 'the 65th selection is refused, never queued')
  assert.equal(store.getSnapshot().selectionNotice, true)

  const page = mountSettingsPage(world, store)
  assert.match(collectText(page.render()), /一次复核最多 64 项/, 'the batch bar explains the refused click')

  store.toggleSelect('ws-0')
  assert.equal(store.getSnapshot().selected.length, 63)
  assert.equal(store.getSnapshot().selectionNotice, false, 'a successful add/remove clears the notice')
  store.toggleSelect('ws-64')
  assert.equal(store.getSnapshot().selected.length, 64, 'a free slot can be filled again')
  assert.equal(store.getSnapshot().selectionNotice, false)

  // The Sessions batch bar applies the same budget (one plan holds at most 64 targets).
  world.setSessions(() => Array.from({ length: 70 }, (_, index) => inventorySession('session-' + index)))
  await store.loadInventory()
  for (let index = 0; index < 64; index += 1) store.toggleSessionSelect('session-' + index)
  store.toggleSessionSelect('session-64')
  assert.equal(store.getSnapshot().selectedSessions.length, 64, 'the 65th Session is refused too')
  assert.equal(store.getSnapshot().selectionNotice, true)
  store.setTab('sessions')
  assert.match(collectText(page.render()), /一次复核最多 64 项/, 'the Sessions batch bar explains it as well')
  store.clearSessionSelection()
  assert.equal(store.getSnapshot().selectionNotice, false, 'clearing the batch clears the notice')
  store.dispose()
})

test('0.6.3 trim: a TOO_MANY_TARGETS failure keeps the first 64 planned targets and re-plans', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  const targets = Array.from({ length: 65 }, (_, index) => ({ kind: 'session', id: 'session-' + index, title: 'session-' + index }))
  api.openDialog(targets)
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'oversized review fails locally')
  assert.equal(api.dialogStore.getSnapshot().error.code, 'TOO_MANY_TARGETS')
  assert.equal(world.calls.some((call) => call.url.endsWith('cleanup.plan')), false, 'nothing is sent over the limit')

  const trim = findButtonByText(renderDeep(overlay.component({ api: api, t: api.t })), '保留前 64 项并重新复核')
  assert.ok(trim, 'the failed view offers the self-rescue control instead of a dead end')
  await trim.props.onClick()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'trimmed review')
  assert.equal(api.dialogStore.getSnapshot().selection.length, 64)
  const planCall = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1)
  assert.equal(planCall.body.targets.length, 64, 'the trimmed plan names exactly the budget')
  assert.deepEqual(planCall.body.targets[0], { kind: 'session', id: 'session-0' })
  assert.deepEqual(planCall.body.targets.at(-1), { kind: 'session', id: 'session-63' })
  api.disposeDialog()
})

test('0.7.0 success: a trashed result closes the review with a toast, not a done summary', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'trashed', error: null, movedTo: '/tmp/trash/b', entryId: 'entry-b', bytes: 10 },
      ],
      totals: { trashed: 2, deleted: 0, failed: 0, bytes: 20 },
    },
  }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  const page = mountSettingsPage(world, store)
  const timer = spyDoneTimer()
  try {
    api.openDialog([
      { kind: 'session', id: 'session-a', title: 'session-a' },
      { kind: 'session', id: 'session-b', title: 'session-b' },
    ], { surface: 'settings', mode: 'trash' })
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'review closes after success', 5000)
    const successes = world.notices.filter((notice) => notice.success === true)
    assert.equal(successes.length, 1, 'success is reported with one toast')
    assert.match(successes[0].text, /已移入回收站 2 项/)
    assert.equal(timer.armed().length, 0, 'no success summary or dwell timer is left behind')
    assert.equal(api.dialogStore.getSnapshot().result, null, 'the done summary is not retained')
    assert.doesNotMatch(collectText(page.render()), /删除完成/, 'the settings surface shows no success description')
    assert.equal(world.calls.some((call) => call.url === 'session.refresh'), true, 'the session catalog is refreshed after a delete')
  } finally {
    timer.restore()
  }
  store.dispose()
})

// =============================================================================================
// 0.6.5 reliability review (§2/§5): result restore journal, batch
// merging, per-restore failure reasons and the failed-item re-review.
// =============================================================================================

test('0.6.5 done: a partial result undoes only the items the result proves are in the trash', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        // The payload moved but the registration write failed: the entry id proves it is recoverable.
        { kind: 'session', id: 'session-b', status: 'failed', error: { code: 'IO_ERROR', message: 'metadata write failed' }, movedTo: '/tmp/trash/b', entryId: 'entry-b', bytes: 10 },
        // Never moved: it must not be part of the undo walk.
        { kind: 'session', id: 'session-c', status: 'failed', error: { code: 'SESSION_LIVE', message: 'held' }, movedTo: null, entryId: null, bytes: 0 },
      ],
      totals: { trashed: 1, deleted: 0, failed: 2, bytes: 20 },
    },
  }))
  world.setRestoreResponse(() => ({ ok: true, restoredTo: '/tmp/x', reRegistered: false, stateRestored: null, warnings: [] }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  const page = mountSettingsPage(world, store)
  const timer = spyDoneTimer()
  try {
    api.openDialog([
      { kind: 'session', id: 'session-a', title: 'session-a' },
      { kind: 'session', id: 'session-b', title: 'session-b' },
      { kind: 'session', id: 'session-c', title: 'session-c' },
    ], { surface: 'settings' })
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    assert.equal(world.notices.some((notice) => notice.success === true), false, 'a partial result keeps the result view instead of a toast')

    const doneText = collectText(page.render())
    assert.match(doneText, /可从下方撤销/, 'a partial result explains that undo only covers the moved items')
    assert.ok(findButtonByText(page.render(), '撤销删除'), 'a partial result still offers Undo')
    assert.ok(findButtonByText(page.render(), '打开回收站'), 'the settings copy can still open the Trash tab')

    await findButtonByText(page.render(), '撤销删除').props.onClick()
    const restoreCalls = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore'))
    assert.deepEqual(restoreCalls.map((call) => call.body), [{ entryId: 'entry-a' }, { entryId: 'entry-b' }], 'only the proven moved entries are restored')
    assert.deepEqual(api.dialogStore.getSnapshot().undoResult, { ok: 2, failed: 0 })
  } finally {
    timer.restore()
  }
  store.dispose()
})

test('0.6.5 undo: a failed restore reports its reason, and the retry re-sends only that entry', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'trashed', error: null, movedTo: '/tmp/trash/b', entryId: 'entry-b', bytes: 10 },
        { kind: 'session', id: 'session-c', status: 'trashed', error: null, movedTo: '/tmp/trash/c', entryId: 'entry-c', bytes: 10 },
        { kind: 'session', id: 'session-d', status: 'failed', error: { code: 'IO_ERROR', message: 'not moved' }, movedTo: null, entryId: null, bytes: 0 },
      ],
      totals: { trashed: 3, deleted: 0, failed: 1, bytes: 30 },
    },
  }))
  let restoreCalls = 0
  world.setRestoreResponse(() => {
    restoreCalls += 1
    // First walk: a and c restore, b fails. Retry: b succeeds.
    if (restoreCalls === 2) return { ok: false, error: { code: 'RESTORE_ORIGINAL_EXISTS', message: 'exists' } }
    return { ok: true, restoredTo: '/tmp/x', reRegistered: false, stateRestored: null, warnings: [] }
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  const page = mountSettingsPage(world, store)
  const timer = spyDoneTimer()
  try {
    api.openDialog([
      { kind: 'session', id: 'session-a', title: 'session-a' },
      { kind: 'session', id: 'session-b', title: 'session-b' },
      { kind: 'session', id: 'session-c', title: 'session-c' },
    ], { surface: 'settings' })
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)

    await findButtonByText(page.render(), '撤销删除').props.onClick()
    assert.deepEqual(api.dialogStore.getSnapshot().undoResult, { ok: 2, failed: 1 })
    let text = collectText(page.render())
    assert.match(text, /原路径已存在/, 'the failed restore names its localized reason')
    assert.match(text, /旧会话/, 'the failed restore names the affected item')
    assert.match(text, /已恢复 2 项到原位置/)

    const retry = findButtonByText(page.render(), '重试失败的 1 项恢复')
    assert.ok(retry, 'a failed restore offers a retry that covers only the failure')
    await retry.props.onClick()
    const bodies = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).map((call) => call.body)
    assert.deepEqual(bodies, [
      { entryId: 'entry-a' }, { entryId: 'entry-b' }, { entryId: 'entry-c' }, { entryId: 'entry-b' },
    ], 'the retry never repeats a successful restore')
    assert.deepEqual(api.dialogStore.getSnapshot().undoResult, { ok: 3, failed: 0 })
    text = collectText(page.render())
    assert.match(text, /已恢复 3 项到原位置/, 'the summary keeps the successes from the first walk')
  } finally {
    timer.restore()
  }
  store.dispose()
})

test('0.6.5 clear: batch results merge their trash entries so one undo restores each moved log once', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: candidateRows(65).concat([{ id: 'live-1', cwd: '/tmp/l1', deletable: false }]),
    total: 66,
    truncated: false,
    totals: { count: 66, bytes: 0 },
  }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({
        kind: item.kind,
        id: item.id,
        status: 'trashed',
        error: null,
        movedTo: '/tmp/trash/' + item.id,
        entryId: 'entry-' + item.id,
        bytes: item.bytes,
      })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  world.setRestoreResponse(() => ({ ok: true, restoredTo: '/tmp/x', reRegistered: false, stateRestored: null, warnings: [] }))
  const timer = spyDoneTimer()
  try {
    clearMenuAction(world).run()
    const api = slotApi(world, 'shell.overlay')
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 8000)
    assert.equal(world.notices.some((notice) => notice.success === true), false, 'a clear with residue keeps the result view instead of a toast')
    const journal = api.dialogStore.getSnapshot().clear.restore
    assert.equal(journal.moved, 65, 'both batches are folded into the restore journal')
    assert.equal(journal.entries.length, 65, 'no entry id is lost or duplicated across batches')

    await findButtonByText(renderDeep(world.registrations.find((entry) => entry.options.name === 'shell.overlay').component({ api: api, t: api.t })), '撤销删除').props.onClick()
    const bodies = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).map((call) => call.body.entryId)
    assert.equal(bodies.length, 65, 'every moved log is restored once')
    assert.equal(new Set(bodies).size, 65, 'the batched undo never restores one entry twice')
    assert.deepEqual(api.dialogStore.getSnapshot().undoResult, { ok: 65, failed: 0 })
  } finally {
    timer.restore()
  }
})

test('0.6.5 truncation: moved items without an entry id are reported instead of claiming a full restore', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'trashed', error: null, movedTo: '/tmp/trash/b', entryId: '', bytes: 10 },
        { kind: 'session', id: 'session-c', status: 'failed', error: { code: 'IO_ERROR', message: 'not moved' }, movedTo: null, entryId: null, bytes: 0 },
      ],
      totals: { trashed: 2, deleted: 0, failed: 1, bytes: 20 },
    },
  }))
  world.setRestoreResponse(() => ({ ok: true, restoredTo: '/tmp/x', reRegistered: false, stateRestored: null, warnings: [] }))
  const api = slotApi(world, 'shell.overlay')
  const timer = spyDoneTimer()
  try {
    api.openDialog([
      { kind: 'session', id: 'session-a', title: 'session-a' },
      { kind: 'session', id: 'session-b', title: 'session-b' },
    ])
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    assert.match(collectText(overlay.component({ api: api, t: api.t })), /1 项已移动但无法定位回收站条目/, 'the body names the moved but unaddressable item')

    await findButtonByText(overlay.component({ api: api, t: api.t }), '撤销删除').props.onClick()
    assert.deepEqual(world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).map((call) => call.body), [{ entryId: 'entry-a' }])
    const text = collectText(overlay.component({ api: api, t: api.t }))
    assert.match(text, /已恢复 1 项到原位置/)
    assert.doesNotMatch(text, /已恢复 2 项到原位置/, 'it never claims every moved item came back')
    assert.match(text, /1 项已移动但无法定位回收站条目/, 'the unaddressable item stays visible after the undo')
  } finally {
    timer.restore()
  }
  api.disposeDialog()
})

test('0.6.5 truncation: a journal past the one-click cap reports the remainder it does not undo', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const items = []
  for (let index = 0; index < 513; index += 1) {
    items.push({ kind: 'session', id: 'session-' + index, status: 'trashed', error: null, movedTo: '/tmp/trash/' + index, entryId: 'entry-' + index, bytes: 1 })
  }
  items.push({ kind: 'session', id: 'session-failed', status: 'failed', error: { code: 'IO_ERROR', message: 'not moved' }, movedTo: null, entryId: null, bytes: 0 })
  world.setDeleteResponse(() => ({ ok: true, result: { items, totals: { trashed: 513, deleted: 0, failed: 1, bytes: 513 } } }))
  const api = slotApi(world, 'shell.overlay')
  const timer = spyDoneTimer()
  try {
    api.openDialog([{ kind: 'session', id: 'session-0', title: 'session-0' }])
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    const text = collectText(overlay.component({ api: api, t: api.t }))
    assert.match(text, /另有 1 项已移入回收站，未包含在这里的撤销中/, 'the body says which moved items this undo does not cover')
  } finally {
    timer.restore()
  }
  api.disposeDialog()
})

test('0.6.5 clear: an unmoved batch failure survives the folded summary and re-reviews its exact target', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(65), total: 65, truncated: false, totals: { count: 65, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  let deleteCalls = 0
  world.setDeleteResponse(() => {
    deleteCalls += 1
    // The first batch trashes; the last Session's batch fails without moving anything.
    const items = lastPlan.items.map((item) => (deleteCalls === 1
      ? { kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, entryId: 'entry-' + item.id, bytes: item.bytes }
      : { kind: item.kind, id: item.id, status: 'failed', error: { code: 'SESSION_LIVE', message: 'held' }, movedTo: null, entryId: null, bytes: item.bytes }))
    const trashed = deleteCalls === 1 ? items.length : 0
    return { ok: true, result: { items, totals: { trashed: trashed, deleted: 0, failed: items.length - trashed, bytes: 0 } } }
  })
  const api = slotApi(world, 'shell.overlay')
  const timer = spyDoneTimer()
  try {
    clearMenuAction(world).run()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 8000)
    const journal = api.dialogStore.getSnapshot().clear.restore
    assert.equal(journal.entries.length, 64, 'the trashed batch stays recoverable')
    assert.deepEqual(journal.failedItems.map((item) => item.id), ['session-64'], 'the unmoved failure is kept with its exact id')

    const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    const button = findButtonByText(overlay.component({ api: api, t: api.t }), '复核失败项（1）')
    assert.ok(button, 'the folded summary offers the failed-item re-review')
    button.props.onClick()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing === false, 're-review')
    const body = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1).body
    assert.deepEqual(body.targets, [{ kind: 'session', id: 'session-64' }])
    assert.equal(body.includeSessions, false)
    assert.equal(body.includeDescendants, false)
  } finally {
    timer.restore()
  }
  api.disposeDialog()
})

test('0.6.5 review failed: unmoved failures re-plan their exact targets, keeping the mode and no wider scope', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'failed', error: { code: 'SESSION_LIVE', message: 'held' }, movedTo: null, entryId: null, bytes: 0 },
        { kind: 'workspace-dir', id: 'ws-1', status: 'failed', error: { code: 'WORKSPACE_HAS_LIVE_SESSIONS', message: 'held' }, movedTo: null, entryId: null, bytes: 0 },
        // Moved but with a failed registration write: recoverable, so it is not a re-review target.
        { kind: 'session', id: 'session-c', status: 'failed', error: { code: 'IO_ERROR', message: 'metadata write failed' }, movedTo: '/tmp/trash/c', entryId: 'entry-c', bytes: 10 },
      ],
      totals: { trashed: 1, deleted: 0, failed: 3, bytes: 20 },
    },
  }))
  const api = slotApi(world, 'shell.overlay')
  const timer = spyDoneTimer()
  try {
    api.openDialog([
      { kind: 'session', id: 'session-a', title: 'session-a' },
      { kind: 'session', id: 'session-b', title: 'session-b' },
      { kind: 'workspace', id: 'ws-1', title: 'proj-a' },
    ])
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.setDialogMode('permanent')
    await waitFor(() => api.dialogStore.getSnapshot().mode === 'permanent' && api.dialogStore.getSnapshot().refreshing === false, 'permanent re-plan')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)

    const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    const button = findButtonByText(overlay.component({ api: api, t: api.t }), '复核失败项（2）')
    assert.ok(button, 'unmoved failures offer a re-review instead of replaying the consumed plan')
    const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
    button.props.onClick()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing === false, 're-review')
    const planCalls = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))
    assert.equal(planCalls.length, planCallsBefore + 1, 'the re-review asks for a fresh plan')
    const body = planCalls.at(-1).body
    assert.deepEqual(body.targets, [{ kind: 'session', id: 'session-b' }, { kind: 'workspace', id: 'ws-1' }], 'only the exact unmoved failures are re-planned')
    assert.equal(body.mode, 'permanent', 'the user-chosen mode is kept')
    assert.equal(body.includeSessions, false, 'a workspace failure does not silently sweep in its Session history')
    assert.equal(body.includeDescendants, false, 'a Session failure does not silently expand its subagent family')
  } finally {
    timer.restore()
  }
  api.disposeDialog()
})

test('0.6.5 undo busy: the result cannot be closed mid-restore, and cancel keeps the completed restores', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'trashed', error: null, movedTo: '/tmp/trash/b', entryId: 'entry-b', bytes: 10 },
        { kind: 'session', id: 'session-c', status: 'failed', error: { code: 'IO_ERROR', message: 'not moved' }, movedTo: null, entryId: null, bytes: 0 },
      ],
      totals: { trashed: 2, deleted: 0, failed: 1, bytes: 20 },
    },
  }))
  const baseFetch = globalThis.fetch
  let releaseRestore = null
  let restoreRequests = 0
  globalThis.fetch = function (url, init) {
    if (String(url).endsWith('cleanup.trash.restore')) {
      restoreRequests += 1
      return new Promise(function (resolve, reject) {
        const signal = init && init.signal
        const onAbort = function () { reject(new DOMException('aborted', 'AbortError')) }
        if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort)
        releaseRestore = function (payload) {
          if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
          resolve({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) })
        }
      })
    }
    return baseFetch(url, init)
  }
  const api = slotApi(world, 'shell.overlay')
  const timer = spyDoneTimer()
  try {
    api.openDialog([
      { kind: 'session', id: 'session-a', title: 'session-a' },
      { kind: 'session', id: 'session-b', title: 'session-b' },
    ])
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    const walk = findButtonByText(overlay.component({ api: api, t: api.t }), '撤销删除').props.onClick()
    await waitFor(() => api.dialogStore.getSnapshot().undoBusy === true && restoreRequests === 1, 'restore walk in flight')

    api.dismissDialog()
    assert.equal(api.dialogStore.getSnapshot().phase, 'done', 'closing is disabled while the restore walk runs')
    const bushed = overlay.component({ api: api, t: api.t })
    const doneButton = findAll(bushed, (element) => element && element.type === 'button' && collectText(element).trim() === '完成')[0]
    assert.ok(doneButton, 'the Done control is still rendered')
    assert.equal(doneButton.props.disabled, true, 'Done is disabled while the restore walk runs')

    const cancel = findButtonByText(bushed, '取消撤销')
    assert.ok(cancel, 'a long restore walk can be cancelled explicitly')
    cancel.props.onClick()
    if (releaseRestore !== null) releaseRestore({ ok: true, restoredTo: '/tmp/x' })
    await walk
    const settled = api.dialogStore.getSnapshot()
    assert.equal(settled.undoBusy, false)
    assert.deepEqual(settled.undoResult, { ok: 0, failed: 2 })
    assert.match(collectText(overlay.component({ api: api, t: api.t })), /请求已取消/, 'the cancelled restores keep a reason and stay retryable')
  } finally {
    globalThis.fetch = baseFetch
    timer.restore()
  }
  api.disposeDialog()
})

test('0.6.5 done footer: the overlay copy has no internal Trash jump because DSH exposes no public settings entry', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-c', status: 'failed', error: { code: 'IO_ERROR', message: 'not moved' }, movedTo: null, entryId: null, bytes: 0 },
      ],
      totals: { trashed: 1, deleted: 0, failed: 1, bytes: 10 },
    },
  }))
  const api = slotApi(world, 'shell.overlay')
  const timer = spyDoneTimer()
  try {
    api.openDialog([{ kind: 'session', id: 'session-a', title: 'session-a' }])
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
    const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    const tree = overlay.component({ api: api, t: api.t })
    assert.ok(findButtonByText(tree, '撤销删除'), 'the overlay keeps the actionable undo')
    assert.equal(findButtonByText(tree, '打开回收站'), null, 'the overlay has no page store to switch to the Trash tab')
    assert.match(collectText(tree), /可在“存储清理 → 回收站”中恢复/, 'it points at the panel native Trash entry instead')
  } finally {
    timer.restore()
  }
  api.disposeDialog()
})

test('0.6.3 search: the Sessions tab matches title/id/cwd, shows shown/total/matched and restores on clear', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  const page = mountSettingsPage(world, store)

  store.setSessionSearch('重构')
  let tree = page.render()
  assert.equal(elementsByClass(tree, 'dsh-cleanup-item').length, 1, 'the sidebar title matches')
  assert.match(collectText(tree), /已显示 1 \/ 共 2 · 匹配 1/, 'the count line reports shown/total/matched')

  store.setSessionSearch('session-b')
  assert.equal(elementsByClass(page.render(), 'dsh-cleanup-item').length, 1, 'the raw id matches')

  store.setSessionSearch('/tmp/proj-b')
  assert.equal(elementsByClass(page.render(), 'dsh-cleanup-item').length, 1, 'the cwd matches')

  // Changing the search restarts paging and drops a selection that the new list may not show.
  store.toggleSessionSelect('session-a')
  store.showMoreSessions()
  assert.ok(store.getSnapshot().sessionLimit > 300)
  store.setSessionSearch('proj')
  assert.deepEqual(store.getSnapshot().selectedSessions, [], 'a new search drops the batch selection')
  assert.equal(store.getSnapshot().sessionLimit, 300, 'a new search restarts paging')

  store.setSessionSearch('nothing-matches-this')
  tree = page.render()
  assert.match(collectText(tree), /没有匹配的会话/)
  assert.ok(findButtonByText(tree, '清除搜索'), 'the empty search state offers a clear action')

  store.setSessionSearch('')
  assert.equal(elementsByClass(page.render(), 'dsh-cleanup-item').length, 2, 'clearing the search restores every row')
  store.dispose()
})

test('0.6.3 sort: inactive orders by last activity ascending and the row shows that same stamp', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  const page = mountSettingsPage(world, store)

  // The harness catalog stamps session-a at 300 and session-b at 100.
  store.setSessionSort('inactive')
  const titles = elementsByClass(page.render(), 'dsh-cleanup-item-title').map((element) => collectText(element))
  assert.deepEqual(titles, ['旧会话', '重构登录流程'], 'the least recently active Session comes first')

  const tree = page.render()
  assert.match(collectText(tree), /最近活动 /, 'the row meta shows the last-activity stamp')
  const activity = findAll(tree, (element) => element && element.type === 'span' && /最近活动 /.test(collectText(element)))[0]
  assert.ok(activity)
  assert.match(String(activity.props.title), /创建于 /, 'the created-at stamp stays available on hover')
  store.dispose()
})

test('0.6.3 trash: RESTORE_ORIGINAL_EXISTS offers restore-as-copy and reports re-registration/state/warnings', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setWorkspaces(() => [workspaceRow('ws-a', 'proj', '/tmp/proj')])
  world.setTrashEntries(() => [
    { id: 'entry-1', kind: 'workspace-dir', title: 'proj', originalPath: '/tmp/proj', movedAt: 1, bytes: 10, files: 1, dirs: 0, restorable: false, restorableCode: 'RESTORE_ORIGINAL_EXISTS' },
    { id: 'entry-2', kind: 'session', title: 'sess', originalPath: '/tmp/sessions/a.jsonl', movedAt: 1, bytes: 5, files: 1, dirs: 0, restorable: false, restorableCode: 'RESTORE_ORIGINAL_EXISTS' },
  ])
  world.setRestoreResponse(() => ({
    ok: true,
    restoredTo: '/tmp/proj (restored)',
    reRegistered: true,
    stateRestored: { pinned: true, archived: false },
    warnings: ['registry unavailable'],
  }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  await store.loadTrash()
  store.setTab('trash')
  const page = mountSettingsPage(world, store)

  const siblingButtons = findAll(page.render(), (element) => element && element.type === 'button' && collectText(element) === '恢复为副本')
  assert.equal(siblingButtons.length, 1, 'only the workspace entry offers restore-as-copy')
  await siblingButtons[0].props.onClick()
  await waitFor(() => store.getSnapshot().actionNotice !== null, 'restore notice')
  const restoreCall = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).at(-1)
  assert.deepEqual(restoreCall.body, { entryId: 'entry-1', restoreMode: 'sibling' }, 'the sibling mode is explicit on the wire')

  const text = collectText(page.render())
  assert.match(text, /已重新注册工作区/)
  assert.match(text, /置顶状态已恢复/)
  assert.match(text, /恢复到 /)
  assert.match(text, /registry unavailable/, 'Host warnings are shown, not swallowed')
  store.dispose()
})

test('0.6.3 settings: a save warning is localized by code and only falls back to the Host message when unknown', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  await store.loadSettings()
  store.setSettingsField('trashRetentionDays', '60')
  world.setSettingsSetResponse(() => ({
    ok: true,
    settings: Object.assign({}, world.settingsValues(), { trashRetentionDays: 60 }),
    defaults: null,
    persisted: true,
    warnings: [
      { code: 'EXISTING_DATA_STAYS', field: 'trashRetentionDays', message: 'Existing trashRetentionDays data stays at the old location.' },
      { code: 'FUTURE_CODE', field: null, message: 'A warning this build does not know.' },
    ],
  }))
  await store.saveSettings()
  await waitFor(() => store.getSnapshot().settingsStatus !== null, 'saved status')
  store.setTab('settings')
  const page = mountSettingsPage(world, store)
  const text = collectText(page.render())
  assert.match(text, /回收站保留天数 的旧数据仍留在原位置/, 'a known code uses the localized field label')
  assert.doesNotMatch(text, /Existing trashRetentionDays data/, 'the English Host sentence is not shown')
  assert.match(text, /A warning this build does not know/, 'an unknown code falls back to the Host message')
  store.dispose()
})

test('0.6.3 page header: summary chips, data freshness, trash badge and the refresh spinner', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setWorkspaces(() => [workspaceRow('ws-a', 'proj', '/tmp/proj')])
  world.setTrashSummary(() => ({ root: '/home/.dsh/trash', entries: 3, bytes: 3072 }))
  world.setDeferredSummary(() => ({ count: 2, retained: 0, lastRun: null }))
  world.setCapabilities({ usage: false, projectionCache: false, openPath: false })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  const page = mountSettingsPage(world, store)

  // Before the first load the header already shows the refresh spinner / aria-busy.
  const loadingTree = page.render()
  assert.equal(elementsByClass(loadingTree, 'dsh-cleanup-spinner').length >= 1, true, 'refreshing shows a spinner')
  assert.equal(findButtonByText(loadingTree, '刷新').props['aria-busy'], 'true')

  await store.loadInventory()
  const tree = page.render()
  const text = collectText(tree)
  assert.match(text, /工作区 1/, 'the summary counts workspaces')
  assert.match(text, /会话 2/, 'the summary counts sessions')
  assert.match(text, /回收站 3 项 · 3 KB/, 'the summary carries the trash entry count and size')
  assert.match(text, /待删 2/, 'the summary reports the queued deletions')
  assert.match(text, /数据更新于 /, 'the header states the data timestamp')
  const badge = elementsByClass(tree, 'dsh-cleanup-tab-badge')[0]
  assert.ok(badge, 'the Trash tab carries a count badge')
  assert.equal(collectText(badge), '3')
  store.dispose()
})

test('0.6.3 delete deadline: the failed view says the Host may still be executing the deletion', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'session-a' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')

  await withImmediateRequestDeadline(async function () {
    await api.confirmDelete()
  })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed', 'failed phase')
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.failureStage, 'delete')
  assert.equal(state.error.transport, 'timeout')
  const text = collectText(renderDeep(overlay.component({ api: api, t: api.t })))
  assert.match(text, /操作超时，请重试/)
  assert.match(text, /不要直接重复删除/, 'the delete-stage failed view adds the dedicated warning line')
  api.disposeDialog()
})

// =============================================================================================
// 0.6.3 review (§D–H): debounce, stop/measure progress, page prefs, audit.
// =============================================================================================

test('0.6.3 debounce: three edits send one plan and the selection stays interactive while it runs', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'session', id: 'session-a', title: '会话 A' },
    { kind: 'session', id: 'session-b', title: '会话 B' },
    { kind: 'session', id: 'session-c', title: '会话 C' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length

  // Hold the coalesced plan open so the "refreshing" render can be inspected.
  let releasePlan = null
  world.setPlanResponse((body) => new Promise(function (resolve) {
    releasePlan = function () { resolve({ ok: true, plan: planEchoingTargets(body) }) }
  }))

  api.setDialogSelection('session:session-b', false)
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a', 'session:session-c'], 'the UI updates immediately')
  api.setDialogSelection('session:session-c', false)
  api.setDialogSelection('session:session-b', true)
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-a', 'session:session-b'])
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, planCallsBefore, 'rapid edits send no request yet')
  await sleep(100)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, planCallsBefore, 'still inside the debounce window')

  await waitFor(() => world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length === planCallsBefore + 1, 'one coalesced plan', 3000)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing === true, 'refreshing state')

  const tree = renderDeep(overlay.component({ api: api, t: api.t }))
  const rowBoxes = elementsByClass(tree, 'dsh-cleanup-target').map((row) => findAll(row, (element) => element && element.type === 'input' && element.props && element.props.type === 'checkbox')[0])
  assert.ok(rowBoxes.length >= 2)
  assert.equal(rowBoxes[0].props.disabled, false, 'row checkboxes stay interactive while the plan is recomputed')
  assert.equal(findButtonByText(tree, '永久删除（不可恢复）').props.disabled, true, 'the destructive button waits for the fresh plan')
  const modeRadios = findAll(tree, (element) => element && element.type === 'input' && element.props && element.props.type === 'radio')
  assert.ok(modeRadios.length >= 1)
  assert.equal(modeRadios[0].props.disabled, true, 'mode switches that change deletion semantics stay locked')

  // The 4th edit during the in-flight plan is accepted and coalesced into one follow-up plan.
  api.setDialogSelection('session:session-a', false)
  assert.deepEqual(api.dialogStore.getSnapshot().selection, ['session:session-b'])
  releasePlan()
  await waitFor(() => world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length === planCallsBefore + 2, 'the 4th edit re-plans once', 3000)
  releasePlan()
  await waitFor(() => api.dialogStore.getSnapshot().refreshing === false && api.dialogStore.getSnapshot().plan !== null, 'settled plan', 3000)
  assert.deepEqual(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).at(-1).body.targets, [{ kind: 'session', id: 'session-b' }])
  api.disposeDialog()
})

test('0.6.3 typed confirmation: kept while the expected name is unchanged, cleared with a notice when it changes', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({
    ok: true,
    plan: Object.assign(planEchoingTargets(body), {
      mode: 'permanent',
      allowPermanentDeletion: true,
      confirmation: { kind: 'typed-name', expected: body.targets[0].id, label: body.targets[0].id },
    }),
  }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'workspace', id: 'ws-a', title: 'A' },
    { kind: 'workspace', id: 'ws-b', title: 'B' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.setTypedText('ws-a')
  assert.equal(api.dialogStore.getSnapshot().typed, 'ws-a')

  // Narrowing to the same directory keeps the typed name.
  api.setDialogSelection('workspace:ws-b', false)
  await waitFor(() => {
    const state = api.dialogStore.getSnapshot()
    return state.refreshing !== true && state.plan !== null && state.plan.targets.length === 1
  }, 'narrowed permanent plan')
  assert.equal(api.dialogStore.getSnapshot().typed, 'ws-a', 'the same expected name keeps the input')
  assert.equal(api.dialogStore.getSnapshot().typedReset, false)

  // Switching which folder is reviewed changes `confirmation.expected`: clear and explain.
  api.setDialogSelection('workspace:ws-a', false)
  api.setDialogSelection('workspace:ws-b', true)
  await waitFor(() => {
    const state = api.dialogStore.getSnapshot()
    return state.refreshing !== true && state.plan !== null && state.plan.targets.length === 1 && state.plan.targets[0].id === 'ws-b'
  }, 'plan for the other folder')
  assert.equal(api.dialogStore.getSnapshot().typed, '', 'a different expected name clears the input')
  assert.equal(api.dialogStore.getSnapshot().typedReset, true)
  assert.match(collectText(renderDeep(overlay.component({ api: api, t: api.t }))), /重新输入/, 'the review explains the reset')
  api.disposeDialog()
})

test('0.6.3 clear: stop-after-batch ends the walk between batches and the result says so', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(130), total: 130, truncated: false, totals: { count: 130, bytes: 0 } }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  let releaseDelete = null
  world.setDeleteResponse(() => new Promise(function (resolve) {
    releaseDelete = function () {
      resolve({
        ok: true,
        result: {
          items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
          totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
        },
      })
    }
  }))
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'deleting', 'deleting phase')

  const deletingTree = renderDeep(overlay.component({ api: api, t: api.t }))
  assert.match(collectText(deletingTree), /共 130 条/, 'progress uses the pre-flight total as its denominator')
  assert.ok(findButtonByText(deletingTree, '完成本批后停止'), 'the stop control is offered while a clear runs')

  api.requestClearStop()
  assert.equal(api.dialogStore.getSnapshot().clear.stopRequested, true, 'the request only sets the flag')
  api.requestClearStop()
  assert.equal(api.dialogStore.getSnapshot().clear.stopRequested, true, 'a second click is a no-op')

  releaseDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.clear.stop.code, 'stopped')
  assert.equal(state.clear.stop.remaining, 66, 'the unexecuted queue is reported as remaining')
  const plansAtDone = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  await sleep(500)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, plansAtDone, 'no further batch is planned after the stop')
  const doneText = collectText(renderDeep(overlay.component({ api: api, t: api.t })))
  assert.match(doneText, /已停止清空/)
  assert.match(doneText, /在本批结束后停止/)
  api.disposeDialog()
})

test('0.6.3 measure: serial chunks of at most 200 ids, stop between chunks, results merge', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => Array.from({ length: 450 }, (_, index) => inventorySession('m-' + index)))
  world.setMeasureResponse((body) => {
    const sessions = {}
    const workspaces = {}
    for (const id of (body.sessionIds || [])) sessions[id] = { bytes: 1, files: 1 }
    for (const id of (body.workspaceIds || [])) workspaces[id] = { bytes: 2, files: 1, dirs: 0, truncated: false }
    return { ok: true, workspaces: workspaces, sessions: sessions }
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  const page = mountSettingsPage(world, store)
  const ids = Array.from({ length: 450 }, (_, index) => 'm-' + index)

  // Stop while the first chunk is on the wire: it lands, no second chunk is sent.
  const stopped = store.measure({ sessionIds: ids })
  store.stopMeasure()
  await stopped
  let measureCalls = world.calls.filter((call) => call.url.endsWith('cleanup.measure'))
  assert.equal(measureCalls.length, 1, 'stopping between chunks sends exactly one request')
  assert.ok(measureCalls[0].body.sessionIds.length <= 200, 'a chunk never exceeds 200 ids')
  let state = store.getSnapshot()
  assert.deepEqual(state.measureProgress, { done: 200, total: 450 })
  assert.equal(state.measureNotice, 'stopped')
  assert.equal(state.measuring, false)
  assert.equal(Object.keys(state.measured.sessions).length, 200, 'the finished chunk is kept')
  assert.match(collectText(page.render()), /已停止测量/)

  // A full run walks the remaining ids in serial chunks and merges them all.
  await store.measure({ sessionIds: ids })
  measureCalls = world.calls.filter((call) => call.url.endsWith('cleanup.measure'))
  assert.equal(measureCalls.length, 4, 'one stopped chunk plus three serial chunks')
  assert.deepEqual(measureCalls.slice(1).map((call) => call.body.sessionIds.length), [200, 200, 50])
  state = store.getSnapshot()
  assert.equal(state.measureNotice, null)
  assert.deepEqual(state.measureProgress, { done: 450, total: 450 })
  assert.equal(Object.keys(state.measured.sessions).length, 450)
  store.dispose()
})

test('0.6.3 measure: a failed chunk keeps the earlier sizes and stops the walk', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setSessions(() => Array.from({ length: 400 }, (_, index) => inventorySession('f-' + index)))
  let calls = 0
  world.setMeasureResponse((body) => {
    calls += 1
    if (calls === 2) return { ok: false, error: { code: 'IO_ERROR', message: 'cannot read' } }
    const sessions = {}
    for (const id of (body.sessionIds || [])) sessions[id] = { bytes: 1, files: 1 }
    return { ok: true, workspaces: {}, sessions: sessions }
  })
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  await store.measure({ sessionIds: Array.from({ length: 400 }, (_, index) => 'f-' + index) })
  const state = store.getSnapshot()
  assert.equal(state.measuring, false)
  assert.equal(state.measureError.code, 'IO_ERROR')
  assert.equal(Object.keys(state.measured.sessions).length, 200, 'the first chunk is preserved')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.measure')).length, 2, 'the failing chunk ends the walk')
  store.setTab('sessions')
  store.setSessionSearch('another scope')
  await store.retryMeasure()
  const retried = world.calls.filter((call) => call.url.endsWith('cleanup.measure'))
  assert.equal(retried.length, 3)
  assert.deepEqual(retried[2].body, retried[1].body, 'retry keeps the failed scope even when the current tab has changed')
  assert.equal(store.getSnapshot().measureError, null)
  store.dispose()
})

test('0.6.3 page prefs: validated restore, corrupt fallback and setter persistence', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const KEY = 'dsh-cleanup.pagePrefs'
  const previousLocalStorage = globalThis.localStorage
  const bag = new Map()
  globalThis.localStorage = {
    getItem: (key) => (bag.has(key) ? bag.get(key) : null),
    setItem: (key, value) => { bag.set(key, String(value)) },
    removeItem: (key) => { bag.delete(key) },
  }
  try {
    // A stored layout restores field by field.
    bag.set(KEY, JSON.stringify({
      tab: 'trash',
      sessionSort: 'inactive',
      sessionFilter: 'archived',
      sessionWorkspace: 'ws-a',
      sessionLimit: 600,
    }))
    let store = slotApi(world, 'settings.section').createPageStore()
    let state = store.getSnapshot()
    assert.equal(state.tab, 'trash')
    assert.equal(state.sessionSort, 'inactive')
    assert.equal(state.sessionFilter, 'archived')
    assert.equal(state.sessionWorkspace, 'ws-a')
    assert.equal(state.sessionLimit, 600)
    // A restored non-default tab must load its own data on mount instead of showing a skeleton.
    await store.loadInventory()
    await waitFor(() => world.calls.some((call) => call.url.endsWith('cleanup.trash.list')), 'restored tab loads the trash list')
    // The default fake inventory has no workspaces: a stale workspace filter falls back and the
    // corrected layout is written back.
    assert.equal(store.getSnapshot().sessionWorkspace, '', 'unknown workspace filter falls back to all')
    assert.equal(JSON.parse(bag.get(KEY)).sessionWorkspace, '', 'the fallback is persisted')

    // Setters write the layout back (never selection/search/drafts).
    store.setSessionSort('oldest')
    store.showMoreSessions()
    store.setTab('settings')
    let stored = JSON.parse(bag.get(KEY))
    assert.equal(stored.sessionSort, 'oldest')
    assert.equal(stored.sessionLimit, 900)
    assert.equal(stored.tab, 'settings')
    assert.equal(Object.prototype.hasOwnProperty.call(stored, 'sessionSearch'), false, 'the search text is not persisted')
    assert.equal(Object.prototype.hasOwnProperty.call(stored, 'selectedSessions'), false, 'selection is not persisted')
    store.dispose()

    // Corrupt JSON falls back to every default.
    bag.set(KEY, '{not json')
    store = slotApi(world, 'settings.section').createPageStore()
    state = store.getSnapshot()
    assert.equal(state.tab, 'workspaces')
    assert.equal(state.sessionSort, 'newest')
    assert.equal(state.sessionFilter, 'all')
    assert.equal(state.sessionWorkspace, '')
    assert.equal(state.sessionLimit, 300)
    store.dispose()

    // Illegal enum values / limits are ignored individually.
    bag.set(KEY, JSON.stringify({ tab: 'bogus', sessionSort: 'bogus', sessionFilter: 'bogus', sessionWorkspace: 42, sessionLimit: 0 }))
    store = slotApi(world, 'settings.section').createPageStore()
    state = store.getSnapshot()
    assert.equal(state.tab, 'workspaces')
    assert.equal(state.sessionSort, 'newest')
    assert.equal(state.sessionFilter, 'all')
    assert.equal(state.sessionWorkspace, '')
    assert.equal(state.sessionLimit, 300)
    store.dispose()
  } finally {
    if (previousLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousLocalStorage
  }
})

test('0.6.3 audit: write health, per-item outcome and purged entries are shown', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const longError = 'disk full: /home/.dsh/cleanup/audit.jsonl is not writable — ' + 'x'.repeat(200)
  world.setAudit(() => ({
    enabled: true,
    health: { healthy: false, writeFailures: 3, lastWriteAt: 5, lastError: longError, lastRotationError: 'EBUSY: rotated file is locked' },
    recent: [
      {
        at: 2,
        source: 'immediate',
        action: 'delete',
        mode: 'trash',
        targets: [],
        status: 'trashed',
        code: null,
        bytes: 10,
        items: [
          { kind: 'session', id: 'session-a', status: 'trashed', code: null },
          { kind: 'session', id: 'session-b', status: 'failed', code: 'IO_ERROR' },
        ],
      },
      {
        at: 1,
        source: 'immediate',
        action: 'purge',
        mode: null,
        targets: [],
        status: 'trashed',
        code: null,
        bytes: 0,
        entries: [
          { id: 'e-1', kind: 'workspace-dir', title: 'proj', originalPath: '/tmp/proj' },
          { id: 'e-2', kind: 'session', title: null, originalPath: '/tmp/s.jsonl' },
        ],
      },
    ],
    lastStartup: null,
  }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('settings')
  await waitFor(() => store.getSnapshot().settingsLoaded === true, 'settings loaded')
  const page = mountSettingsPage(world, store)
  const text = collectText(page.render())
  assert.match(text, /审计日志写入异常/, 'an unhealthy audit log is surfaced above the list')
  assert.match(text, /disk full/, 'the last error is shown')
  assert.match(text, /审计日志轮转失败/, 'a rotation failure is reported separately from a write failure')
  assert.match(text, /EBUSY/, 'the rotation error text is shown')
  assert.equal(text.includes(longError.slice(150)), false, 'the long Host error is truncated')
  assert.match(text, /共 2 项 · 1 项失败/, 'per-item outcomes are summarized')
  assert.match(text, /回收站条目 2 项/, 'purged entries are summarized')
  store.dispose()
})

test('0.6.6 audit: a flat write-health payload from an older Host still surfaces both warnings', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  // A Host older than 0.6.6 reports the health fields at the top level of `inventory.audit`. These
  // warnings are the only trace of "deletions happened with no audit trail", so they must not
  // depend on the newer `health` block being present.
  world.setAudit(() => ({
    enabled: true,
    healthy: false,
    writeFailures: 3,
    lastWriteAt: 5,
    lastError: 'disk full: audit.jsonl is not writable',
    lastRotationError: 'EBUSY: rotated file is locked',
    recent: [],
    lastStartup: null,
  }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('settings')
  await waitFor(() => store.getSnapshot().settingsLoaded === true, 'settings loaded')
  const page = mountSettingsPage(world, store)
  const text = collectText(page.render())
  assert.match(text, /审计日志写入异常/, 'a flat unhealthy payload is surfaced above the list')
  assert.match(text, /disk full/, 'the last error is shown')
  assert.match(text, /审计日志轮转失败/, 'a rotation failure is reported separately')
  assert.match(text, /EBUSY/, 'the rotation error text is shown')
  store.dispose()
})

test('0.6.6 locale: every plural() base resolves to a dictionary variant', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const dicts = world.localeState.dicts
  assert.ok(dicts && dicts.zh && dicts.en, 'the client registers zh and en dictionaries')
  const bases = new Set()
  for (const match of source.matchAll(/plural\(\s*t\s*,\s*'([a-zA-Z0-9_.]+)'/g)) bases.add(match[1])
  assert.ok(bases.size > 0, 'the client calls plural() with literal bases')
  for (const base of bases) {
    for (const locale of ['zh', 'en']) {
      const dict = dicts[locale]
      const resolvable = Object.prototype.hasOwnProperty.call(dict, base)
        || Object.prototype.hasOwnProperty.call(dict, `${base}_other`)
        || Object.prototype.hasOwnProperty.call(dict, `${base}_one`)
      assert.ok(resolvable, `plural('${base}') has no ${locale} variant (base, _one or _other)`)
    }
  }
})

test('0.6.3 deferred: a persistenceError is surfaced in the last-run details', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setDeferredSummary(() => ({
    count: 0,
    retained: 0,
    lastRun: {
      at: 5,
      results: [
        {
          status: 'trashed',
          code: null,
          mode: 'trash',
          targets: [{ kind: 'session', id: 'session-1' }],
          items: [{ kind: 'session', id: 'session-1', status: 'trashed', code: null }],
          persistenceError: 'EACCES: permission denied',
        },
      ],
    },
  }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.toggleDeferredLastRunExpanded()
  const page = mountSettingsPage(world, store)
  const text = collectText(page.render())
  assert.match(text, /队列写入失败：EACCES/, 'the write failure is named instead of swallowed')
  store.dispose()
})

test('0.6.3 clear: a stop during a page refill stops before the next batch', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let candidateCalls = 0
  let releaseRefill = null
  world.setCandidatesResponse(() => {
    candidateCalls += 1
    if (candidateCalls === 1) {
      return { ok: true, candidates: candidateRows(64), total: 130, truncated: true, totals: { count: 130, bytes: 0 } }
    }
    return new Promise(function (resolve) {
      releaseRefill = function () {
        resolve({ ok: true, candidates: candidateRows(66), total: 130, truncated: false, totals: { count: 130, bytes: 0 } })
      }
    })
  })
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => releaseRefill !== null, 'the refill request is in flight')
  api.requestClearStop()
  releaseRefill()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.clear.stop.code, 'stopped')
  assert.equal(state.clear.stop.remaining, 66, 'the unread page is reported as remaining')
  assert.equal(candidateCalls, 2, 'exactly the pre-flight and the held refill were requested')
  await sleep(300)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length, 1, 'no batch is planned after the refill returns')
  api.disposeDialog()
})

test('0.6.3 clear: a stop during a batch plan is honoured before execution', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(130), total: 130, truncated: false, totals: { count: 130, bytes: 0 } }))
  let lastPlan = null
  let planCalls = 0
  let releaseSecondPlan = null
  world.setPlanResponse((body) => {
    planCalls += 1
    lastPlan = planEchoingTargets(body)
    if (planCalls === 2) {
      return new Promise(function (resolve) {
        releaseSecondPlan = function () { resolve({ ok: true, plan: lastPlan }) }
      })
    }
    return { ok: true, plan: lastPlan }
  })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => releaseSecondPlan !== null, 'the second batch plan is in flight')
  api.requestClearStop()
  releaseSecondPlan()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 5000)
  const state = api.dialogStore.getSnapshot()
  assert.equal(state.clear.stop.code, 'stopped')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.delete')).length, 1, 'the held plan is not executed')
  assert.equal(state.clear.stop.remaining, 66, 'the unexecuted queue is reported')
  api.disposeDialog()
})

test('0.6.3 clear: unchecking a tree node also removes it from the queued batch', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(130), total: 130, truncated: false, totals: { count: 130, bytes: 0 } }))
  let lastPlan = null
  let planCalls = 0
  world.setPlanResponse((body) => {
    planCalls += 1
    lastPlan = planEchoingTargets(body)
    // The first batch carries a subagent node that also sits in the queued tail; the user will
    // un-check it, and it must never be planned by a later batch.
    if (planCalls === 1) {
      lastPlan.items.push({
        kind: 'session', id: 'session-70', workspaceId: null, title: null, path: '/tmp/session-70',
        bytes: 10, files: 1, parentSessionId: 'session-0', isDescendant: true,
      })
    }
    return { ok: true, plan: lastPlan }
  })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  await waitFor(() => api.dialogStore.getSnapshot().knownNodes['session-70'] !== undefined, 'tree node known')
  api.setDialogNodeSelection('session-70', false)
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true, 'replan settled')
  const clear = api.dialogStore.getSnapshot().clear
  assert.equal(clear.excluded['session:session-70'], true)
  // The queued tail stays intact so a re-check could restore the target; the next batch builder is
  // what skips currently excluded entries.
  assert.equal(clear.queued.some((target) => target.id === 'session-70'), true)
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done phase', 8000)
  const secondBatch = world.calls.filter((call) => call.url.endsWith('cleanup.plan'))[1]
  assert.ok(secondBatch, 'a second batch was planned')
  assert.equal(secondBatch.body.targets.some((target) => target.id === 'session-70'), false, 'the later batch never names the excluded node')
  api.disposeDialog()
})

test('0.6.3 page prefs: a restored tab still loads its data when the inventory request fails', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const KEY = 'dsh-cleanup.pagePrefs'
  const previousLocalStorage = globalThis.localStorage
  const bag = new Map([[KEY, JSON.stringify({ tab: 'trash', sessionSort: 'newest', sessionFilter: 'all', sessionWorkspace: '', sessionLimit: 300 })]])
  globalThis.localStorage = {
    getItem: (key) => (bag.has(key) ? bag.get(key) : null),
    setItem: (key, value) => { bag.set(key, String(value)) },
    removeItem: (key) => { bag.delete(key) },
  }
  world.setInventoryResponse(() => ({ ok: false, error: { code: 'IO_ERROR', message: 'inventory failed' } }))
  try {
    const store = slotApi(world, 'settings.section').createPageStore()
    await store.loadInventory()
    assert.ok(store.getSnapshot().inventoryError, 'the inventory failure is kept')
    await waitFor(() => world.calls.some((call) => call.url.endsWith('cleanup.trash.list')), 'the restored trash tab still loads its own list')
    const page = mountSettingsPage(world, store)
    const text = collectText(page.render())
    assert.equal(/dsh-cleanup-skeleton/.test(text), false, 'the tab is not stuck on a skeleton')
    store.dispose()
  } finally {
    if (previousLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousLocalStorage
  }
})

test('0.6.3 review: switching include-sessions keeps a typed name whose expectation did not change', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setWorkspaces(() => [workspaceRow('ws-a', 'proj-a', '/tmp/proj-a')])
  world.setPlanResponse((body) => {
    const plan = planEchoingTargets(body)
    plan.confirmation = { kind: 'typed-name', expected: 'proj-a', label: 'proj-a' }
    plan.mode = 'permanent'
    return { ok: true, plan }
  })
  const api = slotApi(world, 'settings.section').createPageStore()
  store: {
    const dialogApi = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
    void dialogApi
  }
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  void overlay
  // Use the page's dialog controller through the page api.
  const pageApi = slotApi(world, 'settings.section')
  pageApi.openDialog([{ kind: 'workspace', id: 'ws-a', title: 'proj-a' }], { surface: 'settings' })
  const dialog = pageApi.dialogStore
  await waitFor(() => dialog.getSnapshot().phase === 'review', 'review phase')
  pageApi.setDialogMode('permanent')
  await waitFor(() => dialog.getSnapshot().refreshing !== true && dialog.getSnapshot().plan !== null, 'permanent plan settled')
  pageApi.setTypedText('proj-a')
  pageApi.setIncludeSessions(false)
  await waitFor(() => dialog.getSnapshot().refreshing !== true && dialog.getSnapshot().plan !== null, 'replan settled')
  assert.equal(dialog.getSnapshot().typed, 'proj-a', 'the expected folder name did not change, so the input survives')
  assert.equal(dialog.getSnapshot().typedReset, false)
  pageApi.disposeDialog()
})

test('0.6.3 page prefs: the persisted show-more limit is clamped to the readable bound', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const KEY = 'dsh-cleanup.pagePrefs'
  const previousLocalStorage = globalThis.localStorage
  const bag = new Map()
  globalThis.localStorage = {
    getItem: (key) => (bag.has(key) ? bag.get(key) : null),
    setItem: (key, value) => { bag.set(key, String(value)) },
    removeItem: (key) => { bag.delete(key) },
  }
  try {
    const store = slotApi(world, 'settings.section').createPageStore()
    for (let i = 0; i < 8; i += 1) store.showMoreSessions()
    assert.equal(JSON.parse(bag.get(KEY)).sessionLimit, 2000, 'writes never exceed the readable maximum')
    store.dispose()
  } finally {
    if (previousLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousLocalStorage
  }
})

test('0.6.3 measure: progress counts answered ids, not merely requested ones', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setMeasureResponse(() => ({ ok: true, workspaces: {}, sessions: { 'session-a': { bytes: 1, files: 1 } } }))
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  await store.measure({ sessionIds: ['session-a', 'session-missing'] })
  const state = store.getSnapshot()
  assert.equal(state.measuring, false)
  assert.deepEqual(state.measureProgress, { done: 1, total: 2 })
  assert.equal(Object.keys(state.measured.sessions).length, 1)
  store.dispose()
})

test('0.6.5: a stopped clear does not count executed-but-failed items as remaining', () => {
  assert.match(source, /clear\.total - clear\.done\.count - \(typeof clear\.done\.failed === 'number' \? clear\.done\.failed : 0\) - clear\.skipped - excludedCount/)
})

test('0.6.5: capped audit lists render "N of M" and BUSY has a retry message', () => {
  assert.match(source, /t\('audit\.items_partial'/)
  assert.match(source, /t\('audit\.entries_partial'/)
  assert.match(source, /itemsTotal: typeof value\.itemsTotal === 'number'/)
  assert.match(source, /'error\.BUSY':/)
})

// ---------------------------------------------------------------------------------------------
// 0.6.5 rule selection: quick rules, independent inactivity/pin filters, pagination and capacity.
// ---------------------------------------------------------------------------------------------

/** A candidates page in the 0.6.5 wire shape (offset/nextOffset/totals completeness/activity). */
function candidatePage(rows, overrides) {
  return Object.assign({
    ok: true,
    candidates: rows,
    total: rows.length,
    offset: 0,
    nextOffset: null,
    truncated: false,
    totals: { count: rows.length, bytes: 0, bytesComplete: true, unknownSizeCount: 0 },
  }, overrides || {})
}

test('wizard: quick rules set independent inactivity/pin filters and keep the old wire when unused', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const bodies = []
  world.setCandidatesResponse((body) => {
    bodies.push(body)
    return candidatePage([])
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  await store.openWizard()
  await waitFor(() => store.getSnapshot().wizardPreview.status === 'ready', 'first preview')

  // An untouched rule set is a request an older Host already accepts: no new filter keys.
  assert.equal(bodies[0].filters.inactiveForDays, undefined, 'inactiveForDays is opt-in on the wire')
  assert.equal(bodies[0].filters.excludePinned, undefined, 'excludePinned is opt-in on the wire')

  // "Archived and no log activity for 90 days" is one preset, not a cumulative tweak.
  store.applyWizardQuickRule('archivedInactive')
  assert.equal(store.getSnapshot().wizardFilters.archived, 'only')
  assert.equal(store.getSnapshot().wizardFilters.inactiveForDays, '90')
  await waitFor(() => bodies.length === 2 && bodies[1].filters.inactiveForDays === 90, 'archived quick rule')
  assert.equal(bodies[1].filters.archived, 'only')
  assert.equal(bodies[1].filters.excludePinned, undefined)

  // "At least 100 MB and not pinned" is the other preset; it replaces the first one.
  store.applyWizardQuickRule('largeUnpinned')
  assert.equal(store.getSnapshot().wizardFilters.minBytesMb, '100')
  assert.equal(store.getSnapshot().wizardFilters.excludePinned, true)
  assert.equal(store.getSnapshot().wizardFilters.inactiveForDays, '0', 'quick rules are presets, not cumulative')
  await waitFor(() => bodies.length === 3 && bodies[2].filters.excludePinned === true, 'large quick rule')
  assert.equal(bodies[2].filters.minBytes, 100 * 1024 * 1024)
  assert.equal(bodies[2].filters.inactiveForDays, undefined)
  store.dispose()
})

test('wizard: an older Host identifies unavailable rules and cannot reuse earlier matches', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse((body) => body.filters.inactiveForDays === undefined ? candidatePage(candidateRows(1)) : {
    ok: false,
    error: { code: 'BAD_REQUEST', message: 'Unknown filter "inactiveForDays".', details: { field: 'filters.inactiveForDays' } },
  })
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  await store.openWizard()
  await waitFor(() => store.getSnapshot().wizardPreview.status === 'ready', 'first preview')
  assert.equal(store.wizardTargets().length, 1)
  store.applyWizardQuickRule('archivedInactive')
  await waitFor(() => store.getSnapshot().wizardPreview.status === 'error', 'legacy rejection')
  assert.equal(store.getSnapshot().wizardPreview.error.code, 'RULE_FILTERS_UNAVAILABLE')
  assert.equal(store.wizardTargets().length, 0)
  store.dispose()
})

test('wizard: real pagination requests by offset and never confirms the previous page', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const bodies = []
  world.setCandidatesResponse((body) => {
    bodies.push(body)
    const offset = typeof body.offset === 'number' ? body.offset : 0
    if (offset === 0) {
      return candidatePage(candidateRows(3), {
        total: 5,
        offset: 0,
        nextOffset: 3,
        truncated: true,
        totals: { count: 5, bytes: 30, bytesComplete: true, unknownSizeCount: 0 },
      })
    }
    return candidatePage([
      { id: 'session-3', cwd: '/tmp/proj-3', deletable: true },
      { id: 'session-4', cwd: '/tmp/proj-4', deletable: true },
    ], { total: 5, offset: 3, nextOffset: null, totals: { count: 5, bytes: 30, bytesComplete: true, unknownSizeCount: 0 } })
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  await store.openWizard()
  await waitFor(() => store.getSnapshot().wizardPreview.status === 'ready', 'first page')
  assert.equal(store.getSnapshot().wizardPreview.nextOffset, 3)
  assert.deepEqual(store.wizardTargets().map((target) => target.id), ['session-0', 'session-1', 'session-2'])

  store.setWizardPage(3)
  const loading = store.getSnapshot()
  assert.equal(loading.wizardPreview.status, 'loading', 'the old page leaves reviewable state immediately')
  assert.deepEqual(loading.wizardSelected, [], 'the previous page selection cannot be confirmed')
  assert.deepEqual(store.wizardTargets(), [], 'no review targets while the next page is loading')

  await waitFor(() => store.getSnapshot().wizardPreview.status === 'ready' && store.getSnapshot().wizardPreview.offset === 3, 'second page')
  assert.equal(bodies[bodies.length - 1].offset, 3)
  assert.deepEqual(store.wizardTargets().map((target) => target.id), ['session-3', 'session-4'])
  store.dispose()
})

test('wizard: a rule change drops an in-flight preview during the debounce window', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  let releaseStale = null
  let calls = 0
  world.setCandidatesResponse((body) => {
    calls += 1
    if (calls === 1) {
      return new Promise((resolve) => {
        releaseStale = () => resolve(candidatePage(candidateRows(3), { total: 3 }))
      })
    }
    return candidatePage([{ id: 'fresh-1', cwd: '/tmp/fresh-1', deletable: true }], { total: 1 })
  })
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  await store.openWizard()
  await waitFor(() => typeof releaseStale === 'function', 'first request in flight')

  store.setWizardFilter('archived', 'only')
  assert.equal(store.getSnapshot().wizardPreview.status, 'loading')
  assert.deepEqual(store.wizardTargets(), [], 'a debounced rule change leaves nothing reviewable')
  releaseStale()
  await sleep(50)
  assert.deepEqual(store.getSnapshot().wizardPreview.candidates, [], 'the superseded response is ignored')
  await waitFor(() => store.getSnapshot().wizardPreview.status === 'ready', 'fresh preview')
  assert.deepEqual(store.getSnapshot().wizardPreview.candidates.map((row) => row.id), ['fresh-1'])
  store.dispose()
})

test('wizard: capacity is a lower bound and activity time is shown apart from creation', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const createdAt = Date.now() - 5 * 86400000
  const activityAt = Date.now() - 2 * 86400000
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: [{
      id: 'session-idle',
      cwd: '/tmp/idle',
      createdAt: createdAt,
      sizeBytes: null,
      activityAt: activityAt,
      activitySource: 'jsonl-mtime',
      archived: true,
      pinned: false,
      deletable: true,
    }],
    total: 3,
    offset: 0,
    nextOffset: null,
    truncated: false,
    totals: { count: 3, bytes: 1024, bytesComplete: false, unknownSizeCount: 2 },
    activity: { source: 'jsonl-mtime', scanned: 3, known: 1, unknown: 2, truncated: false },
  }))
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  store.setTab('sessions')
  await store.openWizard()
  await waitFor(() => store.getSnapshot().wizardPreview.status === 'ready', 'preview')
  store.setWizardFilter('inactiveForDays', '90')
  await waitFor(() => store.getSnapshot().wizardPreview.status === 'ready', 'filtered preview')
  const preview = store.getSnapshot().wizardPreview
  assert.equal(preview.totals.bytesComplete, false)
  assert.equal(preview.totals.unknownSizeCount, 2)
  assert.equal(preview.activity.unknown, 2)
  assert.equal(preview.candidates[0].activitySource, 'jsonl-mtime')

  api.createPageStore = () => store
  const section = world.registrations.find((entry) => entry.options.name === 'settings.section')
  const text = collectText(renderDeep(section.component({ api, t: api.t })))
  assert.match(text, /其中 2 项未测量大小/, 'the capacity total is marked as a lower bound')
  assert.match(text, /有 2 项日志活动时间未知/, 'unknown activity is not silently treated as inactive')
  assert.match(text, /创建于 5 天前/, 'creation time keeps its own label')
  assert.match(text, /最近日志写入 2 天前/, 'activity time is shown separately')
  store.dispose()
})

test('workspace clear: candidates are ordered deletable-first with an oldest fallback for old Hosts', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse((body) => {
    if (body.sort === 'deletable') {
      return { ok: false, error: { code: 'BAD_REQUEST', message: 'Unknown sort.', details: { field: 'sort' } } }
    }
    return candidatePage(candidateRows(2), { totals: { count: 2, bytes: 0 } })
  })
  clearMenuAction(world).run()
  const api = slotApi(world, 'shell.overlay')
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review after fallback')
  const candidateCalls = world.calls.filter((call) => call.url.endsWith('cleanup.candidates'))
  assert.equal(candidateCalls[0].body.sort, 'deletable', 'the first page asks the Host to hide blockers')
  assert.equal(candidateCalls[1].body.sort, 'oldest', 'an older Host still clears with its only supported sort')
  assert.equal(api.dialogStore.getSnapshot().clear.deletable, 2)
  api.disposeDialog()
})


// =============================================================================================
// 0.7.0 review fixes: confirmation safety, teardown, toast actions, settings saves, a11y/style.
// =============================================================================================

// ---------------------------------------------------------------------------------------------
// 0.7.0 stylesheet/contrast helpers (P2-5, P2-7)
// ---------------------------------------------------------------------------------------------

/**
 * Parse the plugin stylesheet string literals in client.js into ordered `{ selector, declarations }`.
 * At-rule lines are skipped; every rule (including several on one line) is returned in source
 * order, so cascade tests can reason about specificity instead of grepping the source.
 */
function stylesheetRules() {
  const start = source.indexOf('const STYLE_TEXT = [')
  const end = source.indexOf("].join('')", start)
  assert.ok(start >= 0 && end > start, 'STYLE_TEXT is present in client.js')
  const rules = []
  for (const line of source.slice(start, end).split('\n')) {
    const quoted = line.match(/^\s*'(.+)',?\s*$/)
    if (!quoted) continue
    const text = quoted[1]
    if (text.startsWith('@')) continue
    const pattern = /([^{}]+)\{([^{}]*)\}/g
    let match
    while ((match = pattern.exec(text)) !== null) {
      const declarations = {}
      for (const chunk of match[2].split(';')) {
        const colon = chunk.indexOf(':')
        if (colon <= 0) continue
        declarations[chunk.slice(0, colon).trim()] = chunk.slice(colon + 1).trim()
      }
      rules.push({ selector: match[1].trim(), declarations })
    }
  }
  return rules
}

/** Declarations of the rule(s) naming `selector` exactly; later rules win. Null when absent. */
function declarationsFor(rules, selector) {
  let found = null
  for (const rule of rules) {
    if (rule.selector !== selector) continue
    found = found || {}
    Object.assign(found, rule.declarations)
  }
  return found
}

/**
 * Computed declarations for an element whose classes are `classNames`, using specificity (class
 * count) and source order among simple class compounds. That is the subset of the cascade the
 * summary-chip and error-text rules rely on.
 */
function cascadeForClasses(rules, classNames) {
  const winners = {}
  for (const rule of rules) {
    if (!/^\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(rule.selector)) continue
    const required = rule.selector.slice(1).split('.')
    if (!required.every((name) => classNames.indexOf(name) !== -1)) continue
    const specificity = required.length
    for (const property of Object.keys(rule.declarations)) {
      const previous = winners[property]
      if (!previous || specificity >= previous.specificity) {
        winners[property] = { value: rule.declarations[property], specificity: specificity }
      }
    }
  }
  const computed = {}
  for (const property of Object.keys(winners)) computed[property] = winners[property].value
  return computed
}

/**
 * Host 0.4.0-alpha.1 theme tokens used by the contrast tests (`dsh-client-ui-theme`
 * design-platform.css: light `red-600`, dark `red-400`; label-on-color is white in both).
 */
const HOST_THEME_TOKENS = {
  light: {
    '--dsw-alias-state-error-primary': 'rgb(236, 19, 19)',
    '--dsw-alias-label-on-color': 'rgb(255, 255, 255)',
    '--dsw-alias-label-primary': 'rgb(15, 17, 21)',
    '--dsw-alias-bg-base': 'rgb(255, 255, 255)',
    '--dsw-alias-bg-layer-1': 'rgb(255, 255, 255)',
    '--dsw-alias-bg-layer-2': 'rgb(255, 255, 255)',
  },
  dark: {
    '--dsw-alias-state-error-primary': 'rgb(242, 90, 90)',
    '--dsw-alias-label-on-color': 'rgb(255, 255, 255)',
    '--dsw-alias-label-primary': 'rgb(249, 250, 251)',
    '--dsw-alias-bg-base': 'rgb(21, 21, 23)',
    '--dsw-alias-bg-layer-1': 'rgb(35, 35, 36)',
    '--dsw-alias-bg-layer-2': 'rgb(44, 44, 46)',
  },
}

/** Resolve a stylesheet colour expression (`var()`, hex, rgb, color-mix in srgb) to an RGB triple. */
function resolveCssColor(expression, tokens) {
  const text = String(expression).trim()
  const variable = /^var\((--[a-zA-Z0-9-]+)\)$/.exec(text)
  if (variable) {
    const value = tokens[variable[1]]
    assert.ok(value, 'unknown theme token ' + variable[1])
    return resolveCssColor(value, tokens)
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text)
  if (hex) {
    const digits = hex[1].length === 3
      ? hex[1].split('').map((part) => part + part).join('')
      : hex[1]
    return [0, 2, 4].map((index) => parseInt(digits.slice(index, index + 2), 16))
  }
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(text)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  const mix = /^color-mix\(\s*in srgb\s*,\s*(.+?)\s+(\d+(?:\.\d+)?)%\s*,\s*(.+?)\s*\)$/.exec(text)
  if (mix) {
    const weight = Number(mix[2]) / 100
    const first = resolveCssColor(mix[1], tokens)
    const second = resolveCssColor(mix[3], tokens)
    return first.map((channel, index) => Math.round(channel * weight + second[index] * (1 - weight)))
  }
  assert.fail('unsupported stylesheet colour: ' + expression)
}

function relativeLuminance(rgb) {
  const linear = rgb.map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

/** WCAG contrast ratio between two RGB triples, unrounded (the bar is strictly >= 4.5). */
function contrastRatio(first, second) {
  const a = relativeLuminance(first)
  const b = relativeLuminance(second)
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

test('0.7.0 P1-3: permanent footer copy, solid style and the multi-log acknowledgement', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: Object.assign(planEchoingTargets(body), body.force === true ? { force: true } : {}) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  const render = () => renderDeep(overlay.component({ api: api, t: api.t }))
  api.openDialog([
    { kind: 'session', id: 'session-a', title: 'A' },
    { kind: 'session', id: 'session-b', title: 'B' },
    { kind: 'session', id: 'session-c', title: 'C' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'review phase')
  let tree = render()
  const permanentConfirm = () => findButtonByText(tree, '永久删除（不可恢复）')
  assert.ok(permanentConfirm(), 'the permanent mode button names its consequence')
  assert.equal(permanentConfirm().props.className.indexOf('dsh-cleanup-btn-danger-solid') !== -1, true, 'permanent mode uses the solid danger button')
  assert.equal(permanentConfirm().props.disabled, true, 'three planned Session logs wait for the acknowledgement')
  // These plan items carry no descendant logs, so the plain copy is the honest one (P3).
  assert.match(collectText(tree), /我了解将永久删除 3 个会话日志，无法恢复/)
  api.setDialogPermAck(true)
  assert.equal(api.dialogStore.getSnapshot().permAck, true)
  tree = render()
  assert.equal(permanentConfirm().props.disabled, false, 'ticking the acknowledgement enables the confirmation')
  assert.ok(findButtonByText(tree, '取消'), 'cancel stays available')
  // Un-checking one row re-plans (two logs left) and resets the acknowledgement.
  api.setDialogSelection('session:session-c', false)
  assert.equal(api.dialogStore.getSnapshot().permAck, false, 'a selection edit resets the acknowledgement')
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan !== null, 're-planned selection')
  tree = render()
  assert.match(collectText(tree), /我了解将永久删除 2 个会话日志，无法恢复/)
  assert.equal(permanentConfirm().props.disabled, true, 'the fresh plan requires a fresh acknowledgement')
  // Force deletion keeps the solid style and names the force property as well.
  api.setDialogForce(true)
  await waitFor(() => api.dialogStore.getSnapshot().plan && api.dialogStore.getSnapshot().plan.force === true && api.dialogStore.getSnapshot().refreshing !== true, 'force plan')
  tree = render()
  const forceConfirm = findButtonByText(tree, '强制永久删除')
  assert.ok(forceConfirm, 'force permanent mode names both the force and the irreversibility')
  assert.equal(forceConfirm.props.className.indexOf('dsh-cleanup-btn-danger-solid') !== -1, true)
  api.setDialogForce(false)
  await waitFor(() => api.dialogStore.getSnapshot().plan && api.dialogStore.getSnapshot().plan.force !== true && api.dialogStore.getSnapshot().refreshing !== true, 'non-force plan')
  // A mode change changes both the copy and the style.
  api.setDialogMode('trash')
  await waitFor(() => api.dialogStore.getSnapshot().refreshing !== true && api.dialogStore.getSnapshot().plan.mode === 'trash', 'trash re-plan')
  tree = render()
  const trashConfirm = findButtonByText(tree, '移入回收站')
  assert.ok(trashConfirm, 'trash mode says what it does')
  assert.equal(trashConfirm.props.className.indexOf('dsh-cleanup-btn-danger-solid'), -1)
  assert.equal(trashConfirm.props.className.indexOf('dsh-cleanup-btn-danger') !== -1, true)
  assert.equal(findButtonByText(tree, '永久删除（不可恢复）'), null)
  api.disposeDialog()
})

test('0.7.0 P1-3: a permanent workspace clear says so and uses the solid danger button', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(1), total: 1, truncated: false, totals: { count: 1, bytes: 10 } }))
  world.setPlanResponse((body) => ({ ok: true, plan: planEchoingTargets(body) }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  clearMenuAction(world).run()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'clear review')
  let tree = renderDeep(overlay.component({ api: api, t: api.t }))
  assert.ok(findButtonByText(tree, '清空会话（移入回收站）'), 'a trash clear says where the logs go')
  assert.equal(findButtonByText(tree, '清空会话（移入回收站）').props.className.indexOf('dsh-cleanup-btn-danger-solid'), -1)
  api.setDialogMode('permanent')
  await waitFor(() => api.dialogStore.getSnapshot().plan && api.dialogStore.getSnapshot().plan.mode === 'permanent' && api.dialogStore.getSnapshot().refreshing !== true, 'permanent clear plan')
  tree = renderDeep(overlay.component({ api: api, t: api.t }))
  const permanentClear = findButtonByText(tree, '永久清空会话')
  assert.ok(permanentClear, 'a permanent clear uses the irreversible copy')
  assert.equal(permanentClear.props.className.indexOf('dsh-cleanup-btn-danger-solid') !== -1, true)
  assert.equal(findButtonByText(tree, '清空会话（移入回收站）'), null)
  api.disposeDialog()
})

test('0.7.0 P2-7: a Host that rejects the unknown sidebar slot still loads its other surfaces', async () => {
  const world = createContext()
  const originalInject = world.ctx.slots.inject
  world.ctx.slots.inject = function (slot, factory) {
    if (slot === 'sidebar.workspaces.header.action') throw new Error('unknown slot')
    return originalInject.call(this, slot, factory)
  }
  const { mod } = await loadClient()
  assert.doesNotThrow(() => mod.apply(world.ctx))
  assert.ok(world.registrations.find((entry) => entry.options.name === 'shell.overlay'), 'the overlay still registers')
  assert.ok(world.registrations.find((entry) => entry.options.name === 'settings.section'), 'the settings page still registers')
  assert.equal(world.registrations.some((entry) => entry.options.name === 'sidebar.workspaces.header.action'), false)
  assert.equal(world.menus.length, 3)
})

test('0.7.0 P1-5: teardown never aborts an in-flight delete, queue write or restore wait', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'shell.overlay')
  for (const phase of ['deleting', 'deferring']) {
    api.dialogStore.setState({ phase: phase, keepSummary: false })
    api.disposeDialog()
    assert.equal(api.dialogStore.getSnapshot().phase, phase, phase + ' survives teardown')
    assert.equal(api.dialogStore.getSnapshot().keepSummary, true, 'the eventual summary is preserved')
  }
  api.dialogStore.setState({ phase: 'done', undoBusy: true, keepSummary: false })
  api.disposeDialog()
  assert.equal(api.dialogStore.getSnapshot().phase, 'done', 'a restore walk keeps its done view')
  assert.equal(api.dialogStore.getSnapshot().undoBusy, true, 'a teardown does not cancel the walk')
  assert.equal(api.dialogStore.getSnapshot().keepSummary, true)
  // A normal teardown (nothing on the wire) still drops the review.
  api.dialogStore.setState({ phase: 'review', keepSummary: false, undoBusy: false })
  api.disposeDialog()
  assert.equal(api.dialogStore.getSnapshot().phase, 'idle')
})

test('0.7.0 P1-6/P2-6/P2-10: keyboard, wizard and focus-trap source contracts', () => {
  assert.match(source, /const CONFIRM_COOLDOWN_MS = 800/, 'the armour cooldown is 800 ms')
  assert.match(source, /function ignoreRepeatedActivation\(event\)/)
  assert.match(source, /event\.repeat !== true\) return/)
  assert.match(source, /event\.key !== 'Enter' && event\.key !== ' ' && event\.key !== 'Spacebar'/)
  const trash = source.slice(source.indexOf('function TrashPanel'), source.indexOf('function DeferredBanner'))
  assert.ok((trash.match(/onKeyDown: ignoreRepeatedActivation/g) || []).length >= 4, 'every trash arm button ignores key repeat')
  assert.ok((trash.match(/autoFocus: true/g) || []).length >= 4, 'every armed trash control moves focus to its cancel button')
  const deferred = source.slice(source.indexOf('function DeferredBanner'), source.indexOf('function SettingsNumberRow'))
  assert.ok((deferred.match(/onKeyDown: ignoreRepeatedActivation/g) || []).length >= 3, 'queue cancel/forget arm buttons ignore key repeat')
  assert.ok((deferred.match(/autoFocus: true/g) || []).length >= 3, 'queue and retained disarm buttons receive focus')
  // P2-6: Escape from the wizard stands down while a review overlay is open, and a held Escape
  // cannot cascade from the dialog into the wizard.
  const wizard = source.slice(source.indexOf('function SessionWizardPanel'), source.indexOf('function SessionsPanel'))
  assert.match(wizard, /function reviewDialogOpen\(\)/)
  assert.match(wizard, /document\.querySelector\('\.dsh-cleanup-overlay'\) !== null/)
  assert.ok(wizard.indexOf('if (reviewDialogOpen()) return') < wizard.indexOf('store.closeWizard()'))
  assert.match(wizard, /if \(event\.repeat === true\) return/)
  // P2-10: the trap includes summaries/contenteditable and wraps by document order; the stable
  // focus fallback prefers the plugin's own active tab/page title over host selectors.
  assert.match(source, /summary, \[contenteditable\]:not\(\[contenteditable="false"\]\)/)
  assert.match(source, /function precedesInDocument/)
  assert.match(source, /const atOrBeforeFirst = active === first \|\| !inside/)
  const fallbackStart = source.indexOf('function stableFocusFallback()')
  const fallback = source.slice(fallbackStart, source.indexOf('function focusWithoutScroll', fallbackStart))
  const tabIndex = fallback.indexOf("'.dsh-cleanup-tab[aria-selected=\"true\"]'")
  const titleIndex = fallback.indexOf("'.dsh-cleanup-page-title'")
  const hostIndex = fallback.indexOf("'[data-dsh-settings-trigger]'")
  assert.ok(tabIndex >= 0 && titleIndex >= 0 && hostIndex >= 0)
  assert.ok(tabIndex < hostIndex && titleIndex < hostIndex, 'plugin-owned focus targets come before host selectors')
  assert.match(source, /function closeDialogAfterSuccess\(\)/)
})

test('0.7.0 P2-7/P2-4: the API exposes the slot-era controls and the shared sidebar expansion state', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'settings.section')
  assert.equal(typeof api.openWorkspaceClear, 'function', 'the settings page can open a workspace clear')
  assert.equal(typeof api.setDialogPermAck, 'function', 'the UI can tick the permanent acknowledgement')
  assert.equal(typeof api.refreshAfterTimeout, 'function', 'a timed-out delete can refresh and re-review')
  const headerAction = world.registrations.find((entry) => entry.options.name === 'sidebar.workspaces.header.action')
  assert.ok(headerAction, 'the official sidebar header action is registered')
  const injected = headerAction.options.inject()
  assert.equal(typeof injected.api, 'object')
  assert.equal(typeof injected.expansion.getSnapshot, 'function')
  assert.equal(typeof injected.expansion.setAllGroups, 'function')
  assert.match(source, /ctx\.slots\.subscribe|slots\.subscribe\('sidebar\.workspaces'/)
  assert.match(source, /createWorkspaceHeaderFallback\(ctx, t, sidebarExpansion\)/)
  assert.match(source, /markSlotRegistered\(\)/)
})

test('0.7.0 P2-10: the mode selector leads the review and its fallback notice is a live region', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    if (body.mode === 'permanent') return { ok: false, error: { code: 'PERMANENT_DISABLED', message: 'disabled' } }
    return { ok: true, plan: planEchoingTargets(body) }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().modeNotice === true, 'trash fallback')
  const tree = renderDeep(overlay.component({ api: api, t: api.t }))
  const modeIndex = source.indexOf("className: 'dsh-cleanup-section', key: 'mode'")
  const targetsIndex = source.indexOf("className: 'dsh-cleanup-section', key: 'targets'")
  assert.ok(modeIndex >= 0 && targetsIndex >= 0 && modeIndex < targetsIndex, 'the deletion-mode section is rendered before the target list')
  const notice = findElement(tree, (element) => element && element.props && element.props.key === 'mode-notice')
  assert.ok(notice, 'the automatic mode fallback is rendered')
  assert.equal(notice.props.role, 'status')
  assert.equal(notice.props['aria-live'], 'polite')
  assert.equal(notice.props['aria-atomic'], 'true')
  api.disposeDialog()
})

test('0.7.0 P2-11: semantic colours are markers, not body text, and dialog controls share the size scope', () => {
  // P2-5/P2-7 move the danger-colour and chip-cascade assertions to real rule/contrast tests below.
  for (const rule of ['summary-chip-warn', 'banner-warn', 'notice-warn', 'select-required', 'done-title', 'status-success', 'status-warn', 'wizard-warn', 'badge-warn', 'badge-error', 'badge-success']) {
    const match = source.match(new RegExp('\\.dsh-cleanup-' + rule + '\\{([^}]*)\\}'))
    assert.ok(match, rule + ' rule exists')
    assert.match(match[1], /color:var\(--dsw-alias-label-primary\)/, rule + ' uses the readable label colour for text')
  }
  assert.match(source, /\.dsh-cleanup-list\{[^}]*list-style:none;margin:0;padding:0/)
  assert.match(source, /\.dsh-cleanup-dialog\{[^}]*container:cleanup \/ inline-size/)
  assert.match(source, /\.dsh-cleanup-dialog :is\(\.dsh-cleanup-btn,\.dsh-cleanup-select,\.dsh-cleanup-input\)\{min-height:32px/)
  assert.match(source, /\.dsh-cleanup-dialog :is\(\.dsh-cleanup-btn,\.dsh-cleanup-select,\.dsh-cleanup-input\)\{min-height:40px\}/)
  assert.match(source, /\.dsh-cleanup-dialog-sub\{display:flex/)
  assert.match(source, /\.dsh-cleanup-dialog-sub-text\{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap/)
  assert.match(source, /\.dsh-cleanup-inline-action\{[^}]*min-height:24px/)
  assert.match(source, /\.dsh-cleanup-modes\{flex-direction:column\}/)
  assert.equal(/@media \(max-width:560px\)\{\.dsh-cleanup-modes/.test(source), false, 'the narrow mode-card rule lives in the container query')
  assert.equal(/dsh-cleanup-sidebar-tooltip/.test(source), false, 'the body-appended sidebar tooltip is gone')
})

test('0.7.0 P2-4: a trashed success toast carries an inline undo action that outlives the dialog store', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: cleanPlan(body.mode) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'trashed', error: null, movedTo: '/tmp/trash/b', entryId: 'entry-b', bytes: 10 },
      ],
      totals: { trashed: 2, deleted: 0, failed: 0, bytes: 20 },
    },
  }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'dialog closes after success')
  const success = world.notices.filter((notice) => notice.success === true).at(-1)
  assert.ok(success.action, 'the toast carries an inline action')
  assert.equal(success.action.label, '撤销删除')
  assert.equal(success.action.failureLabel, '撤销删除失败，请到回收站重试')
  assert.equal(api.dialogStore.getSnapshot().phase, 'idle', 'the dialog store is already reset')
  const restoresBefore = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).length
  const refreshesBefore = world.calls.filter((call) => call.url === 'session.refresh').length
  await success.action.run()
  assert.deepEqual(
    world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).slice(restoresBefore).map((call) => call.body),
    [{ entryId: 'entry-a' }, { entryId: 'entry-b' }],
    'the action restores the captured entry ids one at a time',
  )
  assert.equal(world.calls.filter((call) => call.url === 'session.refresh').length, refreshesBefore + 1, 'the action refreshes the catalog afterwards')
  // A failed restore rejects (so the Host shows failureLabel) but still refreshes.
  world.setRestoreResponse(() => ({ ok: false, error: { code: 'IO_ERROR', message: 'nope' } }))
  await assert.rejects(() => success.action.run())
  assert.equal(world.calls.filter((call) => call.url === 'session.refresh').length, refreshesBefore + 2)
  api.disposeDialog()
})

test('0.7.0 P2-4: a success without a usable toast channel keeps the done summary instead of closing silently', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: cleanPlan(body.mode) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [{ kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 }],
      totals: { trashed: 1, deleted: 0, failed: 0, bytes: 10 },
    },
  }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  const timer = spyDoneTimer()
  try {
    // No notify channel at all.
    world.ctx.contextMenus.notify = undefined
    api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'first review')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done fallback', 5000)
    assert.equal(world.notices.length, 0)
    assert.ok(api.dialogStore.getSnapshot().result, 'the result is kept')
    assert.ok(findButtonByText(overlay.component({ api: api, t: api.t }), '撤销删除'), 'the fallback done view keeps Undo')
    assert.equal(timer.armed().length, 0, 'the fallback summary is not auto-dismissed')
    // A throwing notify channel behaves the same.
    api.closeDialog()
    world.ctx.contextMenus.notify = () => { throw new Error('no toast channel') }
    api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'second review')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'done fallback after a throw', 5000)
    assert.ok(api.dialogStore.getSnapshot().result)
    assert.equal(timer.armed().length, 0)
  } finally {
    timer.restore()
  }
  api.disposeDialog()
})

test('0.7.0 P2-4: a drained workspace clear without toast feedback keeps its summary and undo', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({ ok: true, candidates: candidateRows(1), total: 1, truncated: false, totals: { count: 1, bytes: 10 } }))
  let lastPlan = null
  world.setPlanResponse((body) => { lastPlan = planEchoingTargets(body); return { ok: true, plan: lastPlan } })
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: lastPlan.items.map((item) => ({ kind: item.kind, id: item.id, status: 'trashed', error: null, movedTo: '/tmp/trash/' + item.id, entryId: 'entry-' + item.id, bytes: item.bytes })),
      totals: { trashed: lastPlan.items.length, deleted: 0, failed: 0, bytes: lastPlan.items.length },
    },
  }))
  world.ctx.contextMenus.notify = () => { throw new Error('no toast channel') }
  const timer = spyDoneTimer()
  try {
    clearMenuAction(world).run()
    const api = slotApi(world, 'shell.overlay')
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'clear review')
    api.confirmDelete()
    await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'clear done fallback', 5000)
    const state = api.dialogStore.getSnapshot()
    assert.equal(state.phase, 'done', 'the clear summary is kept')
    assert.equal(state.clear.done.count, 1)
    assert.equal(timer.armed().length, 0, 'the fallback clear summary is not auto-dismissed')
    assert.ok(findButtonByText(world.registrations.find((entry) => entry.options.name === 'shell.overlay').component({ api: api, t: api.t }), '撤销删除'), 'the fallback clear summary keeps Undo')
  } finally {
    timer.restore()
  }
  slotApi(world, 'shell.overlay').disposeDialog()
})

test('0.7.0 P2-4: a failed projection-cache drop is reported in the toast and in the done summary', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  // This scenario is about a capable Host; a Host without the storage domain must stay silent (P3).
  world.setCapabilities({ usage: false, projectionCache: true, openPath: false })
  const seed = slotApi(world, 'settings.section').createPageStore()
  await seed.loadInventory()
  seed.dispose()
  world.setPlanResponse((body) => ({ ok: true, plan: cleanPlan(body.mode) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [{ kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10, cacheDropped: false }],
      totals: { trashed: 1, deleted: 0, failed: 0, bytes: 10 },
    },
  }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'success close')
  const toast = world.notices.filter((notice) => notice.success === true).at(-1).text
  assert.match(toast, /；1 项投影缓存未清理/, 'the success toast appends the cache-pending note')
  // A partial result keeps the done summary, which reports the same fact as a muted line.
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10, cacheDropped: false },
        { kind: 'session', id: 'session-b', status: 'failed', error: { code: 'IO_ERROR', message: 'nope' }, movedTo: null, entryId: null, bytes: 0 },
      ],
      totals: { trashed: 1, deleted: 0, failed: 1, bytes: 10 },
    },
  }))
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'second review')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'partial done')
  const text = collectText(renderDeep(overlay.component({ api: api, t: api.t })))
  assert.match(text, /1 项投影缓存未清理/, 'the done summary says the cache was not cleared')
  assert.doesNotMatch(text, /；1 项投影缓存未清理/, 'the muted line drops the toast separator')
  api.disposeDialog()
})

test('0.7.0 P2-3: a background refresh/loadSettings cannot abort or clear an in-flight settings save', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  const realFetch = globalThis.fetch
  let releaseSave = null
  let saveBody = null
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('cleanup.settings.set')) {
      saveBody = JSON.parse(init.body)
      return new Promise((resolve) => {
        releaseSave = () => resolve({
          ok: true,
          status: 200,
          json: async () => {
            const next = Object.assign({}, world.settingsValues(), saveBody.patch)
            return { ok: true, settings: next, defaults: next, persisted: true, warnings: [] }
          },
        })
      })
    }
    return realFetch(url, init)
  }
  try {
    await store.loadSettings()
    assert.equal(store.getSnapshot().settingsLoaded, true)
    store.setSettingsField('trashRetentionDays', '31')
    const saving = store.saveSettings()
    await waitFor(() => store.getSnapshot().settingsSaving === true, 'save in flight')
    assert.equal(saveBody.patch.trashRetentionDays, 31)
    // A mutation-triggered refresh runs loadSettings while the save is pending. It must skip, not
    // abort the save (the old shared request family stuck settingsSaving at true forever).
    await store.refresh()
    assert.equal(store.getSnapshot().settingsSaving, true, 'the save is still in flight')
    assert.equal(store.getSnapshot().settingsForm.trashRetentionDays, '31', 'the draft survives the background refresh')
    releaseSave()
    await saving
    assert.equal(store.getSnapshot().settingsSaving, false)
    assert.equal(store.getSnapshot().settingsStatus.kind, 'saved')
    assert.equal(store.getSnapshot().settings.trashRetentionDays, 31)
    // A dirty form is not overwritten by a later background load either.
    store.setSettingsField('trashRetentionDays', '32')
    await store.loadSettings()
    assert.equal(store.getSnapshot().settingsForm.trashRetentionDays, '32', 'the dirty draft survives a clean-form reload')
    store.dispose()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('0.7.0 P3: a timed-out delete offers refresh-and-review and clears the typed confirmation before re-planning', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    const plan = planEchoingTargets(body)
    plan.confirmation = { kind: 'typed-name', expected: 'proj-a', label: 'proj-a' }
    return { ok: true, plan: plan }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'permanent' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'review phase')
  api.setTypedText('proj-a')
  await withImmediateRequestDeadline(async function () {
    await api.confirmDelete()
  })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'failed' && api.dialogStore.getSnapshot().error?.transport === 'timeout', 'timeout failure')
  assert.equal(api.dialogStore.getSnapshot().typed, 'proj-a')
  const tree = renderDeep(overlay.component({ api: api, t: api.t }))
  assert.match(collectText(tree), /刷新库存并重新复核/, 'the failed view offers the refresh-and-review action')
  const planCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  const refreshesBefore = world.calls.filter((call) => call.url === 'session.refresh').length
  api.refreshAfterTimeout()
  assert.equal(api.dialogStore.getSnapshot().typed, '', 'the typed confirmation is cleared immediately')
  await waitFor(() => world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length > planCallsBefore && api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'fresh review plan')
  assert.equal(world.calls.filter((call) => call.url === 'session.refresh').length, refreshesBefore + 1, 'the inventory/catalog is refreshed first')
  // Retry re-plans too, and still clears a typed confirmation left behind by a timeout.
  api.dialogStore.setState({ phase: 'failed', failureStage: 'delete', error: { transport: 'timeout' }, typed: 'proj-a' })
  const planCallsBeforeRetry = world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length
  api.retryDialog()
  assert.equal(api.dialogStore.getSnapshot().typed, '', 'retry also clears the typed confirmation')
  await waitFor(() => world.calls.filter((call) => call.url.endsWith('cleanup.plan')).length > planCallsBeforeRetry && api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'retry plan')
  api.disposeDialog()
})

test('0.7.0 P2-5: error text keeps label-primary contrast and both danger buttons reach WCAG AA', () => {
  const rules = stylesheetRules()
  const errorBodySelectors = [
    '.dsh-cleanup-banner-error',
    '.dsh-cleanup-notice-error',
    '.dsh-cleanup-section-title-error',
    '.dsh-cleanup-failed-title',
    '.dsh-cleanup-field-error',
    '.dsh-cleanup-usage-error',
    '.dsh-cleanup-wizard-blockers',
    '.dsh-cleanup-purge-warning',
  ]
  for (const selector of errorBodySelectors) {
    const declarations = declarationsFor(rules, selector)
    assert.ok(declarations, selector + ' rule exists')
    assert.equal(declarations.color, 'var(--dsw-alias-label-primary)', selector + ' keeps the readable label colour')
    const marker = [declarations['border-inline-start'], declarations['border-color'], declarations.border]
      .filter(Boolean).join(' ')
    assert.match(marker, /--dsw-alias-state-error-primary/, selector + ' keeps a red marker or border')
    for (const [scheme, tokens] of Object.entries(HOST_THEME_TOKENS)) {
      const foreground = resolveCssColor(declarations.color, tokens)
      for (const layer of ['--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-base']) {
        const ratio = contrastRatio(foreground, resolveCssColor('var(' + layer + ')', tokens))
        assert.ok(ratio >= 4.5, selector + ' text contrast ' + ratio.toFixed(2) + ' on ' + layer + ' (' + scheme + ')')
      }
    }
  }

  const outline = declarationsFor(rules, '.dsh-cleanup-btn-danger')
  assert.ok(outline, 'the outline danger rule exists')
  assert.equal(outline.color, 'var(--dsw-alias-label-primary)', 'the outline danger label is not the error colour')
  assert.match(outline['border-color'] || '', /--dsw-alias-state-error-primary/, 'the outline danger button keeps a red border')
  assert.equal(outline.background, undefined, 'the outline danger button has no tinted fill at rest')

  const solid = declarationsFor(rules, '.dsh-cleanup-btn-danger-solid')
  assert.ok(solid, 'the solid danger rule exists')
  assert.equal(solid.color, 'var(--dsw-alias-label-on-color)')
  const hover = declarationsFor(rules, '.dsh-cleanup-btn-danger-solid:hover:not(:disabled)')
  assert.ok(hover && hover.background, 'the solid danger hover rule exists')
  for (const [scheme, tokens] of Object.entries(HOST_THEME_TOKENS)) {
    const foreground = resolveCssColor(solid.color, tokens)
    const base = contrastRatio(foreground, resolveCssColor(solid.background, tokens))
    assert.ok(base >= 4.5, 'solid danger contrast ' + base.toFixed(2) + ' (' + scheme + ')')
    const hovered = contrastRatio(foreground, resolveCssColor(hover.background, tokens))
    assert.ok(hovered >= 4.5, 'solid danger hover contrast ' + hovered.toFixed(2) + ' (' + scheme + ')')
  }
})

test('0.7.0 P2-7: the warning summary chip keeps its semantic marker over the inline-action reset', () => {
  const rules = stylesheetRules()
  const inlineActionIndex = rules.findIndex((rule) => rule.selector === '.dsh-cleanup-inline-action')
  const compoundIndex = rules.findIndex((rule) => rule.selector === '.dsh-cleanup-summary-chip-warn.dsh-cleanup-inline-action')
  assert.ok(inlineActionIndex >= 0, 'the generic inline-action rule exists')
  assert.ok(compoundIndex > inlineActionIndex, 'the chip rule follows and outranks the generic reset')
  const composite = declarationsFor(rules, '.dsh-cleanup-summary-chip-warn.dsh-cleanup-inline-action')
  assert.equal(composite.color, 'var(--dsw-alias-label-primary)')
  assert.equal(composite['border-inline-start'], '2px solid var(--dsw-alias-state-warn-primary)')
  assert.equal(composite['padding-inline-start'], '6px')
  assert.equal(composite['font-weight'], '500')
  const computed = cascadeForClasses(rules, ['dsh-cleanup-inline-action', 'dsh-cleanup-summary-chip', 'dsh-cleanup-summary-chip-warn'])
  assert.equal(computed.color, 'var(--dsw-alias-label-primary)', 'the chip text colour wins the cascade')
  assert.equal(computed['border-inline-start'], '2px solid var(--dsw-alias-state-warn-primary)', 'the warning edge survives the cascade')
  assert.equal(computed['font-weight'], '500', 'the chip keeps its weight instead of the button font reset')
})

test('0.7.0 P2-1: deferring a permanent multi-log plan waits for the acknowledgement', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => {
    const plan = planEchoingTargets(body)
    plan.blockers = [{ code: 'SESSION_LIVE', message: 'live', sessionId: 'session-a', workspaceId: null }]
    return { ok: true, plan: plan }
  })
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([
    { kind: 'session', id: 'session-a', title: 'A' },
    { kind: 'session', id: 'session-b', title: 'B' },
    { kind: 'session', id: 'session-c', title: 'C' },
  ])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'deferrable review')
  const tree = () => renderDeep(overlay.component({ api: api, t: api.t }))
  const deferButton = () => findButtonByText(tree(), '安排下次启动删除')
  assert.ok(deferButton(), 'a restart-only blocker offers the next-start route')
  assert.equal(deferButton().props.disabled, true, 'defer is disabled until the permanent acknowledgement is ticked')
  assert.match(collectText(tree()), /我了解将永久删除 3 个会话日志，无法恢复/)
  api.deferPlan()
  await sleep(20)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.defer')).length, 0, 'the controller refuses to queue without the acknowledgement')
  assert.equal(api.dialogStore.getSnapshot().phase, 'review', 'the review stays open')
  api.setDialogPermAck(true)
  assert.equal(deferButton().props.disabled, false, 'the acknowledgement unlocks defer as well as delete')
  api.deferPlan()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'deferred', 'queued plan')
  const deferCall = world.calls.find((call) => call.url.endsWith('cleanup.defer'))
  assert.ok(deferCall, 'the queued plan reaches the Host once acknowledged')
  assert.equal(deferCall.body.mode, 'permanent')
  assert.equal(deferCall.body.targets.length, 3)
  api.disposeDialog()
})

test('0.7.0 P2-2: retrying a failed clear pre-flight preserves the settings surface', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: false,
    error: { code: 'IO_ERROR', message: 'candidates unavailable' },
  }))
  const sectionApi = slotApi(world, 'settings.section')
  const store = sectionApi.createPageStore()
  await store.loadInventory()
  const page = mountSettingsPage(world, store)
  const inlineOverlays = (tree) => findAll(tree, (element) => {
    const className = element && element.props && element.props.className
    return typeof className === 'string' && className.split(' ').indexOf('dsh-cleanup-overlay-inline') !== -1
  })
  const overlayEntry = world.registrations.find((entry) => entry.options.name === 'shell.overlay')

  sectionApi.openWorkspaceClear({ id: 'ws-a', title: 'proj-a' }, { surface: 'settings' })
  await waitFor(() => sectionApi.dialogStore.getSnapshot().phase === 'failed' && sectionApi.dialogStore.getSnapshot().failureStage === 'plan', 'failed settings pre-flight')
  assert.equal(sectionApi.dialogStore.getSnapshot().surface, 'settings')
  assert.equal(inlineOverlays(page.render()).length, 1, 'the failure renders inside the settings sheet')
  assert.equal(overlayEntry.component({ api: sectionApi, t: sectionApi.t }), null, 'the overlay copy stands down')

  sectionApi.retryDialog()
  assert.equal(sectionApi.dialogStore.getSnapshot().surface, 'settings', 'the retry keeps the surface immediately')
  await waitFor(() => sectionApi.dialogStore.getSnapshot().phase === 'failed' && sectionApi.dialogStore.getSnapshot().failureStage === 'plan', 'still failing')
  assert.equal(sectionApi.dialogStore.getSnapshot().surface, 'settings', 'the retried clear remains in settings')
  assert.equal(inlineOverlays(page.render()).length, 1, 'the retried dialog is still hosted by the sheet')

  // The same retry from the shell overlay must stay on the overlay surface too.
  sectionApi.disposeDialog()
  sectionApi.openWorkspaceClear({ id: 'ws-a', title: 'proj-a' })
  await waitFor(() => sectionApi.dialogStore.getSnapshot().phase === 'failed' && sectionApi.dialogStore.getSnapshot().failureStage === 'plan', 'failed overlay pre-flight')
  assert.equal(sectionApi.dialogStore.getSnapshot().surface, 'overlay')
  sectionApi.retryDialog()
  assert.equal(sectionApi.dialogStore.getSnapshot().surface, 'overlay')
  await waitFor(() => sectionApi.dialogStore.getSnapshot().phase === 'failed' && sectionApi.dialogStore.getSnapshot().failureStage === 'plan', 'overlay still failing')
  assert.equal(sectionApi.dialogStore.getSnapshot().surface, 'overlay')
  assert.equal(inlineOverlays(page.render()).length, 0, 'an overlay clear is never hosted by the settings sheet')
  sectionApi.disposeDialog()
  store.dispose()
})

test('0.7.0 P2-3: a save invalidates an in-flight settings load so the older payload is dropped', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const store = slotApi(world, 'settings.section').createPageStore()
  await store.loadSettings()
  assert.equal(store.getSnapshot().settings.trashRetentionDays, 30)
  const realFetch = globalThis.fetch
  const staleSettings = Object.assign({}, world.settingsValues(), { trashRetentionDays: 30 })
  let pendingLoad = null
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('cleanup.settings.get')) {
      return new Promise((resolve) => {
        pendingLoad = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, settings: staleSettings, defaults: staleSettings, persisted: true, warnings: [] }),
        })
      })
    }
    return realFetch(url, init)
  }
  try {
    store.setSettingsField('trashRetentionDays', '31')
    const loading = store.loadSettings()
    await waitFor(() => pendingLoad !== null, 'background load in flight')
    assert.equal(store.getSnapshot().settingsLoading, true)
    const saving = store.saveSettings()
    await saving
    assert.equal(store.getSnapshot().settingsStatus.kind, 'saved')
    assert.equal(store.getSnapshot().settingsForm.trashRetentionDays, '31')
    assert.equal(store.getSnapshot().settingsLoading, false, 'the save releases the load spinner')
    // The stale load resolves only after the save; its payload still carries the old 30.
    pendingLoad()
    await loading
    assert.equal(store.getSnapshot().settingsForm.trashRetentionDays, '31', 'the stale load did not overwrite the saved form')
    assert.equal(store.getSnapshot().settings.trashRetentionDays, 31, 'the saved settings value survives')
    assert.equal(store.getSnapshot().settingsStatus.kind, 'saved', 'the saved status survives the stale load')
    store.dispose()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('0.7.0 P2-4: a failed first restore still attempts the remaining toast entries', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse((body) => ({ ok: true, plan: cleanPlan(body.mode) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10 },
        { kind: 'session', id: 'session-b', status: 'trashed', error: null, movedTo: '/tmp/trash/b', entryId: 'entry-b', bytes: 10 },
      ],
      totals: { trashed: 2, deleted: 0, failed: 0, bytes: 20 },
    },
  }))
  const api = slotApi(world, 'shell.overlay')
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'success close')
  const success = world.notices.filter((notice) => notice.success === true).at(-1)
  assert.ok(success.action, 'the toast carries the undo action')
  let restoreCalls = 0
  world.setRestoreResponse(() => {
    restoreCalls += 1
    return restoreCalls === 1
      ? { ok: false, error: { code: 'IO_ERROR', message: 'first restore fails' } }
      : { ok: true, restoredTo: '/tmp/trash/b' }
  })
  const restoresBefore = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).length
  const refreshesBefore = world.calls.filter((call) => call.url === 'session.refresh').length
  await assert.rejects(() => success.action.run(), 'the accumulated failure still rejects for the Host failure label')
  const attempts = world.calls.filter((call) => call.url.endsWith('cleanup.trash.restore')).slice(restoresBefore)
  assert.deepEqual(attempts.map((call) => call.body), [{ entryId: 'entry-a' }, { entryId: 'entry-b' }], 'the second entry is attempted after the first fails')
  assert.equal(world.calls.filter((call) => call.url === 'session.refresh').length, refreshesBefore + 1, 'the refresh still runs after the partial attempt')
  api.disposeDialog()
})

test('0.7.0 P2-6: an invalid settings draft is dirty, keeps Save enabled and survives a background load', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const api = slotApi(world, 'settings.section')
  const store = api.createPageStore()
  await store.loadInventory()
  await store.loadSettings()
  store.setTab('settings')
  const page = mountSettingsPage(world, store)
  const saveButton = (tree) => findAll(tree, (element) => element && element.type === 'button' && collectText(element) === '保存')[0] || null
  const retentionInput = (tree) => findAll(tree, (element) => element && element.type === 'input' && typeof element.props.id === 'string' && element.props.id.endsWith('-field-trashRetentionDays'))[0] || null

  let tree = page.render()
  assert.equal(saveButton(tree).props.disabled, true, 'a clean form disables Save')
  store.setSettingsField('trashRetentionDays', 'abc')
  tree = page.render()
  assert.equal(saveButton(tree).props.disabled, false, 'a non-numeric draft enables Save so the user can ask for validation')
  store.setSettingsField('trashRetentionDays', '')
  tree = page.render()
  assert.equal(saveButton(tree).props.disabled, false, 'a cleared numeric draft is dirty too')
  assert.equal(retentionInput(tree).props.value, '')

  const savesBefore = world.calls.filter((call) => call.url.endsWith('cleanup.settings.set')).length
  await store.saveSettings()
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.settings.set')).length, savesBefore, 'an invalid draft never reaches the Host')
  tree = page.render()
  assert.equal(retentionInput(tree).props['aria-invalid'], 'true')
  assert.match(collectText(tree), /回收站保留天数必须是数字/, 'the field error is shown')

  // A background load must not replace the invalid draft (or clear its error).
  await store.loadSettings()
  tree = page.render()
  assert.equal(retentionInput(tree).props.value, '', 'the background load did not overwrite the draft')
  assert.equal(retentionInput(tree).props['aria-invalid'], 'true', 'the field error survives the load')
  assert.ok(store.getSnapshot().settingsFieldErrors.trashRetentionDays, 'the error remains in state')
  // Restoring a valid value that matches the saved setting makes the form clean again.
  store.setSettingsField('trashRetentionDays', '30')
  tree = page.render()
  assert.equal(saveButton(tree).props.disabled, true, 'a fixed draft matching the saved value disables Save')
  store.dispose()
})

test('0.7.0 P3: a Host without projection-cache support never reports cacheDropped:false', async () => {
  const world = createContext()
  world.setCapabilities({ usage: false, projectionCache: false, openPath: false })
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const seed = slotApi(world, 'settings.section').createPageStore()
  await seed.loadInventory()
  seed.dispose()
  world.setPlanResponse((body) => ({ ok: true, plan: cleanPlan(body.mode) }))
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [{ kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10, cacheDropped: false }],
      totals: { trashed: 1, deleted: 0, failed: 0, bytes: 10 },
    },
  }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'review phase')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'idle', 'success close')
  const toast = world.notices.filter((notice) => notice.success === true).at(-1).text
  assert.doesNotMatch(toast, /投影缓存未清理/, 'no cache-pending note on a Host without the storage domain')
  // A partial result keeps the done summary; it must be just as silent.
  world.setDeleteResponse(() => ({
    ok: true,
    result: {
      items: [
        { kind: 'session', id: 'session-a', status: 'trashed', error: null, movedTo: '/tmp/trash/a', entryId: 'entry-a', bytes: 10, cacheDropped: false },
        { kind: 'session', id: 'session-b', status: 'failed', error: { code: 'IO_ERROR', message: 'nope' }, movedTo: null, entryId: null, bytes: 0 },
      ],
      totals: { trashed: 1, deleted: 0, failed: 1, bytes: 10 },
    },
  }))
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }], { mode: 'trash' })
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review', 'second review')
  api.confirmDelete()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'done', 'partial done')
  const text = collectText(renderDeep(overlay.component({ api: api, t: api.t })))
  assert.doesNotMatch(text, /投影缓存未清理/, 'the done summary is silent without the capability')
  api.disposeDialog()
})

test('0.7.0 P3 ack: a clear counts its pre-flight total and defer also waits for the acknowledgement', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setCandidatesResponse(() => ({
    ok: true,
    candidates: [{ id: 'session-0', cwd: '/tmp/s0', deletable: false, blockerCodes: ['SESSION_LIVE'] }],
    total: 5,
    truncated: false,
    totals: { count: 5, bytes: 0 },
  }))
  world.setPlanResponse((body) => {
    const plan = planEchoingTargets(body)
    plan.blockers = [{ code: 'SESSION_LIVE', message: 'live', sessionId: 'session-0', workspaceId: null }]
    return { ok: true, plan: plan }
  })
  clearMenuAction(world).run()
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'deferred-route review')
  assert.equal(api.dialogStore.getSnapshot().clear.total, 5)
  assert.equal(api.dialogStore.getSnapshot().clear.deletable, 0)
  api.setDialogMode('permanent')
  await waitFor(() => api.dialogStore.getSnapshot().mode === 'permanent' && api.dialogStore.getSnapshot().plan !== null && api.dialogStore.getSnapshot().refreshing !== true, 'permanent clear plan')
  assert.equal(api.dialogStore.getSnapshot().plan.items.filter((item) => item.kind === 'session').length, 1, 'the current batch holds one log')
  const tree = () => renderDeep(overlay.component({ api: api, t: api.t }))
  assert.match(collectText(tree()), /我了解将永久删除 5 个会话日志，无法恢复/, 'the acknowledgement counts the whole pre-flight total')
  assert.doesNotMatch(collectText(tree()), /含子代理/, 'a plan without descendants must not claim subagents')
  const deferButton = () => findButtonByText(tree(), '安排下次启动删除')
  assert.equal(deferButton().props.disabled, true, 'defer is blocked until the clear acknowledgement is ticked')
  const deferCallsBefore = world.calls.filter((call) => call.url.endsWith('cleanup.defer')).length
  api.deferPlan()
  await sleep(20)
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.defer')).length, deferCallsBefore, 'the controller enforces the clear total too')
  api.setDialogPermAck(true)
  assert.equal(deferButton().props.disabled, false)
  api.deferPlan()
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'deferred', 'queued clear')
  assert.equal(world.calls.filter((call) => call.url.endsWith('cleanup.defer')).length, deferCallsBefore + 1)
  api.disposeDialog()
})

test('0.7.0 P3 ack: the including-subagents copy appears only when the plan carries a descendant log', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  world.setPlanResponse(() => ({
    ok: true,
    plan: {
      ...cleanPlan('permanent'),
      targets: [{ kind: 'session', id: 'session-a', title: 'A', path: null }],
      items: [
        { kind: 'session', id: 'session-a', workspaceId: null, title: 'A', path: '/tmp/a', bytes: 10, files: 1, dirs: 0, parentSessionId: null, isDescendant: false },
        { kind: 'session', id: 'child-1', workspaceId: null, title: 'Child', path: '/tmp/c', bytes: 5, files: 1, dirs: 0, parentSessionId: 'session-a', isDescendant: true },
      ],
      totals: { workspaces: 0, sessions: 2, files: 2, dirs: 0, bytes: 15 },
    },
  }))
  const overlay = world.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const api = overlay.options.inject().api
  api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }])
  await waitFor(() => api.dialogStore.getSnapshot().phase === 'review' && api.dialogStore.getSnapshot().refreshing !== true, 'descendant review')
  const tree = () => renderDeep(overlay.component({ api: api, t: api.t }))
  const confirm = () => findButtonByText(tree(), '永久删除（不可恢复）')
  assert.match(collectText(tree()), /我了解将永久删除 2 个会话日志（含子代理），无法恢复/, 'a real descendant log uses the including-subagents copy')
  assert.equal(confirm().props.disabled, true, 'the acknowledgement is still required')
  api.setDialogPermAck(true)
  assert.equal(confirm().props.disabled, false, 'ticking the acknowledgement enables the delete')
  api.disposeDialog()
})

test('locale: a key no code can reach is not shipped', async () => {
  const world = createContext()
  const { mod } = await loadClient()
  mod.apply(world.ctx)
  const dicts = world.localeState.dicts
  assert.ok(dicts && dicts.zh && dicts.en, 'the client registers zh and en dictionaries')
  // `trash.purgeAllArmed` lost its call site when the reviewed purge replaced the armed state. A key
  // no code can reach is dead weight in the shipped dictionaries and in both locale mirrors.
  for (const locale of ['zh', 'en']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(dicts[locale], 'trash.purgeAllArmed'),
      false,
      `${locale} still ships the unreachable key`,
    )
  }
})

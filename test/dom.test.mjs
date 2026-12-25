/**
 * DOM-level tests: render the real client surfaces with React 18 into a jsdom document, driven by a
 * fake plugin ctx and a routed `fetch` (the transport client.js uses for `/api/cleanup.*`).
 * jsdom/react/react-dom are devDependencies only; when they are not installed (offline checkout)
 * every test here is skipped with a reason instead of failing.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

let deps = null
let depsError = null
try {
  const { JSDOM } = await import('jsdom')
  // react-dom samples `canUseDOM` (and input-event support) when it is first imported, so a DOM must
  // already be global then; each test still boots its own fresh window below.
  const bootstrap = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' })
  for (const key of ['window', 'document', 'navigator']) {
    if (!(key in globalThis) || key !== 'navigator') Object.defineProperty(globalThis, key, { value: key === 'window' ? bootstrap.window : bootstrap.window[key], configurable: true, writable: true })
  }
  const [React, ReactDOMClient, testUtils] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('react-dom/test-utils'),
  ])
  delete globalThis.window
  delete globalThis.document
  deps = { JSDOM, React: React.default ?? React, createRoot: ReactDOMClient.createRoot, act: (React.act ?? testUtils.act) }
} catch (error) {
  deps = null
  depsError = error
}
// CI installs the devDependencies with `npm ci`, so a DOM that cannot boot is a broken pipeline, not
// an offline machine. Fail the file instead of reporting three harmless skips; the error carries the
// import failure so the CI log names the missing/broken package. Local runs without devDependencies
// still skip with a reason.
const requireDom = process.env.DSH_CLEANUP_REQUIRE_DOM === '1'
  || process.env.CI === 'true'
  || process.env.CI === '1'
if (deps === null && requireDom) {
  const detail = depsError instanceof Error ? (depsError.stack ?? depsError.message) : String(depsError)
  throw new Error('dsh-cleanup: the DOM test dependencies (jsdom/react/react-dom) failed to start, but this run requires the DOM tests. Run `npm ci --ignore-scripts` and re-run.\n' + detail)
}
const skip = deps === null ? 'jsdom/react/react-dom devDependencies are not installed' : false

const INVENTORY = {
  ok: true,
  generatedAt: 1,
  dshHome: '/home/.dsh',
  trash: { root: '/home/.dsh/trash', entries: 0, bytes: 0 },
  workspaces: [
    { id: 'workspace-a', title: 'Project Alpha', path: '/tmp/proj-a', state: 'ok', sessionCount: 1, deletable: true, blockerCodes: [] },
    { id: 'workspace-b', title: 'Project Beta', path: '/tmp/proj-b', state: 'ok', sessionCount: 1, deletable: true, blockerCodes: [] },
  ],
  sessions: [
    { id: 'session-a', workspaceId: null, cwd: '/tmp/proj-a', createdAt: 100, eventCount: 3, sizeBytes: 2048, origin: null, parentSessionId: null, live: false, running: false, archived: false, pinned: false, deletable: true, blockerCodes: [] },
    { id: 'session-b', workspaceId: null, cwd: '/tmp/proj-b', createdAt: 50, eventCount: 1, sizeBytes: 8192, origin: null, parentSessionId: null, live: false, running: false, archived: true, pinned: false, deletable: true, blockerCodes: [] },
  ],
  truncated: false,
  sessionListCap: 2000,
}

/** Boot a jsdom window, load client.js through a captured module loader with the real React. */
async function boot(options = {}) {
  const dom = new deps.JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/', pretendToBeVisual: true })
  const w = dom.window
  const saved = {}
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'localStorage', 'IS_REACT_ACT_ENVIRONMENT', 'fetch', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
  }
  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  define('window', w)
  define('document', w.document)
  define('navigator', w.navigator)
  for (const key of ['HTMLElement', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) define(key, w[key])
  define('IS_REACT_ACT_ENVIRONMENT', true)
  const calls = []
  let planResponse = () => ({ ok: true, plan: { id: 'p1', mode: 'trash', targets: [], items: [], blockers: [], warnings: [], totals: { workspaces: 0, sessions: 0, files: 0, dirs: 0, bytes: 0 }, expiresAt: Date.now() + 60000 } })
  const fetchImpl = async (url, init) => {
    const path = String(url)
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ path, body })
    const respond = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) })
    if (path.endsWith('cleanup.inventory')) return respond(options.inventory ?? INVENTORY)
    if (path.endsWith('cleanup.trash.list')) return respond(options.trashList?.(body) ?? { ok: true, entries: [], totals: { entries: 0, bytes: 0 } })
    if (path.endsWith('cleanup.trash.purge.review')) return respond(options.trashPurge?.(body) ?? { ok: false })
    if (path.endsWith('cleanup.usage')) return respond(options.usage ?? { ok: true, available: false, usage: {} })
    if (path.endsWith('cleanup.plan')) return respond(planResponse(body))
    if (path.endsWith('cleanup.measure')) return respond(options.measure?.(body) ?? { ok: true, workspaces: {}, sessions: {} })
    if (path.endsWith('cleanup.settings.get')) return respond({ ok: true, settings: {}, defaults: {}, persisted: true, warnings: [] })
    if (path.endsWith('cleanup.deferred.list')) return respond({ ok: true, entries: [], retained: [] })
    return respond({ ok: true })
  }
  define('fetch', fetchImpl)
  w.fetch = fetchImpl

  let loaded = null
  w.__ModuleLoader__ = { load(entry) { loaded = entry } }
  await import(new URL('../client.js?dom=' + Math.random(), import.meta.url))
  assert.ok(loaded, 'client.js registers with the module loader')
  const plugin = loaded.factory((id) => {
    if (id === 'react') return deps.React
    throw new Error('client.js must only require react, got ' + id)
  })

  const registrations = []
  const menus = []
  const effects = []
  const localeState = { dicts: null }
  const ctx = {
    slots: {
      inject(_slot, factory) { factory(); return () => { } },
      register(options, component) { registrations.push({ options, component }); return () => { } },
      entries(key) {
        if (key === 'sidebar.workspaces' && options.workspaceBrowserStore) {
          return [{ store: { create: () => options.workspaceBrowserStore } }]
        }
        return []
      },
    },
    locale: {
      register(_ns, dicts) { localeState.dicts = dicts; return () => { } },
      bind() {
        return (key, params) => {
          const dict = (localeState.dicts && localeState.dicts.en) || {}
          let text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key
          if (params) for (const [name, value] of Object.entries(params)) text = text.split('{' + name + '}').join(String(value))
          return text
        }
      },
    },
    contextMenus: { register(c) { menus.push(c); return () => { } }, notify() { } },
    effect(factory) { const cleanup = factory(); effects.push(cleanup); return () => cleanup?.() },
    get(name) {
      return name === 'workspaces' ? options.workspaces : undefined
    },
  }
  plugin.apply(ctx)

  const container = w.document.createElement('div')
  w.document.body.appendChild(container)
  const root = deps.createRoot(container)
  const act = deps.act
  const flush = async (n = 5) => { for (let i = 0; i < n; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)) }) }
  const render = async (slotName) => {
    const entry = registrations.find((r) => r.options.name === slotName)
    assert.ok(entry, 'slot registered: ' + slotName)
    const props = entry.options.inject ? entry.options.inject() : {}
    await act(async () => { root.render(deps.React.createElement(entry.component, props)) })
    await flush()
    return entry
  }
  const disposeEffects = () => {
    for (const dispose of effects.splice(0)) { try { if (typeof dispose === 'function') dispose() } catch { } }
  }
  const cleanup = async () => {
    await act(async () => { root.unmount() })
    disposeEffects()
    w.close()
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
  return { w, container, calls, menus, render, flush, act, cleanup, disposeEffects, setPlanResponse(fn) { planResponse = fn } }
}

test('dom: storage page renders a labelled tablist and switches tabs', { skip }, async () => {
  const env = await boot()
  try {
    await env.render('settings.section')
    assert.ok(env.calls.some((c) => c.path.endsWith('cleanup.inventory')), 'page loads the inventory')
    const tabs = [...env.container.querySelectorAll('[role="tab"]')]
    assert.ok(tabs.length >= 3, 'at least three tabs, found ' + tabs.length)
    assert.ok(env.container.querySelector('[role="tablist"]'), 'tabs sit in a tablist')
    const selected = tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true')
    assert.equal(selected.length, 1, 'exactly one tab is selected')
    const other = tabs.find((tab) => tab.getAttribute('aria-selected') !== 'true')
    await env.act(async () => { other.dispatchEvent(new env.w.MouseEvent('click', { bubbles: true })) })
    await env.flush()
    const now = [...env.container.querySelectorAll('[role="tab"]')]
    assert.equal(now[tabs.indexOf(other)].getAttribute('aria-selected'), 'true', 'clicked tab becomes selected')
  } finally {
    await env.cleanup()
  }
})

test('dom: sessions search filters rows', { skip }, async () => {
  const env = await boot()
  try {
    await env.render('settings.section')
    const tabs = [...env.container.querySelectorAll('[role="tab"]')]
    const sessionsTab = tabs.find((tab) => /session/i.test(tab.textContent)) ?? tabs[1]
    await env.act(async () => { sessionsTab.dispatchEvent(new env.w.MouseEvent('click', { bubbles: true })) })
    await env.flush()
    const text = () => env.container.textContent
    assert.match(text(), /proj-a|session-a/, 'first session is listed')
    const search = env.container.querySelector('input.dsh-cleanup-search-input')
    assert.ok(search, 'sessions tab has a search box')
    assert.ok(search.closest('label') || search.getAttribute('aria-label'), 'search box is labelled')
    const setter = Object.getOwnPropertyDescriptor(env.w.HTMLInputElement.prototype, 'value').set
    await env.act(async () => {
      setter.call(search, 'proj-b')
      search.dispatchEvent(new env.w.Event('input', { bubbles: true }))
    })
    await env.flush()
    assert.doesNotMatch(text(), /proj-a/, 'non-matching session is filtered out')
  } finally {
    await env.cleanup()
  }
})

test('dom: size sort uses the same snapshot sizes shown in session rows', { skip }, async () => {
  const env = await boot()
  try {
    await env.render('settings.section')
    const sessionsTab = [...env.container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === 'Sessions')
    await env.act(async () => sessionsTab.click())
    const paths = () => [...env.container.querySelectorAll('.dsh-cleanup-item .dsh-cleanup-path')].map((row) => row.textContent)
    assert.deepEqual(paths(), ['/tmp/proj-a', '/tmp/proj-b'])
    const sort = [...env.container.querySelectorAll('select')].find((field) => field.querySelector('option[value="largest"]'))
    await env.act(async () => {
      sort.value = 'largest'
      sort.dispatchEvent(new env.w.Event('change', { bubbles: true }))
    })
    assert.deepEqual(paths(), ['/tmp/proj-b', '/tmp/proj-a'])
  } finally {
    await env.cleanup()
  }
})

test('dom: workspace search excludes hidden selections from review', { skip }, async () => {
  const env = await boot()
  try {
    await env.render('settings.section')
    const rows = () => [...env.container.querySelectorAll('.dsh-cleanup-item')]
    assert.equal(rows().length, 2)
    await env.act(async () => rows()[0].querySelector('input[type="checkbox"]').click())
    assert.ok(env.container.querySelector('.dsh-cleanup-batchbar'))
    const search = env.container.querySelector('input[type="search"]')
    assert.ok(search, 'workspaces have a labelled search field')
    const setter = Object.getOwnPropertyDescriptor(env.w.HTMLInputElement.prototype, 'value').set
    await env.act(async () => {
      setter.call(search, 'proj-b')
      search.dispatchEvent(new env.w.Event('input', { bubbles: true }))
    })
    assert.equal(rows().length, 1)
    assert.match(rows()[0].textContent, /Project Beta/)
    assert.equal(env.container.querySelector('.dsh-cleanup-batchbar'), null)
  } finally {
    await env.cleanup()
  }
})

test('dom: a workspace row discloses extra environment folders and its blocked state', { skip }, async () => {
  const env = await boot({
    inventory: {
      ...INVENTORY,
      workspaces: [{
        id: 'workspace-extra',
        title: 'Project Extra',
        path: '/tmp/proj-extra',
        extraPaths: ['/tmp/proj-extra/shared', '/tmp/proj-extra/docs'],
        state: 'unsafe',
        stateCode: 'WORKSPACE_HAS_EXTRA_DIRECTORIES',
        sessionCount: 1,
        sessionsInside: 0,
        hasGit: false,
        liveSessions: [],
        deletable: false,
        blockerCodes: ['WORKSPACE_HAS_EXTRA_DIRECTORIES'],
      }],
    },
  })
  try {
    await env.render('settings.section')
    const rows = [...env.container.querySelectorAll('.dsh-cleanup-item')]
    assert.equal(rows.length, 1)
    const pathLines = [...rows[0].querySelectorAll('.dsh-cleanup-path')]
    assert.equal(pathLines.length, 2, 'the main path and the extra-folder summary')
    const extraLine = pathLines.find((node) => /additional folders/.test(node.textContent))
    assert.ok(extraLine, 'the extra-folder summary is rendered')
    assert.equal(extraLine.textContent.trim(), '2 additional folders')
    assert.equal(extraLine.getAttribute('title'), '/tmp/proj-extra/shared\n/tmp/proj-extra/docs')
    assert.ok(
      rows[0].querySelector('[title*="additional folders beyond its main directory"]'),
      'the localized blocker reason is exposed in the row',
    )
    assert.ok(rows[0].querySelector('button[aria-label*="View reason"]'), 'a blocked row offers the reason action')
  } finally {
    await env.cleanup()
  }
})

async function changeField(env, field, value) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set
  await env.act(async () => {
    setter.call(field, value)
    field.dispatchEvent(new env.w.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

test('dom: workspace drill-down starts with just that workspace and keeps the original list position in the filters', { skip }, async () => {
  const env = await boot({ inventory: {
    ...INVENTORY,
    sessions: [
      ...INVENTORY.sessions.map((row, i) => ({ ...row, workspaceId: INVENTORY.workspaces[i].id })),
      { ...INVENTORY.sessions[0], id: 'child', parentSessionId: 'session-a', origin: 'subagent' },
    ],
  } })
  try {
    await env.render('settings.section')
    const get = (selector) => env.container.querySelector(selector)
    const click = (selector) => env.act(async () => get(selector).click())
    const workspaces = '[data-dsh-cleanup-tab="workspaces"]'
    const sessions = '[data-dsh-cleanup-tab="sessions"]'
    const search = '.dsh-cleanup-search-input'
    await click(sessions)
    await changeField(env, get(search), 'proj-b')
    await changeField(env, get('option[value="archived"]').parentElement, 'archived')
    await click('.dsh-cleanup-row-select input')
    await click(workspaces)
    await changeField(env, get(search), 'Alpha')
    await changeField(env, get('select'), 'largest')
    assert.equal(get('.dsh-cleanup-session-link').textContent, '2 sessions', 'includes the inherited child')
    await click('.dsh-cleanup-session-link')
    assert.equal(env.w.document.activeElement, get(sessions))
    assert.equal(get('select').value, 'workspace-a')
    assert.equal(get(search).value, '')
    assert.equal(get('.dsh-cleanup-batchbar'), null)
    assert.equal(get('.dsh-cleanup-path').textContent, '/tmp/proj-a')
    assert.equal(env.container.querySelectorAll('.dsh-cleanup-item').length, 1)
    assert.match(get('.dsh-cleanup-session-count').textContent, /Showing 2 of 2/)
    const wizard = '.dsh-cleanup-filter-actions button[aria-controls]'
    await click(wizard)
    const wizardWorkspace = () => get('.dsh-cleanup-wizard option[value="workspace-a"]').parentElement.value
    assert.equal(wizardWorkspace(), 'workspace-a')
    await click('.dsh-cleanup-wizard-quick button')
    assert.equal(wizardWorkspace(), 'workspace-a')
    await click(wizard)
    await click('.dsh-cleanup-session-count button')
    assert.equal(env.container.querySelectorAll('.dsh-cleanup-item').length, 2)
    await click(workspaces)
    assert.equal(get(search).value, 'Alpha')
    assert.equal(get('select').value, 'largest')
    assert.equal(env.calls.some((c) => c.path.endsWith('cleanup.plan')), false)
  } finally { await env.cleanup() }
})

test('dom: a truncated session list never reports an incomplete workspace count as none', { skip }, async () => {
  const env = await boot({
    inventory: {
      ...INVENTORY,
      truncated: true,
      sessions: [
        { ...INVENTORY.sessions[1], workspaceId: 'workspace-b' },
      ],
    },
  })
  try {
    await env.render('settings.section')
    const rows = [...env.container.querySelectorAll('.dsh-cleanup-item')]
    const rowFor = (title) => rows.find((row) => row.querySelector('.dsh-cleanup-item-title')?.textContent === title)
    const alpha = rowFor('Project Alpha')
    assert.ok(alpha, 'the zero-count workspace row is rendered')
    assert.match(alpha.textContent, /Session count incomplete/)
    assert.equal(alpha.querySelector('.dsh-cleanup-session-link'), null, 'unknown count is not an empty-session link')
    const beta = rowFor('Project Beta')
    const link = beta.querySelector('.dsh-cleanup-session-link')
    assert.ok(link)
    assert.equal(link.textContent, '≥ 1 session')
    assert.match(link.getAttribute('aria-label'), /at least 1.*truncated/)
  } finally {
    await env.cleanup()
  }
})

test('dom: measuring follows the filtered list, distinguishes lower bounds and skips known and shared logs', { skip }, async () => {
  const env = await boot({
    inventory: { ...INVENTORY, sessions: [
      ...INVENTORY.sessions,
      { ...INVENTORY.sessions[0], id: 'other', sizeBytes: null },
      { ...INVENTORY.sessions[1], id: 'unknown', sizeBytes: null },
      { ...INVENTORY.sessions[1], id: 'shared', sizeBytes: null, sharedStorage: true },
    ] },
    measure: () => ({ ok: true, workspaces: { 'workspace-b': { bytes: 4096, truncated: true } }, sessions: {} }),
  })
  try {
    await env.render('settings.section')
    const get = (selector) => env.container.querySelector(selector)
    const measure = () => get('.dsh-cleanup-page-actions .dsh-cleanup-btn-accent')
    const calls = () => env.calls.filter((c) => c.path.endsWith('cleanup.measure')).map((c) => c.body)
    await changeField(env, get('.dsh-cleanup-search-input'), 'proj-b')
    assert.match(measure().textContent, /Measure matches \(1\)/)
    await env.act(async () => measure().click())
    assert.deepEqual(calls(), [{ workspaceIds: ['workspace-b'] }])
    assert.equal(measure(), null)
    assert.match(get('.dsh-cleanup-page-actions').textContent, /Measure again \(1\)/)
    assert.match(get('.dsh-cleanup-size').textContent, /≥ 4 KB/)
    await env.act(async () => get('[data-dsh-cleanup-tab="sessions"]').click())
    assert.equal(get('.dsh-cleanup-size-track span').style.width, '25%')
    await changeField(env, get('.dsh-cleanup-search-input'), 'proj-b')
    await env.act(async () => measure().click())
    assert.deepEqual(calls()[1], { sessionIds: ['unknown'] })
    await changeField(env, get('.dsh-cleanup-search-input'), 'absent')
    assert.equal(measure(), null)
  } finally { await env.cleanup() }
})

test('dom: review dialog opens from the menu, confirm disabled while blocked, Escape restores focus', { skip }, async () => {
  const env = await boot()
  try {
    env.setPlanResponse(() => ({
      ok: true,
      plan: {
        planId: 'plan-blocked', createdAt: 1, expiresAt: 4102444800000, mode: 'trash', allowPermanentDeletion: true,
        targets: [{ kind: 'session', id: 'session-a', title: 'A', path: null }],
        items: [{ kind: 'session', id: 'session-a', workspaceId: null, title: null, path: '/tmp/x', bytes: 10, files: 1, parentSessionId: null, isDescendant: false }],
        blockers: [{ code: 'SESSION_LIVE', message: 'live', target: { kind: 'session', id: 'session-a' } }],
        warnings: [],
        totals: { workspaces: 0, sessions: 1, files: 1, dirs: 0, bytes: 10 },
        confirmation: null,
      },
    }))
    await env.render('shell.overlay')
    const opener = env.w.document.createElement('button')
    env.w.document.body.appendChild(opener)
    opener.focus()
    const menu = env.menus.find((m) => m.id === 'delete-session')
    const [action] = menu.resolve({ sessionId: 'session-a', displayTitle: 'A' })
    await env.act(async () => { action.run() })
    await env.flush(10)
    const dialog = env.w.document.querySelector('[role="dialog"], [role="alertdialog"]')
    assert.ok(dialog, 'review dialog is rendered')
    assert.equal(dialog.getAttribute('aria-modal'), 'true', 'dialog is modal')
    assert.ok(dialog.getAttribute('aria-labelledby') || dialog.getAttribute('aria-label'), 'dialog is labelled')
    assert.ok(env.calls.some((c) => c.path.endsWith('cleanup.plan')), 'opening the dialog requests a plan')
    const buttons = [...dialog.querySelectorAll('button')]
    const disabled = buttons.filter((b) => b.disabled)
    assert.ok(disabled.length >= 1, 'a blocked plan leaves the confirm button disabled')
    await env.act(async () => {
      dialog.dispatchEvent(new env.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await env.flush(10)
    assert.equal(env.w.document.querySelector('[role="dialog"], [role="alertdialog"]'), null, 'Escape closes the dialog')
    assert.equal(env.w.document.activeElement, opener, 'focus returns to the opener')
  } finally {
    await env.cleanup()
  }
})

test('dom: a session review opens with permanent deletion selected', { skip }, async () => {
  const env = await boot()
  try {
    env.setPlanResponse((body) => ({
      ok: true,
      plan: {
        planId: 'plan-permanent', createdAt: 1, expiresAt: 4102444800000, mode: body.mode, allowPermanentDeletion: true,
        targets: [{ kind: 'session', id: 'session-a', title: 'A', path: null }],
        items: [{
          kind: 'session', id: 'session-a', workspaceId: null, title: null, path: '/tmp/x',
          bytes: 10, files: 1, dirs: 0, parentSessionId: null, isDescendant: false,
        }],
        blockers: [], warnings: [],
        totals: { workspaces: 0, sessions: 1, files: 1, dirs: 0, bytes: 10 },
        confirmation: null,
      },
    }))
    await env.render('shell.overlay')
    const menu = env.menus.find((m) => m.id === 'delete-session')
    const [action] = menu.resolve({ sessionId: 'session-a', displayTitle: 'A' })
    await env.act(async () => { action.run() })
    await env.flush(10)
    const dialog = env.w.document.querySelector('[role="dialog"], [role="alertdialog"]')
    assert.ok(dialog, 'review dialog is rendered')
    const radios = [...dialog.querySelectorAll('input[type="radio"]')]
    const permanent = radios.find((input) => input.value === 'permanent')
    const trash = radios.find((input) => input.value === 'trash')
    assert.ok(permanent && trash, 'both mode radios render')
    assert.equal(permanent.checked, true, 'permanent deletion is preselected for a session review')
    assert.equal(trash.checked, false)
    assert.match(dialog.textContent, /Permanent deletion destroys the data immediately/)
  } finally {
    await env.cleanup()
  }
})

test('dom: review groups the same blocker and names the affected sessions', { skip }, async () => {
  const env = await boot()
  try {
    env.setPlanResponse(() => ({
      ok: true,
      plan: {
        planId: 'blocked-family', mode: 'trash', expiresAt: 4102444800000,
        targets: [{ kind: 'session', id: 'session-a', title: 'Parent session' }],
        items: [
          { kind: 'session', id: 'session-a', title: 'Parent session', bytes: 10, files: 1 },
          { kind: 'session', id: 'session-b', title: 'Child session', bytes: 20, files: 1, parentSessionId: 'session-a', isDescendant: true },
        ],
        blockers: [
          { code: 'SESSION_RUNNING', message: 'Parent is running', sessionId: 'session-a' },
          { code: 'SESSION_RUNNING', message: 'Child is running', sessionId: 'session-b' },
        ],
        warnings: [],
        totals: { workspaces: 0, sessions: 2, files: 2, dirs: 0, bytes: 30 },
      },
    }))
    await env.render('shell.overlay')
    const menu = env.menus.find((item) => item.id === 'delete-session')
    const [action] = menu.resolve({ sessionId: 'session-a', displayTitle: 'Parent session' })
    await env.act(async () => action.run())
    await env.flush(10)
    const dialog = env.container.querySelector('[role="dialog"], [role="alertdialog"]')
    assert.ok(dialog)
    const blockers = dialog.querySelectorAll('.dsh-cleanup-notice-error')
    assert.equal(blockers.length, 1)
    assert.match(blockers[0].querySelector('summary').textContent, /2/)
    assert.match(blockers[0].textContent, /Parent session/)
    assert.match(blockers[0].textContent, /Child session/)
  } finally {
    await env.cleanup()
  }
})

test('dom: force-delete toggle re-plans idle live sessions and enables deletion', { skip }, async () => {
  const env = await boot()
  try {
    const base = {
      createdAt: 1,
      expiresAt: 4102444800000,
      mode: 'trash',
      allowPermanentDeletion: true,
      targets: [{ kind: 'session', id: 'session-a', title: 'A', path: null }],
      items: [{ kind: 'session', id: 'session-a', workspaceId: null, title: 'A', path: '/tmp/x', bytes: 10, files: 1, parentSessionId: null, isDescendant: false }],
      totals: { workspaces: 0, sessions: 1, files: 1, dirs: 0, bytes: 10 },
      confirmation: null,
    }
    env.setPlanResponse((body) => ({
      ok: true,
      plan: body.force === true
        ? {
          ...base,
          planId: 'plan-force',
          force: true,
          blockers: [],
          warnings: [{ code: 'FORCED_LIVE_SESSION', sessionId: 'session-a', message: 'forced' }],
        }
        : {
          ...base,
          planId: 'plan-blocked',
          blockers: [{ code: 'SESSION_LIVE', message: 'live', sessionId: 'session-a' }],
          warnings: [],
        },
    }))
    await env.render('shell.overlay')
    const menu = env.menus.find((item) => item.id === 'delete-session')
    const [action] = menu.resolve({ sessionId: 'session-a', displayTitle: 'A' })
    await env.act(async () => action.run())
    await env.flush(10)
    const dialog = env.container.querySelector('[role="dialog"], [role="alertdialog"]')
    assert.ok(dialog)
    const deleteButton = () => [...dialog.querySelectorAll('button')].find((button) => /^(Delete|Force delete)$/.test(button.textContent))
    const forceInput = () => {
      const label = [...dialog.querySelectorAll('label')].find((entry) => /Force-delete in-use sessions/.test(entry.textContent))
      return label ? label.querySelector('input[type="checkbox"]') : null
    }
    assert.equal(deleteButton().disabled, true, 'the blocked plan cannot be deleted yet')
    assert.ok(forceInput(), 'an idle live blocker offers the force toggle')
    assert.equal(forceInput().checked, false, 'force deletion is opt-in')

    await env.act(async () => forceInput().click())
    await env.flush(10)
    assert.ok(env.calls.some((call) => call.path.endsWith('cleanup.plan') && call.body.force === true), 'the re-plan carries force:true')
    assert.equal(forceInput().checked, true)
    assert.equal(deleteButton().textContent, 'Force delete')
    assert.equal(deleteButton().disabled, false, 'the force plan is executable')
    assert.match(dialog.textContent, /These sessions are in use and will be closed and deleted/)
    assert.match(dialog.textContent, /A/, 'the force warning names the affected session')

    await env.act(async () => forceInput().click())
    await env.flush(10)
    assert.equal(deleteButton().textContent, 'Delete')
    assert.equal(deleteButton().disabled, true, 'turning force off restores the blocker')
    const planCalls = env.calls.filter((call) => call.path.endsWith('cleanup.plan'))
    assert.notEqual(planCalls.at(-1).body.force, true, 'the non-force re-plan omits force')
  } finally {
    await env.cleanup()
  }
})

test('dom: trash pagination preserves total count and emptying requires a visible scope', { skip }, async () => {
  const entries = [
    { id: 'entry-0', title: 'First page log', restorable: true, bytes: 20 },
    { id: 'entry-100', title: 'Later page log', restorable: false, partialPurge: true, bytes: 30 },
  ]
  const env = await boot({
    trashList: ({ offset }) => ({
      ok: true, offset, entries: [entries[offset > 0 ? 1 : 0]], total: 101,
      nextOffset: offset === 0 ? 100 : null, truncated: offset === 0,
      totals: { entries: 101, bytes: 2048 },
    }),
    trashPurge: () => ({ ok: true, purgePlanId: 'reviewed', entries: 101, bytes: 2048, expiresAt: Date.now() + 30_000 }),
  })
  try {
    await env.render('settings.section')
    const tab = [...env.container.querySelectorAll('[role="tab"]')].find((element) => element.textContent === 'Trash')
    await env.act(async () => tab.click())
    const button = (text) => [...env.container.querySelectorAll('button')].find((element) => element.textContent === text)
    assert.match(env.container.textContent, /First page log/)
    await env.act(async () => button('Next page').click())
    assert.match(env.container.textContent, /Later page log/)
    assert.match(env.container.textContent, /Permanent deletion was interrupted/)
    assert.equal(button('Restore'), undefined)
    await env.act(async () => button('Empty trash').click())
    assert.match(env.container.textContent, /Permanently delete the 101 reviewed entries/)
    assert.deepEqual(env.calls.filter((call) => call.path.endsWith('cleanup.trash.purge.review')).map((call) => call.body), [{ preview: true }])
  } finally {
    await env.cleanup()
  }
})

test('dom: searching trash disarms the preview, hides global actions and shows a reversible confirmation step for a single row', { skip }, async () => {
  const env = await boot({
    inventory: { ...INVENTORY, trash: { ...INVENTORY.trash, entries: 2, overCapacity: true, suggestedEntryIds: ['unrelated'] } },
    trashList: () => ({ ok: true, entries: [{ id: 'a', title: 'Archive', bytes: 1024, bytesTruncated: true, restorable: true }], totals: { entries: 1, bytes: 1024 }, bytesComplete: false }),
    trashPurge: () => ({ ok: true, purgePlanId: 'all', entries: 2, bytes: 2048, expiresAt: Date.now() + 30000 }),
  })
  try {
    await env.render('settings.section')
    const get = (selector) => env.container.querySelector(selector)
    const button = (text) => [...env.container.querySelectorAll('button')].find((node) => node.textContent === text)
    await env.act(async () => get('[data-dsh-cleanup-tab="trash"]').click())
    assert.ok(get('.dsh-cleanup-retention button'))
    await env.act(async () => get('.dsh-cleanup-retention button').click())
    assert.match(get('.dsh-cleanup-retention').textContent, /oldest 1 item.*cannot be undone/)
    await env.act(async () => button('Cancel').click())
    assert.equal(button('Confirm permanent delete'), undefined)
    await env.act(async () => button('Empty trash').click())
    assert.ok(button('Confirm empty trash'))
    await changeField(env, get('.dsh-cleanup-search-input'), 'Archive')
    assert.equal(button('Confirm empty trash'), undefined)
    await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
    assert.equal(button('Empty trash'), undefined)
    assert.equal(get('.dsh-cleanup-retention button'), null)
    assert.match(get('.dsh-cleanup-panel-head').textContent, /1 match · ≥ 1 KB/)
    assert.match(get('.dsh-cleanup-row-size').textContent, /≥ 1 KB/)
    await env.act(async () => button('Delete permanently').click())
    assert.match(get('.dsh-cleanup-purge-warning').textContent, /Archive.*cannot be undone/)
    await env.act(async () => button('Cancel').click())
    assert.equal(get('.dsh-cleanup-purge-warning'), null)
    assert.deepEqual(env.calls.filter((c) => c.path.includes('trash.purge')).map((c) => c.body), [{ preview: true }])
  } finally { await env.cleanup() }
})

test('dom: a failed trash reload disarms confirmation and both errors remain independently retryable', { skip }, async () => {
  let listFails = false
  let previewOk = true
  const env = await boot({
    trashList: () => listFails
      ? { ok: false, error: { code: 'IO_ERROR', message: 'list failed' } }
      : {
        ok: true,
        entries: [{ id: 'a', title: 'Archive', kind: 'session', originalPath: '/tmp/a', movedAt: 1, bytes: 1024, restorable: true }],
        totals: { entries: 1, bytes: 1024 },
      },
    trashPurge: () => previewOk
      ? { ok: true, purgePlanId: 'all', entries: 1, bytes: 1024, expiresAt: Date.now() + 30_000 }
      : { ok: false, error: { code: 'BAD_REQUEST', message: 'preview failed' } },
  })
  try {
    await env.render('settings.section')
    const get = (selector) => env.container.querySelector(selector)
    const all = (selector) => [...env.container.querySelectorAll(selector)]
    const button = (text, root = env.container) => [...root.querySelectorAll('button')].find((node) => node.textContent === text)
    const errors = () => all('.dsh-cleanup-banner-error')
    const previewCalls = () => env.calls.filter((call) => call.path.endsWith('cleanup.trash.purge.review')).length
    await env.act(async () => all('[role="tab"]').find((tab) => tab.textContent === 'Trash').click())
    await env.flush()

    await env.act(async () => button('Empty trash').click())
    await env.flush()
    assert.ok(button('Confirm empty trash'))
    listFails = true
    await env.act(async () => button('Refresh').click())
    await env.flush()
    assert.equal(button('Confirm empty trash'), undefined, 'a list failure drops the pending empty-trash confirmation')
    assert.equal(button('Empty trash'), undefined)
    assert.equal(errors().length, 1)
    assert.match(errors()[0].textContent, /file system operation failed/i)

    listFails = false
    await env.act(async () => errors()[0].querySelector('button').click())
    await env.flush()
    assert.equal(errors().length, 0)
    assert.match(env.container.textContent, /Archive/)

    previewOk = false
    await env.act(async () => button('Empty trash').click())
    await env.flush()
    assert.match(errors()[0].textContent, /request was invalid/i)
    listFails = true
    await env.act(async () => button('Refresh').click())
    await env.flush()
    assert.equal(errors().length, 2, 'action and list errors are shown side by side')
    const actionErrorBanner = () => errors().find((banner) => /request was invalid/i.test(banner.textContent))
    const previewsBefore = previewCalls()
    await env.act(async () => actionErrorBanner().querySelector('button').click())
    await env.flush()
    assert.equal(errors().length, 2, 'a still-failing list leaves both errors visible')
    assert.equal(previewCalls(), previewsBefore, 'the preview is not re-requested until the list reload succeeds')

    listFails = false
    previewOk = true
    await env.act(async () => actionErrorBanner().querySelector('button').click())
    await env.flush()
    assert.equal(errors().length, 0)
    assert.equal(previewCalls(), previewsBefore + 1)
    assert.ok(button('Confirm empty trash'), 'the one-click retry reloads the list and reopens the preview')
    assert.match(env.container.textContent, /Archive/)
  } finally {
    await env.cleanup()
  }
})

test('dom: partial usage and a session with no independent log have distinct states', { skip }, async () => {
  const env = await boot({
    inventory: {
      ...INVENTORY, capabilities: { usage: true },
      sessions: [
        INVENTORY.sessions[0],
        { ...INVENTORY.sessions[1], sizeBytes: null, bytesSource: 'none', deletable: false, blockerCodes: ['SESSION_NOT_DELETABLE'], sharedStorage: true },
      ],
    },
    usage: { ok: true, available: true, usage: { 'session-a': { totalTokens: 0, requestCount: 1, complete: false } } },
  })
  try {
    await env.render('settings.section')
    const tab = [...env.container.querySelectorAll('[role="tab"]')].find((element) => element.textContent === 'Sessions')
    await env.act(async () => tab.click())
    const usage = env.container.querySelector('.dsh-cleanup-usage-toggle input')
    await env.act(async () => usage.click())
    assert.match(env.container.textContent, /Partial usage/)
    assert.match(env.container.textContent, /No individual log size/)
    assert.equal([...env.container.querySelectorAll('button')].some((button) => button.textContent === 'Measure size'), false)
  } finally {
    await env.cleanup()
  }
})

test('dom: sidebar workspace header has one state-aware expand/collapse toggle with a tooltip', { skip }, async () => {
  const calls = []
  const listeners = new Set()
  let doc = null
  let snapshot = { groupBy: 'workspace', groupExpansion: {} }
  const actionsById = { setGroupExpanded(key, expanded) {
    calls.push([key, expanded])
    snapshot = { ...snapshot, groupExpansion: { ...snapshot.groupExpansion, [key]: expanded } }
    if (doc !== null) {
      for (const row of doc.querySelectorAll('[data-row-key^="workspace:"]')) {
        if (row.getAttribute('data-row-key') === 'workspace:' + key) row.setAttribute('aria-expanded', expanded ? 'true' : 'false')
      }
    }
    for (const listener of listeners) listener()
  } }
  const workspaceStore = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    actions: actionsById,
    clearPersisted() { },
  }
  const workspaces = {
    list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-a' }, { workspaceId: 'ws-b' }] }) },
  }
  const env = await boot({ workspaceBrowserStore: workspaceStore, workspaces })
  try {
    doc = env.w.document
    const header = doc.createElement('div')
    header.setAttribute('data-sidebar-workspace-header', '')
    const label = doc.createElement('span')
    label.className = 'x_sectionLabel'
    label.textContent = 'Workspaces'
    header.appendChild(label)
    const actions = doc.createElement('div')
    actions.className = 'x_headerActions'
    const nativeOne = doc.createElement('button')
    nativeOne.className = 'x_iconButton'
    nativeOne.setAttribute('aria-label', 'View options')
    const nativeTwo = doc.createElement('button')
    nativeTwo.className = 'x_iconButton'
    nativeTwo.setAttribute('aria-label', 'Add workspace')
    actions.appendChild(nativeOne)
    actions.appendChild(nativeTwo)
    header.appendChild(actions)
    doc.body.appendChild(header)
    const rows = []
    for (const key of ['ws-a', 'ws-b', 'ws-dom']) {
      const row = doc.createElement('div')
      row.setAttribute('data-row-key', 'workspace:' + key)
      row.setAttribute('aria-expanded', 'false')
      doc.body.appendChild(row)
      rows.push(row)
    }
    await env.flush()

    const toggle = () => actions.querySelector('[data-dsh-cleanup-sidebar-action]')
    const toggles = () => actions.querySelectorAll('[data-dsh-cleanup-sidebar-action]')
    assert.equal(toggles().length, 1, 'only one of expand/collapse is on screen')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all', 'with every project collapsed the toggle offers expand')
    assert.equal(actions.firstElementChild, toggle(), 'the toggle leads the native action cluster')
    assert.equal(actions.children.length, 3, 'both native header actions are preserved')
    assert.equal(actions.getAttribute('data-dsh-cleanup-workspace-actions'), '')
    assert.equal(toggle().getAttribute('aria-label'), 'Expand all projects')
    assert.ok(toggle().querySelector('svg'), 'the toggle draws its icon')

    // Hovering shows the portalled tooltip after the shared 500 ms delay; leaving hides it.
    await env.act(async () => { toggle().dispatchEvent(new env.w.MouseEvent('mouseenter')) })
    await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)) })
    const tip = doc.getElementById('dsh-cleanup-sidebar-tooltip')
    assert.ok(tip, 'the tooltip is appended outside the clipped header')
    assert.equal(tip.getAttribute('role'), 'tooltip')
    assert.equal(tip.hidden, false)
    assert.equal(tip.textContent, 'Expand all projects')
    assert.equal(toggle().getAttribute('aria-describedby'), tip.id)
    await env.act(async () => { toggle().dispatchEvent(new env.w.MouseEvent('mouseleave')) })
    assert.equal(tip.hidden, true, 'mouseleave hides the tooltip')
    assert.equal(toggle().getAttribute('aria-describedby'), null)

    // Expand all drives the browser's own view store for every workspace, ungrouped and DOM row,
    // then flips the same control to Collapse all once any project is open.
    await env.act(async () => { toggle().click() })
    await env.flush(6)
    assert.deepEqual(calls, [['', true], ['ws-a', true], ['ws-b', true], ['ws-dom', true]])
    assert.equal(toggles().length, 1, 'the control stays a single button')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'collapse-all')
    assert.equal(toggle().getAttribute('aria-label'), 'Collapse all projects')
    calls.length = 0
    await env.act(async () => { toggle().click() })
    await env.flush(6)
    assert.deepEqual(calls, [['', false], ['ws-a', false], ['ws-b', false], ['ws-dom', false]], 'collapse all clears every group key')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all', 'with every project closed the toggle offers expand again')

    // Manually opening one project (a row aria-expanded change, not our action) flips the control.
    await env.act(async () => { rows[0].setAttribute('aria-expanded', 'true') })
    await env.flush(6)
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'collapse-all', 'one expanded project is enough to offer collapse')
    await env.act(async () => { rows[0].setAttribute('aria-expanded', 'false') })
    await env.flush(6)
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all', 'collapsing the last project restores expand')

    // Flat list grouping has no groups: the control stands down and restores on grouped views.
    // A hover timer still pending when the control is removed must not later orphan a tooltip.
    await env.act(async () => { toggle().dispatchEvent(new env.w.MouseEvent('mouseenter')) })
    snapshot = { ...snapshot, groupBy: 'flat' }
    await env.act(async () => { for (const listener of listeners) listener() })
    await env.flush(6)
    assert.equal(toggles().length, 0, 'flat mode removes the project-only control')
    assert.equal(actions.hasAttribute('data-dsh-cleanup-workspace-actions'), false)
    await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)) })
    const orphanTip = doc.getElementById('dsh-cleanup-sidebar-tooltip')
    assert.ok(orphanTip === null || orphanTip.hidden === true, 'a pending hover timer cannot orphan the tooltip after removal')
    snapshot = { ...snapshot, groupBy: 'workspace-tree' }
    await env.act(async () => { for (const listener of listeners) listener() })
    await env.flush(6)
    assert.equal(toggles().length, 1, 'grouped mode brings the control back')

    // The collapsed rail has no section label; the wide-only control stands down there too.
    header.removeChild(label)
    await env.flush(6)
    assert.equal(toggles().length, 0, 'rail mode removes the wide-only control')
    header.insertBefore(label, actions)
    await env.flush(6)
    assert.equal(toggles().length, 1, 'returning to wide mode restores it')

    env.disposeEffects()
    assert.equal(actions.querySelectorAll('[data-dsh-cleanup-sidebar-action]').length, 0, 'dispose removes the injected control')
    assert.equal(doc.getElementById('dsh-cleanup-sidebar-tooltip'), null, 'dispose removes the tooltip')
  } finally {
    await env.cleanup()
  }
})

test('dom: sidebar toggle stays absent without a live workspace view store', { skip }, async () => {
  const env = await boot()
  try {
    const doc = env.w.document
    const header = doc.createElement('div')
    header.setAttribute('data-sidebar-workspace-header', '')
    const label = doc.createElement('span')
    label.className = 'x_sectionLabel'
    label.textContent = 'Workspaces'
    header.appendChild(label)
    const actions = doc.createElement('div')
    actions.className = 'x_headerActions'
    const nativeButton = doc.createElement('button')
    nativeButton.className = 'x_iconButton'
    actions.appendChild(nativeButton)
    header.appendChild(actions)
    doc.body.appendChild(header)
    await env.flush(6)
    assert.equal(actions.querySelectorAll('[data-dsh-cleanup-sidebar-action]').length, 0, 'no dead control without a store')
    assert.equal(actions.hasAttribute('data-dsh-cleanup-workspace-actions'), false, 'native cluster width is untouched')
    assert.equal(actions.children.length, 1, 'the native header actions are untouched')
  } finally {
    await env.cleanup()
  }
})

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
    if (path.endsWith('cleanup.candidates')) {
      return respond(options.candidates?.(body) ?? { ok: true, candidates: [], total: 0, truncated: false, totals: { count: 0, bytes: 0 } })
    }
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
      inject(slot, factory) {
        // A Host that predates the official sidebar header action never declares the slot, so
        // `slots.inject` never runs its callback; `headerActionSlot: false` simulates that.
        if (slot === 'sidebar.workspaces.header.action' && options.headerActionSlot === false) return () => { }
        factory(); return () => { }
      },
      register(options, component) { registrations.push({ options, component }); return () => { } },
      entries(key) {
        if (key === 'sidebar.workspaces' && options.workspaceBrowserStore) {
          return [{ store: { create: () => options.workspaceBrowserStore } }]
        }
        return []
      },
      spec(slot) {
        if (slot === 'sidebar.workspaces.header.action') {
          return options.headerActionSlot === false ? undefined : { kind: 'list', scope: 'root' }
        }
        return undefined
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
  let unmounted = false
  /** Unmount the rendered entry while keeping the window alive (P1-5 unmount test). */
  const unmountRender = async () => {
    if (unmounted) return
    unmounted = true
    await act(async () => { root.unmount() })
  }
  const disposeEffects = () => {
    for (const dispose of effects.splice(0)) { try { if (typeof dispose === 'function') dispose() } catch { } }
  }
  const cleanup = async () => {
    if (!unmounted) {
      unmounted = true
      await act(async () => { root.unmount() })
    }
    disposeEffects()
    w.close()
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
  return { w, container, calls, menus, registrations, render, unmountRender, flush, act, cleanup, disposeEffects, setPlanResponse(fn) { planResponse = fn } }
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
    assert.equal(pathLines.length, 3, 'the main path plus one list item per extra folder')
    assert.deepEqual(
      pathLines.slice(1).map((node) => node.textContent.trim()),
      ['/tmp/proj-extra/shared', '/tmp/proj-extra/docs'],
      'the extra folders are enumerated instead of hidden behind a title attribute',
    )
    const extraSummary = rows[0].querySelector('.dsh-cleanup-extra-dirs summary')
    assert.ok(extraSummary, 'the extra-folder summary is rendered as a disclosure')
    assert.equal(extraSummary.textContent.trim(), '2 additional folders')
    assert.match(rows[0].textContent, /remove them in DSH's Edit workspace dialog/, 'the disclosure explains why the row is blocked')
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
    assert.equal(
      dialog.querySelector('.dsh-cleanup-section-title').textContent,
      'Deletion mode',
      'the mode selector now leads the dialog body (P2-10)',
    )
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
    const deleteButton = () => [...dialog.querySelectorAll('button')].find((button) => /^(Move to trash|Force delete)$/.test(button.textContent))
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
    assert.equal(deleteButton().textContent, 'Move to trash')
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

/** A workspace-browser view store stub whose expansion writes also update the drawn rows. */
function makeWorkspaceBrowserStore(getDoc) {
  const calls = []
  const listeners = new Set()
  let snapshot = { groupBy: 'workspace', groupExpansion: {} }
  return {
    calls,
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      actions: {
        setGroupExpanded(key, expanded) {
          calls.push([key, expanded])
          snapshot = { ...snapshot, groupExpansion: { ...snapshot.groupExpansion, [key]: expanded } }
          const doc = typeof getDoc === 'function' ? getDoc() : null
          if (doc !== null) {
            for (const row of doc.querySelectorAll('[data-row-key^="workspace:"]')) {
              if (row.getAttribute('data-row-key') === 'workspace:' + key) {
                row.setAttribute('aria-expanded', expanded ? 'true' : 'false')
              }
            }
          }
          for (const listener of listeners) listener()
        },
      },
      clearPersisted() { },
    },
    setGroupBy(groupBy) {
      snapshot = { ...snapshot, groupBy }
      for (const listener of listeners) listener()
    },
  }
}

const WORKSPACE_SERVICE = {
  list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-a' }, { workspaceId: 'ws-b' }] }) },
}

/** The legacy DOM the fallback injects into: a wide header with its native action cluster. */
function appendWorkspaceHeader(doc) {
  const header = doc.createElement('div')
  header.setAttribute('data-sidebar-workspace-header', '')
  const label = doc.createElement('span')
  label.className = 'x_sectionLabel'
  label.textContent = 'Workspaces'
  header.appendChild(label)
  const actions = doc.createElement('div')
  actions.className = 'x_headerActions'
  for (const name of ['View options', 'Add workspace']) {
    const native = doc.createElement('button')
    native.className = 'x_iconButton'
    native.setAttribute('aria-label', name)
    actions.appendChild(native)
  }
  header.appendChild(actions)
  doc.body.appendChild(header)
  return { header, actions, label }
}

function appendWorkspaceRows(doc, keys) {
  const rows = []
  for (const key of keys) {
    const row = doc.createElement('div')
    row.setAttribute('data-row-key', 'workspace:' + key)
    row.setAttribute('aria-expanded', 'false')
    doc.body.appendChild(row)
    rows.push(row)
  }
  return rows
}

test('dom: sidebar uses the official header action slot when the Host declares it', { skip }, async () => {
  let doc = null
  const browser = makeWorkspaceBrowserStore(() => doc)
  const env = await boot({ workspaceBrowserStore: browser.store, workspaces: WORKSPACE_SERVICE })
  try {
    doc = env.w.document
    const entry = env.registrations.find((item) => item.options.name === 'sidebar.workspaces.header.action')
    assert.ok(entry, 'the official header action slot is registered')
    assert.equal(entry.options.id, 'dsh-cleanup-expand-all')
    assert.equal(entry.options.order, 100)
    assert.equal(entry.options.locale, 'cleanup')
    const { actions } = appendWorkspaceHeader(doc)
    // `ws-dom` exists only as a host row marker; the official slot must not depend on it (P3).
    appendWorkspaceRows(doc, ['ws-a', 'ws-b', 'ws-dom'])
    await env.render('sidebar.workspaces.header.action')
    const toggle = () => env.container.querySelector('button[data-dsh-cleanup-sidebar-action]')
    assert.ok(toggle(), 'the slot entry renders the expand/collapse toggle')
    assert.equal(toggle().getAttribute('aria-label'), 'Expand all projects')
    assert.equal(toggle().title, 'Expand all projects', 'the button carries a native tooltip')
    assert.ok(toggle().querySelector('svg'), 'the toggle draws its icon')
    assert.equal(toggle().querySelector('svg').getAttribute('aria-hidden'), 'true')

    await env.act(async () => { toggle().click() })
    await env.flush(6)
    assert.deepEqual(browser.calls, [['', true], ['ws-a', true], ['ws-b', true]], 'the official slot expands the service/store groups and ignores host row markers')
    assert.equal(browser.calls.some((call) => call[0] === 'ws-dom'), false, 'the official slot never collects DOM-only keys')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'collapse-all')
    assert.equal(toggle().getAttribute('aria-label'), 'Collapse all projects')
    assert.equal(toggle().title, 'Collapse all projects')
    browser.calls.length = 0
    await env.act(async () => { toggle().click() })
    await env.flush(6)
    assert.deepEqual(browser.calls, [['', false], ['ws-a', false], ['ws-b', false]], 'collapse all clears the service/store groups without reading host rows')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all')

    // Flat grouping has no groups: the slot entry renders nothing.
    await env.act(async () => browser.setGroupBy('flat'))
    await env.flush(6)
    assert.equal(toggle(), null, 'flat mode hides the project-only control')
    await env.act(async () => browser.setGroupBy('workspace-tree'))
    await env.flush(6)
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all', 'grouped mode brings the control back')

    // The official slot cleared the legacy fallback timer: no DOM control is ever injected.
    await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 1300)) })
    await env.flush(6)
    assert.equal(actions.querySelectorAll('[data-dsh-cleanup-sidebar-action]').length, 0, 'the official slot never coexists with the fallback')
    assert.equal(actions.hasAttribute('data-dsh-cleanup-workspace-actions'), false)
    assert.equal(actions.children.length, 2, 'the native header actions are untouched')
    assert.equal(doc.querySelector('.dsh-cleanup-sidebar-tooltip'), null, 'the plugin appends no tooltip to document.body')

    env.disposeEffects()
  } finally {
    await env.cleanup()
  }
})

test('dom: legacy sidebar fallback injects a native-title toggle without a body tooltip', { skip }, async () => {
  let doc = null
  const browser = makeWorkspaceBrowserStore(() => doc)
  const env = await boot({
    workspaceBrowserStore: browser.store,
    workspaces: WORKSPACE_SERVICE,
    headerActionSlot: false,
  })
  try {
    doc = env.w.document
    const { header, actions, label } = appendWorkspaceHeader(doc)
    const rows = appendWorkspaceRows(doc, ['ws-a', 'ws-b', 'ws-dom'])
    await env.flush(6)
    // `slots.inject` never ran (the Host did not declare the slot), so the DOM fallback waits out
    // its grace period before injecting anything.
    assert.equal(actions.querySelectorAll('[data-dsh-cleanup-sidebar-action]').length, 0, 'no DOM injection before the declaration grace period')
    await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 1300)) })
    await env.flush(6)

    const toggle = () => actions.querySelector('[data-dsh-cleanup-sidebar-action]')
    const toggles = () => actions.querySelectorAll('[data-dsh-cleanup-sidebar-action]')
    assert.equal(toggles().length, 1, 'only one of expand/collapse is on screen')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all', 'with every project collapsed the toggle offers expand')
    assert.equal(actions.firstElementChild, toggle(), 'the toggle leads the native action cluster')
    assert.equal(actions.children.length, 3, 'both native header actions are preserved')
    assert.equal(actions.getAttribute('data-dsh-cleanup-workspace-actions'), '')
    assert.equal(toggle().getAttribute('aria-label'), 'Expand all projects')
    assert.equal(toggle().title, 'Expand all projects', 'the fallback uses a native title, not a body tooltip')
    assert.equal(toggle().getAttribute('aria-describedby'), null, 'aria-label and the tooltip are not both announced')
    assert.ok(toggle().querySelector('svg'), 'the toggle draws its icon')
    assert.equal(doc.getElementById('dsh-cleanup-sidebar-tooltip'), null, 'nothing is appended to document.body')

    // Expand all drives the browser's own view store for every workspace, ungrouped and DOM row,
    // then flips the same control to Collapse all once any project is open.
    await env.act(async () => { toggle().click() })
    await env.flush(6)
    assert.deepEqual(browser.calls, [['', true], ['ws-a', true], ['ws-b', true], ['ws-dom', true]], 'the legacy fallback still collects keys only present in the host DOM')
    assert.equal(toggles().length, 1, 'the control stays a single button')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'collapse-all')
    assert.equal(toggle().getAttribute('aria-label'), 'Collapse all projects')
    assert.equal(toggle().title, 'Collapse all projects')
    browser.calls.length = 0
    await env.act(async () => { toggle().click() })
    await env.flush(6)
    assert.deepEqual(browser.calls, [['', false], ['ws-a', false], ['ws-b', false], ['ws-dom', false]], 'collapse all clears every group key')
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all', 'with every project closed the toggle offers expand again')

    // Manually opening one project (a row aria-expanded change, not our action) flips the control.
    await env.act(async () => { rows[0].setAttribute('aria-expanded', 'true') })
    await env.flush(6)
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'collapse-all', 'one expanded project is enough to offer collapse')
    await env.act(async () => { rows[0].setAttribute('aria-expanded', 'false') })
    await env.flush(6)
    assert.equal(toggle().getAttribute('data-dsh-cleanup-sidebar-action'), 'expand-all', 'collapsing the last project restores expand')

    // Flat list grouping has no groups: the control stands down and restores on grouped views.
    await env.act(async () => browser.setGroupBy('flat'))
    await env.flush(6)
    assert.equal(toggles().length, 0, 'flat mode removes the project-only control')
    assert.equal(actions.hasAttribute('data-dsh-cleanup-workspace-actions'), false)
    await env.act(async () => browser.setGroupBy('workspace-tree'))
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
    assert.equal(actions.hasAttribute('data-dsh-cleanup-workspace-actions'), false, 'dispose restores the native cluster width')
    assert.equal(doc.querySelector('.dsh-cleanup-sidebar-tooltip'), null, 'no tooltip node is ever created')
  } finally {
    await env.cleanup()
  }
})

test('dom: legacy sidebar fallback stays absent without a live workspace view store', { skip }, async () => {
  const env = await boot({ headerActionSlot: false })
  try {
    const doc = env.w.document
    const { actions } = appendWorkspaceHeader(doc)
    await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 1300)) })
    await env.flush(6)
    assert.equal(actions.querySelectorAll('[data-dsh-cleanup-sidebar-action]').length, 0, 'no dead control without a store')
    assert.equal(actions.hasAttribute('data-dsh-cleanup-workspace-actions'), false, 'native cluster width is untouched')
    assert.equal(actions.children.length, 2, 'the native header actions are untouched')
  } finally {
    await env.cleanup()
  }
})

test('dom: unmounting the overlay during a delete keeps the request alive and settles it (P1-5)', { skip }, async () => {
  const env = await boot()
  try {
    env.setPlanResponse((body) => ({
      ok: true,
      plan: {
        planId: 'plan-unmount',
        mode: body.mode === 'permanent' ? 'permanent' : 'trash',
        allowPermanentDeletion: true,
        expiresAt: 4102444800000,
        targets: [{ kind: 'session', id: 'session-a', title: 'A', path: null }],
        items: [{ kind: 'session', id: 'session-a', title: 'A', bytes: 10, files: 1, parentSessionId: null, isDescendant: false }],
        blockers: [],
        warnings: [],
        totals: { workspaces: 0, sessions: 1, files: 1, dirs: 0, bytes: 10 },
        confirmation: null,
      },
    }))
    await env.render('shell.overlay')
    const api = env.registrations.find((entry) => entry.options.name === 'shell.overlay').options.inject().api
    await env.act(async () => { api.openDialog([{ kind: 'session', id: 'session-a', title: 'A' }]) })
    await env.flush(10)
    assert.equal(api.dialogStore.getSnapshot().phase, 'review')

    const realFetch = globalThis.fetch
    let releaseDelete = null
    globalThis.fetch = (url, init) => {
      if (String(url).endsWith('cleanup.delete')) {
        return new Promise((resolve) => {
          releaseDelete = () => resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              result: {
                items: [{ kind: 'session', id: 'session-a', status: 'deleted', error: null, movedTo: null, bytes: 10, cacheDropped: true }],
                totals: { trashed: 0, deleted: 1, failed: 0, bytes: 10 },
              },
            }),
          })
        })
      }
      return realFetch(url, init)
    }
    try {
      await env.act(async () => { api.confirmDelete() })
      await env.flush(4)
      assert.equal(api.dialogStore.getSnapshot().phase, 'deleting')
      assert.ok(releaseDelete, 'the delete request is on the wire')
      // The overlay entry unmounts as it would under HMR / a slot rebuild.
      await env.unmountRender()
      assert.equal(api.dialogStore.getSnapshot().phase, 'deleting', 'the unmount does not abort the request')
      assert.equal(api.dialogStore.getSnapshot().keepSummary, true, 'the unmount only asks for the result to be kept')
      releaseDelete()
      for (let i = 0; i < 100 && api.dialogStore.getSnapshot().phase === 'deleting'; i += 1) {
        await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
      }
      assert.equal(api.dialogStore.getSnapshot().phase, 'idle', 'the in-flight delete completes and closes with its toast')
    } finally {
      globalThis.fetch = realFetch
    }
  } finally {
    await env.cleanup()
  }
})

test('dom: arming a purge moves focus to Cancel and ignores key repeat (P1-6)', { skip }, async () => {
  const env = await boot({
    trashList: () => ({
      ok: true,
      entries: [{ id: 'a', title: 'Archive', kind: 'session', originalPath: '/tmp/a', movedAt: 1, bytes: 1024, restorable: true }],
      totals: { entries: 1, bytes: 1024 },
    }),
    trashPurge: () => ({ ok: true, purgePlanId: 'reviewed', entries: 1, bytes: 1024, expiresAt: Date.now() + 30_000 }),
  })
  try {
    await env.render('settings.section')
    const doc = env.w.document
    const get = (selector) => env.container.querySelector(selector)
    const button = (text, root = env.container) => [...root.querySelectorAll('button')].find((node) => node.textContent === text)
    await env.act(async () => get('[data-dsh-cleanup-tab="trash"]').click())
    await env.flush(8)
    const row = () => get('.dsh-cleanup-trash-item')
    assert.ok(row())
    await env.act(async () => button('Delete permanently', row()).click())
    await env.flush(6)
    const cancel = button('Cancel', row())
    assert.ok(cancel, 'the armed row shows its Cancel button')
    assert.equal(doc.activeElement === cancel, true, 'arming moves focus to Cancel so a held Enter cannot confirm')
    const confirm = button('Confirm permanent deletion', row())
    assert.ok(confirm)
    const repeated = new env.w.KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    await env.act(async () => { confirm.dispatchEvent(repeated) })
    assert.equal(repeated.defaultPrevented, true, 'a repeated Enter activation is swallowed')
    const fresh = new env.w.KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true, cancelable: true })
    await env.act(async () => { confirm.dispatchEvent(fresh) })
    assert.equal(fresh.defaultPrevented, false, 'a fresh key press is not swallowed')
    await env.act(async () => cancel.click())
    await env.flush(4)
    const empty = button('Empty trash')
    assert.ok(empty)
    await env.act(async () => empty.click())
    await env.flush(6)
    assert.equal(doc.activeElement === button('Cancel'), true, 'the global arm also moves focus to its Cancel button')
    const globalConfirm = button('Confirm empty trash')
    assert.ok(globalConfirm)
    const repeatedGlobal = new env.w.KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true })
    await env.act(async () => { globalConfirm.dispatchEvent(repeatedGlobal) })
    assert.equal(repeatedGlobal.defaultPrevented, true, 'a repeated Space activation is swallowed')
  } finally {
    await env.cleanup()
  }
})

test('dom: Escape closes only the review dialog opened from the wizard (P2-6)', { skip }, async () => {
  const env = await boot({
    candidates: () => ({
      ok: true,
      candidates: [{ id: 'session-a', cwd: '/tmp/proj-a', deletable: true, sizeBytes: 10, createdAt: 1 }],
      total: 1,
      truncated: false,
      totals: { count: 1, bytes: 10 },
    }),
  })
  try {
    env.setPlanResponse((body) => ({
      ok: true,
      plan: {
        planId: 'plan-wizard',
        mode: body.mode === 'permanent' ? 'permanent' : 'trash',
        allowPermanentDeletion: true,
        expiresAt: 4102444800000,
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items: body.targets.map((target) => ({ kind: 'session', id: target.id, title: target.id, bytes: 10, files: 1, parentSessionId: null, isDescendant: false })),
        blockers: [],
        warnings: [],
        totals: { workspaces: 0, sessions: body.targets.length, files: body.targets.length, dirs: 0, bytes: body.targets.length * 10 },
        confirmation: null,
      },
    }))
    await env.render('settings.section')
    const doc = env.w.document
    const get = (selector) => env.container.querySelector(selector)
    const button = (text, root = env.container) => [...root.querySelectorAll('button')].find((node) => node.textContent === text)
    await env.act(async () => get('[data-dsh-cleanup-tab="sessions"]').click())
    await env.flush(8)
    const wizardToggle = button('Select by rules')
    assert.ok(wizardToggle)
    await env.act(async () => wizardToggle.click())
    for (let i = 0; i < 60 && button('Review and delete (1)', get('.dsh-cleanup-wizard') || env.container) === undefined; i += 1) {
      await env.act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    const wizard = get('.dsh-cleanup-wizard')
    assert.ok(wizard, 'the wizard is open')
    const review = button('Review and delete (1)', wizard)
    assert.ok(review, 'the preview selected the candidate')
    await env.act(async () => review.click())
    await env.flush(10)
    assert.ok(get('.dsh-cleanup-overlay'), 'the review dialog opened above the wizard')
    assert.equal(api_phase(env), 'review', 'the dialog is in review')
    await env.act(async () => {
      doc.dispatchEvent(new env.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await env.flush(10)
    assert.equal(get('.dsh-cleanup-overlay'), null, 'Escape closes the review dialog')
    assert.ok(get('.dsh-cleanup-wizard'), 'the wizard stays open')
    assert.ok(get('.dsh-cleanup-wizard').contains(doc.activeElement), 'focus returns into the wizard, not to the page toggle')
  } finally {
    await env.cleanup()
  }
})

/** The dialog phase exposed by the overlay slot's injected api. */
function api_phase(env) {
  const overlay = env.registrations.find((entry) => entry.options.name === 'shell.overlay')
  return overlay.options.inject().api.dialogStore.getSnapshot().phase
}

test('dom: a workspace row offers clear-sessions in the settings surface and names the folder action', { skip }, async () => {
  const env = await boot({
    inventory: {
      ...INVENTORY,
      workspaces: [{ ...INVENTORY.workspaces[0], sessionCount: 1 }],
      sessions: [{ ...INVENTORY.sessions[0], workspaceId: 'workspace-a' }],
    },
    candidates: () => ({
      ok: true,
      candidates: [{ id: 'session-a', cwd: '/tmp/proj-a', deletable: true, sizeBytes: 10, createdAt: 1 }],
      total: 1,
      truncated: false,
      totals: { count: 1, bytes: 10 },
    }),
  })
  try {
    env.setPlanResponse((body) => ({
      ok: true,
      plan: {
        planId: 'plan-clear-from-settings',
        mode: body.mode === 'permanent' ? 'permanent' : 'trash',
        allowPermanentDeletion: true,
        expiresAt: 4102444800000,
        targets: body.targets.map((target) => ({ kind: target.kind, id: target.id, title: target.id, path: null })),
        items: body.targets.map((target) => ({
          kind: 'session', id: target.id, title: target.id, bytes: 10, files: 1,
          parentSessionId: null, isDescendant: false,
        })),
        blockers: [],
        warnings: [],
        totals: { workspaces: 0, sessions: body.targets.length, files: body.targets.length, dirs: 0, bytes: body.targets.length * 10 },
        confirmation: null,
      },
    }))
    await env.render('settings.section')
    const get = (selector) => env.container.querySelector(selector)
    const button = (text) => [...env.container.querySelectorAll('button')].find((node) => node.textContent === text)
    const clear = button('Clear sessions…')
    assert.ok(clear, 'the workspace row offers a clear-sessions action')
    assert.ok(button('Delete folder…'), 'the folder action is named unambiguously')
    await env.act(async () => clear.click())
    await env.flush(10)
    assert.ok(get('.dsh-cleanup-overlay'), 'the clear review opens inside the settings surface, not behind the sheet')
    assert.ok(env.calls.some((call) => call.path.endsWith('cleanup.candidates')), 'the clear pre-flight runs')
    assert.match(get('.dsh-cleanup-dialog')?.textContent ?? '', /Clear workspace sessions/)
  } finally { await env.cleanup() }
})

test('dom: warning summary chip keeps its semantic marker after the inline-action cascade (P2-7)', { skip }, async () => {
  const env = await boot({
    inventory: {
      ...INVENTORY,
      deferred: { count: 2, retained: 0, lastRun: null },
    },
  })
  try {
    await env.render('settings.section')
    const chip = env.container.querySelector('.dsh-cleanup-summary-chip-warn')
    assert.ok(chip, 'the deferred summary chip renders')
    assert.equal(chip.classList.contains('dsh-cleanup-inline-action'), true, 'the chip is also a generic inline action')
    assert.equal(chip.classList.contains('dsh-cleanup-summary-chip'), true)
    const style = env.w.getComputedStyle(chip)
    assert.equal(style.color, 'var(--dsw-alias-label-primary)', 'the chip text colour wins the cascade')
    assert.match(String(style.borderInlineStart), /2px solid var\(--dsw-alias-state-warn-primary\)/, 'the warning marker survives the generic button reset')
    assert.equal(style.paddingLeft, '6px', 'the marker offset is applied')
    assert.equal(style.fontWeight, '500', 'the chip keeps its weight instead of the inherited button font')
  } finally {
    await env.cleanup()
  }
})

test('dom: a successful overlay delete restores focus to the sidebar control, not #root (P3)', { skip }, async () => {
  const env = await boot()
  try {
    const doc = env.w.document
    const root = doc.createElement('div')
    root.id = 'root'
    const rootButton = doc.createElement('button')
    root.appendChild(rootButton)
    doc.body.appendChild(root)
    const sidebar = doc.createElement('button')
    sidebar.className = 'dsh-cleanup-sidebar-action'
    sidebar.textContent = 'Expand all projects'
    doc.body.appendChild(sidebar)
    env.setPlanResponse(() => ({
      ok: true,
      plan: {
        planId: 'plan-focus',
        createdAt: 1,
        expiresAt: 4102444800000,
        mode: 'permanent',
        allowPermanentDeletion: true,
        targets: [{ kind: 'session', id: 'session-a', title: 'A', path: null }],
        items: [{ kind: 'session', id: 'session-a', workspaceId: null, title: null, path: '/tmp/x', bytes: 10, files: 1, dirs: 0, parentSessionId: null, isDescendant: false }],
        blockers: [],
        warnings: [],
        totals: { workspaces: 0, sessions: 1, files: 1, dirs: 0, bytes: 10 },
        confirmation: null,
      },
    }))
    await env.render('shell.overlay')
    const menu = env.menus.find((item) => item.id === 'delete-session')
    const [action] = menu.resolve({ sessionId: 'session-a', displayTitle: 'A' })
    await env.act(async () => { action.run() })
    await env.flush(10)
    const dialog = doc.querySelector('[role="dialog"]')
    assert.ok(dialog, 'the review dialog is open')
    const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent.indexOf('Delete permanently') === 0)
    assert.ok(confirm && confirm.disabled === false, 'a single-session review needs no acknowledgement')
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('cleanup.delete')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            result: {
              items: [{ kind: 'session', id: 'session-a', status: 'deleted', error: null, movedTo: null, bytes: 10, cacheDropped: true }],
              totals: { trashed: 0, deleted: 1, failed: 0, bytes: 10 },
            },
          }),
        }
      }
      return realFetch(url, init)
    }
    try {
      await env.act(async () => { confirm.click() })
      await env.flush(20)
      assert.equal(doc.querySelector('[role="dialog"]'), null, 'the dialog closes after the successful delete')
      assert.equal(doc.activeElement, sidebar, 'focus lands on the connected sidebar control rather than #root')
    } finally {
      globalThis.fetch = realFetch
    }
  } finally {
    await env.cleanup()
  }
})

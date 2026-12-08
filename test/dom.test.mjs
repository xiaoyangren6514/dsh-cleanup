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
    if (path.endsWith('cleanup.measure')) return respond({ ok: true, workspaces: {}, sessions: {} })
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
    get() { return undefined },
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
  const cleanup = async () => {
    await act(async () => { root.unmount() })
    for (const dispose of effects.splice(0)) { try { if (typeof dispose === 'function') dispose() } catch { } }
    w.close()
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
  return { w, container, calls, menus, render, flush, act, cleanup, setPlanResponse(fn) { planResponse = fn } }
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

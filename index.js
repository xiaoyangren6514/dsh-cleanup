/**
 * dsh-cleanup — Host half.
 *
 * Registers the sixteen authenticated POST routes (SPEC §4, §4.7, §4.8, §4.10, §4.11) over the
 * shared `/api` connection channel
 * and, when the optional ToolRegistry is present, the **read-only** `cleanup_inventory` agent tool
 * (SPEC §6). All domain logic lives in `./lib/engine.js`; this module owns only the Cordis lifecycle,
 * config defaults, HTTP bodies/statuses and the tool projection.
 *
 * Deletion is a user-only action: no route here is reachable from an agent, and the agent tool cannot
 * delete anything.
 *
 * @module dsh-cleanup
 */
import { createEngine } from './lib/engine.js'
import path from 'node:path'
import { deferredFilePath } from './lib/deferred.js'
import { dshHome, setDshHomeProvider } from './lib/paths.js'
import { mergeSettings, readSettingsOverridesSync } from './lib/settings.js'

export const name = 'dsh-cleanup'

// Required: without these the plugin has nothing to operate on and must stay inactive.
export const inject = ['connection', 'workspaceRegistry', 'sessionPersistence']

/** Every route is an authenticated exact POST route on the shared API channel. */
const ROUTE_DEFINITIONS = Object.freeze([
  ['/api/cleanup.inventory', (engine) => engine.inventory()],
  // Measuring can walk many trees; the request signal lets a closed review abort the scan.
  ['/api/cleanup.measure', (engine, body, request) => engine.measure(body, { signal: request?.signal })],
  // Per-Session token usage folded through the optional sessionQuery seam (SPEC §4.10/§5.11).
  ['/api/cleanup.usage', (engine, body, request) => engine.usage(body, { signal: request?.signal })],
  // Read-only cleanup-wizard preview (SPEC §4.9): one persistence snapshot, cancellable.
  ['/api/cleanup.candidates', (engine, body, request) => engine.candidates(body, { signal: request?.signal })],
  ['/api/cleanup.plan', (engine, body, request) => engine.plan(body, { signal: request?.signal })],
  ['/api/cleanup.delete', (engine, body, request) => engine.execute(body, { signal: request?.signal })],
  ['/api/cleanup.trash.list', (engine, body, request) => engine.trashList(body, { signal: request?.signal })],
  ['/api/cleanup.trash.restore', (engine, body) => engine.trashRestore(body)],
  ['/api/cleanup.trash.purge', (engine, body) => {
    // A page still holding the pre-review client empties the trash with a bare `{ all: true }`. It
    // cannot review the exact set, so refuse — but say what to do instead of answering an opaque 400.
    if (body.all === true && Object.keys(body).length === 1) {
      return badRequest('This page still runs an older cleanup client that cannot review the exact set. Reload the page, then empty the trash again.')
    }
    if (Object.keys(body).length !== 1 || !Array.isArray(body.entryIds)) {
      return badRequest('Purging requires explicit entryIds. To empty the trash, use cleanup.trash.purge.review.')
    }
    return engine.trashPurge(body)
  }],
  // Older Hosts treated any `all: true` on the original route as authorization to delete at once.
  ['/api/cleanup.trash.purge.review', (engine, body) => {
    if (Object.keys(body).length === 1) {
      if (body.preview === true) return engine.trashPurge({ all: true, preview: true })
      if (typeof body.purgePlanId === 'string' && body.purgePlanId !== '') {
        return engine.trashPurge({ all: true, purgePlanId: body.purgePlanId })
      }
    }
    return badRequest('Trash purge review requires either preview: true or a purgePlanId.')
  }],
  // Reveal a Host-resolved directory in the platform file manager (SPEC §4.11); never a caller path.
  ['/api/cleanup.open', (engine, body) => engine.open(body)],
  // Deferred deletions: the only safe way to delete a Session opened in this app run, applied at the
  // next Host start, with browser transports gated until the start-up run settles.
  ['/api/cleanup.defer', (engine, body) => engine.defer(body)],
  ['/api/cleanup.deferred.list', (engine) => engine.deferredList()],
  ['/api/cleanup.deferred.cancel', (engine, body) => engine.deferredCancel(body)],
  ['/api/cleanup.deferred.requeue', (engine, body) => engine.deferredRequeue(body)],
  // Settings: plugin-owned overrides edited from the Settings page (never the profile patch layer).
  ['/api/cleanup.settings.get', (engine) => engine.settingsGet()],
  ['/api/cleanup.settings.set', (engine, body) => engine.settingsSet(body)],
])

const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json; charset=utf-8' })

const TOOL_NAME = 'cleanup_inventory'
const TOOL_DEFAULT_LIMIT = 50
/** includeSizes measures at most this many (already limited) workspaces per call (backlog 2.8). */
const TOOL_MEASURE_MAX = 50
/** Total wall-clock budget for includeSizes measuring in one tool call. */
const TOOL_MEASURE_BUDGET_MS = 10_000
const TOOL_MAX_LIMIT = 100

/**
 * Longest a start-up run waits for another Host's run claim before letting browser transports
 * through (P2-8.1). Without the wait, the second process would settle the gate while the first is
 * still deleting and a reconnecting browser could resume a Session that is about to disappear.
 */
const DEFERRED_STARTUP_RETRY_MS = 250
const DEFERRED_STARTUP_RETRY_WINDOW_MS = 30_000

/** Largest JSON request body the cleanup API accepts (P3); the Host bridge allows far more. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024

/** How long closing one live AgentHandle may take before a force deletion fails (P2-8.4). */
const LIVE_SESSION_CLOSE_TIMEOUT_MS = 20_000

/**
 * Plugin entry point (SPEC §3).
 *
 * `config` is read with defaults by the engine; no schema export is used. Every registration goes
 * through `ctx.effect(...)` and the resulting disposer is returned so unloading removes every route,
 * the tool, and (implicitly) the retained plans with the plugin fiber.
 *
 * @param {object} ctx - plugin context with the required injects.
 * @param {object} [config] - plugin config table from SPEC §3.
 * @returns {() => Promise<void>} the plugin effect disposer.
 */
/**
 * The DSH home the Host actually runs on, or undefined to fall back to `DSH_HOME`/`~/.dsh`.
 * @param {object} ctx - plugin context.
 * @returns {string | undefined}
 */
export function resolveHostHome(ctx) {
  try {
    if (typeof ctx?.dshHomePath === 'function') {
      const value = ctx.dshHomePath()
      if (typeof value === 'string' && path.isAbsolute(value)) return value
    }
  } catch {
    /* try the next source */
  }
  try {
    const value = ctx?.profileContext?.home
    if (typeof value === 'string' && path.isAbsolute(value)) return value
  } catch {
    /* fall back */
  }
  return undefined
}

/**
 * Hold browser transports at the WebServer waterfall until the start-up deferred run settles.
 *
 * The WebServer starts listening independently of this plugin's activation, and an already-open
 * browser tab reconnects and restores its selected Session as soon as the socket accepts it. That
 * activation used to win the race against the asynchronous queue run: the Session acquired its
 * write lease first, so the run could only record `WORKSPACE_HAS_LIVE_SESSIONS` and move the entry
 * to the retained list. Gating `webserver/request` and `webserver/upgrade` at this plugin boundary
 * makes the documented ordering real for browser clients without blocking plugin activation itself.
 * Registration is best-effort: a Host without a WebServer (or a minimal test context without
 * `inject`/`on`) simply has no transport to gate, and the ordinary liveness checks still refuse to
 * delete under a live writer.
 * @param {object} ctx - plugin context.
 * @param {Promise<unknown>} startupPromise - resolves when the once-per-process deferred run settles.
 * @param {Function[]} disposers - plugin disposers this registration must join.
 */
function registerDeferredStartupGate(ctx, startupPromise, disposers) {
  if (typeof ctx?.inject !== 'function' || typeof startupPromise?.then !== 'function') return
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        if (typeof webCtx?.on !== 'function') return undefined
        let settled = false
        const gate = async (...args) => {
          if (!settled) await startupPromise
          settled = true
          const next = args[args.length - 1]
          if (typeof next === 'function') await next()
        }
        const offRequest = webCtx.on('webserver/request', gate)
        const offUpgrade = webCtx.on('webserver/upgrade', gate)
        let removed = false
        const release = () => {
          if (removed) return
          removed = true
          settled = true
          try { offRequest?.() } catch { /* already gone */ }
          try { offUpgrade?.() } catch { /* already gone */ }
        }
        disposers.push(release)
        void startupPromise.then(release, release)
        // Cordis disposes the child fiber when the plugin unloads; returning the same idempotent
        // release binds the listener removal to that lifecycle as well as to our disposer list.
        return release
      } catch {
        /* the gate is an ordering hardening, never an activation requirement */
        return undefined
      }
    })
  } catch {
    /* the gate is an ordering hardening, never an activation requirement */
  }
}

/**
 * Apply the deferred queue at start, waiting — for a bounded time — while another Host owns the
 * run claim. Returning `busy` is not the same as "nothing to do": the other process may already be
 * deleting a Session this Host's browser is about to resume, so the startup gate must not settle
 * before the queue is actually applied or the wait window expires (P2-8.1).
 * @param {object} engine - cleanup engine.
 * @returns {Promise<{ ran?: boolean, busy?: boolean, results?: object[] }>}
 */
async function runDeferredStartup(engine) {
  const deadline = Date.now() + DEFERRED_STARTUP_RETRY_WINDOW_MS
  for (;;) {
    const outcome = await engine.runDeferred()
    if (outcome?.busy !== true || Date.now() >= deadline) return outcome
    await new Promise((resolve) => setTimeout(resolve, DEFERRED_STARTUP_RETRY_MS))
  }
}

export function apply(ctx, config) {
  /** @type {Function[]} */
  const disposers = []
  // Capture the AgentHandle DSH receives when a Session is created or resumed. Force deletion uses
  // the handle to close the in-process Agent before deleting its log, so the Session leaves the
  // session list through DSH's normal disposal path instead of lingering as a live ghost row.
  const liveAgentHandles = new Map()
  const captureDisposer = installAgentHandleCapture(ctx, liveAgentHandles)
  if (typeof captureDisposer === 'function') disposers.push(captureDisposer)
  // User overrides live in a plugin-owned file under the profile home (SPEC §3 precedence), so the
  // Settings page can apply changes without rewriting the user's cordis.patch.yml or restarting.
  // Platform home first (backlog 2.6): the Host exposes `dshHomePath()` and `profileContext.home`.
  setDshHomeProvider(() => resolveHostHome(ctx))
  const rowConfig = config ?? {}
  const queueFile = typeof rowConfig.deferredFile === 'string' && path.isAbsolute(rowConfig.deferredFile)
    ? rowConfig.deferredFile
    : deferredFilePath(dshHome())
  const settingsPath = typeof rowConfig.settingsFile === 'string' && path.isAbsolute(rowConfig.settingsFile)
    ? rowConfig.settingsFile
    : path.join(path.dirname(queueFile), 'settings.json')
  let overrides = {}
  try {
    overrides = readSettingsOverridesSync(settingsPath)
  } catch {
    overrides = {}
  }
  const engine = createEngine({
    workspaceRegistry: ctx.workspaceRegistry,
    sessionPersistence: ctx.sessionPersistence,
    // The loader row (before overrides) is what the Settings page shows as "defaults".
    baseConfig: rowConfig,
    config: mergeSettings(rowConfig, overrides),
    // Optional liveness services resolve lazily per call: a service that loads after this plugin
    // must still harden the next plan/admission instead of being treated as permanently absent.
    sessions: lazyServiceView(ctx, 'sessions'),
    agents: lazyServiceView(ctx, 'agents'),
    // A live Agent's effective working directory can differ from the session header's creation cwd,
    // so the "is a live session using this folder" gate reads it through the optional service.
    workingDirectory: lazyServiceFacade(ctx, 'workingDirectory'),
    // Usage folding (SPEC §4.10/§5.11) reads the optional SessionQuery service per call, so a service
    // that loads after this plugin still folds usage on the next request.
    sessionQuery: lazySessionQueryView(ctx),
    // A deleted Session's projection-cache record goes with its files (SPEC §5.5 step 7). The view
    // resolves storageDomain → the session_projcache domain → its sessions table per call, so a
    // domain opened later still works and an absent one is only `cacheDropped: false`.
    projectionCache: lazyProjectionCacheView(ctx),
    // Deleting a Session emits the shipped event so every connected client drops the sidebar row
    // exactly as it does for a disposed Session (SPEC §3). Best effort: a minimal context may have no
    // emitter, and a throwing emitter must never change a deletion result.
    emitSessionRemoved: (sessionId) => {
      try {
        ctx.emit?.('api-session/removed', sessionId)
      } catch {
        /* the removal notice is advisory: the sidebar row can still be refreshed manually */
      }
    },
    // Reviewed force deletion closes a locally live idle Session through its captured AgentHandle
    // before touching files. Without this closer the engine keeps the ordinary SESSION_LIVE blocker.
    liveSessionCloser: createLiveSessionCloser(ctx, liveAgentHandles),
  })

  for (const [routePath, invoke] of ROUTE_DEFINITIONS) {
    disposers.push(
      effectOf(ctx, () =>
        ctx.connection.fetch.register({
          path: routePath,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: (request) => handleRoute(engine, invoke, request),
        }),
      ),
    )
  }
  const toolDisposer = registerInventoryTool(ctx, engine)
  if (toolDisposer !== null) disposers.push(toolDisposer)

  // Apply the deferred-deletion queue once per process, right after activation. The WebServer can
  // already be listening by now, and an open browser tab reconnects immediately, so browser
  // transports are held at the WebServer waterfall until this run settles; otherwise that reconnect
  // resumes the very Session the queue is about to delete and the entry is skipped every restart.
  // A plugin hot-reload re-enters apply() in the same process and must NOT consume the queue, so the
  // engine guards this with a process-global marker. Errors are never fatal for boot.
  let settleStartupGate
  const startupGate = new Promise((resolve) => { settleStartupGate = resolve })
  registerDeferredStartupGate(ctx, startupGate, disposers)
  void runDeferredStartup(engine)
    .then((outcome) => {
      if (outcome?.ran) {
        ctx.logger?.info?.(`dsh-cleanup: applied ${outcome.results.length} deferred deletion(s)`)
      }
    })
    .catch(() => {
      /* a deferred-run failure is reported through the next inventory's lastRun, never by blocking boot */
    })
    .then(() => settleStartupGate(), () => settleStartupGate())

  return async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        await dispose?.()
      } catch {
        /* unloading is best-effort: one failed disposer must not strand the others */
      }
    }
  }
}

/**
 * Register one resource as a Cordis fiber effect and hand back its disposer. A minimal test context
 * without the lifecycle helper still executes the registration once; the real Host always has one.
 * @param {object} ctx - plugin context.
 * @param {() => Function} execute - registration body returning its disposer.
 * @returns {Function} disposer.
 */
function effectOf(ctx, execute) {
  if (typeof ctx.effect === 'function') return ctx.effect(execute)
  return execute()
}

/**
 * Read one optional service through a getter-shaped view so the engine can call `.get(id)` without
 * caring whether the service is absent now, present later, or throws while resolving.
 * @param {object} ctx - plugin context.
 * @param {string} serviceName - optional service name.
 * @returns {{ get: (id: string) => unknown }}
 */
function lazyServiceView(ctx, serviceName) {
  /**
   * Resolve the optional service, or undefined when the profile does not compose it. A failure to
   * *resolve* the service is absence; a failure *inside* a method must propagate (see below).
   * @returns {object | undefined}
   */
  function resolve() {
    if (typeof ctx.get !== 'function') return undefined
    try {
      const service = ctx.get(serviceName)
      return service === null ? undefined : service
    } catch {
      return undefined
    }
  }
  return {
    get(id) {
      const service = resolve()
      const read = service?.get
      if (typeof read !== 'function') return undefined
      // Deliberately NOT caught: the engine's liveness gate must fail closed when a probe throws.
      // Swallowing here would turn a wedged service into "not live" again.
      return read.call(service, id)
    },
    list() {
      const service = resolve()
      const list = service?.list
      if (typeof list !== 'function') return undefined
      // Same reasoning: a throwing enumeration must reach the engine, which refuses to delete.
      return list.call(service)
    },
  }
}

/**
 * Read one optional service as a getter-shaped facade for calls that take the service's own argument
 * (such as `workingDirectory.get(session)`), resolving it lazily on every call.
 *
 * A throwing resolution or call is **not** swallowed: the engine's liveness gate turns a failed
 * effective-directory probe into a refusal (SPEC §5.3), and hiding the throw here would silently
 * fall back to the header `cwd` and delete a directory a live Session is working in.
 * @param {object} ctx - plugin context.
 * @param {string} serviceName - optional service name.
 * @returns {{ get: (argument: unknown) => unknown }}
 */
function lazyServiceFacade(ctx, serviceName) {
  return {
    get(argument) {
      if (typeof ctx.get !== 'function') return undefined
      const service = ctx.get(serviceName)
      return typeof service?.get === 'function' ? service.get(argument) : undefined
    },
  }
}

/** Symbol carrying the shared handle-capture wrapper state on one `agents` service. */
const AGENT_HANDLE_CAPTURE = Symbol.for('dsh-cleanup.agent-handle-capture')

/**
 * Read an optional service without letting an absent or throwing resolver break the plugin.
 * @param {object} ctx - plugin context.
 * @param {string} name - service name.
 * @returns {unknown}
 */
function readOptionalService(ctx, name) {
  if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') return undefined
  try {
    const service = ctx.get(name)
    return service === null ? undefined : service
  } catch {
    return undefined
  }
}

/**
 * Read the shared session id from an Agent-shaped value.
 * @param {unknown} agent - Agent or AgentHandle.agent.
 * @returns {string | null}
 */
function agentIdOf(agent) {
  if (agent === null || typeof agent !== 'object') return null
  const direct = agent.id
  if (typeof direct === 'string' && direct !== '') return direct
  const nested = agent.session?.id
  return typeof nested === 'string' && nested !== '' ? nested : null
}

/**
 * Record one resolved AgentHandle in every active consumer map.
 * @param {object} state - wrapper state on the service.
 * @param {unknown} handle - resolved AgentHandle.
 * @returns {void}
 */
function captureAgentHandle(state, handle) {
  if (handle === null || typeof handle !== 'object' || typeof handle.dispose !== 'function') return
  const agent = handle.agent
  const id = agentIdOf(agent)
  if (id === null) return
  for (const consumer of state.consumers.keys()) {
    try {
      consumer.set(id, handle)
    } catch {
      /* a non-map consumer cannot retain it */
    }
  }
}

/**
 * Restore one wrapped agents method when the last consumer releases the service.
 * @param {object} service - AgentRegistry service instance.
 * @param {{ method: string, descriptor: PropertyDescriptor | undefined, wrapper: Function }} entry - recorded method.
 * @returns {void}
 */
function restoreCapturedMethod(service, entry) {
  try {
    if (service[entry.method] !== entry.wrapper) return
    if (entry.descriptor === undefined) delete service[entry.method]
    else Object.defineProperty(service, entry.method, entry.descriptor)
  } catch {
    /* the service instance is going away; its methods cannot be restored */
  }
}

/**
 * Release one handle-capture consumer; the last consumer restores the original service methods.
 * @param {object} service - AgentRegistry service instance.
 * @param {object} state - wrapper state on the service.
 * @param {Map<string, object>} handles - consumer map.
 * @returns {void}
 */
function releaseCaptureConsumer(service, state, handles) {
  const count = state.consumers.get(handles) ?? 0
  if (count <= 1) state.consumers.delete(handles)
  else state.consumers.set(handles, count - 1)
  if (state.consumers.size > 0 || state.restored === true) return
  state.restored = true
  for (const entry of state.methods) restoreCapturedMethod(service, entry)
  try {
    if (service[AGENT_HANDLE_CAPTURE] === state) delete service[AGENT_HANDLE_CAPTURE]
  } catch {
    /* the property was already lost with the service instance */
  }
}

/**
 * Wrap the Agent-creating methods of one `agents` service so every resolved AgentHandle is retained
 * for this plugin instance. Multiple cleanup instances (for example a hot-reload overlap) share one
 * wrapper and reference-count their consumer maps.
 * @param {object} service - AgentRegistry service instance.
 * @param {Map<string, object>} handles - consumer map filled with session id → AgentHandle.
 * @returns {(() => void) | null} release function, or null when nothing could be wrapped.
 */
function captureAgentHandles(service, handles) {
  if (service === null || typeof service !== 'object') return null
  let state = service[AGENT_HANDLE_CAPTURE]
  if (state !== undefined && state !== null) {
    state.consumers.set(handles, (state.consumers.get(handles) ?? 0) + 1)
    return () => releaseCaptureConsumer(service, state, handles)
  }
  state = { consumers: new Map([[handles, 1]]), methods: [], restored: false }
  for (const method of ['create', 'resume', 'createFromData']) {
    const original = service[method]
    if (typeof original !== 'function') continue
    const descriptor = Object.getOwnPropertyDescriptor(service, method)
    const wrapper = function (...args) {
      const result = original.apply(this, args)
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        return result.then((handle) => {
          captureAgentHandle(state, handle)
          return handle
        })
      }
      captureAgentHandle(state, result)
      return result
    }
    try {
      Object.defineProperty(service, method, {
        value: wrapper,
        configurable: true,
        writable: true,
        enumerable: descriptor === undefined ? false : descriptor.enumerable === true,
      })
    } catch {
      continue
    }
    state.methods.push({ method, descriptor, wrapper })
  }
  if (state.methods.length === 0) return null
  try {
    Object.defineProperty(service, AGENT_HANDLE_CAPTURE, {
      value: state,
      configurable: true,
      writable: true,
      enumerable: false,
    })
  } catch {
    for (const entry of state.methods) restoreCapturedMethod(service, entry)
    return null
  }
  return () => releaseCaptureConsumer(service, state, handles)
}

/**
 * Install live-session handle capture and cleanup. Capture wraps the optional `agents` service as
 * soon as it exists and re-wraps a replacement through `ctx.inject`; unloading restores the original
 * methods without disposing any captured handle. The returned disposer also removes the
 * `agent/disposed` listener and releases every service this instance wrapped.
 * @param {object} ctx - plugin context.
 * @param {Map<string, object>} handles - consumer map shared with the live-session closer.
 * @returns {() => void} cleanup.
 */
function installAgentHandleCapture(ctx, handles) {
  /** @type {Map<object, () => void>} */
  const releases = new Map()
  /** @param {unknown} service - optional agents service. */
  function ensure(service) {
    if (service === null || typeof service !== 'object' || releases.has(service)) return
    const release = captureAgentHandles(service, handles)
    if (release !== null) releases.set(service, release)
  }
  /** @param {unknown} service - optional agents service. */
  function releaseService(service) {
    const release = releases.get(service)
    if (release === undefined) return
    releases.delete(service)
    try {
      release()
    } catch {
      /* best effort */
    }
  }
  ensure(readOptionalService(ctx, 'agents'))
  let offDisposed = null
  if (typeof ctx?.on === 'function') {
    try {
      const off = ctx.on('agent/disposed', (payload) => {
        const agent = payload?.agent
        if (agent === null || typeof agent !== 'object') return
        const id = agentIdOf(agent)
        if (id === null) return
        const handle = handles.get(id)
        if (handle !== undefined && handle.agent === agent) handles.delete(id)
      })
      if (typeof off === 'function') offDisposed = off
    } catch {
      /* cleanup on close still matches the exact Agent object */
    }
  }
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['agents'], (agentCtx) => {
        const service = readOptionalService(agentCtx, 'agents') ?? readOptionalService(ctx, 'agents')
        ensure(service)
        return () => { releaseService(service) }
      })
    } catch {
      /* an optional service that cannot be injected leaves force blocked for local live sessions */
    }
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    try { offDisposed?.() } catch { /* the event fiber is already gone */ }
    for (const service of [...releases.keys()]) releaseService(service)
  }
}

/**
 * Build the live-session closer the engine consults for reviewed force deletions. It proves the
 * captured AgentHandle still belongs to the live Agent before disposing it; a live SessionStore entry
 * with no Agent, or a Host that never captured the handle, fails the item instead of deleting under a
 * live Agent. Disposing the handle takes the normal agent/session disposal path, so the sidebar drops
 * the row immediately.
 * @param {object} ctx - plugin context.
 * @param {Map<string, object>} handles - captured session id → AgentHandle map.
 * @param {{ closeTimeoutMs?: number }} [options] - test seam for the dispose timeout.
 * @returns {{ canClose: (id: string) => boolean, close: (id: string) => Promise<object> }}
 */
export function createLiveSessionCloser(ctx, handles, options = {}) {
  const closeTimeoutMs = Number.isFinite(options.closeTimeoutMs) && options.closeTimeoutMs > 0
    ? options.closeTimeoutMs
    : LIVE_SESSION_CLOSE_TIMEOUT_MS
  return {
    canClose(id) {
      let agent
      try {
        const service = readOptionalService(ctx, 'agents')
        if (typeof service?.get !== 'function') return false
        agent = service.get(id)
      } catch {
        return false
      }
      if (agent === null || agent === undefined || agent.status === 'running') return false
      const handle = handles.get(id)
      return handle !== undefined && handle.agent === agent && typeof handle.dispose === 'function'
    },
    async close(id) {
      let agent
      try {
        const service = readOptionalService(ctx, 'agents')
        agent = typeof service?.get === 'function' ? service.get(id) : undefined
      } catch (error) {
        return { ok: false, code: 'IO_ERROR', message: `The live session could not be inspected before force deletion: ${errorMessage(error)}` }
      }
      if (agent === null || agent === undefined) {
        let liveSession
        try {
          const service = readOptionalService(ctx, 'sessions')
          liveSession = typeof service?.get === 'function' ? service.get(id) : undefined
        } catch (error) {
          return { ok: false, code: 'IO_ERROR', message: `Whether session "${id}" is live could not be verified before force deletion: ${errorMessage(error)}` }
        }
        if (liveSession !== undefined && liveSession !== null) {
          return {
            ok: false,
            code: 'SESSION_LIVE',
            message: `Session "${id}" is open in this Host without a closeable Agent; nothing was deleted. Restart DSH and retry.`,
          }
        }
        return { ok: true, closed: false }
      }
      if (agent.status === 'running') {
        return { ok: false, code: 'SESSION_RUNNING', message: `Session "${id}" is running; stop it before force deletion.` }
      }
      const handle = handles.get(id)
      if (handle === undefined || handle.agent !== agent) {
        return {
          ok: false,
          code: 'SESSION_LIVE',
          message: `Session "${id}" is open but this cleanup instance could not attach to its live handle; nothing was deleted. Restart DSH and retry.`,
        }
      }
      try {
        // A dispose that never resolves would keep the cross-process mutation lock (and this item's
        // deletion reservation) forever. Bound it and attach a rejection handler so a late failure
        // after the timeout cannot surface as an unhandled rejection. The deadline timer stays
        // referenced while the close is awaited: an unref'd timer lets the event loop drain before
        // it fires and would leave the awaited close pending forever.
        let timer = null
        try {
          await Promise.race([
            Promise.resolve().then(() => handle.dispose()),
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                reject(new Error(`the live AgentHandle did not finish disposing within ${closeTimeoutMs} ms`))
              }, closeTimeoutMs)
            }),
          ])
        } finally {
          if (timer !== null) clearTimeout(timer)
        }
      } catch (error) {
        return { ok: false, code: 'IO_ERROR', message: `The live session could not be closed before deletion: ${errorMessage(error)}` }
      }
      if (handles.get(id) === handle) handles.delete(id)
      return { ok: true, closed: true }
    },
  }
}

/**
 * Read the optional SessionQuery service as a lazily-resolved view (SPEC §3/§4.10).
 *
 * The service is optional and may load after this plugin, so it is resolved on every call. An absent
 * service is reported through `available()` and makes `readSession` reject, which the usage folder
 * surfaces as that id's `READ_FAILED` entry; it never breaks a request or activation.
 *
 * `observeSession` is the 0.2.3+ exact-observation seam: resolving `undefined` means this Host has
 * none, and the usage reader then falls back to `readSession` (older Hosts keep working). The
 * observation options (`projectionMode: 'none'`, the request signal) pass through untouched.
 * @param {object} ctx - plugin context.
 * @returns {{ available: () => boolean, observeSession: (id: string, options?: object) => Promise<object | undefined>, readSession: (id: string) => Promise<object> }}
 */
export function lazySessionQueryView(ctx) {
  /**
   * Resolve the optional service, or undefined when the profile does not compose it.
   * @returns {object | undefined}
   */
  function resolve() {
    if (typeof ctx.get !== 'function') return undefined
    try {
      const service = ctx.get('sessionQuery')
      return service === null ? undefined : service
    } catch {
      return undefined
    }
  }
  return {
    available() {
      const service = resolve()
      return typeof service?.observeSession === 'function' || typeof service?.readSession === 'function'
    },
    observeSession(id, options) {
      const service = resolve()
      const observe = service?.observeSession
      // No exact seam on this Host: answer `undefined` so the reader keeps the readSession path.
      if (typeof observe !== 'function') return Promise.resolve(undefined)
      // Run the call asynchronously so a synchronous throw becomes a rejection the folder classifies.
      return Promise.resolve().then(() => observe.call(service, id, options))
    },
    readSession(id) {
      const service = resolve()
      const read = service?.readSession
      if (typeof read !== 'function') {
        // A resolver-side absence reaches the engine as a normal read failure, never a hang.
        return Promise.reject(new Error(`The session query service is unavailable, so session "${id}" cannot be read.`))
      }
      // Run the call asynchronously so a synchronous throw becomes a rejection the folder classifies.
      return Promise.resolve().then(() => read.call(service, id))
    },
  }
}

/** Package name of the storage backend whose `root` holds the projection-cache unit. */
const STORAGE_JSON_PACKAGE = '@deepseek-ai/dsh-storage-json'

/**
 * Normalize one storage-json `root` value into an absolute directory.
 *
 * Only the loader-evaluated form is accepted. The raw layer represents a `!!js` scalar as an inert
 * `{ __jsExpr }` marker and states that its result "is evaluated and validated only at runtime", so
 * this facade never evaluates a user expression or treats the marker as a path.
 * @param {unknown} value - candidate `root`.
 * @returns {string | null}
 */
function usableStorageRoot(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || !path.isAbsolute(trimmed)) return null
  return path.resolve(trimmed)
}

/**
 * The storage-json root the Host actually activated, read through the loader's public entry table.
 *
 * Evidence in the running 0.2.3-alpha.4 Host: `cordis_inspect`'s live Config directory lists
 * `include:storage-json` (schema `root: string | loaderExpression`); `@deepseek-ai/cordis-plugin-loader`'s
 * public `Entry` exposes `options` and `fiber`, and `@deepseek-ai/cordis`'s `Fiber.effectiveConfig`
 * is "the object passed to plugin activation" after `internal/config` evaluation. Reading `root`
 * from that object therefore uses the Host's own evaluation (never ours) and only the one field we
 * need. A disabled/inactive/missing entry, or a relative/unreadable root, names nothing.
 * @param {object} ctx - plugin context.
 * @returns {string | null}
 */
function evaluatedStorageRoot(ctx) {
  if (typeof ctx.get !== 'function') return null
  try {
    const loader = ctx.get('loader')
    if (loader === null || loader === undefined || typeof loader.entries !== 'function') return null
    for (const entry of loader.entries()) {
      if (entry === null || typeof entry !== 'object') continue
      const options = entry.options
      if (options?.name !== STORAGE_JSON_PACKAGE) continue
      // `Entry.disabled` is the loader's own effective flag (it evaluates a `!!js` disabled
      // expression through the Host, never through us); the raw literal stays as a fallback.
      if (entry.disabled === true || options.disabled === true) continue
      const fiber = entry.fiber
      if (fiber === null || fiber === undefined) continue
      const root = usableStorageRoot(fiber.effectiveConfig?.root)
      if (root !== null) return root
    }
  } catch {
    // A minimal context (or an unreadable entry table) keeps the shipped-layout fallback below.
  }
  return null
}

/**
 * Read the shipped projection-cache domain as a lazily-resolved view (SPEC §3/§5.5 step 7).
 *
 * The capability probe and the record drop both resolve `storageDomain` → the `session_projcache`
 * domain → its `sessions` table on every call, so a domain opened later still works and a service
 * that vanishes degrades to `cacheDropped: false` instead of failing a deletion.
 *
 * `directoryOf` answers the directory the Host's storage actually uses for the projection cache.
 * The installed `sessionProjectionCache`/`storageDomain` public surface exposes no location accessor,
 * so the root comes from the loader's public entry table: the live `include:storage-json` entry's
 * `fiber.effectiveConfig.root` is the exact evaluated value storage-json received (a raw `!!js`
 * marker is never evaluated here), so a custom `storage-json.root` is honoured. Without that
 * evaluated root (minimal Host, inactive entry), the verified shipped layout
 * `dshHomePath('storages')/session_projcache` is used; without a Host home either, this returns null
 * so the engine's documented fallback stays in charge rather than guessing at a directory.
 * @param {object} ctx - plugin context.
 * @returns {{ available: () => boolean, directoryOf: () => string | null, drop: (sessionId: string) => Promise<boolean> }}
 */
export function lazyProjectionCacheView(ctx) {
  /**
   * Resolve the shipped `sessions` table, or null when the seam is absent/unusable right now.
   * @returns {object | null}
   */
  function resolveTable() {
    if (typeof ctx.get !== 'function') return null
    try {
      const storageDomain = ctx.get('storageDomain')
      if (storageDomain === null || storageDomain === undefined || typeof storageDomain.get !== 'function') return null
      const domain = storageDomain.get('session_projcache')
      if (domain === null || domain === undefined || typeof domain.table !== 'function') return null
      const table = domain.table('sessions')
      return table === null || table === undefined ? null : table
    } catch {
      return null
    }
  }
  return {
    available() {
      return typeof resolveTable()?.delete === 'function'
    },
    directoryOf() {
      // Prefer the exact storage root the Host activated: a profile may route the JSON backend to a
      // custom directory, and only the loader's evaluated config knows it. Never evaluate `!!js`.
      const storageRoot = evaluatedStorageRoot(ctx)
      if (storageRoot !== null) return path.join(storageRoot, 'session_projcache')
      // The verified shipped composition (dsh-base roots storage-json at dshHomePath('storages') and
      // the per-record unit is <root>/session_projcache) stays the fallback for minimal Hosts.
      const home = resolveHostHome(ctx)
      if (typeof home !== 'string' || !path.isAbsolute(home)) return null
      return path.join(home, 'storages', 'session_projcache')
    },
    async drop(sessionId) {
      try {
        const table = resolveTable()
        if (typeof table?.delete !== 'function') return false
        if ((await table.delete(sessionId)) === true) return true
        // A delete that reports `false` means "there was no record to delete", which is the
        // desired end state, not a failure: an already-absent (or never-written) projection-cache
        // row must still let the Session item report `cacheDropped: true` (SPEC §5.5 step 7).
        if (typeof table.get !== 'function') return false
        return table.get(sessionId) === undefined
      } catch {
        // A closed domain or a throwing delete is a per-item `cacheDropped: false` (SPEC §5.5).
        return false
      }
    },
  }
}

/**
 * One route handler. Never throws: transport/JSON failures answer 400, unexpected programming
 * failures answer 500, and every domain failure is the engine's HTTP-200 envelope.
 * @param {object} engine - cleanup engine.
 * @param {(engine: object, body: object, request: Request) => Promise<object>} invoke - route implementation.
 * @param {Request} request - authenticated Fetch request.
 * @returns {Promise<Response>}
 */
async function handleRoute(engine, invoke, request) {
  let body
  try {
    body = await readJsonObject(request)
  } catch (error) {
    return respond(400, badRequest(errorMessage(error)))
  }
  let envelope
  try {
    envelope = await invoke(engine, body, request)
  } catch (error) {
    return respond(500, internalFailure(error))
  }
  if (!isPlainObject(envelope) || typeof envelope.ok !== 'boolean') {
    return respond(500, internalFailure(new Error('The cleanup engine returned an invalid envelope.')))
  }
  // `BAD_REQUEST` is the one envelope code that also maps to an HTTP status (SPEC §4): a malformed
  // or missing JSON body is a transport-level 400, while every domain failure stays HTTP 200.
  const status = envelope.ok === false && envelope.error?.code === 'BAD_REQUEST' ? 400 : 200
  return respond(status, envelope)
}

/**
 * Parse the buffered JSON body, requiring a JSON object.
 * @param {Request} request - incoming request.
 * @returns {Promise<object>}
 */
async function readJsonObject(request) {
  // The Host bridge buffers bodies up to a much larger default; the cleanup API only accepts small
  // control payloads, so refuse an oversized body before reading/parsing it into memory (P3).
  const declaredLength = declaredContentLength(request)
  if (declaredLength !== null && declaredLength > MAX_REQUEST_BODY_BYTES) {
    throw new Error(`The request body is too large; the cleanup API accepts at most ${MAX_REQUEST_BODY_BYTES} bytes.`)
  }
  let text
  try {
    text = await request.text()
  } catch (error) {
    throw new Error(`The request body could not be read: ${errorMessage(error)}`)
  }
  if (typeof text !== 'string' || text.trim() === '') throw new Error('A JSON request body is required.')
  if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST_BODY_BYTES) {
    throw new Error(`The request body is too large; the cleanup API accepts at most ${MAX_REQUEST_BODY_BYTES} bytes.`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('The request body is not valid JSON.')
  }
  if (!isPlainObject(parsed)) throw new Error('The request body must be a JSON object.')
  return parsed
}

/**
 * The request's declared `content-length`, when it is a usable non-negative number.
 * @param {Request} request - incoming request.
 * @returns {number | null}
 */
function declaredContentLength(request) {
  let raw
  try {
    raw = request?.headers?.get?.('content-length')
  } catch {
    return null
  }
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Serialize one envelope into a JSON Response. Serialization itself can never escape as a throw.
 * @param {number} status - HTTP status.
 * @param {object} payload - envelope body.
 * @returns {Response}
 */
function respond(status, payload) {
  let text
  try {
    text = JSON.stringify(payload)
    if (typeof text !== 'string') throw new Error('not serializable')
  } catch {
    return new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'The cleanup response could not be serialized.' } }), {
      status: 500,
      headers: JSON_HEADERS,
    })
  }
  return new Response(text, { status, headers: JSON_HEADERS })
}

/** @param {string} message - client-facing explanation. */
function badRequest(message) {
  return { ok: false, error: { code: 'BAD_REQUEST', message } }
}

/** @param {unknown} error - unexpected exception. */
function internalFailure(error) {
  return { ok: false, error: { code: 'INTERNAL', message: `Unexpected cleanup failure: ${errorMessage(error)}` } }
}

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// #region read-only agent tool ----------------------------------------------------------------

/**
 * Register the read-only inventory tool when the optional ToolRegistry is available. The service is
 * optional (SPEC §3), so an absent registry — or a registration refusal — degrades the capability
 * instead of failing plugin activation.
 * @param {object} ctx - plugin context.
 * @param {object} engine - cleanup engine.
 * @returns {Function | null} registration disposer, or null when unavailable.
 */
function registerInventoryTool(ctx, engine) {
  let tools
  try {
    if (typeof ctx.get !== 'function') return null
    tools = ctx.get('tools')
  } catch {
    return null
  }
  if (tools === undefined || tools === null || typeof tools.register !== 'function') return null
  try {
    const disposer = effectOf(ctx, () => tools.register(createInventoryTool(engine)))
    return typeof disposer === 'function' ? disposer : null
  } catch {
    return null
  }
}

/**
 * The read-only tool definition (SPEC §6). Plain object registration: no `defineTool` import is
 * needed, and the parameter schema is the raw JSON Schema the model sees.
 * @param {object} engine - cleanup engine.
 * @returns {object} registry-ready tool definition.
 */
function createInventoryTool(engine) {
  return {
    name: TOOL_NAME,
    description:
      'List workspaces and sessions with their disk usage and deletion blockers. This tool cannot delete anything: deletion is a user action in Settings → Storage cleanup, so tell the user to open that page and describe what you found.',
    parameters: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description: 'Only report this workspace and the sessions grouped under it.',
        },
        includeSizes: {
          type: 'boolean',
          description: 'Measure workspace disk usage with a bounded directory walk (slower, opt-in).',
        },
        // The Host enforces a JSON-Schema subset (type/oneOf/properties/required/
        // additionalProperties/items/enum/const + annotations) for tool schemas; `minimum`/`maximum`
        // are outside it and would be rejected by any consumer that applies the documented subset.
        // The range is enforced by parseToolArguments below instead.
        limit: {
          type: 'integer',
          description: `Maximum rows per list (default ${TOOL_DEFAULT_LIMIT}, at most ${TOOL_MAX_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: inventoryOutputSchema(),
      render: (args, value) => [{ type: 'text', text: renderInventorySummary(value) }],
    },
    async execute(args) {
      const parsed = parseToolArguments(args)
      // Read-only agent tool: a 3s snapshot is fine and shields the Host from tool-call bursts.
      const inventory = await engine.inventory({ cache: true })
      if (isPlainObject(inventory) && inventory.ok === false) {
        throw new Error(inventory.error?.message ?? 'The cleanup inventory could not be read.')
      }
      /** @type {string[]} */
      const notes = [
        'Deletion is a user-only action: the user must open Settings → Storage cleanup to review and delete. This tool cannot delete anything.',
      ]
      let workspaces = Array.isArray(inventory.workspaces) ? inventory.workspaces : []
      let sessions = Array.isArray(inventory.sessions) ? inventory.sessions : []
      if (parsed.workspaceId !== undefined) {
        workspaces = workspaces.filter((row) => row.id === parsed.workspaceId)
        sessions = sessions.filter((row) => row.workspaceId === parsed.workspaceId)
        if (workspaces.length === 0) notes.push(`No workspace with id "${parsed.workspaceId}" was found.`)
      }
      const totalWorkspaces = workspaces.length
      const totalSessions = sessions.length

      let measured = false
      if (parsed.includeSizes) {
        measured = true
        // Backlog 2.8: measure only the rows that will be returned, bounded by a total time budget.
        const shown = workspaces.slice(0, Math.min(parsed.limit, TOOL_MEASURE_MAX))
        const budget = AbortSignal.timeout(TOOL_MEASURE_BUDGET_MS)
        const measurement = await engine.measure({ workspaceIds: shown.map((row) => row.id) }, { signal: budget })
        if (budget.aborted) notes.push(`Measuring stopped after the ${TOOL_MEASURE_BUDGET_MS / 1000}s budget; sizes are missing.`)
        if (isPlainObject(measurement) && measurement.ok === true && isPlainObject(measurement.workspaces)) {
          const sizes = measurement.workspaces
          workspaces = workspaces.map((row) => {
            const size = sizes[row.id]
            return { ...row, bytes: isPlainObject(size) && typeof size.bytes === 'number' ? size.bytes : null }
          })
          if (workspaces.some((row) => row.bytes === null)) notes.push('Some workspace sizes could not be measured.')
        } else {
          notes.push(`Workspace sizes could not be measured: ${measurement?.error?.message ?? 'unknown failure'}`)
          measured = false
          workspaces = workspaces.map((row) => ({ ...row, bytes: null }))
        }
      } else {
        workspaces = workspaces.map((row) => ({ ...row, bytes: null }))
        notes.push('Sizes were not measured; pass includeSizes: true to measure workspace disk usage.')
      }
      if (inventory.truncated === true) {
        const cap = typeof inventory.sessionListCap === 'number' ? inventory.sessionListCap : null
        notes.push(
          cap === null
            ? 'The stored session list was truncated; some sessions may be missing.'
            : `The stored session list was truncated at ${cap} entries; some sessions may be missing.`,
        )
      }
      if (totalWorkspaces > parsed.limit) notes.push(`Only the first ${parsed.limit} of ${totalWorkspaces} workspaces are shown.`)
      if (totalSessions > parsed.limit) notes.push(`Only the first ${parsed.limit} of ${totalSessions} sessions are shown.`)
      const extraDirectoryWorkspaces = workspaces.filter((row) => Array.isArray(row.extraPaths) && row.extraPaths.length > 0).length
      if (extraDirectoryWorkspaces > 0) {
        notes.push(
          `${extraDirectoryWorkspaces} workspace(s) list additional folders beyond their main directory; this plugin's workspace target covers only the main directory, and those workspaces stay blocked from deletion until the extra folders are removed from the workspace.`,
        )
      }

      return {
        workspaces: workspaces.slice(0, parsed.limit).map(projectWorkspaceRow),
        sessions: sessions.slice(0, parsed.limit).map(projectSessionRow),
        trash: {
          root: typeof inventory.trash?.root === 'string' ? inventory.trash.root : '',
          entries: typeof inventory.trash?.entries === 'number' ? inventory.trash.entries : 0,
          bytes: typeof inventory.trash?.bytes === 'number' ? inventory.trash.bytes : 0,
          overRetention: inventory.trash?.overRetention === true,
          overCapacity: inventory.trash?.overCapacity === true,
        },
        deferred: {
          count: typeof inventory.deferred?.count === 'number' ? inventory.deferred.count : 0,
          retained: typeof inventory.deferred?.retained === 'number' ? inventory.deferred.retained : 0,
          lastRun: isPlainObject(inventory.deferred?.lastRun) && typeof inventory.deferred.lastRun.at === 'number'
            ? { at: inventory.deferred.lastRun.at, results: Array.isArray(inventory.deferred.lastRun.results) ? inventory.deferred.lastRun.results.length : 0 }
            : null,
        },
        notes: [
          ...notes,
          ...(inventory.trash?.overRetention === true ? ['The trash holds entries older than the configured retention; the user may want to empty it.'] : []),
          ...(inventory.trash?.overCapacity === true ? ['The trash exceeds its configured size cap.'] : []),
        ],
      }
    },
  }
}

/** @param {object} row - inventory workspace row. */
function projectWorkspaceRow(row) {
  return {
    id: String(row.id ?? ''),
    path: String(row.path ?? ''),
    extraPaths: Array.isArray(row.extraPaths) ? row.extraPaths.map(String) : [],
    title: String(row.title ?? ''),
    state: String(row.state ?? 'ok'),
    sessionCount: typeof row.sessionCount === 'number' ? row.sessionCount : 0,
    sessionsInside: typeof row.sessionsInside === 'number' ? row.sessionsInside : 0,
    bytes: typeof row.bytes === 'number' ? row.bytes : null,
    deletable: row.deletable === true,
    hasGit: row.hasGit === true,
    blockerCodes: Array.isArray(row.blockerCodes) ? row.blockerCodes.map(String) : [],
  }
}

/** @param {object} row - inventory session row. */
function projectSessionRow(row) {
  return {
    id: String(row.id ?? ''),
    workspaceId: typeof row.workspaceId === 'string' ? row.workspaceId : null,
    cwd: typeof row.cwd === 'string' ? row.cwd : null,
    createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0,
    eventCount: typeof row.eventCount === 'number' ? row.eventCount : null,
    sizeBytes: typeof row.sizeBytes === 'number' ? row.sizeBytes : null,
    origin: typeof row.origin === 'string' ? row.origin : null,
    parentSessionId: typeof row.parentSessionId === 'string' ? row.parentSessionId : null,
    live: row.live === true,
    running: row.running === true,
    archived: row.archived === true,
    pinned: row.pinned === true,
    deletable: row.deletable === true,
    blockerCodes: Array.isArray(row.blockerCodes) ? row.blockerCodes.map(String) : [],
  }
}

/**
 * Validate the tool arguments the raw registration does not validate for us.
 * @param {unknown} args - model arguments.
 * @returns {{ workspaceId?: string, includeSizes: boolean, limit: number }}
 */
function parseToolArguments(args) {
  const value = isPlainObject(args) ? args : {}
  /** @type {{ workspaceId?: string, includeSizes: boolean, limit: number }} */
  const parsed = { includeSizes: false, limit: TOOL_DEFAULT_LIMIT }
  if (value.workspaceId !== undefined && value.workspaceId !== null) {
    if (typeof value.workspaceId !== 'string' || value.workspaceId === '') {
      throw new Error(`${TOOL_NAME}: "workspaceId" must be a non-empty string.`)
    }
    parsed.workspaceId = value.workspaceId
  }
  if (value.includeSizes !== undefined) {
    if (typeof value.includeSizes !== 'boolean') throw new Error(`${TOOL_NAME}: "includeSizes" must be a boolean.`)
    parsed.includeSizes = value.includeSizes
  }
  if (value.limit !== undefined) {
    if (typeof value.limit !== 'number' || !Number.isInteger(value.limit) || value.limit < 1 || value.limit > TOOL_MAX_LIMIT) {
      throw new Error(`${TOOL_NAME}: "limit" must be an integer between 1 and ${TOOL_MAX_LIMIT}.`)
    }
    parsed.limit = value.limit
  }
  return parsed
}

/** @param {unknown} schema - any non-null JSON Schema node. */
function nullable(schema) {
  return { oneOf: [schema, { type: 'null' }] }
}

/**
 * Canonical output schema (SPEC §6): object with `workspaces`, `sessions`, `trash`, `notes`, all
 * required. Only the `dsh-tools` JSON-Schema subset is used (`type`, `oneOf`, `properties`,
 * `required`, `additionalProperties`, `items`, `enum`, `const`, and annotations).
 * @returns {object}
 */
function inventoryOutputSchema() {
  const blockerCodes = { type: 'array', items: { type: 'string' } }
  return {
    type: 'object',
    properties: {
      workspaces: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            path: { type: 'string' },
            extraPaths: { type: 'array', items: { type: 'string' } },
            title: { type: 'string' },
            state: { type: 'string' },
            sessionCount: { type: 'integer' },
            sessionsInside: { type: 'integer' },
            bytes: nullable({ type: 'number' }),
            deletable: { type: 'boolean' },
            hasGit: { type: 'boolean' },
            blockerCodes,
          },
          required: ['id', 'path', 'extraPaths', 'title', 'state', 'sessionCount', 'sessionsInside', 'bytes', 'deletable', 'hasGit', 'blockerCodes'],
          additionalProperties: false,
        },
      },
      sessions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            workspaceId: nullable({ type: 'string' }),
            cwd: nullable({ type: 'string' }),
            createdAt: { type: 'number' },
            eventCount: nullable({ type: 'integer' }),
            sizeBytes: nullable({ type: 'number' }),
            origin: nullable({ type: 'string' }),
            parentSessionId: nullable({ type: 'string' }),
            live: { type: 'boolean' },
            running: { type: 'boolean' },
            archived: { type: 'boolean' },
            pinned: { type: 'boolean' },
            deletable: { type: 'boolean' },
            blockerCodes,
          },
          required: [
            'id',
            'workspaceId',
            'cwd',
            'createdAt',
            'eventCount',
            'sizeBytes',
            'origin',
            'parentSessionId',
            'live',
            'running',
            'archived',
            'pinned',
            'deletable',
            'blockerCodes',
          ],
          additionalProperties: false,
        },
      },
      trash: {
        type: 'object',
        properties: {
          root: { type: 'string' },
          entries: { type: 'integer' },
          bytes: { type: 'number' },
          overRetention: { type: 'boolean' },
          overCapacity: { type: 'boolean' },
        },
        required: ['root', 'entries', 'bytes', 'overRetention', 'overCapacity'],
        additionalProperties: false,
      },
      deferred: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          retained: { type: 'integer' },
          lastRun: nullable({
            type: 'object',
            properties: { at: { type: 'number' }, results: { type: 'integer' } },
            required: ['at', 'results'],
            additionalProperties: false,
          }),
        },
        required: ['count', 'retained', 'lastRun'],
        additionalProperties: false,
      },
      notes: { type: 'array', items: { type: 'string' } },
    },
    required: ['workspaces', 'sessions', 'trash', 'deferred', 'notes'],
    additionalProperties: false,
  }
}

/**
 * The single text content block rendered for the model. Pure and total: it must also be safe to call
 * during a replay with an older value.
 * @param {unknown} value - canonical tool value.
 * @returns {string} Markdown summary.
 */
function renderInventorySummary(value) {
  try {
    const row = isPlainObject(value) ? value : {}
    const workspaces = Array.isArray(row.workspaces) ? row.workspaces : []
    const sessions = Array.isArray(row.sessions) ? row.sessions : []
    const trash = isPlainObject(row.trash) ? row.trash : {}
    const notes = Array.isArray(row.notes) ? row.notes.filter((note) => typeof note === 'string') : []
    const liveCount = sessions.filter((session) => session.live === true || session.running === true).length
    const measuredBytes = workspaces.every((workspace) => typeof workspace.bytes === 'number')
      ? workspaces.reduce((sum, workspace) => sum + workspace.bytes, 0)
      : null
    /** @type {{ label: string, bytes: number, files: number | null }[]} */
    const sized = []
    for (const workspace of workspaces) {
      if (typeof workspace.bytes === 'number') sized.push({ label: workspace.title || workspace.path || workspace.id, bytes: workspace.bytes, files: null })
    }
    for (const session of sessions) {
      if (typeof session.sizeBytes === 'number') sized.push({ label: session.id, bytes: session.sizeBytes, files: null })
    }
    sized.sort((left, right) => right.bytes - left.bytes)
    const blocked = workspaces.filter((workspace) => workspace.deletable === false).length + sessions.filter((session) => session.deletable === false).length

    const lines = ['## Storage cleanup inventory', '']
    lines.push(`- Workspaces: ${workspaces.length}`)
    lines.push(`- Sessions: ${sessions.length}${liveCount > 0 ? ` (${liveCount} live or running)` : ''}`)
    if (measuredBytes !== null) lines.push(`- Measured workspace bytes: ${formatBytes(measuredBytes)}`)
    lines.push(`- Trash: ${typeof trash.entries === 'number' ? trash.entries : 0} entr${trash.entries === 1 ? 'y' : 'ies'}, ${formatBytes(typeof trash.bytes === 'number' ? trash.bytes : 0)}`)
    if (blocked > 0) lines.push(`- Targets with blockers: ${blocked}`)
    if (sized.length > 0) {
      lines.push('', 'Largest targets:')
      for (const [index, target] of sized.slice(0, 3).entries()) {
        lines.push(`${index + 1}. ${target.label} — ${formatBytes(target.bytes)}`)
      }
    }
    if (notes.length > 0) {
      lines.push('', ...notes.map((note) => `- ${note}`))
    }
    lines.push('', 'Deletion is a user-only action in Settings → Storage cleanup; tell the user what you found and let them review it there.')
    return lines.join('\n')
  } catch {
    return '## Storage cleanup inventory\n\nThe inventory is available, but its summary could not be rendered.'
  }
}

/**
 * Human-readable size, KB/MB/GB thresholds.
 * @param {number} bytes - byte count.
 * @returns {string}
 */
function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

// #endregion

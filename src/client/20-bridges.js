    // ---------------------------------------------------- context-menu glyph

    /** 16px trash glyph rendered with `currentColor` (SPEC §7 item 4). */
    function CleanupTrashGlyph() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('path', { d: 'M2.75 4.5h10.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        h('path', { d: 'M6 2.75h4', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        h('path', {
          d: 'M4.1 4.5l.55 8.05a1.3 1.3 0 0 0 1.3 1.2h4.1a1.3 1.3 0 0 0 1.3-1.2l.55-8.05',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M6.6 6.9v4.3M9.4 6.9v4.3', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      )
    }

    // ---------------------------------------------------------------- startup

    // ------------------------------------------------------- locale registration

    /**
     * Register the plugin dictionaries and bind the translator, then keep the module-level
     * active-locale id in sync so `plural()` can select locale-specific categories
     * (one/few/many/other). Baseline DSH locales are zh/en; a language pack that registers
     * another id automatically gets correct plurals once its dictionary is in
     * EXTRA_LOCALE_DICTIONARIES. Returns the bound translator, or null when the shared
     * locale service is missing (the whole UI must stay inactive then — SPEC §7).
     * @param {object} ctx - client plugin context.
     * @param {object} locale - the shared locale runtime (`ctx.locale`).
     * @returns {Function | null} bound `t`.
     */
    function registerLocale(ctx, locale) {
      if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function') return null
      const dictionaries = Object.assign({}, { zh: zh, en: en }, EXTRA_LOCALE_DICTIONARIES)
      registeredDictionarySet = dictionaries
      ctx.effect(function () {
        return locale.register(NS, dictionaries)
      }, 'dsh-cleanup: dictionaries')
      const t = locale.bind(NS)
      setActiveLocaleId(readActiveLocaleId(locale))
      if (typeof locale.subscribe === 'function') {
        ctx.effect(function () {
          return locale.subscribe(function () {
            setActiveLocaleId(readActiveLocaleId(locale))
          })
        }, 'dsh-cleanup: locale subscription')
      }
      if (typeof ctx.on === 'function') {
        ctx.effect(function () {
          return ctx.on('locale/change', function (snapshot) {
            const id = readLocaleIdFromSnapshot(snapshot)
            if (id !== null) setActiveLocaleId(id)
          })
        }, 'dsh-cleanup: locale change')
      }
      return t
    }


    // ------------------------------------------------------- single-file layout
    //
    // The browser module loader loads exactly one module per package and this bundle
    // has no build step, so client.js is intentionally one file. To keep that file
    // maintainable it is split into the focused factories below; `apply` at the end
    // only wires them together. Everything in this factory scope is shared by every
    // mount of the plugin in the page.

    /**
     * Mutation fan-out shared by the dialog and the settings page: a successful
     * destructive action refreshes mounted settings pages and the session catalog.
     * @returns {{ subscribe: (listener: Function) => Function, bump: () => void }}
     */
    function createMutationEmitter() {
      const mutationListeners = new Set()
      const mutationEmitter = {
        subscribe: function (listener) {
          mutationListeners.add(listener)
          return function () { mutationListeners.delete(listener) }
        },
        bump: function () {
          Array.from(mutationListeners).forEach(function (listener) {
            try { listener() } catch (error) { /* ignore */ }
          })
        },
      }

      return mutationEmitter
    }

    /**
     * Best-effort post-mutation refresh: re-list the Host-authoritative session catalog
     * (so the sidebar and this UI agree) and wake every mounted settings page.
     * @param {object} ctx - client plugin context.
     * @param {object} mutations - emitter from `createMutationEmitter`.
     * @returns {Function} notifyMutation.
     */
    function createMutationNotifier(ctx, mutations) {
      return function notifyMutation() {
        let pending = null
        try {
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          if (sessions && typeof sessions.refresh === 'function') {
            pending = sessions.refresh()
            if (pending && typeof pending.catch === 'function') pending.catch(function () { })
          }
        } catch (error) { /* refresh is best effort */ }
        mutations.bump()
        // Returned so a caller can schedule ONE follow-up after this refresh settles; the
        // single-flight refresh can otherwise swallow a row restored mid-flight (SPEC §9).
        return pending
      }
    }

    /**
     * One best-effort inventory probe at activation (SPEC §3/§10 "Open"): fills the shared
     * capability snapshot, so a review opened from a context menu offers the surfaces the Host
     * supports even when the user never opened Settings. Failures degrade silently; the returned
     * abort handle is owned by the plugin disposer.
     * @param {object} ctx - client plugin context.
     * @param {object} capabilities - shared mutable capability snapshot.
     * @returns {{ dispose: Function }}
     */
    function createCapabilityProbe(ctx, capabilities) {
      const controller = new AbortController()
      const target = capabilities && typeof capabilities === 'object' ? capabilities : {}
      request(ROUTE.inventory, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
        if (!envelope || envelope.transport || envelope.ok !== true) return
        const inventory = normalizeInventory(envelope)
        target.usage = inventory.capabilities.usage
        target.projectionCache = inventory.capabilities.projectionCache
        target.openPath = inventory.capabilities.openPath
      }).catch(function () { /* probe is best effort */ })
      return {
        dispose: function () {
          try { controller.abort() } catch (error) { /* ignore */ }
        },
      }
    }

    /**
     * One follow-up `ctx.get('sessions')?.refresh?.()` after an in-flight refresh settles (SPEC §9
     * restore): the catalog's single-flight refresh can swallow a Session restored mid-flight.
     * `schedule` is gated by `dispose`, which the plugin disposer runs.
     * @param {object} ctx - client plugin context.
     * @returns {{ schedule: Function, dispose: Function }}
     */
    function createRestoreRefreshScheduler(ctx) {
      let disposed = false
      return {
        schedule: function (previous) {
          if (disposed) return
          let sessions
          try {
            sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          } catch (error) {
            sessions = undefined
          }
          if (!sessions || typeof sessions.refresh !== 'function') return
          const wait = previous && typeof previous.then === 'function'
            ? previous.catch(function () { })
            : Promise.resolve()
          wait.then(function () {
            if (disposed) return
            try {
              const pending = sessions.refresh()
              if (pending && typeof pending.catch === 'function') pending.catch(function () { })
            } catch (error) { /* refresh is best effort */ }
          })
        },
        dispose: function () { disposed = true },
      }
    }

    /**
     * Live bridge to the optional session catalog (`ctx.sessions.list`), the same
     * authority the sidebar renders. Absent service degrades to the label fallbacks.
     * @param {object} ctx - client plugin context.
     * @returns {{ getSnapshot: Function, subscribe: Function, dispose: Function }}
     */
    function createSessionCatalogBridge(ctx) {
      // Live bridge to the optional session catalog (`ctx.sessions.list`).
      // The catalog is the same authority the sidebar shows: durable title →
      // project basename → session id. Absent service degrades to fallbacks.
      const catalogListeners = new Set()
      let catalogList = null
      let catalogSnapshot = null
      let catalogUnsubscribe = null

      function readCatalogSnapshot(list) {
        try {
          const snapshot = list.getSnapshot()
          return snapshot && typeof snapshot === 'object' ? snapshot : null
        } catch (error) {
          return null
        }
      }

      function ensureCatalog() {
        if (catalogList !== null) return catalogList
        let service
        try {
          service = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
        } catch (error) {
          service = undefined
        }
        const list = service && service.list
        if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') return null
        catalogList = list
        catalogSnapshot = readCatalogSnapshot(list)
        try {
          catalogUnsubscribe = list.subscribe(function () {
            catalogSnapshot = readCatalogSnapshot(list)
            Array.from(catalogListeners).forEach(function (listener) {
              try { listener() } catch (error) { /* a broken subscriber must not break the bridge */ }
            })
          })
        } catch (error) {
          catalogUnsubscribe = null
        }
        return catalogList
      }

      function catalogGetSnapshot() {
        if (catalogList === null) ensureCatalog()
        return catalogSnapshot
      }

      function catalogSubscribe(listener) {
        catalogListeners.add(listener)
        ensureCatalog()
        return function () { catalogListeners.delete(listener) }
      }

      ensureCatalog()

      return {
        getSnapshot: catalogGetSnapshot,
        subscribe: catalogSubscribe,
        dispose: function () {
          if (catalogUnsubscribe !== null) {
            try { catalogUnsubscribe() } catch (error) { /* ignore */ }
            catalogUnsubscribe = null
          }
          catalogList = null
          catalogSnapshot = null
          catalogListeners.clear()
        },
      }
    }


    // ------------------------------------------- sidebar workspace header controls

    /**
     * Shared expand/collapse-all state for the sidebar workspace header (0.7.0, P2-7).
     *
     * DSH 0.4 renders the official `sidebar.workspaces.header.action` slot; older Hosts do not.
     * Both the slot component and the DOM fallback read this one controller, which resolves the
     * workspace browser's persisted view store through the public slot ledger
     * (`ctx.slots.entries('sidebar.workspaces')`) and keeps a single subscription. Expansion is
     * still driven with the store's declared `setGroupExpanded` action, never by simulated clicks.
     * The snapshot exposes only what a header toggle needs: is the store available, is the view
     * grouped, and is any group currently expanded.
     *
     * @param {object} ctx - client plugin context.
     * @param {Function} t - bound translator for the cleanup namespace.
     * @returns {object} controller (`getSnapshot`, `subscribe`, `ensure`, `view`, `setAllGroups`, `dispose`).
     */
    function createWorkspaceExpansionController(ctx, t) {
      const slots = ctx && ctx.slots
      const listeners = new Set()
      let view = null
      let viewHandle = null
      let viewUnsubscribe = null
      let slotsUnsubscribe = null
      let disposed = false
      let snapshot = { available: false, grouped: false, expanded: false }

      function readSnapshot() {
        if (view === null) return { available: false, grouped: false, expanded: false }
        try {
          const current = view.getSnapshot()
          const grouped = !(current && current.groupBy === 'flat')
          let expanded = false
          const expansion = current && current.groupExpansion && typeof current.groupExpansion === 'object'
            ? current.groupExpansion
            : null
          if (expansion !== null) {
            const keys = Object.keys(expansion)
            for (let i = 0; i < keys.length; i += 1) {
              if (expansion[keys[i]] === true) { expanded = true; break }
            }
          }
          return { available: true, grouped: grouped, expanded: expanded }
        } catch (error) {
          return { available: false, grouped: false, expanded: false }
        }
      }

      function publish() {
        if (disposed) return
        const next = readSnapshot()
        if (
          next.available === snapshot.available
          && next.grouped === snapshot.grouped
          && next.expanded === snapshot.expanded
        ) return
        snapshot = next
        for (const listener of Array.from(listeners)) {
          try { listener() } catch (error) { /* a broken subscriber must not break the header */ }
        }
      }

      function resolveView() {
        if (disposed) return null
        let entries = []
        try {
          entries = slots && typeof slots.entries === 'function' ? slots.entries('sidebar.workspaces') || [] : []
        } catch (error) {
          entries = []
        }
        let foundHandle = null
        let found = null
        for (let index = 0; index < entries.length; index += 1) {
          const handle = entries[index] && entries[index].store
          if (!handle || typeof handle.create !== 'function') continue
          let instance
          try {
            instance = handle.create()
          } catch (error) {
            continue
          }
          if (
            instance
            && typeof instance.getSnapshot === 'function'
            && typeof instance.subscribe === 'function'
            && instance.actions
            && typeof instance.actions.setGroupExpanded === 'function'
          ) {
            foundHandle = handle
            found = instance
            break
          }
        }
        if (found !== view || foundHandle !== viewHandle) {
          if (viewUnsubscribe !== null) {
            try { viewUnsubscribe() } catch (error) { /* ignore */ }
            viewUnsubscribe = null
          }
          view = found
          viewHandle = foundHandle
          if (view !== null) {
            try {
              viewUnsubscribe = view.subscribe(publish)
            } catch (error) {
              viewUnsubscribe = null
            }
          }
        }
        publish()
        return view
      }

      /**
       * Expand or collapse every group key the browser can hold: the ungrouped bucket, every
       * registered workspace, previously recorded expansion keys and workspace rows already drawn.
       * One call covers nested Workspace-tree groups too. The official slot path passes no options
       * and never reads the host DOM: its keys come from the workspace service and the browser's
       * own expansion record. The legacy DOM fallback opts into `includeDomKeys` to also collect
       * workspace rows it drew itself (0.7.0, P3).
       * @param {boolean} expanded - target state.
       * @param {{ includeDomKeys?: boolean }} [options] - DOM-key escape hatch for the fallback.
       */
      function setAllGroups(expanded, options) {
        const store = resolveView()
        if (store === null) return
        const includeDomKeys = !!(options && options.includeDomKeys === true)
        const keys = []
        const seen = new Set()
        const add = function (key) {
          if (typeof key === 'string' && !seen.has(key)) {
            seen.add(key)
            keys.push(key)
          }
        }
        add('')
        try {
          const service = typeof ctx.get === 'function' ? ctx.get('workspaces') : undefined
          const list = service && service.list
          const current = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null
          if (current && Array.isArray(current.items)) {
            for (const item of current.items) {
              if (item !== null && typeof item === 'object') add(item.workspaceId)
            }
          }
        } catch (error) { /* the workspace service is optional for this additive control */ }
        try {
          const current = store.getSnapshot()
          if (current && current.groupExpansion && typeof current.groupExpansion === 'object') {
            for (const key of Object.keys(current.groupExpansion)) add(key)
          }
        } catch (error) { /* ignore */ }
        try {
          if (includeDomKeys && typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
            const rows = document.querySelectorAll('[data-row-key^="workspace:"]')
            for (let index = 0; index < rows.length; index += 1) {
              const raw = rows[index].getAttribute('data-row-key')
              if (typeof raw === 'string' && raw.indexOf('workspace:') === 0) add(raw.slice('workspace:'.length))
            }
          }
        } catch (error) { /* ignore */ }
        for (const key of keys) {
          try {
            store.actions.setGroupExpanded(key, expanded)
          } catch (error) { /* one bad action must not leave the rest unset */ }
        }
      }

      function subscribe(listener) {
        if (disposed || typeof listener !== 'function') return function () { }
        listeners.add(listener)
        return function () { listeners.delete(listener) }
      }

      function ensure() {
        resolveView()
      }

      function dispose() {
        if (disposed) return
        disposed = true
        listeners.clear()
        if (viewUnsubscribe !== null) {
          try { viewUnsubscribe() } catch (error) { /* ignore */ }
          viewUnsubscribe = null
        }
        if (slotsUnsubscribe !== null) {
          try { slotsUnsubscribe() } catch (error) { /* ignore */ }
          slotsUnsubscribe = null
        }
        view = null
        viewHandle = null
      }

      if (slots && typeof slots.subscribe === 'function') {
        try {
          slotsUnsubscribe = slots.subscribe('sidebar.workspaces', function () {
            if (!disposed) resolveView()
          })
        } catch (error) {
          slotsUnsubscribe = null
        }
      }
      resolveView()

      return {
        getSnapshot: function () { return snapshot },
        subscribe: subscribe,
        ensure: ensure,
        view: resolveView,
        setAllGroups: setAllGroups,
        dispose: dispose,
      }
    }

    /** 16px list + outward/inward chevrons for the official header slot button (0.7.0, P2-7). */
    function WorkspaceHeaderActionIcon(props) {
      const kind = props && props.kind === 'collapse' ? 'collapse' : 'expand'
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('path', { d: 'M2.5 4h5.5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M2.5 8h4', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M2.5 12h5.5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        kind === 'expand'
          ? h('path', { d: 'M10.75 5.25L12.5 3.5l1.75 1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' })
          : h('path', { d: 'M10.75 3.5L12.5 5.25l1.75-1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        kind === 'expand'
          ? h('path', { d: 'M10.75 10.75L12.5 12.5l1.75-1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' })
          : h('path', { d: 'M10.75 12.5L12.5 10.75l1.75 1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    /**
     * The official `sidebar.workspaces.header.action` entry (0.7.0, P2-7): one state-aware
     * expand/collapse-all button. The Host's own header supplies size, hover and focus treatment;
     * the plugin class only carries the icon geometry. The button is labelled both for assistive
     * technology and with a native title (no shared tooltip, no document.body portal).
     *
     * @param {object} props - slot props plus the injected `api` and `expansion` controller.
     */
    function WorkspaceHeaderAction(props) {
      const expansion = props && props.expansion
      const translate = typeof props.t === 'function'
        ? props.t
        : (props.api && typeof props.api.t === 'function' ? props.api.t : null)
      const snapshot = useSyncExternalStore(
        expansion ? expansion.subscribe : function () { return function () { } },
        expansion ? expansion.getSnapshot : function () { return { available: false, grouped: false, expanded: false } },
      )
      useEffect(function () {
        if (expansion && typeof expansion.ensure === 'function') expansion.ensure()
      }, [expansion])
      if (!expansion || snapshot.available !== true || snapshot.grouped !== true) return null
      const kind = snapshot.expanded === true ? 'collapse' : 'expand'
      const fallbackLabel = kind === 'expand' ? 'Expand all projects' : 'Collapse all projects'
      const label = translate
        ? translate(kind === 'expand' ? 'sidebar.expandAllProjects' : 'sidebar.collapseAllProjects')
        : fallbackLabel
      return h('button', {
        type: 'button',
        className: 'dsh-cleanup-sidebar-action dsh-cleanup-sidebar-action-' + kind,
        title: label,
        'aria-label': label,
        'data-dsh-cleanup-sidebar-action': kind === 'expand' ? 'expand-all' : 'collapse-all',
        onClick: function () { expansion.setAllGroups(kind === 'expand') },
      }, h(WorkspaceHeaderActionIcon, { kind: kind }))
    }

    /**
     * Late fallback for Hosts without the official header slot (0.7.0, P2-7). `slots.inject` only
     * calls its callback when the owning package declares the slot, so a Host that has it clears
     * this timer at boot; a Host that never declares it installs the legacy DOM control after
     * WORKSPACE_HEADER_FALLBACK_MS. A slot declaration arriving after that removes the fallback
     * again. One disposer owns the timer, the fallback and the shared expansion controller.
     *
     * @param {object} ctx - client plugin context.
     * @param {Function} t - bound translator.
     * @param {object} expansion - controller from createWorkspaceExpansionController.
     * @returns {{ markSlotRegistered: Function, installFallback: Function, dispose: Function }}
     */
    function createWorkspaceHeaderFallback(ctx, t, expansion) {
      const slots = ctx && ctx.slots
      let timer = null
      let fallbackDispose = null
      let slotRegistered = false
      let disposed = false

      function clearTimer() {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }

      function disposeFallback() {
        if (fallbackDispose === null) return
        const dispose = fallbackDispose
        fallbackDispose = null
        try { dispose() } catch (error) { /* best effort */ }
      }

      function officialSlotDeclared() {
        try {
          return !!(slots && typeof slots.spec === 'function'
            && slots.spec('sidebar.workspaces.header.action') !== undefined)
        } catch (error) {
          return false
        }
      }

      function installFallback() {
        if (disposed || slotRegistered || fallbackDispose !== null) return
        if (typeof document === 'undefined' || !document.body) return
        if (officialSlotDeclared()) return
        fallbackDispose = installWorkspaceHeaderControls(ctx, t, expansion)
      }

      function markSlotRegistered() {
        slotRegistered = true
        clearTimer()
        disposeFallback()
      }

      function dispose() {
        if (disposed) return
        disposed = true
        clearTimer()
        disposeFallback()
        if (expansion && typeof expansion.dispose === 'function') expansion.dispose()
      }

      if (typeof document !== 'undefined' && !officialSlotDeclared()) {
        timer = setTimeout(function () {
          timer = null
          if (!disposed && !slotRegistered) installFallback()
        }, WORKSPACE_HEADER_FALLBACK_MS)
      }

      return { markSlotRegistered: markSlotRegistered, installFallback: installFallback, dispose: dispose }
    }

    /**
     * Legacy DOM fallback (Hosts without the official header slot). The browser's own persisted view
     * store comes from the shared expansion controller. The button's displayed state follows the
     * rendered group rows; it carries a native `title` (never a tooltip appended to document.body)
     * and the controls are removed by the returned disposer (plugin unload or hot reload).
     *
     * @param {object} ctx - client plugin context.
     * @param {Function} t - bound translator for the cleanup namespace.
     * @param {object} expansion - shared expansion controller.
     * @returns {Function} disposer.
     */
    function installWorkspaceHeaderControls(ctx, t, expansion) {
      if (typeof document === 'undefined' || !document.body) return function () { }
      if (!expansion || typeof expansion.view !== 'function' || typeof expansion.setAllGroups !== 'function') {
        return function () { }
      }
      const Observer = typeof MutationObserver === 'function'
        ? MutationObserver
        : (typeof window !== 'undefined' && typeof window.MutationObserver === 'function'
          ? window.MutationObserver
          : null)
      if (typeof Observer !== 'function') return function () { }

      const doc = document
      const HEADER_SELECTOR = '[data-sidebar-workspace-header]'
      const ACTION_ATTR = 'data-dsh-cleanup-sidebar-action'
      const ACTIONS_ATTR = 'data-dsh-cleanup-workspace-actions'

      /** @type {Map<Element, { button: HTMLButtonElement, kind: 'expand' | 'collapse' }>} */
      const records = new Map()
      let disposed = false
      let refreshQueued = false
      let observer = null
      let localeUnsubscribe = null
      let expansionUnsubscribe = null

      function labelFor(kind) {
        try {
          const value = t(kind === 'expand' ? 'sidebar.expandAllProjects' : 'sidebar.collapseAllProjects')
          if (typeof value === 'string' && value !== '') return value
        } catch (error) { /* fall through to the literal */ }
        return kind === 'expand' ? 'Expand all projects' : 'Collapse all projects'
      }

      /** Decorative 16px list + outward/inward chevrons; `currentColor` follows the header. */
      function createIcon(kind) {
        const namespace = 'http://www.w3.org/2000/svg'
        const svg = doc.createElementNS(namespace, 'svg')
        svg.setAttribute('viewBox', '0 0 16 16')
        svg.setAttribute('width', '16')
        svg.setAttribute('height', '16')
        svg.setAttribute('fill', 'none')
        svg.setAttribute('aria-hidden', 'true')
        svg.setAttribute('focusable', 'false')
        const addPath = function (d) {
          const path = doc.createElementNS(namespace, 'path')
          path.setAttribute('d', d)
          path.setAttribute('fill', 'none')
          path.setAttribute('stroke', 'currentColor')
          path.setAttribute('stroke-width', '1.25')
          path.setAttribute('stroke-linecap', 'round')
          path.setAttribute('stroke-linejoin', 'round')
          svg.appendChild(path)
        }
        addPath('M2.5 4h5.5')
        addPath('M2.5 8h4')
        addPath('M2.5 12h5.5')
        if (kind === 'expand') {
          addPath('M10.75 5.25L12.5 3.5l1.75 1.75')
          addPath('M10.75 10.75L12.5 12.5l1.75-1.75')
        } else {
          addPath('M10.75 3.5L12.5 5.25l1.75-1.75')
          addPath('M10.75 12.5L12.5 10.75l1.75 1.75')
        }
        return svg
      }

      function isFlatView(store) {
        try {
          const snapshot = store.getSnapshot()
          return !!(snapshot && snapshot.groupBy === 'flat')
        } catch (error) {
          return false
        }
      }

      /** Paint the single toggle as its current state: expand all when none is open, else collapse all. */
      function applyButtonKind(button, kind) {
        button.className = 'dsh-cleanup-sidebar-action dsh-cleanup-sidebar-action-' + kind
        button.setAttribute(ACTION_ATTR, kind === 'expand' ? 'expand-all' : 'collapse-all')
        // Native tooltip: the plugin must not append nodes to document.body (README promise), and a
        // title is not announced twice the way aria-label + a same-text describedby would be.
        const label = labelFor(kind)
        button.setAttribute('aria-label', label)
        button.title = label
        while (button.firstChild) button.removeChild(button.firstChild)
        button.appendChild(createIcon(kind))
      }

      function createButton(kind) {
        const button = doc.createElement('button')
        button.type = 'button'
        button.addEventListener('click', function () {
          expansion.setAllGroups(button.getAttribute(ACTION_ATTR) === 'expand-all', { includeDomKeys: true })
        })
        applyButtonKind(button, kind)
        return button
      }

      function refreshLabels() {
        for (const record of records.values()) {
          if (record.button.isConnected) applyButtonKind(record.button, record.kind)
        }
      }

      function findActionContainer(header) {
        const marked = header.querySelector('[' + ACTIONS_ATTR + ']')
        if (marked !== null) return marked
        return header.querySelector('[class*="headerActions"]')
      }

      function ensureControls(container, kind) {
        const existing = records.get(container)
        if (existing !== undefined) {
          if (existing.button.parentNode === container) {
            if (existing.kind !== kind) {
              existing.kind = kind
              applyButtonKind(existing.button, kind)
            }
            return
          }
          removeControls(container)
        }
        const strays = container.querySelectorAll('[' + ACTION_ATTR + ']')
        for (let index = 0; index < strays.length; index += 1) {
          if (strays[index].parentNode === container) container.removeChild(strays[index])
        }
        const button = createButton(kind)
        container.insertBefore(button, container.firstChild)
        container.setAttribute(ACTIONS_ATTR, '')
        records.set(container, { button: button, kind: kind })
      }

      function removeControls(container) {
        const record = records.get(container)
        if (record !== undefined) {
          if (record.button.parentNode === container) container.removeChild(record.button)
          records.delete(container)
        }
        const strays = container.querySelectorAll('[' + ACTION_ATTR + ']')
        for (let index = 0; index < strays.length; index += 1) {
          if (strays[index].parentNode === container) container.removeChild(strays[index])
        }
        if (container.hasAttribute(ACTIONS_ATTR)) container.removeAttribute(ACTIONS_ATTR)
      }

      /**
       * Reconcile the header control with the current DOM and view mode. Only one toggle is
       * shown at a time: collapse-all while any workspace group is expanded, expand-all while
       * none is. The wide workspace view gets the toggle prepended to the native action cluster;
       * the flat list, the rail, or a missing live store removes it (no dead control remains).
       */
      function refresh() {
        if (disposed) return
        const store = expansion.view()
        const grouped = store !== null && !isFlatView(store)
        const kind = doc.querySelector('[data-row-key^="workspace:"][aria-expanded="true"]') !== null
          ? 'collapse'
          : 'expand'
        const headers = doc.querySelectorAll(HEADER_SELECTOR)
        const liveContainers = new Set()
        for (let index = 0; index < headers.length; index += 1) {
          const header = headers[index]
          const container = findActionContainer(header)
          if (container === null) continue
          liveContainers.add(container)
          const wide = header.querySelector('[class*="sectionLabel"]') !== null
          if (wide && grouped) ensureControls(container, kind)
          else removeControls(container)
        }
        for (const container of Array.from(records.keys())) {
          if (!liveContainers.has(container) || !container.isConnected) removeControls(container)
        }
      }

      function scheduleRefresh() {
        if (disposed || refreshQueued) return
        refreshQueued = true
        const run = function () {
          refreshQueued = false
          if (!disposed) refresh()
        }
        if (typeof queueMicrotask === 'function') queueMicrotask(run)
        else Promise.resolve().then(run)
      }

      function nodeNeedsRefresh(node) {
        if (!node || node.nodeType !== 1) return false
        if (typeof node.matches === 'function') {
          if (node.matches(HEADER_SELECTOR) || node.matches('[data-row-key^="workspace:"]')) return true
        }
        if (typeof node.querySelector === 'function') {
          return node.querySelector(HEADER_SELECTOR) !== null
            || node.querySelector('[data-row-key^="workspace:"]') !== null
        }
        return false
      }

      function onMutations(mutations) {
        if (disposed) return
        for (let index = 0; index < mutations.length; index += 1) {
          const mutation = mutations[index]
          const target = mutation.target
          const element = target && target.nodeType === 1 ? target : target && target.parentElement
          if (mutation.type === 'attributes') {
            if (element && typeof element.closest === 'function'
              && (element.closest(HEADER_SELECTOR) !== null || element.closest('[data-row-key^="workspace:"]') !== null)) {
              scheduleRefresh()
              return
            }
            continue
          }
          if (element && typeof element.closest === 'function' && element.closest(HEADER_SELECTOR)) {
            scheduleRefresh()
            return
          }
          for (const node of mutation.addedNodes) {
            if (nodeNeedsRefresh(node)) {
              scheduleRefresh()
              return
            }
          }
          for (const node of mutation.removedNodes) {
            if (nodeNeedsRefresh(node)) {
              scheduleRefresh()
              return
            }
          }
        }
      }

      observer = new Observer(onMutations)
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-expanded'],
      })
      // The shared controller owns the view-store subscription; its snapshot changes when a group
      // opens/closes, which re-evaluates the DOM-based toggle state.
      try {
        expansionUnsubscribe = expansion.subscribe(scheduleRefresh)
      } catch (error) {
        expansionUnsubscribe = null
      }
      if (ctx.locale && typeof ctx.locale.subscribe === 'function') {
        try {
          localeUnsubscribe = ctx.locale.subscribe(refreshLabels)
        } catch (error) {
          localeUnsubscribe = null
        }
      }
      refresh()

      return function disposeWorkspaceHeaderControls() {
        if (disposed) return
        disposed = true
        if (observer !== null) {
          try { observer.disconnect() } catch (error) { /* ignore */ }
          observer = null
        }
        if (expansionUnsubscribe !== null) {
          try { expansionUnsubscribe() } catch (error) { /* ignore */ }
          expansionUnsubscribe = null
        }
        if (localeUnsubscribe !== null) {
          try { localeUnsubscribe() } catch (error) { /* ignore */ }
          localeUnsubscribe = null
        }
        for (const container of Array.from(records.keys())) removeControls(container)
        records.clear()
      }
    }

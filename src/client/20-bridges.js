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
     * The DSH workspace browser (ui-workspace) has no header-action slot, so the one
     * expand/collapse-all toggle is mounted at the DOM edge of its header. The browser's
     * own persisted view store supplies the expansion writes: it is reached through the
     * public slot ledger (`ctx.slots.entries('sidebar.workspaces')`) and driven with its
     * declared `setGroupExpanded` action, never by simulated clicks. The button's displayed
     * state follows the rendered group rows. The controls are removed again by the returned
     * disposer (plugin unload or hot reload).
     *
     * @param {object} ctx - client plugin context.
     * @param {Function} t - bound translator for the cleanup namespace.
     * @returns {Function} disposer.
     */
    function installWorkspaceHeaderControls(ctx, t) {
      if (typeof document === 'undefined' || !document.body) return function () { }
      const slots = ctx && ctx.slots
      if (!slots || typeof slots.entries !== 'function') return function () { }
      const Observer = typeof MutationObserver === 'function'
        ? MutationObserver
        : (typeof window !== 'undefined' && typeof window.MutationObserver === 'function'
          ? window.MutationObserver
          : null)
      if (typeof Observer !== 'function') return function () { }

      const doc = document
      const win = typeof window !== 'undefined' ? window : null
      const HEADER_SELECTOR = '[data-sidebar-workspace-header]'
      const ACTION_ATTR = 'data-dsh-cleanup-sidebar-action'
      const ACTIONS_ATTR = 'data-dsh-cleanup-workspace-actions'
      const TIP_DELAY_MS = 500

      /** @type {Map<Element, { button: HTMLButtonElement, kind: 'expand' | 'collapse' }>} */
      const records = new Map()
      let disposed = false
      let refreshQueued = false
      let observer = null
      let view = null
      let viewHandle = null
      let viewUnsubscribe = null
      let localeUnsubscribe = null
      let tip = null
      let tipTimer = null
      let tipTimerButton = null
      let tipButton = null
      let viewportListenersAttached = false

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

      /** Resolve the live workspace-browser store instance, keeping one subscription. */
      function workspaceView() {
        let foundHandle = null
        let found = null
        let entries = []
        try {
          entries = slots.entries('sidebar.workspaces') || []
        } catch (error) {
          entries = []
        }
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
              viewUnsubscribe = view.subscribe(scheduleRefresh)
            } catch (error) {
              viewUnsubscribe = null
            }
          }
        }
        return view
      }

      function isFlatView(store) {
        try {
          const snapshot = store.getSnapshot()
          return !!(snapshot && snapshot.groupBy === 'flat')
        } catch (error) {
          return false
        }
      }

      /**
       * Every group key the browser can hold: the ungrouped bucket, every registered
       * workspace, previously recorded expansion keys and workspace rows already drawn.
       * One call expands or collapses all of them, including nested Workspace-tree groups.
       */
      function setAllGroups(expanded) {
        const store = workspaceView()
        if (store === null) return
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
          const snapshot = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null
          if (snapshot && Array.isArray(snapshot.items)) {
            for (const item of snapshot.items) {
              if (item !== null && typeof item === 'object') add(item.workspaceId)
            }
          }
        } catch (error) { /* the workspace service is optional for this additive control */ }
        try {
          const snapshot = store.getSnapshot()
          if (snapshot && snapshot.groupExpansion && typeof snapshot.groupExpansion === 'object') {
            for (const key of Object.keys(snapshot.groupExpansion)) add(key)
          }
        } catch (error) { /* ignore */ }
        try {
          const rows = doc.querySelectorAll('[data-row-key^="workspace:"]')
          for (let index = 0; index < rows.length; index += 1) {
            const raw = rows[index].getAttribute('data-row-key')
            if (typeof raw === 'string' && raw.indexOf('workspace:') === 0) add(raw.slice('workspace:'.length))
          }
        } catch (error) { /* ignore */ }
        for (const key of keys) {
          try {
            store.actions.setGroupExpanded(key, expanded)
          } catch (error) { /* one bad action must not leave the rest unset */ }
        }
      }

      function ensureTip() {
        if (tip !== null) return tip
        tip = doc.createElement('div')
        tip.id = 'dsh-cleanup-sidebar-tooltip'
        tip.className = 'dsh-cleanup-sidebar-tooltip'
        tip.setAttribute('role', 'tooltip')
        tip.hidden = true
        doc.body.appendChild(tip)
        return tip
      }

      function clearTipTimer() {
        if (tipTimer !== null) {
          clearTimeout(tipTimer)
          tipTimer = null
        }
        tipTimerButton = null
      }

      function hideTip() {
        clearTipTimer()
        if (tipButton !== null) {
          tipButton.removeAttribute('aria-describedby')
          tipButton = null
        }
        if (tip !== null) {
          tip.hidden = true
          tip.style.visibility = ''
        }
      }

      function showTip(button) {
        if (disposed || !button || button.isConnected !== true) return
        clearTipTimer()
        if (typeof button.closest === 'function' && button.closest('[class*="headerActionsHidden"]') !== null) return
        const label = button.getAttribute('aria-label') || ''
        if (label === '') return
        const bubble = ensureTip()
        bubble.textContent = label
        bubble.hidden = false
        bubble.style.visibility = 'hidden'
        const rect = button.getBoundingClientRect()
        const bubbleRect = bubble.getBoundingClientRect()
        const margin = 8
        const viewportWidth = win && typeof win.innerWidth === 'number' ? win.innerWidth : 0
        const viewportHeight = win && typeof win.innerHeight === 'number' ? win.innerHeight : 0
        let left = rect.left + rect.width / 2 - bubbleRect.width / 2
        if (viewportWidth > 0) left = Math.max(margin, Math.min(left, viewportWidth - bubbleRect.width - margin))
        let top = rect.bottom + 8
        if (viewportHeight > 0 && top + bubbleRect.height > viewportHeight - margin) {
          top = rect.top - bubbleRect.height - 8
        }
        bubble.style.left = Math.round(left) + 'px'
        bubble.style.top = Math.round(top) + 'px'
        bubble.style.visibility = 'visible'
        if (tipButton !== null && tipButton !== button) tipButton.removeAttribute('aria-describedby')
        tipButton = button
        button.setAttribute('aria-describedby', bubble.id)
      }

      function scheduleTip(button) {
        if (disposed || !button || button.isConnected !== true) return
        if (tipButton !== null && tipButton !== button) hideTip()
        clearTipTimer()
        tipTimerButton = button
        tipTimer = setTimeout(function () {
          tipTimer = null
          tipTimerButton = null
          if (!disposed) showTip(button)
        }, TIP_DELAY_MS)
      }

      function cancelTip(button) {
        if (tipTimerButton === button) clearTipTimer()
        if (tipButton === button) hideTip()
      }

      /** Paint the single toggle as its current state: expand all when none is open, else collapse all. */
      function applyButtonKind(button, kind) {
        button.className = 'dsh-cleanup-sidebar-action dsh-cleanup-sidebar-action-' + kind
        button.setAttribute(ACTION_ATTR, kind === 'expand' ? 'expand-all' : 'collapse-all')
        button.setAttribute('aria-label', labelFor(kind))
        while (button.firstChild) button.removeChild(button.firstChild)
        button.appendChild(createIcon(kind))
        if (tipButton === button && tip !== null) tip.textContent = labelFor(kind)
      }

      function createButton(kind) {
        const button = doc.createElement('button')
        button.type = 'button'
        button.addEventListener('click', function () {
          hideTip()
          setAllGroups(button.getAttribute(ACTION_ATTR) === 'expand-all')
        })
        button.addEventListener('mouseenter', function () { scheduleTip(button) })
        button.addEventListener('mouseleave', function () { cancelTip(button) })
        button.addEventListener('focus', function () {
          let keyboardFocus = true
          try {
            if (typeof button.matches === 'function') keyboardFocus = button.matches(':focus-visible')
          } catch (error) {
            keyboardFocus = true
          }
          if (keyboardFocus) showTip(button)
        })
        button.addEventListener('blur', function () { cancelTip(button) })
        button.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') hideTip()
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
          cancelTip(record.button)
        }
        if (tipButton !== null && container.contains(tipButton)) cancelTip(tipButton)
        if (tipTimerButton !== null && container.contains(tipTimerButton)) clearTipTimer()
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
        const store = workspaceView()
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
          // Expanding the inline search hides the native action cluster with a class; a visible
          // tooltip anchored there must not outlive its button's visibility.
          if (
            typeof container.className === 'string'
            && container.className.indexOf('headerActionsHidden') !== -1
            && tipButton !== null
            && container.contains(tipButton)
          ) {
            hideTip()
          }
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
      if (ctx.locale && typeof ctx.locale.subscribe === 'function') {
        try {
          localeUnsubscribe = ctx.locale.subscribe(refreshLabels)
        } catch (error) {
          localeUnsubscribe = null
        }
      }
      if (win) {
        win.addEventListener('scroll', hideTip, true)
        win.addEventListener('resize', hideTip)
        viewportListenersAttached = true
      }
      refresh()

      return function disposeWorkspaceHeaderControls() {
        if (disposed) return
        disposed = true
        if (observer !== null) {
          try { observer.disconnect() } catch (error) { /* ignore */ }
          observer = null
        }
        if (viewUnsubscribe !== null) {
          try { viewUnsubscribe() } catch (error) { /* ignore */ }
          viewUnsubscribe = null
        }
        if (localeUnsubscribe !== null) {
          try { localeUnsubscribe() } catch (error) { /* ignore */ }
          localeUnsubscribe = null
        }
        hideTip()
        for (const container of Array.from(records.keys())) removeControls(container)
        records.clear()
        if (tip !== null && tip.parentNode) tip.parentNode.removeChild(tip)
        tip = null
        if (win && viewportListenersAttached) {
          win.removeEventListener('scroll', hideTip, true)
          win.removeEventListener('resize', hideTip)
          viewportListenersAttached = false
        }
        view = null
        viewHandle = null
      }
    }

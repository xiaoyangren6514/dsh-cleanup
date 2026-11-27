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


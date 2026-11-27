    // --------------------------------------------------------- tiny utilities

    /** Minimal immutable store for React.useSyncExternalStore. */
    function createStore(initial) {
      let snapshot = initial
      const listeners = new Set()
      return {
        getSnapshot: function () { return snapshot },
        subscribe: function (listener) {
          listeners.add(listener)
          return function () { listeners.delete(listener) }
        },
        setState: function (patch) {
          const next = typeof patch === 'function' ? patch(snapshot) : Object.assign({}, snapshot, patch)
          if (next === snapshot) return
          snapshot = next
          Array.from(listeners).forEach(function (listener) {
            try { listener() } catch (error) { /* a broken subscriber must not break the store */ }
          })
        },
      }
    }

    /**
     * Stable inert store used only when the framework injects no `api` props into
     * a component (defensive: the registrations below always inject it). Keeping a
     * stable snapshot also satisfies useSyncExternalStore's identity contract.
     */
    const FALLBACK_DIALOG_STORE = (function () {
      const snapshot = initialDialogState()
      return {
        getSnapshot: function () { return snapshot },
        subscribe: function () { return function () { } },
      }
    })()

    const FALLBACK_PAGE_STORE = (function () {
      const snapshot = initialPageState()
      return {
        getSnapshot: function () { return snapshot },
        subscribe: function () { return function () { } },
        loadInventory: function () { return Promise.resolve() },
        dispose: function () { },
      }
    })()

    /** Stable inert catalog used when `api` is not injected (registration always injects it). */
    const FALLBACK_CATALOG = {
      getSnapshot: function () { return null },
      subscribe: function () { return function () { } },
    }


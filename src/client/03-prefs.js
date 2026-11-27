    /** Read a plugin-owned boolean preference; a blocked or broken localStorage keeps the default. */
    function readBooleanPreference(key, fallback) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return fallback
        const raw = localStorage.getItem(key)
        if (raw === 'true') return true
        if (raw === 'false') return false
        return fallback
      } catch (error) {
        return fallback
      }
    }

    /** Persist a plugin-owned boolean preference; never throws (private mode may refuse writes). */
    function writeBooleanPreference(key, value) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        localStorage.setItem(key, value === true ? 'true' : 'false')
      } catch (error) {
        /* a blocked storage is not an error the page can act on */
      }
    }

    /**
     * Restore the page layout (`tab/sort/filter/limit`) from `PAGE_PREFS_STORAGE_KEY` (0.6.3 G).
     *
     * Every field is validated on its own: a corrupted blob, an unknown enum value or a nonsense
     * limit simply keeps the page default for that field instead of failing the whole restore.
     * Selection, search text and settings drafts are deliberately never persisted.
     * @returns {object} a partial page-state patch (possibly empty).
     */
    function readPagePrefs() {
      let raw = null
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return {}
        raw = localStorage.getItem(PAGE_PREFS_STORAGE_KEY)
      } catch (error) {
        return {}
      }
      if (typeof raw !== 'string' || raw === '') return {}
      let parsed = null
      try { parsed = JSON.parse(raw) } catch (error) { return {} }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const prefs = {}
      if (PAGE_PREFS_TABS.indexOf(parsed.tab) !== -1) prefs.tab = parsed.tab
      if (PAGE_PREFS_SORTS.indexOf(parsed.sessionSort) !== -1) prefs.sessionSort = parsed.sessionSort
      if (PAGE_PREFS_FILTERS.indexOf(parsed.sessionFilter) !== -1) prefs.sessionFilter = parsed.sessionFilter
      if (typeof parsed.sessionWorkspace === 'string' && parsed.sessionWorkspace.length <= PAGE_PREFS_WORKSPACE_MAX) {
        prefs.sessionWorkspace = parsed.sessionWorkspace
      }
      if (typeof parsed.sessionLimit === 'number' && isFinite(parsed.sessionLimit)) {
        const limit = Math.floor(parsed.sessionLimit)
        if (limit >= 1 && limit <= PAGE_PREFS_LIMIT_MAX) prefs.sessionLimit = limit
      }
      return prefs
    }

    /** Persist the page layout; guarded like every other plugin-owned localStorage access. */
    function writePagePrefs(state) {
      if (!state || typeof state !== 'object') return
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        const limit = typeof state.sessionLimit === 'number' && isFinite(state.sessionLimit)
          ? Math.max(1, Math.min(Math.floor(state.sessionLimit), PAGE_PREFS_LIMIT_MAX))
          : SESSION_PAGE_SIZE
        localStorage.setItem(PAGE_PREFS_STORAGE_KEY, JSON.stringify({
          tab: state.tab,
          sessionSort: state.sessionSort,
          sessionFilter: state.sessionFilter,
          sessionWorkspace: state.sessionWorkspace,
          sessionLimit: limit,
        }))
      } catch (error) {
        /* a blocked storage is not an error the page can act on */
      }
    }


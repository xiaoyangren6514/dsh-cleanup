    /**
     * Per-request-family lifetime bookkeeping for the settings page: one abortable
     * controller per family, a monotonic token so a superseded response is dropped,
     * and one dispose that cancels everything. This replaces the hand-written
     * `begin`/`release`/`seq` boilerplate each loader used to carry.
     * @returns {{ begin: Function, stale: Function, end: Function, dispose: Function }}
     */
    function createRequestTracker() {
      const controllers = {}
      const sequences = {}
      return {
        /** Start (and abort the previous) request for one family. */
        begin: function (family) {
          const key = typeof family === 'string' && family !== '' ? family : 'default'
          const previous = controllers[key]
          if (previous) { try { previous.abort() } catch (error) { /* ignore */ } }
          const controller = new AbortController()
          controllers[key] = controller
          sequences[key] = (sequences[key] || 0) + 1
          return { key: key, controller: controller, seq: sequences[key] }
        },
        /** True when a newer request has since started (the response must be ignored). */
        stale: function (handle) {
          return !handle || controllers[handle.key] !== handle.controller || sequences[handle.key] !== handle.seq
        },
        /** Release the controller slot if this handle is still the current one. */
        end: function (handle) {
          if (!handle) return
          if (controllers[handle.key] === handle.controller) controllers[handle.key] = null
        },
        /** Abort and invalidate every family (page unmount). */
        dispose: function () {
          const keys = Object.keys(controllers)
          for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i]
            sequences[key] = (sequences[key] || 0) + 1
            const controller = controllers[key]
            delete controllers[key]
            if (controller) { try { controller.abort() } catch (error) { /* ignore */ } }
          }
        },
      }
    }

    /**
     * Settings-page store factory, one per mounted page (SPEC §10): inventory, measurement,
     * trash, deferred queue, retained list, cleanup settings and audit. Fetch lifetimes use
     * `createRequestTracker`; the store itself is plain immutable state.
     * @param {{ t: Function, notifyMutation: Function }} deps - wiring.
     * @returns {object} page store handle.
     */
    function createPageStore(deps) {
      const t = deps.t
      const notifyMutation = deps.notifyMutation
      // Shared, page-independent capability facts: the review dialog (which can open from a
      // context menu without this page) reads the same snapshot when it opens.
      const capabilities = deps.capabilities && typeof deps.capabilities === 'object'
        ? deps.capabilities
        : { usage: false, projectionCache: false, openPath: false }
      const catalogApi = deps.catalog && typeof deps.catalog.getSnapshot === 'function' ? deps.catalog : null
      const scheduleRestoreRefresh = typeof deps.scheduleRestoreRefresh === 'function' ? deps.scheduleRestoreRefresh : null
      // 0.6.3 G: a reopened settings page returns to the last tab/sort/filter/limit; each stored
      // field is validated independently (see readPagePrefs).
      const pageStore = createStore(Object.assign(initialPageState(), readPagePrefs()))
      // One tracker for every request family (inventory/trash/deferred/settings/...):
      // it owns the AbortController per family and drops superseded responses by token.
      const requests = createRequestTracker()
      let actionNoticeSeq = 0
      let deferredNoticeSeq = 0
      let retainedNoticeSeq = 0
      let deferredFocusSeq = 0
      let retainedFocusSeq = 0
      let disposed = false
      let lastDeferredAction = null
      let lastRetainedAction = null
      // The retry closure remembers the operation AND the re-entry point,
      // so `retryAction` re-runs through `runAction` (busy flag, abort handle,
      // one in-flight request, reload on success) instead of a bare fetch.
      let lastAction = null
      let trashQueryTimer = null
      // Session usage (SPEC §10 "Usage (0.6.0)"): ids waiting for a chunk, one in-flight request
      // at a time, plus the ids of the last failed chunk so the retry re-asks exactly those.
      let usageQueue = []
      let usageQueued = Object.create(null)
      let usageRequesting = false
      let usageFailedIds = []
      // Bumped whenever an in-flight usage walk is abandoned, so the aborted request can never
      // clear the flags of the request that replaced it (one in-flight request at a time).
      let usageGeneration = 0
      let lastOpenTarget = null
      let failedMeasure = null

      /** Drop a measurement only when its target is gone from the inventory. */
      function pruneMeasured(previous, alive) {
        const next = {}
        if (previous && typeof previous === 'object') {
          const keys = Object.keys(previous)
          for (let i = 0; i < keys.length; i += 1) {
            if (alive[keys[i]] === true) next[keys[i]] = previous[keys[i]]
          }
        }
        return next
      }

      /**
       * Abandon the usage walk (SPEC §10: abortable on unmount/refresh). The rows stay cached; the
       * reload that follows re-enqueues whatever the visible page still needs.
       */
      function abortUsageWalk() {
        usageGeneration += 1
        const handle = requests.begin('usage')
        requests.end(handle)
        usageQueue = []
        usageQueued = Object.create(null)
        usageRequesting = false
        if (pageStore.getSnapshot().usageLoading === true) pageStore.setState({ usageLoading: false })
      }

      function loadInventory() {
        // A refresh starts a new world: an in-flight usage fold may predate a changed log, so the
        // walk is abandoned and rebuilt against the fresh signatures after the inventory lands.
        abortUsageWalk()
        const handle = requests.begin('inventory')
        const controller = handle.controller
        pageStore.setState({ inventoryLoading: true, inventoryError: null })
        return request(ROUTE.inventory, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            pageStore.setState({ inventoryLoading: false, inventoryError: toApiError(envelope) })
            loadRestoredTabAfterInventoryFailure()
            return
          }
          const inventory = normalizeInventory(envelope)
          // The review dialog reads the shared capability snapshot when it opens; refresh it here
          // so a settings-page review knows whether the Host can open folders (SPEC §3).
          capabilities.usage = inventory.capabilities.usage
          capabilities.projectionCache = inventory.capabilities.projectionCache
          capabilities.openPath = inventory.capabilities.openPath
          if (trashNeedsSettings(trashOf(inventory))) ensureSettingsLoaded()
          pageStore.setState(function (current) {
            const workspaceIds = {}
            for (let i = 0; i < inventory.workspaces.length; i += 1) workspaceIds[inventory.workspaces[i].id] = true
            // A persisted workspace filter can name a workspace this profile no longer has (deleted
            // elsewhere, different profile, stale localStorage). Falling back to "all workspaces" is
            // better than a select whose value matches no option and a list that can only be empty.
            const workspaceFilterValid = current.sessionWorkspace === SESSION_WORKSPACE_ANY
              || current.sessionWorkspace === SESSION_WORKSPACE_UNGROUPED
              || workspaceIds[current.sessionWorkspace] === true
            const sessionIds = {}
            for (let i = 0; i < inventory.sessions.length; i += 1) sessionIds[inventory.sessions[i].id] = true
            const measured = current.measured || {}
            // F8: a queue that emptied elsewhere must not leave an armed "cancel all"
            // behind — it would let one later click cancel a newly queued batch.
            const deferredCount = inventory.deferred && typeof inventory.deferred.count === 'number'
              ? inventory.deferred.count
              : 0
            const deferredConfirm = deferredCount === 0 ? null : current.deferredConfirm
            // A suggested-purge arm only makes sense while the capacity warning exists.
            const capacityWarning = !!(inventory.trash && inventory.trash.overCapacity)
            const confirmPurge = current.confirmPurge === 'suggest' && !capacityWarning ? null : current.confirmPurge
            // SPEC §10 "Usage": a cached fold is discarded for a Session whose `eventCount`/
            // `sizeBytes` changed (the Host re-folds on the same key, §5.11); a vanished Session
            // drops its row entirely.
            const usage = {}
            const usageSignatures = {}
            const usageFailed = {}
            const rawUsage = current.usage && typeof current.usage === 'object' ? current.usage : {}
            const rawSignatures = current.usageSignatures && typeof current.usageSignatures === 'object' ? current.usageSignatures : {}
            const rawFailedUsage = current.usageFailed && typeof current.usageFailed === 'object' ? current.usageFailed : {}
            for (let i = 0; i < inventory.sessions.length; i += 1) {
              const session = inventory.sessions[i]
              if (!session || typeof session.id !== 'string') continue
              const signature = usageSignatureOf(session) || 'unknown'
              usageSignatures[session.id] = signature
              if (rawSignatures[session.id] === signature && rawUsage[session.id] !== undefined) {
                usage[session.id] = rawUsage[session.id]
              }
              if (rawSignatures[session.id] === signature && rawFailedUsage[session.id] !== undefined) {
                usageFailed[session.id] = rawFailedUsage[session.id]
              }
            }
            return Object.assign({}, current, {
              inventoryLoading: false,
              inventoryError: null,
              inventory: inventory,
              confirmPurge: confirmPurge,
              confirmPurgeAt: confirmPurge === current.confirmPurge ? current.confirmPurgeAt : 0,
              measured: {
                workspaces: pruneMeasured(measured.workspaces, workspaceIds),
                sessions: pruneMeasured(measured.sessions, sessionIds),
              },
              selected: current.selected.filter(function (id) { return workspaceIds[id] === true }),
              selectedSessions: current.selectedSessions.filter(function (id) { return sessionIds[id] === true }),
              // A pruned list can no longer be at the cap; never leave a stale "selection is full"
              // warning behind after the inventory shrank under it.
              selectionNotice: current.selectionNotice === true && (
                current.selected.filter(function (id) { return workspaceIds[id] === true }).length >= MAX_PLAN_TARGETS
                || current.selectedSessions.filter(function (id) { return sessionIds[id] === true }).length >= MAX_PLAN_TARGETS
              ),
              deferredConfirm: deferredConfirm,
              deferredConfirmAt: deferredConfirm === current.deferredConfirm ? current.deferredConfirmAt : 0,
              usageAvailable: inventory.capabilities.usage ? current.usageAvailable : null,
              usageError: inventory.capabilities.usage ? current.usageError : null,
              sessionSort: !inventory.capabilities.usage && current.sessionSort === 'usage'
                ? 'newest'
                : current.sessionSort,
              sessionWorkspace: workspaceFilterValid ? current.sessionWorkspace : SESSION_WORKSPACE_ANY,
              usage: usage,
              usageSignatures: usageSignatures,
              usageFailed: usageFailed,
            })
          })
          // Do not leave a stale value in the persisted layout after the fallback above: the next
          // mount must not restore it again.
          writePagePrefs(pageStore.getSnapshot())
          // A restored tab (0.6.3 G) has to load its own data: the setters do that on a user click,
          // but the page can mount directly into Trash or Settings from `pagePrefs`.
          const activeTab = pageStore.getSnapshot()
          if (activeTab.tab === 'trash' && activeTab.trashLoaded !== true && activeTab.trashLoading !== true) {
            loadTrash()
          } else if (activeTab.tab === 'settings') {
            ensureSettingsLoaded()
          }
          // While usage is on, keep the visible rows fresh against the new inventory; the fold
          // cache above already dropped the rows whose signature changed.
          const snapshot = pageStore.getSnapshot()
          if (snapshot.usageEnabled === true && snapshot.inventory && snapshot.inventory.capabilities.usage === true) {
            const visible = visibleSessionRows(snapshot, catalogApi ? catalogApi.getSnapshot() : null)
            enqueueUsageFor(visible.map(function (session) { return session.id }))
          }
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({ inventoryLoading: false, inventoryError: { transport: 'network' } })
          loadRestoredTabAfterInventoryFailure()
        })
      }

      /**
       * A tab restored from pagePrefs still needs its own data even when the inventory request
       * failed; otherwise it would sit on an endless skeleton with no reason shown. Both inventory
       * failure shapes (`{ok:false}` and a network throw) call this.
       */
      function loadRestoredTabAfterInventoryFailure() {
        const snapshot = pageStore.getSnapshot()
        if (snapshot.tab === 'trash' && snapshot.trashLoaded !== true && snapshot.trashLoading !== true) {
          loadTrash()
        } else if (snapshot.tab === 'settings') {
          ensureSettingsLoaded()
        }
      }

      /**
       * A failed list reload cannot validate the entries behind a pending confirmation. Drop every
       * armed purge state (including an in-flight empty-trash preview) instead of leaving a stale
       * confirmation on screen or behind the error banner.
       */
      function failTrashLoad(error) {
        setConfirmPurge(null)
        pageStore.setState({ trashLoading: false, trashError: error })
      }

      function loadTrash() {
        if (trashQueryTimer !== null) {
          clearTimeout(trashQueryTimer)
          trashQueryTimer = null
        }
        const handle = requests.begin('trash')
        const controller = handle.controller
        const state = pageStore.getSnapshot()
        const query = { offset: state.trashOffset, limit: TRASH_PAGE_SIZE, sort: state.trashSort, query: state.trashQuery.trim() }
        pageStore.setState({ trashLoading: true, trashError: null })
        return request(ROUTE.trashList, query, controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            failTrashLoad(toApiError(envelope))
            return
          }
          const trash = normalizeTrash(envelope)
          const total = trash.totals.entries
          if (query.offset > 0 && trash.entries.length === 0 && Number.isSafeInteger(total) && total <= query.offset) {
            pageStore.setState({ trashOffset: Math.floor(Math.max(0, total - 1) / TRASH_PAGE_SIZE) * TRASH_PAGE_SIZE })
            return loadTrash()
          }
          pageStore.setState(function (current) {
            // If the armed entry disappeared (restored elsewhere / refreshed
            // away), disarm instead of leaving an invisible pending confirmation.
            let confirmPurge = current.confirmPurge
            if (confirmPurge !== null && !['all', 'suggest', 'retry'].includes(confirmPurge)) {
              const entries = Array.isArray(trash.entries) ? trash.entries : []
              let found = false
              for (let i = 0; i < entries.length; i += 1) {
                if (String(entries[i].id) === String(confirmPurge)) { found = true; break }
              }
              if (!found) confirmPurge = null
            }
            return Object.assign({}, current, {
              trashLoading: false,
              trashError: null,
              trashLoaded: true,
              trash: trash,
              confirmPurge: confirmPurge,
              confirmPurgeAt: confirmPurge === current.confirmPurge ? current.confirmPurgeAt : 0,
            })
          })
          const inventoryTrash = trashOf(pageStore.getSnapshot().inventory)
          if (trashNeedsSettings(inventoryTrash)) ensureSettingsLoaded()
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          failTrashLoad({ transport: 'network' })
        })
      }

      function resetTrashScope() {
        setConfirmPurge(null)
        lastAction = null
        pageStore.setState({ actionError: null, actionNotice: null })
      }

      function setTrashQuery(value) {
        const query = String(value || '').slice(0, SESSION_SEARCH_MAX)
        const state = pageStore.getSnapshot()
        if (state.actionBusy || query === state.trashQuery) return
        resetTrashScope()
        requests.end(requests.begin('trash'))
        pageStore.setState({ trashQuery: query, trashOffset: 0, trashLoading: true, trashError: null })
        if (trashQueryTimer !== null) clearTimeout(trashQueryTimer)
        trashQueryTimer = setTimeout(loadTrash, TRASH_QUERY_DEBOUNCE_MS)
      }

      function setTrashSort(sort) {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || !['newest', 'oldest', 'largest', 'title'].includes(sort) || state.trashSort === sort) return
        resetTrashScope()
        pageStore.setState({ trashSort: sort, trashOffset: 0 })
        return loadTrash()
      }

      function setTrashOffset(offset) {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading || !Number.isSafeInteger(offset) || offset < 0 || offset === state.trashOffset) return
        resetTrashScope()
        pageStore.setState({ trashOffset: offset })
        return loadTrash()
      }

      /** Load the queued-deletion entries (lazy: only when the notice is expanded). */
      function loadDeferred() {
        const handle = requests.begin('deferred')
        const controller = handle.controller
        pageStore.setState({ deferredLoading: true, deferredError: null })
        return request(ROUTE.deferredList, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            pageStore.setState({ deferredLoading: false, deferredError: toApiError(envelope) })
            return
          }
          const deferred = normalizeDeferredList(envelope)
          pageStore.setState(function (current) {
            // If the armed entry vanished (cancelled elsewhere / reloaded) or the
            // whole queue is gone, disarm; a stale arm must not cancel a new queue.
            let deferredConfirm = current.deferredConfirm
            if (deferredConfirm !== null && deferred.entries.length === 0) deferredConfirm = null
            if (deferredConfirm !== null && deferredConfirm !== 'all') {
              let found = false
              for (let i = 0; i < deferred.entries.length; i += 1) {
                if (deferred.entries[i].id === deferredConfirm) { found = true; break }
              }
              if (!found) deferredConfirm = null
            }
            // The retained arm dies with its entry (forgot elsewhere / reloaded away).
            let retainedConfirm = current.retainedConfirm
            if (retainedConfirm !== null && retainedConfirm !== undefined) {
              let retainedFound = false
              for (let i = 0; i < deferred.retained.length; i += 1) {
                if (deferred.retained[i].id === retainedConfirm.id) { retainedFound = true; break }
              }
              if (!retainedFound) retainedConfirm = null
            }
            return Object.assign({}, current, {
              deferredLoading: false,
              deferredError: null,
              deferredLoaded: true,
              deferred: deferred,
              deferredConfirm: deferredConfirm,
              deferredConfirmAt: deferredConfirm === current.deferredConfirm ? current.deferredConfirmAt : 0,
              retainedConfirm: retainedConfirm,
              retainedConfirmAt: retainedConfirm === current.retainedConfirm ? current.retainedConfirmAt : 0,
            })
          })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({ deferredLoading: false, deferredError: { transport: 'network' } })
        })
      }

      // ---- cleanup wizard (SPEC §4.9) ------------------------------------------
      let wizardDebounceTimer = null
      let wizardRequestKey = null
      let wizardNoticeSeq = 0
      let wizardFocusSeq = 0
      /**
       * One-click common rules (0.6.5). They are presets, not cumulative tweaks: applying one
       * resets the other candidate filters so the result is what the label promises.
       */
      const WIZARD_QUICK_RULES = {
        archivedInactive: { archived: 'only', inactiveForDays: '90' },
        largeUnpinned: { minBytesMb: '100', excludePinned: true },
      }

      function clearWizardDebounce() {
        if (wizardDebounceTimer !== null) {
          clearTimeout(wizardDebounceTimer)
          wizardDebounceTimer = null
        }
      }

      function abortWizardPreview() {
        wizardRequestKey = null
        const handle = requests.begin('candidates')
        requests.end(handle)
      }

      /**
       * A rule or page change must never leave the previous page confirmable: drop the rows and the
       * page-scoped selection at once, before the debounce elapses or a slow request answers.
       */
      function invalidateWizardPreview() {
        clearWizardDebounce()
        abortWizardPreview()
        pageStore.setState(function (current) {
          return Object.assign({}, current, {
            wizardPreview: Object.assign(initialWizardPreview(), { status: 'loading' }),
            wizardSelected: [],
          })
        })
      }

      /** Open the inline wizard with fresh rules; the first preview is immediate. */
      function openWizard() {
        clearWizardDebounce()
        abortWizardPreview()
        wizardFocusSeq += 1
        const { sessionWorkspace, sessionFilter } = pageStore.getSnapshot()
        const filters = defaultWizardFilters()
        if (sessionWorkspace !== SESSION_WORKSPACE_UNGROUPED) filters.workspaceId = sessionWorkspace
        if (sessionFilter === 'active') filters.archived = 'exclude'
        if (sessionFilter === 'archived') filters.archived = 'only'
        pageStore.setState({
          wizardOpen: true,
          wizardFilters: filters,
          wizardSort: 'oldest',
          wizardOffset: 0,
          wizardSelected: [],
          wizardPreview: initialWizardPreview(),
          wizardNotice: null,
          wizardFocusRequest: { seq: wizardFocusSeq, target: 'panel' },
        })
        scheduleWizardPreview(0)
        return Promise.resolve()
      }

      function closeWizard() {
        clearWizardDebounce()
        abortWizardPreview()
        wizardFocusSeq += 1
        pageStore.setState({
          wizardOpen: false,
          wizardOffset: 0,
          wizardSelected: [],
          wizardPreview: initialWizardPreview(),
          wizardNotice: null,
          wizardFocusRequest: { seq: wizardFocusSeq, target: 'toggle' },
        })
        return Promise.resolve()
      }

      function clearWizardFocusRequest() {
        if (pageStore.getSnapshot().wizardFocusRequest === null) return
        pageStore.setState({ wizardFocusRequest: null })
      }

      function setWizardFilter(field, value) {
        const state = pageStore.getSnapshot()
        if (!state.wizardFilters || !Object.prototype.hasOwnProperty.call(state.wizardFilters, field)) return
        if (state.wizardFilters[field] === value) return Promise.resolve()
        pageStore.setState(function (current) {
          const filters = Object.assign({}, current.wizardFilters)
          filters[field] = value
          // Any rule change starts a new result set at its first page.
          return Object.assign({}, current, { wizardFilters: filters, wizardOffset: 0, wizardNotice: null })
        })
        invalidateWizardPreview()
        scheduleWizardPreview()
        return Promise.resolve()
      }

      function setWizardSort(sort) {
        if (sort !== 'oldest' && sort !== 'largest') return
        if (pageStore.getSnapshot().wizardSort === sort) return
        pageStore.setState({ wizardSort: sort, wizardOffset: 0, wizardNotice: null })
        invalidateWizardPreview()
        scheduleWizardPreview()
        return Promise.resolve()
      }

      /** Apply one of the common rules as a complete preset. */
      function applyWizardQuickRule(rule) {
        const patch = WIZARD_QUICK_RULES[rule]
        if (!patch) return Promise.resolve()
        pageStore.setState(function (current) {
          return Object.assign({}, current, {
            wizardFilters: Object.assign(defaultWizardFilters(), patch, { workspaceId: current.wizardFilters.workspaceId }),
            wizardOffset: 0,
            wizardNotice: null,
          })
        })
        invalidateWizardPreview()
        scheduleWizardPreview()
        return Promise.resolve()
      }

      /** Fetch one page of the current result set; a page change is immediate, not debounced. */
      function setWizardPage(offset) {
        const state = pageStore.getSnapshot()
        if (state.wizardOpen !== true) return Promise.resolve()
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return Promise.resolve()
        if (offset === (typeof state.wizardOffset === 'number' ? state.wizardOffset : 0)) return Promise.resolve()
        pageStore.setState({ wizardOffset: offset, wizardNotice: null })
        invalidateWizardPreview()
        scheduleWizardPreview(0)
        return Promise.resolve()
      }

      function scheduleWizardPreview(delay) {
        clearWizardDebounce()
        const wait = typeof delay === 'number' ? delay : WIZARD_DEBOUNCE_MS
        wizardDebounceTimer = setTimeout(function () {
          wizardDebounceTimer = null
          runWizardPreview()
        }, wait)
      }

      /** Ask the Host for candidate rows; abortable, deduped and debounced. */
      function runWizardPreview() {
        if (disposed) return Promise.resolve()
        const state = pageStore.getSnapshot()
        if (state.wizardOpen !== true) return Promise.resolve()
        const requestedOffset = typeof state.wizardOffset === 'number' && Number.isSafeInteger(state.wizardOffset) && state.wizardOffset > 0
          ? state.wizardOffset
          : 0
        const validation = validateWizardForm(t, state.wizardFilters, state.wizardSort, state.inventory, requestedOffset)
        if (validation.ok !== true) {
          wizardRequestKey = null
          pageStore.setState({
            wizardPreview: Object.assign(initialWizardPreview(), {
              status: 'error',
              fieldErrors: validation.fieldErrors,
            }),
            wizardSelected: [],
          })
          return Promise.resolve()
        }
        const key = JSON.stringify(validation.request)
        const preview = state.wizardPreview
        if (key === wizardRequestKey && (preview.status === 'loading' || preview.status === 'ready')) return Promise.resolve()
        wizardRequestKey = key
        const handle = requests.begin('candidates')
        pageStore.setState(function (current) {
          return Object.assign({}, current, {
            wizardPreview: Object.assign({}, current.wizardPreview, { status: 'loading', error: null, fieldErrors: {} }),
          })
        })
        return request(ROUTE.candidates, validation.request, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport) {
            pageStore.setState({
              wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: { transport: envelope.transport } }),
              wizardSelected: [],
            })
            return
          }
          if (envelope.ok !== true) {
            const error = toApiError(envelope)
            const field = error.details && typeof error.details.field === 'string' && error.details.field !== ''
              ? error.details.field
              : null
            // The old validator reports unsupported filter names as `filters.<name>`. Keep the
            // user's selection intact and withhold review instead of rerunning a broader rule.
            if (error.code === 'BAD_REQUEST' && (field === 'filters.inactiveForDays' || field === 'filters.excludePinned')) {
              error.code = 'RULE_FILTERS_UNAVAILABLE'
            }
            if (error.code === 'BAD_REQUEST' && field !== null) {
              const formField = field === 'minBytes' ? 'minBytesMb' : field
              const fieldErrors = {}
              fieldErrors[formField] = settingsFieldError(t, error, field, wizardFieldLabel(t, field))
              pageStore.setState({
                wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: error, fieldErrors: fieldErrors }),
                wizardSelected: [],
              })
              return
            }
            pageStore.setState({
              wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: error }),
              wizardSelected: [],
            })
            return
          }
          const normalized = normalizeCandidates(envelope)
          wizardNoticeSeq += 1
          pageStore.setState({
            wizardPreview: {
              status: 'ready',
              candidates: normalized.candidates,
              total: normalized.total,
              // Older Hosts echo neither offset nor nextOffset; keep the requested page number.
              offset: normalized.offset === null ? requestedOffset : normalized.offset,
              nextOffset: normalized.nextOffset,
              totalComplete: normalized.totalComplete,
              truncated: normalized.truncated,
              totals: normalized.totals,
              activity: normalized.activity,
              filters: normalized.filters,
              sort: normalized.sort,
              error: null,
              fieldErrors: {},
            },
            wizardSelected: wizardDefaultSelection(normalized.candidates),
            wizardNotice: { seq: wizardNoticeSeq, kind: 'preview', count: normalized.total },
          })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({
            wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: { transport: 'network' } }),
            wizardSelected: [],
          })
        })
      }

      function retryWizardPreview() {
        clearWizardDebounce()
        wizardRequestKey = null
        return runWizardPreview()
      }

      function toggleWizardCandidate(sessionId) {
        const state = pageStore.getSnapshot()
        if (state.wizardOpen !== true || typeof sessionId !== 'string' || sessionId === '') return
        if (!state.wizardPreview || state.wizardPreview.status !== 'ready') return
        const rows = Array.isArray(state.wizardPreview.candidates) ? state.wizardPreview.candidates : []
        let row = null
        for (let i = 0; i < rows.length; i += 1) {
          if (rows[i] && rows[i].id === sessionId) { row = rows[i]; break }
        }
        if (row === null || row.deletable !== true) return
        const selected = state.wizardSelected.slice()
        const index = selected.indexOf(sessionId)
        if (index >= 0) {
          selected.splice(index, 1)
        } else {
          if (selected.length >= WIZARD_TARGET_MAX) {
            wizardNoticeSeq += 1
            pageStore.setState({ wizardNotice: { seq: wizardNoticeSeq, kind: 'cap', count: WIZARD_TARGET_MAX } })
            return
          }
          selected.push(sessionId)
        }
        pageStore.setState({ wizardSelected: selected })
      }

      function selectAllWizardCandidates() {
        const state = pageStore.getSnapshot()
        if (!state.wizardPreview || state.wizardPreview.status !== 'ready') return
        pageStore.setState({ wizardSelected: wizardDefaultSelection(state.wizardPreview.candidates) })
      }

      function clearWizardSelection() {
        pageStore.setState({ wizardSelected: [] })
      }

      /** Choice → plan targets, in the preview's list order (never a direct delete). */
      function wizardTargets() {
        const state = pageStore.getSnapshot()
        const preview = state.wizardPreview
        if (!preview || preview.status !== 'ready') return []
        const rows = Array.isArray(preview.candidates) ? preview.candidates : []
        const selected = state.wizardSelected
        const chosen = {}
        for (let i = 0; i < selected.length; i += 1) chosen[selected[i]] = true
        const targets = []
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]
          if (!row || chosen[row.id] !== true || row.deletable !== true) continue
          targets.push({ kind: 'session', id: row.id })
        }
        return targets
      }

      function toggleDeferredExpanded() {
        const state = pageStore.getSnapshot()
        const expanded = state.deferredExpanded !== true
        pageStore.setState({ deferredExpanded: expanded, deferredConfirm: null, deferredConfirmAt: 0 })
        if (expanded && state.deferredLoaded !== true && state.deferredLoading !== true) loadDeferred()
        return Promise.resolve()
      }

      function setDeferredConfirm(value) {
        const next = value === undefined ? null : value
        pageStore.setState({
          deferredConfirm: next,
          deferredConfirmAt: next === null ? 0 : Date.now(),
        })
      }

      function toggleDeferredLastRunExpanded() {
        pageStore.setState(function (current) {
          return Object.assign({}, current, { deferredLastRunExpanded: current.deferredLastRunExpanded !== true })
        })
        return Promise.resolve()
      }

      /** Focus handoff consumed by the mounted page after a successful cancel. */
      function clearDeferredFocusRequest() {
        if (pageStore.getSnapshot().deferredFocusRequest === null) return
        pageStore.setState({ deferredFocusRequest: null })
      }

      function runDeferredCancel(entryIds) {
        if (pageStore.getSnapshot().deferredActionBusy) return Promise.resolve()
        // Keep the original body so a retry of a failed cancel is identical.
        lastDeferredAction = { entryIds: entryIds }
        const handle = requests.begin('deferredAction')
        const controller = handle.controller
        pageStore.setState({
          deferredActionBusy: entryIds === null ? 'all' : entryIds[0],
          deferredActionError: null,
          deferredNotice: null,
        })
        const payload = entryIds === null ? { all: true } : { entryIds: entryIds }
        return request(ROUTE.deferredCancel, payload, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({ deferredActionBusy: null, deferredActionError: { transport: envelope.transport }, deferredConfirm: null, deferredConfirmAt: 0 })
            return
          }
          if (!envelope || envelope.ok !== true) {
            pageStore.setState({ deferredActionBusy: null, deferredActionError: toApiError(envelope || {}), deferredConfirm: null, deferredConfirmAt: 0 })
            return
          }
          const cancelled = typeof envelope.cancelled === 'number' && isFinite(envelope.cancelled) && envelope.cancelled > 0
            ? Math.floor(envelope.cancelled)
            : 0
          deferredNoticeSeq += 1
          // F4: the clicked control (or the whole banner) can unmount under focus.
          // Compute where focus should land from the queue size this action leaves:
          // the Show/Hide toggle while the banner survives with a non-empty queue,
          // otherwise the page heading (both are persistent page-level controls).
          const before = pageStore.getSnapshot()
          const knownEntries = before.deferred && Array.isArray(before.deferred.entries) && before.deferredLoaded === true
            ? before.deferred.entries.length
            : null
          const inventoryCount = before.inventory && before.inventory.deferred && typeof before.inventory.deferred.count === 'number'
            ? before.inventory.deferred.count
            : 0
          const previousCount = knownEntries !== null ? knownEntries : inventoryCount
          const remaining = Math.max(0, previousCount - cancelled)
          deferredFocusSeq += 1
          pageStore.setState({
            deferredActionBusy: null,
            deferredActionError: null,
            deferredConfirm: null,
            deferredConfirmAt: 0,
            deferredNotice: { seq: deferredNoticeSeq, cancelled: cancelled },
            deferredFocusRequest: { seq: deferredFocusSeq, target: remaining > 0 ? 'toggle' : 'heading' },
          })
          loadInventory()
          if (pageStore.getSnapshot().deferredLoaded === true) loadDeferred()
        }).catch(function (error) {
          requests.end(handle)
          if (isAbortError(error)) return
          pageStore.setState({ deferredActionBusy: null, deferredActionError: { transport: 'network' }, deferredConfirm: null, deferredConfirmAt: 0 })
        })
      }

      function requestDeferredCancel(entryId) {
        const state = pageStore.getSnapshot()
        if (state.deferredActionBusy) return Promise.resolve()
        if (state.deferredConfirm === entryId) {
          // Two-step confirmation: the second click of a double click cannot cancel.
          if (Date.now() - (state.deferredConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runDeferredCancel([entryId])
        }
        setDeferredConfirm(entryId)
        return Promise.resolve()
      }

      function requestDeferredCancelAll() {
        const state = pageStore.getSnapshot()
        if (state.deferredActionBusy) return Promise.resolve()
        if (state.deferredConfirm === 'all') {
          if (Date.now() - (state.deferredConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runDeferredCancel(null)
        }
        setDeferredConfirm('all')
        return Promise.resolve()
      }

      function retryDeferredAction() {
        const action = lastDeferredAction
        if (!action) return Promise.resolve()
        return runDeferredCancel(action.entryIds)
      }

      /** Load `settings.get` (effective values + defaults + persisted flag). */
      function loadSettings() {
        // A save and a reload are different request families: a background refresh must never abort
        // an in-flight save (which used to leave `settingsSaving` stuck true). A save in progress also
        // owns the form, so a reload skips instead of racing it.
        if (pageStore.getSnapshot().settingsSaving === true) return Promise.resolve()
        const handle = requests.begin('settings-load')
        const controller = handle.controller
        pageStore.setState({ settingsLoading: true, settingsError: null, settingsErrorSource: null })
        return request(ROUTE.settingsGet, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            pageStore.setState({
              settingsLoading: false,
              settingsLoaded: false,
              settingsError: toApiError(envelope),
              settingsErrorSource: 'load',
            })
            return
          }
          const normalized = normalizeSettings(envelope)
          pageStore.setState(function (current) {
            let dirty = false
            try {
              dirty = current.settingsForm !== null && current.settings !== null
                && settingsFormHasChanges(t, current.settingsForm, current.settings)
            } catch (error) { dirty = false }
            const next = {
              settingsLoading: false,
              settingsLoaded: true,
              settingsError: null,
              settingsErrorSource: null,
              settings: normalized.settings,
              settingsDefaults: normalized.defaults,
              settingsPersisted: normalized.persisted,
            }
            // A background refresh must not discard an unsaved draft: only a clean form is replaced.
            if (!dirty) {
              next.settingsForm = settingsFormFromValues(normalized.settings)
              next.settingsFieldErrors = {}
              next.settingsStatus = null
            }
            return Object.assign({}, current, next)
          })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({
            settingsLoading: false,
            settingsLoaded: false,
            settingsError: { transport: 'network' },
            settingsErrorSource: 'load',
          })
        })
      }

      /** Fetch the settings once, when the settings tab (or the retention banner) first needs them. */
      function ensureSettingsLoaded() {
        const state = pageStore.getSnapshot()
        if (state.settingsLoaded === true || state.settingsLoading === true) return Promise.resolve()
        return loadSettings()
      }

      /** One form field edit; clears that field's server error and any stale status line. */
      function setSettingsField(field, value) {
        const state = pageStore.getSnapshot()
        if (!state.settingsForm) return
        if (!Object.prototype.hasOwnProperty.call(state.settingsForm, field)) return
        pageStore.setState(function (current) {
          const form = Object.assign({}, current.settingsForm)
          form[field] = value
          const fieldErrors = Object.assign({}, current.settingsFieldErrors)
          delete fieldErrors[field]
          return Object.assign({}, current, {
            settingsForm: form,
            settingsFieldErrors: fieldErrors,
            settingsStatus: null,
            settingsError: null,
            settingsErrorSource: null,
          })
        })
      }

      function setSettingsBoolean(field, value) {
        if (SETTINGS_BOOLEAN_FIELDS.indexOf(field) === -1) return
        setSettingsField(field, value === true)
      }

      /** Validate client-side (SPEC §4.8), then persist only the changed fields. */
      function saveSettings() {
        const state = pageStore.getSnapshot()
        if (state.settingsSaving === true) return Promise.resolve()
        if (!state.settings || !state.settingsForm) return Promise.resolve()
        // P2-3 (0.7.0): a save owns the form from here on. Invalidate (and abort) any in-flight
        // background load now, so its older payload cannot overwrite the values this save writes
        // when that response settles later. `begin` bumps the load sequence and `end` releases its
        // controller slot; the superseded load sees `requests.stale(handle)` and drops its result.
        requests.end(requests.begin('settings-load'))
        const validated = validateSettingsForm(t, state.settingsForm, state.settings)
        if (Object.keys(validated.fieldErrors).length > 0) {
          pageStore.setState({ settingsLoading: false, settingsFieldErrors: validated.fieldErrors, settingsStatus: null, settingsError: null, settingsErrorSource: null })
          return Promise.resolve()
        }
        if (Object.keys(validated.patch).length === 0) {
          pageStore.setState({ settingsLoading: false, settingsFieldErrors: {}, settingsStatus: { kind: 'unchanged' } })
          return Promise.resolve()
        }
        const handle = requests.begin('settings-save')
        const controller = handle.controller
        pageStore.setState({
          settingsSaving: true,
          settingsLoading: false,
          settingsFieldErrors: {},
          settingsError: null,
          settingsErrorSource: null,
          settingsStatus: null,
        })
        return request(ROUTE.settingsSet, { patch: validated.patch }, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) {
            if (pageStore.getSnapshot().settingsSaving === true) pageStore.setState({ settingsSaving: false })
            return
          }
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({ settingsSaving: false, settingsError: { transport: envelope.transport }, settingsErrorSource: 'save' })
            return
          }
          if (!envelope || envelope.ok !== true) {
            const error = toApiError(envelope)
            const details = error.details
            const field = details && typeof details.field === 'string' && details.field !== '' ? details.field : null
            if (error.code === 'BAD_REQUEST' && field !== null) {
              const fieldErrors = {}
              fieldErrors[field] = settingsFieldError(t, error, field)
              pageStore.setState({ settingsSaving: false, settingsFieldErrors: fieldErrors, settingsError: null, settingsErrorSource: null })
              return
            }
            pageStore.setState({ settingsSaving: false, settingsError: error, settingsErrorSource: 'save' })
            return
          }
          const normalized = normalizeSettings(envelope)
          const nextSettings = Object.keys(normalized.settings).length > 0 ? normalized.settings : state.settings
          pageStore.setState(function (current) {
            return Object.assign({}, current, {
              settingsSaving: false,
              settingsError: null,
              settingsErrorSource: null,
              settings: nextSettings,
              settingsPersisted: normalized.persisted,
              settingsForm: settingsFormFromValues(nextSettings),
              settingsFieldErrors: {},
              settingsStatus: {
                kind: 'saved',
                persisted: normalized.persisted,
                persistError: normalized.persistError,
                warnings: normalized.warnings,
              },
            })
          })
          // The trash retention banner and the audit section read the live settings.
          loadInventory()
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) {
            if (pageStore.getSnapshot().settingsSaving === true) pageStore.setState({ settingsSaving: false })
            return
          }
          requests.end(handle)
          pageStore.setState({ settingsSaving: false, settingsError: { transport: 'network' }, settingsErrorSource: 'save' })
        })
      }

      /** Put the defaults into the form; the user still presses Save to persist them. */
      function resetSettings() {
        const state = pageStore.getSnapshot()
        if (!state.settingsDefaults) return Promise.resolve()
        pageStore.setState({
          settingsForm: settingsFormFromValues(state.settingsDefaults),
          settingsFieldErrors: {},
          settingsStatus: { kind: 'reset' },
          settingsError: null,
          settingsErrorSource: null,
        })
        return Promise.resolve()
      }

      /** Retry whichever settings request failed last (load or save). */
      function retrySettings() {
        const state = pageStore.getSnapshot()
        if (state.settingsErrorSource === 'save') return saveSettings()
        return loadSettings()
      }

      /** Arm then purge exactly the entries the Host suggested for the capacity warning. */
      function requestPurgeSuggested() {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading || state.trashQuery.trim() || state.trashError) return Promise.resolve()
        if (state.confirmPurge === 'suggest') {
          if (Date.now() - state.confirmPurgeAt < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runPurge({ entryIds: state.purgeSuggestedIds })
        }
        const trash = trashOf(state.inventory)
        const ids = trash && Array.isArray(trash.suggestedEntryIds) ? trash.suggestedEntryIds : []
        if (ids.length === 0) return Promise.resolve()
        setConfirmPurge('suggest')
        pageStore.setState({ purgeSuggestedIds: ids.slice() })
        return Promise.resolve()
      }

      function setRetainedConfirm(value) {
        const next = value === undefined ? null : value
        pageStore.setState({
          retainedConfirm: next,
          retainedConfirmAt: next === null ? 0 : Date.now(),
        })
      }

      /** Requeue one retained entry (`deferred.requeue`) or forget it (`deferred.cancel`). */
      function runRetainedAction(action, entryId) {
        if (pageStore.getSnapshot().retainedActionBusy) return Promise.resolve()
        if (typeof entryId !== 'string' || entryId === '') return Promise.resolve()
        lastRetainedAction = { action: action, entryId: entryId }
        const handle = requests.begin('retainedAction')
        const controller = handle.controller
        pageStore.setState({
          retainedActionBusy: { action: action, entryId: entryId },
          retainedActionError: null,
          retainedNotice: null,
          retainedConfirm: null,
          retainedConfirmAt: 0,
        })
        const path = action === 'requeue' ? ROUTE.deferredRequeue : ROUTE.deferredCancel
        return request(path, { entryIds: [entryId] }, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({ retainedActionBusy: null, retainedActionError: { transport: envelope.transport }, retainedConfirm: null, retainedConfirmAt: 0 })
            return
          }
          if (!envelope || envelope.ok !== true) {
            pageStore.setState({ retainedActionBusy: null, retainedActionError: toApiError(envelope || {}), retainedConfirm: null, retainedConfirmAt: 0 })
            return
          }
          const changed = action === 'requeue'
            ? (typeof envelope.requeued === 'number' && isFinite(envelope.requeued) ? envelope.requeued : 0)
            : (typeof envelope.cancelled === 'number' && isFinite(envelope.cancelled) ? envelope.cancelled : 0)
          retainedNoticeSeq += 1
          // The acted-on row disappears after the reload. Hand focus to the next
          // retained row's action, else the «上次未完成» heading, else the banner
          // toggle, else the page heading (consumed by the mounted page).
          const before = pageStore.getSnapshot().deferred
          const beforeRetained = before && Array.isArray(before.retained) ? before.retained : []
          let nextRetainedId = null
          for (let i = 0; i < beforeRetained.length; i += 1) {
            const record = beforeRetained[i]
            if (!record || record.id !== entryId) continue
            const next = beforeRetained[i + 1]
            nextRetainedId = next && typeof next.id === 'string' && next.id !== '' ? next.id : null
            break
          }
          pageStore.setState({
            retainedActionBusy: null,
            retainedActionError: null,
            retainedConfirm: null,
            retainedConfirmAt: 0,
            retainedNotice: { seq: retainedNoticeSeq, kind: action, count: changed },
          })
          loadInventory()
          const reload = pageStore.getSnapshot().deferredLoaded === true ? loadDeferred() : Promise.resolve()
          Promise.resolve(reload).then(function () {
            if (disposed) return
            retainedFocusSeq += 1
            pageStore.setState({ retainedFocusRequest: { seq: retainedFocusSeq, nextEntryId: nextRetainedId } })
          })
        }).catch(function (error) {
          requests.end(handle)
          if (isAbortError(error)) return
          pageStore.setState({ retainedActionBusy: null, retainedActionError: { transport: 'network' }, retainedConfirm: null, retainedConfirmAt: 0 })
        })
      }

      function requestRetainedRequeue(entryId) {
        const state = pageStore.getSnapshot()
        if (state.retainedActionBusy) return Promise.resolve()
        const armed = state.retainedConfirm
        if (armed && armed.action === 'requeue' && armed.id === entryId) {
          if (Date.now() - (state.retainedConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runRetainedAction('requeue', entryId)
        }
        setRetainedConfirm({ action: 'requeue', id: entryId })
        return Promise.resolve()
      }

      function requestRetainedForget(entryId) {
        const state = pageStore.getSnapshot()
        if (state.retainedActionBusy) return Promise.resolve()
        const armed = state.retainedConfirm
        if (armed && armed.action === 'forget' && armed.id === entryId) {
          if (Date.now() - (state.retainedConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runRetainedAction('forget', entryId)
        }
        setRetainedConfirm({ action: 'forget', id: entryId })
        return Promise.resolve()
      }

      function retryRetainedAction() {
        const action = lastRetainedAction
        if (!action) return Promise.resolve()
        return runRetainedAction(action.action, action.entryId)
      }

      /** Focus handoff consumed by the mounted page after a retained row disappears. */
      function clearRetainedFocusRequest() {
        if (pageStore.getSnapshot().retainedFocusRequest === null) return
        pageStore.setState({ retainedFocusRequest: null })
      }

      /** Acknowledge the one-time "last startup processed entries" notice. */
      function dismissAuditNotice(at) {
        acknowledgeAuditNotice(at)
        if (pageStore.getSnapshot().auditNoticeAck === at) return
        pageStore.setState({ auditNoticeAck: at })
      }

      /**
       * Measure the requested workspaces/Sessions in serial chunks (SPEC §4.2, 0.6.3 F).
       *
       * One request per `MEASURE_CHUNK_SIZE` ids keeps a 2000-Session page from becoming a single
       * minutes-long request: each finished chunk is merged into `measured` immediately and moves
       * `measureProgress`, so the page can show `done/total`, stop between chunks, and keep the
       * sizes it already has when a later chunk fails.
       * @param {{ workspaceIds?: string[], sessionIds?: string[] }} ids - ids to measure.
       * @returns {Promise<void>} resolves when the walk settles (complete, stopped or failed).
       */
      function measure(ids) {
        const state = pageStore.getSnapshot()
        if (state.measuring) return Promise.resolve()
        const requested = ids && typeof ids === 'object' ? ids : {}
        const workspaceIds = Array.isArray(requested.workspaceIds) ? requested.workspaceIds : []
        const sessionIds = Array.isArray(requested.sessionIds) ? requested.sessionIds : []
        if (workspaceIds.length === 0 && sessionIds.length === 0) return Promise.resolve()
        // One queue for both kinds: workspaces first, then Sessions. A chunk only names its own ids.
        const queue = []
        for (let i = 0; i < workspaceIds.length; i += 1) {
          if (typeof workspaceIds[i] === 'string' && workspaceIds[i] !== '') queue.push({ kind: 'workspace', id: workspaceIds[i] })
        }
        for (let i = 0; i < sessionIds.length; i += 1) {
          if (typeof sessionIds[i] === 'string' && sessionIds[i] !== '') queue.push({ kind: 'session', id: sessionIds[i] })
        }
        const total = queue.length
        if (total === 0) return Promise.resolve()
        failedMeasure = null
        const handle = requests.begin('measure')
        const controller = handle.controller
        let done = 0
        pageStore.setState({
          measuring: true,
          measureError: null,
          measureNotice: null,
          measureStopRequested: false,
          measureProgress: { done: 0, total: total },
        })

        /** Settle the walk once; every terminal path funnels through here. */
        function finish(patch) {
          if (requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState(Object.assign({ measuring: false, measureProgress: { done: done, total: total } }, patch))
        }

        function measureNextChunk() {
          if (requests.stale(handle)) return Promise.resolve()
          // Nothing left means the walk is complete: a stop that arrives after the last chunk has
          // nothing to stop and must not report a partial result.
          if (queue.length === 0) {
            finish({ measureNotice: null })
            return Promise.resolve()
          }
          if (pageStore.getSnapshot().measureStopRequested === true) {
            finish({ measureNotice: 'stopped' })
            return Promise.resolve()
          }
          const chunk = queue.splice(0, MEASURE_CHUNK_SIZE)
          const payload = {}
          const chunkWorkspaces = []
          const chunkSessions = []
          for (let i = 0; i < chunk.length; i += 1) {
            if (chunk[i].kind === 'workspace') chunkWorkspaces.push(chunk[i].id)
            else chunkSessions.push(chunk[i].id)
          }
          if (chunkWorkspaces.length > 0) payload.workspaceIds = chunkWorkspaces
          if (chunkSessions.length > 0) payload.sessionIds = chunkSessions
          function fail(error) {
            // Retry only the unfinished part of this scan, even after a filter or tab change.
            failedMeasure = { workspaceIds: chunkWorkspaces, sessionIds: chunkSessions }
            for (const item of queue) {
              if (item.kind === 'workspace') failedMeasure.workspaceIds.push(item.id)
              else failedMeasure.sessionIds.push(item.id)
            }
            finish({ measureError: error, measureNotice: null })
          }
          return request(ROUTE.measure, payload, controller.signal, LONG_REQUEST_TIMEOUT_MS).then(function (envelope) {
            if (requests.stale(handle)) return undefined
            if (envelope.transport || envelope.ok !== true) {
              // Keep what earlier chunks measured; the error banner offers the retry.
              fail(toApiError(envelope))
              return undefined
            }
            // Count what the Host actually returned, not what was requested: an unknown/vanished id
            // stays unmeasured, and the progress must not claim it was handled.
            const returnedWorkspaces = envelope.workspaces && typeof envelope.workspaces === 'object' ? envelope.workspaces : {}
            const returnedSessions = envelope.sessions && typeof envelope.sessions === 'object' ? envelope.sessions : {}
            for (let i = 0; i < chunk.length; i += 1) {
              const key = chunk[i].id
              if (chunk[i].kind === 'workspace') {
                if (Object.prototype.hasOwnProperty.call(returnedWorkspaces, key)) done += 1
              } else if (Object.prototype.hasOwnProperty.call(returnedSessions, key)) {
                done += 1
              }
            }
            pageStore.setState(function (current) {
              return Object.assign({}, current, {
                measureProgress: { done: done, total: total },
                measured: {
                  workspaces: Object.assign({}, current.measured.workspaces, envelope.workspaces || {}),
                  sessions: Object.assign({}, current.measured.sessions, envelope.sessions || {}),
                },
              })
            })
            return measureNextChunk()
          }).catch(function (error) {
            if (isAbortError(error) || requests.stale(handle)) return undefined
            fail({ transport: 'network' })
            return undefined
          })
        }

        return measureNextChunk()
      }

      /**
       * Stop the running measure walk between chunks (0.6.3 F). The chunk on the wire still lands
       * (its sizes are merged); the notice explains why the remaining rows stay unmeasured.
       */
      function stopMeasure() {
        const state = pageStore.getSnapshot()
        if (state.measuring !== true) return
        if (state.measureStopRequested === true) return
        pageStore.setState({ measureStopRequested: true })
      }

      function setWorkspaceSearch(value) {
        pageStore.setState({ workspaceSearch: value, selected: [], selectionNotice: false })
      }

      function setWorkspaceSort(value) {
        pageStore.setState({ workspaceSort: value === 'largest' ? 'largest' : 'registry' })
      }

      // Start a fresh list scope, even if the user previously searched this same workspace.
      function resetSessionFilters(workspaceId = SESSION_WORKSPACE_ANY) {
        pageStore.setState({
          sessionSearch: '', sessionFilter: 'all', sessionWorkspace: workspaceId,
          sessionLimit: SESSION_PAGE_SIZE, selectedSessions: [], selectionNotice: false,
        })
        persistPagePrefs()
      }

      function showWorkspaceSessions(id) {
        if (pageStore.getSnapshot().wizardOpen) closeWizard()
        clearWizardFocusRequest()
        resetSessionFilters(id)
        setTab('sessions')
      }

      // ---- session usage (SPEC §4.10 / §10 "Usage (0.6.0)") --------------------

      /** Sessions of the current inventory keyed by id (empty map before the first load). */
      function sessionsById(inventory) {
        const byId = Object.create(null)
        const sessions = inventory && Array.isArray(inventory.sessions) ? inventory.sessions : []
        for (let i = 0; i < sessions.length; i += 1) {
          if (sessions[i] && typeof sessions[i].id === 'string') byId[sessions[i].id] = sessions[i]
        }
        return byId
      }

      /** Is this Session's usage cached against the current `(eventCount, sizeBytes)` key? */
      function usageIsFresh(state, session) {
        if (!session || typeof state.usage !== 'object' || state.usage[session.id] === undefined) return false
        const signature = usageSignatureOf(session) || 'unknown'
        return state.usageSignatures[session.id] === signature
      }

      /**
       * Queue the usage fetch for these Session ids (≤ `USAGE_CHUNK_MAX` per request, one request
       * in flight). Rows already folded at the current signature are answered from memory; the
       * Host re-folds only changed logs (SPEC §5.11).
       */
      function enqueueUsageFor(ids) {
        if (disposed) return
        const state = pageStore.getSnapshot()
        if (state.usageEnabled !== true) return
        const inventory = state.inventory
        if (!inventory || !inventory.capabilities || inventory.capabilities.usage !== true) return
        const byId = sessionsById(inventory)
        const list = Array.isArray(ids) ? ids : []
        let queued = false
        for (let i = 0; i < list.length; i += 1) {
          const id = list[i]
          if (typeof id !== 'string' || id === '') continue
          const session = byId[id]
          if (!session || usageQueued[id] === true) continue
          if (usageIsFresh(state, session)) continue
          usageQueued[id] = true
          usageQueue.push(id)
          queued = true
        }
        if (queued) pumpUsage()
      }

      /** Put a failed chunk back at the front of the queue; the retry re-asks exactly it. */
      function requeueUsage(ids) {
        usageFailedIds = ids.slice()
        const restored = []
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i]
          if (typeof id !== 'string' || id === '') continue
          if (usageQueued[id] === true) continue
          usageQueued[id] = true
          restored.push(id)
        }
        usageQueue = restored.concat(usageQueue)
      }

      /** Send the next chunk; exactly one usage request may be in flight at a time. */
      function pumpUsage() {
        if (disposed || usageRequesting) return
        const state = pageStore.getSnapshot()
        if (state.usageEnabled !== true) return
        if (state.usageError !== null) return
        if (usageQueue.length === 0) return
        const chunk = usageQueue.splice(0, Math.min(USAGE_CHUNK_MAX, usageQueue.length))
        for (let i = 0; i < chunk.length; i += 1) delete usageQueued[chunk[i]]
        const handle = requests.begin('usage')
        const generation = usageGeneration
        usageRequesting = true
        pageStore.setState({ usageLoading: true })
        request(ROUTE.usage, { sessionIds: chunk }, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (disposed || requests.stale(handle) || generation !== usageGeneration) return
          requests.end(handle)
          usageRequesting = false
          if (envelope.transport) {
            requeueUsage(chunk)
            pageStore.setState({ usageLoading: false, usageError: { transport: envelope.transport } })
            return
          }
          if (envelope.ok !== true) {
            requeueUsage(chunk)
            pageStore.setState({ usageLoading: false, usageError: toApiError(envelope) })
            return
          }
          const normalized = normalizeUsageEnvelope(envelope)
          if (normalized.available === false) {
            // The Host cannot fold usage at all: hide every usage surface (SPEC §4.10/§10).
            usageQueue = []
            usageQueued = Object.create(null)
            usageFailedIds = []
            pageStore.setState(function (current) {
              return Object.assign({}, current, {
                usageLoading: false,
                usageAvailable: false,
                usage: {},
                usageSignatures: {},
                usageFailed: {},
                usageError: null,
                // The usage sort option disappears with the surfaces; never leave the select on a
                // value it no longer offers (SPEC §10).
                sessionSort: current.sessionSort === 'usage' ? 'newest' : current.sessionSort,
              })
            })
            return
          }
          pageStore.setState(function (current) {
            const byId = sessionsById(current.inventory)
            const usage = Object.assign({}, current.usage)
            const usageSignatures = Object.assign({}, current.usageSignatures)
            const usageFailed = Object.assign({}, current.usageFailed)
            for (let i = 0; i < chunk.length; i += 1) {
              const id = chunk[i]
              const row = normalized.usage[id]
              if (row !== undefined) {
                usage[id] = row
                delete usageFailed[id]
              } else {
                // Unknown (never a zero): the row renders the muted dash.
                delete usage[id]
                if (typeof normalized.failed[id] === 'string') usageFailed[id] = normalized.failed[id]
                else delete usageFailed[id]
              }
              const session = byId[id]
              usageSignatures[id] = session ? (usageSignatureOf(session) || 'unknown') : 'unknown'
            }
            return Object.assign({}, current, {
              usageLoading: false,
              usageAvailable: true,
              usageError: null,
              usage: usage,
              usageSignatures: usageSignatures,
              usageFailed: usageFailed,
            })
          })
          pumpUsage()
        }).catch(function (error) {
          if (disposed || isAbortError(error)) return
          if (requests.stale(handle) || generation !== usageGeneration) return
          requests.end(handle)
          usageRequesting = false
          requeueUsage(chunk)
          pageStore.setState({ usageLoading: false, usageError: { transport: 'network' } })
        })
      }

      /** Toggle the opt-in usage surfaces; the preference is plugin-owned and persisted (guarded). */
      function setUsageEnabled(enabled) {
        const value = enabled === true
        const state = pageStore.getSnapshot()
        if (state.usageEnabled === value) return Promise.resolve()
        writeBooleanPreference(USAGE_PREF_STORAGE_KEY, value)
        if (value !== true) {
          // Stop the walk but keep the folded rows cached for a later re-enable.
          usageGeneration += 1
          const handle = requests.begin('usage')
          requests.end(handle)
          usageQueue = []
          usageQueued = Object.create(null)
          usageFailedIds = []
          usageRequesting = false
          pageStore.setState({
            usageEnabled: false,
            usageLoading: false,
            usageError: null,
            sessionSort: state.sessionSort === 'usage' ? 'newest' : state.sessionSort,
          })
          return Promise.resolve()
        }
        // Re-probe `available` on every opt-in: a Host that answered `available: false` may have
        // gained the query seam in the meantime (and a fresh toggle is a user action, not a loop).
        pageStore.setState({ usageEnabled: true, usageAvailable: null, usageError: null })
        const visible = visibleSessionRows(pageStore.getSnapshot(), catalogApi ? catalogApi.getSnapshot() : null)
        enqueueUsageFor(visible.map(function (session) { return session.id }))
        return Promise.resolve()
      }

      /** Lazy hook for the mounted Sessions tab: fetch only the rows it is showing. */
      function ensureUsageFor(ids) {
        enqueueUsageFor(Array.isArray(ids) ? ids : [])
        return Promise.resolve()
      }

      /** Retry the chunk that failed; the list itself never blocks on a usage error. */
      function retryUsage() {
        const state = pageStore.getSnapshot()
        if (state.usageEnabled !== true) return Promise.resolve()
        const ids = usageFailedIds.slice()
        usageFailedIds = []
        pageStore.setState(function (current) {
          const usage = Object.assign({}, current.usage)
          const usageSignatures = Object.assign({}, current.usageSignatures)
          const usageFailed = Object.assign({}, current.usageFailed)
          for (let i = 0; i < ids.length; i += 1) {
            delete usage[ids[i]]
            delete usageSignatures[ids[i]]
            delete usageFailed[ids[i]]
          }
          return Object.assign({}, current, {
            usageLoading: false,
            usageError: null,
            usage: usage,
            usageSignatures: usageSignatures,
            usageFailed: usageFailed,
          })
        })
        // The failed chunk was put back on the queue by `requeueUsage`. Drain those exact entries
        // (and their queued flags) before re-enqueuing, or the retry would ask for every id twice.
        if (ids.length > 0) {
          const retried = Object.create(null)
          for (let i = 0; i < ids.length; i += 1) {
            retried[ids[i]] = true
            delete usageQueued[ids[i]]
          }
          usageQueue = usageQueue.filter(function (id) { return retried[id] !== true })
        }
        if (ids.length > 0) {
          enqueueUsageFor(ids)
        } else {
          const visible = visibleSessionRows(pageStore.getSnapshot(), catalogApi ? catalogApi.getSnapshot() : null)
          enqueueUsageFor(visible.map(function (session) { return session.id }))
        }
        pumpUsage()
        return Promise.resolve()
      }

      // ---- folder/cache opener (SPEC §4.11 / §10 "Open (0.6.0)") ----------------

      /**
       * Ask the Host to open the directory it resolves from this id. The payload is a kind plus
       * an id — never a path. Failures land in `openError` for the page-level inline banner.
       */
      function openPath(kind, id) {
        if (disposed) return Promise.resolve()
        if (kind !== 'workspace' && kind !== 'session' && kind !== 'trash' && kind !== 'cache') return Promise.resolve()
        const payload = { kind: kind }
        if (kind !== 'cache') {
          if (typeof id !== 'string' || id === '') return Promise.resolve()
          payload.id = id
        }
        lastOpenTarget = { kind: kind, id: kind === 'cache' ? '' : id }
        const handle = requests.begin('open')
        pageStore.setState({ openError: null })
        return request(ROUTE.open, payload, handle.controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (disposed || requests.stale(handle)) return
          requests.end(handle)
          if (envelope && envelope.transport === undefined && envelope.ok === true) return
          pageStore.setState({ openError: toApiError(envelope) })
        }).catch(function (error) {
          if (disposed || isAbortError(error)) return
          if (requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({ openError: { transport: 'network' } })
        })
      }

      /** Re-issue the failed open through the same guarded path. */
      function retryOpen() {
        if (lastOpenTarget === null) return Promise.resolve()
        return openPath(lastOpenTarget.kind, lastOpenTarget.id)
      }

      /** Persist the layout-only page preferences after a setter changed them (0.6.3 G). */
      function persistPagePrefs() {
        writePagePrefs(pageStore.getSnapshot())
      }

      function setTab(tab) {
        if (tab !== 'workspaces' && tab !== 'sessions' && tab !== 'trash' && tab !== 'settings') return
        const state = pageStore.getSnapshot()
        if (state.tab === tab) return
        // Switching tabs disarms a pending permanent-delete confirmation and
        // drops an announcement from a previous action so a remount cannot repeat it.
        setConfirmPurge(null)
        pageStore.setState({
          tab: tab,
          actionError: null,
          actionNotice: null,
          // The inline open error belongs to the tab the user was on; leaving it clears the banner.
          openError: null,
          deferredConfirm: null,
          deferredConfirmAt: 0,
          retainedConfirm: null,
          retainedConfirmAt: 0,
        })
        if (tab === 'trash') {
          const next = pageStore.getSnapshot()
          if (!next.trashLoaded && next.trashLoading !== true) loadTrash()
          if (trashNeedsSettings(trashOf(next.inventory))) ensureSettingsLoaded()
        }
        if (tab === 'settings') ensureSettingsLoaded()
        persistPagePrefs()
      }

      /**
       * One plan holds at most 64 targets (SPEC §4.3), so the page refuses the 65th selected row
       * and raises a visible explanation instead of letting the review dead-end on
       * `TOO_MANY_TARGETS` after a full selection round trip.
       * @param {string[]} list - the selection list being extended.
       * @returns {boolean} true when the next add must be refused.
       */
      function selectionAtCap(list) {
        if (list.length < MAX_PLAN_TARGETS) return false
        pageStore.setState({ selectionNotice: true })
        return true
      }

      function toggleSelect(workspaceId) {
        const state = pageStore.getSnapshot()
        const index = state.selected.indexOf(workspaceId)
        const selected = state.selected.slice()
        if (index >= 0) selected.splice(index, 1)
        else {
          if (selectionAtCap(selected)) return
          selected.push(workspaceId)
        }
        pageStore.setState({ selected: selected, selectionNotice: false })
      }

      function clearSelection() {
        pageStore.setState({ selected: [], selectionNotice: false })
      }

      function toggleSessionSelect(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const state = pageStore.getSnapshot()
        const index = state.selectedSessions.indexOf(sessionId)
        const selectedSessions = state.selectedSessions.slice()
        if (index >= 0) selectedSessions.splice(index, 1)
        else {
          if (selectionAtCap(selectedSessions)) return
          selectedSessions.push(sessionId)
        }
        pageStore.setState({ selectedSessions: selectedSessions, selectionNotice: false })
      }

      function clearSessionSelection() {
        pageStore.setState({ selectedSessions: [], selectionNotice: false })
      }

      function setSessionSort(sort) {
        if (PAGE_PREFS_SORTS.indexOf(sort) === -1) return
        if (pageStore.getSnapshot().sessionSort === sort) return
        pageStore.setState({ sessionSort: sort })
        persistPagePrefs()
      }

      function setSessionFilter(filter) {
        if (filter !== 'all' && filter !== 'archived' && filter !== 'active') return
        if (pageStore.getSnapshot().sessionFilter === filter) return
        // Rows hidden by the new filter must not stay selected for a batch deletion the user can no
        // longer see in the list; the review would show them, but clearing is the least surprising.
        pageStore.setState({ sessionFilter: filter, sessionLimit: SESSION_PAGE_SIZE, selectedSessions: [], selectionNotice: false })
        persistPagePrefs()
      }

      /**
       * Free-text Sessions filter (title / id / cwd, case-insensitive). Changing it restarts paging
       * and drops the batch selection, for the same reason the workspace/archive filters do: a
       * selection made under another search must never be deleted unseen (SPEC §10).
       */
      function setSessionSearch(value) {
        const raw = typeof value === 'string' ? value : ''
        const next = raw.length > SESSION_SEARCH_MAX ? raw.slice(0, SESSION_SEARCH_MAX) : raw
        if (pageStore.getSnapshot().sessionSearch === next) return
        pageStore.setState({
          sessionSearch: next,
          sessionLimit: SESSION_PAGE_SIZE,
          selectedSessions: [],
          selectionNotice: false,
        })
      }

      /** Workspace filter for the Sessions tab; a narrower list restarts paging. */
      function setSessionWorkspace(workspace) {
        const value = typeof workspace === 'string' ? workspace : SESSION_WORKSPACE_ANY
        if (pageStore.getSnapshot().sessionWorkspace === value) return
        // A selection made under the previous workspace filter must not leak into a batch deletion
        // of the newly narrowed list (SPEC §10).
        pageStore.setState({ sessionWorkspace: value, sessionLimit: SESSION_PAGE_SIZE, selectedSessions: [], selectionNotice: false })
        persistPagePrefs()
      }

      /** The "show more" limit lives in the store, so a tab switch keeps it. */
      function showMoreSessions() {
        pageStore.setState(function (current) {
          const limit = typeof current.sessionLimit === 'number' && current.sessionLimit > 0
            ? current.sessionLimit
            : SESSION_PAGE_SIZE
          return Object.assign({}, current, { sessionLimit: limit + SESSION_PAGE_SIZE })
        })
        persistPagePrefs()
      }

      function setConfirmPurge(value) {
        const next = value === undefined ? null : value
        requests.end(requests.begin('purge-preview'))
        pageStore.setState({
          confirmPurge: next,
          confirmPurgeAt: next === null ? 0 : Date.now(),
          purgePreviewLoading: false,
          purgeReview: null,
          purgeSuggestedIds: [],
        })
      }

      function findTrashEntry(entryId) {
        const trash = pageStore.getSnapshot().trash
        const entries = trash && Array.isArray(trash.entries) ? trash.entries : []
        for (let i = 0; i < entries.length; i += 1) {
          if (String(entries[i].id) === String(entryId)) return entries[i]
        }
        return null
      }

      /**
       * Announced/visible notice for a successful restore/purge (SPEC §4.5).
       *
       * A 0.6.3 restore reports what happened beyond the rename: whether the workspace was
       * re-registered, whether pinned/archived state came back, and any warnings the Host could not
       * turn into a failure. Those travel with the notice so the UI never claims a clean restore
       * when part of the state was lost.
       */
      function makeActionNotice(kind, entryId, envelope) {
        actionNoticeSeq += 1
        if (kind === 'restore') {
          const entry = findTrashEntry(entryId)
          const title = entry
            ? (typeof entry.title === 'string' && entry.title !== '' ? entry.title : baseName(entry.originalPath))
            : ''
          const restoredTo = envelope && typeof envelope.restoredTo === 'string' ? envelope.restoredTo : ''
          const stateRestored = envelope && envelope.stateRestored && typeof envelope.stateRestored === 'object'
            ? envelope.stateRestored
            : null
          const warnings = []
          const rawWarnings = envelope && Array.isArray(envelope.warnings) ? envelope.warnings : []
          for (let i = 0; i < rawWarnings.length && warnings.length < TRASH_RESTORE_WARNINGS_MAX; i += 1) {
            const raw = rawWarnings[i]
            // Host warnings are `{ code, message }` objects so the client can localize the known ones;
            // a bare string from an older Host is still shown verbatim.
            if (typeof raw === 'string' && raw !== '') warnings.push({ code: '', message: raw })
            else if (raw && typeof raw === 'object' && typeof raw.message === 'string' && raw.message !== '') {
              warnings.push({ code: typeof raw.code === 'string' ? raw.code : '', message: raw.message })
            }
          }
          return {
            seq: actionNoticeSeq,
            kind: 'restored',
            title: title,
            restoredTo: restoredTo,
             reRegistered: !!(envelope && envelope.reRegistered === true),
             stateRestored: stateRestored,
             orderRestored: envelope.orderRestored === true || envelope.memberOrderRestored === true,
             membersRestored: envelope.membersRestored ?? null,
             workspaceAttached: envelope.workspaceAttached === true,
             warnings: warnings,
           }
         }
        const count = envelope && typeof envelope.purged === 'number' && isFinite(envelope.purged)
          ? envelope.purged
          : (entryId === 'all' ? 0 : 1)
        const failures = Array.isArray(envelope.results)
          ? envelope.results.filter(function (row) { return row && row.status === 'failed' && typeof row.id === 'string' })
          : []
        return {
          seq: actionNoticeSeq, kind: 'purged', count: count, failures: failures,
          missing: boundedCount(envelope.missing, 0),
          purgePlanId: envelope.retryable === true && typeof envelope.purgePlanId === 'string' ? envelope.purgePlanId : null,
        }
      }

      function runAction(kind, entryId, operation) {
        if (pageStore.getSnapshot().actionBusy) return Promise.resolve()
        lastAction = { kind: kind, entryId: entryId, operation: operation }
        const handle = requests.begin('action')
        const controller = handle.controller
        setConfirmPurge(null)
        pageStore.setState({ actionBusy: { kind: kind, entryId: entryId }, actionError: null, actionNotice: null })
        return operation(controller.signal).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({
              actionBusy: null,
              actionError: { transport: envelope.transport },
              confirmPurge: null,
              confirmPurgeAt: 0,
            })
            return
          }
          if (!envelope || envelope.ok !== true) {
            pageStore.setState({
              actionBusy: null,
              actionError: toApiError(envelope || {}),
              confirmPurge: null,
              confirmPurgeAt: 0,
            })
            return
          }
          pageStore.setState({
            actionBusy: null,
            actionError: null,
            confirmPurge: null,
            confirmPurgeAt: 0,
            actionNotice: makeActionNotice(kind, entryId, envelope),
          })
          // Restoring a session changes the catalog the sidebar renders;
          // use the same refresh path a dialog delete uses. The mutation bump is
          // what reloads the mounted settings page (inventory + loaded trash), so
          // an extra explicit load here would double every request.
          const refreshPending = notifyMutation()
          // A restore can land while the catalog's single-flight refresh is already in flight; one
          // follow-up refresh after it settles makes sure the restored row appears without reload.
          if (kind === 'restore' && scheduleRestoreRefresh !== null) scheduleRestoreRefresh(refreshPending)
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({
            actionBusy: null,
            actionError: { transport: 'network' },
            confirmPurge: null,
            confirmPurgeAt: 0,
          })
        })
      }

      /**
       * Restore one trash entry (SPEC §4.5). `mode: 'sibling'` asks the Host to restore a workspace
       * directory next to the original as `"<name> (restored)"`; it is only offered for a
       * workspace-dir entry whose original path came back. A session never sends it (the Host
       * refuses: renaming a session directory breaks DSH's layout).
       */
      function restoreEntry(entryId, mode) {
        const body = { entryId: entryId }
        if (mode === 'sibling') body.restoreMode = 'sibling'
        return runAction('restore', entryId, function (signal) {
          return request(ROUTE.trashRestore, body, signal, REQUEST_TIMEOUT_MS)
        })
      }

      function runPurge(payload) {
        const reviewed = typeof payload.purgePlanId === 'string'
        return runAction('purge', reviewed ? 'all' : payload.entryIds[0], function (signal) {
          return request(reviewed ? ROUTE.trashPurgeReview : ROUTE.trashPurge, payload, signal, LONG_REQUEST_TIMEOUT_MS)
        })
      }

      function requestPurge(entryId) {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading) return Promise.resolve()
        if (state.confirmPurge === entryId) {
          // The second click of a double click cannot complete the
          // irreversible action; the confirmation only counts after the cooldown.
          if (Date.now() - (state.confirmPurgeAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runPurge({ entryIds: [entryId] })
        }
        setConfirmPurge(entryId)
        return Promise.resolve()
      }

      function requestPurgeAll() {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading || state.purgePreviewLoading || state.trashQuery.trim() || state.trashError) return Promise.resolve()
        if (state.confirmPurge === 'all' && state.purgeReview && state.purgeReview.expiresAt > Date.now()) {
          if (Date.now() - state.confirmPurgeAt < CONFIRM_COOLDOWN_MS || state.purgeReview.entries === 0) return Promise.resolve()
           return runPurge({ purgePlanId: state.purgeReview.purgePlanId })
        }
        lastAction = { kind: 'purge-preview' }
        const handle = requests.begin('purge-preview')
        pageStore.setState({
          confirmPurge: 'all', confirmPurgeAt: 0, purgePreviewLoading: true,
          purgeReview: null, purgeSuggestedIds: [], actionError: null,
        })
         return request(ROUTE.trashPurgeReview, { preview: true }, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.ok !== true || typeof envelope.purgePlanId !== 'string' || envelope.purgePlanId === ''
            || !Number.isSafeInteger(envelope.entries) || envelope.entries < 0
            || !Number.isFinite(envelope.expiresAt) || !Number.isFinite(envelope.bytes) || envelope.bytes < 0) {
            setConfirmPurge(null)
            pageStore.setState({ actionError: envelope.ok === true ? { transport: 'badResponse' } : toApiError(envelope) })
            return
          }
          pageStore.setState({ purgePreviewLoading: false, purgeReview: envelope, confirmPurgeAt: Date.now() })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          setConfirmPurge(null)
          pageStore.setState({ actionError: { transport: 'network' } })
        })
      }

      function retryPurgeFailures() {
        const state = pageStore.getSnapshot()
        const notice = state.actionNotice
        if (state.actionBusy || state.trashLoading || state.trashError || !notice || notice.kind !== 'purged' || notice.failures.length === 0) return Promise.resolve()
        if (state.confirmPurge !== 'retry') {
          setConfirmPurge('retry')
          return Promise.resolve()
        }
        if (Date.now() - state.confirmPurgeAt < CONFIRM_COOLDOWN_MS) return Promise.resolve()
        return runPurge(notice.purgePlanId !== null
          ? { purgePlanId: notice.purgePlanId }
          : { entryIds: notice.failures.map(function (row) { return row.id }) })
      }

      function retryAction() {
        const state = pageStore.getSnapshot()
        const action = lastAction
        if (!state.actionError) return Promise.resolve()
        if (action?.kind === 'purge-preview') {
          if (!state.trashError) return requestPurgeAll()
          // Recover the list first: the preview request is guarded by trashError, and replaying it
          // against an unreadable list would leave the Retry action silently inert. Only re-issue
          // the non-destructive preview if this exact error is still current after the reload.
          const failedError = state.actionError
          return loadTrash().then(function () {
            const current = pageStore.getSnapshot()
            if (current.trashError || current.actionError !== failedError || lastAction?.kind !== 'purge-preview') return undefined
            return requestPurgeAll()
          })
        }
        // A transport error may hide a successful deletion. Reconcile first, never replay it.
        if (action?.kind === 'purge') {
          resetTrashScope()
          return refresh()
        }
        if (!action || typeof action.operation !== 'function') return Promise.resolve()
        return runAction(action.kind, action.entryId, action.operation)
      }

      function refresh() {
        const state = pageStore.getSnapshot()
        const pending = [loadInventory()]
        if (state.tab === 'trash' || state.trashLoaded === true) pending.push(loadTrash())
        if (state.deferredLoaded === true) pending.push(loadDeferred())
        if (state.settingsLoaded === true) pending.push(loadSettings())
        return Promise.all(pending)
      }

      function disposePage() {
        disposed = true
        clearWizardDebounce()
        if (trashQueryTimer !== null) clearTimeout(trashQueryTimer)
        requests.dispose()
        usageGeneration += 1
        usageQueue = []
        usageQueued = Object.create(null)
        usageFailedIds = []
        usageRequesting = false
        lastAction = null
        lastDeferredAction = null
        lastRetainedAction = null
        lastOpenTarget = null
      }

      return {
        getSnapshot: pageStore.getSnapshot,
        subscribe: pageStore.subscribe,
        loadInventory: loadInventory,
        loadTrash: loadTrash,
        setTrashQuery: setTrashQuery,
        setTrashSort: setTrashSort,
        setTrashOffset: setTrashOffset,
        measure: measure,
        retryMeasure: function () { return measure(failedMeasure) },
        setWorkspaceSearch: setWorkspaceSearch,
        setWorkspaceSort: setWorkspaceSort,
        showWorkspaceSessions: showWorkspaceSessions,
        resetSessionFilters: resetSessionFilters,
        stopMeasure: stopMeasure,
        setTab: setTab,
        toggleSelect: toggleSelect,
        clearSelection: clearSelection,
        toggleSessionSelect: toggleSessionSelect,
        clearSessionSelection: clearSessionSelection,
        setSessionSort: setSessionSort,
        setSessionWorkspace: setSessionWorkspace,
        setSessionFilter: setSessionFilter,
        setSessionSearch: setSessionSearch,
        setUsageEnabled: setUsageEnabled,
        ensureUsageFor: ensureUsageFor,
        retryUsage: retryUsage,
        openPath: openPath,
        retryOpen: retryOpen,
        showMoreSessions: showMoreSessions,
        setConfirmPurge: setConfirmPurge,
        loadDeferred: loadDeferred,
        toggleDeferredExpanded: toggleDeferredExpanded,
        toggleDeferredLastRunExpanded: toggleDeferredLastRunExpanded,
        clearDeferredFocusRequest: clearDeferredFocusRequest,
        setDeferredConfirm: setDeferredConfirm,
        requestDeferredCancel: requestDeferredCancel,
        requestDeferredCancelAll: requestDeferredCancelAll,
        retryDeferredAction: retryDeferredAction,
        restoreEntry: restoreEntry,
        requestPurge: requestPurge,
        requestPurgeAll: requestPurgeAll,
        requestPurgeSuggested: requestPurgeSuggested,
        retryPurgeFailures: retryPurgeFailures,
        purgeNeedsRefresh: function () { return lastAction?.kind === 'purge' },
        retryAction: retryAction,
        loadSettings: loadSettings,
        ensureSettingsLoaded: ensureSettingsLoaded,
        setSettingsField: setSettingsField,
        setSettingsBoolean: setSettingsBoolean,
        saveSettings: saveSettings,
        resetSettings: resetSettings,
        retrySettings: retrySettings,
        setRetainedConfirm: setRetainedConfirm,
        requestRetainedRequeue: requestRetainedRequeue,
        requestRetainedForget: requestRetainedForget,
        retryRetainedAction: retryRetainedAction,
        clearRetainedFocusRequest: clearRetainedFocusRequest,
        dismissAuditNotice: dismissAuditNotice,
        openWizard: openWizard,
        closeWizard: closeWizard,
        setWizardFilter: setWizardFilter,
        applyWizardQuickRule: applyWizardQuickRule,
        setWizardSort: setWizardSort,
        setWizardPage: setWizardPage,
        retryWizardPreview: retryWizardPreview,
        toggleWizardCandidate: toggleWizardCandidate,
        selectAllWizardCandidates: selectAllWizardCandidates,
        clearWizardSelection: clearWizardSelection,
        wizardTargets: wizardTargets,
        clearWizardFocusRequest: clearWizardFocusRequest,
        refresh: refresh,
        dispose: disposePage,
      }
    }

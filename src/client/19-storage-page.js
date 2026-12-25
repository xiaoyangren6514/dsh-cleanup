    function CleanupPage(props) {
      const api = props.api
      const t = props.t || (api && api.t)
      const storeRef = useRef(null)
      if (storeRef.current === null && api) storeRef.current = api.createPageStore()
      const store = storeRef.current || FALLBACK_PAGE_STORE
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const catalogApi = (api && api.catalog) || FALLBACK_CATALOG
      const catalog = useSyncExternalStore(catalogApi.subscribe, catalogApi.getSnapshot)
      const ids = useId()
      const tablistRef = useRef(null)
      const pageTitleRef = useRef(null)
      const deferredToggleRef = useRef(null)
      const retainedHeadingRef = useRef(null)
      const pageRef = useRef(null)

      useEffect(function () {
        if (!storeRef.current) return undefined
        store.loadInventory()
        return function () { store.dispose() }
      }, [store])

      // F4: after a successful cancel the clicked control (or the whole banner) may
      // unmount under the focused element. The store records where focus should land
      // from the queue size the action left; both targets are persistent page-level
      // controls (the banner's Show/Hide toggle, else the page title).
      useEffect(function () {
        const request = state.deferredFocusRequest
        if (!request) return
        const toggle = deferredToggleRef.current
        const target = request.target === 'toggle' && toggle && toggle.isConnected !== false
          ? toggle
          : pageTitleRef.current
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }) } catch (error) { /* focus is best effort */ }
        }
        store.clearDeferredFocusRequest()
      }, [state.deferredFocusRequest, store])

      // Retained-row focus handoff (same contract as the deferred-cancel one):
      // the removed row's successor action, else the «上次未完成» heading, else the
      // banner toggle, else the page heading. The request is set after the reload
      // that removes the row, so this effect runs against the new DOM.
      useEffect(function () {
        const request = state.retainedFocusRequest
        if (!request) return
        let target = null
        if (request.nextEntryId && pageRef.current) {
          const rows = pageRef.current.querySelectorAll('[data-dsh-cleanup-retained-row]')
          for (let i = 0; i < rows.length; i += 1) {
            if (rows[i].getAttribute('data-dsh-cleanup-retained-row') !== request.nextEntryId) continue
            const action = rows[i].querySelector('[data-dsh-cleanup-retained-action]')
            if (action) target = action
            break
          }
        }
        if (!target) {
          const heading = retainedHeadingRef.current
          if (heading && heading.isConnected !== false && typeof heading.focus === 'function') target = heading
        }
        if (!target) {
          const toggle = deferredToggleRef.current
          if (toggle && toggle.isConnected !== false && typeof toggle.focus === 'function') target = toggle
        }
        if (!target) target = pageTitleRef.current
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }) } catch (error) { /* focus is best effort */ }
        }
        store.clearRetainedFocusRequest()
      }, [state.retainedFocusRequest, store])

      useEffect(function () {
        if (!api || !storeRef.current) return undefined
        return api.mutations.subscribe(function () { store.refresh() })
      }, [api, store])

      const tabNames = ['workspaces', 'sessions', 'trash', 'settings']
      const inventory = state.inventory
      // Use the exact same matches for the header, the measurement payload and the list.
      // A session scan includes all matches, including those behind “show more”.
      const sessionsTab = state.tab === 'sessions'
      const sort = sessionsTab ? state.sessionSort : state.workspaceSort
      const matches = useMemo(function () {
        if (!inventory) return []
        if (sessionsTab) return filteredSessionRows(state, catalog)
        return state.tab === 'workspaces' ? filteredWorkspaceRows(t, state) : []
      }, [inventory, state.tab, catalog, t, sort, state.workspaceSearch, state.sessionFilter,
        state.sessionWorkspace, state.sessionSearch, sort === 'usage' ? state.usage : null,
        sort === 'largest' ? state.measured : null])
      const sizes = useMemo(function () {
        const pending = []
        const measuredIds = []
        let maximum = 0
        for (const row of matches) {
          const measured = state.measured[state.tab][row.id]
          if (row.state === 'missing') continue
          const bytes = sessionsTab ? sessionSizeBytes(state, row) : measured?.bytes
          if (Number.isFinite(bytes)) {
            maximum = Math.max(maximum, bytes)
            if (Number.isFinite(measured?.bytes) && !row.sharedStorage) measuredIds.push(row.id)
          } else if (!row.sharedStorage && !measured?.unknown) pending.push(row.id)
        }
        return { pending, measuredIds, maximum }
      }, [matches, state.measured, state.tab])
      const toMeasure = sizes.pending.length ? sizes.pending : sizes.measuredIds
      const filtered = sessionsTab
        ? state.sessionWorkspace !== SESSION_WORKSPACE_ANY || state.sessionFilter !== 'all' || normalizedSessionSearch(state) !== ''
        : state.workspaceSearch.trim() !== ''

      // 0.6.3 page summary (SPEC §10 header row): cheap, Host-provided counts so the page answers
      // "how much is there?" before any tab is opened. Sizes for workspaces/sessions stay on their
      // rows because only a measure makes them exact.
      const summary = inventory === null
        ? null
        : {
          workspaces: Array.isArray(inventory.workspaces) ? inventory.workspaces.length : 0,
          sessions: Array.isArray(inventory.sessions) ? inventory.sessions.length : 0,
          trashEntries: inventory.trash && typeof inventory.trash.entries === 'number' ? inventory.trash.entries : 0,
          trashBytes: inventory.trash && typeof inventory.trash.bytes === 'number' ? inventory.trash.bytes : 0,
          deferred: inventory.deferred && typeof inventory.deferred.count === 'number' ? inventory.deferred.count : 0,
        }
      const summaryChips = summary === null
        ? null
        : h('div', { className: 'dsh-cleanup-summary' },
          h('button', {
            type: 'button', className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip', key: 'workspaces',
            onClick: function () { store.setTab('workspaces') },
          }, t('summary.workspaces', { count: formatNumber(summary.workspaces) })),
          h('button', {
            type: 'button', className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip', key: 'sessions',
            onClick: function () { store.setTab('sessions') },
          }, t('summary.sessions', { count: (inventory.truncated ? '≥ ' : '') + formatNumber(summary.sessions) })),
          h('button', {
            type: 'button', className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip', key: 'trash',
            onClick: function () { store.setTab('trash') },
          },
            inventory.trash?.unavailable ? t('error.TRASH_UNAVAILABLE') : t('summary.trash', {
              count: (inventory.trash?.truncated ? '≥ ' : '') + formatNumber(summary.trashEntries),
              size: (inventory.trash?.truncated || inventory.trash?.bytesComplete === false ? '≥ ' : '') + formatBytes(summary.trashBytes),
            })),
          summary.deferred > 0
            ? h('button', {
              type: 'button',
              className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip dsh-cleanup-summary-chip-warn',
              key: 'deferred',
              'aria-expanded': state.deferredExpanded === true ? 'true' : 'false',
              onClick: function () { store.toggleDeferredExpanded() },
            },
              t('summary.deferred', { count: formatNumber(summary.deferred) }))
            : null,
        )

      function focusTab(name) {
        const list = tablistRef.current
        if (!list) return
        const button = list.querySelector('[data-dsh-cleanup-tab="' + name + '"]')
        if (button && typeof button.focus === 'function') button.focus()
      }

      function onTabKeyDown(event) {
        const current = tabNames.indexOf(state.tab)
        if (current < 0) return
        if (event.key === 'ArrowRight') {
          event.preventDefault()
          const next = tabNames[(current + 1) % tabNames.length]
          store.setTab(next)
          focusTab(next)
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault()
          const next = tabNames[(current + tabNames.length - 1) % tabNames.length]
          store.setTab(next)
          focusTab(next)
        } else if (event.key === 'Home') {
          event.preventDefault()
          store.setTab(tabNames[0])
          focusTab(tabNames[0])
        } else if (event.key === 'End') {
          event.preventDefault()
          store.setTab(tabNames[tabNames.length - 1])
          focusTab(tabNames[tabNames.length - 1])
        }
      }

      function openDialogFor(targets) {
        if (!api) return
        // Open the review inside this settings page (the sheet-hosted CleanupDialog rendered
        // below). `shell.overlay` is painted at z-index 20 inside the app frame while the
        // settings sheet is a fixed layer at z-index 1000, so an overlay dialog can only be
        // seen by closing the sheet — which used to throw away the user's place in it.
        api.openDialog(targets, { surface: 'settings' })
      }

      function onDelete(targets) {
        openDialogFor(targets)
      }

      const trashBadge = inventory !== null && inventory.trash && typeof inventory.trash.entries === 'number' && inventory.trash.entries > 0
        ? (inventory.trash.truncated ? '≥ ' : '') + formatNumber(inventory.trash.entries)
        : null
      const tabs = tabNames.map(function (name) {
        return h('button', {
          key: name,
          type: 'button',
          role: 'tab',
          id: ids + '-tab-' + name,
          'aria-selected': state.tab === name ? 'true' : 'false',
          'aria-controls': ids + '-panel',
          tabIndex: state.tab === name ? 0 : -1,
          className: 'dsh-cleanup-tab',
          'data-dsh-cleanup-tab': name,
          onClick: function () { store.setTab(name) },
        },
          t('tab.' + name),
          name === 'trash' && trashBadge !== null
            ? h('span', { key: 'badge', className: 'dsh-cleanup-tab-badge' }, trashBadge)
            : null)
      })

      let panelContent
      if (state.tab === 'workspaces') {
        panelContent = h(WorkspacesPanel, { t, state, store, onDelete, matches, maximum: sizes.maximum,
          onClear: function (workspace) {
            if (api && typeof api.openWorkspaceClear === 'function') {
              api.openWorkspaceClear(workspace, { surface: 'settings' })
            }
          },
          onShowSessions: function (id) { store.showWorkspaceSessions(id); focusTab('sessions') },
        })
      } else if (state.tab === 'sessions') {
        panelContent = h(SessionsPanel, { t, state, store, onDelete, catalog, matches, maximum: sizes.maximum })
      } else if (state.tab === 'trash') {
        panelContent = h(TrashPanel, { t: t, state: state, store: store })
      } else {
        panelContent = h(SettingsPanel, { t: t, state: state, store: store, catalog: catalog })
      }

      const banners = []
      if (state.inventoryError) {
        banners.push(h('div', { key: 'inventory-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.inventoryError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.loadInventory() },
          }, t('action.retry')),
        ))
      }
      if (state.measureError) {
        banners.push(h('div', { key: 'measure-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.measureError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              onClick: function () { store.retryMeasure() },
          }, t('action.retry')),
        ))
      }
      // 0.6.0 "Open": a failed open is an inline page-level error (SPEC §10), never a toast here.
      if (state.openError) {
        banners.push(h('div', { key: 'open-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' },
            t('open.errorTitle') + ' · ' + apiErrorText(t, state.openError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.retryOpen() },
          }, t('open.retry')),
        ))
      }

      // F4: the armed/cancelled announcements live at page level so they survive the
      // banner (and its status region) being removed after the last entry is cancelled.
      const deferredConfirmValue = state.deferredConfirm === undefined ? null : state.deferredConfirm
      const deferredArmedText = deferredConfirmValue === 'all'
        ? t('deferred.cancelAllArmed')
        : (deferredConfirmValue !== null ? t('deferred.cancelArmed') : '')
      const deferredNoticeState = state.deferredNotice
      const deferredAnnounceText = deferredNoticeState && typeof deferredNoticeState.cancelled === 'number' && deferredNoticeState.cancelled > 0
        ? plural(t, 'deferred.cancelled', deferredNoticeState.cancelled)
        : ''
      const deferredArmedKey = 'deferred-armed-' + (deferredConfirmValue === null ? 'none' : String(deferredConfirmValue))
      const deferredNoticeKey = 'deferred-notice-' + (deferredNoticeState ? String(deferredNoticeState.seq) : 'none')
      const retainedNoticeState = state.retainedNotice
      const retainedAnnounceText = retainedNoticeState && typeof retainedNoticeState.count === 'number' && retainedNoticeState.count > 0
        ? plural(t, retainedNoticeState.kind === 'requeue' ? 'deferred.retained.requeued' : 'deferred.retained.forgotten', retainedNoticeState.count)
        : ''
      const retainedNoticeKey = 'retained-notice-' + (retainedNoticeState ? String(retainedNoticeState.seq) : 'none')
      const retainedConfirmState = state.retainedConfirm
      const retainedTargetLabel = (function () {
        if (!retainedConfirmState || retainedConfirmState.action !== 'forget') return ''
        const retainedRows = state.deferred && Array.isArray(state.deferred.retained) ? state.deferred.retained : []
        const record = retainedRows.find(function (row) { return row && row.id === retainedConfirmState.id })
        if (!record || !Array.isArray(record.targets) || record.targets.length === 0) return ''
        return auditTargetsLabel(t, catalog, deferredWorkspaceLabels(inventory), record.targets, 3)
      })()
      const retainedArmedText = retainedConfirmState && retainedConfirmState.action
        ? (retainedConfirmState.action === 'requeue'
          ? t('deferred.retained.requeueArmed')
          : (retainedTargetLabel !== ''
            ? t('deferred.retained.forgetArmedNamed', { target: retainedTargetLabel })
            : t('deferred.retained.forgetArmed')))
        : ''
      const retainedArmedKey = 'retained-armed-' + (retainedConfirmState ? String(retainedConfirmState.action) + ':' + String(retainedConfirmState.id) : 'none')
      // P1 item 4: one-time notice for a startup run that is recent and not acknowledged.
      const startupNotice = inventory ? auditStartupNoticeVisible(inventory.audit) : null
      const showStartupNotice = startupNotice !== null && state.auditNoticeAck !== startupNotice.at

      const page = h('section', { className: 'dsh-cleanup-page', 'aria-label': t('page.title'), ref: pageRef },
        // An array keeps the keys meaningful, so repeating the same announcement
        // remounts the region and is spoken again by screen readers.
        h('div', { key: 'deferred-live-regions', className: 'dsh-cleanup-sr' }, [
          h('div', { key: deferredArmedKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, deferredArmedText),
          h('div', { key: deferredNoticeKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, deferredAnnounceText),
          h('div', { key: retainedArmedKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, retainedArmedText),
          h('div', { key: retainedNoticeKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, retainedAnnounceText),
        ]),
        h('header', { className: 'dsh-cleanup-page-head' },
          h('div', { className: 'dsh-cleanup-page-heading' },
            h('h2', { className: 'dsh-cleanup-page-title', ref: pageTitleRef, tabIndex: -1 }, t('page.title')),
            h('p', { className: 'dsh-cleanup-page-intro' }, t('page.intro')),
            inventory !== null && typeof inventory.generatedAt === 'number' && inventory.generatedAt > 0
              ? h('div', { className: 'dsh-cleanup-page-updated' },
                t('summary.updatedAt', { time: formatTime(inventory.generatedAt) || t('common.none') }))
              : null,
          ),
          h('div', { className: 'dsh-cleanup-page-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost',
              disabled: state.inventoryLoading,
              'aria-busy': state.inventoryLoading === true ? 'true' : undefined,
              onClick: function () { store.refresh() },
            }, state.inventoryLoading === true ? h(Spinner, null) : null, t('page.refresh')),
            // 0.6.3 F: chunked measuring shows progress and can be stopped between chunks.
            state.measuring
              ? h('span', {
                key: 'measure-progress',
                className: 'dsh-cleanup-muted dsh-cleanup-measure-progress',
                role: 'status',
                'aria-live': 'polite',
              },
                h('progress', {
                  value: state.measureProgress?.done ?? 0, max: state.measureProgress?.total || 1,
                  'aria-label': t('page.measure'),
                }),
                t('measure.progress', {
                  done: formatNumber(state.measureProgress ? state.measureProgress.done : 0),
                  total: formatNumber(state.measureProgress ? state.measureProgress.total : 0),
                }))
              : null,
            state.measuring
              ? h('button', {
                key: 'measure-stop',
                type: 'button',
                className: 'dsh-cleanup-btn',
                disabled: state.measureStopRequested,
                onClick: function () { store.stopMeasure() },
              }, t(state.measureStopRequested ? 'measure.stopping' : 'measure.stop'))
              : null,
            !state.measuring && toMeasure.length > 0
              ? h('button', {
                key: 'measure',
                type: 'button',
                className: 'dsh-cleanup-btn' + (sizes.pending.length ? ' dsh-cleanup-btn-accent' : ''),
                disabled: state.inventoryLoading,
                onClick: function () { store.measure(sessionsTab ? { sessionIds: toMeasure } : { workspaceIds: toMeasure }) },
              }, t(!sizes.pending.length ? 'measure.again' : filtered ? 'measure.matches' : 'page.measure'), ' (', formatNumber(toMeasure.length), ')')
              : null,
          ),
        ),
        summaryChips,
        state.measureNotice === 'stopped'
          ? h('div', { key: 'measure-stopped', className: 'dsh-cleanup-muted', role: 'status' }, t('measure.stopped'))
          : null,
        inventory && inventory.truncated
          ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn', role: 'status' },
            h('span', { className: 'dsh-cleanup-banner-text' },
              typeof inventory.sessionListCap === 'number'
                ? t('page.truncated.cap', { count: formatNumber(inventory.sessionListCap) })
                : t('page.truncated')))
          : null,
        banners.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, banners) : null,
        inventory && (inventory.deferred || showStartupNotice)
          ? h(DeferredBanner, {
            t: t,
            state: state,
            store: store,
            catalog: catalog,
            toggleRef: deferredToggleRef,
            retainedHeadingRef: retainedHeadingRef,
            startupNotice: showStartupNotice ? startupNotice : null,
          })
          : null,
        h('div', { className: 'dsh-cleanup-tabs', role: 'tablist', 'aria-label': t('page.title'), ref: tablistRef, onKeyDown: onTabKeyDown }, tabs),
        h('div', {
          className: 'dsh-cleanup-panel',
          role: 'tabpanel',
          id: ids + '-panel',
          'aria-labelledby': ids + '-tab-' + state.tab,
        }, panelContent),
        h('footer', { className: 'dsh-cleanup-page-foot' }, t('page.footer.note')),
      )

      // The sheet-hosted review: painted above the sheet's own panel instead of behind it,
      // so dismissing the review returns to the same tab with the sheet still open.
      return h(React.Fragment, null,
        page,
        h(CleanupDialog, {
          api: api,
          t: t,
          surface: 'settings',
          // The result's "open trash" control needs the page store's tab switch; the overlay copy
          // of the dialog is rendered without one and simply hides the control.
          onOpenTrash: function () { store.setTab('trash') },
        }),
      )
    }

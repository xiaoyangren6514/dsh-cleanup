    /** One-line "last start processed N items (M failed)" summary. */
    /** Processed/skipped/failed counts plus the total item count of one lastRun (F3). */
    function deferredLastRunStats(lastRun) {
      const results = lastRun && Array.isArray(lastRun.results)
        ? lastRun.results.filter(function (result) { return result && typeof result === 'object' })
        : []
      let skipped = 0
      let failed = 0
      let itemTotal = 0
      for (let i = 0; i < results.length; i += 1) {
        const result = results[i]
        if (result.status === 'skipped') skipped += 1
        if (result.status === 'failed') failed += 1
        // F3: count what the entry actually touched — its `items` when it executed,
        // otherwise the targets it attempted — never "one item per result".
        if (Array.isArray(result.items) && result.items.length > 0) itemTotal += result.items.length
        else if (Array.isArray(result.targets) && result.targets.length > 0) itemTotal += result.targets.length
        else itemTotal += 1
      }
      return { results: results, count: results.length, skipped: skipped, failed: failed, itemTotal: itemTotal }
    }

    /** Results worth expanding: skipped/failed, or executed with a failure code (partial failure). */
    function deferredLastRunAttention(results) {
      const attention = []
      for (let i = 0; i < results.length; i += 1) {
        const result = results[i]
        if (!result || typeof result !== 'object') continue
        const persistenceFailed = typeof result.persistenceError === 'string' && result.persistenceError !== ''
        if (persistenceFailed || result.status === 'skipped' || result.status === 'failed' || (typeof result.code === 'string' && result.code !== '')) {
          attention.push(result)
        }
      }
      return attention
    }

    /**
     * Settings-page deferred-deletion notice (task-9).
     *
     * Persistent line above the tabs while the queue is non-empty, an expandable
     * per-entry list with per-entry cancel plus "cancel all" (two-step + cooldown,
     * like the trash purge), an inline error/retry, the last-start summary with an
     * expandable non-success list, and a "Show details" toggle whose button is the
     * focus handoff target after a successful cancel.
     *
     * The cancel/armed/cancelled live announcements live in the always-mounted page
     * (CleanupPage), not here: this component can disappear with the last entry.
     */
    function DeferredBanner(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const catalog = props.catalog
      const ids = useId()
      const listId = ids + '-deferred-list'
      const resultsId = ids + '-deferred-results'
      const inventory = state.inventory
      const inventoryDeferred = inventory && inventory.deferred ? inventory.deferred : null
      const count = inventoryDeferred && typeof inventoryDeferred.count === 'number' && inventoryDeferred.count > 0
        ? inventoryDeferred.count
        : 0
      const retained = state.deferred && Array.isArray(state.deferred.retained) ? state.deferred.retained : []
      const inventoryRetained = inventoryDeferred && typeof inventoryDeferred.retained === 'number' && inventoryDeferred.retained > 0
        ? inventoryDeferred.retained
        : 0
      const retainedCount = retained.length > 0 ? retained.length : inventoryRetained
      const rootRef = useRef(null)
      const retainedConfirm = state.retainedConfirm === undefined ? null : state.retainedConfirm
      const retainedBusy = state.retainedActionBusy !== null && state.retainedActionBusy !== undefined
      const retainedLoaded = state.deferredLoaded === true
      const lastRun = (state.deferred && state.deferred.lastRun) || (inventoryDeferred && inventoryDeferred.lastRun) || null
      const lastRunStats = deferredLastRunStats(lastRun)
      const attention = deferredLastRunAttention(lastRunStats.results)
      const confirmValue = state.deferredConfirm === undefined ? null : state.deferredConfirm
      const confirmAll = confirmValue === 'all'
      const busy = state.deferredActionBusy !== null && state.deferredActionBusy !== undefined
      const expanded = state.deferredExpanded === true
      const detailsExpanded = state.deferredLastRunExpanded === true
      const entries = state.deferred && Array.isArray(state.deferred.entries) ? state.deferred.entries : []
      const workspaceLabels = deferredWorkspaceLabels(inventory)

      // Same disarm contract as the trash purge: outside click, Escape, window blur.
      // Called unconditionally (hooks order) and inert while nothing is armed.
      useEffect(function () {
        if (confirmValue === null || typeof document === 'undefined') return undefined
        function insideArmedControl(node) {
          return !!(node && typeof node.closest === 'function' && node.closest('[data-dsh-cleanup-deferred-confirm]'))
        }
        function handlePointerDown(event) {
          if (insideArmedControl(event.target)) return
          store.setDeferredConfirm(null)
        }
        function handleKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') store.setDeferredConfirm(null)
        }
        function handleWindowBlur() { store.setDeferredConfirm(null) }
        document.addEventListener('mousedown', handlePointerDown, true)
        document.addEventListener('keydown', handleKeyDown, true)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('blur', handleWindowBlur)
        }
        return function () {
          document.removeEventListener('mousedown', handlePointerDown, true)
          document.removeEventListener('keydown', handleKeyDown, true)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('blur', handleWindowBlur)
          }
        }
      }, [confirmValue, store])

      // The retained arm follows the same disarm contract as the queue cancel arm.
      useEffect(function () {
        if (retainedConfirm === null || typeof document === 'undefined') return undefined
        function insideArmedControl(node) {
          return !!(node && typeof node.closest === 'function' && node.closest('[data-dsh-cleanup-retained-confirm]'))
        }
        function handlePointerDown(event) {
          if (insideArmedControl(event.target)) return
          store.setRetainedConfirm(null)
        }
        function handleKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') store.setRetainedConfirm(null)
        }
        function handleWindowBlur() { store.setRetainedConfirm(null) }
        document.addEventListener('mousedown', handlePointerDown, true)
        document.addEventListener('keydown', handleKeyDown, true)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('blur', handleWindowBlur)
        }
        return function () {
          document.removeEventListener('mousedown', handlePointerDown, true)
          document.removeEventListener('keydown', handleKeyDown, true)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('blur', handleWindowBlur)
          }
        }
      }, [retainedConfirm, store])

      // P1-6 (0.7.0): arming puts keyboard focus on the paired Cancel button, so a held Enter/Space
      // cannot confirm a second time. Both arms are separate states, so each owns its own focus
      // move; `autoFocus` stays as the mount-time fallback.
      useEffect(function () {
        if (confirmValue === null) return undefined
        focusArmedDisarm(rootRef.current, 'deferred')
        return undefined
      }, [confirmValue])
      useEffect(function () {
        if (retainedConfirm === null) return undefined
        focusArmedDisarm(rootRef.current, 'retained')
        return undefined
      }, [retainedConfirm])

      // F8: an armed "cancel all" must not survive the queue emptying (or this banner
      // unmounting) — otherwise one later click would cancel a newly queued batch.
      useEffect(function () {
        if (count > 0) return undefined
        if (confirmValue !== null) store.setDeferredConfirm(null)
        return undefined
      }, [count, confirmValue, store])
      useEffect(function () {
        return function () {
          let snapshot = null
          try { snapshot = store.getSnapshot ? store.getSnapshot() : null } catch (error) { snapshot = null }
          if (snapshot && snapshot.deferredConfirm !== null && snapshot.deferredConfirm !== undefined) {
            try { store.setDeferredConfirm(null) } catch (error) { /* page is being disposed */ }
          }
        }
      }, [store])

      const startupNotice = props.startupNotice
      if (count <= 0 && lastRunStats.count === 0 && retainedCount <= 0 && !startupNotice) return null

      const showQueue = count > 0 || retainedCount > 0
      const showHead = showQueue || startupNotice
      const headText = []
      if (count > 0) headText.push(h('span', { key: 'queued' }, plural(t, 'deferred.notice', count)))
      if (retainedCount > 0) {
        if (count > 0) headText.push(h(Sep, { key: 'retained-sep' }))
        headText.push(h('span', { key: 'retained', className: 'dsh-cleanup-deferred-listsum' }, plural(t, 'deferred.retainedNotice', retainedCount)))
      }
      if (startupNotice) {
        if (headText.length > 0) headText.push(h(Sep, { key: 'startup-sep' }))
        headText.push(h('span', { key: 'startup' }, t('audit.notice.title'), ' ', t('audit.notice.body', {
          applied: formatNumber(startupNotice.applied),
          skipped: formatNumber(startupNotice.skipped),
          failed: formatNumber(startupNotice.failed),
        })))
      }
      const head = showHead
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn dsh-cleanup-deferred-banner', key: 'notice' },
          h('span', { className: 'dsh-cleanup-banner-text' }, headText),
          h('div', { className: 'dsh-cleanup-item-actions' },
            showQueue ? h('button', {
              key: 'toggle',
              ref: props.toggleRef,
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              'aria-expanded': expanded ? 'true' : 'false',
              'aria-controls': listId,
              onClick: function () { store.toggleDeferredExpanded() },
            }, expanded ? t('deferred.hide') : t('deferred.show')) : null,
            startupNotice ? h('button', {
              type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              onClick: function () { store.setTab('settings') },
            }, t('audit.notice.link')) : null,
            startupNotice ? h('button', {
              type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
              onClick: function () { store.dismissAuditNotice(startupNotice.at) },
            }, t('audit.notice.dismiss')) : null,
            confirmAll
              ? h('button', {
                key: 'disarm-all',
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                'data-dsh-cleanup-deferred-confirm': 'all',
                'data-dsh-cleanup-disarm': 'deferred',
                autoFocus: true,
                onClick: function () { store.setDeferredConfirm(null) },
              }, t('action.cancel'))
              : null,
            count > 0
              ? h('button', {
                key: 'cancel-all',
                type: 'button',
                // P3: cancelling a scheduled deletion is protective, not destructive; the danger
                // styling belongs to the deletion, not to calling it off.
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                disabled: busy,
                'data-dsh-cleanup-deferred-confirm': confirmAll ? 'all' : undefined,
                onKeyDown: ignoreRepeatedActivation,
                onClick: function () { store.requestDeferredCancelAll() },
              }, confirmAll ? t('deferred.cancelAllConfirm') : t('deferred.cancelAll'))
              : null,
          ),
        )
        : null

      const errorBanner = (state.deferredActionError || state.retainedActionError)
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert', key: 'error' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.retainedActionError || state.deferredActionError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () {
              if (state.retainedActionError) store.retryRetainedAction()
              else store.retryDeferredAction()
            },
          }, t('action.retry')),
        )
        : null

      // F3: one-line last-start summary + expandable non-successful results.
      let lastRunBlock = null
      if (lastRunStats.count > 0) {
        const lineChildren = [
          h('span', { key: 'processed' }, plural(t, 'deferred.lastRun', lastRunStats.count, {
            items: plural(t, 'deferred.lastRunItems', lastRunStats.itemTotal),
          })),
        ]
        if (lastRunStats.skipped > 0) {
          lineChildren.push(h(Sep, { key: 'sep-skipped' }))
          lineChildren.push(h('span', { key: 'skipped' }, plural(t, 'deferred.lastRunSkipped', lastRunStats.skipped)))
        }
        if (lastRunStats.failed > 0) {
          lineChildren.push(h(Sep, { key: 'sep-failed' }))
          lineChildren.push(h('span', { key: 'failed' }, plural(t, 'deferred.lastRunFailed', lastRunStats.failed)))
        }
        // P3: the last-run summary, its details toggle and the details list share one visibility
        // condition, so the toggle can never appear under a summary header that is not rendered.
        const showLastRunDetails = !startupNotice && (!showQueue || expanded)
        const blockChildren = []
        if (showLastRunDetails) {
          blockChildren.push(h('div', { className: 'dsh-cleanup-deferred-lastrun', role: 'status', key: 'line' }, lineChildren))
        }
        if (lastRun && typeof lastRun.persistenceError === 'string' && lastRun.persistenceError !== '') {
          blockChildren.push(h('div', { className: 'dsh-cleanup-muted', key: 'persistence' },
            t('deferred.persistenceError', { error: lastRun.persistenceError.slice(0, 160) })))
        }
        if (showLastRunDetails && attention.length > 0) {
          blockChildren.push(h('div', { className: 'dsh-cleanup-deferred-lastrun-actions', key: 'toggle' },
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm dsh-cleanup-btn-ghost',
              'aria-expanded': detailsExpanded ? 'true' : 'false',
              'aria-controls': resultsId,
              onClick: function () { store.toggleDeferredLastRunExpanded() },
            }, detailsExpanded ? t('deferred.hideDetails') : t('deferred.showDetails')),
          ))
        }
        if (showLastRunDetails && detailsExpanded && attention.length > 0) {
          blockChildren.push(h('ul', { className: 'dsh-cleanup-deferred-results', key: 'results', id: resultsId },
            attention.map(function (result, index) {
              const status = typeof result.status === 'string' && result.status !== '' ? result.status : 'failed'
              const statusKey = 'deferred.status.' + status
              const statusText = hasKey(statusKey) ? t(statusKey) : status
              const targets = Array.isArray(result.targets) ? result.targets : []
              const shownTargets = targets.slice(0, DEFERRED_TARGETS_MAX)
              const hiddenTargets = targets.length - shownTargets.length
              const detail = localizedCode(t, 'error', result.code, result.reason)
              const tone = status === 'failed' ? 'error' : 'warn'
              const persistenceError = typeof result.persistenceError === 'string' && result.persistenceError !== ''
                ? result.persistenceError.slice(0, 160)
                : null
              return h('li', { className: 'dsh-cleanup-deferred-result', key: 'result-' + index },
                h('div', { className: 'dsh-cleanup-deferred-result-head' },
                  h(Badge, { tone: tone }, statusText),
                  h('span', { className: 'dsh-cleanup-deferred-result-detail' }, detail),
                ),
                // 0.6.3 B2/H: the queue write failed, so the entry may run again next start.
                persistenceError !== null
                  ? h('div', { className: 'dsh-cleanup-muted' }, t('deferred.persistenceError', { error: persistenceError }))
                  : null,
                h('div', { className: 'dsh-cleanup-item-meta' },
                  h('span', null, t('deferred.mode', { mode: deferredModeText(t, result.mode) })),
                  shownTargets.length > 0 ? h(Sep, null) : null,
                  shownTargets.map(function (target, targetIndex) {
                    return h('span', { key: 'target-' + targetIndex }, deferredTargetLabel(t, catalog, workspaceLabels, target))
                  }),
                  hiddenTargets > 0
                    ? h('span', { className: 'dsh-cleanup-muted' }, plural(t, 'deferred.moreTargets', hiddenTargets))
                    : null,
                ),
              )
            }),
          ))
        }
        if (blockChildren.length > 0) lastRunBlock = h('div', { className: 'dsh-cleanup-deferred-lastrun-block', key: 'last-run' }, blockChildren)
      }

      let list = null
      let listSummary = null
      if (count > 0 && expanded) {
        if (state.deferredLoaded !== true && state.deferredLoading === true) {
          list = h('div', { className: 'dsh-cleanup-list', key: 'loading', 'aria-busy': 'true' },
            h('div', { className: 'dsh-cleanup-sr' }, t('deferred.loading')),
            h(Skeleton, { lines: 2 }),
          )
        } else if (state.deferredLoaded !== true && state.deferredError) {
          list = h('div', { key: 'load-error' }, renderErrorBlock(t, state.deferredError, function () { store.loadDeferred() }))
        } else if (entries.length === 0) {
          list = h('div', { className: 'dsh-cleanup-empty', key: 'empty' }, t('deferred.empty'))
        } else {
          let totalTargets = 0
          for (let i = 0; i < entries.length; i += 1) {
            totalTargets += Array.isArray(entries[i].targets) ? entries[i].targets.length : 0
          }
          listSummary = h('div', { className: 'dsh-cleanup-deferred-listsum', key: 'summary' },
            plural(t, 'deferred.listTargets', totalTargets))
          list = h('ul', { className: 'dsh-cleanup-deferred-list', key: 'list' },
            entries.map(function (entry, entryIndex) {
              const targets = Array.isArray(entry.targets) ? entry.targets : []
              const shownTargets = targets.slice(0, DEFERRED_TARGETS_MAX)
              const hiddenTargets = targets.length - shownTargets.length
              const entryTitle = plural(t, 'deferred.entryTitle', targets.length)
              const targetsId = listId + '-entry-' + entryIndex + '-targets'
              const confirming = confirmValue === entry.id
              const entryBusy = busy && state.deferredActionBusy === entry.id
              // P3: say what is being called off (the scheduled deletion), not a bare "Cancel".
              const cancelAction = confirming ? t('deferred.cancelEntryConfirm') : t('deferred.cancelEntry')
              return h('li', { className: 'dsh-cleanup-deferred-entry', key: entry.id || 'entry-' + entryIndex },
                h('div', { className: 'dsh-cleanup-deferred-entry-main' },
                  h('div', { className: 'dsh-cleanup-item-meta' },
                    h('span', null, t('deferred.queuedAt', { time: formatTime(entry.queuedAt) || t('common.none') })),
                    h(Sep, null),
                    h('span', null, t('deferred.mode', { mode: deferredModeText(t, entry.mode) })),
                    h(Sep, null),
                    h('span', null, entryTitle),
                  ),
                  // F6: the cancel button points at this list for its full target context.
                  h('div', { className: 'dsh-cleanup-item-meta', id: targetsId },
                    shownTargets.map(function (target, targetIndex) {
                      return h('span', { key: 'target-' + targetIndex }, deferredTargetLabel(t, catalog, workspaceLabels, target))
                    }),
                    hiddenTargets > 0
                      ? h('span', { className: 'dsh-cleanup-muted' }, plural(t, 'deferred.moreTargets', hiddenTargets))
                      : null,
                  ),
                ),
                h('div', { className: 'dsh-cleanup-item-actions' },
                  confirming
                    ? h('button', {
                      key: 'disarm',
                      type: 'button',
                      className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                      disabled: busy,
                      'data-dsh-cleanup-deferred-confirm': entry.id,
                      'data-dsh-cleanup-disarm': 'deferred',
                      'aria-describedby': targetsId,
                      autoFocus: true,
                      onClick: function () { store.setDeferredConfirm(null) },
                    }, t('action.cancel'))
                    : null,
                  h('button', {
                    key: 'cancel',
                    type: 'button',
                    className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                    disabled: busy || (confirmAll && !confirming),
                    'data-dsh-cleanup-deferred-confirm': confirming ? entry.id : undefined,
                    'aria-label': t('a11y.rowAction', { action: cancelAction, title: entryTitle }),
                    'aria-describedby': targetsId,
                    onKeyDown: ignoreRepeatedActivation,
                    onClick: function () { store.requestDeferredCancel(entry.id) },
                  }, entryBusy ? t('common.working') : cancelAction),
                ),
              )
            }),
          )
        }
      }

      // P1 item 3: skipped/failed entries kept from the last startup run. Requeue moves
      // one back into the active queue; forgetting goes through the same cancel route.
      let retainedSection = null
      if (expanded && (retainedCount > 0 || retainedLoaded)) {
        if (retained.length === 0) {
          retainedSection = h('div', { className: 'dsh-cleanup-deferred-retained', key: 'retained' },
            h('div', {
              className: 'dsh-cleanup-section-title',
              ref: props.retainedHeadingRef,
              tabIndex: -1,
              'data-dsh-cleanup-retained-heading': '',
            }, t('deferred.retained.title')),
            h('div', { className: 'dsh-cleanup-empty' }, t('deferred.retained.empty')),
          )
        } else {
          retainedSection = h('div', { className: 'dsh-cleanup-deferred-retained', key: 'retained' },
            h('div', {
              className: 'dsh-cleanup-section-title',
              ref: props.retainedHeadingRef,
              tabIndex: -1,
              'data-dsh-cleanup-retained-heading': '',
            }, t('deferred.retained.title')),
            h('ul', { className: 'dsh-cleanup-deferred-list' }, retained.map(function (record, recordIndex) {
              const targets = Array.isArray(record.targets) ? record.targets : []
              const shownTargets = targets.slice(0, DEFERRED_TARGETS_MAX)
              const hiddenTargets = targets.length - shownTargets.length
              const statusText = t(record.status === 'failed' ? 'deferred.status.failed' : 'deferred.status.skipped')
              const statusTone = record.status === 'failed' ? 'error' : 'warn'
              const detailText = localizedCode(t, 'error', record.code, record.reason !== '' ? record.reason : statusText)
              const summary = auditTargetsLabel(t, catalog, workspaceLabels, targets, DEFERRED_TARGETS_MAX)
              const rowTitleText = summary !== '' ? summary : plural(t, 'deferred.entryTitle', targets.length)
              const armedAction = retainedConfirm && retainedConfirm.id === record.id ? retainedConfirm.action : null
              const entryBusy = retainedBusy && state.retainedActionBusy.entryId === record.id
              const anyBusy = retainedBusy || busy
              const targetsId = listId + '-retained-' + recordIndex + '-targets'
              const requeueLabel = armedAction === 'requeue' ? t('deferred.retained.requeueConfirm') : t('deferred.retained.requeue')
              const forgetLabel = armedAction === 'forget' ? t('deferred.retained.forgetConfirm') : t('deferred.retained.forget')
              return h('li', {
                className: 'dsh-cleanup-deferred-entry',
                key: 'retained-' + record.id,
                'data-dsh-cleanup-retained-row': record.id,
              },
                h('div', { className: 'dsh-cleanup-deferred-entry-main' },
                  h('div', { className: 'dsh-cleanup-item-head' },
                    h(Badge, { tone: statusTone }, statusText),
                    h('span', { className: 'dsh-cleanup-item-title' }, plural(t, 'deferred.entryTitle', targets.length)),
                    h('span', { className: 'dsh-cleanup-deferred-listsum' },
                      t('deferred.retainedAt', { time: formatTime(record.at) || t('common.none') })),
                    h(Sep, null),
                    h('span', { className: 'dsh-cleanup-deferred-listsum' }, t('deferred.mode', { mode: deferredModeText(t, record.mode) })),
                  ),
                  h('div', { className: 'dsh-cleanup-deferred-result-detail' }, detailText),
                  h('div', { className: 'dsh-cleanup-item-meta', id: targetsId },
                    shownTargets.map(function (target, targetIndex) {
                      return h('span', { key: 'target-' + targetIndex }, deferredTargetLabel(t, catalog, workspaceLabels, target))
                    }),
                    hiddenTargets > 0
                      ? h('span', { className: 'dsh-cleanup-muted' }, plural(t, 'deferred.moreTargets', hiddenTargets))
                      : null,
                  ),
                ),
                h('div', { className: 'dsh-cleanup-item-actions' },
                  armedAction !== null
                    ? h('button', {
                      key: 'disarm',
                      type: 'button',
                      className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                      disabled: anyBusy,
                      'data-dsh-cleanup-retained-confirm': armedAction + ':' + record.id,
                      'data-dsh-cleanup-disarm': 'retained',
                      autoFocus: true,
                      onClick: function () { store.setRetainedConfirm(null) },
                    }, t('action.cancel'))
                    : null,
                  h('button', {
                    key: 'requeue',
                    type: 'button',
                    className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                    'data-dsh-cleanup-retained-action': '',
                    disabled: anyBusy || (retainedConfirm !== null && armedAction !== 'requeue'),
                    'data-dsh-cleanup-retained-confirm': armedAction === 'requeue' ? 'requeue:' + record.id : undefined,
                    'aria-label': t('a11y.rowAction', { action: requeueLabel, title: rowTitleText }),
                    'aria-describedby': targetsId,
                    onClick: function () { store.requestRetainedRequeue(record.id) },
                  }, entryBusy && retainedConfirm === null ? t('common.working') : requeueLabel),
                  h('button', {
                    key: 'forget',
                    type: 'button',
                    className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                    disabled: anyBusy || (retainedConfirm !== null && armedAction !== 'forget'),
                    'data-dsh-cleanup-retained-confirm': armedAction === 'forget' ? 'forget:' + record.id : undefined,
                    'aria-label': t('a11y.rowAction', { action: forgetLabel, title: rowTitleText }),
                    'aria-describedby': targetsId,
                    onKeyDown: ignoreRepeatedActivation,
                    onClick: function () { store.requestRetainedForget(record.id) },
                  }, forgetLabel),
                ),
              )
            })),
          )
        }
      }

      return h('div', { className: 'dsh-cleanup-deferred', role: 'group', 'aria-label': t('deferred.section'), ref: rootRef },
        head,
        errorBanner,
        lastRunBlock,
        // aria-controls from the Show toggle must always resolve, so the id lives
        // on a container that exists while the queue or the retained list is non-empty.
        count > 0 || retainedCount > 0 ? h('div', { id: listId }, listSummary, list, retainedSection) : null,
      )
    }

    function TrashPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const trash = state.trash
      const actionError = state.actionError
      const confirmPurge = state.confirmPurge === undefined ? null : state.confirmPurge
      const panelRef = useRef(null)

      // An armed "delete permanently" must be disarmed by an outside click,
      // Escape, or the window losing focus; the cooldown itself lives in the store.
      // This hook must run unconditionally, before the loading early return.
      useEffect(function () {
        if (confirmPurge === null || typeof document === 'undefined') return undefined
        function insideArmedControl(node) {
          return !!(node && typeof node.closest === 'function' && node.closest('[data-dsh-cleanup-confirm]'))
        }
        function handlePointerDown(event) {
          if (insideArmedControl(event.target)) return
          store.setConfirmPurge(null)
        }
        function handleKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') store.setConfirmPurge(null)
        }
        function handleWindowBlur() { store.setConfirmPurge(null) }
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
      }, [confirmPurge, store])

      // P1-6 (0.7.0): when an arming state opens, move keyboard focus to the paired Cancel button.
      // `autoFocus` only fires on mount, and a row's Cancel button can reuse the previous button
      // node, so focus is moved explicitly after the armed render commits.
      useEffect(function () {
        if (confirmPurge === null) return undefined
        focusArmedDisarm(panelRef.current)
        return undefined
      }, [confirmPurge])

      if (!trash) {
        if (state.trashError) return renderErrorBlock(t, state.trashError, function () { store.loadTrash() })
        if (state.inventoryError) return renderErrorBlock(t, state.inventoryError, function () { store.loadInventory() })
        return h('div', { className: 'dsh-cleanup-list', 'aria-busy': 'true' },
          h('div', { className: 'dsh-cleanup-sr' }, t('page.loading')),
          h(Skeleton, { lines: 3 }),
        )
      }

      const entries = Array.isArray(trash.entries) ? trash.entries : []
      const totals = trash.totals && typeof trash.totals === 'object' ? trash.totals : {}
      const confirmAll = confirmPurge === 'all'
      const confirmSuggested = confirmPurge === 'suggest'
      const confirmRetry = confirmPurge === 'retry'
      const busy = state.actionBusy !== null && state.actionBusy !== undefined
      const loading = state.trashLoading === true
      const purgeReview = state.purgeReview
      const preparing = state.purgePreviewLoading === true
      const total = Number.isSafeInteger(totals.entries) ? totals.entries : entries.length

      // P1 item 2: lifecycle warnings from `inventory.trash` (never auto-deletes). The
      // configured limits come from the settings tab's fetch when it has landed.
      const inventoryTrash = state.inventory && state.inventory.trash ? state.inventory.trash : null
      const overRetention = !!(inventoryTrash && inventoryTrash.overRetention === true)
      const overCapacity = !!(inventoryTrash && inventoryTrash.overCapacity === true)
      const retentionWarned = overRetention || overCapacity
      const settingsValues = state.settings && typeof state.settings === 'object' ? state.settings : null
      const configuredMaxBytes = settingsValues && typeof settingsValues.trashMaxBytes === 'number' ? settingsValues.trashMaxBytes : null
      const configuredMaxDays = settingsValues && typeof settingsValues.trashRetentionDays === 'number' ? settingsValues.trashRetentionDays : null
      const oldestAgeDays = trashAgeDays(inventoryTrash && inventoryTrash.oldestMovedAt)
      const suggestedIds = inventoryTrash && Array.isArray(inventoryTrash.suggestedEntryIds)
        ? inventoryTrash.suggestedEntryIds
        : []
      const suggestedCount = confirmSuggested ? (state.purgeSuggestedIds?.length ?? 0) : suggestedIds.length

      function entryTitle(entry) {
        if (!entry) return ''
        if (typeof entry.title === 'string' && entry.title !== '') return entry.title
        return baseName(entry.originalPath)
      }

      let armedTitle = ''
      for (let i = 0; i < entries.length; i += 1) {
        if (String(entries[i].id) === confirmPurge) { armedTitle = entryTitle(entries[i]); break }
      }

      const inventoryOpenPath = !!(state.inventory && state.inventory.capabilities && state.inventory.capabilities.openPath === true)
      const searching = state.trashQuery.trim() !== ''
      const maximum = entries.reduce(function (max, entry) { return Math.max(max, entry.bytes || 0) }, 0)
      const showSearch = total > 0 || state.trashQuery !== '' || (inventoryTrash?.entries ?? 0) > 0
      const canOfferEmpty = !searching && !state.trashError && (total > 0 || (inventoryTrash?.entries ?? 0) > 0)
      const toolbar = showSearch ? h('div', { className: 'dsh-cleanup-toolbar dsh-cleanup-filters' },
        h('label', { className: 'dsh-cleanup-toolbar-field dsh-cleanup-search' },
          h('span', null, t('trash.search')),
          h('input', {
            type: 'search', className: 'dsh-cleanup-input dsh-cleanup-input-sm dsh-cleanup-search-input',
            placeholder: t('sessions.searchPlaceholder'), disabled: busy,
            value: state.trashQuery ?? '', onChange: function (event) { store.setTrashQuery(event.target.value) },
          }),
        ),
        h('label', { className: 'dsh-cleanup-toolbar-field' },
          h('span', null, t('sessions.sort.label')),
          h('select', {
            className: 'dsh-cleanup-select', value: state.trashSort ?? 'newest', disabled: busy,
            onChange: function (event) { store.setTrashSort(event.target.value) },
          },
            h('option', { value: 'newest' }, t('trash.sort.newest')),
            h('option', { value: 'oldest' }, t('trash.sort.oldest')),
            h('option', { value: 'largest' }, t('sessions.sort.largest')),
            h('option', { value: 'title' }, t('trash.sort.title')),
          ),
        ),
      ) : null
      const head = h('div', { className: 'dsh-cleanup-panel-head' },
        h('span', { role: 'status' }, loading ? t('page.loading') : state.trashError ? null : plural(t, searching ? 'trash.matches' : 'trash.summary', total, {
          size: (trash.bytesComplete === false || trash.truncated && trash.nextOffset === null ? '≥ ' : '') + formatBytes(totals.bytes),
        })),
        searching
          ? h('button', { type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm', disabled: busy,
            onClick: function () { store.setTrashQuery('') } }, t('action.clearSearch'))
          : inventoryOpenPath || canOfferEmpty || confirmAll
          ? h('div', { className: 'dsh-cleanup-item-actions' },
            // 0.6.0 "Open": the Trash tab header opens the Host's projection-cache directory
            // (`kind: "cache"`, no id — the Host resolves it, never a path).
            inventoryOpenPath
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                'aria-label': t('open.cacheNamed'),
                onClick: function () { store.openPath('cache', '') },
              }, t('open.cache'))
              : null,
            confirmAll
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn',
                'data-dsh-cleanup-confirm': 'all',
                'data-dsh-cleanup-disarm': 'all',
                autoFocus: true,
                onClick: function () { store.setConfirmPurge(null) },
              }, t('action.cancel'))
              : null,
            canOfferEmpty || confirmAll
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-danger dsh-cleanup-btn-sm',
                disabled: busy || loading || preparing || purgeReview?.entries === 0 || !!state.trashError,
                'data-dsh-cleanup-confirm': confirmAll ? 'all' : undefined,
                onKeyDown: ignoreRepeatedActivation,
                onClick: function () { store.requestPurgeAll() },
              }, preparing ? t('common.working') : t(confirmAll ? 'action.emptyTrashConfirm' : 'action.emptyTrash'))
              : null,
          )
          : null,
      )

      const purgeReviewNotice = confirmAll
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn', role: 'status', 'data-dsh-cleanup-confirm': 'all' },
          h('div', { className: 'dsh-cleanup-banner-text' },
            preparing ? t('trash.purgePreviewLoading')
              : (purgeReview?.entries > 0 ? t('trash.purgeReviewed', {
                count: formatNumber(purgeReview.entries), size: formatBytes(purgeReview.bytes),
              }) : t('page.empty.trash'))))
        : null
      const armedNotice = confirmAll || confirmRetry ? '' : (confirmSuggested
          ? plural(t, 'trash.retention.armed', suggestedCount)
          : (confirmPurge !== null ? t('trash.purgeArmed', { title: armedTitle || t('common.none') }) : ''))
      const actionNotice = state.actionNotice
      let actionNoticeText = ''
      // What a 0.6.3 restore reports beyond the rename: re-registration, pinned/archived state and
      // any Host warnings. The announcement carries them, and the visible block below repeats the
      // same facts for sighted users (the live region alone is invisible).
      const restoreExtras = []
      let restoreNoticeBlock = null
      let purgeNoticeBlock = null
      if (actionNotice && actionNotice.kind === 'restored') {
        actionNoticeText = t('trash.announce.restored', { title: actionNotice.title || t('common.none') })
        if (actionNotice.reRegistered === true) restoreExtras.push(t('trash.restored.reRegistered'))
        if (actionNotice.workspaceAttached === true) restoreExtras.push(t('trash.restored.workspaceAttached'))
        if (actionNotice.orderRestored === true) restoreExtras.push(t('trash.restored.order'))
        if (actionNotice.membersRestored && actionNotice.membersRestored.total > 0) {
          restoreExtras.push(t('trash.restored.members', {
            attached: formatNumber(actionNotice.membersRestored.attached), total: formatNumber(actionNotice.membersRestored.total),
          }))
          if (actionNotice.membersRestored.omitted > 0) {
            restoreExtras.push(plural(t, 'trash.restored.membersOmitted', actionNotice.membersRestored.omitted))
          }
        }
        // `stateRestored` reports the values that came back, so a false/false pair is a recorded
        // "was neither pinned nor archived" state, not a restored set: only mention what is true.
        const stateRestored = actionNotice.stateRestored && typeof actionNotice.stateRestored === 'object'
          ? actionNotice.stateRestored
          : null
        if (stateRestored !== null && stateRestored.pinned === true) restoreExtras.push(t('trash.restored.statePinned'))
        if (stateRestored !== null && stateRestored.archived === true) restoreExtras.push(t('trash.restored.stateArchived'))
        if (restoreExtras.length > 0) actionNoticeText += ' · ' + restoreExtras.join(' · ')
        const warnings = Array.isArray(actionNotice.warnings) ? actionNotice.warnings : []
        const warningTexts = []
        for (let i = 0; i < warnings.length && i < TRASH_RESTORE_WARNINGS_MAX; i += 1) {
          const text = warningText(t, warnings[i])
          if (text !== '') warningTexts.push(text)
        }
        // The live region must carry the warnings too: a sighted user sees the block below, a screen
        // reader user only hears this announcement.
        const restoreLines = [h('span', { key: 'base', className: 'dsh-cleanup-muted' }, actionNoticeText)]
        if (warningTexts.length > 0) actionNoticeText += ' · ' + warningTexts.join(' · ')
        if (typeof actionNotice.restoredTo === 'string' && actionNotice.restoredTo !== '') {
          restoreLines.push(h('div', {
            className: 'dsh-cleanup-path',
            key: 'to',
            title: actionNotice.restoredTo,
          }, t('trash.restored.to', { path: middleEllipsis(actionNotice.restoredTo, 72) })))
        }
        for (let i = 0; i < warningTexts.length; i += 1) {
          restoreLines.push(h('div', { className: 'dsh-cleanup-muted', key: 'warn-' + i }, warningTexts[i]))
        }
        restoreNoticeBlock = h('div', {
          className: 'dsh-cleanup-restore-notice',
          key: 'restore-notice',
        }, restoreLines)
      } else if (actionNotice && actionNotice.kind === 'purged') {
        actionNoticeText = plural(t, 'trash.announce.purged', actionNotice.count)
        const failures = Array.isArray(actionNotice.failures) ? actionNotice.failures : []
        const missing = actionNotice.missing || 0
        if (missing > 0) actionNoticeText += ' · ' + t('trash.purgeMissing', { count: formatNumber(missing) })
        if (failures.length > 0) actionNoticeText += ' · ' + t('trash.purgeFailed', { count: formatNumber(failures.length) })
        const titles = new Map(entries.map(function (entry) { return [entry.id, entryTitle(entry)] }))
        const shownFailures = failures.slice(0, TRASH_PAGE_SIZE)
        purgeNoticeBlock = h('div', { className: failures.length > 0 ? 'dsh-cleanup-banner dsh-cleanup-banner-warn' : 'dsh-cleanup-restore-notice' },
          h('div', { className: 'dsh-cleanup-banner-text' },
            h('div', null, actionNoticeText),
            failures.length > 0 ? h('details', { className: 'dsh-cleanup-blocker-targets' },
              h('summary', null, t('trash.purgeFailureDetails')),
              h('ul', null, shownFailures.map(function (row) {
                return h('li', { key: row.id }, titles.get(row.id) || row.id, ' · ', localizedCode(t, 'error', row.code, row.message))
              })),
              failures.length > shownFailures.length ? h('p', { className: 'dsh-cleanup-muted' }, t('trash.purgeFailureLimit', {
                count: formatNumber(shownFailures.length),
              })) : null,
            ) : null,
          ),
          confirmRetry ? h('span', { role: 'status', 'data-dsh-cleanup-confirm': 'retry' },
            plural(t, 'trash.purgeRetryNotice', failures.length)) : null,
          confirmRetry ? h('button', {
          type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm', 'data-dsh-cleanup-confirm': 'retry',
            'data-dsh-cleanup-disarm': 'retry',
            autoFocus: true,
            onClick: function () { store.setConfirmPurge(null) },
          }, t('action.cancel')) : null,
          failures.length > 0 ? h('button', {
            type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm' + (confirmRetry ? ' dsh-cleanup-btn-danger' : ''),
            disabled: busy || loading || !!state.trashError || confirmAll,
            'data-dsh-cleanup-confirm': confirmRetry ? 'retry' : undefined,
            onKeyDown: ignoreRepeatedActivation,
            onClick: function () { store.retryPurgeFailures() },
          }, t(confirmRetry ? 'action.purgeConfirm' : 'trash.purgeRetryFailed')) : null,
        )
      }
      // Two sr-only polite live regions. The armed-region key changes
      // with the armed target so a repeated arming is announced again.
      const armedStatus = h('div', {
        key: 'armed-' + (confirmPurge === null ? 'none' : String(confirmPurge)),
        className: 'dsh-cleanup-sr',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
      }, armedNotice)
      const actionStatus = h('div', {
        key: 'notice-' + (actionNotice ? String(actionNotice.seq) : 'none'),
        className: 'dsh-cleanup-sr',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
      }, actionNoticeText)

      const errorBanners = []
      if (actionError) {
        errorBanners.push(h('div', {
          key: 'action-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert',
        },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, actionError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.retryAction() },
          }, t(store.purgeNeedsRefresh() ? 'page.refresh' : 'action.retry')),
        ))
      }
      if (state.trashError) {
        errorBanners.push(h('div', {
          key: 'trash-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert',
        },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.trashError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.loadTrash() },
          }, t('action.retry')),
        ))
      }

      let retentionBanner = null
      if (retentionWarned) {
        const lines = []
        if (overCapacity) {
          const sizeText = formatBytes(inventoryTrash && typeof inventoryTrash.bytes === 'number' ? inventoryTrash.bytes : 0)
          lines.push(h('div', { key: 'capacity' },
            configuredMaxBytes !== null && configuredMaxBytes > 0
              ? t('trash.retention.capacity', { size: sizeText, max: formatBytes(configuredMaxBytes) })
              : t('trash.retention.capacityGeneric', { size: sizeText })))
        }
        if (overRetention) {
          const days = formatNumber(oldestAgeDays)
          lines.push(h('div', { key: 'age' },
            configuredMaxDays !== null && configuredMaxDays > 0
              ? plural(t, 'trash.retention.age', oldestAgeDays, { days: days, maxDays: formatNumber(configuredMaxDays) })
              : plural(t, 'trash.retention.ageGeneric', oldestAgeDays, { days: days })))
        }
        lines.push(h('div', { key: 'note', className: 'dsh-cleanup-muted' }, t(searching ? 'trash.retention.filtered' : 'trash.retention.note')))
        const retentionActions = []
        if (overCapacity && suggestedCount === 0) {
          retentionActions.push(h('div', { key: 'manual', className: 'dsh-cleanup-muted' }, t('trash.retention.manual')))
        }
        if (suggestedCount > 0 && !searching && !state.trashError) {
          if (confirmSuggested) {
            lines.push(h('strong', { key: 'warning', 'data-dsh-cleanup-confirm': 'suggest' }, armedNotice))
            retentionActions.push(h('button', {
              key: 'cancel', type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              'data-dsh-cleanup-confirm': 'suggest', 'data-dsh-cleanup-disarm': 'suggest', autoFocus: true, onClick: function () { store.setConfirmPurge(null) },
            }, t('action.cancel')))
          }
          retentionActions.push(h('button', {
            key: 'purge-suggested',
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger dsh-cleanup-btn-sm',
            disabled: busy || loading || confirmAll || !!state.trashError,
            'data-dsh-cleanup-confirm': confirmSuggested ? 'suggest' : undefined,
            onKeyDown: ignoreRepeatedActivation,
            onClick: function () { store.requestPurgeSuggested() },
          }, confirmSuggested
            ? t('action.purgeConfirm')
            : plural(t, 'trash.retention.purgeSuggested', suggestedCount)))
        }
        retentionBanner = h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn dsh-cleanup-retention', role: 'status', key: 'retention' },
          h('div', { className: 'dsh-cleanup-banner-text' },
            h('strong', { style: { display: 'block' } }, t('trash.retention.title')),
            lines,
          ),
          retentionActions.length > 0 ? h('div', { className: 'dsh-cleanup-item-actions' }, retentionActions) : null,
        )
      }

      const rows = entries.map(function (entry) {
        const id = String(entry.id)
        const confirming = confirmPurge === id
        const entryBusy = busy && state.actionBusy.entryId === id
         const partial = entry.partialPurge === true
         const restorable = entry.restorable === true && !partial
        // SPEC §4.5 (0.6.3): a workspace-dir entry whose original path came back can still be
        // restored next to it; a session entry never gets this route (the Host refuses it).
         const canRestoreSibling = !restorable && !partial
          && entry.kind === 'workspace-dir'
          && entry.restorableCode === 'RESTORE_ORIGINAL_EXISTS'
        // The restore control is either the ordinary one or the copy route; a session entry never
        // gets the copy route (SPEC §4.5: the Host refuses it for session logs).
        const restoreMode = restorable ? 'original' : (canRestoreSibling ? 'sibling' : null)
        const restoreLabel = restorable ? t('action.restore') : t('action.restoreSibling')
        const rawTitle = typeof entry.title === 'string' && entry.title !== ''
          ? entry.title
          : baseName(entry.originalPath)
        const kindText = entry.kind === 'workspace-dir'
          ? t('dialog.items.workspace')
          : (entry.kind === 'session' ? t('dialog.items.session') : null)
        const title = rawTitle !== '' ? rawTitle : (kindText || t('common.none'))
        const originalPath = typeof entry.originalPath === 'string' ? entry.originalPath : ''
        // A copy-able workspace explains itself through the button; the "cannot be restored" reason
        // would contradict the control offered right next to it (SPEC §4.5).
         const restoreNote = partial ? t('trash.partialPurge') : restorable || canRestoreSibling
          ? null
          : localizedCode(t, 'error', entry.restorableCode, t('trash.restoreUnavailable'))
        return h('div', { className: 'dsh-cleanup-item dsh-cleanup-trash-item', key: id },
          h('div', { className: 'dsh-cleanup-item-main' },
            h('div', { className: 'dsh-cleanup-item-head' },
              h('span', { className: 'dsh-cleanup-item-title', title: title }, title),
              kindText ? h(Badge, { tone: 'idle' }, kindText) : null,
              entry.origin === 'subagent' ? h(Badge, { tone: 'idle' }, t('badge.subagent')) : null,
              restorable || canRestoreSibling ? null : h(Badge, { tone: 'warn' }, t('trash.restoreUnavailable')),
            ),
            originalPath !== ''
              ? h('div', { className: 'dsh-cleanup-path', title: originalPath }, middleEllipsis(originalPath, 64))
              : null,
            h('div', { className: 'dsh-cleanup-item-meta' },
              h('span', null, t('trash.movedAt') + ' ' + (formatTime(entry.movedAt) || t('common.none'))),
              typeof entry.parentSessionId === 'string' && entry.parentSessionId !== ''
                ? h('span', {
                  className: 'dsh-cleanup-muted',
                  title: entry.parentSessionId,
                }, t('trash.parentSession', { id: shortId(entry.parentSessionId) }))
                : null,
              restoreNote ? h('span', { className: 'dsh-cleanup-muted' }, restoreNote) : null,
            ),
          ),
          h(RowSize, { t, bytes: entry.bytes, maximum, truncated: entry.bytesTruncated }, t('measure.unmeasured')),
          h('div', { className: 'dsh-cleanup-item-actions' },
            inventoryOpenPath ? h(OpenFolderButton, { t, title, onClick: function () { store.openPath('trash', id) } }) : null,
            confirmAll ? null : (confirming
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                   disabled: busy || loading,
                'data-dsh-cleanup-confirm': id,
                'data-dsh-cleanup-disarm': id,
                autoFocus: true,
                onClick: function () { store.setConfirmPurge(null) },
              }, t('action.cancel'))
              : (restoreMode !== null
                ? h('button', {
                  type: 'button',
                  className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
               disabled: busy || loading || confirmAll,
                  'aria-label': t('a11y.rowAction', { action: restoreLabel, title: title }),
                  onClick: function () { store.restoreEntry(id, restoreMode) },
                }, entryBusy ? t('common.working') : restoreLabel)
                : null)),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm ' + (confirming ? 'dsh-cleanup-btn-danger' : 'dsh-cleanup-purge'),
              disabled: busy || confirmAll,
              'data-dsh-cleanup-confirm': confirming ? id : undefined,
              onKeyDown: ignoreRepeatedActivation,
              'aria-label': t('a11y.rowAction', {
                action: confirming ? t('action.purgeConfirm') : t('action.purge'),
                title: title,
              }),
              onClick: function () { store.requestPurge(id) },
            }, confirming ? t('action.purgeConfirm') : t('action.purge')),
          ),
          confirming ? h('div', { className: 'dsh-cleanup-purge-warning', 'data-dsh-cleanup-confirm': id, 'aria-hidden': true }, armedNotice) : null,
        )
      })

      const offset = trash.offset ?? 0
      const paging = !loading && (offset > 0 || trash.nextOffset != null)
        ? h('nav', { className: 'dsh-cleanup-toolbar', 'aria-label': t('trash.pagination') },
          h('button', {
            type: 'button', className: 'dsh-cleanup-btn', disabled: busy || offset === 0,
            onClick: function () { store.setTrashOffset(Math.max(0, offset - TRASH_PAGE_SIZE)) },
          }, t('trash.previousPage')),
          h('span', { className: 'dsh-cleanup-muted' }, t('trash.pageRange', {
            first: formatNumber(offset + 1), last: formatNumber(offset + entries.length), total: formatNumber(total),
          })),
          h('button', {
            type: 'button', className: 'dsh-cleanup-btn', disabled: busy || trash.nextOffset == null,
            onClick: function () { store.setTrashOffset(trash.nextOffset) },
          }, t('trash.nextPage')),
        ) : null
      return h('div', { className: 'dsh-cleanup-panel', ref: panelRef }, armedStatus, actionStatus,
        toolbar, head, purgeReviewNotice, restoreNoticeBlock, purgeNoticeBlock, errorBanners, retentionBanner,
        state.trashError ? null : loading ? h('div', { 'aria-busy': true }, h(Skeleton, { lines: 3 }))
          : (rows.length > 0 ? h('div', { className: 'dsh-cleanup-list dsh-cleanup-records' }, rows)
            : h('div', { className: 'dsh-cleanup-empty' }, t(state.trashQuery ? 'trash.noMatches' : 'page.empty.trash'))),
        trash.truncated && trash.nextOffset === null ? h('div', { className: 'dsh-cleanup-muted' }, t('trash.listTruncated')) : null,
        state.trashError ? null : paging,
      )
    }

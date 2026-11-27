    function TrashPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const trash = state.trash
      const actionError = state.actionError
      const confirmPurge = state.confirmPurge === undefined ? null : state.confirmPurge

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
      const busy = state.actionBusy !== null && state.actionBusy !== undefined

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
      const suggestedCount = suggestedIds.length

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
      const head = h('div', { className: 'dsh-cleanup-panel-head' },
        h('span', null, plural(t, 'trash.summary', typeof totals.entries === 'number' ? totals.entries : entries.length, {
          size: formatBytes(typeof totals.bytes === 'number' ? totals.bytes : 0),
        })),
        inventoryOpenPath || entries.length > 0 || confirmAll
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
                onClick: function () { store.setConfirmPurge(null) },
              }, t('action.cancel'))
              : null,
            entries.length > 0 || confirmAll
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-danger dsh-cleanup-btn-sm',
                disabled: busy,
                'data-dsh-cleanup-confirm': confirmAll ? 'all' : undefined,
                onClick: function () { store.requestPurgeAll() },
              }, confirmAll ? t('action.emptyTrashConfirm') : t('action.emptyTrash'))
              : null,
          )
          : null,
      )

      const armedNotice = confirmAll
        ? t('trash.purgeAllArmed')
        : (confirmSuggested
          ? plural(t, 'trash.retention.armed', suggestedCount)
          : (confirmPurge !== null ? t('trash.purgeArmed', { title: armedTitle || t('common.none') }) : ''))
      const actionNotice = state.actionNotice
      let actionNoticeText = ''
      // What a 0.6.3 restore reports beyond the rename: re-registration, pinned/archived state and
      // any Host warnings. The announcement carries them, and the visible block below repeats the
      // same facts for sighted users (the live region alone is invisible).
      const restoreExtras = []
      let restoreNoticeBlock = null
      if (actionNotice && actionNotice.kind === 'restored') {
        actionNoticeText = t('trash.announce.restored', { title: actionNotice.title || t('common.none') })
        if (actionNotice.reRegistered === true) restoreExtras.push(t('trash.restored.reRegistered'))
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
        if (warningTexts.length > 0) actionNoticeText += ' · ' + warningTexts.join(' · ')
        const restoreLines = [h('span', { key: 'base', className: 'dsh-cleanup-muted' }, actionNoticeText)]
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

      const errorBanner = actionError || state.trashError
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, actionError || state.trashError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () {
              if (actionError) store.retryAction()
              else store.loadTrash()
            },
          }, t('action.retry')),
        )
        : null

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
        lines.push(h('div', { key: 'note', className: 'dsh-cleanup-muted' }, t('trash.retention.note')))
        const retentionActions = []
        if (overCapacity && suggestedCount === 0) {
          retentionActions.push(h('div', { key: 'manual', className: 'dsh-cleanup-muted' }, t('trash.retention.manual')))
        }
        if (suggestedCount > 0) {
          retentionActions.push(h('button', {
            key: 'purge-suggested',
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger dsh-cleanup-btn-sm',
            disabled: busy,
            'data-dsh-cleanup-confirm': confirmSuggested ? 'suggest' : undefined,
            onClick: function () { store.requestPurgeSuggested() },
          }, confirmSuggested
            ? plural(t, 'trash.retention.armed', suggestedCount)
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

      if (entries.length === 0) {
        return h('div', { className: 'dsh-cleanup-panel' }, armedStatus, actionStatus, retentionBanner, head, restoreNoticeBlock, errorBanner,
          h('div', { className: 'dsh-cleanup-empty' }, t('page.empty.trash')))
      }

      const rows = entries.map(function (entry) {
        const id = String(entry.id)
        const confirming = confirmPurge === id
        const entryBusy = busy && state.actionBusy.entryId === id
        const restorable = entry.restorable === true
        // SPEC §4.5 (0.6.3): a workspace-dir entry whose original path came back can still be
        // restored next to it; a session entry never gets this route (the Host refuses it).
        const canRestoreSibling = !restorable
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
        const restoreNote = restorable || canRestoreSibling
          ? null
          : localizedCode(t, 'error', entry.restorableCode, t('trash.restoreUnavailable'))
        return h('div', { className: 'dsh-cleanup-item', key: id },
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
              h(Sep, null),
              h('span', { className: 'dsh-cleanup-size' }, formatBytes(entry.bytes)),
              typeof entry.parentSessionId === 'string' && entry.parentSessionId !== ''
                ? h('span', {
                  className: 'dsh-cleanup-muted',
                  title: entry.parentSessionId,
                }, t('trash.parentSession', { id: shortId(entry.parentSessionId) }))
                : null,
              restoreNote ? h('span', { className: 'dsh-cleanup-muted' }, restoreNote) : null,
            ),
          ),
          h('div', { className: 'dsh-cleanup-item-actions' },
            inventoryOpenPath
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                'aria-label': t('open.folderNamed', { title: title }),
                onClick: function () { store.openPath('trash', id) },
              }, t('open.folder'))
              : null,
            confirmAll ? null : (confirming
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                disabled: busy,
                'data-dsh-cleanup-confirm': id,
                onClick: function () { store.setConfirmPurge(null) },
              }, t('action.cancel'))
              : (restoreMode !== null
                ? h('button', {
                  type: 'button',
                  className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                  disabled: busy,
                  'aria-label': t('a11y.rowAction', { action: restoreLabel, title: title }),
                  onClick: function () { store.restoreEntry(id, restoreMode) },
                }, entryBusy ? t('common.working') : restoreLabel)
                : null)),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-danger dsh-cleanup-btn-sm',
              disabled: busy,
              'data-dsh-cleanup-confirm': confirming ? id : undefined,
              'aria-label': t('a11y.rowAction', {
                action: confirming ? t('action.purgeConfirm') : t('action.purge'),
                title: title,
              }),
              onClick: function () { store.requestPurge(id) },
            }, confirming ? t('action.purgeConfirm') : t('action.purge')),
          ),
        )
      })

      return h('div', { className: 'dsh-cleanup-panel' }, armedStatus, actionStatus, retentionBanner, head, restoreNoticeBlock, errorBanner, h('div', { className: 'dsh-cleanup-list' }, rows))
    }


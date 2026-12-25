    // ------------------------------------------------------------------ dialog

    /**
     * Single review dialog. State lives in the module-level store owned by
     * `apply`, so the overlay entry can mount/unmount without losing an open
     * review; data and timers are owned by `apply` and disposed with the plugin
     * (and by this component on unmount, per SPEC §7).
     */
    function CleanupDialog(props) {
      const api = props.api
      const t = props.t || (api && api.t)
      // `settings` is the copy rendered inside the storage-cleanup settings page; it presents
      // only a review opened from that page. `overlay` is the shell.overlay entry, which serves
      // the context-menu actions. Each copy stands down for the other's dialog.
      const surface = props.surface === 'settings' ? 'settings' : 'overlay'
      const store = (api && api.dialogStore) || FALLBACK_DIALOG_STORE
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const catalogApi = (api && api.catalog) || FALLBACK_CATALOG
      const catalog = useSyncExternalStore(catalogApi.subscribe, catalogApi.getSnapshot)
      const titleId = useId()
      const modeLabelId = useId()
      const describedById = useId()
      const modeGroupName = 'dsh-cleanup-mode-' + String(titleId).replace(/[^a-zA-Z0-9_-]/g, '')
      const panelRef = useRef(null)
      const cancelRef = useRef(null)
      const closeRef = useRef(null)
      const retryRef = useRef(null)
      const doneRef = useRef(null)
      const backdropDownRef = useRef(false)
      const lastPhaseRef = useRef('idle')

      const phase = state.phase
      const busy = phase === 'deleting' || phase === 'deferring'
      // 0.6.5: a restore walk is a second busy state of the done view; it blocks dismissal and Done
      // while offering its own cancel control.
      const restoring = state.undoBusy === true
      // Both copies subscribe to one dialog store; only the copy that owns the current surface
      // may take the scroll lock, or the two would interleave their save/restore of
      // <html>.style.overflow and leave the page locked after the dialog closes.
      const modalVisible = state.surface === surface && phase !== 'idle'

      // SPEC §10 / P3 #14: report elapsed time while a delete is in flight. The timer
      // only runs during `deleting`, starts from the store's stamp, and is cleared when
      // the phase settles (success, failure, dismiss or unmount).
      const [deleteElapsedSeconds, setDeleteElapsedSeconds] = useState(0)
      // Which reviewed rows have their ride-along list (subagent logs / swept folder Sessions) open.
      // Presentation-only state, keyed by `kind:id`, so it survives a re-plan; it lives in the
      // dialog store so both mounted copies agree and tests can drive it.
      const expandedGroups = state.expandedGroups && typeof state.expandedGroups === 'object' ? state.expandedGroups : {}

      useEffect(function () {
        if (phase !== 'deleting') return undefined
        setDeleteElapsedSeconds(0)
        const timer = setInterval(function () {
          setDeleteElapsedSeconds(function (value) { return value + 1 })
        }, 1000)
        return function () { clearInterval(timer) }
      }, [phase, state.deletingStartedAt])

      useEffect(function () {
        if (!api) return undefined
        return function () {
          const snapshot = api.dialogStore.getSnapshot()
          // Only the copy that owns the current surface may tear the review down: an overlay review
          // opened while the sheet closed (and vice versa) belongs to the other copy and survives.
          if (snapshot.surface !== surface) return
          // P1-5 (0.7.0): a delete/queue/undo already on the wire is not cancelled by an overlay or
          // sheet unmount. The Host keeps executing; aborting would stop the batch halfway and lose
          // the results. Keep the state so any re-mount shows the settled result; a clean result
          // still closes itself with a toast (0.7.0).
          if (
            snapshot.phase === 'deleting'
            || snapshot.phase === 'deferring'
            || snapshot.undoBusy === true
          ) {
            api.dialogStore.setState({ keepSummary: true })
            return
          }
          // A sheet-hosted review dies with the sheet, but an overlay review must not tear down a
          // dialog the settings copy is still presenting (and vice versa).
          if (surface === 'settings') {
            api.closeDialog()
            return
          }
          api.disposeDialog()
        }
      }, [api, surface])

      // Focus moves only when the dialog ENTERS a phase. A re-plan keeps the
      // phase ('review') and only re-renders `state.plan` / `state.refreshing`, so
      // it must never steal focus from the control the user is operating.
      useEffect(function () {
        const entered = lastPhaseRef.current !== phase
        lastPhaseRef.current = phase
        if (!entered || phase === 'idle') return
        let target
        if (phase === 'planning' || phase === 'deleting' || phase === 'deferring') target = panelRef.current
        else if (phase === 'review') target = cancelRef.current
        else if (phase === 'failed') target = retryRef.current || closeRef.current || panelRef.current
        else if (phase === 'done') target = doneRef.current || panelRef.current
        else if (phase === 'deferred') target = closeRef.current || panelRef.current
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }) } catch (error) { /* focus is best effort */ }
        }
      }, [phase])

      // Lock background scrolling while the modal is mounted, and restore
      // whatever the host had set when it unmounts.
      useEffect(function () {
        if (!modalVisible || typeof document === 'undefined' || !document.documentElement) return undefined
        const root = document.documentElement
        const body = document.body
        const previousRootOverflow = root.style.overflow
        const previousBodyOverflow = body ? body.style.overflow : ''
        const previousPaddingRight = root.style.paddingRight
        let scrollbar = 0
        try {
          if (typeof window !== 'undefined' && typeof window.innerWidth === 'number') {
            scrollbar = Math.max(0, window.innerWidth - root.clientWidth)
          }
        } catch (error) { scrollbar = 0 }
        root.style.overflow = 'hidden'
        if (body) body.style.overflow = 'hidden'
        if (scrollbar > 0) root.style.paddingRight = scrollbar + 'px'
        return function () {
          root.style.overflow = previousRootOverflow
          if (body) body.style.overflow = previousBodyOverflow
          if (scrollbar > 0) root.style.paddingRight = previousPaddingRight
        }
      }, [modalVisible])

      // Keyboard contract (SPEC §9): Escape dismisses in review/failed (and while
      // planning), never while deleting; Tab keeps focus inside the dialog. The
      // listener is document-level so it still works if focus fell to <body>.
      useEffect(function () {
        if (typeof document === 'undefined' || !api) return undefined
        if (phase === 'idle') return undefined
        function handleKeyDown(event) {
          if (event.defaultPrevented) return
          if (event.key === 'Escape') {
            // Never dismiss mid-delete. The propagation stops also matter for a dialog hosted inside
            // the settings sheet: its own document-level Escape listener must not close the panel
            // underneath the review. stopPropagation alone cannot silence a listener already
            // registered on the same node, so stopImmediatePropagation covers those when available
            // (a listener registered earlier still runs first — that is the host's call, not ours).
            event.preventDefault()
            event.stopPropagation()
            if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
            if (busy || restoring) return
            api.dismissDialog()
            return
          }
          if (event.key === 'Tab') trapFocus(event, panelRef.current)
        }
        document.addEventListener('keydown', handleKeyDown, true)
        return function () { document.removeEventListener('keydown', handleKeyDown, true) }
      }, [api, phase, busy, restoring])

      if (!api) return null
      if (phase === 'idle') return null
      if (state.surface !== surface) return null

      const plan = state.plan
      const blockers = plan && Array.isArray(plan.blockers) ? plan.blockers : []
      const deletingItemCount = plan && Array.isArray(plan.items) ? plan.items.length : 0
      const confirmation = plan && isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
      const typedMatches = confirmation === null || state.typed.trim() === String(confirmation.expected)
      const forceDelete = plan !== null && plan.force === true
      // P1-3/P3: the acknowledgement is required for the same set the body describes (clear total
      // or planned Session logs); deferring the irreversible action must not bypass it.
      const permAckRequired = permanentAckInfo(state, plan).required
      const deleteDisabled = phase !== 'review' || state.refreshing === true || plan === null || blockers.length > 0 || typedMatches === false || (permAckRequired && state.permAck !== true)
      // The irreversible action says what it does (P1-3): permanent/trash, clear/delete, force.
      const confirmLabel = state.clear !== null
        ? t(state.mode === 'permanent' ? 'dialog.footer.clearPermanent' : 'dialog.footer.clearTrash')
        : (forceDelete
          ? t(state.mode === 'permanent' ? 'dialog.footer.forceDeletePermanent' : 'dialog.footer.forceDelete')
          : t(state.mode === 'permanent' ? 'dialog.footer.deletePermanent' : 'dialog.footer.deleteTrash'))
      const deferrability = planDeferrability(plan)
      // A workspace clear normally plans one batch that is immediately deletable, so queueing is
      // withheld; when nothing can run now (every row waits for a restart) the queue is the only
      // useful action and is offered instead.
      const canDefer = deferrability.canDefer && (state.clear === null || state.clear.deletable === 0)
      const deferDisabled = phase !== 'review' || state.refreshing === true || typedMatches === false || (permAckRequired && state.permAck !== true)
      const canDismiss = busy === false && restoring === false
      // 0.6.3 result controls (SPEC §9 "done"): the dialog can open the Trash tab only when its
      // host page passed a tab switcher (the settings surface does; the shell.overlay copy has no
      // page store). DSH exposes no public API for a plugin to open the Settings panel or select a
      // section, so the overlay keeps the panel's own Trash entry and the actionable undo instead of
      // a control that could only dead-end.
      const onOpenTrash = typeof props.onOpenTrash === 'function' ? props.onOpenTrash : null
      // 0.6.5: undo is driven by the restore journal, not by an all-or-nothing result total. A
      // partially failed result restores only the entries the result proves are in the trash; a
      // clear folds its batches into the same journal. A retry sends only the failed entries.
      const journal = phase === 'done' ? restoreJournalOf(state) : emptyRestoreJournal()
      const undoRetryCount = state.undoResult !== null && typeof state.undoResult.failed === 'number'
        ? state.undoResult.failed
        : 0
      const canUndoFirst = state.undoResult === null && journal.entries.length > 0
      const canRetryUndo = state.undoResult !== null && undoRetryCount > 0
      const showUndo = phase === 'done' && (canUndoFirst || canRetryUndo || restoring)
      // The settings copy always offers its own Trash tab once a result settled, so a successful or
      // partial result never dead-ends; the overlay has no page store to switch.
      const canOpenTrash = phase === 'done' && onOpenTrash !== null && restoring === false
      const canReviewFailed = phase === 'done' && restoring === false && journal.failedItems.length > 0
      // A workspace clear has its own batch trimming; the self-rescue control is for ordinary
      // reviews, where the failed view otherwise offers no way to narrow the selection.
      const canTrimToLimit = phase === 'failed' && state.clear === null
        && !!state.error && state.error.code === 'TOO_MANY_TARGETS'

      let footer
      if (phase === 'planning') {
        footer = [
          h('button', {
            key: 'cancel',
            ref: cancelRef,
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.dismissDialog,
          }, t('action.cancel')),
        ]
      } else if (phase === 'review') {
        footer = [
          h('button', {
            key: 'cancel',
            ref: cancelRef,
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.dismissDialog,
          }, t('action.cancel')),
          canDefer
            ? h('button', {
              key: 'defer',
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
              disabled: deferDisabled,
              onClick: api.deferPlan,
            }, t('dialog.defer.action'))
            : null,
          h('button', {
            key: 'delete',
            type: 'button',
            className: 'dsh-cleanup-btn ' + (state.mode === 'permanent' ? 'dsh-cleanup-btn-danger-solid' : 'dsh-cleanup-btn-danger'),
            disabled: deleteDisabled,
            onClick: api.confirmDelete,
          }, confirmLabel),
        ]
      } else if (phase === 'deleting') {
        footer = [
          h('div', { key: 'progress', className: 'dsh-cleanup-progress', role: 'status' },
            h(Spinner, null),
            h('span', null, t('dialog.deleting')),
            // Only the plan's own item count is reported: the Host does not stream
            // per-item progress, so a fake "i of N" counter would be a lie.
            deletingItemCount > 1
              ? h('span', { className: 'dsh-cleanup-progress-items' }, plural(t, 'dialog.deleting.items', deletingItemCount))
              : null,
            // A workspace clear walks the workspace in batches; the batch number and the folded
            // count are the only honest progress facts (the Host does not stream per-item events).
            // 0.6.3 E: when the pre-flight total is known it becomes the progress denominator.
            state.clear !== null
              ? h('span', { className: 'dsh-cleanup-progress-items' },
                state.clear.total > 0
                  ? plural(t, state.clear.truncated === true ? 'dialog.clear.progressTotalAtLeast' : 'dialog.clear.progressTotal', state.clear.batches + 1, {
                    batch: formatNumber(state.clear.batches + 1),
                    done: formatNumber(state.clear.done.count),
                    total: formatNumber(state.clear.total),
                  })
                  : plural(t, 'dialog.clear.progress', state.clear.batches + 1, {
                    batch: formatNumber(state.clear.batches + 1),
                    done: formatNumber(state.clear.done.count),
                  }))
              : null,
            h('span', {
              className: 'dsh-cleanup-progress-elapsed',
              'aria-hidden': 'true',
            }, plural(t, 'dialog.deleting.elapsed', deleteElapsedSeconds, {
              seconds: formatNumber(deleteElapsedSeconds),
            })),
          ),
          h('button', { key: 'cancel', type: 'button', className: 'dsh-cleanup-btn', disabled: true }, t('action.cancel')),
          // 0.6.3 E: stop the walk between batches without cancelling the one in flight.
          state.clear !== null && state.clear.stopRequested !== true
            ? h('button', {
              key: 'stop-after-batch',
              type: 'button',
              className: 'dsh-cleanup-btn',
              title: t('dialog.clear.stopAfterBatch'),
              onClick: api.requestClearStop,
            }, t('action.stopAfterBatch'))
            : null,
          state.clear !== null && state.clear.stopRequested === true
            ? h('span', { key: 'stop-pending', className: 'dsh-cleanup-muted' }, t('dialog.clear.stopRequested'))
            : null,
          h('button', {
            key: 'delete',
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger',
            disabled: true,
          }, plural(t, 'dialog.deleting.button', deleteElapsedSeconds, {
            seconds: formatNumber(deleteElapsedSeconds),
          })),
        ]
      } else if (phase === 'deferring') {
        footer = [
          h('div', { key: 'progress', className: 'dsh-cleanup-progress', role: 'status' },
            h(Spinner, null),
            h('span', null, t('dialog.deferring')),
          ),
          h('button', { key: 'cancel', type: 'button', className: 'dsh-cleanup-btn', disabled: true }, t('action.cancel')),
          h('button', { key: 'defer', type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-accent', disabled: true }, t('dialog.defer.action')),
        ]
      } else if (phase === 'done') {
        const undoButton = showUndo
          ? h('button', {
            key: 'undo',
            type: 'button',
            className: 'dsh-cleanup-btn',
            disabled: restoring,
            onClick: api.undoLastDelete,
          }, restoring
            ? t(state.undoResult === null ? 'dialog.undo.busy' : 'dialog.undo.busyRetry')
            : (state.undoResult === null
              ? t('action.undoDelete')
              : plural(t, 'action.retryFailedRestore', undoRetryCount)))
          : null
        const cancelUndoButton = restoring
          ? h('button', {
            key: 'cancel-undo',
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.cancelUndo,
          }, t('action.cancelUndo'))
          : null
        const reviewFailedButton = canReviewFailed
          ? h('button', {
            key: 'review-failed',
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.reviewFailedItems,
          }, plural(t, 'action.reviewFailedItems', journal.failedItems.length))
          : null
        const openTrashButton = canOpenTrash
          ? h('button', {
            key: 'open-trash',
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: function () {
              onOpenTrash()
              api.closeDialog()
            },
          }, t('action.openTrash'))
          : null
        footer = [
          undoButton,
          cancelUndoButton,
          reviewFailedButton,
          openTrashButton,
          h('button', {
            key: 'done',
            ref: doneRef,
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
            disabled: restoring,
            onClick: api.closeDialog,
          }, t('action.done')),
        ].filter(function (button) { return button !== null })
      } else if (phase === 'deferred') {
        footer = [
          h('button', {
            key: 'close',
            ref: closeRef,
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
            onClick: api.closeDialog,
          }, t('action.close')),
        ]
      } else {
        // 0.7.0 (P3): a delete that timed out may still have finished on the Host. Offer a fresh
        // inventory + re-plan next to Retry; retrying keeps the plan and clears the typed name.
        const timeoutRefresh = phase === 'failed' && state.failureStage === 'delete'
          && state.error !== null && state.error.transport === 'timeout'
        footer = [
          // An oversized review can be narrowed from the failure itself: keep the first 64 planned
          // targets and re-plan, instead of forcing a close and a manual re-selection (SPEC §9).
          canTrimToLimit
            ? h('button', {
              key: 'trim',
              type: 'button',
              className: 'dsh-cleanup-btn',
              onClick: api.trimToPlanLimit,
            }, t('action.trimToLimit'))
            : null,
          h('button', {
            key: 'close',
            ref: closeRef,
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.closeDialog,
          }, t('action.close')),
          timeoutRefresh
            ? h('button', {
              key: 'timeout-refresh',
              type: 'button',
              className: 'dsh-cleanup-btn',
              onClick: api.refreshAfterTimeout,
            }, t('dialog.timeoutRefresh'))
            : null,
          h('button', {
            key: 'retry',
            ref: retryRef,
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
            onClick: api.retryDialog,
          }, t('action.retry')),
        ].filter(function (button) { return button !== null })
      }

      const bodyChildren = []
      if (phase === 'planning') {
        bodyChildren.push(h('div', { className: 'dsh-cleanup-progress', key: 'planning', role: 'status' },
          h(Spinner, null),
          h('span', null, t('dialog.planning')),
        ))
        bodyChildren.push(h(Skeleton, { key: 'skeleton', lines: 3 }))
      }
      if (state.refreshing === true && phase === 'review') {
        bodyChildren.push(h('div', { className: 'dsh-cleanup-progress', key: 'replanning', role: 'status' },
          h(Spinner, null),
          h('span', null, t('dialog.replanning')),
        ))
      }
      if (phase === 'deferring') {
        bodyChildren.push(h('div', { className: 'dsh-cleanup-progress', key: 'deferring', role: 'status' },
          h(Spinner, null),
          h('span', null, t('dialog.deferring')),
        ))
      }
      // `review` renders even without a plan: an empty selection keeps the rows (and their
      // checkboxes) on screen instead of collapsing the whole list. `deleting`/`deferring` only
      // happen with a plan in hand.
      if (phase === 'review' || (plan !== null && plan !== undefined && (phase === 'deleting' || phase === 'deferring'))) {
        bodyChildren.push(h('div', { key: 'review', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          renderReviewBody({
            t: t,
            state: state,
            catalog: catalog,
            modeLabelId: modeLabelId,
            modeGroupName: modeGroupName,
            expandedGroups: expandedGroups,
            onToggleGroup: api.toggleDialogGroup,
            onToggleSelection: api.setDialogSelection,
            onToggleNodeSelection: api.setDialogNodeSelection,
            onSelectAll: api.selectAllDialogTargets,
            onInvert: api.invertDialogTargetSelection,
            onIncludeDescendants: api.setIncludeDescendants,
            onMode: api.setDialogMode,
            onForce: api.setDialogForce,
            onIncludeSessions: api.setIncludeSessions,
            onTyped: api.setTypedText,
            onPermAck: api.setDialogPermAck,
          }),
        ))
      }
      if (phase === 'review' && state.clear !== null) bodyChildren.push(renderClearReviewNote(t, state))
      if (phase === 'done') {
        bodyChildren.push(h('div', {
          key: 'done',
          // Reading the summary must not race the dwell timer: hovering or focusing inside pauses
          // it, leaving re-arms it (unless the result stopped being auto-dismissable).
          onMouseEnter: api.pauseDoneDismiss,
          onMouseLeave: api.resumeDoneDismiss,
          onFocusCapture: api.pauseDoneDismiss,
          onBlurCapture: api.resumeDoneDismiss,
        }, state.undoResult !== null ? renderUndoBody(t, state, describedById, catalog) : renderDoneBody(t, state, describedById, catalog)))
      }
      if (phase === 'deferred') bodyChildren.push(h('div', { key: 'deferred' }, renderDeferredBody(t, state, describedById)))
      if (phase === 'failed') bodyChildren.push(h('div', { key: 'failed' }, renderFailedBody(t, state)))

      return h('div', {
        className: surface === 'settings' ? 'dsh-cleanup-overlay dsh-cleanup-overlay-inline' : 'dsh-cleanup-overlay',
        role: 'presentation',
      },
        h('div', {
          className: 'dsh-cleanup-backdrop',
          'aria-hidden': 'true',
          onMouseDown: function (event) {
            backdropDownRef.current = event.target === event.currentTarget
          },
          onClick: function (event) {
            if (event.target !== event.currentTarget) return
            if (!backdropDownRef.current) return
            backdropDownRef.current = false
            if (canDismiss) api.dismissDialog()
          },
        }),
        h('div', {
          className: 'dsh-cleanup-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
          // The result summary is a live region; the dialog points at it so a
          // screen reader announces the result together with the dialog name. A
          // queued deletion shows the same distinct result state, so it is included.
          'aria-describedby': phase === 'done' || phase === 'deferred' ? describedById : undefined,
          'aria-busy': busy || state.refreshing === true ? 'true' : undefined,
          tabIndex: -1,
          ref: panelRef,
        },
          h('div', { className: 'dsh-cleanup-dialog-head' },
            h('h2', { className: 'dsh-cleanup-dialog-title', id: titleId }, dialogTitleText(t, dialogTargetList(state), state)),
            h('div', { className: 'dsh-cleanup-dialog-sub', title: dialogSubText(t, dialogTargetList(state), state, catalog) },
              h('span', { className: 'dsh-cleanup-dialog-sub-text' }, dialogSubText(t, dialogTargetList(state), state, catalog)),
              // 0.6.0 "Open": the review summary carries an open-folder control for the one target
              // it reviews. The Host resolves the directory from the id; the client never sends a path.
              phase === 'review'
                && state.capabilities
                && state.capabilities.openPath === true
                && dialogTargetList(state).length === 1
                ? (function () {
                  const target = dialogTargetList(state)[0]
                  const label = dialogOpenTargetTitle(t, [target], state, catalog)
                  return h('button', {
                    type: 'button',
                    className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                    'aria-label': t('open.folderNamed', { title: label }),
                    onClick: function () { api.openTarget(target.kind, target.id, label) },
                  }, t('open.folder'))
                })()
                : null,
            ),
          ),
          h('div', { className: 'dsh-cleanup-dialog-body' }, bodyChildren),
          h('div', { className: 'dsh-cleanup-dialog-footer' }, footer),
        ),
      )
    }

    /**
     * The frozen slot registrations (SPEC §7): trash glyph, review dialog, settings page.
     * @param {object} ctx - client plugin context.
     * @param {object} api - injected api object.
     * @param {Function} t - bound translator.
     */
    function registerSlotEntries(ctx, api, t, expansion, headerFallback) {
      const slots = ctx.slots
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        slots.inject('contextMenu.icon', function () {
          return slots.register({ name: 'contextMenu.icon', key: 'cleanup.trash' }, CleanupTrashGlyph)
        })

        // SPEC §7 item 2: the review dialog.
        slots.inject('shell.overlay', function () {
          return slots.register({
            name: 'shell.overlay',
            id: 'dsh-cleanup-dialog',
            order: 900,
            locale: NS,
            inject: function () { return { api: api } },
          }, CleanupDialog)
        })

        // SPEC §7 item 3: the storage cleanup page.
        slots.inject('settings.section', function () {
          return slots.register({
            name: 'settings.section',
            id: 'cleanup',
            order: 85,
            label: function () { return t('section.label') },
            locale: NS,
            inject: function () { return { api: api } },
          }, CleanupPage)
        })

        // 0.7.0 (P2-7): the official DSH 0.4 sidebar workspace header action. `slots.inject` calls
        // this callback only when ui-workspace declares the slot; doing so clears the legacy DOM
        // fallback timer (older Hosts never call it and keep the fallback).
        try {
          slots.inject('sidebar.workspaces.header.action', function () {
            if (headerFallback && typeof headerFallback.markSlotRegistered === 'function') {
              headerFallback.markSlotRegistered()
            }
            return slots.register({
              name: 'sidebar.workspaces.header.action',
              id: 'dsh-cleanup-expand-all',
              order: 100,
              locale: NS,
              inject: function () { return { api: api, expansion: expansion } },
            }, WorkspaceHeaderAction)
          })
        } catch (error) {
          // An older Host may reject an unknown slot key outright instead of waiting for its
          // declaration. The DOM fallback (armed in apply) still provides the control there.
        }
      }
    }

    /**
     * The two dangerous context-menu contributions (SPEC §7 item 5). Labels are resolved
     * to strings at menu-open time because the host renders `MenuActionView.label`.
     * @param {object} ctx - client plugin context.
     * @param {{ t: Function, openDialog: Function, clearWorkspaceSessions: Function }} deps - wiring.
     */
    function registerMenuContributions(ctx, deps) {
      const t = deps.t
      const openDialog = deps.openDialog
      const clearWorkspaceSessions = deps.clearWorkspaceSessions
      const contextMenus = ctx.contextMenus
      if (contextMenus && typeof contextMenus.register === 'function') {
        // SPEC §7 item 5: session action. `resolve` receives the plain captured
        // value (never `.value`). MenuActionView.label is a string rendered as a
        // React child, so it is resolved here, on each menu opening, rather than
        // being a function (which React cannot render).
        ctx.effect(function () {
          return contextMenus.register({
            id: 'delete-session',
            target: 'session',
            order: 500,
            resolve: function (target) {
              if (!target || typeof target.sessionId !== 'string') return []
              return [{
                id: 'delete-session',
                label: t('menu.deleteSession'),
                danger: true,
                icon: { key: 'cleanup.trash' },
                separatorBefore: true,
                run: function () {
                  openDialog([{ kind: 'session', id: target.sessionId, title: target.displayTitle }])
                },
              }]
            },
          })
        }, 'dsh-cleanup: session menu action')

        ctx.effect(function () {
          return contextMenus.register({
            id: 'delete-workspace-dir',
            target: 'workspace',
            order: 400,
            resolve: function (target) {
              if (!target || typeof target.workspaceId !== 'string') return []
              return [{
                id: 'delete-workspace-dir',
                label: t('menu.deleteWorkspace'),
                danger: true,
                icon: { key: 'cleanup.trash' },
                run: function () {
                  openDialog([{
                    kind: 'workspace',
                    id: target.workspaceId,
                    title: target.displayTitle,
                    path: target.path,
                  }])
                },
              }]
            },
          })
        }, 'dsh-cleanup: workspace menu action')

        // SPEC §7 item 5: clear every Session log of a workspace without touching its folder.
        // The separator before this row groups both destructive actions at the bottom of the menu.
        ctx.effect(function () {
          return contextMenus.register({
            id: 'clear-workspace-sessions',
            target: 'workspace',
            order: 350,
            resolve: function (target) {
              if (!target || typeof target.workspaceId !== 'string') return []
              return [{
                id: 'clear-workspace-sessions',
                label: t('menu.clearWorkspaceSessions'),
                danger: true,
                icon: { key: 'cleanup.trash' },
                separatorBefore: true,
                run: function () {
                  if (typeof clearWorkspaceSessions === 'function') clearWorkspaceSessions(target)
                },
              }]
            },
          })
        }, 'dsh-cleanup: clear workspace sessions menu action')
      }
    }

    // ------------------------------------------------------------------ startup

    /**
     * Plugin entry (SPEC §7): register the locale dictionaries and slot/menu surfaces,
     * then hand every mounted component the same services and store factories.
     * @param {object} ctx - client plugin context.
     */
    function apply(ctx) {
      const locale = ctx && ctx.locale
      if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function') return

      const disposeStyles = installStyles()
      ctx.effect(function () { return disposeStyles }, 'dsh-cleanup: stylesheet')

      const t = registerLocale(ctx, locale)
      if (t === null) return

      // 0.4+ renders the expand/collapse-all toggle through the official sidebar header action
      // slot; the fallback helper arms the legacy DOM control only if that slot never declares
      // (0.7.0, P2-7). The shared expansion controller owns the workspace view-store subscription.
      const sidebarExpansion = createWorkspaceExpansionController(ctx, t)
      const sidebarFallback = createWorkspaceHeaderFallback(ctx, t, sidebarExpansion)
      ctx.effect(function () { return sidebarFallback.dispose }, 'dsh-cleanup: workspace header controls')

      const mutations = createMutationEmitter()
      const notifyMutation = createMutationNotifier(ctx, mutations)
      const catalog = createSessionCatalogBridge(ctx)
      // One shared capability snapshot: the settings page refreshes it on every inventory load,
      // and a review dialog snapshots it when it opens (a context-menu review may never mount
      // the page, in which case the surface stays hidden rather than guessing).
      const capabilities = { usage: false, projectionCache: false, openPath: false }
      const notifyToast = function (text, success, action) {
        const menus = ctx.contextMenus
        if (!menus || typeof menus.notify !== 'function') return false
        try {
          if (action && typeof action === 'object') menus.notify(text, success === true, action)
          else menus.notify(text, success === true)
          return true
        } catch (error) {
          // Feedback is best effort, but the caller must know it failed so a successful delete can
          // fall back to its done summary instead of closing with no confirmation (0.7.0, P2-4).
          return false
        }
      }
      const capabilityProbe = createCapabilityProbe(ctx, capabilities)
      ctx.effect(function () { return capabilityProbe.dispose }, 'dsh-cleanup: capability probe')
      const restoreRefresh = createRestoreRefreshScheduler(ctx)
      ctx.effect(function () { return restoreRefresh.dispose }, 'dsh-cleanup: session refresh follow-up')
      const dialog = createDialogController({
        ctx: ctx,
        t: t,
        mutations: mutations,
        notifyMutation: notifyMutation,
        capabilities: capabilities,
        notifyToast: notifyToast,
        scheduleRestoreRefresh: restoreRefresh.schedule,
      })
      const createPageStoreForMount = function () {
        return createPageStore({
          t: t,
          notifyMutation: notifyMutation,
          capabilities: capabilities,
          catalog: catalog,
          scheduleRestoreRefresh: restoreRefresh.schedule,
        })
      }
      const api = {
        t: t,
        dialogStore: dialog.store,
        mutations: mutations,
        catalog: { getSnapshot: catalog.getSnapshot, subscribe: catalog.subscribe },
        createPageStore: createPageStoreForMount,
        openDialog: dialog.openDialog,
        openWorkspaceClear: dialog.openWorkspaceClear,
        closeDialog: dialog.closeDialog,
        dismissDialog: dialog.dismissDialog,
        disposeDialog: dialog.disposeDialog,
        retryDialog: dialog.retryDialog,
        deferPlan: dialog.deferPlan,
        confirmDelete: dialog.confirmDelete,
        setDialogMode: dialog.setDialogMode,
        setDialogForce: dialog.setDialogForce,
        setDialogPermAck: dialog.setDialogPermAck,
        setIncludeSessions: dialog.setIncludeSessions,
        setDialogSelection: dialog.setDialogSelection,
        setDialogNodeSelection: dialog.setDialogNodeSelection,
        toggleDialogGroup: dialog.toggleDialogGroup,
        invertDialogTargetSelection: dialog.invertDialogTargetSelection,
        setIncludeDescendants: dialog.setIncludeDescendants,
        selectAllDialogTargets: dialog.selectAllDialogTargets,
        setTypedText: dialog.setTypedText,
        openTarget: dialog.openTarget,
        trimToPlanLimit: dialog.trimToPlanLimit,
        undoLastDelete: dialog.undoLastDelete,
        // 0.6.5: cancel a running restore walk, and re-review only the delete failures that never
        // moved (a fresh plan over their exact ids, never a replay of the consumed plan).
        cancelUndo: dialog.cancelUndo,
        reviewFailedItems: dialog.reviewFailedItems,
        pauseDoneDismiss: dialog.pauseDoneDismiss,
        resumeDoneDismiss: dialog.resumeDoneDismiss,
        requestClearStop: dialog.requestClearStop,
        refreshAfterTimeout: dialog.refreshAfterTimeout,
      }

      ctx.effect(function () {
        return function () {
          dialog.disposeDialog()
        }
      }, 'dsh-cleanup: dialog teardown')

      ctx.effect(function () {
        return catalog.dispose
      }, 'dsh-cleanup: session catalog bridge')

      /**
       * Context-menu entry "清空工作区会话…" (SPEC §7 item 5): pre-flight the workspace, then open
       * the ordinary review on its first batch. The dialog always opens (an empty or failed
       * pre-flight is shown inside it); only a malformed menu target answers with a toast.
       */
      function clearWorkspaceSessions(target) {
        const workspace = {
          id: target && typeof target.workspaceId === 'string' ? target.workspaceId : '',
          title: target && typeof target.displayTitle === 'string' ? target.displayTitle : '',
        }
        Promise.resolve(dialog.openWorkspaceClear(workspace)).then(function (outcome) {
          // Every other outcome is presented inside the dialog (empty pre-flight, failed pre-flight,
          // superseded); only a malformed menu target has nowhere else to go.
          if (outcome && outcome.ok !== true && outcome.reason === 'badTarget') {
            notifyToast(t('menu.clearWorkspaceSessions.failed'), false)
          }
        }).catch(function () {
          notifyToast(t('menu.clearWorkspaceSessions.failed'), false)
        })
      }

      registerSlotEntries(ctx, api, t, sidebarExpansion, sidebarFallback)
      registerMenuContributions(ctx, {
        t: t,
        openDialog: dialog.openDialog,
        clearWorkspaceSessions: clearWorkspaceSessions,
      })
    }

    function initialDialogState() {
      return {
        phase: 'idle',
        // Which surface opened the review: `overlay` for the context menus, `settings` for
        // the storage-cleanup page. Only the matching copy of the dialog renders it.
        surface: 'overlay',
        // Non-null while a workspace clear walks the workspace batch by batch (SPEC §7 item 5).
        clear: null,
        // Checked targets (`kind:id`). Only the checked ones are planned; the review can narrow
        // the selection before confirming, and a workspace clear keeps the pre-flight batch.
        selection: [],
        targets: [],
        mode: 'trash',
        includeSessions: true,
        includeDescendants: true,
        // Explicit force-delete review flag for idle sessions that are open in this app run. It is
        // reset for every new review and whenever the reviewed session set changes (SPEC §9).
        force: false,
        // 0.7.0 (P1-3): light acknowledgement for a permanent review covering more than one Session
        // log. UI-only: the controller resets it whenever the mode, selection, force or plan changes,
        // and the dialog disables its confirm button until it is ticked.
        permAck: false,
        plan: null,
        refreshing: false,
        typed: '',
        // True when a re-plan cleared the typed confirmation because `confirmation.expected`
        // changed; the review explains it instead of silently emptying the field (0.6.3 D).
        typedReset: false,
        error: null,
        failureStage: null,
        result: null,
        deferred: null,
        // 0.6.0 family tree: every Session item the plans returned that is not a reviewed row,
        // keyed by id, plus the explicitly checked node ids. `includeDescendants: true` means
        // "every node selected"; the two representations are kept in step by the controller.
        knownNodes: {},
        nodeSelection: [],
        // Presentation-only: which reviewed rows have their ride-along group expanded (`kind:id`).
        expandedGroups: {},
        // Capability snapshot taken when the review opened (the Host cannot open folders on all
        // platforms); the summary's open control is hidden when `openPath` is false.
        capabilities: { openPath: false },
        // A permanent review whose planned selection grew again falls back to trash; this notice
        // explains the mode change instead of sending a plan the Host would refuse (SPEC §9).
        modeNotice: false,
        modeNoticeReason: null,
        // The descendant switch was forced off because an un-checked subagent row must stay on
        // disk; the review explains it next to the switch (SPEC §9).
        descendantsAutoOff: false,
        // Legacy preserved-summary flag for the zero-item done fallback; clean results close with a
        // toast and partial/failed results stay open regardless (0.7.0).
        keepSummary: false,
        deletingStartedAt: null,
        // 0.6.3 undo: a trashed result can be reverted from the done view. `undoBusy` disables the
        // control while the restore walk runs, and `undoResult` replaces the delete summary with
        // what the undo actually restored (SPEC §9 "done").
        undoBusy: false,
        undoResult: null,
        // 0.6.5: per-entry restore outcome (status + failure reason). Kept beside `undoResult` so a
        // retry re-sends only the failed entries and never repeats a successful restore.
        undoEntries: [],
      }
    }

    function initialPageState() {
      return {
        inventory: null,
        inventoryLoading: true,
        inventoryError: null,
        measured: { workspaces: {}, sessions: {} },
        measuring: false,
        measureError: null,
        // 0.6.3 F: chunked measuring reports {done,total}, accepts a stop, and explains a stop.
        measureProgress: null,
        measureStopRequested: false,
        measureNotice: null,
        workspaceSearch: '',
        workspaceSort: 'registry',
        selected: [],
        selectedSessions: [],
        // Set when a selection click was refused because one plan holds at most 64 targets; the
        // page shows an explanation instead of silently ignoring the click (SPEC §4.3/§9).
        selectionNotice: false,
        sessionSort: 'newest',
        sessionWorkspace: SESSION_WORKSPACE_ANY,
        sessionFilter: 'all',
        sessionLimit: SESSION_PAGE_SIZE,
        // Sessions-tab free-text filter (title/id/cwd); an empty string means "no search".
        sessionSearch: '',
        // 0.6.0 usage opt-in (SPEC §10 "Usage (0.6.0)"): off by default, plugin-owned key.
        usageEnabled: readBooleanPreference(USAGE_PREF_STORAGE_KEY, false),
        usageAvailable: null,
        usage: {},
        usageSignatures: {},
        usageFailed: {},
        usageLoading: false,
        usageError: null,
        // 0.6.0 "Open" failure, shown as a page-level inline banner (SPEC §10 "Open (0.6.0)").
        openError: null,
        wizardOpen: false,
        wizardFilters: defaultWizardFilters(),
        wizardSort: 'oldest',
        // Real candidate pagination (0.6.5): the offset of the page currently requested.
        wizardOffset: 0,
        wizardPreview: initialWizardPreview(),
        wizardSelected: [],
        wizardNotice: null,
        wizardFocusRequest: null,
        tab: 'workspaces',
        trash: null,
        trashLoading: false,
        trashLoaded: false,
        trashError: null,
        trashQuery: '',
        trashSort: 'newest',
        trashOffset: 0,
        actionBusy: null,
        actionError: null,
        actionNotice: null,
        confirmPurge: null,
        confirmPurgeAt: 0,
        purgePreviewLoading: false,
        purgeReview: null,
        purgeSuggestedIds: [],
        deferred: null,
        deferredLoading: false,
        deferredLoaded: false,
        deferredError: null,
        deferredExpanded: false,
        deferredActionBusy: null,
        deferredActionError: null,
        deferredConfirm: null,
        deferredConfirmAt: 0,
        deferredNotice: null,
        deferredLastRunExpanded: false,
        deferredFocusRequest: null,
        retainedConfirm: null,
        retainedConfirmAt: 0,
        retainedActionBusy: null,
        retainedActionError: null,
        retainedNotice: null,
        retainedFocusRequest: null,
        settings: null,
        settingsDefaults: null,
        settingsPersisted: null,
        settingsLoading: false,
        settingsLoaded: false,
        settingsError: null,
        settingsErrorSource: null,
        settingsForm: null,
        settingsFieldErrors: {},
        settingsSaving: false,
        settingsStatus: null,
        auditNoticeAck: null,
      }
    }

    return { inject: ['slots', 'locale', 'contextMenus'], apply: apply }
  },
})

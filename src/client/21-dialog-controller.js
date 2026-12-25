    /**
     * Review-dialog controller (SPEC §9): one immutable store plus the plan/delete/defer
     * transitions, focus restore, timer and fetch aborts. `apply` owns only its lifetime.
     * @param {{ ctx: object, mutations: object, notifyMutation: Function, scheduleRestoreRefresh?: Function }} deps -
     *   wiring. `scheduleRestoreRefresh` books one follow-up session refresh after an undo restore, whose
     *   row a single-flight refresh already in flight would otherwise miss (SPEC §9).
     * @returns {object} `store` and the dialog actions.
     */
    function createDialogController(deps) {
      const ctx = deps.ctx
      const t = deps.t
      const mutations = deps.mutations
      const notifyMutation = deps.notifyMutation
      const notifyToast = deps.notifyToast
      const dialogStore = createStore(initialDialogState())
      let dialogAbort = null
      let dialogToken = 0
      /** Pending re-plan timer for coalesced selection edits (0.6.3 D). */
      let planDebounceTimer = null
      let doneTimer = null
      /**
       * Legacy self-dismiss flag for the rare zero-item/no-residue done result; a normal successful
       * delete or clear closes with a toast before entering done (0.7.0).
       */
      let doneAutoClose = false
      /** Undo walk (0.6.3): one restore request at a time, superseded by close/dispose. */
      let undoAbort = null
      let undoToken = 0
      /**
       * Token of the restore walk the user asked to cancel (0.6.5). Kept separate from `undoToken`
       * so a cancel finishes the walk and records its partial outcome, while a close/dispose
       * supersedes it and discards the result entirely.
       */
      let undoCancelToken = null
      let returnFocus = null
      // 0.6.0 "Open in file manager": the Host resolves the directory from the id itself, so the
      // client only ever sends `{ kind, id }`. The request owns its own abort handle; failures are
      // reported through the context-menu toast because a review result must never be replaced by
      // an open error.
      let openAbort = null
      function abortOpenFetch() {
        if (openAbort !== null) {
          try { openAbort.abort() } catch (error) { /* ignore */ }
          openAbort = null
        }
      }

      function clearDoneTimer() {
        if (doneTimer !== null) {
          clearTimeout(doneTimer)
          doneTimer = null
        }
      }

      /**
       * (Re)arm the legacy dwell for the zero-item/no-residue fallback. A result with failures,
       * skipped/excluded rows or a queued deletion never dismisses itself (SPEC §9).
       */
      function scheduleDoneTimer() {
        clearDoneTimer()
        if (doneAutoClose !== true) return
        if (dialogStore.getSnapshot().keepSummary === true) return
        doneTimer = setTimeout(function () {
          doneTimer = null
          if (dialogStore.getSnapshot().phase === 'done') closeDialog()
        }, DONE_VISIBLE_MS)
      }

      /** Hover/focus inside the result pauses the auto-dismiss so a summary can be read. */
      function pauseDoneDismiss() {
        clearDoneTimer()
      }

      /** Leaving the result re-arms the dwell, unless the result is no longer auto-dismissable. */
      function resumeDoneDismiss() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done') return
        if (state.undoResult !== null || state.undoBusy === true) return
        if (doneTimer !== null) return
        scheduleDoneTimer()
      }

      function abortUndoFetch() {
        undoToken += 1
        if (undoAbort !== null) {
          try { undoAbort.abort() } catch (error) { /* ignore */ }
          undoAbort = null
        }
      }

      function abortDialogFetch() {
        dialogToken += 1
        if (dialogAbort !== null) {
          try { dialogAbort.abort() } catch (error) { /* ignore */ }
          dialogAbort = null
        }
      }

      function beginDialogFetch() {
        abortDialogFetch()
        const controller = new AbortController()
        dialogAbort = controller
        return { controller: controller, token: dialogToken }
      }

      function settleDialogFetch(handle) {
        if (handle.token !== dialogToken) return false
        if (dialogAbort === handle.controller) dialogAbort = null
        return true
      }

      /** Drop a queued (not yet sent) re-plan; every teardown/open path calls this. */
      function clearPlanDebounce() {
        if (planDebounceTimer !== null) {
          clearTimeout(planDebounceTimer)
          planDebounceTimer = null
        }
      }

      /**
       * Coalesce rapid review-selection edits into one plan request (SPEC §9, 0.6.3 D).
       *
       * The checkbox/selection UI updates immediately; the in-flight plan is cancelled at once (its
       * response is dropped by the token) and a fresh plan is sent once the edits stop for
       * `PLAN_DEBOUNCE_MS`. While the review no longer matches its plan the destructive controls
       * stay disabled, but the selection controls remain interactive.
       */
      function scheduleReviewPlan() {
        clearPlanDebounce()
        abortDialogFetch()
        if (dialogStore.getSnapshot().phase === 'review') {
          dialogStore.setState({ refreshing: true, typedReset: false, permAck: false })
        }
        planDebounceTimer = setTimeout(function () {
          planDebounceTimer = null
          startPlan()
        }, PLAN_DEBOUNCE_MS)
      }


      /** The checked subset of the reviewed targets. An empty selection means "nothing to plan". */
      function plannedTargets(state) {
        const selected = {}
        for (let i = 0; i < state.selection.length; i += 1) selected[state.selection[i]] = true
        return state.targets.filter(function (target) { return selected[targetKey(target)] === true })
      }

      /** Every known tree-node id of this review (SPEC §9 family tree). */
      function knownNodeIds(state) {
        const nodes = state && state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        return Object.keys(nodes)
      }

      /** Is one known node selected? The `includeDescendants` switch means "all nodes selected". */
      function nodeIsSelected(state, nodeId) {
        if (state.includeDescendants === true) return true
        if (!Array.isArray(state.nodeSelection)) return false
        return state.nodeSelection.indexOf(nodeId) !== -1
      }

      /** Ids of the checked reviewed Session rows; a tree node is only plannable under one. */
      function checkedRootSessionIds(state) {
        const roots = Object.create(null)
        const planned = plannedTargets(state)
        for (let i = 0; i < planned.length; i += 1) {
          const target = planned[i]
          if (target && target.kind === 'session' && typeof target.id === 'string') roots[target.id] = true
        }
        return roots
      }

      /** Is the reviewed Session row that owns this tree node still checked? */
      function nodeRootChecked(state, nodeId) {
        const nodes = state && state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        const node = nodes[nodeId]
        if (!node || typeof node.rootId !== 'string') return false
        return checkedRootSessionIds(state)[node.rootId] === true
      }

      /**
       * Explicit node ids for a plan body (SPEC §9): when the descendant switch is off, the checked
       * nodes under a checked root row are named targets, so the Host plans exactly the selected
       * logs. A node whose root row was un-checked is never named.
       */
      function explicitNodeTargets(state) {
        if (state.includeDescendants === true) return []
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        const roots = checkedRootSessionIds(state)
        const ids = Array.isArray(state.nodeSelection) ? state.nodeSelection : []
        const targets = []
        const seen = Object.create(null)
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i]
          if (typeof id !== 'string' || id === '' || seen[id] === true) continue
          const node = nodes[id]
          if (node === undefined) continue
          if (typeof node.rootId !== 'string' || roots[node.rootId] !== true) continue
          seen[id] = true
          targets.push({ kind: 'session', id: id })
        }
        return targets
      }

      /**
       * Explicit node targets whose parent chain reaches one of the given (checked) root targets.
       * Used by the plan body and by the workspace-clear batch trim (SPEC §9).
       */
      function explicitNodeTargetsForRoots(state, roots) {
        if (state.includeDescendants === true) return []
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        if (Object.keys(nodes).length === 0) return []
        const rootSet = Object.create(null)
        const rootList = Array.isArray(roots) ? roots : []
        for (let i = 0; i < rootList.length; i += 1) {
          const target = rootList[i]
          if (!target || target.kind !== 'session' || typeof target.id !== 'string') continue
          if (state.selection.indexOf(targetKey(target)) !== -1) rootSet[target.id] = true
        }
        const excluded = state.clear && state.clear.excluded && typeof state.clear.excluded === 'object'
          ? state.clear.excluded
          : null
        const targets = []
        const ids = Array.isArray(state.nodeSelection) ? state.nodeSelection : []
        for (let i = 0; i < ids.length; i += 1) {
          const nodeId = ids[i]
          if (typeof nodeId !== 'string' || nodes[nodeId] === undefined) continue
          if (excluded !== null && excluded['session:' + nodeId] === true) continue
          let cursor = nodes[nodeId]
          let reachable = false
          const seen = Object.create(null)
          while (cursor && typeof cursor === 'object') {
            const parentId = typeof cursor.parentSessionId === 'string' ? cursor.parentSessionId : ''
            if (parentId === '') break
            if (rootSet[parentId] === true) { reachable = true; break }
            if (seen[parentId] === true) break
            seen[parentId] = true
            cursor = nodes[parentId]
          }
          if (reachable) targets.push({ kind: 'session', id: nodeId })
        }
        return targets
      }

      /**
       * Merge the plan's Session items into the dialog's known-node set (SPEC §9): a node keeps
       * the nearest reviewed Session as its `rootId`, so the tree can still render a node after the
       * user un-checks it and the Host stops planning it.
       */
      function mergeKnownNodes(previous, plan, targets) {
        const next = {}
        if (previous && typeof previous === 'object') {
          const previousIds = Object.keys(previous)
          for (let i = 0; i < previousIds.length; i += 1) next[previousIds[i]] = previous[previousIds[i]]
        }
        if (!plan || !Array.isArray(plan.items)) return next
        const reviewed = Object.create(null)
        for (let i = 0; i < targets.length; i += 1) {
          if (targets[i] && targets[i].kind === 'session' && typeof targets[i].id === 'string') reviewed[targets[i].id] = true
        }
        const items = plan.items.filter(function (item) { return item && item.kind === 'session' && typeof item.id === 'string' })
        const itemById = Object.create(null)
        for (let i = 0; i < items.length; i += 1) itemById[items[i].id] = items[i]
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (reviewed[item.id] === true) continue
          let rootId = null
          let cursor = item
          const seen = Object.create(null)
          while (cursor) {
            const parentId = typeof cursor.parentSessionId === 'string' ? cursor.parentSessionId : ''
            if (parentId === '') break
            if (reviewed[parentId] === true) { rootId = parentId; break }
            const priorParent = next[parentId]
            if (priorParent && typeof priorParent.rootId === 'string') { rootId = priorParent.rootId; break }
            const parentItem = itemById[parentId]
            if (!parentItem || seen[parentId] === true) break
            seen[parentId] = true
            cursor = parentItem
          }
          const prior = next[item.id]
          if (rootId === null && prior && typeof prior.rootId === 'string') rootId = prior.rootId
          if (rootId === null) continue
          next[item.id] = {
            id: item.id,
            rootId: rootId,
            parentSessionId: typeof item.parentSessionId === 'string' && item.parentSessionId !== ''
              ? item.parentSessionId
              : (prior && typeof prior.parentSessionId === 'string' ? prior.parentSessionId : ''),
            isDescendant: item.isDescendant === true || (prior && prior.isDescendant === true),
            title: typeof item.title === 'string' && item.title !== '' ? item.title : (prior ? prior.title : null),
            bytes: typeof item.bytes === 'number' && isFinite(item.bytes) ? item.bytes : (prior ? prior.bytes : 0),
            files: typeof item.files === 'number' && isFinite(item.files) ? item.files : (prior ? prior.files : 0),
            dirs: typeof item.dirs === 'number' && isFinite(item.dirs) ? item.dirs : (prior ? prior.dirs : 0),
            truncated: item.truncated === true || (prior && prior.truncated === true),
            path: typeof item.path === 'string' ? item.path : (prior && prior.path ? prior.path : ''),
          }
        }
        return next
      }

      /**
       * True when the plan brings back a reviewed row or a known tree node the user un-checked.
       * The Host expands every checked Session into its subagent closure, and a workspace target
       * sweeps the Sessions inside its folder, so either can smuggle an explicitly removed target
       * back in. The checkbox is authoritative: the first fallback drops descendant expansion, and
       * a plan that still leaks is refused instead of deleting an un-checked target (SPEC §9).
       */
      function planLeaksUncheckedTargets(plan, state) {
        const checked = {}
        for (let i = 0; i < state.selection.length; i += 1) checked[state.selection[i]] = true
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        const items = plan && Array.isArray(plan.items) ? plan.items : []
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (!item || item.kind !== 'session' || typeof item.id !== 'string') continue
          const key = 'session:' + item.id
          if (checked[key] === true) continue
          // A named node is only allowed when the tree selection says it is checked AND the
          // reviewed Session row that owns it is still checked (SPEC §9).
          if (nodes[item.id] !== undefined) {
            if (nodeIsSelected(state, item.id) === true && nodeRootChecked(state, item.id) === true) continue
            return true
          }
          for (let j = 0; j < state.targets.length; j += 1) {
            if (targetKey(state.targets[j]) === key) return true
          }
        }
        return false
      }

      /** Count workspace targets in the checked subset. */
      function plannedWorkspaceTargets(planned) {
        let count = 0
        for (let i = 0; i < planned.length; i += 1) {
          if (planned[i] && planned[i].kind === 'workspace') count += 1
        }
        return count
      }

      /**
       * Fit a workspace-clear batch under the Host's 64-target cap (SPEC §9): keep the longest
       * prefix of checked rows whose rows + explicit node targets fit, and report the dropped
       * tail so the caller can keep it queued for the next batch.
       * @returns {{ rows: object[], nodeTargets: object[], dropped: object[] } | null} null when
       *   even one root cannot fit.
       */
      function fitClearBatchTargets(state, rows, includeDescendants) {
        const list = Array.isArray(rows) ? rows : []
        let keep = Math.min(list.length, MAX_PLAN_TARGETS)
        while (keep >= 1) {
          const prefix = list.slice(0, keep)
          const nodeTargets = includeDescendants === true ? [] : explicitNodeTargetsForRoots(state, prefix)
          if (prefix.length + nodeTargets.length <= MAX_PLAN_TARGETS) {
            return { rows: prefix, nodeTargets: nodeTargets, dropped: list.slice(keep) }
          }
          keep -= 1
        }
        if (list.length === 0) return { rows: [], nodeTargets: [], dropped: [] }
        return null
      }

      /** Push a trimmed clear batch's dropped rows to the front of the remaining queue (deduped). */
      function queueDroppedClearTargets(clear, dropped) {
        if (clear === null || clear === undefined) return clear
        const excluded = clear.excluded && typeof clear.excluded === 'object' ? clear.excluded : {}
        const existing = Array.isArray(clear.queued) ? clear.queued : []
        const seen = Object.create(null)
        const queued = []
        const tail = Array.isArray(dropped) ? dropped : []
        for (let i = 0; i < tail.length; i += 1) {
          const target = tail[i]
          if (!target || typeof target.id !== 'string' || target.id === '') continue
          const key = targetKey(target)
          // Never re-add a row the user excluded, and never duplicate a queued row.
          if (excluded[key] === true || seen[key] === true) continue
          seen[key] = true
          const queuedTarget = { kind: 'session', id: target.id }
          if (typeof target.cwd === 'string' && target.cwd !== '') queuedTarget.cwd = target.cwd
          queued.push(queuedTarget)
        }
        for (let i = 0; i < existing.length; i += 1) {
          const target = existing[i]
          if (!target) continue
          const key = targetKey(target)
          if (seen[key] === true) continue
          seen[key] = true
          queued.push(target)
        }
        return Object.assign({}, clear, { queued: queued })
      }

      /** Fail locally before the wire: the Host would refuse a plan naming more than 64 targets. */
      function failPlanTooManyTargets() {
        dialogStore.setState({
          phase: 'failed',
          refreshing: false,
          failureStage: 'plan',
          error: { code: 'TOO_MANY_TARGETS' },
        })
      }

      /**
       * Self-rescue for a review that failed with `TOO_MANY_TARGETS` (SPEC §9): keep the first
       * `MAX_PLAN_TARGETS` planned rows/nodes (the same order the plan body would name them) and
       * re-plan. The reviewed rows all stay on screen, so the user can still un-check more.
       */
      function trimToPlanLimit() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'failed') return
        // A clear trims its own batches; rewriting the selection here would desync its queue.
        if (state.clear !== null) return
        if (!state.error || state.error.code !== 'TOO_MANY_TARGETS') return
        const rows = plannedTargets(state)
        const nodes = explicitNodeTargets(state)
        const keptRows = []
        const keptNodes = []
        let budget = MAX_PLAN_TARGETS
        for (let i = 0; i < rows.length && budget > 0; i += 1) {
          keptRows.push(rows[i])
          budget -= 1
        }
        for (let i = 0; i < nodes.length && budget > 0; i += 1) {
          keptNodes.push(nodes[i])
          budget -= 1
        }
        dialogStore.setState({
          selection: keptRows.map(targetKey),
          nodeSelection: keptNodes.map(function (node) { return node.id }),
          plan: null,
          force: false,
          permAck: false,
          error: null,
          failureStage: null,
          refreshing: false,
        })
        startPlan()
      }

      function startPlan() {
        clearPlanDebounce()
        let state = dialogStore.getSnapshot()
        if (state.phase === 'idle' || state.targets.length === 0) return
        const planned = plannedTargets(state)
        if (planned.length === 0) {
          // Every row is un-checked: drop the stale plan so the review renders the empty selection
          // (with its "select at least one" hint) instead of numbers for targets the user removed.
          dialogStore.setState({
            plan: null,
            refreshing: false,
            error: null,
            failureStage: null,
            // Keep the typed name: the expected name is not known until the next plan returns, and a
            // re-check of the same targets must not make the user retype it.
            typedReset: false,
          })
          return
        }
        if (state.mode === 'permanent' && plannedWorkspaceTargets(planned) > 1) {
          // The Host refuses a permanent plan over several directories. The selection can grow after
          // the user narrowed it, so re-validate the real planned set here and fall back to trash
          // with an explanation instead of sending a plan that can only fail (SPEC §9).
          dialogStore.setState({ mode: 'trash', typed: '', modeNotice: true, modeNoticeReason: 'workspace-multiple' })
          startPlan()
          return
        }
        // SPEC §9: with the descendant switch off the checked nodes are named explicitly, so the
        // Host plans exactly the selected logs; with it on the family is planned through
        // `includeDescendants: true` and only the reviewed rows are targets. Both forms must fit
        // the Host's 64-target plan cap (`MAX_PLAN_TARGETS`, SPEC §4.3); a workspace clear trims
        // its batch instead of failing, keeping the overflow queued for the next round.
        let planRows = planned
        let explicit = explicitNodeTargets(state)
        if (state.clear !== null) {
          const fit = fitClearBatchTargets(state, planned, state.includeDescendants === true)
          if (fit === null) {
            failPlanTooManyTargets()
            return
          }
          if (fit.dropped.length > 0) {
            dialogStore.setState({
              targets: fit.rows,
              selection: fit.rows.map(targetKey),
              clear: queueDroppedClearTargets(state.clear, fit.dropped),
              plan: null,
              refreshing: false,
            })
            state = dialogStore.getSnapshot()
          }
          planRows = fit.rows
          explicit = fit.nodeTargets
        }
        if (planRows.length + explicit.length > MAX_PLAN_TARGETS) {
          failPlanTooManyTargets()
          return
        }
        const hasPlan = state.plan !== null && state.plan !== undefined
        // Re-checking a row after emptying the selection must not drop back to the planning skeleton:
        // the reviewed rows stay on screen while the new plan loads (SPEC §9).
        const keepReview = hasPlan || state.phase === 'review'
        const handle = beginDialogFetch()
        dialogStore.setState({
          phase: keepReview ? 'review' : 'planning',
          refreshing: keepReview,
          error: null,
          failureStage: null,
          permAck: false,
        })
        const planTargets = planRows.map(function (target) { return { kind: target.kind, id: target.id } })
        for (let i = 0; i < explicit.length; i += 1) planTargets.push(explicit[i])
        const body = {
          targets: planTargets,
          mode: state.mode,
          includeSessions: state.includeSessions === true,
          includeDescendants: state.includeDescendants === true,
          ...(state.force === true ? { force: true } : {}),
        }
        request(ROUTE.plan, body, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: { transport: envelope.transport } })
            return
          }
          if (envelope.ok !== true) {
            const apiError = toApiError(envelope)
            if (apiError.code === 'PERMANENT_DISABLED' && state.mode === 'permanent') {
              // Session reviews default to permanent mode; a Host/cleanup setting may still
              // disallow it. Fall back to trash with an explicit notice and re-plan once.
              dialogStore.setState({
                mode: 'trash',
                typed: '',
                modeNotice: true,
                modeNoticeReason: 'permanent-disabled',
              })
              startPlan()
              return
            }
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: apiError })
            return
          }
          const plan = envelope.plan
          if (!isPlan(plan)) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: { transport: 'badResponse' } })
            return
          }
          if (planLeaksUncheckedTargets(plan, state)) {
            if (state.includeDescendants === true) {
              // Drop descendant expansion and plan again: the un-checked row must stay on disk.
              dialogStore.setState({ includeDescendants: false, descendantsAutoOff: true })
              startPlan()
              return
            }
            // Even without descendants the Host's plan still contains a target the user removed
            // (for example a folder sweep). Refuse to delete it: fail closed instead of ignoring the
            // checkbox (SPEC §9).
            dialogStore.setState({
              phase: 'failed',
              refreshing: false,
              failureStage: 'plan',
              error: { code: 'UNCHECKED_TARGET_LEAK' },
            })
            return
          }
          // 0.6.3 D: the typed folder name survives a re-plan while the expected name is the same;
          // when the plan now asks for a different one (or none), clearing it is explained.
          const current = dialogStore.getSnapshot()
          const previousConfirmation = current.plan && isTypedConfirmation(current.plan.confirmation)
            ? String(current.plan.confirmation.expected)
            : null
          const nextConfirmation = isTypedConfirmation(plan.confirmation)
            ? String(plan.confirmation.expected)
            : null
          const keepTyped = previousConfirmation !== null
            && nextConfirmation !== null
            && previousConfirmation === nextConfirmation
          const currentTyped = typeof current.typed === 'string' ? current.typed : ''
          dialogStore.setState({
            phase: 'review',
            refreshing: false,
            failureStage: null,
            error: null,
            plan: plan,
            mode: plan.mode === 'permanent' ? 'permanent' : 'trash',
            permAck: false,
            typed: keepTyped ? currentTyped : '',
            typedReset: keepTyped !== true && currentTyped !== '',
            knownNodes: mergeKnownNodes(state.knownNodes, plan, state.targets),
          })
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: { transport: 'network' } })
        })
      }

      function openDialog(rawTargets, options) {
        const targets = normalizeTargets(rawTargets)
        if (targets.length === 0) return
        // A workspace clear owns the dialog until it settles, and no review may replace one whose
        // delete/queue request is on the wire: closing it would abort the request and drop its result
        // (SPEC §9).
        const current = dialogStore.getSnapshot()
        if (current.clear !== null && current.phase !== 'idle' && current.phase !== 'done') return
        if (current.phase === 'deleting' || current.phase === 'deferring') return
        const surface = options && options.surface === 'settings' ? 'settings' : 'overlay'
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const activeIsBody = typeof document !== 'undefined' && active === document.body
        returnFocus = active && !activeIsBody && typeof active.focus === 'function' ? active : null
        clearDoneTimer()
        clearPlanDebounce()
        abortDialogFetch()
        abortUndoFetch()
        // A re-review of failed items keeps the user's mode but narrows the scope: only the named
        // targets are planned, so a workspace failure cannot sweep its Session history back in and a
        // Session failure cannot expand into its subagent family (0.6.5).
        const restored = {}
        if (options && (options.mode === 'trash' || options.mode === 'permanent')) restored.mode = options.mode
        else if (targets.every(function (target) { return target.kind === 'session' })) restored.mode = 'permanent'
        if (options && typeof options.includeSessions === 'boolean') restored.includeSessions = options.includeSessions
        if (options && typeof options.includeDescendants === 'boolean') restored.includeDescendants = options.includeDescendants
        dialogStore.setState(Object.assign(initialDialogState(), {
          phase: 'planning',
          targets: targets,
          surface: surface,
          selection: targets.map(targetKey),
          capabilities: {
            openPath: !!(deps.capabilities && deps.capabilities.openPath === true),
            // Needed to decide whether a `cacheDropped: false` result is a real leftover record or
            // just a Host without a projection-cache storage domain (0.7.0, P3).
            projectionCache: !!(deps.capabilities && deps.capabilities.projectionCache === true),
          },
        }, restored))
        startPlan()
      }

      // ------------------------------------------------ workspace session clear

      /** Fresh bookkeeping for one "清空工作区会话…" run (SPEC §7 item 5). */
      function initialClearState(workspace) {
        return {
          workspaceId: workspace.id,
          title: typeof workspace.title === 'string' ? workspace.title : '',
          /** Session logs matched by the pre-flight; the Host `total` counts before `limit`. */
          total: 0,
          deletable: 0,
          skipped: 0,
          /** `kind:id` keys already counted in `skipped`; a refilled page may repeat them. */
          skippedKeys: {},
          /** `UNKNOWN_SESSION` queue rebuilds already attempted for this clear. */
          resyncs: 0,
          /** `kind:id` keys the user un-checked; they must never reappear in a later batch. */
          excluded: {},
          /** Targets waiting for their own batch; the batch in flight lives in `targets`. */
          queued: [],
          /** The last candidates page was cut by the Host limit, so drain it and refill. */
          truncated: false,
          rounds: 0,
          batches: 0,
          done: { count: 0, trashed: 0, deleted: 0, bytes: 0, failed: 0, cachePending: 0 },
          // 0.6.5: one growing restore journal for the whole walk, so a multi-batch clear can still
          // undo every moved log from its final summary.
          restore: emptyRestoreJournal(),
          stop: null,
          /** The user asked to stop after the batch on the wire (0.6.3 E). */
          stopRequested: false,
        }
      }

      /**
       * One candidates page → deletable Session targets. `deletable: false` rows (live or running
       * in this app run) are counted instead of queued: a plan holding them could never execute.
       */
      function clearTargetsFrom(rows, excluded) {
        const targets = []
        const skippedTargets = []
        let skipped = 0
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]
          if (!row || typeof row.id !== 'string' || row.id === '') continue
          const target = { kind: 'session', id: row.id }
          if (typeof row.cwd === 'string' && row.cwd !== '') target.cwd = row.cwd
          if (row.deletable !== true) {
            skipped += 1
            skippedTargets.push(target)
            continue
          }
          // A row the user un-checked earlier must never be swept up by a later page.
          if (excluded && excluded[targetKey(target)] === true) continue
          targets.push(target)
        }
        return { targets: targets, skipped: skipped, skippedTargets: skippedTargets }
      }

      /**
       * Fold one candidates page's in-use rows into the clear's running count without double
       * counting: the same live Session reappears on every refilled page until the app restarts
       * (SPEC §9).
       * @param {object} clear - current clear bookkeeping.
       * @param {object[]} skippedTargets - rows this page reported as not deletable.
       * @returns {{ skipped: number, skippedKeys: Record<string, boolean>, added: number }}
       */
      function absorbSkipped(clear, skippedTargets) {
        const keys = Object.assign({}, clear && clear.skippedKeys && typeof clear.skippedKeys === 'object' ? clear.skippedKeys : {})
        let added = 0
        for (let i = 0; i < skippedTargets.length; i += 1) {
          const key = targetKey(skippedTargets[i])
          if (keys[key] === true) continue
          keys[key] = true
          added += 1
        }
        const previous = typeof clear?.skipped === 'number' ? clear.skipped : 0
        return { skipped: previous + added, skippedKeys: keys, added: added }
      }

      /**
       * True when every skipped row waits only on this app run (an open or running Session). Those
       * rows cannot be deleted now but can be queued for the next start, so the clear offers that
       * route instead of a dead end.
       */
      function skippedRowsWaitForRestart(rows) {
        let seen = 0
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]
          if (!row || row.deletable === true) continue
          seen += 1
          const codes = Array.isArray(row.blockerCodes) ? row.blockerCodes : []
          if (codes.length === 0) return false
          for (let j = 0; j < codes.length; j += 1) {
            if (DEFERRABLE_BLOCKER_CODES[codes[j]] !== true) return false
          }
        }
        return seen > 0
      }

      /**
       * One clear page. `sort: 'deletable'` keeps blocked rows (live/running/unreadable) behind the
       * deletable ones, so the first plan-sized batch is never filled with rows that cannot run.
       * `sortOverride` exists only for the one retry an older Host needs.
       */
      function clearCandidatesBody(clear, sortOverride) {
        return {
          // Only Session logs: the folder and its registration are untouched.
          filters: { workspaceId: clear.workspaceId, requireDeletable: false },
          sort: sortOverride === 'oldest' ? 'oldest' : 'deletable',
          limit: CLEAR_CANDIDATE_LIMIT,
        }
      }

      /**
       * Ask for one clear page, retrying once with the pre-0.6.5 `oldest` sort when an older Host
       * rejects the sort it does not know. Every other failure is returned untouched so the
       * existing error paths still see it.
       */
      function requestClearCandidates(clear, signal) {
        return request(ROUTE.candidates, clearCandidatesBody(clear), signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!envelope || envelope.transport || envelope.ok === true) return envelope
          const error = toApiError(envelope)
          const field = error.details && typeof error.details.field === 'string' ? error.details.field : ''
          if (error.code !== 'BAD_REQUEST' || field !== 'sort') return envelope
          return request(ROUTE.candidates, clearCandidatesBody(clear, 'oldest'), signal, PLAN_TIMEOUT_MS)
        })
      }

      /**
       * Context-menu entry "清空工作区会话…": pre-flight the workspace, then open the ordinary
       * review on its first batch. The dialog always opens (an empty or failed pre-flight is shown
       * inside it); the resolved `{ ok, empty?, total? }` only lets the caller answer a malformed
       * menu target with a toast.
       */
      function openWorkspaceClear(workspace, options) {
        const workspaceId = workspace && typeof workspace.id === 'string' ? workspace.id : ''
        if (workspaceId === '') return Promise.resolve({ ok: false, reason: 'badTarget' })
        // The settings page hosts its own copy of the dialog; opening the clear from there must use
        // that surface or the overlay copy would render behind the settings sheet.
        const surface = options && options.surface === 'settings' ? 'settings' : 'overlay'
        // A clear already in progress owns the dialog (its folded totals and queue would be lost if a
        // second context-menu action reset the store mid-walk).
        const running = dialogStore.getSnapshot()
        if (running.clear !== null && running.phase !== 'idle') return Promise.resolve({ ok: false, reason: 'busy' })
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const activeIsBody = typeof document !== 'undefined' && active === document.body
        returnFocus = active && !activeIsBody && typeof active.focus === 'function' ? active : null
        clearDoneTimer()
        clearPlanDebounce()
        abortDialogFetch()
        abortUndoFetch()
        const clear = initialClearState({ id: workspaceId, title: workspace.title })
        dialogStore.setState(Object.assign(initialDialogState(), {
          phase: 'planning',
          surface: surface,
          clear: clear,
        }))
        return runClearPreflight()
      }

      /**
       * Resolve the workspace's Session logs into the first batch. Nothing here closes the dialog:
       * a workspace that cannot be cleared, or a failed pre-flight, keeps the window and its review
       * so the reason is readable and retryable (SPEC §9).
       */
      function runClearPreflight() {
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return Promise.resolve({ ok: false, reason: 'badState' })
        const handle = beginDialogFetch()
        return requestClearCandidates(clear, handle.controller.signal).then(function (envelope) {
          if (!settleDialogFetch(handle)) return { ok: false, reason: 'superseded' }
          if (envelope.transport) {
            failDelete('plan', { transport: envelope.transport })
            return { ok: false, reason: envelope.transport }
          }
          if (envelope.ok !== true) {
            failDelete('plan', toApiError(envelope))
            return { ok: false, reason: 'api', error: toApiError(envelope) }
          }
          if (!Array.isArray(envelope.candidates)) {
            failDelete('plan', { transport: 'badResponse' })
            return { ok: false, reason: 'badResponse' }
          }
          const picked = clearTargetsFrom(envelope.candidates, clear.excluded)
          const total = typeof envelope.total === 'number' && envelope.total >= 0 ? envelope.total : envelope.candidates.length
          const absorbed = absorbSkipped(clear, picked.skippedTargets)
          if (picked.targets.length === 0) {
            if (picked.skippedTargets.length > 0 && skippedRowsWaitForRestart(envelope.candidates)) {
              // Every log waits only on this app run: show them with their blockers and offer the
              // "runs after this app exits" route instead of a dead end.
              const batch = picked.skippedTargets.slice(0, CLEAR_BATCH_TARGETS)
              dialogStore.setState({
                clear: Object.assign({}, dialogStore.getSnapshot().clear, {
                  total: total,
                  deletable: 0,
                  skipped: absorbed.skipped,
                  skippedKeys: absorbed.skippedKeys,
                  queued: picked.skippedTargets.slice(CLEAR_BATCH_TARGETS),
                  truncated: false,
                }),
                targets: batch,
                selection: batch.map(targetKey),
              })
              startPlan()
              return { ok: true, empty: false, total: total, deferredRoute: true }
            }
            // Nothing can be cleared now (no logs, or blockers a restart would not clear): say so
            // in the dialog instead of a toast that vanishes with the reason still unknown.
            dialogStore.setState({
              phase: 'done',
              refreshing: false,
              failureStage: null,
              error: null,
              result: null,
              clear: Object.assign({}, dialogStore.getSnapshot().clear, {
                total: total,
                deletable: 0,
                skipped: absorbed.skipped,
                skippedKeys: absorbed.skippedKeys,
                stop: { code: 'empty', remaining: total },
              }),
            })
            return { ok: true, empty: true, total: total, skipped: absorbed.skipped }
          }
          const current = dialogStore.getSnapshot()
          dialogStore.setState({
            clear: Object.assign({}, current.clear, {
              total: total,
              deletable: picked.targets.length,
              skipped: absorbed.skipped,
              skippedKeys: absorbed.skippedKeys,
              queued: picked.targets.slice(CLEAR_BATCH_TARGETS),
              truncated: envelope.truncated === true,
            }),
            targets: picked.targets.slice(0, CLEAR_BATCH_TARGETS),
            selection: picked.targets.slice(0, CLEAR_BATCH_TARGETS).map(targetKey),
          })
          startPlan()
          return { ok: true, empty: false, total: total }
        }).catch(function (error) {
          if (isAbortError(error)) return { ok: false, reason: 'superseded' }
          if (!settleDialogFetch(handle)) return { ok: false, reason: 'superseded' }
          failDelete('plan', { transport: 'network' })
          return { ok: false, reason: 'network' }
        })
      }

      /**
       * Retry the pre-flight of a clear that failed before any batch existed. The surface the
       * dialog was opened on (settings sheet or shell overlay) must survive the retry: switching
       * to `overlay` from the settings page hides the dialog behind the sheet (0.7.0, P2-2).
       */
      function reopenClearPreflight(clear, surface) {
        const current = dialogStore.getSnapshot()
        const nextSurface = surface === 'settings' || surface === 'overlay'
          ? surface
          : (current.surface === 'settings' ? 'settings' : 'overlay')
        dialogStore.setState(Object.assign(initialDialogState(), {
          phase: 'planning',
          surface: nextSurface,
          clear: initialClearState({ id: clear.workspaceId, title: clear.title }),
        }))
        void runClearPreflight()
      }

      /** Stable host element that outlives the settings panel the dialog was opened from. */
      function stableFocusFallback() {
        if (typeof document === 'undefined') return null
        const selectors = [
          // 0.7.0 (P2-10): plugin-owned stable controls first. After a successful delete the opener
          // row is usually gone, so focus lands on the selected page tab (or the page heading)
          // rather than a host selector that does not exist in the current shell.
          '.dsh-cleanup-tab[aria-selected="true"]',
          '.dsh-cleanup-page-title',
          // Overlay discoveries after a successful delete have no settings page to fall back to;
          // the plugin's sidebar toggle and the legacy header stay connected, so prefer them over
          // the host selectors that often do not exist in the current shell (0.7.0, P3).
          '.dsh-cleanup-sidebar-action',
          '[data-sidebar-workspace-header] button',
          '[data-sidebar-workspace-header]',
          '[data-dsh-settings-trigger]',
          '[data-testid="settings-trigger"]',
          '[data-settings-trigger]',
          '[role="main"]',
          '[data-dsh-app-frame]',
          '#root',
        ]
        for (let i = 0; i < selectors.length; i += 1) {
          let candidate = null
          try { candidate = document.querySelector(selectors[i]) } catch (error) { candidate = null }
          if (!candidate || candidate === document.body) continue
          return candidate
        }
        return null
      }

      function focusWithoutScroll(element) {
        if (!element || typeof element.focus !== 'function') return false
        if (element.isConnected === false) return false
        try { element.focus({ preventScroll: true }) } catch (error) {
          try { element.focus() } catch (ignored) { return false }
        }
        return typeof document !== 'undefined' && document.activeElement === element
      }

      /**
       * Focus-restore fallback: the element that opened the dialog often lives in
       * the settings section, which the host unmounts before the dialog appears.
       * Focus must not silently fall to <body> in that case, so fall back to a
       * stable host control (sidebar settings trigger or app frame), made
       * programmatically focusable for that one call and restored right after.
       */
      function focusStableFallback() {
        const fallback = stableFocusFallback()
        if (!fallback) return false
        if (focusWithoutScroll(fallback)) return true
        const alreadyProgrammatic = fallback.getAttribute('tabindex') === '-1'
        if (!alreadyProgrammatic) fallback.setAttribute('tabindex', '-1')
        const focused = focusWithoutScroll(fallback)
        if (focused && !alreadyProgrammatic) {
          fallback.addEventListener('blur', function () {
            if (fallback.getAttribute('tabindex') === '-1') fallback.removeAttribute('tabindex')
          }, { once: true })
        }
        return focused
      }

      function restoreFocus() {
        const target = returnFocus
        returnFocus = null
        if (target && focusWithoutScroll(target)) return
        focusStableFallback()
      }

      function closeDialog() {
        clearDoneTimer()
        clearPlanDebounce()
        doneAutoClose = false
        abortDialogFetch()
        abortOpenFetch()
        abortUndoFetch()
        dialogStore.setState(initialDialogState())
        restoreFocus()
      }

      /**
       * Close after a success that was already reported (toast or done summary). The opener is
       * frequently the row or settings section the deletion itself refreshed away, so drop the
       * captured element and let restoreFocus fall back to a stable control; focusing a detached
       * button would bounce to #root and restart Tab at the top of the page (0.7.0, P2-10).
       */
      function closeDialogAfterSuccess() {
        returnFocus = null
        closeDialog()
      }

      function dismissDialog() {
        const state = dialogStore.getSnapshot()
        const phase = state.phase
        if (phase === 'idle' || phase === 'deleting' || phase === 'deferring') return
        // 0.6.5: a running restore walk must not be dropped by a backdrop click or Escape: its
        // completed restores would vanish from the summary and the rest would be left ambiguous.
        // The walk offers its own cancel control instead.
        if (state.undoBusy === true) return
        closeDialog()
      }

      function disposeDialog() {
        const state = dialogStore.getSnapshot()
        // P1-5 (0.7.0): an in-flight delete, queue write or restore walk is never aborted or reset by
        // a teardown. The Host keeps executing; dropping the state would lose the result and the
        // undo credentials. Record that a summary should be preserved once it settles and return.
        if (
          state.phase === 'deleting'
          || state.phase === 'deferring'
          || state.undoBusy === true
        ) {
          dialogStore.setState({ keepSummary: true })
          return
        }
        clearDoneTimer()
        clearPlanDebounce()
        doneAutoClose = false
        abortDialogFetch()
        abortOpenFetch()
        abortUndoFetch()
        dialogStore.setState(initialDialogState())
        returnFocus = null
      }

      /**
       * 0.6.0 "Open in file manager" (SPEC §4.11/§10): ask the Host to open the folder it resolves
       * from the id. The client never sends a path. A failure is reported through the context-menu
       * toast, because replacing the review with an open error would drop the user's place.
       */
      function openTarget(kind, id, title) {
        if (!deps.capabilities || deps.capabilities.openPath !== true) return Promise.resolve()
        if (kind !== 'workspace' && kind !== 'session' && kind !== 'trash' && kind !== 'cache') return Promise.resolve()
        const payload = { kind: kind }
        if (kind !== 'cache') {
          if (typeof id !== 'string' || id === '') return Promise.resolve()
          payload.id = id
        }
        abortOpenFetch()
        const controller = new AbortController()
        openAbort = controller
        return request(ROUTE.open, payload, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (openAbort === controller) openAbort = null
          if (envelope && envelope.transport === undefined && envelope.ok === true) return
          const error = toApiError(envelope)
          const label = typeof title === 'string' && title !== '' ? title : ''
          notifyToast(label !== ''
            ? t('open.errorTitle') + ' · ' + apiErrorText(t, error)
            : apiErrorText(t, error))
        }).catch(function (error) {
          if (openAbort === controller) openAbort = null
          if (isAbortError(error)) return
          notifyToast(t('open.errorTitle') + ' · ' + apiErrorText(t, { transport: 'network' }))
        })
      }

      function retryDialog() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'failed') return
        // A workspace clear keeps its folded totals: retrying resumes the walk instead of dropping
        // back to a single-batch review (or closing the window and losing the summary).
        if (state.clear !== null) {
          if (state.clear.truncated === true && state.clear.rounds < CLEAR_MAX_ROUNDS) {
            dialogStore.setState({
              phase: 'deleting',
              failureStage: null,
              error: null,
              refreshing: false,
              clear: Object.assign({}, state.clear, { resyncs: 0 }),
            })
            refillClearQueue()
            return
          }
          if (state.targets.length > 0) {
            // An explicit retry gets a fresh `UNKNOWN_SESSION` budget: the user asked to try again,
            // so the walk may rebuild the queue a couple more times instead of dead-ending on the
            // previous attempt's exhausted counter.
            dialogStore.setState({
              phase: 'deleting',
              failureStage: null,
              error: null,
              refreshing: false,
              deletingStartedAt: Date.now(),
              clear: Object.assign({}, state.clear, { resyncs: 0 }),
            })
            runClearBatch()
            return
          }
          // Nothing is in flight: the failure happened before any batch, so re-run the pre-flight.
          reopenClearPreflight(state.clear, state.surface)
          return
        }
        if (state.targets.length === 0) {
          closeDialog()
          return
        }
        if (state.failureStage === 'defer') {
          // The plan is still the one the user reviewed; retrying the queue write
          // must not consume time re-planning.
          dialogStore.setState({ phase: 'review', failureStage: null, error: null, refreshing: false })
          deferPlan()
          return
        }
        // P3 (0.7.0): a delete that timed out may have completed on the Host. Re-planning must not
        // keep a typed folder confirmation that was given for an inventory that may have changed.
        const timedOut = state.failureStage === 'delete'
          && state.error !== null && state.error !== undefined
          && state.error.transport === 'timeout'
        if (timedOut) dialogStore.setState({ typed: '', typedReset: false, permAck: false })
        startPlan()
      }

      /**
       * "Refresh inventory and review again" for a delete that timed out (0.7.0, P3). A timeout
       * only means the client stopped waiting, so re-read the Host state and plan again instead of
       * retrying the same reviewed set blind. The typed confirmation and acknowledgement are
       * cleared because the target set may have changed while the Host was still working.
       */
      function refreshAfterTimeout() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'failed' || state.failureStage !== 'delete') return
        if (!state.error || state.error.transport !== 'timeout') return
        notifyMutation()
        dialogStore.setState({ typed: '', typedReset: false, permAck: false })
        startPlan()
      }

      function setDialogMode(mode) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (mode !== 'trash' && mode !== 'permanent') return
        if (mode === state.mode) return
        if (mode === 'permanent') {
          if (state.plan && state.plan.allowPermanentDeletion === false) return
          // The refusal is about the targets that are actually planned, not every reviewed row.
          const planned = plannedTargets(state)
          let workspaceTargets = 0
          for (let i = 0; i < planned.length; i += 1) {
            if (planned[i].kind === 'workspace') workspaceTargets += 1
          }
          if (workspaceTargets > 1) return
        }
        dialogStore.setState({ mode: mode, modeNotice: false, modeNoticeReason: null, permAck: false })
        startPlan()
      }

      /**
       * Explicit force-delete toggle for sessions that are open in this app run but idle. The Host
       * re-plans with `force: true`; a running session remains a blocker (SPEC §9). Any change to the
       * reviewed session set clears the flag so a later selection is never force-deleted implicitly.
       * @param {boolean} value - whether the user accepted the force-delete risk.
       */
      function setDialogForce(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (state.clear !== null) return
        if (state.force === (value === true)) return
        dialogStore.setState({ force: value === true, permAck: false })
        startPlan()
      }

      function setIncludeSessions(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (state.includeSessions === (value === true)) return
        dialogStore.setState({ includeSessions: value === true, permAck: false })
        startPlan()
      }

      /**
       * Light acknowledgement for a permanent review covering more than one Session log (0.7.0,
       * P1-3). The dialog disables its confirm button until this is true; the guard is deliberately
       * UI-only so `confirmDelete` and the Host contract are unchanged. Every mode/selection/force/
       * plan change resets it, so an old acknowledgement can never authorize a new target set.
       * @param {boolean} value - whether the user ticked the acknowledgement.
       */
      function setDialogPermAck(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        const next = value === true
        if (state.permAck === next) return
        dialogStore.setState({ permAck: next })
      }

      /**
       * Keep `clear.excluded` in step with the visible batch's checkboxes: an un-checked row must
       * not be swept up again when the walk refills from the next candidates page.
       */
      function clearExclusionPatch(clear, targets, selection) {
        if (clear === null) return null
        const included = {}
        for (let i = 0; i < selection.length; i += 1) included[selection[i]] = true
        const excluded = Object.assign({}, clear.excluded)
        for (let i = 0; i < targets.length; i += 1) {
          const key = targetKey(targets[i])
          if (included[key] === true) delete excluded[key]
          else excluded[key] = true
        }
        // The queued tail is filtered when the next batch is formed (advanceClear), not here: an
        // un-check followed by a re-check must keep the target eligible for a later batch.
        return Object.assign({}, clear, { excluded: excluded })
      }

      /**
       * A tree node un-checked inside a workspace clear must be recorded like an un-checked row,
       * so a refilled candidates page can never bring it back (SPEC §9).
       */
      function clearNodeExclusionPatch(clear, nodes, checkedNodeSet) {
        if (clear === null) return null
        const excluded = Object.assign({}, clear.excluded)
        const ids = Object.keys(nodes)
        for (let i = 0; i < ids.length; i += 1) {
          const key = 'session:' + ids[i]
          if (checkedNodeSet[ids[i]] === true) delete excluded[key]
          else excluded[key] = true
        }
        // As above: keep the queue intact so a re-check can make the target eligible again; the
        // batch builder skips currently excluded targets.
        return Object.assign({}, clear, { excluded: excluded })
      }

      /**
       * Store patch for a new selection: exclusions are recorded immediately, while the typed
       * confirmation is left alone — whether it survives is decided when the re-plan lands
       * (0.6.3 D: same `confirmation.expected` keeps it, a different one clears it with a notice).
       */
      function selectionPatch(state, selection) {
        return {
          selection: selection,
          clear: clearExclusionPatch(state.clear, state.targets, selection),
        }
      }

      /**
       * Review checkbox. Only checked targets are planned, so un-checking a row re-plans without
       * it — also inside a workspace clear, where the un-checked row is additionally excluded from
       * the remaining batches.
       */
      function setDialogSelection(key, checked) {
        const state = dialogStore.getSnapshot()
        // Selection stays editable while a re-plan is in flight; the edits are coalesced below.
        if (state.phase !== 'review') return
        if (typeof key !== 'string' || key === '') return
        const selected = {}
        for (let i = 0; i < state.selection.length; i += 1) selected[state.selection[i]] = true
        const wasChecked = selected[key] === true
        if ((checked === true) === wasChecked) return
        if (checked === true) selected[key] = true
        else delete selected[key]
        const patch = selectionPatch(state, Object.keys(selected))
        patch.force = false
        patch.permAck = false
        // Row/tree coherence (SPEC §9): an un-checked Session row must not leave its known
        // subagent nodes checked, or an explicit re-plan could still name them.
        if (checked !== true && key.indexOf('session:') === 0) {
          const rootId = key.slice('session:'.length)
          const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
          const nodeChecked = checkedNodeSet(state)
          const nodeIds = Object.keys(nodes)
          for (let i = 0; i < nodeIds.length; i += 1) {
            const node = nodes[nodeIds[i]]
            if (node && node.rootId === rootId) delete nodeChecked[nodeIds[i]]
          }
          const nextNodes = []
          for (let i = 0; i < nodeIds.length; i += 1) {
            if (nodeChecked[nodeIds[i]] === true) nextNodes.push(nodeIds[i])
          }
          patch.nodeSelection = nextNodes
          if (state.clear !== null) patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, nodes, nodeChecked)
        }
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      /** Current node-checked set, materialized (`includeDescendants: true` means every node). */
      function checkedNodeSet(state) {
        const checked = Object.create(null)
        const ids = knownNodeIds(state)
        for (let i = 0; i < ids.length; i += 1) {
          if (nodeIsSelected(state, ids[i]) === true) checked[ids[i]] = true
        }
        return checked
      }

      /**
       * One family-tree checkbox (SPEC §9). Checking a node checks its subtree, un-checking it
       * un-checks its subtree; either action turns the `同时删除子代理会话` switch off (with the
       * existing auto-off explanation) and plans an explicit target set. The switch and the tree
       * stay two views of one set, so the same node set is also what the plan body names.
       */
      function setDialogNodeSelection(nodeId, checked) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        if (typeof nodeId !== 'string' || nodeId === '') return
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        if (nodes[nodeId] === undefined) return
        const selected = checkedNodeSet(state)
        const subtree = nodeSubtreeIds(nodes, nodeId)
        let changed = false
        for (let i = 0; i < subtree.length; i += 1) {
          const id = subtree[i]
          const shouldCheck = checked === true
          const wasChecked = selected[id] === true
          if (wasChecked === shouldCheck) continue
          changed = true
          if (shouldCheck) selected[id] = true
          else delete selected[id]
        }
        if (changed === false) return
        const nextSelection = []
        const ids = Object.keys(nodes)
        for (let i = 0; i < ids.length; i += 1) {
          if (selected[ids[i]] === true) nextSelection.push(ids[i])
        }
        const patch = selectionPatch(state, state.selection)
        patch.nodeSelection = nextSelection
        patch.force = false
        patch.permAck = false
        patch.includeDescendants = false
        // The auto-off explanation only applies when THIS toggle turned the switch off; a node
        // edit while it was already off (or inside a workspace clear) must not raise it (§9).
        patch.descendantsAutoOff = state.includeDescendants === true || state.descendantsAutoOff === true
        if (state.clear !== null) patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, nodes, selected)
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      /** Expand/collapse one reviewed row's ride-along list; presentation only, never re-plans. */
      function toggleDialogGroup(key) {
        if (typeof key !== 'string' || key === '') return
        dialogStore.setState(function (current) {
          const expanded = Object.assign({}, current.expandedGroups)
          if (expanded[key] === true) delete expanded[key]
          else expanded[key] = true
          return Object.assign({}, current, { expandedGroups: expanded })
        })
      }

      /** Invert every reviewed row and tree node ("反选"), which may leave nothing checked. */
      function invertDialogTargetSelection() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        const selected = {}
        for (let i = 0; i < state.selection.length; i += 1) selected[state.selection[i]] = true
        const next = []
        for (let i = 0; i < state.targets.length; i += 1) {
          const key = targetKey(state.targets[i])
          if (selected[key] !== true) next.push(key)
        }
        const patch = selectionPatch(state, next)
        patch.force = false
        patch.permAck = false
        const nodeIds = knownNodeIds(state)
        if (nodeIds.length > 0) {
          const checkedNodes = checkedNodeSet(state)
          const nextNodes = []
          for (let i = 0; i < nodeIds.length; i += 1) {
            if (checkedNodes[nodeIds[i]] !== true) nextNodes.push(nodeIds[i])
          }
          patch.nodeSelection = nextNodes
          patch.includeDescendants = false
          if (state.clear !== null) {
            const checkedSet = Object.create(null)
            for (let i = 0; i < nextNodes.length; i += 1) checkedSet[nextNodes[i]] = true
            patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, state.knownNodes, checkedSet)
          }
        }
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      /** Include or exclude subagent descendants (SPEC §4.3 `includeDescendants`). */
      function setIncludeDescendants(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (state.clear !== null) return
        if (state.includeDescendants === (value === true)) return
        // Switch on ⇒ every node is selected again. Switch off ⇒ no node is selected: the family
        // stays on disk unless the user checks single nodes in the tree afterwards (SPEC §9).
        dialogStore.setState({
          includeDescendants: value === true,
          nodeSelection: [],
          descendantsAutoOff: false,
          force: false,
          permAck: false,
        })
        startPlan()
      }

      /** Re-check every reviewed row and every tree node after the user narrowed the selection. */
      function selectAllDialogTargets() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        const nodeIds = knownNodeIds(state)
        const allRows = state.selection.length === state.targets.length
        const allNodes = checkedNodeSet(state)
        let everyNode = true
        for (let i = 0; i < nodeIds.length; i += 1) {
          if (allNodes[nodeIds[i]] !== true) { everyNode = false; break }
        }
        if (allRows && (nodeIds.length === 0 || everyNode)) return
        const patch = selectionPatch(state, state.targets.map(targetKey))
        patch.force = false
        patch.permAck = false
        if (nodeIds.length > 0 && state.includeDescendants !== true) {
          patch.nodeSelection = nodeIds
          const checkedSet = Object.create(null)
          for (let i = 0; i < nodeIds.length; i += 1) checkedSet[nodeIds[i]] = true
          if (state.clear !== null) patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, state.knownNodes, checkedSet)
        }
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      function setTypedText(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        dialogStore.setState({ typed: typeof value === 'string' ? value : '', typedReset: false })
      }

      /**
       * Queue the reviewed deletion for the next DSH start (task-9). Only offered
       * for plans whose only blockers are cleared by a restart, so the queued
       * entry is expected to succeed then. Sends the reviewed mode/options and, for
       * a permanent workspace-dir plan, the typed confirmation text.
       */
      function deferPlan() {
        const state = dialogStore.getSnapshot()
        const plan = state.plan
        if (state.phase !== 'review' || state.refreshing === true || !plan) return
        if (!Array.isArray(plan.targets) || plan.targets.length === 0) {
          dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: 'badResponse' } })
          return
        }
        if (!planDeferrability(plan).canDefer) return
        // P2-1 (0.7.0): queueing a permanent deletion for the next start is as irreversible as
        // deleting now, so the permanent acknowledgement is required here too, not only in the
        // disabled footer button.
        if (permanentAckInfo(state, plan).required && state.permAck !== true) return
        const confirmation = isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
        if (confirmation !== null && state.typed.trim() !== String(confirmation.expected)) return
        const handle = beginDialogFetch()
        const body = deferRequestBody(state, plan)
        dialogStore.setState({ phase: 'deferring', error: null, failureStage: null, deferred: null })
        request(ROUTE.defer, body, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: envelope.transport } })
            return
          }
          if (envelope.ok !== true) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: toApiError(envelope) })
            return
          }
          if (!isDeferResult(envelope.deferred)) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: 'badResponse' } })
            return
          }
          const deferred = envelope.deferred
          const entryIds = []
          for (let i = 0; i < deferred.entryIds.length; i += 1) {
            if (typeof deferred.entryIds[i] === 'string' && deferred.entryIds[i] !== '') entryIds.push(deferred.entryIds[i])
          }
          const count = deferred.count > 0 ? Math.floor(deferred.count) : 0
          dialogStore.setState({
            phase: 'deferred',
            refreshing: false,
            failureStage: null,
            error: null,
            deferred: { count: count, entryIds: entryIds, replaced: deferred.replaced === true, mode: body.mode },
          })
          // Any mounted settings page should reload its deferred notice.
          mutations.bump()
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: 'network' } })
        })
      }

      function confirmDelete() {
        const state = dialogStore.getSnapshot()
        const plan = state.plan
        if (state.phase !== 'review' || state.refreshing === true || !plan) return
        if (Array.isArray(plan.blockers) && plan.blockers.length > 0) return
        const confirmation = isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
        const typed = state.typed.trim()
        if (confirmation !== null && typed !== String(confirmation.expected)) return
        const handle = beginDialogFetch()
        dialogStore.setState({ phase: 'deleting', error: null, failureStage: null, deletingStartedAt: Date.now() })
        executePlan(plan, confirmation !== null ? typed : '', handle.controller.signal).then(function (outcome) {
          if (!settleDialogFetch(handle)) return
          if (!outcome.ok) {
            failDelete('delete', outcome.error)
            return
          }
          // A workspace clear keeps going batch by batch instead of settling on the first result.
          if (dialogStore.getSnapshot().clear !== null) {
            advanceClear(outcome.result)
            return
          }
          finishDelete(outcome.result)
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('delete', { transport: 'network' })
        })
      }

      // --------------------------------------------------- delete result / batches

      function resultCounts(result) {
        const totals = result && result.totals && typeof result.totals === 'object' ? result.totals : {}
        const trashed = typeof totals.trashed === 'number' ? totals.trashed : 0
        const deleted = typeof totals.deleted === 'number' ? totals.deleted : 0
        return {
          count: trashed + deleted,
          trashed: trashed,
          deleted: deleted,
          bytes: typeof totals.bytes === 'number' ? totals.bytes : 0,
          failed: typeof totals.failed === 'number' ? totals.failed : 0,
        }
      }

      /**
       * Success feedback for a fully successful delete or clear (SPEC §9). The review closes with
       * this toast instead of a done summary; a partial or failed result keeps the done view.
       * @param {{ count: number, trashed?: number, deleted?: number, bytes: number }} counts - counts.
       * @returns {string}
       */
      function successToastText(counts) {
        const count = typeof counts.count === 'number' ? counts.count : 0
        const trashed = typeof counts.trashed === 'number' ? counts.trashed : 0
        const deleted = typeof counts.deleted === 'number' ? counts.deleted : 0
        const size = formatBytes(typeof counts.bytes === 'number' ? counts.bytes : 0)
        if (trashed > 0 && deleted > 0) {
          // Both numbers are named explicitly (0.7.0): the old copy made the reader subtract.
          return plural(t, 'toast.deleteMixed', count, {
            size: size,
            trashed: formatNumber(trashed),
            perm: formatNumber(deleted),
          })
        }
        if (trashed > 0) return plural(t, 'toast.deleteTrash', count, { size: size })
        return plural(t, 'toast.deletePermanent', count, { size: size })
      }

      /** Successful Session removals whose projection-cache record could not be dropped. */
      function cachePendingOf(items) {
        // `cacheDropped: false` is also what a Host without a projection-cache storage domain
        // reports; only a Host with the capability can have a pending record (0.7.0, P3).
        if (!deps.capabilities || deps.capabilities.projectionCache !== true) return 0
        const list = Array.isArray(items) ? items : []
        let count = 0
        for (let i = 0; i < list.length; i += 1) {
          if (list[i] && list[i].cacheDropped === false) count += 1
        }
        return count
      }

      /**
       * Inline "Undo delete" toast action for moved items (0.7.0, P2-4). The restore journal's
       * entry ids are captured in this closure: the dialog store is reset when the review closes,
       * so the action must not read it when the toast button is clicked. Every entry is attempted
       * even when an earlier one fails; the accumulated failure still rejects afterwards so the
       * Host shows `failureLabel`, while a partial success triggers the mutation refresh.
       * @param {Array} entries - restore-journal entries.
       * @returns {object | null} host toast action, or null when nothing is restorable.
       */
      function undoActionForEntries(entries) {
        const ids = []
        if (Array.isArray(entries)) {
          for (let i = 0; i < entries.length; i += 1) {
            const entry = entries[i]
            if (entry && typeof entry.entryId === 'string' && entry.entryId !== '') ids.push(entry.entryId)
          }
        }
        if (ids.length === 0) return null
        return {
          label: t('action.undoDelete'),
          failureLabel: t('toast.undoFailed'),
          run: function () {
            let chain = Promise.resolve()
            let failed = 0
            let lastError = null
            for (let i = 0; i < ids.length; i += 1) {
              const entryId = ids[i]
              chain = chain.then(function () {
                return request(ROUTE.trashRestore, { entryId: entryId }, undefined, REQUEST_TIMEOUT_MS)
                  .then(function (envelope) {
                    if (envelope && envelope.transport === undefined && envelope.ok === true) return undefined
                    failed += 1
                    lastError = new Error('cleanup restore failed')
                    return undefined
                  }, function (error) {
                    failed += 1
                    lastError = error instanceof Error ? error : new Error('cleanup restore failed')
                    return undefined
                  })
              })
            }
            return chain.then(function () {
              notifyMutation()
              if (failed > 0) throw lastError || new Error('cleanup restore failed')
              return undefined
            })
          },
        }
      }

      /**
       * One plan → admission → execute round. Resolves instead of writing a phase, so the batch
       * walker can decide whether to continue, stop or report a failure.
       */
      function executePlan(plan, typedText, signal) {
        const body = { planId: plan.planId }
        if (typeof typedText === 'string' && typedText !== '') body.confirmationText = typedText
        return request(ROUTE.delete, body, signal, LONG_REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (envelope.transport) return { ok: false, error: { transport: envelope.transport } }
          if (envelope.ok !== true) return { ok: false, error: toApiError(envelope) }
          if (!isDeleteResult(envelope.result)) return { ok: false, error: { transport: 'badResponse' } }
          return { ok: true, result: envelope.result }
        })
      }

      /** Settle a one-shot deletion: success closes with a toast, a partial/failed result stays. */
      function finishDelete(result) {
        const counts = resultCounts(result)
        notifyMutation()
        let toastUnavailable = false
        if (counts.failed === 0 && counts.count > 0) {
          const state = dialogStore.getSnapshot()
          const plan = state.plan
          const forceNote = plan && plan.force === true ? t('toast.forceNote') : ''
          let text = successToastText(counts) + forceNote
          // P2-4: a Session whose projection cache was not dropped still succeeded; say so rather
          // than presenting a clean result that leaves stale cache behind.
          const cachePending = cachePendingOf(result && result.items)
          if (cachePending > 0) text += plural(t, 'toast.cachePending', cachePending)
          // Only moved (trashed) items can be undone; permanent deletes never enter the journal.
          const action = counts.trashed > 0 ? undoActionForEntries(resultRestoreJournal(result).entries) : null
          // If the Host cannot show a toast (no contextMenus.notify, or it threw), keep the done
          // summary with its Undo / Open trash controls instead of closing with no feedback.
          if (notifyToast(text, true, action) !== false) {
            closeDialogAfterSuccess()
            return
          }
          toastUnavailable = true
        }
        dialogStore.setState({
          phase: 'done',
          refreshing: false,
          failureStage: null,
          error: null,
          result: result,
          undoBusy: false,
          undoResult: null,
          undoEntries: [],
        })
        // This fallthrough is a zero-item success or a result with failures. Failures (and the
        // occasional zero-item fallback) stay in the live region; only the zero-item fallback may
        // arm the legacy dwell, while normal clean results already closed with a toast above.
        doneAutoClose = counts.failed === 0 && toastUnavailable !== true && dialogStore.getSnapshot().keepSummary !== true
        scheduleDoneTimer()
      }

      function failDelete(stage, error) {
        dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: stage, error: error })
      }

      /**
       * Undo the moved items of a result straight from the done view (SPEC §4.5/§9, 0.6.3/0.6.5).
       *
       * The restore journal names the trash entries the result proves are in the trash: a `trashed`
       * item, plus a `failed` item whose payload moved before its registration write failed. Items
       * that never moved, and items permanently deleted, are not touched. Restores run one at a time
       * and record their own outcome, so a partial failure or a cancel keeps the successes and names
       * each failure with its reason. A later close or dispose supersedes the walk (its result must
       * not overwrite a newer review), while `cancelUndo` finishes it with the partial outcome.
       * @returns {Promise<void>} resolves when the walk settles.
       */
      function undoLastDelete() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done') return Promise.resolve()
        if (state.undoBusy === true) return Promise.resolve()
        const journal = restoreJournalOf(state)
        const previous = Array.isArray(state.undoEntries) ? state.undoEntries : []
        let work
        if (state.undoResult === null) {
          // First click: address every entry the result proves is in the trash.
          if (journal.entries.length === 0) return Promise.resolve()
          work = journal.entries.map(function (entry) {
            return {
              entryId: entry.entryId,
              kind: entry.kind,
              id: entry.id,
              title: entry.title,
              status: 'pending',
              error: null,
            }
          })
        } else {
          // Retry: only the entries that failed, so a successful restore is never repeated.
          work = previous.map(function (entry) { return Object.assign({}, entry) })
          if (!work.some(function (entry) { return entry.status === 'failed' })) return Promise.resolve()
        }
        abortUndoFetch()
        const token = undoToken
        undoCancelToken = null
        const controller = new AbortController()
        undoAbort = controller
        // A summary being undone must not vanish under the user: the dwell timer stops for good.
        clearDoneTimer()
        dialogStore.setState({ undoBusy: true, undoEntries: work })
        const attempt = work.filter(function (entry) { return entry.status === 'pending' || entry.status === 'failed' })
        let newlyRestored = 0
        const cancelFrom = function (start) {
          for (let index = start; index < attempt.length; index += 1) {
            if (attempt[index].status === 'restored') continue
            attempt[index].status = 'failed'
            attempt[index].error = { code: 'CANCELLED', message: '' }
          }
        }
        let chain = Promise.resolve()
        for (let i = 0; i < attempt.length; i += 1) {
          const entry = attempt[i]
          chain = chain.then(function () {
            if (token !== undoToken || controller.signal.aborted) return undefined
            if (undoCancelToken === token) {
              cancelFrom(i)
              return undefined
            }
            return request(ROUTE.trashRestore, { entryId: entry.entryId }, controller.signal, REQUEST_TIMEOUT_MS)
              .then(function (envelope) {
                if (token !== undoToken) return
                if (envelope && envelope.transport === undefined && envelope.ok === true) {
                  entry.status = 'restored'
                  entry.error = null
                  newlyRestored += 1
                  return
                }
                entry.status = 'failed'
                entry.error = toApiError(envelope)
              })
              .catch(function (error) {
                if (token !== undoToken) return undefined
                if (isAbortError(error)) {
                  // The user cancelled (or a teardown aborted): the outcome of this one request is
                  // unknown, and the rest were never attempted. Both stay retryable with a reason.
                  cancelFrom(i)
                  return undefined
                }
                entry.status = 'failed'
                entry.error = { transport: 'network' }
                return undefined
              })
          })
        }
        return chain.then(function () {
          if (undoAbort === controller) undoAbort = null
          if (token !== undoToken) return
          // A cancel between two requests leaves the unattempted entries pending: fold them into
          // the failed set so the retry covers them and the summary never looks complete.
          for (let i = 0; i < attempt.length; i += 1) {
            if (attempt[i].status === 'restored') continue
            if (attempt[i].status === 'failed') continue
            attempt[i].status = 'failed'
            attempt[i].error = { code: 'CANCELLED', message: '' }
          }
          let restored = 0
          let failed = 0
          for (let i = 0; i < work.length; i += 1) {
            if (work[i].status === 'restored') restored += 1
            else if (work[i].status === 'failed') failed += 1
          }
          dialogStore.setState({ undoBusy: false, undoEntries: work, undoResult: { ok: restored, failed: failed } })
          // The trash list and the session catalog changed; a mounted settings page reloads both, and
          // one follow-up refresh makes a restored sidebar row visible even if the refresh above was
          // already in flight (the same single-flight rule the trash-tab restore follows).
          const refreshPending = notifyMutation()
          if (newlyRestored > 0 && typeof deps.scheduleRestoreRefresh === 'function') deps.scheduleRestoreRefresh(refreshPending)
        })
      }

      /**
       * Ask a running restore walk to stop (0.6.5). The request on the wire is aborted; the walk
       * records its completed restores and marks the current/remaining entries as cancelled with a
       * reason, so "retry failed" can finish them without repeating a success.
       */
      function cancelUndo() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done' || state.undoBusy !== true) return
        if (undoAbort === null) return
        undoCancelToken = undoToken
        try { undoAbort.abort() } catch (error) { /* abort is best effort */ }
      }

      /**
       * Re-review only the delete failures that never moved (0.6.5): a fresh plan over their exact
       * ids, preserving the user's mode but never reusing the consumed plan. Defaults narrow the
       * scope to the named rows (`includeSessions`/`includeDescendants` false), so a workspace
       * failure cannot sweep its Session history and a Session failure cannot expand its family.
       */
      function reviewFailedItems() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done' || state.undoBusy === true) return
        const journal = restoreJournalOf(state)
        const targets = []
        for (let i = 0; i < journal.failedItems.length; i += 1) {
          const item = journal.failedItems[i]
          if (!item || typeof item.id !== 'string' || item.id === '') continue
          targets.push({ kind: item.kind, id: item.id })
        }
        if (targets.length === 0) return
        openDialog(targets, {
          surface: state.surface,
          mode: state.mode === 'permanent' ? 'permanent' : 'trash',
          includeSessions: false,
          includeDescendants: false,
        })
      }

      /** `kind:id` keys a delete result reports as removed from disk. */
      function completedTargetKeys(result) {
        const keys = Object.create(null)
        const items = result && Array.isArray(result.items) ? result.items : []
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (!item || typeof item.id !== 'string') continue
          if (item.status !== 'trashed' && item.status !== 'deleted') continue
          keys[String(item.kind) + ':' + item.id] = true
        }
        return keys
      }

      /**
       * Ask a running workspace clear to stop once the batch on the wire finishes (0.6.3 E).
       *
       * Only a flag is set: the current batch still completes (its result must be counted and the
       * Host has already started mutating), and `advanceClear` settles with `stopped` instead of
       * planning the next batch. Nothing else in the dialog is disabled by the request.
       */
      function requestClearStop() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'deleting' || state.clear === null) return
        if (state.clear.stopRequested === true) return
        dialogStore.setState({ clear: Object.assign({}, state.clear, { stopRequested: true }) })
      }

      /**
       * Advance a workspace clear after one executed batch: fold its counts, then start the next
       * batch, refill from the Host when the page is drained, or settle. No batch is reviewed on
       * its own — the review the user confirmed covers the whole clear.
       */
      function advanceClear(result) {
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return
        const counts = resultCounts(result)
        // A batch plan expands subagent descendants, so a batch can delete a log that is queued for
        // a later batch. Prune those ids before the next plan: planning a vanished target fails the
        // whole batch with UNKNOWN_SESSION (SPEC §9).
        const completed = completedTargetKeys(result)
        const queued = clear.queued.filter(function (target) {
          const key = targetKey(target)
          // A target the user un-checked must not be re-added by the next batch either: the queue may
          // still hold it from the first candidates page (SPEC §9 unchecked/excluded rows).
          if (clear.excluded && typeof clear.excluded === 'object' && clear.excluded[key] === true) return false
          return completed[key] !== true
        })
        const next = Object.assign({}, clear, {
          queued: queued,
          resyncs: 0,
          done: {
            count: clear.done.count + counts.count,
            trashed: (typeof clear.done.trashed === 'number' ? clear.done.trashed : 0) + counts.trashed,
            deleted: (typeof clear.done.deleted === 'number' ? clear.done.deleted : 0) + counts.deleted,
            bytes: clear.done.bytes + counts.bytes,
            failed: clear.done.failed + counts.failed,
            cachePending: (typeof clear.done.cachePending === 'number' ? clear.done.cachePending : 0)
              + cachePendingOf(result && result.items),
          },
          batches: clear.batches + 1,
          // Fold this batch into the running journal: every batch result is merged by entry id, so
          // the final undo covers the whole clear without losing or duplicating a moved log (0.6.5).
          restore: mergeRestoreJournal(clear.restore, result),
        })
        notifyMutation()
        // 0.6.3 E: a stop request takes effect between batches, never mid-batch. The remainder is
        // the queue plus the unread part of a truncated pre-flight total (queued is 0 when only
        // unread pages are left, so it would understate the work that remains).
        if (next.stopRequested === true) {
          const remaining = clearStopRemaining({ ...state, clear: next, targets: [] })
          dialogStore.setState({ targets: [], plan: null, refreshing: false, clear: next })
          // A stop that arrives with nothing left is not a stopped walk: everything was cleared, so
          // settle as drained instead of telling the user 0 items remain "uncleared".
          settleClear(remaining > 0 ? 'stopped' : null, remaining)
          return
        }
        if (next.queued.length > 0) {
          const nextBatch = next.queued.slice(0, CLEAR_BATCH_TARGETS)
          dialogStore.setState({
            targets: nextBatch,
            selection: nextBatch.map(targetKey),
            plan: null,
            refreshing: false,
            clear: Object.assign({}, next, { queued: next.queued.slice(CLEAR_BATCH_TARGETS) }),
          })
          runClearBatch()
          return
        }
        if (next.truncated === true && next.rounds < CLEAR_MAX_ROUNDS) {
          dialogStore.setState({ targets: [], plan: null, refreshing: false, clear: Object.assign({}, next, { queued: [] }) })
          refillClearQueue()
          return
        }
        dialogStore.setState({ targets: [], plan: null, clear: next })
        settleClear(next.truncated === true ? 'limit' : null)
      }

      /** End a clear: `stopCode` null means the workspace is drained. */
      function settleClear(stopCode, stopRemaining) {
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return
        const excludedCount = clear.excluded && typeof clear.excluded === 'object' ? Object.keys(clear.excluded).length : 0
        const drained = stopCode === null && clear.done.failed === 0 && clear.skipped === 0 && excludedCount === 0
        let toastUnavailable = false
        // A fully successful clear closes the review with a toast; skipped, excluded, failed or
        // stopped walks keep their summary so the remaining work stays visible (SPEC §9).
        if (drained && clear.done.count > 0) {
          let text = successToastText({
            count: clear.done.count,
            trashed: typeof clear.done.trashed === 'number' ? clear.done.trashed : 0,
            deleted: typeof clear.done.deleted === 'number' ? clear.done.deleted : 0,
            bytes: clear.done.bytes,
          })
          // P2-4: report cache records the clear could not drop, and attach the same one-click undo
          // as a single delete. The journal's entry ids are captured before the store is reset.
          const cachePending = typeof clear.done.cachePending === 'number' ? clear.done.cachePending : 0
          if (cachePending > 0) text += plural(t, 'toast.cachePending', cachePending)
          const trashed = typeof clear.done.trashed === 'number' ? clear.done.trashed : 0
          const action = trashed > 0 ? undoActionForEntries(restoreJournalOf(state).entries) : null
          if (notifyToast(text, true, action) !== false) {
            closeDialogAfterSuccess()
            return
          }
          toastUnavailable = true
        }
        // What is left when the walk stops early: an explicit count when the caller knows it,
        // otherwise the queue plus the batch that was not executed.
        const remaining = stopCode === null
          ? 0
          : (typeof stopRemaining === 'number' && stopRemaining >= 0
            ? stopRemaining
            : clear.queued.length + (Array.isArray(state.targets) ? state.targets.length : 0))
        dialogStore.setState({
          phase: 'done',
          refreshing: false,
          failureStage: null,
          error: null,
          result: null,
          undoBusy: false,
          undoResult: null,
          undoEntries: [],
          clear: Object.assign({}, clear, { stop: stopCode === null ? null : { code: stopCode, remaining: remaining } }),
        })
        // Only a fully drained clear may dismiss itself. "Skipped", "excluded" or a stopped walk all
        // mean the workspace is not empty, so the summary must stay until the user closes it (SPEC §9).
        doneAutoClose = drained && toastUnavailable !== true
        scheduleDoneTimer()
      }

      /**
       * How many logs a stopped clear still has to delete, as a lower bound. The queue plus the batch
       * that was not executed is always known; a truncated pre-flight adds an estimate for pages not
       * read yet (the Host total minus what this walk already counted).
       * @param {object} state - page/dialog snapshot.
       * @returns {number}
       */
      function clearStopRemaining(state) {
        const clear = state && state.clear ? state.clear : null
        if (clear === null) return 0
        const queued = Array.isArray(clear.queued) ? clear.queued.length : 0
        const targets = Array.isArray(state.targets) ? state.targets.length : 0
        const excludedCount = clear.excluded && typeof clear.excluded === 'object' ? Object.keys(clear.excluded).length : 0
        const unread = clear.truncated === true && typeof clear.total === 'number' && clear.total > 0
          // 0.6.5: an executed-but-failed item was processed, so it is not "remaining" work.
          ? Math.max(0, clear.total - clear.done.count - (typeof clear.done.failed === 'number' ? clear.done.failed : 0) - clear.skipped - excludedCount)
          : 0
        return Math.max(queued + targets, unread)
      }

      /**
       * Settle a stopped clear if the user asked for it while a plan/refill/resync request was in
       * flight (0.6.3 E). Called before every continuation step: a stop request must stop the walk,
       * not wait until after the next batch or a page refresh.
       * @returns {boolean} whether the clear was stopped (and settled).
       */
      function settleClearIfStopRequested() {
        const state = dialogStore.getSnapshot()
        if (state.clear === null || state.clear.stopRequested !== true) return false
        const remaining = clearStopRemaining(state)
        dialogStore.setState({ targets: [], plan: null, refreshing: false, clear: state.clear })
        settleClear(remaining > 0 ? 'stopped' : null, remaining)
        return true
      }

      /** True when a clear batch plan brings back a target the user un-checked earlier. */
      function planLeaksExcludedTargets(plan, clear) {
        if (!clear || typeof clear !== 'object') return false
        const excluded = clear.excluded && typeof clear.excluded === 'object' ? clear.excluded : null
        if (excluded === null) return false
        const items = plan && Array.isArray(plan.items) ? plan.items : []
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (!item || item.kind !== 'session' || typeof item.id !== 'string') continue
          if (excluded['session:' + item.id] === true) return true
        }
        return false
      }

      /**
       * Plan and execute the current batch without returning to the review state. The batch first
       * asks for descendant expansion (a clear deletes every log); when that brings back a target the
       * user un-checked in this batch, it re-plans without descendants once, and refuses if the target
       * still leaks — a checkbox the user cleared must never be deleted by a later batch (SPEC §9).
       */
      function runClearBatch() {
        requestClearBatchPlan(true)
      }

      /** @param {boolean} includeDescendants - ask the Host for the subagent closure. */
      function requestClearBatchPlan(includeDescendants) {
        if (settleClearIfStopRequested()) return
        let state = dialogStore.getSnapshot()
        if (state.clear === null || state.targets.length === 0) return
        // A batch normally asks for the descendant closure; when an un-checked node forced the
        // expansion off, the checked nodes of this batch are named explicitly so a refilled page
        // cannot re-add the excluded ones (SPEC §9).
        // The Host caps a plan at 64 targets: an explicit batch that would overflow is trimmed
        // here (longest fitting prefix) and the overflow is pushed back onto the clear queue.
        const fit = fitClearBatchTargets(state, state.targets, includeDescendants)
        if (fit === null) {
          failPlanTooManyTargets()
          return
        }
        if (fit.dropped.length > 0) {
          dialogStore.setState({
            targets: fit.rows,
            selection: fit.rows.map(targetKey),
            clear: queueDroppedClearTargets(state.clear, fit.dropped),
          })
          state = dialogStore.getSnapshot()
        }
        const handle = beginDialogFetch()
        const planTargets = fit.rows.map(function (target) { return { kind: target.kind, id: target.id } })
        for (let i = 0; i < fit.nodeTargets.length; i += 1) planTargets.push(fit.nodeTargets[i])
        const body = {
          targets: planTargets,
          mode: state.mode,
          includeSessions: false,
          includeDescendants: includeDescendants === true,
        }
        request(ROUTE.plan, body, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) { failDelete('plan', { transport: envelope.transport }); return }
          if (envelope.ok !== true) {
            const error = toApiError(envelope)
            // A reviewed target can disappear outside this app run (another Host process, a second
            // window). The Host refuses the whole plan for it, so rebuild the queue from fresh
            // candidates instead of aborting the walk (SPEC §9).
            if (error.code === 'UNKNOWN_SESSION' && state.clear !== null && state.clear.resyncs < CLEAR_RESYNC_MAX) {
              resyncClearQueue()
              return
            }
            failDelete('plan', error)
            return
          }
          const plan = envelope.plan
          if (!isPlan(plan)) { failDelete('plan', { transport: 'badResponse' }); return }
          if (planLeaksExcludedTargets(plan, dialogStore.getSnapshot().clear)) {
            if (includeDescendants) {
              requestClearBatchPlan(false)
              return
            }
            // Even without descendants the plan still contains an un-checked row: fail closed.
            failDelete('plan', { code: 'UNCHECKED_TARGET_LEAK' })
            return
          }
          if (Array.isArray(plan.blockers) && plan.blockers.length > 0) {
            // A target became undeletable between batches: keep the plan for context and stop.
            dialogStore.setState({ plan: plan, refreshing: false, knownNodes: mergeKnownNodes(state.knownNodes, plan, state.targets) })
            settleClear('blocked')
            return
          }
          // The plan request may have been in flight when the user asked to stop: the batch has not
          // started mutating yet, so stop here instead of executing one more batch.
          if (settleClearIfStopRequested()) return
          const typed = isTypedConfirmation(plan.confirmation) ? String(plan.confirmation.expected) : ''
          dialogStore.setState({
            plan: plan,
            mode: plan.mode === 'permanent' ? 'permanent' : 'trash',
            refreshing: false,
            knownNodes: mergeKnownNodes(state.knownNodes, plan, state.targets),
          })
          const execHandle = beginDialogFetch()
          executePlan(plan, typed, execHandle.controller.signal).then(function (outcome) {
            if (!settleDialogFetch(execHandle)) return
            if (!outcome.ok) { failDelete('delete', outcome.error); return }
            advanceClear(outcome.result)
          }).catch(function (error) {
            if (isAbortError(error)) return
            if (!settleDialogFetch(execHandle)) return
            failDelete('delete', { transport: 'network' })
          })
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('plan', { transport: 'network' })
        })
      }

      /**
       * Recover a clear whose batch plan named a target that no longer exists: re-read the
       * workspace, keep the exclusions and folded totals, and continue with a fresh queue. Bounded
       * by CLEAR_RESYNC_MAX so a repeatedly failing Host cannot loop forever (SPEC §9).
       */
      function resyncClearQueue() {
        if (settleClearIfStopRequested()) return
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return
        dialogStore.setState({ clear: Object.assign({}, clear, { resyncs: clear.resyncs + 1 }) })
        const handle = beginDialogFetch()
        requestClearCandidates(clear, handle.controller.signal).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) { failDelete('plan', { transport: envelope.transport }); return }
          if (envelope.ok !== true) { failDelete('plan', toApiError(envelope)); return }
          if (!Array.isArray(envelope.candidates)) { failDelete('plan', { transport: 'badResponse' }); return }
          if (settleClearIfStopRequested()) return
          const current = dialogStore.getSnapshot().clear
          if (current === null) return
          const picked = clearTargetsFrom(envelope.candidates, current.excluded)
          const absorbed = absorbSkipped(current, picked.skippedTargets)
          const pageTotal = typeof envelope.total === 'number' && envelope.total >= 0 ? envelope.total : envelope.candidates.length
          if (picked.targets.length === 0) {
            dialogStore.setState({
              targets: [],
              plan: null,
              refreshing: false,
              clear: Object.assign({}, current, { skipped: absorbed.skipped, skippedKeys: absorbed.skippedKeys, queued: [] }),
            })
            settleClear(pageTotal > 0 && absorbed.added > 0 ? 'blocked' : null, pageTotal)
            return
          }
          const nextBatch = picked.targets.slice(0, CLEAR_BATCH_TARGETS)
          dialogStore.setState({
            targets: nextBatch,
            selection: nextBatch.map(targetKey),
            plan: null,
            refreshing: false,
            clear: Object.assign({}, current, {
              skipped: absorbed.skipped,
              skippedKeys: absorbed.skippedKeys,
              queued: picked.targets.slice(CLEAR_BATCH_TARGETS),
              truncated: envelope.truncated === true,
            }),
          })
          runClearBatch()
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('plan', { transport: 'network' })
        })
      }

      /** Load the next candidates page after the queue drained mid-workspace. */
      function refillClearQueue() {
        if (settleClearIfStopRequested()) return
        const clear = dialogStore.getSnapshot().clear
        if (clear === null) return
        const handle = beginDialogFetch()
        requestClearCandidates(clear, handle.controller.signal).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) { failDelete('plan', { transport: envelope.transport }); return }
          if (envelope.ok !== true) { failDelete('plan', toApiError(envelope)); return }
          if (!Array.isArray(envelope.candidates)) { failDelete('plan', { transport: 'badResponse' }); return }
          if (settleClearIfStopRequested()) return
          // Re-read the snapshot after the request: the user may have requested a stop meanwhile, and
          // writing the pre-request `clear` back would erase that flag and keep deleting.
          const current = dialogStore.getSnapshot().clear
          if (current === null) return
          const picked = clearTargetsFrom(envelope.candidates, current.excluded)
          const absorbed = absorbSkipped(current, picked.skippedTargets)
          // A page that yields nothing deletable may still hold matches. Only rows not already counted
          // as skipped mean the walk is actually blocked; a page that merely repeats known in-use
          // Sessions is drained, and reporting it as blocked would double count them (SPEC §9).
          const pageTotal = typeof envelope.total === 'number' ? envelope.total : envelope.candidates.length
          if (picked.targets.length === 0) {
            dialogStore.setState({ clear: Object.assign({}, current, { skipped: absorbed.skipped, skippedKeys: absorbed.skippedKeys }) })
            settleClear(absorbed.added > 0 && pageTotal > 0 ? 'blocked' : null, pageTotal)
            return
          }
          const nextBatch = picked.targets.slice(0, CLEAR_BATCH_TARGETS)
          dialogStore.setState({
            targets: nextBatch,
            selection: nextBatch.map(targetKey),
            plan: null,
            clear: Object.assign({}, current, {
              queued: picked.targets.slice(CLEAR_BATCH_TARGETS),
              truncated: envelope.truncated === true,
              skipped: absorbed.skipped,
              skippedKeys: absorbed.skippedKeys,
              rounds: current.rounds + 1,
            }),
          })
          runClearBatch()
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('plan', { transport: 'network' })
        })
      }

      return {
        store: dialogStore,
        openDialog: openDialog,
        openWorkspaceClear: openWorkspaceClear,
        closeDialog: closeDialog,
        dismissDialog: dismissDialog,
        disposeDialog: disposeDialog,
        retryDialog: retryDialog,
        deferPlan: deferPlan,
        confirmDelete: confirmDelete,
        setDialogMode: setDialogMode,
        setDialogForce: setDialogForce,
        setDialogPermAck: setDialogPermAck,
        setDialogSelection: setDialogSelection,
        setDialogNodeSelection: setDialogNodeSelection,
        toggleDialogGroup: toggleDialogGroup,
        invertDialogTargetSelection: invertDialogTargetSelection,
        setIncludeDescendants: setIncludeDescendants,
        selectAllDialogTargets: selectAllDialogTargets,
        setIncludeSessions: setIncludeSessions,
        setTypedText: setTypedText,
        openTarget: openTarget,
        trimToPlanLimit: trimToPlanLimit,
        undoLastDelete: undoLastDelete,
        cancelUndo: cancelUndo,
        reviewFailedItems: reviewFailedItems,
        pauseDoneDismiss: pauseDoneDismiss,
        resumeDoneDismiss: resumeDoneDismiss,
        requestClearStop: requestClearStop,
        refreshAfterTimeout: refreshAfterTimeout,
      }
    }

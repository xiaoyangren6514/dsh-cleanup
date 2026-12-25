    function renderReviewBody(context) {
      const t = context.t
      const state = context.state
      const catalog = context.catalog
      const plan = state.plan && typeof state.plan === 'object' ? state.plan : null
      // 0.6.3 D: a re-plan no longer freezes the whole review. `selectionLocked` is the destructive
      // in-flight lock (deleting/deferring); `semanticsLocked` additionally covers a re-plan, because
      // changing mode/include switches while the plan is being recomputed would race the request.
      const selectionLocked = state.phase === 'deleting' || state.phase === 'deferring'
      const semanticsLocked = selectionLocked || state.refreshing === true
      const items = (plan && Array.isArray(plan.items) ? plan.items : []).filter(function (item) { return item && typeof item === 'object' })
      const warnings = plan && Array.isArray(plan.warnings) ? plan.warnings : []
      const blockers = plan && Array.isArray(plan.blockers) ? plan.blockers : []
      const deferrability = planDeferrability(plan)
      const totals = plan && plan.totals && typeof plan.totals === 'object' ? plan.totals : {}
      const confirmation = plan && isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
      // The planned targets are the checked subset; `state.targets` still lists every reviewed row so
      // un-checking a row (even the last one) can be undone (SPEC §9).
      const planned = plan === null
        ? []
        : (Array.isArray(plan.targets) && plan.targets.length > 0 ? plan.targets : state.targets)
      let workspaceTargetCount = 0
      for (let i = 0; i < planned.length; i += 1) {
        if (planned[i].kind === 'workspace') workspaceTargetCount += 1
      }
      const hasWorkspaceTarget = workspaceTargetCount > 0
      const hasSessionTarget = planned.some(function (target) { return target.kind === 'session' })
      const selection = Object.create(null)
      for (let i = 0; i < state.selection.length; i += 1) selection[state.selection[i]] = true
      const grouped = groupPlanItems(items, state.targets)
      // Labels shared by the blocker list and the force-delete warning list: plan items carry the
      // session title, reviewed targets the workspace title, and a cold session falls back to the
      // live catalog label the rest of the dialog uses.
      const itemLabels = new Map()
      for (const item of items) {
        if (typeof item.title === 'string' && item.title !== '') itemLabels.set(item.id, item.title)
      }
      for (const target of state.targets) {
        if (typeof target.title === 'string' && target.title !== '') itemLabels.set(target.id, target.title)
      }
      const targetLabel = function (id) {
        const known = itemLabels.get(id)
        if (typeof known === 'string' && known !== '') return known
        return resolveSessionLabel(t, catalog, { id: id })
      }
      // FORCED_LIVE_SESSION warnings describe the sessions a force plan is about to delete without
      // closing their live Agents. They are rendered in the force section with target labels instead
      // of as anonymous warning rows (SPEC §9).
      const otherWarnings = warnings.filter(function (entry) { return !entry || entry.code !== 'FORCED_LIVE_SESSION' })
      const forcedWarnings = warnings.filter(function (entry) { return entry && entry.code === 'FORCED_LIVE_SESSION' })
      const forceSessionOnly = plan !== null && state.clear === null && planned.length > 0
        && planned.every(function (target) { return target.kind === 'session' })
      const forcedIds = []
      const forcedSeen = Object.create(null)
      for (let i = 0; i < forcedWarnings.length; i += 1) {
        const id = forcedWarnings[i].sessionId
        if (typeof id === 'string' && id !== '' && forcedSeen[id] !== true) {
          forcedSeen[id] = true
          forcedIds.push(id)
        }
      }
      const hasLiveBlocker = blockers.some(function (entry) { return entry && entry.code === 'SESSION_LIVE' })
      const hasRunningBlocker = blockers.some(function (entry) { return entry && entry.code === 'SESSION_RUNNING' })
      const showForce = forceSessionOnly && (state.force === true || hasLiveBlocker || forcedIds.length > 0)
      // 0.6.0 family tree: every Session item that is not a reviewed row is a known node,
      // ordered depth-first per reviewed target. The switch and the tree are two views of one
      // set: switch on ⇒ every node selected; switch off ⇒ only the explicitly checked nodes
      // are planned (SPEC §9).
      const knownNodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
      const nodeSelection = Object.create(null)
      const rawNodeSelection = Array.isArray(state.nodeSelection) ? state.nodeSelection : []
      for (let i = 0; i < rawNodeSelection.length; i += 1) nodeSelection[rawNodeSelection[i]] = true
      const allNodesSelected = state.includeDescendants === true
      function nodeIsChecked(nodeId) {
        if (allNodesSelected) return true
        return nodeSelection[nodeId] === true
      }
      function nodeSelectionState(nodeId) {
        const family = nodeSubtreeIds(knownNodes, nodeId)
        let checkedCount = 0
        for (let i = 0; i < family.length; i += 1) {
          if (nodeIsChecked(family[i]) === true) checkedCount += 1
        }
        if (checkedCount === family.length && family.length > 0) return { checked: true, mixed: false }
        if (checkedCount === 0) return { checked: false, mixed: false }
        return { checked: false, mixed: true }
      }
      // Every reviewed row is checkable — a single target too, because un-checking it is how the user
      // backs out before confirming. A workspace clear narrows its current batch the same way and
      // remembers the exclusions for the batches that follow.
      const selectable = state.targets.length > 0
      let checkedRows = 0
      for (let i = 0; i < state.targets.length; i += 1) {
        if (selection[targetKey(state.targets[i])] === true) checkedRows += 1
      }
      let checkedNodes = 0
      const knownNodeIds = Object.keys(knownNodes)
      for (let i = 0; i < knownNodeIds.length; i += 1) {
        if (nodeIsChecked(knownNodeIds[i]) === true) checkedNodes += 1
      }
      // SPEC §4.3/§9: one typed folder name must never authorize several folders.
      // The Host refuses such a plan outright; the UI disables the option first.
      const permanentMultipleDirectories = workspaceTargetCount > 1
      const permanentAllowed = plan === null || plan.allowPermanentDeletion !== false
      const permanentBlocked = permanentMultipleDirectories || !permanentAllowed
      const permanentNote = permanentMultipleDirectories
        ? t('dialog.mode.permMulti')
        : (!permanentAllowed ? t('dialog.mode.permDisabled') : null)
      // P1-3/P3: a permanent review that will destroy more than one Session log needs one light
      // acknowledgement. A clear counts the whole pre-flight total; the "including subagents"
      // copy is reserved for a plan that really contains descendant logs.
      const ackInfo = permanentAckInfo(state, plan)
      const permAckRequired = ackInfo.required
      const typed = state.typed
      const mismatch = confirmation !== null && typed.length > 0 && typed.trim() !== String(confirmation.expected)

      const children = []

      // 0.7.0 (P2-10): the deletion mode is the first thing in the body, ahead of the long target
      // list. `modeNotice` is a live region so an automatic permanent -> trash fallback is
      // announced, not only drawn.
      children.push(h('div', { className: 'dsh-cleanup-section', key: 'mode' },
        h('div', { className: 'dsh-cleanup-section-title', id: context.modeLabelId }, t('dialog.mode.label')),
        h('div', { className: 'dsh-cleanup-modes', role: 'radiogroup', 'aria-labelledby': context.modeLabelId },
          renderModeOption(t, {
            mode: 'trash',
            label: t('dialog.mode.trash'),
            active: state.mode === 'trash',
            blocked: false,
            disabled: semanticsLocked,
            groupName: context.modeGroupName,
            onChange: context.onMode,
          }),
          renderModeOption(t, {
            mode: 'permanent',
            label: t('dialog.mode.perm'),
            active: state.mode === 'permanent',
            blocked: permanentBlocked,
            note: permanentNote,
            disabled: semanticsLocked,
            groupName: context.modeGroupName,
            onChange: context.onMode,
          }),
        ),
        h('div', { className: 'dsh-cleanup-muted' }, t(state.mode === 'permanent' ? 'dialog.mode.permHint' : 'dialog.mode.trashHint')),
        // 0.6.0: permanent mode is destructive on a different level than the trash; state the
        // irreversibility next to the selector, not only in the hint. Session reviews default to
        // permanent (0.7.0); workspace reviews and clears still default to trash.
        state.mode === 'permanent'
          ? h('div', { className: 'dsh-cleanup-perm-warning dsh-cleanup-notice dsh-cleanup-notice-error', key: 'perm-warning', role: 'alert' },
            h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
            h('span', null, t('dialog.mode.permIrreversible')),
          )
          : null,
        permAckRequired
          ? h('label', { className: 'dsh-cleanup-checkrow', key: 'perm-ack' },
            h('input', {
              type: 'checkbox',
              className: 'dsh-cleanup-check',
              checked: state.permAck === true,
              disabled: semanticsLocked,
              onChange: function (event) { context.onPermAck(event.target.checked) },
            }),
            h('span', null, t(ackInfo.labelKey, { count: formatNumber(ackInfo.count) })),
          )
          : null,
        state.modeNotice === true
          ? h('div', {
            className: 'dsh-cleanup-notice',
            key: 'mode-notice',
            role: 'status',
            'aria-live': 'polite',
            'aria-atomic': 'true',
          },
            h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, 'i'),
            h('span', null, t(state.modeNoticeReason === 'permanent-disabled'
              ? 'dialog.mode.permDisabledNotice'
              : 'dialog.mode.permAutoTrash')),
          )
          : null,
        // The typed confirmation can disappear with the new plan (permanent -> trash); explain the
        // lost input here because the input itself is no longer rendered (0.6.3 D).
        state.typedReset === true && confirmation === null
          ? h('div', { className: 'dsh-cleanup-muted', key: 'typed-reset' }, t('dialog.typedReset'))
          : null,
      ))

      children.push(h('div', { className: 'dsh-cleanup-section', key: 'targets' },
        h('div', { className: 'dsh-cleanup-section-title' },
          h('span', null, t('dialog.section.targets')),
          selectable && state.targets.length > 0
            ? h('span', { className: 'dsh-cleanup-select-actions' },
              h('button', {
                type: 'button',
                className: 'dsh-cleanup-inline-action',
                disabled: selectionLocked || (checkedRows === state.targets.length && checkedNodes === knownNodeIds.length),
                onClick: context.onSelectAll,
              }, t('dialog.select.all')),
              h('button', {
                type: 'button',
                className: 'dsh-cleanup-inline-action',
                disabled: selectionLocked,
                onClick: context.onInvert,
              }, t('dialog.select.invert')),
            )
            : null,
        ),
        selectable && (state.targets.length > 1 || knownNodeIds.length > 0)
          ? h('div', { className: 'dsh-cleanup-muted' }, plural(t, 'dialog.select.count', checkedRows, { total: formatNumber(state.targets.length) }))
          : null,
        selectable && checkedRows === 0
          ? h('div', { className: 'dsh-cleanup-select-required', role: 'alert' }, t('dialog.select.required'))
          : null,
        h('div', { className: 'dsh-cleanup-target-list' }, grouped.groups.map(function (group) {
          const groupKey = targetKey(group.target)
          const isWorkspace = group.target.kind === 'workspace'
          // A workspace folder sweep has no tree: its Sessions are swept by the folder predicate,
          // so their control stays the `includeSessions` switch plus the row checkbox. A Session
          // target expands its known subagent logs as the family tree (SPEC §9).
          const treeRows = isWorkspace ? [] : flattenNodeTree(knownNodes, group.target.id)
          const rootChecked = selectable ? selection[groupKey] === true : true
          // `已选 n/m 条日志` only counts checked roots (SPEC §9): a node under an un-checked row
          // is never deletable, so counting it would misstate the plan.
          let familyChecked = 0
          const familyTotal = treeRows.length + (group.main === null ? 0 : 1)
          if (rootChecked) {
            if (group.main !== null) familyChecked += 1
            for (let i = 0; i < treeRows.length; i += 1) {
              if (nodeIsChecked(treeRows[i].item.id) === true) familyChecked += 1
            }
          }
          const rideAlong = isWorkspace
            ? (state.includeSessions === true ? group.swept : [])
            : []
          return h('div', { className: 'dsh-cleanup-target-block', key: 'block:' + groupKey },
            renderTargetRow({
              t: t,
              catalog: catalog,
              group: group,
              selectable: selectable,
              checked: selectable ? selection[groupKey] === true : true,
              // A row can be checked while the plan in flight still lacks its item: show a pending
              // state instead of the "not selected" copy that would contradict the checkbox.
              pending: state.refreshing === true && selection[groupKey] === true && group.main === null,
              disabled: selectionLocked,
              onToggle: context.onToggleSelection,
            }),
            renderTargetChildren({
              t: t,
              catalog: catalog,
              items: rideAlong,
              treeRows: treeRows.length > 0 ? treeRows : null,
              treeSummary: { checked: familyChecked, total: familyTotal },
              listId: 'dsh-cleanup-target-kids-' + domIdSafe(groupKey),
              summaryKey: isWorkspace ? 'dialog.groups.swept' : 'dialog.groups.descendants',
              expanded: context.expandedGroups[groupKey] === true,
              disabled: selectionLocked,
              selectionDisabled: selectionLocked,
              rootChecked: rootChecked,
              nodeChecked: function (nodeId) { return nodeSelectionState(nodeId).checked },
              nodeMixed: function (nodeId) { return nodeSelectionState(nodeId).mixed },
              onToggleNode: context.onToggleNodeSelection,
              onToggleExpanded: function () { context.onToggleGroup(groupKey) },
            }),
          )
        })),
        grouped.leftovers.length > 0
          ? h('div', { className: 'dsh-cleanup-list' }, grouped.leftovers.map(function (item) { return renderPlanItem(t, item, catalog) }))
          : null,
        hasSessionTarget && state.clear === null
          ? h('label', { className: 'dsh-cleanup-checkrow', key: 'include-descendants' },
            h('input', {
              type: 'checkbox',
              className: 'dsh-cleanup-check',
              checked: state.includeDescendants === true,
              disabled: semanticsLocked,
              onChange: function (event) { context.onIncludeDescendants(event.target.checked) },
            }),
            h('span', null, t('dialog.includeDescendants')),
          )
          : null,
        state.descendantsAutoOff === true && state.clear === null
          ? h('div', { className: 'dsh-cleanup-muted', key: 'descendants-auto-off' }, t('dialog.descendants.autoOff'))
          : null,
        state.refreshing === true
          ? h('div', { className: 'dsh-cleanup-muted', key: 'totals-refreshing' }, t('dialog.totalsRefreshing'))
          : (plan === null
            ? null
            : h('div', { className: 'dsh-cleanup-totals' },
              h('div', null, t('dialog.totals', {
                size: (items.some(function (item) { return item.bytesUnknown === true || item.truncated === true || item.bytesSource === 'snapshot' }) ? '≥ ' : '')
                  + formatBytes(typeof totals.bytes === 'number' ? totals.bytes : 0),
                files: plural(t, 'count.file', totals.files),
                dirs: plural(t, 'count.dir', totals.dirs),
              })),
              h('div', { className: 'dsh-cleanup-muted' }, t(state.mode === 'permanent' ? 'dialog.space.permanent' : 'dialog.space.trash')),
            )),
        plan !== null && typeof plan.expiresAt === 'number'
          ? h('div', { className: 'dsh-cleanup-muted' }, t('dialog.expires', { time: formatTime(plan.expiresAt) || t('common.none') }))
          : null,
      ))

      if (otherWarnings.length > 0) {
        children.push(h('div', { className: 'dsh-cleanup-section', key: 'warnings' },
          h('div', { className: 'dsh-cleanup-section-title' }, t('dialog.section.warnings')),
          h('ul', { className: 'dsh-cleanup-notices' }, otherWarnings.map(function (warning, index) {
            return h('li', { key: 'warning-' + index, className: 'dsh-cleanup-notice dsh-cleanup-notice-warn' },
              h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
              h('span', null, warningText(t, warning)),
            )
          })),
        ))
      }

      if (showForce) {
        const affected = forcedIds.length > 0
          ? h('details', { className: 'dsh-cleanup-blocker-targets' },
            h('summary', null, plural(t, 'dialog.force.affected', forcedIds.length)),
            h('ul', null, forcedIds.map(function (id) { return h('li', { key: id }, targetLabel(id)) })))
          : null
        children.push(h('div', { className: 'dsh-cleanup-section', key: 'force' },
          h('label', { className: 'dsh-cleanup-checkrow' },
            h('input', {
              type: 'checkbox',
              className: 'dsh-cleanup-check',
              checked: state.force === true,
              disabled: semanticsLocked,
              onChange: function (event) { context.onForce(event.target.checked) },
            }),
            h('span', null, t('dialog.force.toggle')),
          ),
          h('div', { className: 'dsh-cleanup-muted' }, t(state.force === true ? 'dialog.force.active' : 'dialog.force.hint')),
          state.force === true && hasRunningBlocker
            ? h('div', { className: 'dsh-cleanup-muted', key: 'force-running' }, t('dialog.force.runningBlocked'))
            : null,
          forcedIds.length > 0
            ? h('div', { className: 'dsh-cleanup-notice dsh-cleanup-notice-error', key: 'force-warning', role: 'alert' },
              h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
              h('div', { className: 'dsh-cleanup-banner-text' },
                h('div', null, t('dialog.force.warning')),
                affected,
              ))
            : null,
        ))
      }

      if (blockers.length > 0) {
        const reasons = new Map()
        for (const blocker of blockers) {
          const code = blocker && typeof blocker.code === 'string' ? blocker.code : ''
          const sharedStorage = code === 'SESSION_NOT_DELETABLE' && items.some(function (item) {
            return item.id === blocker.sessionId && item.bytesUnknown === true
          })
          const text = sharedStorage ? t('dialog.blocker.sharedStorage') : deferrability.canDefer && code === 'SESSION_LIVE'
            ? t('dialog.blocker.sessionHeld.liveItem')
            : (deferrability.canDefer && code === 'SESSION_RUNNING'
              ? t('dialog.blocker.sessionHeld.runningItem')
              : (deferrability.canDefer && code === 'WORKSPACE_HAS_LIVE_SESSIONS'
                ? t('dialog.blocker.sessionHeld.workspaceItem')
                : localizedCode(t, 'error', code, blocker && blocker.message)))
          const key = code + '\n' + text
          if (!reasons.has(key)) reasons.set(key, { text: text, count: 0, targets: new Map() })
          const reason = reasons.get(key)
          reason.count += 1
          const sessionId = blocker?.sessionId ?? (blocker?.target?.kind === 'session' ? blocker.target.id : null)
          const workspaceId = blocker?.workspaceId ?? (blocker?.target?.kind === 'workspace' ? blocker.target.id : null)
          const id = sessionId ?? workspaceId
          if (typeof id === 'string' && id !== '') {
            const title = itemLabels.get(id) || (sessionId ? resolveSessionLabel(t, catalog, { id: id }) : shortId(id))
            reason.targets.set(id, title)
          }
        }
        children.push(h('div', { className: 'dsh-cleanup-section', key: 'blockers' },
          h('div', { className: 'dsh-cleanup-section-title dsh-cleanup-section-title-error' }, t('dialog.section.blockers')),
          h('ul', { className: 'dsh-cleanup-notices' }, Array.from(reasons, function ([key, reason]) {
            const affected = reason.targets.size > 0
              ? h('details', { className: 'dsh-cleanup-blocker-targets' },
                h('summary', null, t('dialog.blocker.affected', { count: formatNumber(reason.targets.size) })),
                h('ul', null, Array.from(reason.targets, function ([id, title]) { return h('li', { key: id }, title) })),
              )
              : (reason.count > 1 ? h('div', null, t('dialog.blocker.affected', { count: formatNumber(reason.count) })) : null)
            return h('li', { key: key, className: 'dsh-cleanup-notice dsh-cleanup-notice-error' },
              h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '×'),
              h('div', { className: 'dsh-cleanup-banner-text' }, h('div', { role: 'status' }, reason.text), affected),
            )
          })),
          deferrability.canDefer
            ? h('div', { className: 'dsh-cleanup-defer-hint', key: 'session-held' },
              h('div', { className: 'dsh-cleanup-defer-hint-title' }, t('dialog.blocker.sessionHeld.title')),
              h('div', { className: 'dsh-cleanup-muted' }, t('dialog.blocker.sessionHeld.body', {
                schedule: t('dialog.defer.actionShort'),
                cancel: t('action.cancel'),
              })),
            )
            : (deferrability.sessionHeld > 0
              ? h('div', { className: 'dsh-cleanup-muted', key: 'defer-unavailable' }, t('dialog.defer.unavailable'))
              : null),
          // F7: the generic "fix the issues and retry" hint contradicts the offered
          // deferred route, so it is only rendered when deferring is not available.
          deferrability.canDefer ? null : h('div', { className: 'dsh-cleanup-muted' }, t('dialog.blocker.hint')),
        ))
      }

      if (hasWorkspaceTarget) {
        children.push(h('label', { className: 'dsh-cleanup-checkrow', key: 'include-sessions' },
          h('input', {
            type: 'checkbox',
            className: 'dsh-cleanup-check',
            checked: state.includeSessions === true,
            disabled: semanticsLocked,
            onChange: function (event) { context.onIncludeSessions(event.target.checked) },
          }),
          h('span', null, t('dialog.includeSessions')),
        ))
      }

      if (confirmation !== null) {
        children.push(h('label', { className: 'dsh-cleanup-field', key: 'confirmation' },
          h('span', { className: 'dsh-cleanup-field-label' }, t('dialog.confirm.label', { name: String(confirmation.expected) })),
          h('input', {
            className: 'dsh-cleanup-input',
            type: 'text',
            value: typed,
            disabled: selectionLocked,
            placeholder: t('dialog.confirm.placeholder'),
            autoComplete: 'off',
            spellCheck: false,
            'aria-invalid': mismatch ? 'true' : undefined,
            onChange: function (event) { context.onTyped(event.target.value) },
          }),
          mismatch ? h('span', { className: 'dsh-cleanup-field-error', role: 'alert' }, t('dialog.confirm.mismatch')) : null,
          state.typedReset === true
            ? h('span', { className: 'dsh-cleanup-muted', key: 'typed-reset' }, t('dialog.typedReset'))
            : null,
        ))
      }

      return children
    }

    /** Max distinct trash locations listed on the done page. */
    const DONE_TRASHED_PATHS_MAX = 4

    /** One human label for a result target (a delete result carries no display title). */
    function resultTargetLabel(t, catalog, item) {
      if (!item || typeof item !== 'object') return t('common.none')
      if (item.kind === 'session') {
        return resolveSessionLabel(t, catalog, {
          id: typeof item.id === 'string' ? item.id : '',
          displayTitle: typeof item.title === 'string' && item.title !== '' ? item.title : undefined,
        })
      }
      if (typeof item.title === 'string' && item.title !== '') return item.title
      if (typeof item.id === 'string' && item.id !== '') return shortId(item.id)
      return t('common.none')
    }

    /** Localized reason a delete item failed (unknown codes fall back to the Host message). */
    function resultFailureReason(t, item) {
      const code = item && typeof item.code === 'string' ? item.code : null
      const message = item && typeof item.message === 'string' ? item.message : ''
      return localizedCode(t, 'error', code, message)
    }

    /**
     * Successful Session removals whose projection-cache record could not be dropped (0.7.0, P2-4).
     * The Host reports this as `cacheDropped: false` and never fails the deletion over it, so the
     * result has to say it somewhere; a failed or workspace item never carries the flag.
     */
    function cachePendingCount(items, capabilities) {
      // The Host reports `cacheDropped: false` for "no projection cache capability" too (no storage
      // domain), so a pending cache record is only reportable when this Host actually has one.
      if (!capabilities || capabilities.projectionCache !== true) return 0
      const list = Array.isArray(items) ? items : []
      let count = 0
      for (let i = 0; i < list.length; i += 1) {
        if (list[i] && list[i].cacheDropped === false) count += 1
      }
      return count
    }

    /**
     * The shared `toast.cachePending` copy without its leading separator: the toast appends it with
     * a semicolon after another sentence, the done view shows it as a standalone muted line.
     */
    function cachePendingText(t, count) {
      const text = plural(t, 'toast.cachePending', count)
      return typeof text === 'string' ? text.replace(/^[\s;；]+/, '') : text
    }

    /**
     * The unmoved delete failures with their reasons, bounded like every other result list. These
     * are exactly the rows the "review failed items" action can re-plan safely (0.6.5).
     */
    function renderResultFailureList(t, catalog, items, total, max) {
      const list = Array.isArray(items) ? items : []
      const shown = list.slice(0, max)
      const counted = typeof total === 'number' && isFinite(total) ? total : list.length
      const hidden = Math.max(0, counted - shown.length)
      const children = [
        h('div', { className: 'dsh-cleanup-section-title dsh-cleanup-section-title-error', key: 'title' },
          t('dialog.done.failedListTitle')),
        h('ul', { className: 'dsh-cleanup-notices', key: 'items' }, shown.map(function (item, index) {
          return h('li', { className: 'dsh-cleanup-notice dsh-cleanup-notice-error', key: 'failed-item-' + index },
            h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '×'),
            h('span', null, t('dialog.done.failedListItem', {
              target: resultTargetLabel(t, catalog, item),
              reason: resultFailureReason(t, item),
            })),
          )
        })),
      ]
      if (hidden > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'more' }, plural(t, 'dialog.done.failedMore', hidden)))
      }
      return h('div', { className: 'dsh-cleanup-section', key: 'failed-list' }, children)
    }

    /**
     * Review-time explanation for a workspace clear (SPEC §7 item 5): how many Session logs the
     * workspace holds, that this review covers the first batch, and what is kept.
     */
    function renderClearReviewNote(t, state) {
      const clear = state.clear && typeof state.clear === 'object' ? state.clear : {}
      const title = typeof clear.title === 'string' ? clear.title : ''
      const deletable = typeof clear.deletable === 'number' ? clear.deletable : 0
      // The Host's `total` counts every match before the page limit, so it is what "the workspace
      // holds"; `deletable` only describes the first page and is a lower bound.
      const total = typeof clear.total === 'number' && clear.total > 0 ? clear.total : deletable
      const skipped = typeof clear.skipped === 'number' ? clear.skipped : 0
      const excluded = clear.excluded && typeof clear.excluded === 'object' ? Object.keys(clear.excluded).length : 0
      // The batch this review covers is the checked subset, not every row the batch could hold.
      const batch = Array.isArray(state.selection) ? state.selection.length : 0
      const children = [
        h('div', { className: 'dsh-cleanup-notice', key: 'lead' },
          h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, 'i'),
          h('span', null, batch === 0
            ? plural(t, 'dialog.clear.reviewEmpty', total, { title: title })
            : plural(t, 'dialog.clear.review', total, { title: title, batch: formatNumber(batch) })),
        ),
        h('div', { className: 'dsh-cleanup-muted', key: 'scope' }, t('dialog.clear.scope')),
      ]
      if (skipped > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'skipped' }, plural(t, 'dialog.clear.skipped', skipped)))
      }
      if (excluded > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'excluded' }, plural(t, 'dialog.clear.excluded', excluded)))
      }
      // The batch is counted in root Sessions, but one plan item can expand into subagent logs; say
      // what the review really covers instead of implying the two numbers are the same.
      const plan = state.plan && typeof state.plan === 'object' ? state.plan : null
      const planItems = plan && Array.isArray(plan.items) ? plan.items.length : 0
      const plannedRoots = plan && Array.isArray(plan.targets) ? plan.targets.length : 0
      if (planItems > plannedRoots && planItems > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'logs' }, plural(t, 'dialog.clear.reviewLogs', planItems)))
      }
      return h('div', {
        className: 'dsh-cleanup-clear-note',
        key: 'clear-note',
        style: { display: 'flex', flexDirection: 'column', gap: '6px' },
      }, children)
    }

    /** Result body for a workspace clear: the folded batch totals and why the walk stopped. */
    function renderClearDoneBody(t, state, describedById, catalog) {
      const clear = state.clear && typeof state.clear === 'object' ? state.clear : {}
      const done = clear.done && typeof clear.done === 'object' ? clear.done : {}
      const count = typeof done.count === 'number' ? done.count : 0
      const bytes = typeof done.bytes === 'number' ? done.bytes : 0
      const failed = typeof done.failed === 'number' ? done.failed : 0
      // The controller only adds to `clear.done.cachePending` when this Host has the projection-cache
      // capability, so the folded count is already capability-gated (0.7.0, P3).
      const cachePending = typeof done.cachePending === 'number' && done.cachePending > 0 ? done.cachePending : 0
      const skipped = typeof clear.skipped === 'number' ? clear.skipped : 0
      const excluded = clear.excluded && typeof clear.excluded === 'object' ? Object.keys(clear.excluded).length : 0
      const stop = clear.stop && typeof clear.stop === 'object' ? clear.stop : null
      const remaining = stop && typeof stop.remaining === 'number' ? stop.remaining : 0
      const total = typeof clear.total === 'number' ? clear.total : 0
      const mode = state.mode === 'permanent' ? 'permanent' : 'trash'
      // 0.6.5: the merged journal of every executed batch says what one Undo can still restore.
      const journal = restoreJournalOf(state)
      const remainder = restoreJournalRemainder(journal)
      const children = []
      if (stop !== null && stop.code === 'empty') {
        // The pre-flight found nothing it could clear: explain it here rather than in a toast.
        children.push(h('div', { className: 'dsh-cleanup-done-title', key: 'title' }, t('dialog.clear.emptyTitle')))
        children.push(h('div', { key: 'summary' }, skipped > 0 && total > 0
          ? plural(t, 'dialog.clear.emptyInUse', skipped)
          : t('dialog.clear.emptyNone')))
        if (excluded > 0) {
          children.push(h('div', { className: 'dsh-cleanup-muted', key: 'excluded' }, plural(t, 'dialog.clear.excluded', excluded)))
        }
        return h('div', {
          className: 'dsh-cleanup-done',
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'true',
          id: describedById,
        }, children)
      }
      if (count === 0 && failed > 0) {
        children.push(h('div', { className: 'dsh-cleanup-failed-title', key: 'title' }, t('dialog.failed.deleteTitle')))
        children.push(h('div', { key: 'summary' }, plural(t, 'dialog.done.allFailedSummary', failed)))
      } else {
        children.push(h('div', { className: 'dsh-cleanup-done-title', key: 'title' },
          t(stop !== null && stop.code === 'stopped' ? 'dialog.clear.stoppedTitle' : 'dialog.clear.title')))
        children.push(h('div', { key: 'summary' }, plural(t, 'dialog.clear.done_summary', count, { size: formatBytes(bytes) })))
      }
      if (skipped > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'skipped' }, plural(t, 'dialog.clear.skipped', skipped)))
      }
      if (excluded > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'excluded' }, plural(t, 'dialog.clear.excluded', excluded)))
      }
      if (failed > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'failed' }, plural(t, 'dialog.done.partial', failed)))
      }
      if (cachePending > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'cache-pending' }, cachePendingText(t, cachePending)))
      }
      if (journal.entries.length > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'undo-scope' },
          plural(t, 'dialog.done.undoScope', journal.entries.length)))
      }
      if (journal.unaddressable > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'unaddressable' },
          plural(t, 'dialog.done.unaddressable', journal.unaddressable)))
      }
      if (remainder > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'not-retained' },
          plural(t, 'dialog.done.notRetained', remainder)))
      }
      if (journal.failedItems.length > 0) {
        children.push(renderResultFailureList(t, catalog, journal.failedItems, journal.failedTotal, DONE_FAILED_ITEMS_MAX))
      }
      if (stop !== null) {
        const text = stop.code === 'limit'
          ? t('dialog.clear.stop.limit')
          : (stop.code === 'stopped'
            ? plural(t, 'dialog.clear.stop.stopped', remaining)
            : plural(t, stop.code === 'failed' ? 'dialog.clear.stop.failed' : 'dialog.clear.stop.blocked', remaining))
        children.push(h('div', { className: 'dsh-cleanup-notice dsh-cleanup-notice-warn', key: 'stop' },
          h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
          h('span', null, text),
        ))
      }
      children.push(h('div', { className: 'dsh-cleanup-muted', key: 'mode' },
        mode === 'trash' ? t('dialog.clear.trashNote') : t('dialog.clear.permNote')))
      return h('div', {
        className: 'dsh-cleanup-done',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
        id: describedById,
      }, children)
    }

    /**
     * Done view for a delete request.
     *
     * A result where nothing was deleted is a failure (own heading, red
     * title, failed count as the primary fact), never a green "complete".
     * The result is a polite atomic live region, and it is associated with
     * the dialog through `aria-describedby` (the caller passes its id).
     * Every distinct `movedTo` is reported (bounded), not only the first.
     */
    function renderDoneBody(t, state, describedById, catalog) {
      if (state.clear !== null && state.clear !== undefined) return renderClearDoneBody(t, state, describedById, catalog)
      const result = state.result
      const totals = result && result.totals && typeof result.totals === 'object' ? result.totals : {}
      const trashed = typeof totals.trashed === 'number' ? totals.trashed : 0
      const deleted = typeof totals.deleted === 'number' ? totals.deleted : 0
      const failed = typeof totals.failed === 'number' ? totals.failed : 0
      const bytes = typeof totals.bytes === 'number' ? totals.bytes : 0
      const succeeded = trashed + deleted
      const allFailed = succeeded === 0 && failed > 0
      const items = result && Array.isArray(result.items) ? result.items : []
      const cachePending = cachePendingCount(items, state.capabilities)
      // 0.6.5: the restore journal proves which moved items carry a trash entry, including a failed
      // item whose payload moved first; the body says what Undo does not cover.
      const journal = restoreJournalOf(state)
      const remainder = restoreJournalRemainder(journal)

      const trashedPaths = []
      const seenPaths = {}
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]
        if (!item || item.status !== 'trashed' || typeof item.movedTo !== 'string' || item.movedTo === '') continue
        if (seenPaths[item.movedTo] === true) continue
        seenPaths[item.movedTo] = true
        trashedPaths.push(item.movedTo)
      }
      const shownPaths = trashedPaths.slice(0, DONE_TRASHED_PATHS_MAX)
      const hiddenPaths = trashedPaths.length - shownPaths.length

      const children = []
      if (allFailed) {
        children.push(h('div', { className: 'dsh-cleanup-failed-title', key: 'title' }, t('dialog.failed.deleteTitle')))
        children.push(h('div', { key: 'summary' }, plural(t, 'dialog.done.allFailedSummary', failed)))
      } else {
        children.push(h('div', { className: 'dsh-cleanup-done-title', key: 'title' }, t('dialog.done.title')))
        children.push(h('div', { key: 'summary' }, plural(t, 'dialog.done.summary', succeeded, { size: formatBytes(bytes) })))
      }
      // A force deletion removes the log under a still-live Agent. The row can remain in the sidebar
      // until the next start even though the deletion succeeded, so say that here (SPEC §9).
      if (succeeded > 0 && state.plan && state.plan.force === true) {
        children.push(h('div', { className: 'dsh-cleanup-notice dsh-cleanup-notice-warn', key: 'force-note' },
          h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
          h('span', null, t('dialog.force.doneNote')),
        ))
      }
      if (trashedPaths.length === 1) {
        children.push(h('div', { className: 'dsh-cleanup-muted dsh-cleanup-mono', key: 'trashed', title: trashedPaths[0] },
          t('dialog.done.trashed', { path: trashedPaths[0] }),
        ))
      } else if (trashedPaths.length > 1) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'trashed-many' },
          t('dialog.done.trashedMany', { count: formatNumber(trashedPaths.length) }),
        ))
        children.push(h('ul', { className: 'dsh-cleanup-done-paths', key: 'trashed-paths' },
          shownPaths.map(function (path, index) {
            return h('li', {
              className: 'dsh-cleanup-done-path dsh-cleanup-muted dsh-cleanup-mono',
              key: 'trashed-path-' + index,
              title: path,
            }, middleEllipsis(path, 96))
          }),
        ))
        if (hiddenPaths > 0) {
          children.push(h('div', { className: 'dsh-cleanup-muted', key: 'trashed-more' }, plural(t, 'dialog.done.trashedMore', hiddenPaths)))
        }
      }
      if (trashedPaths.length > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'note' }, t('dialog.done.note')))
      }
      if (journal.entries.length > 0 && (failed > 0 || deleted > 0 || journal.unaddressable > 0 || remainder > 0)) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'undo-scope' },
          plural(t, 'dialog.done.undoScope', journal.entries.length)))
      }
      if (journal.unaddressable > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'unaddressable' },
          plural(t, 'dialog.done.unaddressable', journal.unaddressable)))
      }
      if (remainder > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'not-retained' },
          plural(t, 'dialog.done.notRetained', remainder)))
      }
      if (failed > 0 && allFailed === false) {
        children.push(h('div', { className: 'dsh-cleanup-notice dsh-cleanup-notice-warn', key: 'partial' },
          h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
          h('span', null, plural(t, 'dialog.done.partial', failed)),
        ))
      }
      if (cachePending > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'cache-pending' }, cachePendingText(t, cachePending)))
      }
      if (journal.failedItems.length > 0) {
        children.push(renderResultFailureList(t, catalog, journal.failedItems, journal.failedTotal, DONE_FAILED_ITEMS_MAX))
      }
      return h('div', {
        className: 'dsh-cleanup-done',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
        id: describedById,
      }, children)
    }

    /**
     * Done view after "撤销删除" (0.6.3/0.6.5): the delete summary is replaced by what the undo
     * actually restored, because that is the new state of the world. Every failed or cancelled
     * restore keeps its own reason; a retry covers only those entries, never a successful one. The
     * copy also states what this undo could not cover (unaddressable or beyond the entry cap), so a
     * partial restore is never presented as "everything came back".
     */
    function renderUndoBody(t, state, describedById, catalog) {
      const undo = state.undoResult && typeof state.undoResult === 'object' ? state.undoResult : {}
      const restored = typeof undo.ok === 'number' && isFinite(undo.ok) && undo.ok > 0 ? Math.floor(undo.ok) : 0
      const failed = typeof undo.failed === 'number' && isFinite(undo.failed) && undo.failed > 0 ? Math.floor(undo.failed) : 0
      const entries = Array.isArray(state.undoEntries) ? state.undoEntries : []
      const failedEntries = entries.filter(function (entry) { return entry && entry.status === 'failed' })
      const cancelled = failedEntries.filter(function (entry) {
        return entry.error && entry.error.code === 'CANCELLED'
      }).length
      const journal = restoreJournalOf(state)
      const remainder = restoreJournalRemainder(journal)
      const children = [
        h('div', {
          className: restored > 0 ? 'dsh-cleanup-done-title' : 'dsh-cleanup-failed-title',
          key: 'title',
        }, t(restored > 0 ? 'dialog.undo.title' : 'dialog.undo.failedTitle')),
      ]
      if (restored > 0) {
        children.push(h('div', { key: 'restored' }, plural(t, 'dialog.undo.result', restored)))
      }
      if (failed > 0) {
        children.push(h('div', { className: 'dsh-cleanup-notice dsh-cleanup-notice-warn', key: 'failed' },
          h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
          h('span', null, plural(t, 'dialog.undo.failed', failed)),
        ))
      }
      if (cancelled > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'cancelled' }, plural(t, 'dialog.undo.cancelled', cancelled)))
      }
      if (failedEntries.length > 0) {
        const shown = failedEntries.slice(0, UNDO_FAILED_ITEMS_MAX)
        const hidden = failedEntries.length - shown.length
        const failureChildren = [
          h('div', { className: 'dsh-cleanup-section-title dsh-cleanup-section-title-error', key: 'title' }, t('dialog.undo.failedListTitle')),
          h('ul', { className: 'dsh-cleanup-notices', key: 'items' }, shown.map(function (entry, index) {
            return h('li', { className: 'dsh-cleanup-notice dsh-cleanup-notice-error', key: 'undo-failed-' + index },
              h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '×'),
              h('span', null, t('dialog.undo.failedListItem', {
                target: resultTargetLabel(t, catalog, entry),
                reason: apiErrorText(t, entry.error),
              })),
            )
          })),
        ]
        if (hidden > 0) {
          failureChildren.push(h('div', { className: 'dsh-cleanup-muted', key: 'more' }, plural(t, 'dialog.done.failedMore', hidden)))
        }
        children.push(h('div', { className: 'dsh-cleanup-section', key: 'failed-list' }, failureChildren))
      }
      if (journal.unaddressable > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'unaddressable' },
          plural(t, 'dialog.done.unaddressable', journal.unaddressable)))
      }
      if (remainder > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'not-retained' },
          plural(t, 'dialog.undo.notRetained', remainder)))
      }
      if (journal.entries.length > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'scope' }, t('dialog.undo.partialNote')))
      }
      if (failed > 0) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'retry-hint' }, t('dialog.undo.retryHint')))
      }
      children.push(h('div', { className: 'dsh-cleanup-muted', key: 'note' }, t('dialog.undo.note')))
      return h('div', {
        className: 'dsh-cleanup-done',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
        id: describedById,
      }, children)
    }

    /**
     * Distinct done-style state for a queued deletion (task-9): the deletion did
     * not happen now, it is scheduled for the next DSH start. Announced politely
     * and associated with the dialog through `aria-describedby`.
     */
    function renderDeferredBody(t, state, describedById) {
      const deferred = state.deferred && typeof state.deferred === 'object' ? state.deferred : {}
      const targets = Array.isArray(state.targets) ? state.targets : []
      const plan = state.plan && typeof state.plan === 'object' ? state.plan : {}
      const planItems = Array.isArray(plan && plan.items) ? plan.items : []
      // F2: `deferred.count` is the number of queued ENTRIES. This result must report
      // what this reviewed plan will delete (its plan items), and state the Host
      // queue size separately.
      const planItemCount = planItems.length > 0 ? planItems.length : Math.max(1, targets.length)
      // `clear.total` counts root Sessions; the plan's items may also include subagent logs, so the
      // remaining count must be measured against the reviewed root targets, not the item count.
      const plannedRoots = Array.isArray(plan.targets) && plan.targets.length > 0 ? plan.targets.length : Math.max(1, targets.length)
      const queueCount = typeof deferred.count === 'number' && isFinite(deferred.count) && deferred.count > 0
        ? Math.floor(deferred.count)
        : 1
      const mode = deferred.mode === 'permanent' || state.mode === 'permanent' ? 'permanent' : 'trash'
      const children = [
        h('div', { className: 'dsh-cleanup-done-title', key: 'title' }, t('dialog.deferred.title')),
        h('div', { key: 'summary' }, plural(t, 'dialog.deferred.summary', planItemCount)),
        h('div', { className: 'dsh-cleanup-muted', key: 'queue' }, plural(t, 'dialog.deferred.queue', queueCount)),
        h('div', { className: 'dsh-cleanup-muted', key: 'mode' }, t('dialog.deferred.mode', { mode: deferredModeText(t, mode) })),
      ]
      if (deferred.replaced === true) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'replaced' }, t('dialog.deferred.replaced')))
      }
      // A clear that could only queue part of the workspace says so, so nobody thinks the rest went too.
      const clear = state.clear && typeof state.clear === 'object' ? state.clear : null
      if (clear !== null && typeof clear.total === 'number' && clear.total > plannedRoots) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'clear-more' },
          plural(t, 'dialog.clear.deferredMore', clear.total - plannedRoots)))
      }
      children.push(h('div', { className: 'dsh-cleanup-muted', key: 'note' }, t('dialog.deferred.note')))
      return h('div', {
        className: 'dsh-cleanup-done',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
        id: describedById,
      }, children)
    }

    function renderFailedBody(t, state) {
      const stage = state.failureStage === 'delete' || state.failureStage === 'defer' ? state.failureStage : 'plan'
      const titleKey = state.clear !== null && stage === 'plan'
        ? 'dialog.clear.failedTitle'
        : (stage === 'delete'
          ? 'dialog.failed.deleteTitle'
          : (stage === 'defer' ? 'dialog.failed.deferTitle' : 'dialog.failed.planTitle'))
      const error = state.error
      const code = apiErrorCode(error)
      // A delete that timed out may still be running on the Host (the client only stopped waiting).
      // Say so next to the generic timeout copy so nobody concludes the deletion did not happen.
      const maybeExecuted = stage === 'delete' && error && error.transport === 'timeout'
        ? h('div', { className: 'dsh-cleanup-muted', key: 'maybe-executed' }, t('dialog.failed.maybeExecuted'))
        : null
      const clearDone = state.clear && state.clear.done && typeof state.clear.done === 'object' ? state.clear.done : null
      const partial = clearDone && typeof clearDone.count === 'number' && clearDone.count > 0
        ? h('div', { className: 'dsh-cleanup-muted' },
          plural(t, 'dialog.clear.done_summary', clearDone.count, { size: formatBytes(typeof clearDone.bytes === 'number' ? clearDone.bytes : 0) }))
        : null
      return h('div', { className: 'dsh-cleanup-failed', role: 'alert' },
        h('div', { className: 'dsh-cleanup-failed-title' }, t(titleKey)),
        h('div', { className: 'dsh-cleanup-notice dsh-cleanup-notice-error' },
          h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '×'),
          h('span', null, apiErrorText(t, error)),
        ),
        maybeExecuted,
        partial,
        code !== null
          ? h('div', { className: 'dsh-cleanup-muted dsh-cleanup-mono' }, t('dialog.failed.code', { code: code }))
          : null,
      )
    }

    /**
     * Targets the current review actually covers: the planned subset once a plan exists, mapped
     * back to the reviewed rows (an explicit family-tree plan also names node ids as targets, which
     * are not reviewed rows and must not inflate the title/count).
     */
    function dialogTargetList(state) {
      const reviewed = Array.isArray(state.targets) ? state.targets : []
      const plan = state.plan
      if (!plan || !Array.isArray(plan.targets) || plan.targets.length === 0) return reviewed
      const plannedKeys = Object.create(null)
      for (let i = 0; i < plan.targets.length; i += 1) plannedKeys[targetKey(plan.targets[i])] = true
      const narrowed = reviewed.filter(function (target) { return plannedKeys[targetKey(target)] === true })
      return narrowed.length > 0 ? narrowed : reviewed
    }

    function dialogTitleText(t, targets, state) {
      if (state && state.clear) return t('dialog.title.workspaceSessions')
      let workspace = false
      let session = false
      for (let i = 0; i < targets.length; i += 1) {
        if (targets[i].kind === 'workspace') workspace = true
        else session = true
      }
      if (workspace && session) return t('dialog.title.mixed')
      return workspace ? t('dialog.title.workspace') : t('dialog.title.session')
    }

    function dialogSubText(t, targets, state, catalog) {
      if (state && state.clear) {
        const title = typeof state.clear.title === 'string' && state.clear.title !== '' ? state.clear.title : ''
        return title !== '' ? title : shortId(state.clear.workspaceId)
      }
      if (targets.length !== 1) return plural(t, 'dialog.targets.count', targets.length)
      const target = targets[0]
      const plan = state.plan
      let planItem = null
      if (plan && Array.isArray(plan.items)) {
        for (let i = 0; i < plan.items.length; i += 1) {
          const candidate = plan.items[i]
          if (!candidate || typeof candidate !== 'object') continue
          const expectedKind = target.kind === 'workspace' ? 'workspace-dir' : 'session'
          if (candidate.kind === expectedKind && candidate.id === target.id) { planItem = candidate; break }
        }
      }
      if (target.kind === 'workspace') {
        if (typeof target.path === 'string' && target.path !== '') return target.path
        if (planItem && typeof planItem.path === 'string' && planItem.path !== '') return planItem.path
        if (typeof target.title === 'string' && target.title !== '') return target.title
        return shortId(target.id)
      }
      // Session: the captured menu title wins (same value the sidebar shows), then
      // the live session catalog, then the cwd basename, then the short id.
      if (typeof target.title === 'string' && target.title !== '') return target.title
      const fromCatalog = catalogDisplayTitle(catalog, target.id)
      if (fromCatalog !== null) return fromCatalog
      const entry = catalogEntry(catalog, target.id)
      const cwd = typeof target.cwd === 'string' && target.cwd !== ''
        ? target.cwd
        : (entry && typeof entry.cwd === 'string' ? entry.cwd : '')
      const cwdBase = baseName(cwd)
      if (cwdBase !== '') return cwdBase
      return shortId(target.id)
    }

    /**
     * Human name used by the review summary's Open control. Unlike the sub-text, this never falls
     * back to the raw workspace path: the accessible name must name the target, not its location
     * (SPEC §10 "Open (0.6.0)").
     */
    function dialogOpenTargetTitle(t, targets, state, catalog) {
      if (!Array.isArray(targets) || targets.length !== 1) return ''
      const target = targets[0]
      if (target.kind === 'workspace') {
        if (typeof target.title === 'string' && target.title !== '') return target.title
        const plan = state && state.plan
        if (plan && Array.isArray(plan.items)) {
          for (let i = 0; i < plan.items.length; i += 1) {
            const item = plan.items[i]
            if (item && item.kind === 'workspace-dir' && item.id === target.id) {
              return planItemTitle(t, item, catalog)
            }
          }
        }
        const base = baseName(typeof target.path === 'string' ? target.path : '')
        return base !== '' ? base : shortId(target.id)
      }
      return dialogSubText(t, targets, state, catalog)
    }

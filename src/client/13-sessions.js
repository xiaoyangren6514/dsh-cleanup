    function SessionsPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const onDelete = props.onDelete
      const catalog = props.catalog
      const inventory = state.inventory
      const ids = useId()
      const wizardToggleRef = useRef(null)
      const wizardPanelRef = useRef(null)
      const wizardId = ids + '-wizard'
      // Subagent logs collapse under the Session they belong to, like the review dialog does.
      const [expandedSessions, setExpandedSessions] = useState({})

      function toggleSessionGroup(key) {
        setExpandedSessions(function (previous) {
          const next = Object.assign({}, previous)
          if (next[key] === true) delete next[key]
          else next[key] = true
          return next
        })
      }

      // Wizard focus handoff: into the panel on open, back to its toggle on close.
      useEffect(function () {
        const request = state.wizardFocusRequest
        if (!request) return
        const target = request.target === 'panel' ? wizardPanelRef.current : wizardToggleRef.current
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }) } catch (error) { /* focus is best effort */ }
        }
        store.clearWizardFocusRequest()
      }, [state.wizardFocusRequest, store])

      // Hooks may never run conditionally: every hook this panel owns stays above the loading
      // early return, and the usage effect tolerates a null inventory (it simply has no rows to
      // ask for until the store loads them).
      const sortedUsage = state.sessionSort === 'usage' ? state.usage : null
      const sortedMeasurements = state.sessionSort === 'largest' ? state.measured : null
      const filtered = useMemo(function () { return filteredSessionRows(state, catalog) }, [
        inventory, catalog, state.sessionSort, state.sessionFilter, state.sessionWorkspace, state.sessionSearch,
        sortedUsage, sortedMeasurements,
      ])
      const visible = visibleSessionRows(state, catalog, filtered)
      const usageSessionKey = visible.map(function (session) { return session.id }).join(',')
      const usageCapable = !!(inventory && inventory.capabilities && inventory.capabilities.usage === true)
      const usageOn = usageCapable && state.usageEnabled === true && state.usageAvailable !== false
      const usageById = usageOn && state.usage && typeof state.usage === 'object' ? state.usage : {}
      // "open folder" for a Session row (SPEC §4.11); the Host resolves the directory itself.
      const openPath = !!(inventory && inventory.capabilities && inventory.capabilities.openPath === true)
      // The page fetches usage only for the rows it shows (chunked inside the store).
      useEffect(function () {
        if (!usageOn) return
        if (usageSessionKey === '') return
        store.ensureUsageFor(usageSessionKey.split(','))
      }, [usageOn, usageSessionKey, store])

      if (!inventory) {
        if (state.inventoryError) return renderErrorBlock(t, state.inventoryError, function () { store.loadInventory() })
        return h('div', { className: 'dsh-cleanup-list', 'aria-busy': 'true' },
          h('div', { className: 'dsh-cleanup-sr' }, t('page.loading')),
          h(Skeleton, { lines: 3 }),
        )
      }

      const allSessions = Array.isArray(inventory.sessions) ? inventory.sessions.slice() : []
      // Sort and archive filter live in the page store so they survive tab
      // switches and pagination (the "show more" limit lives there too).
      const sort = state.sessionSort === 'oldest' || state.sessionSort === 'largest' || state.sessionSort === 'usage' || state.sessionSort === 'inactive'
        ? state.sessionSort
        : 'newest'
      const filter = state.sessionFilter === 'archived' || state.sessionFilter === 'active' ? state.sessionFilter : 'all'
      const workspaceFilter = typeof state.sessionWorkspace === 'string' ? state.sessionWorkspace : SESSION_WORKSPACE_ANY
      const searchValue = typeof state.sessionSearch === 'string' ? state.sessionSearch : ''
      const searchActive = normalizedSessionSearch(state) !== ''
      const remaining = filtered.length - visible.length
      // "已显示 n / 共 m" (plus the match count while searching) so a 300-row page never looks like
      // the whole history. total is the pre-search filter result, or the whole list while searching.
      const totalCount = searchActive ? allSessions.length : filtered.length
      const countLineText = searchActive
        ? t('sessions.countLineMatched', {
          shown: formatNumber(visible.length),
          total: formatNumber(totalCount),
          matched: formatNumber(filtered.length),
        })
        : t('sessions.countLine', { shown: formatNumber(visible.length), total: formatNumber(totalCount) })
      const countLine = h('div', { className: 'dsh-cleanup-panel-head dsh-cleanup-session-count' },
        h('span', null, countLineText))
      const selectedSessions = Array.isArray(state.selectedSessions) ? state.selectedSessions : []
      const selectedSet = {}
      for (let i = 0; i < selectedSessions.length; i += 1) selectedSet[selectedSessions[i]] = true

      // Rows with descendants on the page show `own/family` (a parent counts only its own requests).
      const usageVisibleIds = Object.create(null)
      for (let i = 0; i < visible.length; i += 1) usageVisibleIds[visible[i].id] = true
      const childrenByParentForUsage = Object.create(null)
      for (let i = 0; i < visible.length; i += 1) {
        const parentId = typeof visible[i].parentSessionId === 'string' ? visible[i].parentSessionId : ''
        if (parentId === '' || usageVisibleIds[parentId] !== true || parentId === visible[i].id) continue
        if (childrenByParentForUsage[parentId] === undefined) childrenByParentForUsage[parentId] = []
        childrenByParentForUsage[parentId].push(visible[i].id)
      }
      function familyTokens(sessionId, seen) {
        const own = usageById[sessionId]
        let total = own && typeof own.totalTokens === 'number' ? own.totalTokens : null
        const visited = seen || Object.create(null)
        if (visited[sessionId] === true) return total
        visited[sessionId] = true
        const children = childrenByParentForUsage[sessionId] || []
        for (let i = 0; i < children.length; i += 1) {
          const childTotal = familyTokens(children[i], visited)
          if (childTotal === null) continue
          total = (total === null ? 0 : total) + childTotal
        }
        return total
      }
      function usageCell(session) {
        const row = usageById[session.id]
        const ownTokens = row && typeof row.totalTokens === 'number' ? row.totalTokens : null
        const partial = row?.complete === false
        const hasChildren = childrenByParentForUsage[session.id] !== undefined
        const family = hasChildren ? familyTokens(session.id) : null
        let totalText
        if (ownTokens === null || (partial && ownTokens === 0)) totalText = t('sessions.usage.unknown')
        else if (family !== null && family !== ownTokens) totalText = formatCompactTokens(ownTokens) + '/' + formatCompactTokens(family)
        else totalText = formatCompactTokens(ownTokens)
        const hitText = row && row.cacheHitRate !== null && row.cacheHitRate !== undefined
          ? formatUsagePercent(row.cacheHitRate)
          : null
        return h('span', {
          className: 'dsh-cleanup-usage',
          title: ownTokens === null
            ? t('sessions.usage.unknown')
            : t('sessions.usage.totalTitle', { count: formatNumber(ownTokens) })
              + (family !== null && family !== ownTokens ? ' · ' + t('sessions.usage.familyTitle', {
                own: formatCompactTokens(ownTokens),
                family: formatCompactTokens(family),
              }) : ''),
        },
          h('span', { className: 'dsh-cleanup-usage-total' },
            // A visually hidden prefix instead of `aria-label` on a role-less span: generic spans are
            // not reliably named by author-provided labels, while real text always is.
            h('span', { className: 'dsh-cleanup-sr', key: 'label' }, t('sessions.usage.total') + ': '),
            totalText,
            partial ? h('span', { className: 'dsh-cleanup-muted' }, ' · ', t('sessions.usage.partial')) : null,
          ),
          h('span', {
            className: 'dsh-cleanup-usage-hit',
            title: hitText !== null
              ? t('sessions.usage.cacheHitTitle', {
                rate: USAGE_PERCENT_FORMAT.format(Math.round(row.cacheHitRate * 100)),
                read: formatNumber(row.cacheReadInputTokens || 0),
                miss: formatNumber(row.cacheMissInputTokens || 0),
              })
              : t('sessions.usage.cacheHit'),
          },
            h('span', { className: 'dsh-cleanup-sr', key: 'label' }, t('sessions.usage.cacheHit') + ': '),
            hitText !== null ? hitText : t('sessions.usage.unknown'),
          ),
        )
      }
      const sortId = ids + '-sort'
      const filterId = ids + '-filter'
      const workspaceId = ids + '-workspace'
      const searchId = ids + '-search'
      const workspaceRows = Array.isArray(inventory.workspaces) ? inventory.workspaces : []
      const toolbar = h('div', { className: 'dsh-cleanup-toolbar' },
        // Workspace first: it narrows the list the most, so the sort/filter after it apply to a
        // smaller, more meaningful set.
        h('label', { className: 'dsh-cleanup-toolbar-field', htmlFor: workspaceId },
          h('span', null, t('sessions.workspaceFilter')),
          h('select', {
            id: workspaceId,
            className: 'dsh-cleanup-select',
            value: workspaceFilter,
            onChange: function (event) { store.setSessionWorkspace(event.target.value) },
          },
            h('option', { key: 'any', value: SESSION_WORKSPACE_ANY }, t('sessions.workspaceFilter.all')),
            h('option', { key: 'ungrouped', value: SESSION_WORKSPACE_UNGROUPED }, t('sessions.workspaceFilter.ungrouped')),
            workspaceRows.map(function (row) {
              return h('option', { key: String(row.id), value: row.id }, rowTitle(t, row))
            }),
          ),
        ),
        // Free-text search right after the workspace filter: typing a title fragment narrows 2000
        // rows faster than any select, while the workspace still owns the coarsest cut (SPEC §10).
        h('label', { className: 'dsh-cleanup-toolbar-field', htmlFor: searchId },
          h('span', null, t('sessions.searchLabel')),
          h('input', {
            id: searchId,
            type: 'text',
            className: 'dsh-cleanup-input dsh-cleanup-input-sm dsh-cleanup-search-input',
            value: searchValue,
            placeholder: t('sessions.searchPlaceholder'),
            autoComplete: 'off',
            spellCheck: false,
            onChange: function (event) { store.setSessionSearch(event.target.value) },
          }),
        ),
        searchValue !== ''
          ? h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
            'aria-label': t('action.clearSearch'),
            onClick: function () { store.setSessionSearch('') },
          }, t('action.clearSearch'))
          : null,
        h('label', { className: 'dsh-cleanup-toolbar-field', htmlFor: sortId },
          h('span', null, t('sessions.sort.label')),
          h('select', {
            id: sortId,
            className: 'dsh-cleanup-select',
            value: sort,
            onChange: function (event) { store.setSessionSort(event.target.value) },
          },
            h('option', { value: 'newest' }, t('sessions.sort.newest')),
            h('option', { value: 'oldest' }, t('sessions.sort.oldest')),
            h('option', { value: 'inactive' }, t('sessions.sort.inactive')),
            h('option', { value: 'largest' }, t('sessions.sort.largest')),
            usageOn ? h('option', { value: 'usage' }, t('sessions.sort.usage')) : null,
          ),
        ),
        h('label', { className: 'dsh-cleanup-toolbar-field', htmlFor: filterId },
          h('span', null, t('sessions.filter.label')),
          h('select', {
            id: filterId,
            className: 'dsh-cleanup-select',
            value: filter,
            onChange: function (event) { store.setSessionFilter(event.target.value) },
          },
            h('option', { value: 'all' }, t('sessions.filter.all')),
            h('option', { value: 'archived' }, t('sessions.filter.archived')),
            h('option', { value: 'active' }, t('sessions.filter.active')),
          ),
        ),
        sort === 'largest' ? h('span', { className: 'dsh-cleanup-muted' }, t('sessions.sort.largestHint')) : null,
        // Usage opt-in (SPEC §10 "Usage (0.6.0)"): default off; hidden with an explanation when the
        // Host cannot fold usage. A failed chunk never blocks the list — it shows a retry.
        usageCapable && state.usageAvailable !== false
          ? h('label', { className: 'dsh-cleanup-usage-toggle dsh-cleanup-toolbar-field', title: t('sessions.usage.toggleHint') },
            h('input', {
              type: 'checkbox',
              className: 'dsh-cleanup-check',
              checked: state.usageEnabled === true,
              onChange: function (event) { store.setUsageEnabled(event.target.checked) },
            }),
            h('span', null, t('sessions.usage.toggle')),
          )
          : h('span', { className: 'dsh-cleanup-usage-unavailable dsh-cleanup-muted' }, t('sessions.usage.unavailable')),
        usageOn && state.usageLoading
          ? h('span', { className: 'dsh-cleanup-muted dsh-cleanup-usage-loading' }, t('sessions.usage.loading'))
          : null,
        usageOn && state.usageError
          ? h('span', { className: 'dsh-cleanup-usage-error', role: 'alert' },
            h('span', null, t('sessions.usage.failed') + ' · ' + apiErrorText(t, state.usageError)),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
              onClick: function () { store.retryUsage() },
            }, t('sessions.usage.retry')),
          )
          : null,
        h('button', {
          ref: wizardToggleRef,
          type: 'button',
          className: 'dsh-cleanup-btn dsh-cleanup-btn-sm' + (state.wizardOpen === true ? ' dsh-cleanup-btn-accent' : ''),
          'aria-expanded': state.wizardOpen === true ? 'true' : 'false',
          'aria-controls': wizardId,
          onClick: function () {
            if (state.wizardOpen === true) store.closeWizard()
            else store.openWizard()
          },
        }, state.wizardOpen === true ? t('sessions.wizard.close') : t('sessions.wizard.action')),
      )

      const wizardPanel = state.wizardOpen === true
        ? h(SessionWizardPanel, {
          t: t,
          state: state,
          store: store,
          inventory: inventory,
          catalog: catalog,
          onDelete: onDelete,
          panelRef: wizardPanelRef,
          id: wizardId,
        })
        : null

      const batch = selectedSessions.length > 0
        ? h('div', { className: 'dsh-cleanup-batchbar' },
          h('span', { className: 'dsh-cleanup-batchbar-text' }, plural(t, 'page.selectedCount', selectedSessions.length)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: function () { store.clearSessionSelection() },
          }, t('action.clearSelection')),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger',
            onClick: function () {
              const byId = {}
              for (let i = 0; i < allSessions.length; i += 1) byId[allSessions[i].id] = allSessions[i]
              const targets = []
              for (let i = 0; i < selectedSessions.length; i += 1) {
                const session = byId[selectedSessions[i]]
                if (!session) continue
                targets.push({
                  kind: 'session',
                  id: session.id,
                  title: resolveSessionLabel(t, catalog, { id: session.id, cwd: session.cwd }),
                  cwd: session.cwd,
                })
              }
              if (targets.length > 0) onDelete(targets)
            },
          }, plural(t, 'action.deleteSelected', selectedSessions.length)),
          state.selectionNotice === true ? renderSelectionCapNotice(t) : null,
        )
        : null

      if (allSessions.length === 0) {
        return h('div', { className: 'dsh-cleanup-panel' }, toolbar, wizardPanel, batch,
          h('div', { className: 'dsh-cleanup-empty' }, t('page.empty.sessions')))
      }
      if (filtered.length === 0) {
        return h('div', { className: 'dsh-cleanup-panel' }, toolbar, wizardPanel, batch,
          h('div', { className: 'dsh-cleanup-empty' },
            h('div', null, searchActive ? t('sessions.emptySearch') : t('page.empty.sessionsFiltered')),
            searchActive
              ? h('div', { style: { marginTop: '8px' } },
                h('button', {
                  type: 'button',
                  className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                  onClick: function () { store.setSessionSearch('') },
                }, t('action.clearSearch')))
              : null))
      }

      function renderSessionRow(session) {
        const title = resolveSessionLabel(t, catalog, { id: session.id, cwd: session.cwd })
        const sizeKnown = sessionSizeBytes(state, session)
        const measurement = state.measured.sessions[session.id]
        const sharedStorage = session.sharedStorage === true || measurement?.unknown === true
        const usedMeasurement = measurement && !measurement.unmeasured && measurement.missing !== true && Number.isFinite(measurement.bytes)
        const sizeHint = usedMeasurement
          ? (measurement.truncated === true ? t('measure.truncated') : undefined)
          : t('measure.logSnapshot')
        const sessionBlocked = Array.isArray(session.blockerCodes) && session.blockerCodes.length > 0
        const blocked = session.deletable === false || sessionBlocked
        const actionLabel = t(blocked ? 'action.viewBlockers' : 'action.delete')
        const sessionBlockedTitle = sessionBlocked
          ? session.blockerCodes.map(function (code) { return localizedCode(t, 'error', code, null) }).join('\n')
          : undefined
        const cwd = typeof session.cwd === 'string' ? session.cwd : ''
        return h('div', { className: 'dsh-cleanup-item', key: session.id },
          h('label', { className: 'dsh-cleanup-row-select' },
            h('input', {
              className: 'dsh-cleanup-check',
              type: 'checkbox',
              checked: selectedSet[session.id] === true,
              'aria-label': t('a11y.rowAction', { action: t('page.select'), title: title }),
              onChange: function () { store.toggleSessionSelect(session.id) },
            }),
          ),
          h('div', { className: 'dsh-cleanup-item-main' },
            h('div', { className: 'dsh-cleanup-item-head' },
              h('span', { className: 'dsh-cleanup-item-title', title: title }, title),
              session.running === true ? h(Badge, { tone: 'warn' }, t('badge.running')) : null,
              session.live === true ? h(Badge, { tone: 'brand' }, t('badge.live')) : null,
              session.archived === true ? h(Badge, { tone: 'idle' }, t('badge.archived')) : null,
              session.origin === 'subagent' ? h(Badge, { tone: 'idle' }, t('badge.subagent')) : null,
              blocked
                ? h(Badge, { tone: 'error', title: sessionBlockedTitle }, t('badge.notDeletable'))
                : null,
            ),
            cwd !== '' ? h('div', { className: 'dsh-cleanup-path', title: cwd }, middleEllipsis(cwd, 64)) : null,
            h('div', { className: 'dsh-cleanup-item-meta' },
              // The sort key is the Session's last activity (updatedAt, createdAt fallback), so the
              // row shows the same stamp it is ordered by; the creation time stays in the title.
              h('span', {
                title: formatTime(session.createdAt) !== ''
                  ? t('sessions.createdAtTitle', { time: formatTime(session.createdAt) })
                  : undefined,
              }, t('sessions.lastActivity', {
                time: formatTime(sessionSortValue(catalog, session)) || t('common.none'),
              })),
              h(Sep, null),
              sizeKnown === null
                ? h('span', null, t(sharedStorage ? 'measure.sharedStorage' : 'measure.unmeasured'))
                : h('span', { className: 'dsh-cleanup-size', title: sizeHint },
                  (usedMeasurement && measurement.truncated === true ? '≥ ' : '') + formatBytes(sizeKnown)),
              usageOn ? usageCell(session) : null,
            ),
          ),
          h('div', { className: 'dsh-cleanup-item-actions' },
            openPath
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                'aria-label': t('open.folderNamed', { title: title }),
                onClick: function () { store.openPath('session', session.id) },
              }, t('open.folder'))
              : null,
            sizeKnown === null && !sharedStorage
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                disabled: state.measuring,
                'aria-label': t('a11y.rowAction', {
                  action: state.measuring ? t('measure.measuring') : t('measure.button'),
                  title: title,
                }),
                onClick: function () { store.measure({ sessionIds: [session.id] }) },
              }, state.measuring ? t('measure.measuring') : t('measure.button'))
              : null,
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              'aria-label': t('a11y.rowAction', { action: actionLabel, title: title }),
              onClick: function () {
                onDelete([{ kind: 'session', id: session.id, title: title, cwd: session.cwd }])
              },
            }, actionLabel),
          ),
        )
      }

      // Group by Session family: a subagent log whose parent is on this page collapses under it, while
      // a log whose parent was filtered out (or is past the page limit) stays a top-level row.
      const visibleIds = Object.create(null)
      const visibleById = Object.create(null)
      for (let i = 0; i < visible.length; i += 1) {
        visibleIds[visible[i].id] = true
        visibleById[visible[i].id] = visible[i]
      }
      // Corrupt data can describe a parent cycle; such rows must stay visible instead of vanishing
      // into a group no top-level row ever reaches.
      function hasCyclicParent(session) {
        const seen = Object.create(null)
        let cursor = session
        while (cursor) {
          const parentId = typeof cursor.parentSessionId === 'string' ? cursor.parentSessionId : ''
          if (parentId === '') return false
          if (parentId === session.id) return true
          if (seen[parentId] === true) return true
          seen[parentId] = true
          cursor = visibleById[parentId]
        }
        return false
      }
      const childrenByParent = Object.create(null)
      const topLevel = []
      for (let i = 0; i < visible.length; i += 1) {
        const session = visible[i]
        const parentId = typeof session.parentSessionId === 'string' ? session.parentSessionId : ''
        if (parentId !== '' && parentId !== session.id && visibleIds[parentId] === true && hasCyclicParent(session) === false) {
          if (childrenByParent[parentId] === undefined) childrenByParent[parentId] = []
          childrenByParent[parentId].push(session)
        } else {
          topLevel.push(session)
        }
      }

      function renderSessionNode(session) {
        const children = childrenByParent[session.id] || []
        const expanded = expandedSessions[session.id] === true
        const childListId = 'dsh-cleanup-session-kids-' + domIdSafe(session.id)
        return h('div', { className: 'dsh-cleanup-session-group', key: session.id },
          renderSessionRow(session),
          children.length > 0
            ? h('div', { className: 'dsh-cleanup-target-children' },
              h('button', {
                type: 'button',
                className: 'dsh-cleanup-target-more',
                'aria-expanded': expanded ? 'true' : 'false',
                'aria-controls': childListId,
                onClick: function () { toggleSessionGroup(session.id) },
              }, (expanded ? t('dialog.groups.hide') : t('dialog.groups.show')) + ' · ' + plural(t, 'dialog.groups.descendants', children.length)),
              h('div', { id: childListId, className: 'dsh-cleanup-target-child-list' },
                expanded
                  ? children.map(function (child) { return renderSessionNode(child) })
                  : null),
            )
            : null,
        )
      }

      const rows = topLevel.map(function (session) { return renderSessionNode(session) })

      return h('div', { className: 'dsh-cleanup-panel' },
        toolbar,
        wizardPanel,
        batch,
        countLine,
        h('div', { className: 'dsh-cleanup-list' }, rows),
        remaining > 0
          ? h('div', null,
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn',
              onClick: function () { store.showMoreSessions() },
            }, plural(t, 'page.showMore', remaining)),
          )
          : null,
      )
    }

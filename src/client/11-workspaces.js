    // ------------------------------------------------------------ settings page

    function WorkspacesPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const onDelete = props.onDelete
      const onClear = props.onClear
      const inventory = state.inventory
      const search = state.workspaceSearch
      const sort = state.workspaceSort
      // Match the Sessions filter, including inherited subagent membership. Registry counts
      // alone can point to an empty list or omit a child that appears after navigation.
      const sessionCounts = useMemo(function () {
        const counts = new Map()
        const byId = Object.create(null)
        const sessions = inventory?.sessions || []
        for (const session of sessions) byId[session.id] = session
        for (const session of sessions) {
          const workspaceId = sessionWorkspaceOf(session, byId)
          counts.set(workspaceId, (counts.get(workspaceId) || 0) + 1)
        }
        return counts
      }, [inventory])

      if (!inventory) {
        if (state.inventoryError) return renderErrorBlock(t, state.inventoryError, function () { store.loadInventory() })
        return h('div', { className: 'dsh-cleanup-list', 'aria-busy': 'true' },
          h('div', { className: 'dsh-cleanup-sr' }, t('page.loading')),
          h(Skeleton, { lines: 3 }),
        )
      }

      const workspaces = Array.isArray(inventory.workspaces) ? inventory.workspaces : []
      if (workspaces.length === 0) {
        return h('div', { className: 'dsh-cleanup-empty' }, t('page.empty.workspaces'))
      }
      // 0.6.0 "Open": only offered when the Host has a platform folder opener. The payload is the
      // workspace id; the Host resolves the canonical directory itself (SPEC §4.11).
      const openPath = !!(inventory.capabilities && inventory.capabilities.openPath === true)
      const truncated = inventory.truncated === true
      const visible = props.matches
      const visibleIds = new Set(visible.map(function (row) { return row.id }))
      const selected = state.selected.filter(function (id) { return visibleIds.has(id) })
      const toolbar = h('div', { className: 'dsh-cleanup-toolbar dsh-cleanup-filters' },
        h('label', { className: 'dsh-cleanup-toolbar-field dsh-cleanup-search' },
          h('span', null, t('workspace.search')),
          h('input', {
            type: 'search', className: 'dsh-cleanup-input dsh-cleanup-input-sm dsh-cleanup-search-input',
            placeholder: t('workspace.searchHint'),
            value: search, onChange: function (event) { store.setWorkspaceSearch(event.target.value) },
          }),
        ),
        h('label', { className: 'dsh-cleanup-toolbar-field' },
          h('span', null, t('sessions.sort.label')),
          h('select', {
            className: 'dsh-cleanup-select', value: sort,
            onChange: function (event) { store.setWorkspaceSort(event.target.value) },
          },
            h('option', { value: 'registry' }, t('workspace.sort.registry')),
            h('option', { value: 'largest' }, t('sessions.sort.largest')),
          ),
        ),
      )

      const batch = selected.length > 0
        ? h('div', { className: 'dsh-cleanup-batchbar' },
          h('span', { className: 'dsh-cleanup-batchbar-text', role: 'status' }, plural(t, 'page.selectedCount', selected.length)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: function () { store.clearSelection() },
          }, t('action.clearSelection')),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger',
            onClick: function () {
              const targets = selected.map(function (id) { return { kind: 'workspace', id: id } })
              onDelete(targets)
            },
          }, plural(t, 'action.deleteSelectedWorkspaces', selected.length)),
          state.selectionNotice && selected.length >= MAX_PLAN_TARGETS ? renderSelectionCapNotice(t) : null,
        )
        : null

      const rows = visible.map(function (row) {
        const title = rowTitle(t, row)
        const count = sessionCounts.get(row.id) || 0
        const measured = state.measured.workspaces[row.id]
        const missing = row.state === 'missing'
        const unsafe = row.state === 'unsafe'
        const hasReasons = Array.isArray(row.blockerCodes) && row.blockerCodes.length > 0
        const blocked = row.deletable === false || hasReasons
        const blockedTitle = hasReasons
          ? row.blockerCodes.map(function (code) { return localizedCode(t, 'error', code, null) }).join('\n')
          : undefined
        return h('div', { className: 'dsh-cleanup-item', key: row.id },
          h('label', { className: 'dsh-cleanup-row-select' },
            h('input', {
              className: 'dsh-cleanup-check',
              type: 'checkbox',
              checked: state.selected.includes(row.id),
              'aria-label': t('a11y.rowAction', { action: t('page.select'), title: title }),
              onChange: function () { store.toggleSelect(row.id) },
            }),
          ),
          h('div', { className: 'dsh-cleanup-item-main' },
            h('div', { className: 'dsh-cleanup-item-head' },
              h('span', { className: 'dsh-cleanup-item-title', title: title }, title),
              missing ? h(Badge, { tone: 'warn' }, t('badge.missing')) : null,
              unsafe ? h(Badge, { tone: 'warn', title: blockedTitle }, t('badge.unsafe')) : null,
              blocked ? h(Badge, { tone: 'error', title: blockedTitle }, t('badge.notDeletable')) : null,
            ),
            h('div', { className: 'dsh-cleanup-path', title: typeof row.path === 'string' ? row.path : '' },
              middleEllipsis(typeof row.path === 'string' ? row.path : '', 64)),
            Array.isArray(row.extraPaths) && row.extraPaths.length > 0
              ? h('details', {
                className: 'dsh-cleanup-blocker-targets dsh-cleanup-extra-dirs',
                key: 'extra-dirs',
              },
                h('summary', null, plural(t, 'workspace.extraDirectories', row.extraPaths.length)),
                h('div', { className: 'dsh-cleanup-muted' }, t('workspace.extraDirectoriesHint')),
                h('ul', null, row.extraPaths.map(function (extraPath) {
                  return h('li', { key: extraPath, className: 'dsh-cleanup-path' }, extraPath)
                })),
              )
              : null,
            h('div', { className: 'dsh-cleanup-item-meta' },
              count > 0
                ? h('button', {
                  type: 'button', className: 'dsh-cleanup-inline-action dsh-cleanup-session-link',
                  'aria-label': t(truncated ? 'workspace.showSessionsAtLeast' : 'workspace.showSessions', {
                    title, count: formatNumber(count),
                  }),
                  onClick: function () { props.onShowSessions(row.id) },
                }, truncated ? '≥ ' : '', plural(t, 'workspace.sessions', count))
                : truncated
                  ? h('span', { className: 'dsh-cleanup-muted' }, t('workspace.sessionsIncomplete'))
                  : plural(t, 'workspace.sessions', 0),
            ),
          ),
          h(RowSize, { t, bytes: missing ? null : measured?.bytes, maximum: props.maximum, truncated: measured?.truncated },
            missing ? t('common.none') : h('button', {
              type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm', disabled: state.measuring,
              'aria-label': t('a11y.rowAction', { action: t('measure.button'), title }),
              onClick: function () { store.measure({ workspaceIds: [row.id] }) },
            }, t('measure.button')),
          ),
          h('div', { className: 'dsh-cleanup-item-actions' },
            openPath && !missing ? h(OpenFolderButton, { t, title, onClick: function () { store.openPath('workspace', row.id) } }) : null,
            onClear && (count > 0 || truncated)
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                'aria-label': t('a11y.rowAction', { action: t('action.clearSessions'), title: title }),
                onClick: function () { onClear({ id: row.id, title: title }) },
              }, t('action.clearSessions'))
              : null,
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              'aria-label': t('a11y.rowAction', { action: t(blocked ? 'action.viewBlockers' : 'action.deleteDirectory'), title: title }),
              onClick: function () { onDelete([{ kind: 'workspace', id: row.id, title: title, path: row.path }]) },
            }, t(blocked ? 'action.viewBlockers' : 'action.deleteDirectory')),
          ),
        )
      })

      return h('div', { className: 'dsh-cleanup-panel' }, toolbar,
        search.trim() ? h('div', { className: 'dsh-cleanup-panel-head' },
          h('span', { role: 'status' }, t('sessions.countLine', { shown: formatNumber(visible.length), total: formatNumber(workspaces.length) })),
          h('button', { type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
            onClick: function () { store.setWorkspaceSearch('') } }, t('action.clearSearch'))) : null,
        sort === 'largest' && visible.length > 0 && visible.every(function (row) { return !Number.isFinite(state.measured.workspaces[row.id]?.bytes) && row.state !== 'missing' })
          ? h('div', { className: 'dsh-cleanup-muted', role: 'status' }, t('workspace.measureHint')) : null,
        batch,
        rows.length > 0
          ? h('div', { className: 'dsh-cleanup-list dsh-cleanup-records' }, rows)
          : h('div', { className: 'dsh-cleanup-empty', role: 'status' }, t('workspace.noMatches')),
      )
    }

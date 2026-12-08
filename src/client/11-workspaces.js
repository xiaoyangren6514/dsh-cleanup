    // ------------------------------------------------------------ settings page

    function WorkspacesPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const onDelete = props.onDelete
      const inventory = state.inventory
      const [search, setSearch] = useState('')
      const [sort, setSort] = useState('registry')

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
      const query = search.trim().toLocaleLowerCase()
      const visible = workspaces.filter(function (row) {
        return query === '' || [rowTitle(t, row), row.path].some(function (value) {
          return typeof value === 'string' && value.toLocaleLowerCase().includes(query)
        })
      })
      if (sort === 'largest') {
        visible.sort(function (left, right) {
          return (state.measured.workspaces[right.id]?.bytes ?? -1) - (state.measured.workspaces[left.id]?.bytes ?? -1)
        })
      }
      const visibleIds = new Set(visible.map(function (row) { return row.id }))
      const selected = state.selected.filter(function (id) { return visibleIds.has(id) })
      function setWorkspaceSearch(value) {
        setSearch(value)
        store.clearSelection()
      }
      const toolbar = h('div', { className: 'dsh-cleanup-toolbar' },
        h('label', { className: 'dsh-cleanup-toolbar-field' },
          h('span', null, t('workspace.search')),
          h('input', {
            type: 'search', className: 'dsh-cleanup-input dsh-cleanup-input-sm dsh-cleanup-search-input',
            value: search, onChange: function (event) { setWorkspaceSearch(event.target.value) },
          }),
        ),
        h('label', { className: 'dsh-cleanup-toolbar-field' },
          h('span', null, t('sessions.sort.label')),
          h('select', {
            className: 'dsh-cleanup-select', value: sort,
            onChange: function (event) { setSort(event.target.value) },
          },
            h('option', { value: 'registry' }, t('workspace.sort.registry')),
            h('option', { value: 'largest' }, t('sessions.sort.largest')),
          ),
        ),
      )

      const batch = selected.length > 0
        ? h('div', { className: 'dsh-cleanup-batchbar' },
          h('span', { className: 'dsh-cleanup-batchbar-text' }, plural(t, 'page.selectedCount', selected.length)),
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
          }, plural(t, 'action.deleteSelected', selected.length)),
          state.selectionNotice === true ? renderSelectionCapNotice(t) : null,
        )
        : null

      const rows = visible.map(function (row) {
        const title = rowTitle(t, row)
        const measured = state.measured.workspaces[row.id]
        const missing = row.state === 'missing'
        const unsafe = row.state === 'unsafe'
        const blocked = Array.isArray(row.blockerCodes) && row.blockerCodes.length > 0
        const blockedTitle = blocked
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
            h('div', { className: 'dsh-cleanup-item-meta' },
              h('span', null, plural(t, 'workspace.sessions', row.sessionCount)),
              h(Sep, null),
              measured && typeof measured.bytes === 'number'
                ? h('span', {
                  className: 'dsh-cleanup-size',
                  title: measured.truncated === true ? t('measure.truncated') : undefined,
                }, (measured.truncated === true ? '≥ ' : '') + formatBytes(measured.bytes))
                : h('span', null, t('measure.unmeasured')),
            ),
          ),
          h('div', { className: 'dsh-cleanup-item-actions' },
            openPath
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                'aria-label': t('open.folderNamed', { title: title }),
                onClick: function () { store.openPath('workspace', row.id) },
              }, t('open.folder'))
              : null,
            measured && typeof measured.bytes === 'number'
              ? null
              : h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                disabled: state.measuring,
                'aria-label': t('a11y.rowAction', {
                  action: state.measuring ? t('measure.measuring') : t('measure.button'),
                  title: title,
                }),
                onClick: function () { store.measure({ workspaceIds: [row.id] }) },
              }, state.measuring ? t('measure.measuring') : t('measure.button')),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              'aria-label': t('a11y.rowAction', { action: t(blocked ? 'action.viewBlockers' : 'action.delete'), title: title }),
              onClick: function () { onDelete([{ kind: 'workspace', id: row.id, title: title, path: row.path }]) },
            }, t(blocked ? 'action.viewBlockers' : 'action.delete')),
          ),
        )
      })

      return h('div', { className: 'dsh-cleanup-panel' }, toolbar, batch,
        rows.length > 0
          ? h('div', { className: 'dsh-cleanup-list' }, rows)
          : h('div', { className: 'dsh-cleanup-empty', role: 'status' }, t('workspace.noMatches')),
      )
    }

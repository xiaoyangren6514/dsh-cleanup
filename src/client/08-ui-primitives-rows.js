    // -------------------------------------------------------------- primitives

    function Spinner() {
      return h('span', { className: 'dsh-cleanup-spinner', 'aria-hidden': 'true' })
    }

    function Skeleton(props) {
      const lines = props && props.lines ? props.lines : 3
      const children = []
      for (let i = 0; i < lines; i += 1) {
        children.push(h('div', { key: 'line-' + i, className: 'dsh-cleanup-skeleton-line' }))
      }
      return h('div', { className: 'dsh-cleanup-skeleton', 'aria-hidden': 'true' }, children)
    }

    function Badge(props) {
      return h('span', {
        className: 'dsh-cleanup-badge' + (props.tone ? ' dsh-cleanup-badge-' + props.tone : ''),
        title: props.title,
      }, props.children)
    }

    function Sep() {
      return h('span', { className: 'dsh-cleanup-sep', 'aria-hidden': 'true' }, '·')
    }

    /**
     * Keyboard repeat guard for two-step (arm, then confirm) destructive controls (0.7.0, P1-6).
     * A held Enter/Space repeats `keydown` faster than the cooldown; every repeat is swallowed so a
     * second activation needs a fresh press. `keyup` is not required because the first activation
     * also moves focus to the paired Cancel button (see the trash/deferred panels).
     */
    function ignoreRepeatedActivation(event) {
      if (!event || event.repeat !== true) return
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (typeof event.stopPropagation === 'function') event.stopPropagation()
    }

    /**
     * Move keyboard focus to the paired Cancel button after a two-step destructive control arms
     * (0.7.0, P1-6). React's `autoFocus` only fires when the button mounts, while a row's Cancel
     * button can reuse the previous button node; this explicit post-commit move always lands.
     * @param {Element | null} container - root to search inside.
     * @param {string} [scope] - optional `data-dsh-cleanup-disarm` value.
     */
    function focusArmedDisarm(container, scope) {
      if (!container || typeof container.querySelector !== 'function') return
      const selector = typeof scope === 'string' && scope !== ''
        ? '[data-dsh-cleanup-disarm="' + scope + '"]'
        : '[data-dsh-cleanup-disarm]'
      let target = null
      try { target = container.querySelector(selector) } catch (error) { target = null }
      if (!target || typeof target.focus !== 'function') return
      try {
        target.focus({ preventScroll: true })
      } catch (error) {
        try { target.focus() } catch (ignored) { /* focus is best effort */ }
      }
    }

    /** True when `a` precedes `b` in document order (numeric flags keep this DOM-global free). */
    function precedesInDocument(a, b) {
      if (!a || !b || typeof a.compareDocumentPosition !== 'function') return false
      // Node.DOCUMENT_POSITION_FOLLOWING = 4: `b` follows `a`.
      return (a.compareDocumentPosition(b) & 4) !== 0
    }

    /**
     * Focus trap used by the modal: Tab wraps inside the dialog (0.7.0, P2-10). The selector includes
     * `<summary>` and contenteditable nodes, and the wrap is decided by document order against the
     * first/last focusable element rather than membership in the queried list, so a summary (or any
     * other natively focusable element) cannot be yanked back to the top on Tab.
     */
    function trapFocus(event, container) {
      if (!container) return
      const candidates = container.querySelectorAll(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])',
      )
      const focusable = Array.prototype.filter.call(candidates, function (node) {
        return node.offsetParent !== null || node === document.activeElement
      })
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      // The dialog container itself is tabbable (tabIndex -1) but is not in the focusable list, so
      // a first Tab from it must still land inside the dialog. Out-of-container focus is pulled
      // back as well.
      const inside = !!active && (typeof container.contains === 'function' ? container.contains(active) : false)
      if (event.shiftKey) {
        const atOrBeforeFirst = active === first || !inside || active === container || !precedesInDocument(first, active)
        if (atOrBeforeFirst) {
          event.preventDefault()
          last.focus()
        }
      } else {
        const atOrAfterLast = active === last || !inside || active === container || !precedesInDocument(active, last)
        if (atOrAfterLast) {
          event.preventDefault()
          first.focus()
        }
      }
    }

    /** One summary row out of `ctx.sessions.list`'s `SessionListState`, or null. */
    function catalogEntry(catalog, sessionId) {
      if (!catalog || typeof catalog !== 'object') return null
      if (!catalog.byId || typeof catalog.byId !== 'object') return null
      const entry = catalog.byId[sessionId]
      return entry && typeof entry === 'object' ? entry : null
    }

    function catalogDisplayTitle(catalog, sessionId) {
      const entry = catalogEntry(catalog, sessionId)
      if (entry && typeof entry.displayTitle === 'string' && entry.displayTitle !== '') return entry.displayTitle
      return null
    }

    /**
     * Human session label. Priority (per Lead review): a displayTitle already
     * captured with the target (context menu) → `ctx.sessions.list` displayTitle
     * → cwd basename → short id. The catalog is the same authority the sidebar
     * shows, so page rows and review rows agree with it.
     */
    function resolveSessionLabel(t, catalog, session) {
      const id = session && typeof session.id === 'string' ? session.id : ''
      if (session && typeof session.displayTitle === 'string' && session.displayTitle !== '') return session.displayTitle
      const fromCatalog = catalogDisplayTitle(catalog, id)
      if (fromCatalog !== null) return fromCatalog
      const entry = catalogEntry(catalog, id)
      const cwd = typeof session?.cwd === 'string' && session.cwd !== ''
        ? session.cwd
        : (entry && typeof entry.cwd === 'string' ? entry.cwd : '')
      const base = baseName(cwd)
      if (base !== '') return base
      return shortId(id) || t('session.untitled')
    }

    /** Newest-first sort key: catalog `updatedAt` when present, else inventory `createdAt`. */
    function sessionSortValue(catalog, session) {
      const entry = catalogEntry(catalog, session && session.id)
      if (entry && typeof entry.updatedAt === 'number' && isFinite(entry.updatedAt) && entry.updatedAt > 0) {
        return entry.updatedAt
      }
      return session && typeof session.createdAt === 'number' && isFinite(session.createdAt) ? session.createdAt : 0
    }

    /** Use the same known session size for sorting and display. */
    function sessionSizeBytes(state, session) {
      const measured = state?.measured?.sessions?.[session.id]
      if (measured && !measured.unmeasured && measured.missing !== true && Number.isFinite(measured.bytes)) {
        return measured.bytes
      }
      return Number.isFinite(session.sizeBytes) ? session.sizeBytes : null
    }

    /**
     * Sessions-tab comparator. Newest/oldest use the same key the page has
     * always shown; largest sorts known sizes first and leaves unknown sizes
     * last (they are not comparable), newest-first among themselves. The opt-in
     * `usage` sort ranks by the Session's own total tokens and leaves rows whose
     * usage is not known last (a dash is not a zero).
     */
    function compareSessionRows(catalog, state, sort, left, right) {
      if (sort === 'oldest' || sort === 'newest') {
        const leftValue = sessionSortValue(catalog, left)
        const rightValue = sessionSortValue(catalog, right)
        const leftKnown = leftValue > 0
        const rightKnown = rightValue > 0
        if (leftKnown !== rightKnown) return leftKnown ? -1 : 1
        if (leftKnown && leftValue !== rightValue) {
          return sort === 'oldest' ? leftValue - rightValue : rightValue - leftValue
        }
        return String(left && left.id).localeCompare(String(right && right.id))
      }
      if (sort === 'inactive') {
        // Ascending last-activity order: the sessions nothing has touched for the longest time come
        // first, which is what a storage cleanup is usually after. A missing stamp counts as 0.
        const leftValue = sessionSortValue(catalog, left)
        const rightValue = sessionSortValue(catalog, right)
        if (leftValue !== rightValue) return leftValue - rightValue
        return String(left && left.id).localeCompare(String(right && right.id))
      }
      if (sort === 'usage') {
        const usage = state && state.usage && typeof state.usage === 'object' ? state.usage : {}
        const usageOf = function (session) {
          const row = usage[session && session.id]
          return row && typeof row.totalTokens === 'number' && isFinite(row.totalTokens) ? row.totalTokens : null
        }
        const leftTokens = usageOf(left)
        const rightTokens = usageOf(right)
        const leftKnown = leftTokens !== null
        const rightKnown = rightTokens !== null
        if (leftKnown !== rightKnown) return leftKnown ? -1 : 1
        if (leftKnown && leftTokens !== rightTokens) return rightTokens - leftTokens
        return compareSessionRows(catalog, state, 'newest', left, right)
      }
      const leftBytes = sessionSizeBytes(state, left)
      const rightBytes = sessionSizeBytes(state, right)
      const leftKnown = leftBytes !== null
      const rightKnown = rightBytes !== null
      if (leftKnown !== rightKnown) return leftKnown ? -1 : 1
      if (leftKnown && leftBytes !== rightBytes) return rightBytes - leftBytes
      return compareSessionRows(catalog, state, 'newest', left, right)
    }

    /**
     * Trim + lowercase the Sessions search once per filter pass. An empty string means "no search";
     * a Host that changes the catalog between renders simply re-matches against the new titles.
     */
    function normalizedSessionSearch(state) {
      const raw = state && typeof state.sessionSearch === 'string' ? state.sessionSearch : ''
      const trimmed = raw.trim().toLowerCase()
      return trimmed.length > SESSION_SEARCH_MAX ? trimmed.slice(0, SESSION_SEARCH_MAX) : trimmed
    }

    /**
     * Free-text Sessions match (SPEC §10 "Sessions tab"): the sidebar label, the Session id and the
     * recorded cwd, case-insensitively. Absent fields are skipped rather than treated as a match.
     */
    function sessionMatchesSearch(catalog, session, search) {
      if (search === '') return true
      const id = session && typeof session.id === 'string' ? session.id : ''
      const title = id !== '' ? catalogDisplayTitle(catalog, id) : null
      const cwd = session && typeof session.cwd === 'string' ? session.cwd : ''
      const fields = [title, id, cwd]
      for (let i = 0; i < fields.length; i += 1) {
        const field = fields[i]
        if (typeof field !== 'string' || field === '') continue
        if (field.toLowerCase().indexOf(search) !== -1) return true
      }
      return false
    }

    /** Sessions matching the tab's workspace + archive + search filters, in the active sort order. */
    function filteredSessionRows(state, catalog) {
      const inventory = state && state.inventory ? state.inventory : null
      const allSessions = inventory && Array.isArray(inventory.sessions) ? inventory.sessions.slice() : []
      const sort = state && (state.sessionSort === 'oldest' || state.sessionSort === 'largest' || state.sessionSort === 'usage' || state.sessionSort === 'inactive')
        ? state.sessionSort
        : 'newest'
      const filter = state && (state.sessionFilter === 'archived' || state.sessionFilter === 'active') ? state.sessionFilter : 'all'
      const workspaceFilter = state && typeof state.sessionWorkspace === 'string' ? state.sessionWorkspace : SESSION_WORKSPACE_ANY
      const search = normalizedSessionSearch(state)
      const byId = Object.create(null)
      for (let i = 0; i < allSessions.length; i += 1) byId[allSessions[i].id] = allSessions[i]
      const filtered = allSessions
        .filter(function (session) {
          return workspaceMatchesFilter(sessionWorkspaceOf(session, byId), workspaceFilter)
        })
        .filter(function (session) { return sessionMatchesFilter(session, filter) })
        .filter(function (session) { return sessionMatchesSearch(catalog, session, search) })
      filtered.sort(function (left, right) { return compareSessionRows(catalog, state, sort, left, right) })
      return filtered
    }

    /** Rows the Sessions tab renders now (`sessionLimit`), the same set the usage fetch covers. */
    function visibleSessionRows(state, catalog, orderedRows) {
      const limit = state && typeof state.sessionLimit === 'number' && state.sessionLimit > 0
        ? state.sessionLimit
        : SESSION_PAGE_SIZE
      return (orderedRows ?? filteredSessionRows(state, catalog)).slice(0, limit)
    }

    /**
     * Descendant id → true for every known tree node below `nodeId` (SPEC §9 tree:
     * checking a node checks its subtree). Cycle-safe; the node itself is not included.
     */
    function nodeDescendantIds(nodes, nodeId) {
      const descendants = []
      if (!nodes || typeof nodes !== 'object' || typeof nodeId !== 'string' || nodeId === '') return descendants
      const childrenOf = Object.create(null)
      const ids = Object.keys(nodes)
      for (let i = 0; i < ids.length; i += 1) {
        const parentId = nodes[ids[i]] && typeof nodes[ids[i]].parentSessionId === 'string'
          ? nodes[ids[i]].parentSessionId
          : ''
        if (parentId === '') continue
        if (childrenOf[parentId] === undefined) childrenOf[parentId] = []
        childrenOf[parentId].push(ids[i])
      }
      const queue = (childrenOf[nodeId] || []).slice()
      const seen = Object.create(null)
      seen[nodeId] = true
      while (queue.length > 0) {
        const id = queue.shift()
        if (seen[id] === true) continue
        seen[id] = true
        descendants.push(id)
        const children = childrenOf[id] || []
        for (let i = 0; i < children.length; i += 1) queue.push(children[i])
      }
      return descendants
    }

    /** The node plus its whole subtree, cycle-safe. */
    function nodeSubtreeIds(nodes, nodeId) {
      if (typeof nodeId !== 'string' || nodeId === '') return []
      return [nodeId].concat(nodeDescendantIds(nodes, nodeId))
    }

    /**
     * Depth-first flattening of one reviewed Session's tree. Nodes are those collected from the
     * plans for the same root target; a node whose parent is outside the known set starts at
     * depth 1, and nodes left over by a corrupt parent cycle are appended instead of vanishing.
     */
    function flattenNodeTree(nodes, rootId) {
      const rows = []
      if (!nodes || typeof nodes !== 'object') return rows
      const ids = Object.keys(nodes).filter(function (id) {
        return nodes[id] && nodes[id].rootId === rootId
      })
      if (ids.length === 0) return rows
      const known = Object.create(null)
      for (let i = 0; i < ids.length; i += 1) known[ids[i]] = true
      const childrenOf = Object.create(null)
      const roots = []
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]
        const parentId = typeof nodes[id].parentSessionId === 'string' ? nodes[id].parentSessionId : ''
        if (parentId === '' || parentId === rootId || parentId === id || known[parentId] !== true) {
          roots.push(id)
          continue
        }
        if (childrenOf[parentId] === undefined) childrenOf[parentId] = []
        childrenOf[parentId].push(id)
      }
      const visited = Object.create(null)
      function walk(id, depth) {
        if (visited[id] === true) return
        visited[id] = true
        rows.push({ item: nodes[id], depth: depth })
        const children = childrenOf[id] || []
        for (let i = 0; i < children.length; i += 1) walk(children[i], depth + 1)
      }
      for (let i = 0; i < roots.length; i += 1) walk(roots[i], 1)
      for (let i = 0; i < ids.length; i += 1) walk(ids[i], 1)
      return rows
    }


    /**
     * Can this blocked plan be queued for the next DSH start? Only when it has at
     * least one blocker and EVERY blocker is one a restart clears
     * (`SESSION_LIVE` / `SESSION_RUNNING`). A protected path or a missing
     * directory would still be protected/missing next start, so queueing it would
     * silently fail again and must not be offered.
     * @returns {{ canDefer: boolean, sessionHeld: number, other: number }}
     */
    function planDeferrability(plan) {
      const blockers = plan && Array.isArray(plan.blockers) ? plan.blockers : []
      let sessionHeld = 0
      let other = 0
      for (let i = 0; i < blockers.length; i += 1) {
        const code = blockers[i] && typeof blockers[i].code === 'string' ? blockers[i].code : ''
        if (code !== '' && DEFERRABLE_BLOCKER_CODES[code] === true) sessionHeld += 1
        else other += 1
      }
      return {
        canDefer: blockers.length > 0 && sessionHeld > 0 && other === 0,
        sessionHeld: sessionHeld,
        other: other,
      }
    }

    /** Request body for `POST api/cleanup.defer` (task-9 protocol). */
    function deferRequestBody(state, plan) {
      // The reviewed plan is the authority: `state.targets` holds every row the dialog can show,
      // while the checkboxes may have narrowed what is actually planned. A plan without targets is
      // unreadable, never a reason to fall back to rows the user un-checked (SPEC §9).
      const planned = plan && Array.isArray(plan.targets) ? plan.targets : []
      const body = {
        targets: planned.map(function (target) { return { kind: target.kind, id: target.id } }),
        mode: state.mode === 'permanent' ? 'permanent' : 'trash',
        includeSessions: state.includeSessions === true,
        includeDescendants: state.includeDescendants === true,
      }
      // A permanent workspace-dir plan can carry a typed confirmation; the Host
      // validates the same text when it applies the queued deletion at next start.
      const confirmation = plan && isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
      if (confirmation !== null) body.confirmationText = state.typed.trim()
      return body
    }

    /** Localized mode label for a queued deletion entry. */
    function deferredModeText(t, mode) {
      return t(mode === 'permanent' ? 'dialog.mode.perm' : 'dialog.mode.trash')
    }

    /** workspace id → human label from the inventory rows (title, else path basename). */
    function deferredWorkspaceLabels(inventory) {
      const labels = {}
      const workspaces = inventory && Array.isArray(inventory.workspaces) ? inventory.workspaces : []
      for (let i = 0; i < workspaces.length; i += 1) {
        const row = workspaces[i]
        if (!row || typeof row.id !== 'string' || row.id === '') continue
        const path = typeof row.path === 'string' ? row.path : ''
        const label = typeof row.title === 'string' && row.title !== '' ? row.title : baseName(path)
        labels[row.id] = label !== '' ? label : null
      }
      return labels
    }

    /**
     * Label for one queued target: session titles come from the live catalog, workspace
     * titles from the inventory; the short id is only the last resort for a target that
     * no longer exists (F5).
     */
    function deferredTargetLabel(t, catalog, workspaceLabels, target) {
      if (!target || typeof target !== 'object') return t('common.none')
      const id = typeof target.id === 'string' ? target.id : ''
      if (target.kind === 'workspace') {
        const known = workspaceLabels && Object.prototype.hasOwnProperty.call(workspaceLabels, id) ? workspaceLabels[id] : null
        if (typeof known === 'string' && known !== '') return known
        return t('deferred.workspaceTarget', { id: shortId(id) })
      }
      return resolveSessionLabel(t, catalog, { id: id })
    }

    /** Archived filter: all | only archived | hide archived. */
    function sessionMatchesFilter(session, filter) {
      if (filter === 'archived') return session && session.archived === true
      if (filter === 'active') return !(session && session.archived === true)
      return true
    }

    /**
     * The workspace a Session belongs to. A subagent log usually carries no membership of its own, so
     * it inherits through its parent chain; without that, every subagent log would be listed under
     * `未分组` even when its parent lives in a registered workspace (SPEC §10).
     */
    function sessionWorkspaceOf(session, byId, seen) {
      if (!session || typeof session !== 'object') return ''
      const direct = typeof session.workspaceId === 'string' ? session.workspaceId : ''
      if (direct !== '') return direct
      const parentId = typeof session.parentSessionId === 'string' ? session.parentSessionId : ''
      if (parentId === '') return ''
      const visited = seen || Object.create(null)
      if (visited[session.id] === true) return ''
      visited[session.id] = true
      const parent = byId[parentId]
      // A log whose parent is gone stays ungrouped rather than disappearing.
      if (!parent) return ''
      return sessionWorkspaceOf(parent, byId, visited)
    }

    /** Does an effective workspace id pass the Sessions-tab workspace filter? */
    function workspaceMatchesFilter(effectiveId, workspace) {
      if (workspace === SESSION_WORKSPACE_ANY) return true
      const id = typeof effectiveId === 'string' ? effectiveId : ''
      if (workspace === SESSION_WORKSPACE_UNGROUPED) return id === ''
      return id === workspace
    }

    function rowTitle(t, row) {
      if (typeof row.title === 'string' && row.title !== '') return row.title
      const base = baseName(row.path)
      return base !== '' ? base : t('dialog.items.workspace')
    }

    function filteredWorkspaceRows(t, state) {
      const query = state.workspaceSearch.trim().toLocaleLowerCase()
      const rows = state.inventory.workspaces.filter(function (row) {
        return query === '' || [rowTitle(t, row), row.path].some(function (value) {
          return typeof value === 'string' && value.toLocaleLowerCase().includes(query)
        })
      })
      if (state.workspaceSort === 'largest') {
        rows.sort(function (left, right) {
          return (state.measured.workspaces[right.id]?.bytes ?? -1) - (state.measured.workspaces[left.id]?.bytes ?? -1)
        })
      }
      return rows
    }

    // The bar compares known sizes within this list. Unknown values never look like zero.
    function RowSize({ t, bytes, maximum, truncated, hint, children }) {
      if (!Number.isFinite(bytes)) return h('div', { className: 'dsh-cleanup-row-size' }, children)
      const compare = maximum > 0 ? t('measure.relative', { size: formatBytes(maximum) }) : ''
      return h('div', {
        className: 'dsh-cleanup-row-size',
        title: [truncated ? t('measure.truncated') : hint, compare].filter(Boolean).join(' · '),
      },
        h('span', { className: 'dsh-cleanup-size' }, (truncated ? '≥ ' : '') + formatBytes(bytes)),
        maximum > 0 ? h('span', { className: 'dsh-cleanup-size-track', 'aria-hidden': true },
          h('span', { style: { width: (100 * bytes / maximum) + '%' } })) : null,
      )
    }

    function OpenFolderButton({ t, title, onClick }) {
      const label = t('open.folderNamed', { title: title })
      return h('button', {
        type: 'button', className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
        'aria-label': label, title: label, onClick: onClick,
      }, h('svg', {
        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d: 'M3 18V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v2M3 19l3-8h16l-3 9H4a1 1 0 0 1-1-1Z' })),
      h('span', { className: 'dsh-cleanup-sr' }, t('open.folder')))
    }

    function renderErrorBlock(t, error, onRetry) {
      return h('div', { className: 'dsh-cleanup-state', role: 'alert' },
        h('div', { className: 'dsh-cleanup-state-title' }, t('page.error')),
        h('div', null, apiErrorText(t, error)),
        h('button', { type: 'button', className: 'dsh-cleanup-btn', onClick: onRetry }, t('action.retry')),
      )
    }

    /**
     * Explanation shown inside a batch bar when the page refused a selection click because one
     * review holds at most `MAX_PLAN_TARGETS` targets (SPEC §4.3/§9). It renders where the refused
     * click happened, so a silently-ignored checkbox never looks broken.
     */
    function renderSelectionCapNotice(t) {
      return h('div', {
        className: 'dsh-cleanup-notice dsh-cleanup-notice-warn dsh-cleanup-selection-cap',
        role: 'status',
        'aria-live': 'polite',
      },
        h('span', { className: 'dsh-cleanup-notice-mark', 'aria-hidden': 'true' }, '!'),
        h('span', null, t('selection.capNotice')),
      )
    }

    // ------------------------------------------------------------ review body

    /**
     * Review-row title: plan title → catalog displayTitle (sessions) → path/cwd
     * basename → short id. Mirrors the settings page and the sidebar labels.
     */
    function planItemTitle(t, item, catalog) {
      const isWorkspace = item.kind === 'workspace-dir'
      if (typeof item.title === 'string' && item.title !== '') return item.title
      if (isWorkspace) {
        const workspaceBase = baseName(item.path)
        return workspaceBase !== '' ? workspaceBase : t('dialog.items.workspace')
      }
      const fromCatalog = catalogDisplayTitle(catalog, item.id)
      if (fromCatalog !== null) return fromCatalog
      const entry = catalogEntry(catalog, item.id)
      const cwd = entry && typeof entry.cwd === 'string' ? entry.cwd : ''
      const cwdBase = baseName(cwd)
      if (cwdBase !== '') return cwdBase
      const short = shortId(item.id)
      return short !== '' ? short : t('dialog.items.session')
    }

    function renderPlanItem(t, item, catalog) {
      const isWorkspace = item.kind === 'workspace-dir'
      const badgeText = isWorkspace
        ? t('dialog.items.workspace')
        : (item.isDescendant === true ? t('dialog.items.subagent') : t('dialog.items.session'))
      const title = planItemTitle(t, item, catalog)
      const bytes = typeof item.bytes === 'number' && isFinite(item.bytes) ? item.bytes : 0
      const sizeText = (item.truncated === true ? '≥ ' : '') + formatBytes(bytes)
      const files = plural(t, 'count.file', item.files)
      const dirs = plural(t, 'count.dir', item.dirs)
      const meta = isWorkspace
        ? t('dialog.item.meta', { size: sizeText, files: files, dirs: dirs })
        : t('dialog.item.metaFiles', { size: sizeText, files: files })
      const path = typeof item.path === 'string' ? item.path : ''
      return h('div', { className: 'dsh-cleanup-item', key: String(item.kind) + ':' + String(item.id) },
        h('div', { className: 'dsh-cleanup-item-main' },
          h('div', { className: 'dsh-cleanup-item-head' },
            h(Badge, { tone: isWorkspace ? 'brand' : 'idle' }, badgeText),
            h('span', { className: 'dsh-cleanup-item-title', title: title }, title),
          ),
          path !== '' ? h('div', { className: 'dsh-cleanup-path', title: path }, middleEllipsis(path, 72)) : null,
          h('div', { className: 'dsh-cleanup-item-meta', title: item.truncated === true ? t('dialog.items.truncated') : undefined }, meta),
        ),
      )
    }

    /**
     * Assign every plan item to the reviewed row it belongs to (SPEC §9): a Session target owns the
     * plan item of the same id plus every subagent descendant reachable through `parentSessionId`;
     * a workspace target owns its directory item plus the Sessions swept in by the folder predicate
     * (§4.3 `includeSessions`). Anything unclaimed is listed last instead of disappearing.
     */
    function groupPlanItems(items, targets) {
      const workspaceItems = []
      const sessionItems = []
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]
        if (item.kind === 'workspace-dir') workspaceItems.push(item)
        else if (item.kind === 'session') sessionItems.push(item)
      }
      const sessionById = Object.create(null)
      for (let i = 0; i < sessionItems.length; i += 1) sessionById[sessionItems[i].id] = sessionItems[i]
      const groups = []
      const sessionGroups = Object.create(null)
      const workspaceGroups = Object.create(null)
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i]
        const group = { target: target, main: null, children: [], swept: [] }
        if (target.kind === 'workspace') {
          for (let j = 0; j < workspaceItems.length; j += 1) {
            if (workspaceItems[j].id === target.id) { group.main = workspaceItems[j]; break }
          }
          workspaceGroups[target.id] = group
        } else {
          group.main = sessionById[target.id] || null
          sessionGroups[target.id] = group
        }
        groups.push(group)
      }
      const leftovers = []
      for (let i = 0; i < sessionItems.length; i += 1) {
        const item = sessionItems[i]
        if (sessionGroups[item.id] !== undefined) continue
        // Walk up the parent chain: a subagent Session belongs to the nearest reviewed ancestor.
        let owner = null
        let cursor = item
        const seen = Object.create(null)
        while (owner === null) {
          const parentId = typeof cursor.parentSessionId === 'string' ? cursor.parentSessionId : ''
          if (parentId === '') break
          if (sessionGroups[parentId] !== undefined) { owner = sessionGroups[parentId]; break }
          if (seen[parentId] === true) break
          seen[parentId] = true
          cursor = sessionById[parentId]
          if (cursor === undefined) break
        }
        if (owner !== null) { owner.children.push(item); continue }
        const workspaceId = typeof item.workspaceId === 'string' ? item.workspaceId : ''
        if (workspaceId !== '' && workspaceGroups[workspaceId] !== undefined) {
          workspaceGroups[workspaceId].swept.push(item)
          continue
        }
        leftovers.push(item)
      }
      return { groups: groups, leftovers: leftovers }
    }

    /** One reviewed row: checkbox, badge, title, path and size (or "not selected"). */
    function renderTargetRow(context) {
      const t = context.t
      const group = context.group
      const item = group.main
      const isWorkspace = group.target.kind === 'workspace'
      let title
      if (item !== null) title = planItemTitle(t, item, context.catalog)
      else if (typeof group.target.title === 'string' && group.target.title !== '') title = group.target.title
      else if (typeof group.target.path === 'string' && group.target.path !== '') title = baseName(group.target.path)
      else title = shortId(group.target.id)
      const bytes = item && typeof item.bytes === 'number' && isFinite(item.bytes) ? item.bytes : 0
      const sizeText = (item && item.truncated === true ? '≥ ' : '') + formatBytes(bytes)
      const files = plural(t, 'count.file', item ? item.files : 0)
      const dirs = plural(t, 'count.dir', item ? item.dirs : 0)
      const meta = item === null
        ? t(context.pending === true ? 'dialog.select.pending' : 'dialog.select.excluded')
        : (isWorkspace
          ? t('dialog.item.meta', { size: sizeText, files: files, dirs: dirs })
          : t('dialog.item.metaFiles', { size: sizeText, files: files }))
      const path = item && typeof item.path === 'string' && item.path !== ''
        ? item.path
        : (typeof group.target.path === 'string' ? group.target.path : '')
      return h('label', {
        className: 'dsh-cleanup-target' + (context.checked ? '' : ' dsh-cleanup-target-off'),
        key: 'row:' + targetKey(group.target),
      },
        context.selectable
          ? h('input', {
            type: 'checkbox',
            className: 'dsh-cleanup-target-check',
            checked: context.checked,
            disabled: context.disabled,
            onChange: function (event) { context.onToggle(targetKey(group.target), event.target.checked) },
          })
          : h('span', { className: 'dsh-cleanup-target-mark', 'aria-hidden': 'true' }, '·'),
        h('div', { className: 'dsh-cleanup-item-main' },
          h('div', { className: 'dsh-cleanup-item-head' },
            h(Badge, { tone: isWorkspace ? 'brand' : 'idle' }, isWorkspace ? t('dialog.items.workspace') : t('dialog.items.session')),
            h('span', { className: 'dsh-cleanup-item-title', title: title }, title),
          ),
          path !== '' ? h('div', { className: 'dsh-cleanup-path', title: path }, middleEllipsis(path, 72)) : null,
          h('div', { className: 'dsh-cleanup-item-meta' }, meta),
        ),
      )
    }

    /**
     * One node of the review family tree (SPEC §9 "The family tree (0.6.0)"): a checkbox, a
     * `子代理`/`派生` badge, the title and the item size, indented one step per level. `aria-checked`
     * carries the tri-state (a partially selected subtree renders `mixed`).
     */
    function renderTreeRow(context) {
      const t = context.t
      const item = context.item
      const title = planItemTitle(t, item, context.catalog)
      const bytes = typeof item.bytes === 'number' && isFinite(item.bytes) ? item.bytes : 0
      const sizeText = (item.truncated === true ? '≥ ' : '') + formatBytes(bytes)
      const checked = context.checked === true
      const mixed = context.mixed === true
      const badge = context.depth <= 1 ? t('dialog.tree.badge.child') : t('dialog.tree.badge.derived')
      return h('label', {
        className: 'dsh-cleanup-tree-node',
        key: 'node:' + String(item.id),
        'data-depth': context.depth,
        style: { paddingLeft: ((Math.max(1, context.depth) - 1) * 14) + 'px' },
      },
        h('input', {
          type: 'checkbox',
          className: 'dsh-cleanup-tree-check',
          checked: checked,
          'aria-checked': mixed ? 'mixed' : (checked ? 'true' : 'false'),
          // Native checkboxes cannot express the third state through `checked`; the DOM property
          // makes the visual state match `aria-checked="mixed"` (SPEC §9 tree).
          ref: function (node) { if (node) { try { node.indeterminate = mixed } catch (error) { /* best effort */ } } },
          disabled: context.disabled,
          'aria-label': t('dialog.tree.label', { count: formatNumber(context.familySize) }) + ': ' + title,
          onChange: function (event) { context.onToggleNode(item.id, event.target.checked) },
        }),
        h(Badge, { tone: 'idle' }, badge),
        h('span', { className: 'dsh-cleanup-item-title', title: title }, title),
        h('span', { className: 'dsh-cleanup-tree-meta' }, sizeText),
      )
    }

    /**
     * Collapsible list of the items that ride along with one reviewed row (SPEC §9). A Session
     * with known subagent logs expands into the depth-first family tree; a workspace folder sweep
     * keeps the flat list (its Sessions are swept by predicate, so they are not tree nodes).
     */
    function renderTargetChildren(context) {
      const t = context.t
      const items = context.items
      const treeRows = Array.isArray(context.treeRows) ? context.treeRows : []
      if (items.length === 0 && treeRows.length === 0) return null
      const count = treeRows.length > 0 ? treeRows.length : items.length
      let expandedContent = null
      if (context.expanded) {
        if (treeRows.length > 0) {
          const rootChecked = context.rootChecked !== false
          const summary = context.treeSummary || { checked: 0, total: treeRows.length }
          expandedContent = h('div', {
            className: 'dsh-cleanup-tree',
            role: 'group',
            'aria-label': t('dialog.tree.label', { count: formatNumber(treeRows.length) }),
          },
            h('div', { className: 'dsh-cleanup-tree-summary' },
              plural(t, 'dialog.tree.selected', summary.total, {
                checked: formatNumber(rootChecked ? summary.checked : 0),
                total: formatNumber(summary.total),
              })),
            rootChecked
              ? null
              : h('div', { className: 'dsh-cleanup-tree-note dsh-cleanup-muted', role: 'note' }, t('dialog.tree.rootOff')),
            treeRows.map(function (row) {
              const nodeId = row.item && typeof row.item.id === 'string' ? row.item.id : ''
              return renderTreeRow({
                t: t,
                catalog: context.catalog,
                item: row.item,
                depth: row.depth,
                familySize: treeRows.length,
                checked: rootChecked && context.nodeChecked(nodeId) === true,
                mixed: rootChecked && context.nodeMixed(nodeId) === true,
                disabled: context.selectionDisabled === true || rootChecked === false,
                onToggleNode: context.onToggleNode,
              })
            }),
          )
        } else {
          expandedContent = items.map(function (item) { return renderPlanItem(t, item, context.catalog) })
        }
      }
      return h('div', { className: 'dsh-cleanup-target-children' },
        h('button', {
          type: 'button',
          className: 'dsh-cleanup-target-more',
          'aria-expanded': context.expanded ? 'true' : 'false',
          'aria-controls': context.listId,
          disabled: context.disabled,
          onClick: context.onToggleExpanded,
        },
          (context.expanded ? t('dialog.groups.hide') : t('dialog.groups.show'))
            + ' · '
            + (context.treeRows
              ? plural(t, 'dialog.groups.descendants', count)
              : plural(t, context.summaryKey, count)),
        ),
        h('div', { id: context.listId, className: 'dsh-cleanup-target-child-list' }, expandedContent),
      )
    }

    function renderModeOption(t, options) {
      const mode = options.mode
      const active = options.active
      const blocked = options.blocked
      const disabled = options.disabled
      return h('label', {
        key: mode,
        className: 'dsh-cleanup-mode'
          + (active ? ' dsh-cleanup-mode-active' : '')
          + (blocked ? ' dsh-cleanup-mode-disabled' : ''),
      },
        h('input', {
          className: 'dsh-cleanup-sr',
          type: 'radio',
          name: options.groupName,
          value: mode,
          checked: active,
          disabled: disabled || blocked,
          onChange: function () { options.onChange(mode) },
        }),
        h('span', { className: 'dsh-cleanup-mode-card' },
          h('span', { className: 'dsh-cleanup-radio', 'aria-hidden': 'true' }),
          h('span', { className: 'dsh-cleanup-mode-text' },
            h('span', { className: 'dsh-cleanup-mode-label' }, options.label),
            options.note ? h('span', { className: 'dsh-cleanup-mode-note' }, options.note) : null,
          ),
        ),
      )
    }

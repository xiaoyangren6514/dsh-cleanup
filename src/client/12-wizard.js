    /**
     * Inline cleanup wizard for the Sessions tab (SPEC §4.9/§10).
     *
     * It only previews candidates and hands the chosen ids to the ordinary plan flow;
     * the review dialog remains the sole confirmation. Filters are debounced in the
     * page store (300 ms, abortable, deduped), the request is capped at
     * WIZARD_PREVIEW_LIMIT candidates, and a plan holds at most WIZARD_TARGET_MAX
     * targets. Escape closes this panel only (the surrounding settings modal stays).
     */
    function SessionWizardPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const inventory = props.inventory
      const catalog = props.catalog
      const onDelete = props.onDelete
      const panelRef = props.panelRef
      const id = props.id

      const filters = state.wizardFilters || defaultWizardFilters()
      const preview = state.wizardPreview || initialWizardPreview()
      const fieldErrors = preview.fieldErrors && typeof preview.fieldErrors === 'object' ? preview.fieldErrors : {}
      const candidates = Array.isArray(preview.candidates) ? preview.candidates : []
      const selected = Array.isArray(state.wizardSelected) ? state.wizardSelected : []
      const selectedSet = {}
      for (let i = 0; i < selected.length; i += 1) selectedSet[selected[i]] = true
      const notice = state.wizardNotice
      const workspaces = inventory && Array.isArray(inventory.workspaces) ? inventory.workspaces : []
      const total = typeof preview.total === 'number' ? preview.total : candidates.length
      const totals = preview.totals && typeof preview.totals === 'object' ? preview.totals : { count: 0, bytes: 0 }
      const deletableRows = candidates.filter(function (row) { return row && row.deletable === true })
      const selectAllCap = Math.min(WIZARD_TARGET_MAX, deletableRows.length)
      const allDeletableSelected = selected.length > 0 && selected.length >= selectAllCap
      const truncated = preview.truncated === true
      const pageOffset = typeof preview.offset === 'number' && preview.offset >= 0
        ? preview.offset
        : (typeof state.wizardOffset === 'number' && state.wizardOffset > 0 ? state.wizardOffset : 0)
      const nextOffset = typeof preview.nextOffset === 'number' && preview.nextOffset > pageOffset ? preview.nextOffset : null
      const unknownSizeCount = typeof totals.unknownSizeCount === 'number' && totals.unknownSizeCount > 0 ? totals.unknownSizeCount : 0
      const bytesComplete = totals.bytesComplete !== false
      const activity = preview.activity && typeof preview.activity === 'object' ? preview.activity : null
      const incompleteMatches = preview.totalComplete === false || activity?.truncated === true
      const activityFilterOn = (preview.filters && typeof preview.filters === 'object' && Number(preview.filters.inactiveForDays) > 0) ||
        Number(filters.inactiveForDays) > 0
      // An older Host has no offset/nextOffset, so a truncated reply is still a real cut; a 0.6.5
      // Host paginates and the pager, not the truncation note, explains the cut.
      const truncatedWithoutPager = truncated && nextOffset === null
      const lowerBoundTotal = preview.status === 'ready' && (
        bytesComplete === false ||
        unknownSizeCount > 0 ||
        truncatedWithoutPager ||
        candidates.some(function (row) { return row && row.sizeBytes === null })
      )
      const readyEmpty = preview.status === 'ready' && candidates.length === 0
      const previewError = preview.status === 'error' ? preview.error : null

      // Escape closes the wizard without dismissing the settings modal around it.
      useEffect(function () {
        if (typeof document === 'undefined') return undefined
        // 0.7.0 (P2-6): a review dialog opened from this wizard owns Escape. Its overlay is the
        // durable indicator (the dialog store lives in the controller, not in these props), so do
        // not consume the event while one is on screen; the dialog's own listener closes only it
        // and the wizard keeps its filters, selection and focus.
        function reviewDialogOpen() {
          try {
            return typeof document.querySelector === 'function'
              && document.querySelector('.dsh-cleanup-overlay') !== null
          } catch (error) {
            return false
          }
        }
        function handleEscape(event) {
          if (event.defaultPrevented || event.key !== 'Escape') return
          // A held Escape must not close the dialog and then, on the repeat, also close the wizard
          // underneath it (the overlay is gone by then).
          if (event.repeat === true) return
          if (reviewDialogOpen()) return
          event.preventDefault()
          event.stopPropagation()
          store.closeWizard()
        }
        document.addEventListener('keydown', handleEscape, true)
        return function () { document.removeEventListener('keydown', handleEscape, true) }
      }, [store])

      const olderId = id + '-older'
      const inactiveId = id + '-inactive'
      const archivedId = id + '-archived'
      const minBytesId = id + '-min-bytes'
      const workspaceId = id + '-workspace'
      const originId = id + '-origin'
      const sortId = id + '-sort'
      const requireId = id + '-require'
      const excludePinnedId = id + '-exclude-pinned'
      const allId = id + '-select-all'
      const blockersId = function (index) { return id + '-row-' + index + '-blockers' }
      const errorId = function (base) { return base + '-error' }

      function filterNumberRow(baseId, field, labelKey, hintKey, min, max, step) {
        const error = fieldErrors[field] || null
        const label = t(labelKey)
        return h('div', { className: 'dsh-cleanup-wizard-field', key: field },
          h('label', { className: 'dsh-cleanup-wizard-field-label', htmlFor: baseId }, label),
          h('input', {
            id: baseId,
            className: 'dsh-cleanup-input dsh-cleanup-input-sm',
            type: 'number',
            inputMode: 'numeric',
            min: min,
            max: max,
            step: step === undefined ? 1 : step,
            value: typeof filters[field] === 'string' ? filters[field] : String(filters[field] === undefined ? '' : filters[field]),
            'aria-invalid': error ? 'true' : undefined,
            'aria-describedby': error ? errorId(baseId) : undefined,
            onChange: function (event) { store.setWizardFilter(field, event.target.value) },
          }),
          hintKey ? h('div', { className: 'dsh-cleanup-wizard-hint' }, t(hintKey)) : null,
          error ? h('div', { className: 'dsh-cleanup-field-error', id: errorId(baseId), role: 'alert' }, error) : null,
        )
      }

      function filterSelectRow(baseId, field, labelKey, value, options) {
        return h('div', { className: 'dsh-cleanup-wizard-field', key: field },
          h('label', { className: 'dsh-cleanup-wizard-field-label', htmlFor: baseId }, t(labelKey)),
          h('select', {
            id: baseId,
            className: 'dsh-cleanup-select',
            value: value,
            onChange: function (event) { store.setWizardFilter(field, event.target.value) },
          }, options.map(function (option) {
            const label = typeof option.label === 'string' && option.label !== '' ? option.label : t(option.labelKey)
            return h('option', { key: option.value, value: option.value }, label)
          })),
        )
      }

      const statusChildren = []
      if (preview.status === 'idle') statusChildren.push(t('sessions.wizard.idle'))
      else if (preview.status === 'loading') statusChildren.push(t('sessions.wizard.loading'))
      else if (preview.status === 'error') statusChildren.push(t('sessions.wizard.error'))
      else if (incompleteMatches) statusChildren.push(t('sessions.wizard.activityTruncated'))
      else if (readyEmpty) statusChildren.push(t('sessions.wizard.empty'))
      else statusChildren.push(plural(t, 'sessions.wizard.announce', total, { size: formatBytes(totals.bytes) }))

      const resultHeader = preview.status === 'ready' && (readyEmpty !== true || activity?.unknown > 0 || incompleteMatches)
        ? h('div', { className: 'dsh-cleanup-wizard-result-head' },
          h('span', { className: 'dsh-cleanup-wizard-summary' }, incompleteMatches
            ? t('sessions.wizard.partialSummary', { count: formatNumber(total), size: '≥ ' + formatBytes(totals.bytes) })
            : plural(t, 'sessions.wizard.summary', total, { size: formatBytes(totals.bytes) })),
          truncatedWithoutPager
            ? h('span', { className: 'dsh-cleanup-wizard-warn' }, t('sessions.wizard.truncated', { limit: formatNumber(WIZARD_PREVIEW_LIMIT) }))
            : null,
          lowerBoundTotal
            ? h('span', { className: 'dsh-cleanup-muted' },
              unknownSizeCount > 0
                ? plural(t, 'sessions.wizard.unknownSizes', unknownSizeCount)
                : t('sessions.wizard.lowerBound'))
            : null,
          activityFilterOn && activity && activity.unknown > 0
            ? h('span', { className: 'dsh-cleanup-wizard-warn' }, plural(t, 'sessions.wizard.activityUnknown', activity.unknown))
            : null,
           activityFilterOn && incompleteMatches
            ? h('span', { className: 'dsh-cleanup-wizard-warn' }, t('sessions.wizard.activityTruncated'))
            : null,
        )
        : null

      const capWarning = total > WIZARD_TARGET_MAX
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn', role: 'status' },
          h('span', { className: 'dsh-cleanup-banner-text' }, plural(t, 'sessions.wizard.capWarning', total, {
            max: formatNumber(WIZARD_TARGET_MAX),
          })))
        : null

      const results = preview.status === 'ready'
        ? h('div', { className: 'dsh-cleanup-wizard-results', key: 'results' },
          resultHeader,
          capWarning,
          h('div', { className: 'dsh-cleanup-wizard-selectbar' },
            h('label', { className: 'dsh-cleanup-wizard-selectall', htmlFor: allId },
              h('input', {
                id: allId,
                className: 'dsh-cleanup-check',
                type: 'checkbox',
                checked: allDeletableSelected,
                disabled: selectAllCap === 0,
                onChange: function () {
                  if (!allDeletableSelected) store.selectAllWizardCandidates()
                  else store.clearWizardSelection()
                },
              }),
              h('span', null, t('sessions.wizard.selectAll', { max: formatNumber(WIZARD_TARGET_MAX) })),
            ),
            h('span', { className: 'dsh-cleanup-muted' }, plural(t, 'sessions.wizard.selectedCount', selected.length)),
          ),
          h('div', { className: 'dsh-cleanup-wizard-list', role: 'list' },
            candidates.map(function (candidate, index) {
              const title = resolveSessionLabel(t, catalog, { id: candidate.id, cwd: candidate.cwd })
              const blocked = candidate.deletable !== true
              const blockerText = candidate.blockerCodes.map(function (code) { return sessionCodeLabel(t, code) }).join('; ')
              const age = sessionAgeDays(candidate.createdAt)
              const activityAge = candidate.activityAt === null ? null : sessionAgeDays(candidate.activityAt)
              return h('div', {
                className: 'dsh-cleanup-wizard-row' + (blocked ? ' dsh-cleanup-wizard-row-blocked' : ''),
                key: candidate.id,
                role: 'listitem',
              },
                h('input', {
                  className: 'dsh-cleanup-check',
                  type: 'checkbox',
                  checked: selectedSet[candidate.id] === true,
                  disabled: blocked,
                  title: blocked && blockerText !== '' ? blockerText : undefined,
                  'aria-label': t('a11y.rowAction', { action: t('page.select'), title: title }),
                  'aria-describedby': blocked && blockerText !== '' ? blockersId(index) : undefined,
                  onChange: function () { store.toggleWizardCandidate(candidate.id) },
                }),
                h('div', { className: 'dsh-cleanup-wizard-row-main' },
                  h('div', { className: 'dsh-cleanup-item-head' },
                    // The row title is the Session label the sidebar shows (SPEC §10); the raw id stays
                    // available on hover and in the checkbox's accessible name.
                    h('span', { className: 'dsh-cleanup-item-title', title: candidate.id }, middleEllipsis(title, 46)),
                    candidate.archived === true ? h(Badge, { tone: 'idle' }, t('badge.archived')) : null,
                    candidate.pinned === true ? h(Badge, { tone: 'idle' }, t('sessions.wizard.badge.pinned')) : null,
                    candidate.origin === 'subagent' ? h(Badge, { tone: 'idle' }, t('badge.subagent')) : null,
                    candidate.live === true ? h(Badge, { tone: 'brand' }, t('badge.live')) : null,
                    blocked ? h(Badge, { tone: 'error' }, t('badge.notDeletable')) : null,
                  ),
                  h('div', { className: 'dsh-cleanup-item-meta' },
                    h('span', { key: 'workspace', title: candidate.workspaceId || '' }, workspaceLabelFor(inventory, candidate.workspaceId, t)),
                    h(Sep, { key: 'sep-age' }),
                    // With a real write time, label creation explicitly so the two ages cannot be
                    // confused; without one, the old single-age copy is unchanged.
                    h('span', { key: 'age' }, plural(t, activityAge === null ? 'sessions.wizard.age' : 'sessions.wizard.createdAge', age, { days: formatNumber(age) })),
                    activityAge === null ? null : h(Sep, { key: 'sep-activity' }),
                    activityAge === null
                      ? null
                      : h('span', {
                        key: 'activity',
                        className: 'dsh-cleanup-wizard-activity',
                        title: candidate.activitySource ? t('sessions.wizard.activitySource', { source: candidate.activitySource }) : undefined,
                      }, plural(t, 'sessions.wizard.activityAge', activityAge, { days: formatNumber(activityAge) })),
                    h(Sep, { key: 'sep-size' }),
                    candidate.sizeBytes === null
                      ? h('span', { key: 'size' }, t('measure.unmeasured'))
                      : h('span', { className: 'dsh-cleanup-size', key: 'size' }, formatBytes(candidate.sizeBytes)),
                  ),
                  blocked && blockerText !== ''
                    ? h('div', { className: 'dsh-cleanup-wizard-blockers', id: blockersId(index) }, blockerText)
                    : null,
                ),
              )
            }),
          ),
          h('div', { className: 'dsh-cleanup-wizard-pager' },
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              disabled: pageOffset <= 0,
              onClick: function () { store.setWizardPage(Math.max(0, pageOffset - WIZARD_PREVIEW_LIMIT)) },
            }, t('sessions.wizard.prevPage')),
            h('span', { className: 'dsh-cleanup-muted' }, t('sessions.wizard.pageRange', {
              from: formatNumber(pageOffset + 1),
              to: formatNumber(pageOffset + candidates.length),
              total: formatNumber(total),
            })),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              disabled: nextOffset === null,
              onClick: function () { if (nextOffset !== null) store.setWizardPage(nextOffset) },
            }, t('sessions.wizard.nextPage')),
          ),
        )
        : null

      const errorBanner = previewError
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert', key: 'error' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, previewError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.retryWizardPreview() },
          }, t('action.retry')))
        : null

      return h('div', {
        className: 'dsh-cleanup-wizard',
        id: id,
        ref: panelRef,
        tabIndex: -1,
        role: 'group',
        'aria-label': t('sessions.wizard.title'),
        'data-dsh-cleanup-wizard': '',
      },
        h('div', { className: 'dsh-cleanup-wizard-head' },
          h('h3', { className: 'dsh-cleanup-wizard-title' }, t('sessions.wizard.title')),
        ),
        h('div', { className: 'dsh-cleanup-muted' }, t('sessions.wizard.scope')),
        h('fieldset', { className: 'dsh-cleanup-wizard-filters' },
          h('legend', { className: 'dsh-cleanup-wizard-legend' }, t('sessions.wizard.legend')),
          h('div', { className: 'dsh-cleanup-wizard-quick', role: 'group', 'aria-label': t('sessions.wizard.quick') },
            h('span', { className: 'dsh-cleanup-wizard-quick-label' }, t('sessions.wizard.quick')),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              onClick: function () { store.applyWizardQuickRule('archivedInactive') },
            }, t('sessions.wizard.quick.archivedInactive')),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              onClick: function () { store.applyWizardQuickRule('largeUnpinned') },
            }, t('sessions.wizard.quick.largeUnpinned')),
          ),
          filterNumberRow(olderId, 'olderThanDays', 'sessions.wizard.olderThanDays', 'sessions.wizard.olderThanDaysHint', 0, WIZARD_MAX_OLDER_DAYS, 1),
          filterNumberRow(inactiveId, 'inactiveForDays', 'sessions.wizard.inactiveForDays', 'sessions.wizard.inactiveForDaysHint', 0, WIZARD_MAX_OLDER_DAYS, 1),
          filterSelectRow(archivedId, 'archived', 'sessions.wizard.archived', filters.archived === 'only' || filters.archived === 'exclude' ? filters.archived : 'all', [
            { value: 'all', labelKey: 'sessions.wizard.archived.all' },
            { value: 'only', labelKey: 'sessions.wizard.archived.only' },
            { value: 'exclude', labelKey: 'sessions.wizard.archived.exclude' },
          ]),
          filterNumberRow(minBytesId, 'minBytesMb', 'sessions.wizard.minBytes', 'sessions.wizard.minBytesHint', 0, Math.floor(WIZARD_MAX_MIN_BYTES / BYTES_PER_MB), 1),
          filterSelectRow(workspaceId, 'workspaceId', 'sessions.wizard.workspace', typeof filters.workspaceId === 'string' ? filters.workspaceId : '',
            [{ value: '', labelKey: 'sessions.wizard.workspace.any' }].concat(workspaces.map(function (row) {
              const title = typeof row.title === 'string' && row.title !== '' ? row.title : baseName(row.path)
              return { value: row.id, label: title !== '' ? title : t('sessions.wizard.workspaceUnknown') }
            }))),
          filterSelectRow(originId, 'origin', 'sessions.wizard.origin', filters.origin === 'root' || filters.origin === 'subagent' ? filters.origin : 'all', [
            { value: 'all', labelKey: 'sessions.wizard.origin.all' },
            { value: 'root', labelKey: 'sessions.wizard.origin.root' },
            { value: 'subagent', labelKey: 'sessions.wizard.origin.subagent' },
          ]),
          h('label', { className: 'dsh-cleanup-wizard-toggle', htmlFor: requireId },
            h('input', {
              id: requireId,
              className: 'dsh-cleanup-check',
              type: 'checkbox',
              checked: filters.requireDeletable === true,
              onChange: function (event) { store.setWizardFilter('requireDeletable', event.target.checked) },
            }),
            h('span', null, t('sessions.wizard.requireDeletable')),
          ),
          h('label', { className: 'dsh-cleanup-wizard-toggle', htmlFor: excludePinnedId },
            h('input', {
              id: excludePinnedId,
              className: 'dsh-cleanup-check',
              type: 'checkbox',
              checked: filters.excludePinned === true,
              onChange: function (event) { store.setWizardFilter('excludePinned', event.target.checked) },
            }),
            h('span', null, t('sessions.wizard.excludePinned')),
          ),
          h('div', { className: 'dsh-cleanup-wizard-field', key: 'sort' },
            h('label', { className: 'dsh-cleanup-wizard-field-label', htmlFor: sortId }, t('sessions.wizard.sort')),
            h('select', {
              id: sortId,
              className: 'dsh-cleanup-select',
              value: state.wizardSort === 'largest' ? 'largest' : 'oldest',
              onChange: function (event) { store.setWizardSort(event.target.value) },
            },
              h('option', { value: 'oldest' }, t('sessions.wizard.sort.oldest')),
              h('option', { value: 'largest' }, t('sessions.wizard.sort.largest')),
            ),
          ),
        ),
        h('div', { className: 'dsh-cleanup-wizard-capnote' }, t('sessions.wizard.capNote', {
          limit: formatNumber(WIZARD_PREVIEW_LIMIT),
          max: formatNumber(WIZARD_TARGET_MAX),
        })),
        h('div', {
          className: 'dsh-cleanup-sr',
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'true',
          key: 'status-' + (preview.status || 'idle') + '-' + String(total),
        }, statusChildren),
        notice && notice.kind === 'cap'
          ? h('div', {
            className: 'dsh-cleanup-sr',
            role: 'status',
            'aria-live': 'polite',
            key: 'notice-cap-' + String(notice.seq),
          }, t('sessions.wizard.selectCap', { max: formatNumber(WIZARD_TARGET_MAX) }))
          : null,
        errorBanner,
        results,
        h('div', { className: 'dsh-cleanup-wizard-footer' },
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger',
            disabled: selected.length === 0,
            onClick: function () {
              const targets = store.wizardTargets()
              if (targets.length > 0) onDelete(targets)
            },
          }, plural(t, 'sessions.wizard.review', selected.length)),
        ),
      )
    }

    /**
     * Fourth storage tab: cleanup settings form (P1 item 1) plus the audit section
     * (item 4). Values are edited as an independent draft; only changed fields are sent,
     * client-side bounds mirror SPEC §4.8, and a Host field error lands on its control.
     */
    function SettingsPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const catalog = props.catalog
      const ids = useId()
      const settings = state.settings || null
      const form = state.settingsForm || null
      const fieldErrors = state.settingsFieldErrors && typeof state.settingsFieldErrors === 'object' ? state.settingsFieldErrors : {}
      const busy = state.settingsSaving === true
      const defaults = state.settingsDefaults && typeof state.settingsDefaults === 'object'
        ? state.settingsDefaults
        : null
      const hasDefaults = defaults !== null && Object.keys(defaults).length > 0
      const inventory = state.inventory
      const audit = inventory && inventory.audit ? inventory.audit : null
      const workspaceLabels = deferredWorkspaceLabels(inventory)

      if (!settings || !form) {
        if (state.settingsError && state.settingsErrorSource !== 'save') {
          return h('div', { className: 'dsh-cleanup-panel' },
            renderErrorBlock(t, state.settingsError, function () { store.retrySettings() }))
        }
        if (state.inventoryError && state.settingsError === null) {
          return h('div', { className: 'dsh-cleanup-panel' },
            renderErrorBlock(t, state.inventoryError, function () { store.loadInventory() }))
        }
        return h('div', { className: 'dsh-cleanup-panel', 'aria-busy': 'true' },
          h('div', { className: 'dsh-cleanup-sr' }, t('page.loading')),
          h(Skeleton, { lines: 4 }),
        )
      }

      let dirty = false
      // Settings draft vs. saved values; an invalid draft is dirty too, so Save stays available to
      // surface the field error and a background load cannot replace it (0.7.0, P2-6).
      try { dirty = settingsFormHasChanges(t, form, settings) } catch (error) { dirty = false }

      function fieldInputId(field) {
        return ids + '-field-' + field
      }

      function numberRow(field) {
        const bounds = settingsFieldBoundsForDisplay(field) || { min: 0 }
        return h(SettingsNumberRow, {
          key: field,
          t: t,
          field: field,
          inputId: fieldInputId(field),
          value: typeof form[field] === 'string' ? form[field] : String(form[field] === undefined ? '' : form[field]),
          min: bounds.min,
          max: bounds.max,
          step: 1,
          disabled: busy,
          error: fieldErrors[field] || null,
          onChange: function (value) { store.setSettingsField(field, value) },
        })
      }

      function toggleRow(field) {
        return h(SettingsToggleRow, {
          key: field,
          t: t,
          field: field,
          inputId: fieldInputId(field),
          checked: form[field] === true,
          disabled: busy,
          onChange: function (value) { store.setSettingsBoolean(field, value) },
        })
      }

      const statusChildren = []
      const status = state.settingsStatus
      if (status && status.kind === 'saved') {
        const statusText = status.persisted === false
          ? t('settings.savedVolatile')
          : t('settings.saved')
        statusChildren.push(h('span', { key: 'saved', className: status.persisted === false ? 'dsh-cleanup-status-warn' : 'dsh-cleanup-status-success' }, statusText))
        if (status.persisted === false && status.persistError && typeof status.persistError.message === 'string' && status.persistError.message !== '') {
          statusChildren.push(h('span', { key: 'detail', className: 'dsh-cleanup-muted' },
            t('settings.persistError', { message: status.persistError.message })))
        }
        if (Array.isArray(status.warnings) && status.warnings.length > 0) {
          statusChildren.push(h('span', { key: 'warnings', className: 'dsh-cleanup-muted' },
            status.warnings.map(function (warning) {
              return settingsWarningText(t, warning)
            }).filter(function (message) { return message !== '' }).join(' · ')))
        }
      } else if (status && status.kind === 'unchanged') {
        statusChildren.push(h('span', { key: 'unchanged', className: 'dsh-cleanup-muted' }, t('settings.unchanged')))
      } else if (status && status.kind === 'reset') {
        statusChildren.push(h('span', { key: 'reset', className: 'dsh-cleanup-muted' }, t('settings.resetHint')))
      } else if (state.settingsSaving === true) {
        statusChildren.push(h('span', { key: 'saving', className: 'dsh-cleanup-muted' }, t('settings.saving')))
      } else if (dirty) {
        statusChildren.push(h('span', { key: 'dirty', className: 'dsh-cleanup-muted' }, t('settings.resetHint')))
      }
      const statusLine = h('div', {
        className: 'dsh-cleanup-deferred-lastrun',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
      }, statusChildren)

      const notWritableNotice = state.settingsPersisted === false
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn', role: 'status' },
          h('span', { className: 'dsh-cleanup-banner-text' }, t('settings.notWritable')))
        : null
      const saveError = state.settingsError && state.settingsErrorSource === 'save'
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.settingsError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.retrySettings() },
          }, t('action.retry')))
        : null

      const settingsValue = settings || {}
      const trashRoot = typeof settingsValue.trashRoot === 'string' && settingsValue.trashRoot !== ''
        ? settingsValue.trashRoot
        : (inventory && typeof inventory.dshHome === 'string' ? inventory.dshHome + '/trash/dsh-cleanup' : t('common.none'))

      return h('div', { className: 'dsh-cleanup-settings' },
        statusLine,
        notWritableNotice,
        saveError,
        h('div', { className: 'dsh-cleanup-group' },
          h('div', { className: 'dsh-cleanup-section-title' }, t('settings.group.deletion')),
          toggleRow('allowPermanentDeletion'),
        ),
        h('div', { className: 'dsh-cleanup-group' },
          h('div', { className: 'dsh-cleanup-section-title' }, t('settings.group.trash')),
          numberRow('trashRetentionDays'),
          numberRow('trashMaxBytes'),
          h('div', { className: 'dsh-cleanup-setting', key: 'trashRoot' },
            h('div', { className: 'dsh-cleanup-setting-main' },
              h('span', { className: 'dsh-cleanup-setting-label' }, t('settings.field.trashRoot')),
              h('div', { className: 'dsh-cleanup-setting-hint' }, t('settings.field.trashRootHint')),
              h('div', { className: 'dsh-cleanup-path', title: trashRoot }, middleEllipsis(trashRoot, 72)),
            ),
            h('span', { className: 'dsh-cleanup-badge dsh-cleanup-badge-idle' }, t('settings.field.notEditable')),
          ),
        ),
        h('div', { className: 'dsh-cleanup-group' },
          h('div', { className: 'dsh-cleanup-section-title' }, t('settings.group.audit')),
          toggleRow('auditEnabled'),
          numberRow('auditMaxBytes'),
        ),
        h('div', { className: 'dsh-cleanup-group' },
          h('div', { className: 'dsh-cleanup-section-title' }, t('settings.group.advanced')),
          SETTINGS_ADVANCED_FIELDS.map(function (field) { return numberRow(field) }),
          toggleRow('gitSafetyCheck'),
        ),
        h('div', { className: 'dsh-cleanup-toolbar' },
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
            disabled: busy || !dirty,
            onClick: function () { store.saveSettings() },
          }, busy ? t('settings.saving') : t('settings.save')),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn',
            disabled: busy || !hasDefaults,
            onClick: function () { store.resetSettings() },
          }, t('settings.reset')),
        ),
        h(AuditSection, { t: t, audit: audit, catalog: catalog, workspaceLabels: workspaceLabels }),
      )
    }

    /**
     * One numeric settings row: label + hint on the left, validated input on the right.
     * Errors are rendered under the control and wired through aria-describedby.
     */
    function SettingsNumberRow(props) {
      const t = props.t
      const field = props.field
      const error = props.error || null
      const errorId = props.inputId + '-error'
      const hintId = props.inputId + '-hint'
      const label = settingsFieldLabel(t, field)
      const hintKey = 'settings.field.' + field + 'Hint'
      const hintText = hasKey(hintKey) ? t(hintKey) : null
      const describedBy = [hintText !== null ? hintId : null, error ? errorId : null].filter(Boolean).join(' ')
      return h('div', { className: 'dsh-cleanup-setting', key: field },
        h('div', { className: 'dsh-cleanup-setting-main' },
          h('label', { className: 'dsh-cleanup-setting-label', htmlFor: props.inputId }, label),
          hintText !== null ? h('div', { className: 'dsh-cleanup-setting-hint', id: hintId }, hintText) : null,
        ),
        h('div', { className: 'dsh-cleanup-setting-control' },
          h('input', {
            id: props.inputId,
            className: 'dsh-cleanup-input dsh-cleanup-input-sm',
            type: 'number',
            inputMode: 'numeric',
            min: props.min,
            max: props.max,
            step: props.step,
            value: props.value,
            disabled: props.disabled === true,
            'aria-invalid': error ? 'true' : undefined,
            'aria-describedby': describedBy === '' ? undefined : describedBy,
            'aria-label': label,
            onChange: function (event) { props.onChange(event.target.value) },
          }),
        ),
        error ? h('div', { className: 'dsh-cleanup-field-error', id: errorId, role: 'alert' }, error) : null,
      )
    }

    /** One boolean settings row: label + hint on the left, checkbox on the right. */
    function SettingsToggleRow(props) {
      const t = props.t
      const field = props.field
      const label = settingsFieldLabel(t, field)
      const hintKey = 'settings.field.' + field + 'Hint'
      const hintId = props.inputId + '-hint'
      const hintText = hasKey(hintKey) ? t(hintKey) : null
      return h('div', { className: 'dsh-cleanup-setting', key: field },
        h('div', { className: 'dsh-cleanup-setting-main' },
          h('span', { className: 'dsh-cleanup-setting-label', id: props.inputId + '-label' }, label),
          hintText !== null ? h('div', { className: 'dsh-cleanup-setting-hint', id: hintId }, hintText) : null,
        ),
        h('div', { className: 'dsh-cleanup-setting-control' },
          h('input', {
            id: props.inputId,
            className: 'dsh-cleanup-check',
            type: 'checkbox',
            checked: props.checked === true,
            disabled: props.disabled === true,
            'aria-labelledby': props.inputId + '-label',
            'aria-describedby': hintText !== null ? hintId : undefined,
            onChange: function (event) { props.onChange(event.target.checked) },
          }),
        ),
      )
    }

    /** «最近删除» + last-startup line from `inventory.audit` (P1 item 4). */
    function AuditSection(props) {
      const t = props.t
      const audit = props.audit
      const catalog = props.catalog
      const workspaceLabels = props.workspaceLabels
      if (!audit || typeof audit !== 'object') return null
      const startup = audit.lastStartup
      const rows = Array.isArray(audit.recent) ? audit.recent.slice(0, AUDIT_RECENT_MAX) : []
      const children = [
        h('div', { className: 'dsh-cleanup-section-title', key: 'title' }, t('audit.title')),
      ]
      // 0.6.3 H: a log that cannot be written is a silent data-loss mode; say so above the list.
      if (audit.health && audit.health.healthy === false) {
        const lastError = typeof audit.health.lastError === 'string' && audit.health.lastError !== ''
          ? audit.health.lastError.slice(0, 120)
          : t('common.none')
        children.push(h('div', {
          className: 'dsh-cleanup-banner dsh-cleanup-banner-warn',
          key: 'health',
          role: 'status',
        }, h('span', { className: 'dsh-cleanup-banner-text' }, t('audit.health.unhealthy', { error: lastError }))))
      }
      // A failed rotation does not stop appends (the log keeps growing past its ceiling), so it is
      // reported separately from a failed write instead of hiding behind `healthy: true`.
      if (audit.health && typeof audit.health.lastRotationError === 'string' && audit.health.lastRotationError !== '') {
        children.push(h('div', {
          className: 'dsh-cleanup-banner dsh-cleanup-banner-warn',
          key: 'rotation',
          role: 'status',
        }, h('span', { className: 'dsh-cleanup-banner-text' }, t('audit.health.rotation', {
          error: audit.health.lastRotationError.slice(0, 120),
        }))))
      }
      if (startup) {
        children.push(h('div', { className: 'dsh-cleanup-muted', key: 'startup' }, t('audit.lastStartup', {
          time: formatTime(startup.at) || t('common.none'),
          applied: formatNumber(startup.applied),
          skipped: formatNumber(startup.skipped),
          failed: formatNumber(startup.failed),
        })))
      }
      if (rows.length === 0) {
        children.push(h('div', { className: 'dsh-cleanup-empty', key: 'empty' }, t('audit.empty')))
      } else {
        children.push(h('ul', { className: 'dsh-cleanup-list', key: 'rows' }, rows.map(function (record, index) {
          const actionText = auditActionText(t, record.action)
          const statusText = auditStatusText(t, record.status)
          const tone = record.status === 'failed'
            ? 'error'
            : (record.status === 'skipped' ? 'warn' : (record.status === 'deleted' || record.status === 'trashed' ? 'success' : 'idle'))
          const codeText = typeof record.code === 'string' && record.code !== ''
            ? (hasKey('error.' + record.code) ? t('error.' + record.code) : record.code)
            : null
          const targetsText = auditTargetsLabel(t, catalog, workspaceLabels, record.targets, DEFERRED_TARGETS_MAX)
          const metaChildren = [
            h('span', { key: 'time' }, formatTime(record.at) || t('common.none')),
            h(Sep, { key: 'sep-source' }),
            h('span', { key: 'source' }, t(record.source === 'startup' ? 'audit.source.startup' : 'audit.source.immediate')),
          ]
          if (record.mode) {
            metaChildren.push(h(Sep, { key: 'sep-mode' }))
            metaChildren.push(h('span', { key: 'mode' }, deferredModeText(t, record.mode)))
          }
          if (record.bytes > 0) {
            metaChildren.push(h(Sep, { key: 'sep-bytes' }))
            metaChildren.push(h('span', { className: 'dsh-cleanup-size', key: 'bytes' }, formatBytes(record.bytes)))
          }
          if (targetsText !== '') {
            metaChildren.push(h(Sep, { key: 'sep-targets' }))
            metaChildren.push(h('span', { key: 'targets', title: targetsText }, middleEllipsis(targetsText, 80)))
          }
          // 0.6.3 A1/H: per-item outcomes make a partial delete visible in the recent list.
          if (Array.isArray(record.items) && record.items.length > 0) {
            let itemFailures = 0
            for (let i = 0; i < record.items.length; i += 1) {
              if (record.items[i].status === 'failed') itemFailures += 1
            }
            metaChildren.push(h(Sep, { key: 'sep-items' }))
            // 0.6.5: a capped item list shows "N of M" instead of claiming only N items ran.
            const itemsTotal = typeof record.itemsTotal === 'number' && record.itemsTotal > record.items.length ? record.itemsTotal : null
            if (itemsTotal !== null && typeof record.itemsFailedTotal === 'number') itemFailures = record.itemsFailedTotal
            metaChildren.push(h('span', { key: 'items' }, itemsTotal === null
              ? t('audit.items', { count: formatNumber(record.items.length), failed: formatNumber(itemFailures) })
              : t('audit.items_partial', { shown: formatNumber(record.items.length), total: formatNumber(itemsTotal), failed: formatNumber(itemFailures) })))
          }
          if (Array.isArray(record.entries) && record.entries.length > 0) {
            metaChildren.push(h(Sep, { key: 'sep-entries' }))
            const entriesTotal = typeof record.entriesTotal === 'number' && record.entriesTotal > record.entries.length ? record.entriesTotal : null
            metaChildren.push(h('span', { key: 'entries' }, entriesTotal === null
              ? t('audit.entries', { count: formatNumber(record.entries.length) })
              : t('audit.entries_partial', { shown: formatNumber(record.entries.length), total: formatNumber(entriesTotal) })))
          }
          return h('li', { className: 'dsh-cleanup-item', key: 'audit-' + index },
            h('div', { className: 'dsh-cleanup-item-main' },
              h('div', { className: 'dsh-cleanup-item-head' },
                h('span', { className: 'dsh-cleanup-item-title' }, actionText),
                h(Badge, { tone: tone }, statusText),
                codeText !== null ? h('span', { className: 'dsh-cleanup-muted' }, codeText) : null,
              ),
              h('div', { className: 'dsh-cleanup-item-meta' }, metaChildren),
            ),
          )
        })))
      }
      return h('div', { className: 'dsh-cleanup-group' }, children)
    }


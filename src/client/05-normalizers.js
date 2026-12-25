    /** Stable identity for a dialog target (`kind:id`), used by the review checkboxes. */
    function targetKey(target) {
      const kind = target && typeof target.kind === 'string' ? target.kind : ''
      const id = target && typeof target.id === 'string' ? target.id : ''
      return kind + ':' + id
    }

    /** Captured target may be a plain value (see SPEC §7: read the value, not `.value`). */
    function normalizeTargets(rawTargets) {
      const seen = {}
      const targets = []
      const list = Array.isArray(rawTargets) ? rawTargets : []
      for (let i = 0; i < list.length; i += 1) {
        const candidate = list[i]
        if (!candidate || typeof candidate !== 'object') continue
        const kind = candidate.kind === 'workspace' ? 'workspace' : (candidate.kind === 'session' ? 'session' : null)
        if (kind === null) continue
        const id = typeof candidate.id === 'string' ? candidate.id : null
        if (id === null || id === '') continue
        const key = kind + ':' + id
        if (seen[key]) continue
        seen[key] = true
        const target = { kind: kind, id: id }
        if (typeof candidate.title === 'string' && candidate.title !== '') target.title = candidate.title
        if (typeof candidate.path === 'string' && candidate.path !== '') target.path = candidate.path
        if (typeof candidate.cwd === 'string' && candidate.cwd !== '') target.cwd = candidate.cwd
        targets.push(target)
      }
      return targets
    }

    /** `{ at, results }` last-run summary from inventory or `deferred.list`, or null. */
    function normalizeDeferredLastRun(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const results = Array.isArray(value.results)
        ? value.results.filter(function (result) { return result && typeof result === 'object' && !Array.isArray(result) })
        : []
      return {
        at: typeof value.at === 'number' && isFinite(value.at) && value.at > 0 ? value.at : null,
        results: results,
      }
    }

    /** Non-negative integer from a wire number, else 0. */
    function boundedCount(value, min, max) {
      if (typeof value !== 'number' || !isFinite(value)) return min
      const clamped = Math.floor(value)
      if (clamped < min) return min
      if (typeof max === 'number' && clamped > max) return max
      return clamped
    }

    /** `inventory.deferred` = `{ count, retained, lastRun }` (queue size for the persistent notice). */
    function normalizeDeferredSummary(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      return {
        count: boundedCount(value.count, 0),
        retained: boundedCount(value.retained, 0),
        lastRun: normalizeDeferredLastRun(value.lastRun),
      }
    }

    function normalizeDeferredTarget(target) {
      if (!target || typeof target !== 'object' || Array.isArray(target)) return null
      if (target.kind !== 'workspace' && target.kind !== 'session') return null
      if (typeof target.id !== 'string' || target.id === '') return null
      return { kind: target.kind, id: target.id }
    }

    function normalizeDeferredEntry(entry) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
      const targets = []
      const rawTargets = Array.isArray(entry.targets) ? entry.targets : []
      for (let i = 0; i < rawTargets.length; i += 1) {
        const target = normalizeDeferredTarget(rawTargets[i])
        if (target !== null) targets.push(target)
      }
      return {
        id: typeof entry.id === 'string' ? entry.id : (typeof entry.id === 'number' ? String(entry.id) : ''),
        queuedAt: typeof entry.queuedAt === 'number' && isFinite(entry.queuedAt) ? entry.queuedAt : 0,
        mode: entry.mode === 'permanent' ? 'permanent' : 'trash',
        targets: targets,
        includeSessions: entry.includeSessions === true,
        includeDescendants: entry.includeDescendants === true,
      }
    }

    /** One retained (skipped/failed) start-up entry from `deferred.list` (SPEC §4.7). */
    function normalizeRetainedEntry(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const targets = []
      const rawTargets = Array.isArray(value.targets) ? value.targets : []
      for (let i = 0; i < rawTargets.length; i += 1) {
        const target = normalizeDeferredTarget(rawTargets[i])
        if (target !== null) targets.push(target)
      }
      const id = typeof value.id === 'string' ? value.id : (typeof value.id === 'number' ? String(value.id) : '')
      if (id === '') return null
      return {
        id: id,
        at: typeof value.at === 'number' && isFinite(value.at) && value.at > 0 ? value.at : 0,
        status: value.status === 'failed' ? 'failed' : 'skipped',
        code: typeof value.code === 'string' && value.code !== '' ? value.code : null,
        reason: typeof value.reason === 'string' ? value.reason : '',
        mode: value.mode === 'permanent' ? 'permanent' : 'trash',
        targets: targets,
      }
    }

    /** `POST api/cleanup.deferred.list` → `{ entries, retained, lastRun }` (normalized). */
    function normalizeDeferredList(payload) {
      const deferred = payload && payload.deferred && typeof payload.deferred === 'object' && !Array.isArray(payload.deferred)
        ? payload.deferred
        : {}
      const entries = []
      const rawEntries = Array.isArray(deferred.entries) ? deferred.entries : []
      for (let i = 0; i < rawEntries.length; i += 1) {
        const entry = normalizeDeferredEntry(rawEntries[i])
        if (entry !== null) entries.push(entry)
      }
      const retained = []
      const rawRetained = Array.isArray(deferred.retained) ? deferred.retained : []
      for (let i = 0; i < rawRetained.length; i += 1) {
        const record = normalizeRetainedEntry(rawRetained[i])
        if (record !== null) retained.push(record)
      }
      return { entries: entries, retained: retained, lastRun: normalizeDeferredLastRun(deferred.lastRun) }
    }

    // ------------------------------------------------------- cleanup wizard state

    /** Default rule set for a freshly opened wizard (SPEC §4.9 request shape). */
    function defaultWizardFilters() {
      return {
        olderThanDays: '0',
        // Independent from `olderThanDays`: a Session can be created long ago but written to today.
        inactiveForDays: '0',
        archived: 'all',
        minBytesMb: '0',
        workspaceId: '',
        origin: 'all',
        requireDeletable: true,
        excludePinned: false,
      }
    }

    /** The idle preview shape. */
    function initialWizardPreview() {
      return {
        status: 'idle',
        candidates: [],
        total: 0,
        // Real pagination (0.6.5): the Host answers one page plus the offset of the next one.
        offset: 0,
        nextOffset: null,
        truncated: false,
        totals: { count: 0, bytes: 0, bytesComplete: true, unknownSizeCount: 0 },
        // Present only when the request asked for the activity filter.
        activity: null,
        filters: null,
        sort: null,
        error: null,
        fieldErrors: {},
      }
    }

    /** One candidate row from `POST api/cleanup.candidates` (SPEC §4.9). */
    function normalizeCandidate(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      if (typeof value.id !== 'string' || value.id === '') return null
      const blockerCodes = []
      const rawCodes = Array.isArray(value.blockerCodes) ? value.blockerCodes : []
      for (let i = 0; i < rawCodes.length; i += 1) {
        if (typeof rawCodes[i] === 'string' && rawCodes[i] !== '') blockerCodes.push(rawCodes[i])
      }
      return {
        id: value.id,
        workspaceId: typeof value.workspaceId === 'string' && value.workspaceId !== '' ? value.workspaceId : null,
        cwd: typeof value.cwd === 'string' ? value.cwd : null,
        createdAt: typeof value.createdAt === 'number' && isFinite(value.createdAt) ? value.createdAt : 0,
        sizeBytes: typeof value.sizeBytes === 'number' && isFinite(value.sizeBytes) && value.sizeBytes >= 0 ? value.sizeBytes : null,
        bytesSource: typeof value.bytesSource === 'string' && value.bytesSource !== '' ? value.bytesSource : null,
        origin: typeof value.origin === 'string' ? value.origin : null,
        live: value.live === true,
        running: value.running === true,
        archived: value.archived === true,
        pinned: value.pinned === true,
        deletable: value.deletable === true && blockerCodes.length === 0,
        blockerCodes: blockerCodes,
        // 0.6.5: a real JSONL write time, never a stand-in for creation time.
        activityAt: typeof value.activityAt === 'number' && isFinite(value.activityAt) && value.activityAt > 0 ? value.activityAt : null,
        activitySource: typeof value.activitySource === 'string' && value.activitySource !== '' ? value.activitySource : null,
      }
    }

    /** Non-negative integer from the wire, or null when the field is absent/unusable. */
    function optionalCount(value) {
      if (typeof value !== 'number' || !isFinite(value) || value < 0) return null
      return Math.floor(value)
    }

    /** `activity` from a 0.6.5 candidates reply; null for an older Host that does not scan. */
    function normalizeCandidateActivity(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      return {
        source: typeof value.source === 'string' && value.source !== '' ? value.source : null,
        scanned: boundedCount(value.scanned, 0),
        known: boundedCount(value.known, 0),
        unknown: boundedCount(value.unknown, 0),
        truncated: value.truncated === true,
      }
    }

    /** Normalize the wizard preview payload. */
    function normalizeCandidates(payload) {
      const rows = []
      const raw = Array.isArray(payload && payload.candidates) ? payload.candidates : []
      for (let i = 0; i < raw.length; i += 1) {
        const candidate = normalizeCandidate(raw[i])
        if (candidate !== null) rows.push(candidate)
      }
      const totals = payload && payload.totals && typeof payload.totals === 'object' && !Array.isArray(payload.totals)
        ? payload.totals
        : {}
      const unknownSizeCount = boundedCount(totals.unknownSizeCount, 0)
      return {
        candidates: rows,
        total: boundedCount(payload && payload.total, 0),
        totalComplete: payload?.totalComplete !== false,
        // `truncated` stays supported for older Hosts; 0.6.5 also sends the next page offset.
        offset: optionalCount(payload && payload.offset),
        nextOffset: optionalCount(payload && payload.nextOffset),
        truncated: payload ? payload.truncated === true : false,
        totals: {
          count: boundedCount(totals.count, 0),
          bytes: boundedCount(totals.bytes, 0),
          // Older Hosts never sent completeness; treating them as complete preserves their meaning.
          bytesComplete: totals.bytesComplete === false ? false : true,
          unknownSizeCount: unknownSizeCount,
        },
        activity: normalizeCandidateActivity(payload && payload.activity),
        filters: payload && payload.filters && typeof payload.filters === 'object' ? payload.filters : null,
        sort: payload && typeof payload.sort === 'string' ? payload.sort : null,
      }
    }

    /** Default wizard selection: the first `min(64, candidates.length)` deletable rows. */
    function wizardDefaultSelection(candidates) {
      const selected = []
      const rows = Array.isArray(candidates) ? candidates : []
      for (let i = 0; i < rows.length && selected.length < WIZARD_TARGET_MAX; i += 1) {
        if (rows[i] && rows[i].deletable === true) selected.push(rows[i].id)
      }
      return selected
    }

    /** Workspace display label for a wizard row, from the current inventory. */
    function workspaceLabelFor(inventory, workspaceId, t) {
      if (typeof workspaceId !== 'string' || workspaceId === '') return t('sessions.wizard.workspaceUnknown')
      const rows = inventory && Array.isArray(inventory.workspaces) ? inventory.workspaces : []
      for (let i = 0; i < rows.length; i += 1) {
        if (!rows[i] || rows[i].id !== workspaceId) continue
        if (typeof rows[i].title === 'string' && rows[i].title !== '') return rows[i].title
        const base = baseName(rows[i].path)
        return base !== '' ? base : t('sessions.wizard.workspaceUnknown')
      }
      return t('sessions.wizard.workspaceUnknown')
    }

    /** Whole days since a session was created (0 when unknown). */
    function sessionAgeDays(createdAt) {
      if (typeof createdAt !== 'number' || !isFinite(createdAt) || createdAt <= 0) return 0
      const age = Date.now() - createdAt
      return age > 0 ? Math.floor(age / 86400000) : 0
    }

    /** Localize one session blocker/warning code (error.* wins, then warn.*). */
    function sessionCodeLabel(t, code) {
      if (typeof code !== 'string' || code === '') return t('error.unknown')
      if (hasKey('error.' + code)) return t('error.' + code)
      if (hasKey('warn.' + code)) return t('warn.' + code)
      return code
    }

    /**
     * Validate the wizard form client-side and build the SPEC §4.9 request body.
     * @returns {{ ok: boolean, request: object|null, fieldErrors: object }}
     */
    function validateWizardForm(t, filters, sort, inventory, offset) {
      const form = filters && typeof filters === 'object' ? filters : defaultWizardFilters()
      const fieldErrors = {}
      const labelOlder = t('sessions.wizard.olderThanDays')
      const labelInactive = t('sessions.wizard.inactiveForDays')
      const labelMinBytes = t('sessions.wizard.minBytes')

      let olderThanDays = 0
      const rawDays = String(form.olderThanDays === undefined ? '0' : form.olderThanDays).trim()
      if (rawDays === '' || !isFinite(Number(rawDays)) || !Number.isInteger(Number(rawDays))) {
        fieldErrors.olderThanDays = t('settings.error.integer', { label: labelOlder })
      } else {
        olderThanDays = Number(rawDays)
        if (olderThanDays < 0 || olderThanDays > WIZARD_MAX_OLDER_DAYS) {
          fieldErrors.olderThanDays = t('settings.error.range', {
            label: labelOlder,
            min: formatNumber(0),
            max: formatNumber(WIZARD_MAX_OLDER_DAYS),
          })
        }
      }

      // Independent of `olderThanDays`: 0 = no activity-age filter. The Host scans JSONL mtimes only
      // when this is requested, so an unused field stays off the wire for older Hosts.
      let inactiveForDays = 0
      const rawInactive = String(form.inactiveForDays === undefined ? '0' : form.inactiveForDays).trim()
      if (rawInactive === '' || !isFinite(Number(rawInactive)) || !Number.isInteger(Number(rawInactive))) {
        fieldErrors.inactiveForDays = t('settings.error.integer', { label: labelInactive })
      } else {
        inactiveForDays = Number(rawInactive)
        if (inactiveForDays < 0 || inactiveForDays > WIZARD_MAX_OLDER_DAYS) {
          fieldErrors.inactiveForDays = t('settings.error.range', {
            label: labelInactive,
            min: formatNumber(0),
            max: formatNumber(WIZARD_MAX_OLDER_DAYS),
          })
        }
      }

      let minBytes = 0
      const rawMb = String(form.minBytesMb === undefined ? '0' : form.minBytesMb).trim()
      if (rawMb === '' || !isFinite(Number(rawMb))) {
        fieldErrors.minBytes = t('settings.error.number', { label: labelMinBytes })
      } else {
        minBytes = Math.round(Number(rawMb) * BYTES_PER_MB)
        if (minBytes < 0 || minBytes > WIZARD_MAX_MIN_BYTES) {
          fieldErrors.minBytes = t('settings.error.range', {
            label: labelMinBytes,
            min: formatNumber(0),
            max: formatNumber(Math.floor(WIZARD_MAX_MIN_BYTES / BYTES_PER_MB)),
          })
        }
      }

      const archived = form.archived === 'only' || form.archived === 'exclude' ? form.archived : 'all'
      const origin = form.origin === 'root' || form.origin === 'subagent' ? form.origin : 'all'
      const sorted = sort === 'largest' ? 'largest' : 'oldest'

      // A workspace that vanished from the inventory degrades to "any workspace".
      let workspaceId = typeof form.workspaceId === 'string' ? form.workspaceId : ''
      if (workspaceId !== '') {
        const rows = inventory && Array.isArray(inventory.workspaces) ? inventory.workspaces : []
        let known = false
        for (let i = 0; i < rows.length; i += 1) {
          if (rows[i] && rows[i].id === workspaceId) { known = true; break }
        }
        if (!known) workspaceId = ''
      }

      const request = {
        filters: {
          olderThanDays: olderThanDays,
          archived: archived,
          minBytes: minBytes,
          origin: origin,
          requireDeletable: form.requireDeletable === true,
        },
        sort: sorted,
        limit: WIZARD_PREVIEW_LIMIT,
      }
      // Only send the 0.6.5 filters the user actually asked for, so an older Host still accepts an
      // untouched preview request byte for byte.
      if (inactiveForDays > 0) request.filters.inactiveForDays = inactiveForDays
      if (form.excludePinned === true) request.filters.excludePinned = true
      if (workspaceId !== '') request.filters.workspaceId = workspaceId
      if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0) request.offset = offset

      return {
        ok: Object.keys(fieldErrors).length === 0,
        request: request,
        fieldErrors: fieldErrors,
      }
    }

    /**
     * Host capabilities from `inventory.capabilities` (SPEC §3/§4.1). A capability the wire
     * does not report is treated as absent: the surface stays hidden instead of offering a
     * control the Host cannot serve.
     */
    function normalizeCapabilities(value) {
      const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      return {
        usage: source.usage === true,
        projectionCache: source.projectionCache === true,
        openPath: source.openPath === true,
      }
    }

    function normalizeInventory(payload) {
      return {
        generatedAt: typeof payload.generatedAt === 'number' ? payload.generatedAt : null,
        dshHome: typeof payload.dshHome === 'string' ? payload.dshHome : null,
        capabilities: normalizeCapabilities(payload.capabilities),
        trash: normalizeTrashSummary(payload.trash),
        workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
        sessions: Array.isArray(payload.sessions) ? payload.sessions : [],
        truncated: payload.truncated === true,
        // Host-named cap for the session list, so the UI never hardcodes it (SPEC §4.1).
        sessionListCap: typeof payload.sessionListCap === 'number' && isFinite(payload.sessionListCap) && payload.sessionListCap > 0
          ? payload.sessionListCap
          : null,
        // Queued-deletion summary; absent on a pre-defer Host.
        deferred: normalizeDeferredSummary(payload.deferred),
        // Audit overview; absent on a pre-audit Host.
        audit: normalizeAudit(payload.audit),
      }
    }

    function normalizeTrash(payload) {
      return {
        entries: Array.isArray(payload.entries) ? payload.entries : [],
        totals: payload.totals && typeof payload.totals === 'object'
          ? payload.totals
          : { entries: 0, bytes: 0 },
        offset: Number.isSafeInteger(payload.offset) && payload.offset >= 0 ? payload.offset : 0,
        nextOffset: Number.isSafeInteger(payload.nextOffset) && payload.nextOffset > 0 ? payload.nextOffset : null,
        truncated: payload.truncated === true,
        bytesComplete: payload.bytesComplete !== false,
      }
    }

    /** `inventory.trash` including the retention warnings and the Host's suggested purge set. */
    function normalizeTrashSummary(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const suggested = []
      const rawSuggested = Array.isArray(value.suggestedEntryIds) ? value.suggestedEntryIds : []
      for (let i = 0; i < rawSuggested.length; i += 1) {
        if (typeof rawSuggested[i] === 'string' && rawSuggested[i] !== '') suggested.push(rawSuggested[i])
      }
      return {
        root: typeof value.root === 'string' ? value.root : null,
        entries: boundedCount(value.entries, 0),
        bytes: boundedCount(value.bytes, 0),
        oldestMovedAt: typeof value.oldestMovedAt === 'number' && isFinite(value.oldestMovedAt) && value.oldestMovedAt > 0
          ? value.oldestMovedAt
          : null,
        overRetention: value.overRetention === true,
        overCapacity: value.overCapacity === true,
        truncated: value.truncated === true,
        unavailable: value.unavailable === true,
        bytesComplete: value.bytesComplete !== false,
        suggestedEntryIds: suggested,
      }
    }

    /** One non-negative finite number from the wire, else null (unknown is not zero). */
    function finiteNonNegative(value) {
      return typeof value === 'number' && isFinite(value) && value >= 0 ? value : null
    }

    /**
     * One `usage` entry from `POST api/cleanup.usage` (SPEC §4.10/§5.11). A row without a
     * usable `totalTokens` is unknown, never a zero: the UI renders its muted dash instead.
     */
    function normalizeUsageRow(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const totalTokens = finiteNonNegative(value.totalTokens)
      if (totalTokens === null) return null
      const cacheRead = finiteNonNegative(value.cacheReadInputTokens)
      const cacheMiss = finiteNonNegative(value.cacheMissInputTokens)
      const promptTokens = cacheRead !== null && cacheMiss !== null ? cacheRead + cacheMiss : null
      return {
        totalTokens: totalTokens,
        cacheReadInputTokens: cacheRead,
        cacheMissInputTokens: cacheMiss,
        cacheHitRate: promptTokens !== null && promptTokens > 0 ? cacheRead / promptTokens : null,
        requestCount: finiteNonNegative(value.requestCount),
        complete: value.complete !== false,
      }
    }

    /**
     * Normalize the whole usage answer. `available: false` means the Host cannot fold usage at
     * all: the caller hides every usage surface instead of showing empty columns.
     */
    function normalizeUsageEnvelope(payload) {
      const available = payload.available !== false
      const usage = {}
      const failed = {}
      const rawUsage = payload.usage && typeof payload.usage === 'object' && !Array.isArray(payload.usage) ? payload.usage : {}
      const ids = Object.keys(rawUsage)
      for (let i = 0; i < ids.length; i += 1) {
        const row = normalizeUsageRow(rawUsage[ids[i]])
        if (row !== null) usage[ids[i]] = row
      }
      const rawFailed = payload.failed && typeof payload.failed === 'object' && !Array.isArray(payload.failed) ? payload.failed : {}
      const failedIds = Object.keys(rawFailed)
      for (let i = 0; i < failedIds.length; i += 1) {
        const code = rawFailed[failedIds[i]]
        failed[failedIds[i]] = typeof code === 'string' && code !== '' ? code : 'READ_FAILED'
      }
      return { available: available, usage: usage, failed: failed }
    }

    /**
     * Cache key for one Session's usage fold (SPEC §5.11): the Host caches by
     * `(eventCount, sizeBytes)`, so a change here invalidates the client's cached row too.
     */
    function usageSignatureOf(session) {
      if (!session || typeof session !== 'object') return null
      const eventCount = finiteNonNegative(session.eventCount)
      const sizeBytes = finiteNonNegative(session.sizeBytes)
      if (eventCount === null && sizeBytes === null) return null
      return String(eventCount === null ? '' : eventCount) + ':' + String(sizeBytes === null ? '' : sizeBytes)
    }

    /** Max `items`/`entries` per audit record the Host writes (SPEC §5.9, 0.6.3 A1). */
    const AUDIT_ITEMS_MAX = 64
    const AUDIT_ENTRIES_MAX = 50

    /** One audit record from `inventory.audit.recent` (SPEC §4.1/§5.9). */
    function normalizeAuditRecord(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const targets = []
      const rawTargets = Array.isArray(value.targets) ? value.targets : []
      for (let i = 0; i < rawTargets.length; i += 1) {
        const target = normalizeDeferredTarget(rawTargets[i])
        if (target !== null) targets.push(target)
      }
      // 0.6.3: a delete/purge record carries the per-item outcome, so "recent deletions" can say
      // how many of them failed instead of only the aggregate status.
      const items = []
      const rawItems = Array.isArray(value.items) ? value.items : []
      for (let i = 0; i < rawItems.length && items.length < AUDIT_ITEMS_MAX; i += 1) {
        const item = rawItems[i]
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        if (typeof item.kind !== 'string' || item.kind === '') continue
        if (typeof item.id !== 'string' || item.id === '') continue
        if (typeof item.status !== 'string' || item.status === '') continue
        items.push({
          kind: item.kind,
          id: item.id,
          status: item.status,
          code: typeof item.code === 'string' && item.code !== '' ? item.code : null,
        })
      }
      const entries = []
      const rawEntries = Array.isArray(value.entries) ? value.entries : []
      for (let i = 0; i < rawEntries.length && entries.length < AUDIT_ENTRIES_MAX; i += 1) {
        const entry = rawEntries[i]
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        if (typeof entry.id !== 'string' || entry.id === '') continue
        entries.push({
          id: entry.id,
          kind: typeof entry.kind === 'string' && entry.kind !== '' ? entry.kind : null,
          title: typeof entry.title === 'string' && entry.title !== '' ? entry.title : null,
          originalPath: typeof entry.originalPath === 'string' && entry.originalPath !== '' ? entry.originalPath : null,
        })
      }
      return {
        at: typeof value.at === 'number' && isFinite(value.at) ? value.at : 0,
        source: value.source === 'startup' ? 'startup' : 'immediate',
        action: typeof value.action === 'string' && value.action !== '' ? value.action : 'unknown',
        mode: value.mode === 'permanent' ? 'permanent' : (value.mode === 'trash' ? 'trash' : null),
        targets: targets,
        status: typeof value.status === 'string' && value.status !== '' ? value.status : 'unknown',
        code: typeof value.code === 'string' && value.code !== '' ? value.code : null,
        bytes: typeof value.bytes === 'number' && isFinite(value.bytes) && value.bytes > 0 ? value.bytes : 0,
        items: items,
        entries: entries,
        // 0.6.5: real totals when the Host capped the detail lists (absent otherwise).
        itemsTotal: typeof value.itemsTotal === 'number' && isFinite(value.itemsTotal) && value.itemsTotal > items.length ? Math.floor(value.itemsTotal) : null,
        itemsFailedTotal: typeof value.itemsFailedTotal === 'number' && isFinite(value.itemsFailedTotal) && value.itemsFailedTotal >= 0 ? Math.floor(value.itemsFailedTotal) : null,
        entriesTotal: typeof value.entriesTotal === 'number' && isFinite(value.entriesTotal) && value.entriesTotal > entries.length ? Math.floor(value.entriesTotal) : null,
      }
    }

    /** `inventory.audit` = `{ enabled, lastStartup, recent }` (newest first, max 10). */
    function normalizeAudit(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { enabled: false, lastStartup: null, recent: [], health: null }
      }
      const rawStartup = value.lastStartup
      const lastStartup = rawStartup && typeof rawStartup === 'object' && !Array.isArray(rawStartup)
        ? {
          at: typeof rawStartup.at === 'number' && isFinite(rawStartup.at) && rawStartup.at > 0 ? rawStartup.at : 0,
          applied: boundedCount(rawStartup.applied, 0),
          skipped: boundedCount(rawStartup.skipped, 0),
          failed: boundedCount(rawStartup.failed, 0),
        }
        : null
      const recent = []
      const rawRecent = Array.isArray(value.recent) ? value.recent : []
      for (let i = 0; i < rawRecent.length && recent.length < AUDIT_RECENT_MAX; i += 1) {
        const record = normalizeAuditRecord(rawRecent[i])
        if (record !== null) recent.push(record)
      }
      // 0.6.3 A2/H: write health. A Host that could not read the log also reports healthy:false with
      // `lastError`, so the section can explain an empty-looking history instead of hiding it.
      // 0.6.6: a Host older than 0.6.6 reports the same fields at the top level. Read the block when
      // it exists and fall back to the flat payload; a payload carrying neither stays `null`, so an
      // ancient Host cannot turn "unknown" into a false "the audit log is broken" banner.
      const nestedHealth = value.health && typeof value.health === 'object' && !Array.isArray(value.health)
        ? value.health
        : null
      const flatHealth = typeof value.healthy === 'boolean'
        || typeof value.writeFailures === 'number'
        || typeof value.lastWriteAt === 'number'
        || typeof value.lastError === 'string'
        || typeof value.lastRotationError === 'string'
        ? value
        : null
      const rawHealth = nestedHealth !== null ? nestedHealth : flatHealth
      const health = rawHealth === null
        ? null
        : {
          healthy: rawHealth.healthy === true,
          writeFailures: boundedCount(rawHealth.writeFailures, 0),
          lastWriteAt: typeof rawHealth.lastWriteAt === 'number' && isFinite(rawHealth.lastWriteAt) && rawHealth.lastWriteAt > 0
            ? rawHealth.lastWriteAt
            : null,
          lastError: typeof rawHealth.lastError === 'string' && rawHealth.lastError !== ''
            ? rawHealth.lastError.slice(0, 300)
            : null,
          lastRotationError: typeof rawHealth.lastRotationError === 'string' && rawHealth.lastRotationError !== ''
            ? rawHealth.lastRotationError.slice(0, 300)
            : null,
        }
      return {
        enabled: value.enabled === true,
        lastStartup: lastStartup && lastStartup.at > 0 ? lastStartup : null,
        recent: recent,
        health: health,
      }
    }

    /** Normalize the editable settings object; unknown fields are dropped. */
    function normalizeSettingsValues(value) {
      const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      const settings = {}
      for (const field of SETTINGS_BOOLEAN_FIELDS) {
        if (typeof source[field] === 'boolean') settings[field] = source[field]
      }
      const numericFields = Object.keys(SETTINGS_NUMERIC_BOUNDS)
      for (let i = 0; i < numericFields.length; i += 1) {
        const field = numericFields[i]
        if (typeof source[field] === 'number' && isFinite(source[field])) settings[field] = Math.floor(source[field])
      }
      if (typeof source.trashRoot === 'string' && source.trashRoot !== '') settings.trashRoot = source.trashRoot
      return settings
    }

    /** `POST api/cleanup.settings.get` payload. */
    function normalizeSettings(payload) {
      return {
        settings: normalizeSettingsValues(payload && payload.settings),
        defaults: normalizeSettingsValues(payload && payload.defaults),
        persisted: payload ? payload.persisted === true : true,
        persistError: payload && payload.persistError && typeof payload.persistError === 'object' && !Array.isArray(payload.persistError)
          ? {
            code: typeof payload.persistError.code === 'string' ? payload.persistError.code : null,
            message: typeof payload.persistError.message === 'string' ? payload.persistError.message : '',
          }
          : null,
        warnings: Array.isArray(payload && payload.warnings) ? payload.warnings : [],
      }
    }

    function isPlan(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value)
        && typeof value.planId === 'string'
        && Array.isArray(value.items)
        && Array.isArray(value.warnings)
        && Array.isArray(value.blockers)
        && !!value.totals && typeof value.totals === 'object'
    }

    function isTypedConfirmation(value) {
      return !!value && typeof value === 'object'
        && value.kind === 'typed-name'
        && typeof value.expected === 'string'
    }

    function isDeferResult(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value)
        && typeof value.count === 'number' && isFinite(value.count)
        && Array.isArray(value.entryIds)
    }

    function isDeleteResult(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value)
        && Array.isArray(value.items)
        && !!value.totals && typeof value.totals === 'object'
    }

    /**
     * Permanent-deletion acknowledgement facts for one review (0.7.0, P1-3 + P3).
     *
     * A permanent review covering more than one Session log needs the light acknowledgement.
     * A workspace clear covers the whole pre-flight (`clear.total`), which can span several
     * batches, so the count is the larger of that total and the logs in the current plan; the
     * "including subagents" copy is used only when the plan really carries a descendant log,
     * otherwise it would claim something the reviewed set does not hold.
     * @param {object} state - dialog snapshot.
     * @param {object | null} [plan] - current plan; defaults to `state.plan`.
     * @returns {{ count: number, required: boolean, hasDescendant: boolean, labelKey: string }}
     */
    function permanentAckInfo(state, plan) {
      const current = plan !== undefined ? plan : (state && state.plan ? state.plan : null)
      const items = current && Array.isArray(current.items) ? current.items : []
      let sessionCount = 0
      let hasDescendant = false
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]
        if (!item || item.kind !== 'session') continue
        sessionCount += 1
        if (item.isDescendant === true) hasDescendant = true
      }
      const clear = state && state.clear && typeof state.clear === 'object' ? state.clear : null
      const clearTotal = clear && typeof clear.total === 'number' && isFinite(clear.total) && clear.total > 0
        ? Math.floor(clear.total)
        : 0
      const count = clearTotal > sessionCount ? clearTotal : sessionCount
      return {
        count: count,
        required: !!current && !!(state && state.mode === 'permanent') && count > 1,
        hasDescendant: hasDescendant,
        labelKey: hasDescendant ? 'dialog.permAck' : 'dialog.permAckPlain',
      }
    }

    /**
     * One delete result folded into the dialog's restore journal (0.6.5).
     *
     * A trash `entryId` is the only id `cleanup.trash.restore` accepts, and the result carries one
     * for every item that really reached the trash: a `trashed` item always, and a `failed` item
     * whose payload moved before its registration write failed. `moved` also counts a moved payload
     * that reports no id (a half-written entry), so the UI can say what it cannot restore instead of
     * implying that every moved item came back.
     *
     * `entries` is capped so one result cannot make a "one click" undo unbounded; `moved`,
     * `unaddressable` and the entry count are kept exact, so `restoreJournalRemainder` reports the
     * items this journal does not cover rather than claiming a full restore.
     */
    const RESTORE_ENTRY_IDS_MAX = 512
    const RESTORE_FAILED_TARGETS_MAX = 512
    const DONE_FAILED_ITEMS_MAX = 4
    const UNDO_FAILED_ITEMS_MAX = 6

    /** The empty merge target; every field is present so a snapshot is always readable. */
    function emptyRestoreJournal() {
      return { entries: [], moved: 0, unaddressable: 0, failedItems: [], failedTotal: 0 }
    }

    /** The dialog target kind for one delete-result item kind. */
    function resultTargetKind(kind) {
      if (kind === 'workspace-dir' || kind === 'workspace') return 'workspace'
      if (kind === 'session') return 'session'
      return null
    }

    /**
     * Fold one batch's delete result into the review's restore journal. The running journal is
     * keyed by trash entry id so a clear's batches merge without duplicates; unmoved failures are
     * keyed by target, so the "review failed items" plan names each one once.
     * @param {object | null} previous - journal so far (`emptyRestoreJournal()` for the first one).
     * @param {object | null} result - one delete result from `api/cleanup.delete`.
     * @returns {object} the merged journal.
     */
    function mergeRestoreJournal(previous, result) {
      const base = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}
      const entries = Array.isArray(base.entries) ? base.entries.slice() : []
      const seenEntryIds = Object.create(null)
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        if (entry && typeof entry.entryId === 'string' && entry.entryId !== '') seenEntryIds[entry.entryId] = true
      }
      const failedItems = Array.isArray(base.failedItems) ? base.failedItems.slice() : []
      const seenFailed = Object.create(null)
      for (let i = 0; i < failedItems.length; i += 1) {
        const item = failedItems[i]
        if (item && typeof item.kind === 'string' && typeof item.id === 'string') seenFailed[item.kind + ':' + item.id] = true
      }
      let moved = boundedCount(base.moved, 0)
      let unaddressable = boundedCount(base.unaddressable, 0)
      let failedTotal = boundedCount(base.failedTotal, 0)
      const batchEntries = Object.create(null)
      const batchFailed = Object.create(null)
      const items = result && Array.isArray(result.items) ? result.items : []

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const status = typeof item.status === 'string' ? item.status : ''
        const entryId = typeof item.entryId === 'string' ? item.entryId : ''
        const movedTo = typeof item.movedTo === 'string' && item.movedTo !== '' ? item.movedTo : ''
        const failed = item.error && typeof item.error === 'object' ? item.error : {}
        // `trashed` is proof by itself; a failed item only proves a move when it names the entry or
        // the place the payload went. Anything else never reached the trash and stays a failure.
        const movedItem = status === 'trashed' || (status === 'failed' && (entryId !== '' || movedTo !== ''))
        if (movedItem) {
          const moveKey = entryId !== '' ? 'entry:' + entryId : 'item:' + String(item.kind) + ':' + String(item.id)
          if (batchEntries[moveKey] !== true) {
            batchEntries[moveKey] = true
            moved += 1
            if (entryId === '') {
              unaddressable += 1
            } else if (seenEntryIds[entryId] !== true) {
              seenEntryIds[entryId] = true
              if (entries.length < RESTORE_ENTRY_IDS_MAX) {
                entries.push({
                  entryId: entryId,
                  kind: resultTargetKind(item.kind),
                  id: typeof item.id === 'string' ? item.id : '',
                  title: typeof item.title === 'string' && item.title !== '' ? item.title : null,
                })
              }
            }
          }
          continue
        }
        if (status !== 'failed') continue
        // Nothing moved: this is the one case where re-planning the exact target is safe.
        const kind = resultTargetKind(item.kind)
        if (kind === null) continue
        const id = typeof item.id === 'string' ? item.id : ''
        if (id === '') continue
        const key = kind + ':' + id
        if (batchFailed[key] === true) continue
        batchFailed[key] = true
        if (seenFailed[key] !== true) {
          seenFailed[key] = true
          failedTotal += 1
          if (failedItems.length < RESTORE_FAILED_TARGETS_MAX) {
            failedItems.push({
              kind: kind,
              id: id,
              title: typeof item.title === 'string' && item.title !== '' ? item.title : null,
              code: typeof failed.code === 'string' && failed.code !== '' ? failed.code : null,
              message: typeof failed.message === 'string' ? failed.message : '',
            })
          }
        }
      }
      return {
        entries: entries,
        moved: moved,
        unaddressable: unaddressable,
        failedItems: failedItems,
        failedTotal: failedTotal,
      }
    }

    /** A journal from one one-shot delete result (ordinary review). */
    function resultRestoreJournal(result) {
      return mergeRestoreJournal(emptyRestoreJournal(), result)
    }

    /**
     * The journal behind the current done view: a workspace clear folds its batches into
     * `clear.restore`, an ordinary review derives it from the single result. Falls back to the empty
     * journal for an older/partial snapshot instead of offering an undo with nothing to restore.
     */
    function restoreJournalOf(state) {
      if (state && state.clear && typeof state.clear === 'object' && state.clear.restore && typeof state.clear.restore === 'object') {
        return state.clear.restore
      }
      return resultRestoreJournal(state && state.result)
    }

    /** Moved items this journal's bounded entry list does not cover (must not read as restored). */
    function restoreJournalRemainder(journal) {
      const source = journal && typeof journal === 'object' ? journal : {}
      const moved = boundedCount(source.moved, 0)
      const unaddressable = boundedCount(source.unaddressable, 0)
      const entries = Array.isArray(source.entries) ? source.entries.length : 0
      return Math.max(0, moved - unaddressable - entries)
    }

    // ------------------------------------------------------- settings helpers

    /** Bytes → the MB text shown in a byte-valued settings input. */
    function bytesToMbText(bytes) {
      if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '0'
      const mb = bytes / BYTES_PER_MB
      const rounded = Math.round(mb * 1000) / 1000
      return String(rounded)
    }

    /** MB input text → integer bytes, or null when the text is not a finite non-negative number. */
    function mbTextToBytes(text) {
      const raw = typeof text === 'string' ? text.trim() : String(text === undefined ? '' : text)
      if (raw === '') return null
      const value = Number(raw)
      if (!isFinite(value)) return null
      return Math.round(value * BYTES_PER_MB)
    }

    function settingsFieldLabel(t, field) {
      return t('settings.field.' + field)
    }

    /**
     * One settings-save warning (SPEC §4.8). A known `code` is localized through `warn.<code>`
     * with the field's own label; the Host `message` is only the fallback for a code this build
     * does not know yet, so a Chinese page never shows a bare English sentence we can translate.
     */
    function settingsWarningText(t, warning) {
      const code = warning && typeof warning.code === 'string' ? warning.code : ''
      if (code !== '') {
        const key = 'warn.' + code
        if (hasKey(key)) {
          const rawField = warning && typeof warning.field === 'string' ? warning.field : ''
          const field = rawField === ''
            ? t('common.none')
            : (hasKey('settings.field.' + rawField) ? settingsFieldLabel(t, rawField) : rawField)
          return t(key, { field: field })
        }
      }
      return warning && typeof warning.message === 'string' ? warning.message : ''
    }

    /** Build the editable form from an effective settings object. */
    function settingsFormFromValues(settings) {
      const source = settings && typeof settings === 'object' ? settings : {}
      const form = {}
      for (const field of SETTINGS_BOOLEAN_FIELDS) form[field] = source[field] === true
      for (const field of Object.keys(SETTINGS_NUMERIC_BOUNDS)) {
        const value = typeof source[field] === 'number' && isFinite(source[field]) ? source[field] : 0
        form[field] = field === 'trashMaxBytes' || field === 'auditMaxBytes'
          ? bytesToMbText(value)
          : String(Math.floor(value))
      }
      return form
    }

    /** The unit a numeric field is displayed in, for validation messages. */
    function settingsFieldBoundsForDisplay(field) {
      const bounds = SETTINGS_NUMERIC_BOUNDS[field]
      if (!bounds) return null
      if (field === 'trashMaxBytes' || field === 'auditMaxBytes') {
        return { min: Math.ceil(bounds.min / BYTES_PER_MB), max: Math.floor(bounds.max / BYTES_PER_MB), integer: true }
      }
      return { min: bounds.min, max: bounds.max, integer: bounds.integer === true }
    }

    /**
     * Validate the form against SPEC §4.8 and produce the changed-fields patch.
     * @returns {{ patch: object, fieldErrors: object }} localized per-field messages.
     */
    function validateSettingsForm(t, form, effectiveSettings) {
      const source = form && typeof form === 'object' ? form : {}
      const current = effectiveSettings && typeof effectiveSettings === 'object' ? effectiveSettings : {}
      const patch = {}
      const fieldErrors = {}

      for (const field of SETTINGS_BOOLEAN_FIELDS) {
        if (current[field] === undefined) continue
        const wanted = source[field] === true
        if (wanted !== (current[field] === true)) patch[field] = wanted
      }

      const numericFields = Object.keys(SETTINGS_NUMERIC_BOUNDS)
      for (let i = 0; i < numericFields.length; i += 1) {
        const field = numericFields[i]
        const bounds = SETTINGS_NUMERIC_BOUNDS[field]
        const display = settingsFieldBoundsForDisplay(field)
        const label = settingsFieldLabel(t, field)
        const isBytes = field === 'trashMaxBytes' || field === 'auditMaxBytes'
        let value = null
        if (isBytes) {
          value = mbTextToBytes(source[field])
          if (value === null) {
            fieldErrors[field] = t('settings.error.number', { label: label })
            continue
          }
        } else {
          const raw = typeof source[field] === 'string' ? source[field].trim() : String(source[field])
          if (raw === '' || !isFinite(Number(raw))) {
            fieldErrors[field] = t('settings.error.number', { label: label })
            continue
          }
          value = Number(raw)
          if (!Number.isInteger(value)) {
            fieldErrors[field] = t('settings.error.integer', { label: label })
            continue
          }
        }
        if (value < bounds.min || value > bounds.max) {
          fieldErrors[field] = t('settings.error.range', {
            label: label,
            min: formatNumber(display.min),
            max: formatNumber(display.max),
          })
          continue
        }
        if (current[field] === undefined) continue
        if (current[field] !== value) patch[field] = value
      }

      return { patch: patch, fieldErrors: fieldErrors }
    }

    function settingsFormHasChanges(t, form, effectiveSettings) {
      const validation = validateSettingsForm(t, form, effectiveSettings)
      // An invalid draft still differs from the saved settings: judging only by `patch` would make
      // a cleared/invalid numeric field look clean, disabling Save and letting a background load
      // replace the draft (0.7.0, P2-6).
      if (Object.keys(validation.fieldErrors).length > 0) return true
      if (Object.keys(validation.patch).length > 0) return true
      if (!form || typeof form !== 'object') return false
      // Text that normalizes to the saved value (for example " 30 ") is still a draft edit, so
      // compare the raw inputs too. Booleans are compared by value, not by their string form.
      const baseline = settingsFormFromValues(effectiveSettings)
      for (const field of SETTINGS_BOOLEAN_FIELDS) {
        if ((form[field] === true) !== (baseline[field] === true)) return true
      }
      for (const field of Object.keys(SETTINGS_NUMERIC_BOUNDS)) {
        const baselineText = typeof baseline[field] === 'string' ? baseline[field] : String(baseline[field] === undefined ? '' : baseline[field])
        const raw = typeof form[field] === 'string' ? form[field] : String(form[field] === undefined ? '' : form[field])
        if (raw !== baselineText) return true
      }
      return false
    }

    /**
     * BAD_REQUEST: attach the message to a field control. `labelOverride` lets the
     * cleanup wizard reuse this for its own fields (the settings labels only cover
     * the settings form).
     */
    function settingsFieldError(t, error, field, labelOverride) {
      const details = error && error.details && typeof error.details === 'object' ? error.details : null
      const hostMessage = details && typeof details.message === 'string' && details.message !== ''
        ? details.message
        : (error && typeof error.message === 'string' && error.message !== '' ? error.message : '')
      let label = typeof labelOverride === 'string' && labelOverride !== '' ? labelOverride : t('page.error')
      if (typeof labelOverride !== 'string' || labelOverride === '') {
        if (field && hasKey('settings.field.' + field)) label = settingsFieldLabel(t, field)
        else if (field) label = field
      }
      if (hostMessage !== '') return label + ': ' + hostMessage
      return localizedCode(t, 'error', error && error.code, t('settings.error.saveFailed'))
    }

    /** Wizard-local label for a candidate-filter field named by a host BAD_REQUEST. */
    function wizardFieldLabel(t, field) {
      const keys = {
        olderThanDays: 'sessions.wizard.olderThanDays',
        inactiveForDays: 'sessions.wizard.inactiveForDays',
        archived: 'sessions.wizard.archived',
        minBytes: 'sessions.wizard.minBytes',
        minBytesMb: 'sessions.wizard.minBytes',
        workspaceId: 'sessions.wizard.workspace',
        origin: 'sessions.wizard.origin',
        requireDeletable: 'sessions.wizard.requireDeletable',
        excludePinned: 'sessions.wizard.excludePinned',
      }
      if (field && keys[field]) return t(keys[field])
      return field ? String(field) : t('sessions.wizard.title')
    }

    /** `inventory.trash` (retention warning source), tolerating a missing inventory. */
    function trashOf(inventory) {
      return inventory && inventory.trash && typeof inventory.trash === 'object' ? inventory.trash : null
    }

    /** Does the retention banner need the configured limits (settings.get) to explain itself? */
    function trashNeedsSettings(trash) {
      return !!(trash && (trash.overRetention === true || trash.overCapacity === true))
    }

    // ---------------------------------------------------------- audit helpers

    function auditActionText(t, action) {
      const value = typeof action === 'string' && action !== '' ? action : 'unknown'
      const candidates = ['audit.action.' + value, 'audit.action.unknown']
      for (let i = 0; i < candidates.length; i += 1) {
        if (hasKey(candidates[i])) return t(candidates[i])
      }
      return t('audit.action.unknown')
    }

    function auditStatusText(t, status) {
      const value = typeof status === 'string' && status !== '' ? status : 'unknown'
      const key = 'audit.status.' + value
      if (hasKey(key)) return t(key)
      return t('audit.status.unknown')
    }

    function auditNoticeStorage() {
      try {
        if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') return localStorage
      } catch (error) {
        /* storage can throw in private modes; the notice then shows every load */
      }
      return null
    }

    function auditNoticeAcknowledged(at) {
      if (typeof at !== 'number' || at <= 0) return false
      try {
        const storage = auditNoticeStorage()
        if (storage === null) return false
        return storage.getItem(AUDIT_NOTICE_STORAGE_KEY) === String(at)
      } catch (error) {
        return false
      }
    }

    function acknowledgeAuditNotice(at) {
      if (typeof at !== 'number' || at <= 0) return
      try {
        const storage = auditNoticeStorage()
        if (storage !== null && typeof storage.setItem === 'function') storage.setItem(AUDIT_NOTICE_STORAGE_KEY, String(at))
      } catch (error) {
        /* a storage failure only means the notice is shown again next time */
      }
    }

    /** The one-time startup notice only for a start within the last 24 h. */
    function auditStartupNoticeVisible(audit) {
      const startup = audit && audit.lastStartup ? audit.lastStartup : null
      if (!startup || typeof startup.at !== 'number' || startup.at <= 0) return null
      if (Date.now() - startup.at > AUDIT_NOTICE_WINDOW_MS) return null
      if (auditNoticeAcknowledged(startup.at)) return null
      if (startup.applied + startup.skipped + startup.failed === 0) return null
      return startup
    }

    /** Whole days an entry has been in the trash (0 when unknown / just moved). */
    function trashAgeDays(oldestMovedAt) {
      if (typeof oldestMovedAt !== 'number' || !isFinite(oldestMovedAt) || oldestMovedAt <= 0) return 0
      const age = Date.now() - oldestMovedAt
      return age > 0 ? Math.floor(age / 86400000) : 0
    }

    /** One audit target row label, using the same resolution as queued entries. */
    function auditTargetsLabel(t, catalog, workspaceLabels, targets, max) {
      const list = Array.isArray(targets) ? targets : []
      const shown = list.slice(0, max)
      const hidden = list.length - shown.length
      const parts = []
      for (let i = 0; i < shown.length; i += 1) {
        parts.push(deferredTargetLabel(t, catalog, workspaceLabels, shown[i]))
      }
      if (hidden > 0) parts.push(plural(t, 'deferred.moreTargets', hidden))
      return parts.join(' · ')
    }

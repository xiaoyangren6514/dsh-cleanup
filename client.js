/**
 * dsh-cleanup — browser half.
 *
 * Classic browser script loaded by the Harness module loader. It owns:
 *   - the review dialog (`shell.overlay` for the context menus, plus an in-sheet copy that the
 *     settings page renders so its own deletions never dismiss the settings sheet),
 *   - the storage-cleanup settings page (`settings.section`),
 *   - two dangerous context-menu actions and their trash glyph,
 *   - its own `cleanup` locale namespace (zh + en, identical key sets),
 *   - its own stylesheet (`<style>` owned and removed on dispose).
 *
 * Only `require('react')` is used. No JSX, no build step, no @deepseek-ai imports.
 * The HTTP contract is the frozen one in SPEC.md §4; ids/slot names/orders are
 * frozen by SPEC.md §7. The UI never deletes on a single click: every destructive
 * request is preceded by a plan the user reviews, blockers disable the button,
 * and permanent deletion of a workspace directory additionally requires typing
 * the folder name.
 */
window.__ModuleLoader__.load({
  id: 'dsh-cleanup',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } = React

    const NS = 'cleanup'

    /** Frozen document-relative routes (SPEC §8). `fetch` takes no leading slash. */
    const ROUTE = {
      inventory: '/api/cleanup.inventory'.slice(1),
      measure: '/api/cleanup.measure'.slice(1),
      plan: '/api/cleanup.plan'.slice(1),
      delete: '/api/cleanup.delete'.slice(1),
      trashList: '/api/cleanup.trash.list'.slice(1),
      trashRestore: '/api/cleanup.trash.restore'.slice(1),
      trashPurge: '/api/cleanup.trash.purge'.slice(1),
      trashPurgeReview: '/api/cleanup.trash.purge.review'.slice(1),
      defer: '/api/cleanup.defer'.slice(1),
      deferredList: '/api/cleanup.deferred.list'.slice(1),
      deferredCancel: '/api/cleanup.deferred.cancel'.slice(1),
      deferredRequeue: '/api/cleanup.deferred.requeue'.slice(1),
      settingsGet: '/api/cleanup.settings.get'.slice(1),
      settingsSet: '/api/cleanup.settings.set'.slice(1),
      candidates: '/api/cleanup.candidates'.slice(1),
      // 0.6.0 surfaces (SPEC §4.10/§4.11).
      usage: '/api/cleanup.usage'.slice(1),
      open: '/api/cleanup.open'.slice(1),
    }

    /**
     * Legacy dwell for the rare zero-item/no-residue result that remains in the done view. Normal
     * successful deletes and clears close immediately with a toast (0.7.0).
     */
    const DONE_VISIBLE_MS = 8000
    /**
     * Ignore a confirming second activation for this long so a double click (or a held Enter key)
     * cannot purge. The armed control moves keyboard focus to its Cancel button, so this is the
     * second line of defence (0.7.0, P1-6).
     */
    const CONFIRM_COOLDOWN_MS = 800
    /**
     * Grace period before the sidebar expand/collapse-all toggle falls back to injecting a DOM
     * control: DSH 0.4 declares the official `sidebar.workspaces.header.action` slot, older Hosts
     * never do. 1.2s is long enough for the workspace plugin to declare its slot during boot.
     */
    const WORKSPACE_HEADER_FALLBACK_MS = 1200
    /**
     * Review selection edits update the UI immediately and are coalesced into one plan request
     * after this idle window (SPEC §9, 0.6.3 D). Rapid clicks must not queue one round trip each.
     */
    const PLAN_DEBOUNCE_MS = 350
    /**
     * Per-request deadlines (SPEC §8). A Host that never answers used to leave the page spinning
     * forever; every `request` now carries one of these and reports `transport: 'timeout'`.
     * Page-level reads are quick; planning/folding may walk a large history; deletion and
     * measurement legitimately take minutes on a big workspace.
     */
    const REQUEST_TIMEOUT_MS = 20000
    const PLAN_TIMEOUT_MS = 60000
    const LONG_REQUEST_TIMEOUT_MS = 600000
    /** UI-only page cap while the Host list may hold up to 2000 sessions. */
    const SESSION_PAGE_SIZE = 300
    /** Longest accepted Sessions search text; a title/`cwd` filter never needs more. */
    const SESSION_SEARCH_MAX = 200
    /** Workspace filter values for the Sessions tab (`''` = every Session). */
    const SESSION_WORKSPACE_ANY = ''
    const SESSION_WORKSPACE_UNGROUPED = '__ungrouped__'
    /** Max queued targets rendered per deferred entry before "and N more". */
    const DEFERRED_TARGETS_MAX = 4
    /** Host restore warnings shown under the Trash tab before the rest is dropped (SPEC §4.5). */
    const TRASH_RESTORE_WARNINGS_MAX = 3
    const TRASH_PAGE_SIZE = 100
    const TRASH_QUERY_DEBOUNCE_MS = 250
    /** Cleanup-wizard preview cap (SPEC §4.9 limit) and the plan's target cap. */
    const WIZARD_PREVIEW_LIMIT = 100
    const WIZARD_TARGET_MAX = 64
    /**
     * "Clear workspace sessions" runs through ordinary plans, and one plan holds at most 64
     * targets (Host §4.3), so the clear walks the workspace in batches of this size. A page of
     * candidates is the Host's §4.9 maximum; the clear refills from the next page when a page is
     * exhausted, and stops after CLEAR_MAX_ROUNDS pages as a safety net.
     */
    const CLEAR_BATCH_TARGETS = 64
    /**
     * The Host refuses a plan naming more than 64 targets (lib/engine.js `MAX_PLAN_TARGETS`).
     * The client checks the same bound before sending, so an oversized batch fails locally with
     * an actionable `TOO_MANY_TARGETS` instead of a doomed round trip; a workspace clear instead
     * trims the batch and keeps the rest queued.
     */
    const MAX_PLAN_TARGETS = 64
    const CLEAR_CANDIDATE_LIMIT = 500
    const CLEAR_MAX_ROUNDS = 40
    /**
     * A clear re-reads the workspace when a batch plan hits a target that vanished outside this
     * run (`UNKNOWN_SESSION`). The bound keeps a misbehaving/looping Host from walking forever.
     */
    const CLEAR_RESYNC_MAX = 2
    /** Debounce before re-asking the Host for candidate rows. */
    const WIZARD_DEBOUNCE_MS = 300
    /** Client-side bounds mirroring SPEC §4.9. */
    const WIZARD_MAX_OLDER_DAYS = 3650
    const WIZARD_MAX_MIN_BYTES = 1000000000000000
    /**
     * Blocker codes that a restart clears: DSH keeps an opened Agent (and its
     * session write handle) for the whole process lifetime, so these are safe to
     * queue for the next start. Any other blocker survives a restart, so queueing
     * would only fail again and must not be offered.
     */
    const DEFERRABLE_BLOCKER_CODES = { SESSION_LIVE: true, SESSION_RUNNING: true, WORKSPACE_HAS_LIVE_SESSIONS: true }
    /** `inventory.audit.recent` is capped at 10 by the Host; render at most that many. */
    const AUDIT_RECENT_MAX = 10
    /** The one-time "last start processed something" notice covers this recent a start. */
    const AUDIT_NOTICE_WINDOW_MS = 24 * 60 * 60 * 1000
    /** localStorage key holding the acknowledged startup timestamp (guarded everywhere). */
    const AUDIT_NOTICE_STORAGE_KEY = 'dsh-cleanup.auditStartupAck'
    /**
     * Session-usage opt-in (SPEC §10 "Usage (0.6.0)"). The key is plugin-owned; every access is
     * wrapped so a browser that blocks localStorage cannot break the page (default: off).
     */
    const USAGE_PREF_STORAGE_KEY = 'dsh-cleanup.usageEnabled'
    /** Plugin-owned page-layout preferences (tab/sort/filter/limit); never selection or drafts. */
    const PAGE_PREFS_STORAGE_KEY = 'dsh-cleanup.pagePrefs'
    /** Values accepted when restoring `pagePrefs`; anything else falls back to the page defaults. */
    const PAGE_PREFS_TABS = ['workspaces', 'sessions', 'trash', 'settings']
    const PAGE_PREFS_SORTS = ['newest', 'oldest', 'largest', 'usage', 'inactive']
    const PAGE_PREFS_FILTERS = ['all', 'archived', 'active']
    const PAGE_PREFS_WORKSPACE_MAX = 200
    const PAGE_PREFS_LIMIT_MAX = 2000
    /** Host limit for one `POST api/cleanup.usage` request (SPEC §4.10). */
    const USAGE_CHUNK_MAX = 200
    /** Ids per `POST api/cleanup.measure` request while a page measures (0.6.3 F). */
    const MEASURE_CHUNK_SIZE = 200
    /** Cache-hit rates are shown rounded to whole percent. */
    const USAGE_PERCENT_FORMAT = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
    /** Tokens below this are printed verbatim; above it the compact k/M form is used. */
    const USAGE_COMPACT_STEP = 1000
    /** One mebibyte; byte-valued settings are edited in MB. */
    const BYTES_PER_MB = 1024 * 1024
    /**
     * Client-side bounds for the editable settings (SPEC §4.8). The Host validates the
     * same ranges; checking here keeps an invalid value from ever leaving the browser.
     */
    const SETTINGS_NUMERIC_BOUNDS = {
      maxScanEntries: { min: 1, max: 5000000, integer: true },
      scanTimeoutMs: { min: 1, max: 600000, integer: true },
      planTtlMs: { min: 1000, max: 86400000, integer: true },
      maxPlans: { min: 1, max: 1000, integer: true },
      auditMaxBytes: { min: 0, max: 1073741824, integer: true },
      trashRetentionDays: { min: 0, max: 3650, integer: true },
      trashMaxBytes: { min: 0, max: 1000000000000000, integer: true },
    }
    /** Editable settings in display order; `trashRoot` is read-only and not saved. */
    const SETTINGS_BOOLEAN_FIELDS = ['allowPermanentDeletion', 'auditEnabled', 'gitSafetyCheck']
    const SETTINGS_ADVANCED_FIELDS = ['maxScanEntries', 'scanTimeoutMs', 'planTtlMs', 'maxPlans']
    // ------------------------------------------------------------------ copy

    const zh = {
      'section.label': '存储清理',
      'page.title': '存储清理',
      'page.intro': '删除前会先复核范围。工作区目录与清空会话默认移入回收站；会话删除默认永久删除，可在复核时改选。',
      'page.refresh': '刷新',
      'page.measure': '测量大小',
      'page.footer.note': '回收站不会自动清理，可随时恢复；彻底删除无法撤销。',
      'summary.workspaces': '工作区 {count}',
      'summary.sessions': '会话 {count}',
      'summary.trash': '回收站 {count} 项 · {size}',
      'summary.deferred': '待删 {count}',
      'summary.updatedAt': '数据更新于 {time}',
      'page.truncated': '会话数量已达上限，列表只显示了一部分。',
      'page.truncated.cap': '会话数量已达上限（{count} 条），列表只显示了一部分。',
      'page.loading': '正在加载…',
      'page.error': '加载失败',
      'page.empty.workspaces': '还没有已注册的工作区。',
      'workspace.search': '搜索工作区',
      'workspace.searchHint': '名称或路径',
      'workspace.showSessions': '查看「{title}」的会话（{count}）',
      'workspace.showSessionsAtLeast': '查看「{title}」的会话（至少 {count} 个，会话列表已截断）',
      'workspace.sessionsIncomplete': '会话数未完整统计',
      'workspace.measureHint': '还没有大小数据。点击上方的测量按钮后，较大的工作区会排在前面。',
      'sessions.resetFilters': '清除全部筛选',
      'workspace.noMatches': '没有匹配的工作区。',
      'workspace.sort.registry': '工作区顺序',
      // Sidebar workspace header controls (DSH ui-workspace) — label and hover tooltip.
      'sidebar.expandAllProjects': '展开全部项目',
      'sidebar.collapseAllProjects': '收起全部项目',
      'page.empty.sessions': '还没有会话记录。',
      'page.empty.sessionsFiltered': '没有符合当前筛选条件的会话。',
      'page.empty.trash': '回收站是空的。',
      'page.select': '选择',
      'page.selectedCount_one': '已选择 {count} 项',
      'page.selectedCount_other': '已选择 {count} 项',
      'selection.capNotice': '一次复核最多 64 项；请先删除已选项，或用“按规则选择”分批处理。',
      'page.showMore_one': '显示更多（还有 {count} 项）',
      'page.showMore_other': '显示更多（还有 {count} 项）',
      'tab.workspaces': '工作区',
      'tab.sessions': '会话',
      'tab.trash': '回收站',
      'tab.settings': '清理设置',
      'settings.group.deletion': '删除权限',
      'settings.group.trash': '回收站',
      'settings.group.audit': '审计日志',
      'settings.group.advanced': '高级',
      'settings.field.allowPermanentDeletion': '允许永久删除',
      'settings.field.allowPermanentDeletionHint': '关闭后只能把目标移入回收站',
      'settings.field.trashRetentionDays': '回收站保留天数',
      'settings.field.trashRetentionDaysHint': '最旧条目超过该天数时提示清理；0 = 关闭提醒',
      'settings.field.trashMaxBytes': '回收站大小上限（MB）',
      'settings.field.trashMaxBytesHint': '超过该大小时提示清理；0 = 关闭提醒',
      'settings.field.auditEnabled': '记录删除审计日志',
      'settings.field.auditEnabledHint': '记录删除、跳过、恢复、清空与队列操作',
      'settings.field.auditMaxBytes': '审计日志大小上限（MB）',
      'settings.field.auditMaxBytesHint': '超过后轮换为 audit.jsonl.1；0 = 不轮换',
      'settings.field.maxScanEntries': '扫描条目上限',
      'settings.field.maxScanEntriesHint': '单次目录扫描最多处理的条目数',
      'settings.field.scanTimeoutMs': '扫描超时（毫秒）',
      'settings.field.scanTimeoutMsHint': '单次目录扫描的时间上限',
      'settings.field.planTtlMs': '检查结果有效期（毫秒）',
      'settings.field.planTtlMsHint': '删除计划创建后多长时间内有效',
      'settings.field.maxPlans': '保留的检查结果数',
      'settings.field.maxPlansHint': '超出后最早的检查结果会被丢弃',
      'settings.field.trashRoot': '回收站位置',
      'settings.field.trashRootHint': '修改后已有回收站条目会留在旧位置，不会迁移',
      'settings.field.notEditable': '只读',
      'settings.field.gitSafetyCheck': '检查 Git 未提交/未推送内容',
      'settings.field.gitSafetyCheckHint': '删除工作区目录前只读检查 git 状态；只会警告，不会阻止删除',
      'settings.reset': '重置为默认值',
      'settings.resetHint': '点击“保存”后生效',
      'settings.save': '保存',
      'settings.unchanged': '没有需要保存的修改',
      'settings.notWritable': '设置文件当前不可写，修改只会在本次运行生效',
      'settings.saving': '正在保存…',
      'settings.saved': '已保存',
      'settings.savedVolatile': '已保存，仅本次运行生效（无法写入设置文件）',
      'settings.persistError': '写入设置文件失败：{message}',
      'settings.error.number': '{label}必须是数字',
      'settings.error.integer': '{label}必须是整数',
      'settings.error.range': '{label}必须在 {min} 到 {max} 之间',
      'settings.error.saveFailed': '保存失败，请重试',
      'trash.retention.title': '回收站超过建议上限',
      'trash.retention.capacity': '当前占用 {size}，超过上限 {max}',
      'trash.retention.capacityGeneric': '当前占用 {size}，超过配置的大小上限',
      'trash.retention.age_one': '最旧条目已保留 {days} 天，超过保留期 {maxDays} 天',
      'trash.retention.age_other': '最旧条目已保留 {days} 天，超过保留期 {maxDays} 天',
      'trash.retention.ageGeneric_one': '最旧条目已保留 {days} 天，超过保留期提醒阈值',
      'trash.retention.ageGeneric_other': '最旧条目已保留 {days} 天，超过保留期提醒阈值',
      'trash.retention.note': '回收站不会自动清理。你可以选择要彻底删除的条目。',
      'trash.retention.filtered': '此提醒针对整个回收站。清除搜索后可清理最旧条目。',
      'trash.retention.manual': '没有可直接建议清理的条目，请手动选择“彻底删除”。',
      'trash.retention.purgeSuggested_one': '清理最旧条目（{count} 项）',
      'trash.retention.purgeSuggested_other': '清理最旧条目（{count} 项）',
      'trash.retention.armed_one': '将彻底删除最旧的 {count} 项，无法撤销。',
      'trash.retention.armed_other': '将彻底删除最旧的 {count} 项，无法撤销。',
      'trash.purgeRetryNotice_one': '将彻底删除上次失败的 {count} 项，无法撤销。',
      'trash.purgeRetryNotice_other': '将彻底删除上次失败的 {count} 项，无法撤销。',
      'deferred.retained.title': '上次未完成',
      'deferred.retained.empty': '没有未完成的条目。',
      'deferred.retainedNotice_one': '另有 {count} 项上次未完成',
      'deferred.retainedNotice_other': '另有 {count} 项上次未完成',
      'deferred.retainedAt': '处理于 {time}',
      'deferred.retained.requeue': '重新安排',
      'deferred.retained.requeueConfirm': '确认重新安排',
      'deferred.retained.forget': '不再重试（移出队列）',
      'deferred.retained.forgetConfirm': '确认移出队列',
      'deferred.retained.requeueArmed': '已选择重新安排该条目，再次点击确认',
      'deferred.retained.forgetArmed': '已选择移出队列，再次点击确认',
      'deferred.retained.forgetArmedNamed': '已选择将 {target} 移出队列，再次点击确认',
      'deferred.retained.requeued_one': '已重新安排 {count} 项',
      'deferred.retained.requeued_other': '已重新安排 {count} 项',
      'deferred.retained.forgotten_one': '已移出队列 {count} 项',
      'deferred.retained.forgotten_other': '已移出队列 {count} 项',
      'audit.title': '最近删除',
      'audit.health.unhealthy': '审计日志写入异常，最近的错误：{error}',
      'audit.health.rotation': '审计日志轮转失败（日志会继续增长）：{error}',
      'audit.items': '共 {count} 项 · {failed} 项失败',
      'audit.entries': '回收站条目 {count} 项',
      'audit.items_partial': '显示 {shown} / 共 {total} 项 · {failed} 项失败',
      'audit.entries_partial': '回收站条目 显示 {shown} / 共 {total} 项',
      'audit.empty': '还没有删除记录。',
      'audit.lastStartup': '上次启动处理（{time}）：已应用 {applied} · 跳过 {skipped} · 失败 {failed}',
      'audit.source.startup': '启动时',
      'audit.source.immediate': '手动',
      'audit.action.delete': '删除',
      'audit.action.skip': '跳过',
      'audit.action.defer': '安排删除',
      'audit.action.requeue': '重新安排',
      'audit.action.cancel': '取消队列',
      'audit.action.restore': '恢复',
      'audit.action.purge': '清空',
      'audit.action.startupRun': '启动处理',
      'audit.action.unknown': '操作',
      'audit.status.trashed': '已移入回收站',
      'audit.status.deleted': '已删除',
      'audit.status.failed': '失败',
      'audit.status.skipped': '已跳过',
      'audit.status.queued': '已排队',
      'audit.status.requeued': '已重新安排',
      'audit.status.cancelled': '已取消',
      'audit.status.done': '完成',
      'audit.status.restored': '已恢复',
      'audit.status.purged': '已清空',
      'audit.status.unknown': '未知状态',
      'audit.notice.title': '上次启动的处理结果',
      'audit.notice.body': '已应用 {applied} · 跳过 {skipped} · 失败 {failed}',
      'audit.notice.link': '查看清理设置',
      'audit.notice.dismiss': '知道了',
      'measure.button': '测量',
      'measure.matches': '测量匹配项',
      'measure.again': '重新测量',
      'measure.relative': '条形长度以列表中最大已知值 {size} 为基准',
      'measure.stopping': '本批完成后停止',
      'measure.measuring': '测量中…',
      'measure.progress': '测量中… {done}/{total}',
      'measure.stop': '停止测量',
      'measure.stopped': '已停止测量，已测得的大小已保留。',
      'measure.unmeasured': '未测量',
      'measure.truncated': '统计达到扫描上限，实际大小更大',
      'count.file_one': '{count} 个文件',
      'count.file_other': '{count} 个文件',
      'count.dir_one': '{count} 个目录',
      'count.dir_other': '{count} 个目录',
      'workspace.sessions_one': '{count} 个会话',
      'workspace.sessions_other': '{count} 个会话',
      'workspace.extraDirectories_one': '另含 {count} 个目录',
      'workspace.extraDirectories_other': '另含 {count} 个目录',
      'workspace.extraDirectoriesHint': '这些附加目录使该工作区无法删除；请在 DSH 的“编辑工作区”中移除后再试。',
      'badge.missing': '缺失',
      'badge.unsafe': '不安全',
      'badge.running': '运行中',
      'badge.live': '已打开',
      'badge.archived': '归档',
      'badge.subagent': '子代理',
      'badge.notDeletable': '不可删除',
      'session.untitled': '未命名会话',
      'action.delete': '删除…',
      'action.deleteDirectory': '删除目录…',
      'action.clearSessions': '清空会话…',
      'action.viewBlockers': '查看阻塞原因',
      'action.deleteSelected_one': '删除选中 ({count})',
      'action.deleteSelected_other': '删除选中 ({count})',
      'action.deleteSelectedWorkspaces_one': '删除所选工作区 ({count})',
      'action.deleteSelectedWorkspaces_other': '删除所选工作区 ({count})',
      'action.clearSelection': '取消选择',
      'action.restore': '恢复',
      'action.purge': '彻底删除',
      'action.purgeConfirm': '确认彻底删除',
      'action.undoDelete': '撤销删除',
      'action.cancelUndo': '取消撤销',
      'action.retryFailedRestore_one': '重试失败的 {count} 项恢复',
      'action.retryFailedRestore_other': '重试失败的 {count} 项恢复',
      'action.reviewFailedItems_one': '复核失败项（{count}）',
      'action.reviewFailedItems_other': '复核失败项（{count}）',
      'action.openTrash': '打开回收站',
      'action.trimToLimit': '保留前 64 项并重新复核',
      'action.stopAfterBatch': '完成本批后停止',
      'dialog.clear.stopRequested': '将在本批完成后停止',
      'dialog.clear.stopAfterBatch': '在当前批次结束后停止，不再继续下一批',
      'action.clearSearch': '清除搜索',
      'action.restoreSibling': '恢复为副本',
      'action.emptyTrash': '清空回收站',
      'action.emptyTrashConfirm': '确认清空回收站',
      'action.cancel': '取消',
      'action.retry': '重试',
      'action.close': '关闭',
      'action.done': '完成',
      'a11y.rowAction': '{action}：{title}',
      'trash.summary_one': '共 {count} 项 · {size}',
      'trash.summary_other': '共 {count} 项 · {size}',
      'trash.matches_one': '匹配 {count} 项 · {size}',
      'trash.matches_other': '匹配 {count} 项 · {size}',
      'trash.movedAt': '移入时间',
      'trash.search': '搜索回收站',
      'trash.sort.newest': '最近移入',
      'trash.sort.oldest': '最早移入',
      'trash.sort.title': '名称',
      'trash.noMatches': '没有匹配的回收站条目。',
      'trash.listTruncated': '还有条目未显示。',
      'trash.pagination': '回收站分页',
      'trash.previousPage': '上一页',
      'trash.nextPage': '下一页',
      'trash.pageRange': '第 {first}–{last} 项，共 {total} 项',
      'trash.purgePreviewLoading': '正在统计本次清空的条目…',
      'trash.purgeReviewed': '将彻底删除本次预览中的 {count} 项，已知大小 {size}。此操作无法撤销。',
      'trash.purgeMissing': '{count} 项已不存在或发生变化',
      'trash.purgeFailed': '{count} 项清理失败',
      'trash.purgeFailureDetails': '查看清理失败项',
      'trash.purgeFailureLimit': '此处列出前 {count} 个失败项。',
      'trash.purgeRetryFailed': '重试清理失败项',
      'trash.partialPurge': '彻底删除未完成。可继续清理残留文件。',
      'trash.restored.workspaceAttached': '已恢复会话的工作区归属',
      'trash.restored.order': '已恢复相对顺序',
      'trash.restored.members': '已恢复 {attached} / {total} 个会话的工作区归属',
      'warn.RESTORE_ORDER_UNSUPPORTED': '此宿主无法恢复工作区的排列顺序。',
      'warn.RESTORE_ORDER_FAILED': '工作区的排列顺序未能恢复。',
      'warn.RESTORE_ORDER_ANCHOR_MISSING': '原相邻工作区已不存在，无法还原原来的顺序。',
      'warn.RESTORE_MEMBER_ATTACH_FAILED': '部分会话未能恢复到原工作区。',
      'warn.RESTORE_MEMBER_ORDER_UNSUPPORTED': '此宿主无法恢复工作区内的会话顺序。',
      'warn.RESTORE_MEMBER_ORDER_FAILED': '部分会话的原顺序未能恢复。',
      'trash.parentSession': '父会话 {id}',
      'trash.restored.reRegistered': '已重新注册工作区',
      'trash.restored.statePinned': '置顶状态已恢复',
      'trash.restored.stateArchived': '归档状态已恢复',
      'warn.RESTORE_REGISTER_UNSUPPORTED': '工作区未重新注册：当前 Host 不支持重新注册工作区。',
      'warn.RESTORE_REGISTER_FAILED': '工作区未重新注册：注册失败，详见 Host 说明。',
      'warn.RESTORE_SESSION_ID_MISSING': '会话的置顶/归档状态未恢复：回收站条目未记录会话 ID。',
      'warn.RESTORE_PIN_UNSUPPORTED': '会话的置顶状态未恢复：当前 Host 不支持重新置顶。',
      'warn.RESTORE_PIN_FAILED': '会话的置顶状态未恢复：操作失败，详见 Host 说明。',
      'warn.RESTORE_ARCHIVE_UNSUPPORTED': '会话的归档状态未恢复：当前 Host 不支持重新归档。',
      'warn.RESTORE_ARCHIVE_FAILED': '会话的归档状态未恢复：操作失败，详见 Host 说明。',
      'warn.RESTORE_STATE_UNREADABLE': '文件已恢复，但记录的注册状态未能应用。',
      'trash.restored.to': '恢复到 {path}',
      'trash.restoreUnavailable': '无法恢复',
      'trash.purgeArmed': '将彻底删除「{title}」，此操作无法撤销。',
      'trash.announce.restored': '已从回收站恢复：{title}',
      'trash.announce.purged_one': '已从回收站永久删除 {count} 项。',
      'trash.announce.purged_other': '已从回收站永久删除 {count} 项。',
      'deferred.section': '待删除安排',
      'deferred.notice_one': '{count} 个待删除安排 · 下次启动 DSH 时自动执行',
      'deferred.notice_other': '{count} 个待删除安排 · 下次启动 DSH 时自动执行',
      'deferred.show': '查看',
      'deferred.hide': '收起',
      'deferred.cancelAll': '取消全部删除安排',
      'deferred.cancelAllConfirm': '确认取消全部安排',
      'deferred.cancelEntry': '取消此删除安排',
      'deferred.cancelEntryConfirm': '确认取消此安排',
      'deferred.cancelConfirm': '确认取消',
      'deferred.cancelArmed': '已进入确认状态：再次激活将取消该待删除安排。',
      'deferred.cancelAllArmed': '已进入确认状态：再次激活将取消全部待删除安排。',
      'deferred.cancelled_one': '已取消 {count} 个待删除安排。',
      'deferred.cancelled_other': '已取消 {count} 个待删除安排。',
      'deferred.entryTitle_one': '{count} 个目标',
      'deferred.entryTitle_other': '{count} 个目标',
      'deferred.workspaceTarget': '工作区 {id}',
      'deferred.moreTargets_one': '另有 {count} 个目标',
      'deferred.moreTargets_other': '另有 {count} 个目标',
      'deferred.queuedAt': '安排于 {time}',
      'deferred.mode': '删除方式：{mode}',
      'deferred.listTargets_one': '共 {count} 个目标',
      'deferred.listTargets_other': '共 {count} 个目标',
      'deferred.lastRun_one': '上次启动已处理 {count} 个安排，共涉及 {items}',
      'deferred.lastRun_other': '上次启动已处理 {count} 个安排，共涉及 {items}',
      'deferred.lastRunItems_one': '{count} 个目标',
      'deferred.lastRunItems_other': '{count} 个目标',
      'deferred.lastRunSkipped_one': '{count} 个安排被跳过',
      'deferred.lastRunSkipped_other': '{count} 个安排被跳过',
      'deferred.lastRunFailed_one': '{count} 个安排失败',
      'deferred.lastRunFailed_other': '{count} 个安排失败',
      'deferred.persistenceError': '队列写入失败：{error}',
      'deferred.showDetails': '查看未成功的记录',
      'deferred.hideDetails': '收起未成功的记录',
      'deferred.status.skipped': '已跳过',
      'deferred.status.failed': '失败',
      'deferred.status.trashed': '已移入回收站（部分失败）',
      'deferred.status.deleted': '已删除（部分失败）',
      'deferred.loading': '正在加载待删除安排…',
      'deferred.empty': '没有待删除安排。',
      'sessions.sort.label': '排序',
      'sessions.workspaceFilter': '工作区',
      'sessions.workspaceFilter.all': '全部工作区',
      'sessions.workspaceFilter.ungrouped': '未分组',
      'sessions.sort.newest': '最新更新',
      'sessions.sort.oldest': '最旧更新',
      'sessions.sort.largest': '大小从大到小',
      'sessions.sort.inactive': '最久未活动',
      'sessions.sort.largestHint': '按已知大小排序，未知大小排在最后。',
      'measure.logSnapshot': '会话日志文件大小',
      'measure.sharedStorage': '无独立日志大小',
      'trash.restored.membersOmitted_one': '{count} 个会话超出成员记录上限',
      'trash.restored.membersOmitted_other': '{count} 个会话超出成员记录上限',
      'sessions.wizard.partialSummary': '至少匹配 {count} 个会话 · {size}',
      'sessions.usage.partial': '用量不完整',
      'sessions.filter.label': '归档状态',
      'sessions.filter.all': '全部会话',
      'sessions.filter.archived': '仅归档会话',
      'sessions.filter.active': '隐藏归档会话',
      'sessions.searchLabel': '搜索',
      'sessions.searchPlaceholder': '标题、ID 或路径',
      'sessions.countLine': '已显示 {shown} / 共 {total}',
      'sessions.countLineMatched': '已显示 {shown} / 共 {total} · 匹配 {matched}',
      'sessions.emptySearch': '没有匹配的会话。',
      'sessions.lastActivity': '最近活动 {time}',
      'sessions.createdAtTitle': '创建于 {time}',
      'sessions.wizard.action': '按规则选择',
      'sessions.wizard.close': '收起筛选规则',
      'sessions.wizard.title': '按规则选择会话',
      'sessions.wizard.legend': '筛选规则',
      'sessions.wizard.scope': '预览只使用下方规则。列表中的搜索词和「未分组」筛选不适用于此处。',
      'sessions.wizard.olderThanDays': '早于（天）',
      'sessions.wizard.olderThanDaysHint': '0 = 不限',
      'sessions.wizard.inactiveForDays': '日志无写入超过（天）',
      'sessions.wizard.inactiveForDaysHint': '0 = 不限；按最近日志写入时间，与创建时间无关',
      'sessions.wizard.archived': '归档状态',
      'sessions.wizard.archived.all': '全部',
      'sessions.wizard.archived.only': '仅归档',
      'sessions.wizard.archived.exclude': '排除归档',
      'sessions.wizard.minBytes': '至少大小（MB）',
      'sessions.wizard.minBytesHint': '0 = 不限',
      'sessions.wizard.workspace': '工作区',
      'sessions.wizard.workspace.any': '任意工作区',
      'sessions.wizard.workspaceUnknown': '未知工作区',
      'sessions.wizard.origin': '来源',
      'sessions.wizard.origin.all': '全部',
      'sessions.wizard.origin.root': '根会话',
      'sessions.wizard.origin.subagent': '子代理',
      'sessions.wizard.requireDeletable': '只显示可直接删除的',
      'sessions.wizard.excludePinned': '排除置顶会话',
      'sessions.wizard.badge.pinned': '置顶',
      'sessions.wizard.quick': '快速规则',
      'sessions.wizard.quick.archivedInactive': '已归档且 90 天无日志活动',
      'sessions.wizard.quick.largeUnpinned': '至少 100MB 且未置顶',
      'sessions.wizard.sort': '排序',
      'sessions.wizard.sort.oldest': '最旧优先',
      'sessions.wizard.sort.largest': '最大优先',
      'sessions.wizard.capNote': '每页最多预览 {limit} 项；复核计划最多包含本页的 {max} 个目标',
      'sessions.wizard.idle': '调整规则后会预览匹配的会话',
      'sessions.wizard.loading': '正在筛选…',
      'sessions.wizard.error': '筛选失败',
      'sessions.wizard.empty': '没有符合规则的会话',
      'sessions.wizard.summary_one': '共 {count} 项 · 已知 {size}',
      'sessions.wizard.summary_other': '共 {count} 项 · 已知 {size}',
      'sessions.wizard.announce_one': '找到 {count} 个符合条件的会话 · 已知 {size}',
      'sessions.wizard.announce_other': '找到 {count} 个符合条件的会话 · 已知 {size}',
      'sessions.wizard.truncated': '已截断，仅显示前 {limit} 项',
      'sessions.wizard.lowerBound': '部分会话大小未知，合计是最小值',
      'sessions.wizard.unknownSizes': '其中 {count} 项未测量大小，合计为下限；可在会话页测量后刷新',
      'sessions.wizard.activityUnknown': '有 {count} 项日志活动时间未知，未按活跃期过滤',
      'sessions.wizard.activityTruncated': '日志活动扫描已截断，部分会话未检查',
      'sessions.wizard.selectAll': '全选可删除项（最多 {max} 项）',
      'sessions.wizard.selectedCount_one': '已选 {count} 项',
      'sessions.wizard.selectedCount_other': '已选 {count} 项',
      'sessions.wizard.capWarning_one': '共 {count} 项匹配，本页最多复核 {max} 项',
      'sessions.wizard.capWarning_other': '共 {count} 项匹配，本页最多复核 {max} 项',
      'sessions.wizard.selectCap': '最多选择 {max} 项',
      'sessions.wizard.review_one': '复核并删除（{count}）',
      'sessions.wizard.review_other': '复核并删除（{count}）',
      'sessions.wizard.age_one': '{days} 天前',
      'sessions.wizard.age_other': '{days} 天前',
      'sessions.wizard.createdAge_one': '创建于 {days} 天前',
      'sessions.wizard.createdAge_other': '创建于 {days} 天前',
      'sessions.wizard.activityAge_one': '最近日志写入 {days} 天前',
      'sessions.wizard.activityAge_other': '最近日志写入 {days} 天前',
      'sessions.wizard.activitySource': '依据 {source}',
      'sessions.wizard.pageRange': '第 {from}–{to} 项，共 {total} 项',
      'sessions.wizard.prevPage': '上一页',
      'sessions.wizard.nextPage': '下一页',
      'common.none': '—',
      'common.working': '处理中…',
      'error.network': '网络请求失败，请检查连接后重试。',
      'error.badResponse': '服务器返回了无法解析的响应。',
      'error.purgeReviewUnavailable': '当前 Host 尚未提供清空回收站复核。请在 Host 更新后重试。',
      'error.RULE_FILTERS_UNAVAILABLE': '当前 Host 尚不支持按日志活动或置顶状态筛选。请在 Host 更新后重试。',
      'error.timeout': '操作超时，请重试；删除可能仍在后台执行，请先刷新核对。',
      'error.unknown': '操作失败，请重试。',
      'error.CANCELLED': '请求已取消；剩余目标未处理。',
      'dialog.title.session': '删除会话',
      'dialog.title.workspace': '删除工作区目录',
      'dialog.title.mixed': '删除所选项目',
      'dialog.title.workspaceSessions': '清空工作区会话',
      'dialog.targets.count_one': '共 {count} 项',
      'dialog.targets.count_other': '共 {count} 项',
      'dialog.select.count_one': '已选择 {count} / {total} 项',
      'dialog.select.count_other': '已选择 {count} / {total} 项',
      'dialog.select.all': '全选',
      'dialog.select.invert': '反选',
      'dialog.select.required': '请至少选择一个目标',
      'dialog.select.excluded': '已取消选择，不会删除',
      'dialog.select.pending': '重新规划中…',
      'dialog.groups.show': '展开',
      'dialog.groups.hide': '收起',
      'dialog.groups.descendants_one': '{count} 个子代理会话',
      'dialog.groups.descendants_other': '{count} 个子代理会话',
      'dialog.groups.swept_one': '{count} 个目录内会话',
      'dialog.groups.swept_other': '{count} 个目录内会话',
      'dialog.planning': '正在检查…',
      'dialog.replanning': '正在重新检查…',
      'dialog.deleting': '正在删除…',
      'dialog.deleting.elapsed_one': '已用时 {seconds} 秒',
      'dialog.deleting.elapsed_other': '已用时 {seconds} 秒',
      'dialog.deleting.items_one': '正在删除 {count} 项',
      'dialog.deleting.items_other': '正在删除 {count} 项',
      'dialog.deleting.button_one': '删除中（{seconds} 秒）',
      'dialog.deleting.button_other': '删除中（{seconds} 秒）',
      'dialog.section.targets': '将删除以下内容',
      'dialog.section.warnings': '注意',
      'dialog.section.blockers': '无法删除',
      'dialog.mode.label': '删除方式',
      'dialog.mode.trash': '移入回收站（可恢复）',
      'dialog.mode.perm': '永久删除（不可恢复）',
      'dialog.mode.permDisabled': '当前配置已禁用永久删除',
      'dialog.mode.permMulti': '每份计划只能永久删除一个工作区目录；批量删除请选择回收站模式。',
      'dialog.mode.permAutoTrash': '永久删除一次只允许一个工作区目录；已自动改为移入回收站。',
      'dialog.mode.permDisabledNotice': '永久删除已被当前清理设置禁用，已自动改为移入回收站。',
      'dialog.mode.trashHint': '目标会移动到回收站，之后可在“存储清理 → 回收站”中恢复。',
      'dialog.mode.permHint': '永久删除不进入回收站，无法撤销，请确认已经备份。',
      'toast.deleteTrash_one': '已移入回收站 {count} 项，共 {size}',
      'toast.deleteTrash_other': '已移入回收站 {count} 项，共 {size}',
      'toast.deletePermanent_one': '已永久删除 {count} 项，共 {size}',
      'toast.deletePermanent_other': '已永久删除 {count} 项，共 {size}',
      'toast.deleteMixed_one': '已移入回收站 {trashed} 项、永久删除 {perm} 项（共 {count} 项，{size}）',
      'toast.deleteMixed_other': '已移入回收站 {trashed} 项、永久删除 {perm} 项（共 {count} 项，{size}）',
      'toast.forceNote': '；强制删除会关闭本进程中的会话并移除日志',
      'toast.cachePending_one': '；{count} 项投影缓存未清理',
      'toast.cachePending_other': '；{count} 项投影缓存未清理',
      'toast.undoFailed': '撤销删除失败，请到回收站重试',
      'dialog.includeSessions': '同时删除该目录内的会话记录',
      'dialog.includeDescendants': '同时删除子代理会话',
      'dialog.descendants.autoOff': '已自动关闭「同时删除子代理会话」：取消勾选的子代理会话必须保留。重新勾选子代理会话后可再开启。',
      'dialog.confirm.label': '请输入文件夹名称“{name}”以确认永久删除',
      'dialog.confirm.placeholder': '文件夹名称',
      'dialog.confirm.mismatch': '输入的文件夹名称不匹配',
      'dialog.typedReset': '复核目标已变化，之前输入的文件夹名称已清空，请重新输入。',
      'dialog.force.toggle': '强制删除正在使用的会话',
      'dialog.force.hint': '仅对已打开但未运行的本地会话生效；开启后会先关闭本次进程中的会话，再删除日志。运行中的会话、以及另一个 DSH 进程正在写入的会话仍需先停止或等待对方关闭。',
      'dialog.force.active': '已开启强制删除。删除前会关闭本次进程中的这些会话，然后移除日志；它们会立即从当前窗口的会话列表消失。',
      'dialog.force.warning': '以下会话正在使用，将被关闭并删除：',
      'dialog.force.affected_one': '涉及 {count} 个会话',
      'dialog.force.affected_other': '涉及 {count} 个会话',
      'dialog.force.runningBlocked': '仍有会话正在运行，不能强制删除；请先停止它。',
      'dialog.force.doneNote': '强制删除已关闭本次进程中的会话并移除日志。',
      'dialog.footer.delete': '删除',
      'dialog.footer.clear': '清空会话',
      'dialog.footer.forceDelete': '强制删除',
      'dialog.footer.deletePermanent': '永久删除（不可恢复）',
      'dialog.footer.deleteTrash': '移入回收站',
      'dialog.footer.clearTrash': '清空会话（移入回收站）',
      'dialog.footer.clearPermanent': '永久清空会话',
      'dialog.footer.forceDeletePermanent': '强制永久删除',
      'dialog.permAck': '我了解将永久删除 {count} 个会话日志（含子代理），无法恢复',
      'dialog.permAckPlain': '我了解将永久删除 {count} 个会话日志，无法恢复',
      'dialog.timeoutRefresh': '刷新库存并重新复核',
      'dialog.items.workspace': '工作区目录',
      'dialog.items.session': '会话',
      'dialog.items.subagent': '子代理会话',
      'dialog.items.truncated': '统计达到扫描上限，大小只是下限',
      'dialog.item.meta': '{size} · {files} · {dirs}',
      'dialog.item.metaFiles': '{size} · {files}',
      'dialog.totals': '合计 {size} · {files} · {dirs}',
      'dialog.space.trash': '移入回收站的内容会继续占用磁盘空间。',
      'dialog.space.permanent': '实际释放空间取决于文件系统的磁盘占用。',
      'dialog.totalsRefreshing': '正在重新计算复核结果…',
      'dialog.expires': '本次检查结果在 {time} 前有效',
      'dialog.blocker.hint': '请先处理上面的问题，然后重试。',
      'dialog.blocker.affected': '涉及 {count} 项',
      'dialog.blocker.sharedStorage': '此会话存储在共享库中，无法单独删除日志。',
      'dialog.blocker.sessionHeld.title': '本次启动内无法删除',
      'dialog.blocker.sessionHeld.liveItem': '该会话已在本次启动中打开；DSH 会持有它的写入句柄，直到进程退出。',
      'dialog.blocker.sessionHeld.runningItem': '该会话正在运行；DSH 会持有它的写入句柄，直到进程退出。',
      'dialog.blocker.sessionHeld.workspaceItem': '该目录中有在本次启动中打开的会话；DSH 会持有它们的写入句柄，直到进程退出。',
      'dialog.blocker.sessionHeld.body': '所以本次启动内无法删除它。可以选择“{schedule}”，或“{cancel}”本次不处理。',
      'dialog.defer.action': '安排下次启动删除',
      'dialog.defer.actionShort': '安排下次启动删除',
      'dialog.defer.unavailable': '还有其他类型的阻塞不会因重启而消失，因此不能安排到下次启动处理。',
      'dialog.deferring': '正在安排…',
      'dialog.deferred.title': '已安排删除',
      'dialog.deferred.summary_one': '已安排：重启 DSH 后自动删除 {count} 项',
      'dialog.deferred.summary_other': '已安排：重启 DSH 后自动删除 {count} 项',
      'dialog.deferred.mode': '删除方式：{mode}',
      'dialog.deferred.queue_one': '队列中现有 {count} 个待删除安排',
      'dialog.deferred.queue_other': '队列中现有 {count} 个待删除安排',
      'dialog.deferred.replaced': '已覆盖之前针对同一组目标的安排。',
      'dialog.deferred.note': '可以在“存储清理”页面查看或取消这些安排。',
      'dialog.done.title': '删除完成',
      'dialog.done.summary_one': '已删除 {count} 项，共 {size}',
      'dialog.done.summary_other': '已删除 {count} 项，共 {size}',
      'dialog.done.allFailedSummary_one': '{count} 项失败，没有删除任何内容。',
      'dialog.done.allFailedSummary_other': '{count} 项失败，没有删除任何内容。',
      'dialog.done.trashed': '已移入回收站：{path}',
      'dialog.done.trashedMany': '已移入回收站（{count} 项）：',
      'dialog.done.trashedMore_one': '另有 {count} 项，可在“存储清理 → 回收站”中查看。',
      'dialog.done.trashedMore_other': '另有 {count} 项，可在“存储清理 → 回收站”中查看。',
      'dialog.done.note': '可在“存储清理 → 回收站”中恢复。',
      'dialog.undo.title': '已撤销删除',
      'dialog.undo.failedTitle': '撤销未完成',
      'dialog.undo.busy': '正在撤销…',
      'dialog.undo.result_one': '已恢复 {count} 项到原位置',
      'dialog.undo.result_other': '已恢复 {count} 项到原位置',
      'dialog.undo.failed_one': '{count} 项恢复失败，可在回收站重试',
      'dialog.undo.failed_other': '{count} 项恢复失败，可在回收站重试',
      'dialog.undo.note': '恢复的条目已从回收站移除；失败的条目仍留在回收站，可单独重试。',
      'dialog.undo.busyRetry': '正在重试…',
      'dialog.undo.cancelled_one': '{count} 项恢复已取消，仍在回收站中。',
      'dialog.undo.cancelled_other': '{count} 项恢复已取消，仍在回收站中。',
      'dialog.undo.failedListTitle': '恢复失败的原因：',
      'dialog.undo.failedListItem': '{target}：{reason}',
      'dialog.undo.partialNote': '只恢复已移入回收站的项目；未移动或永久删除的项目不在本次撤销范围内。',
      'dialog.undo.notRetained_one': '另有 {count} 项已移入回收站，未包含在这里的撤销中；请到回收站恢复。',
      'dialog.undo.notRetained_other': '另有 {count} 项已移入回收站，未包含在这里的撤销中；请到回收站恢复。',
      'dialog.undo.retryHint': '可以只重试失败的恢复，已成功的项目不会重复操作。',
      'dialog.done.partial_one': '{count} 项删除失败，未自动关闭；请检查后重试。',
      'dialog.done.partial_other': '{count} 项删除失败，未自动关闭；请检查后重试。',
      'dialog.done.undoScope_one': '已移入回收站 {count} 项，可从下方撤销；未移动或永久删除的项目不会恢复。',
      'dialog.done.undoScope_other': '已移入回收站 {count} 项，可从下方撤销；未移动或永久删除的项目不会恢复。',
      'dialog.done.unaddressable_one': '{count} 项已移动但无法定位回收站条目，请在回收站中核对。',
      'dialog.done.unaddressable_other': '{count} 项已移动但无法定位回收站条目，请在回收站中核对。',
      'dialog.done.notRetained_one': '另有 {count} 项已移入回收站，未包含在这里的撤销中；请到回收站恢复。',
      'dialog.done.notRetained_other': '另有 {count} 项已移入回收站，未包含在这里的撤销中；请到回收站恢复。',
      'dialog.done.failedListTitle': '失败项与原因：',
      'dialog.done.failedListItem': '{target}：{reason}',
      'dialog.done.failedMore_one': '另有 {count} 项失败未列出。',
      'dialog.done.failedMore_other': '另有 {count} 项失败未列出。',
      'dialog.clear.title': '清空完成',
      'dialog.clear.stoppedTitle': '已停止清空',
      'dialog.clear.emptyTitle': '没有可清理的会话',
      'dialog.clear.emptyNone': '这个工作区还没有会话记录。',
      'dialog.clear.emptyInUse_one': '{count} 条会话正在本次启动中打开或运行，无法立即删除；重启 DSH 后再试。',
      'dialog.clear.emptyInUse_other': '{count} 条会话正在本次启动中打开或运行，无法立即删除；重启 DSH 后再试。',
      'dialog.clear.deferredMore_one': '工作区还有 {count} 条会话未包含在本次安排中；重启后可再次清空。',
      'dialog.clear.deferredMore_other': '工作区还有 {count} 条会话未包含在本次安排中；重启后可再次清空。',
      'dialog.clear.failedTitle': '无法读取该工作区的会话',
      'dialog.clear.review_one': '“{title}”共有 {count} 条会话记录；本次复核前 {batch} 条，确认后自动分批处理其余部分。',
      'dialog.clear.review_other': '“{title}”共有 {count} 条会话记录；本次复核前 {batch} 条，确认后自动分批处理其余部分。',
      'dialog.clear.reviewEmpty_one': '“{title}”共有 {count} 条会话记录；在上方勾选要清空的会话，再确认。',
      'dialog.clear.reviewEmpty_other': '“{title}”共有 {count} 条会话记录；在上方勾选要清空的会话，再确认。',
      'dialog.clear.reviewLogs_one': '本次复核包含 {count} 条日志（含子代理会话）。',
      'dialog.clear.reviewLogs_other': '本次复核包含 {count} 条日志（含子代理会话）。',
      'dialog.clear.scope': '只删除会话记录，工作区目录与它的注册信息保持不变。',
      'dialog.clear.skipped_one': '另有 {count} 条正在本次启动中使用，无法立即删除，将被跳过；重启 DSH 后可再次清空。',
      'dialog.clear.skipped_other': '另有 {count} 条正在本次启动中使用，无法立即删除，将被跳过；重启 DSH 后可再次清空。',
      'dialog.clear.excluded_one': '已取消 {count} 条，不会被清空。',
      'dialog.clear.excluded_other': '已取消 {count} 条，不会被清空。',
      'dialog.clear.progress_one': '第 {batch} 批 · 已清理 {done} 条',
      'dialog.clear.progress_other': '第 {batch} 批 · 已清理 {done} 条',
      'dialog.clear.progressTotal_one': '已清理 {done} / 共 {total} 条（第 {batch} 批）',
      'dialog.clear.progressTotal_other': '已清理 {done} / 共 {total} 条（第 {batch} 批）',
      'dialog.clear.progressTotalAtLeast_one': '已清理 {done} / 至少 {total} 条（第 {batch} 批）',
      'dialog.clear.progressTotalAtLeast_other': '已清理 {done} / 至少 {total} 条（第 {batch} 批）',
      'dialog.clear.done_summary_one': '已清理 {count} 条会话记录，共 {size}',
      'dialog.clear.done_summary_other': '已清理 {count} 条会话记录，共 {size}',
      'dialog.clear.stop.blocked_one': '还有 {count} 条在当前状态无法删除，可稍后重试。',
      'dialog.clear.stop.blocked_other': '还有 {count} 条在当前状态无法删除，可稍后重试。',
      'dialog.clear.stop.failed_one': '还有 {count} 条未清理：删除请求失败。',
      'dialog.clear.stop.failed_other': '还有 {count} 条未清理：删除请求失败。',
      'dialog.clear.stop.limit': '已达单次清理的安全上限，请稍后再执行一次。',
      'dialog.clear.stop.stopped_one': '已按要求在本批结束后停止，还有 {count} 条未清理，可再次执行清空。',
      'dialog.clear.stop.stopped_other': '已按要求在本批结束后停止，还有 {count} 条未清理，可再次执行清空。',
      'dialog.clear.trashNote': '已清理的会话记录可在“存储清理 → 回收站”中恢复。',
      'dialog.clear.permNote': '永久删除的会话记录无法恢复。',
      'dialog.failed.planTitle': '无法准备删除计划',
      'dialog.failed.deleteTitle': '删除失败',
      'dialog.failed.deferTitle': '安排删除失败',
      'dialog.failed.code': '错误代码：{code}',
      'dialog.failed.maybeExecuted': '删除请求可能仍在后台执行；请稍后刷新核对，不要直接重复删除。',
      'menu.deleteSession': '删除会话…',
      'menu.deleteWorkspace': '删除工作区目录…',
      'menu.clearWorkspaceSessions': '清空工作区会话…',
      'menu.clearWorkspaceSessions.failed': '无法识别该工作区的菜单目标，请刷新后重试。',
      'warn.WORKSPACE_MISSING': '工作区目录已不存在，只会删除注册信息。',
      'warn.WORKSPACE_HAS_GIT': '目录包含 .git，未提交的改动会一起丢失。',
      'warn.SCAN_TRUNCATED': '已达到扫描上限，显示的大小只是下限。',
      'warn.LARGE_TARGET': '目标超过 1 GB，删除可能需要一些时间。',
      'warn.FORCED_LIVE_SESSION': '该会话正在本次启动中使用；强制删除会先关闭它，再移除日志。',
      'warn.DEFERRED_ALREADY_APPLIED': '该待删除条目的目标已不存在，按上一轮已应用处理。',
      'error.DEFERRED_ALREADY_APPLIED': '该待删除条目的目标已不存在，按上一轮已应用处理。',
      'warn.SESSIONS_FROM_DIR': '有会话的日志位于别处但工作目录在此目录内；删除目录后这些会话将不再分组。',
      'warn.SESSION_HAS_DESCENDANTS': '该会话包含子代理会话，会被一并删除。',
      'warn.SESSION_NOT_DELETABLE': '有会话的存储结构无法识别，已跳过而不是让整份计划失败。',
      'warn.WORKSPACE_CONTAINS_WORKSPACE': '该目录内还有另一个已注册的工作区，删除会一并移除它（未在本次复核中单独列出）。',
      'warn.WORKSPACE_GIT_DIRTY': '该仓库有 {count} 处未提交或未跟踪的改动，删除该目录会丢失它们。',
      'warn.WORKSPACE_GIT_UNPUSHED': '该仓库有 {count} 个提交未推送到任何远程仓库。',
      'warn.EXISTING_DATA_STAYS': '{field} 的旧数据仍留在原位置。',
      'error.BAD_REQUEST': '请求无效，请刷新后重试。',
      'error.UNKNOWN_WORKSPACE': '该工作区已不存在，请刷新后重试。',
      'error.UNKNOWN_SESSION': '该会话已不存在，请刷新后重试。',
      'error.PLAN_UNKNOWN': '检查结果已失效，请重新检查。',
      'error.PLAN_EXPIRED': '检查结果已过期，请重新检查。',
      'error.STATE_CHANGED': '目标在检查后发生了变化，请重新检查。',
      'error.CONFIRMATION_REQUIRED': '需要输入文件夹名称才能永久删除。',
      'error.CONFIRMATION_MISMATCH': '输入的文件夹名称不匹配。',
      'error.PERMANENT_DISABLED': '当前未启用永久删除，请改用回收站。',
      'error.PERMANENT_MULTIPLE_DIRECTORIES': '永久删除每次只能处理一个工作区目录；批量删除请改用回收站。',
      'error.TRASH_UNAVAILABLE': '回收站不可用，目标无法移入。',
      'error.TRASH_CROSS_DEVICE': '目标与回收站不在同一磁盘，无法移入回收站；可以改用永久删除。',
      'error.TRASH_ENTRY_UNKNOWN': '回收站条目已不存在，请刷新。',
      'error.RESTORE_ORIGINAL_EXISTS': '原路径已存在，无法恢复。',
      'error.RESTORE_ORIGINAL_MISSING': '原路径的上级目录不存在，无法恢复。',
      'error.RESTORE_FAILED': '恢复失败，请重试。',
      'error.RESTORE_ENTRY_UNREADABLE': '回收站条目无法读取，无法恢复。',
      'error.RESTORE_PAYLOAD_INVALID': '回收站条目内容无效，无法恢复。',
      'error.RESTORE_PAYLOAD_MISSING': '回收站条目缺少内容，无法恢复。',
      'error.RESTORE_UNREADABLE': '回收站条目内容无法读取，无法恢复。',
      'error.PATH_NOT_ABSOLUTE': '该路径不是绝对路径，已拒绝删除。',
      'error.WORKSPACE_HAS_EXTRA_DIRECTORIES': '该工作区除主目录外还列出了其他目录；请先在 DSH 的「编辑工作区」中移除这些目录，再删除工作区目录。',
      'error.WORKSPACE_ENVIRONMENT_UNREADABLE': '无法读取该工作区绑定的环境目录；为避免误删，已拒绝操作。',
      'error.PATH_NOT_DIRECTORY': '该路径不是目录，已拒绝删除。',
      'error.PATH_NOT_SESSION_DIR': '该路径不是可识别的会话目录，已拒绝删除。',
      'error.SESSION_LIVE': '该会话正在使用中，删除会损坏日志。请先关闭该会话或重启应用，然后重试。',
      'error.SESSION_RUNNING': '该会话正在运行。请先停止运行或等待完成，然后重试。',
      'error.SESSION_NOT_DELETABLE': '该会话不可删除。',
      'error.WORKSPACE_MISSING': '工作区目录已不存在，只会删除注册信息。',
      'error.WORKSPACE_SYMLINK': '该工作区是符号链接，已拒绝删除。',
      'error.WORKSPACE_HAS_LIVE_SESSIONS': '该目录中有正在使用的会话，无法删除。请先关闭这些会话或重启应用，然后重试。',
      'error.WORKSPACE_CONTAINS_WORKSPACE': '该目录内还有另一个已注册的工作区，永久删除会一并销毁它，因此被拒绝。',
      'error.PATH_PROTECTED': '该路径受保护，已拒绝删除。',
      'error.PATH_SHALLOW': '该路径层级过浅，已拒绝删除。',
      'error.PATH_CHANGED': '该目录已被移动或替换，请刷新后重试。',
      'error.CONTAINS_DSH_HOME': '该目录包含 DSH 主目录，已拒绝删除。',
      'error.IO_ERROR': '文件系统操作失败，请稍后重试。',
      'error.UNCHECKED_TARGET_LEAK': '有已取消勾选的目标仍会被删除，已停止本次操作；请刷新后重试。',
      'error.INTERNAL': '服务器内部错误，请重试。',
      'error.DEFERRED_FULL': '待删除安排已满，请先取消一些后再试。',
      'error.DEFERRED_BUSY': '另一个进程正在更新或执行待删除队列，请稍后重试。',
      'error.BUSY': '另一个 DSH 进程正在删除、恢复或清空回收站，请稍后重试。',
      'error.DEFERRED_TARGETS_CHANGED': '待删除的复核结果已变化（会出现当时未复核的项目），请重新复核后再安排。',
      'error.DEFERRED_ENTRY_UNKNOWN': '该待删除安排已不存在，请刷新后重试。',
      // 0.6.0: session usage (SPEC §10 "Usage (0.6.0)").
      'sessions.usage.toggle': '用量',
      'sessions.usage.toggleHint': '启用后按需读取本机会话日志并折叠用量；只在本页显示，不会上传。',
      'sessions.usage.unavailable': '此 DSH Host 未提供会话用量统计，用量列已隐藏。',
      'sessions.usage.total': '令牌',
      'sessions.usage.cacheHit': '缓存命中',
      'sessions.usage.unknown': '—',
      'sessions.usage.totalTitle': '总令牌数：{count}',
      'sessions.usage.cacheHitTitle': '缓存命中率：{rate}%（缓存读取 {read} / 未命中 {miss}）',
      'sessions.usage.familyTitle': '本会话：{own}；含子代理合计：{family}',
      'sessions.usage.loading': '正在加载用量…',
      'sessions.usage.failed': '用量加载失败',
      'sessions.usage.retry': '重试用量',
      'sessions.sort.usage': '按用量排序',
      // 0.6.0: review-dialog family tree (SPEC §9 "The family tree (0.6.0)").
      'dialog.tree.label': '会话树：{count} 条子代理日志',
      'dialog.tree.badge.child': '子代理',
      'dialog.tree.badge.derived': '派生',
      'dialog.tree.selected_one': '已选 {checked}/{total} 条日志',
      'dialog.tree.selected_other': '已选 {checked}/{total} 条日志',
      'dialog.tree.rootOff': '该会话已取消勾选，它的子代理会话不会被删除。',
      // 0.6.0: permanent mode is irreversible; say so next to the mode selector.
      'dialog.mode.permIrreversible': '永久删除会立即销毁数据，无法撤销，也不会进入回收站。',
      // 0.6.0: folder/cache opener (SPEC §4.11).
      'open.folder': '打开文件夹',
      'open.cache': '打开缓存目录',
      'open.folderNamed': '打开「{title}」所在文件夹',
      'open.cacheNamed': '打开会话投影缓存目录',
      'open.errorTitle': '无法打开文件夹',
      'open.retry': '重试打开',
      'error.OPEN_FAILED': '系统无法启动文件管理器来打开该目录。',
      'error.OPEN_UNAVAILABLE': '当前平台没有可用的文件管理器打开方式。',
      'error.TOO_MANY_TARGETS': '一次最多复核 64 个目标；请分批删除或缩小范围后重试。',
    }

    const en = {
      'section.label': 'Storage cleanup',
      'page.title': 'Storage cleanup',
      'page.intro': 'Review what will be deleted first. Workspace folders and clears default to the trash; session reviews default to permanent deletion and can be switched.',
      'page.refresh': 'Refresh',
      'page.measure': 'Measure sizes',
      'page.footer.note': 'The trash is never emptied on a timer and can be restored at any time; permanent deletion cannot be undone.',
      'summary.workspaces': 'Workspaces {count}',
      'summary.sessions': 'Sessions {count}',
      'summary.trash': 'Trash {count} · {size}',
      'summary.deferred': '{count} scheduled',
      'summary.updatedAt': 'Data as of {time}',
      'page.truncated': 'The session list reached its cap, so only part of it is shown.',
      'page.truncated.cap': 'The session list reached its cap of {count} entries, so only part of it is shown.',
      'page.loading': 'Loading…',
      'page.error': 'Could not load',
      'page.empty.workspaces': 'No registered workspaces yet.',
      'workspace.search': 'Search workspaces',
      'workspace.searchHint': 'Name or path',
      'workspace.showSessions': 'View sessions for {title} ({count})',
      'workspace.showSessionsAtLeast': 'View sessions for {title} (at least {count}; session list is truncated)',
      'workspace.sessionsIncomplete': 'Session count incomplete',
      'workspace.measureHint': 'Measure sizes above to see the largest workspaces first.',
      'sessions.resetFilters': 'Clear all filters',
      'workspace.noMatches': 'No matching workspaces.',
      'workspace.sort.registry': 'Workspace order',
      // Sidebar workspace header controls (DSH ui-workspace) — label and hover tooltip.
      'sidebar.expandAllProjects': 'Expand all projects',
      'sidebar.collapseAllProjects': 'Collapse all projects',
      'page.empty.sessions': 'No sessions yet.',
      'page.empty.sessionsFiltered': 'No sessions match the current filter.',
      'page.empty.trash': 'The trash is empty.',
      'page.select': 'Select',
      'page.selectedCount_one': '{count} selected',
      'page.selectedCount_other': '{count} selected',
      'selection.capNotice': 'A review holds at most 64 targets; delete the selected ones first, or use "Select by rules" in batches.',
      'page.showMore_one': 'Show more ({count} remaining)',
      'page.showMore_other': 'Show more ({count} remaining)',
      'tab.workspaces': 'Workspaces',
      'tab.sessions': 'Sessions',
      'tab.trash': 'Trash',
      'tab.settings': 'Cleanup settings',
      'settings.group.deletion': 'Deletion permission',
      'settings.group.trash': 'Trash',
      'settings.group.audit': 'Audit log',
      'settings.group.advanced': 'Advanced',
      'settings.field.allowPermanentDeletion': 'Allow permanent deletion',
      'settings.field.allowPermanentDeletionHint': 'When off, targets can only be moved to the trash',
      'settings.field.trashRetentionDays': 'Trash retention (days)',
      'settings.field.trashRetentionDaysHint': 'Warn when the oldest entry is older than this; 0 = off',
      'settings.field.trashMaxBytes': 'Trash size limit (MB)',
      'settings.field.trashMaxBytesHint': 'Warn when the trash exceeds this size; 0 = off',
      'settings.field.auditEnabled': 'Record the deletion audit log',
      'settings.field.auditEnabledHint': 'Records deletions, skips, restores, purges and queue operations',
      'settings.field.auditMaxBytes': 'Audit log size limit (MB)',
      'settings.field.auditMaxBytesHint': 'Rotates to audit.jsonl.1 past this size; 0 = never',
      'settings.field.maxScanEntries': 'Scan entry limit',
      'settings.field.maxScanEntriesHint': 'Maximum entries one directory scan may walk',
      'settings.field.scanTimeoutMs': 'Scan timeout (ms)',
      'settings.field.scanTimeoutMsHint': 'Wall-clock budget for one directory scan',
      'settings.field.planTtlMs': 'Check validity (ms)',
      'settings.field.planTtlMsHint': 'How long a deletion plan stays valid after creation',
      'settings.field.maxPlans': 'Retained checks',
      'settings.field.maxPlansHint': 'Oldest checks are evicted past this many',
      'settings.field.trashRoot': 'Trash location',
      'settings.field.trashRootHint': 'Moving it leaves existing trash entries at the old location; nothing is migrated',
      'settings.field.notEditable': 'Read-only',
      'settings.field.gitSafetyCheck': 'Check for uncommitted or unpushed Git work',
      'settings.field.gitSafetyCheckHint': 'Read-only git probe before deleting a workspace folder; warns only, never blocks',
      'settings.reset': 'Reset to defaults',
      'settings.resetHint': 'Applies after you press Save',
      'settings.save': 'Save',
      'settings.unchanged': 'No changes to save',
      'settings.notWritable': 'The settings file is not writable right now; changes apply to this run only',
      'settings.saving': 'Saving…',
      'settings.saved': 'Saved',
      'settings.savedVolatile': 'Saved for this run only (the settings file could not be written)',
      'settings.persistError': 'Could not write the settings file: {message}',
      'settings.error.number': '{label} must be a number',
      'settings.error.integer': '{label} must be an integer',
      'settings.error.range': '{label} must be between {min} and {max}',
      'settings.error.saveFailed': 'Could not save. Check the values and try again.',
      'trash.retention.title': 'Trash is over its suggested limit',
      'trash.retention.capacity': 'Using {size}, over the {max} limit',
      'trash.retention.capacityGeneric': 'Using {size}, over the configured size limit',
      'trash.retention.age_one': 'The oldest entry is {days} day old, over the {maxDays}-day retention period',
      'trash.retention.age_other': 'The oldest entry is {days} days old, over the {maxDays}-day retention period',
      'trash.retention.ageGeneric_one': 'The oldest entry is {days} day old, over the retention warning threshold',
      'trash.retention.ageGeneric_other': 'The oldest entry is {days} days old, over the retention warning threshold',
      'trash.retention.note': 'Trash is never emptied automatically. Choose which entries to delete permanently.',
      'trash.retention.filtered': 'This warning covers all trash. Clear the search to clean the oldest entries.',
      'trash.retention.manual': 'No entries can be suggested for cleanup; choose "Delete permanently" on individual entries.',
      'trash.retention.purgeSuggested_one': 'Clean the oldest entry ({count} item)',
      'trash.retention.purgeSuggested_other': 'Clean the oldest entries ({count} items)',
      'trash.retention.armed_one': 'Permanently delete the oldest {count} item? This cannot be undone.',
      'trash.retention.armed_other': 'Permanently delete the oldest {count} items? This cannot be undone.',
      'trash.purgeRetryNotice_one': 'Permanently delete the {count} failed item? This cannot be undone.',
      'trash.purgeRetryNotice_other': 'Permanently delete the {count} failed items? This cannot be undone.',
      'deferred.retained.title': 'Unfinished from last start',
      'deferred.retained.empty': 'Nothing is left unfinished.',
      'deferred.retainedNotice_one': '{count} unfinished entry from the last start',
      'deferred.retainedNotice_other': '{count} unfinished entries from the last start',
      'deferred.retainedAt': 'Processed {time}',
      'deferred.retained.requeue': 'Schedule again',
      'deferred.retained.requeueConfirm': 'Confirm scheduling again',
      'deferred.retained.forget': 'Remove from queue (do not retry)',
      'deferred.retained.forgetConfirm': 'Confirm removal',
      'deferred.retained.requeueArmed': 'Armed to schedule this entry again; activate again to confirm',
      'deferred.retained.forgetArmed': 'Armed to remove this entry from the queue; activate again to confirm',
      'deferred.retained.forgetArmedNamed': 'Armed to remove {target} from the queue; activate again to confirm',
      'deferred.retained.requeued_one': 'Scheduled {count} entry again',
      'deferred.retained.requeued_other': 'Scheduled {count} entries again',
      'deferred.retained.forgotten_one': 'Removed {count} entry from the queue',
      'deferred.retained.forgotten_other': 'Removed {count} entries from the queue',
      'audit.title': 'Recent deletions',
      'audit.health.unhealthy': 'The audit log could not be written; last error: {error}',
      'audit.health.rotation': 'The audit log could not rotate (it keeps growing): {error}',
      'audit.items': '{count} items · {failed} failed',
      'audit.entries': '{count} trash entries',
      'audit.items_partial': '{shown} of {total} items · {failed} failed',
      'audit.entries_partial': '{shown} of {total} trash entries',
      'audit.empty': 'No deletions recorded yet.',
      'audit.lastStartup': 'Last start ({time}): applied {applied} · skipped {skipped} · failed {failed}',
      'audit.source.startup': 'At startup',
      'audit.source.immediate': 'Manual',
      'audit.action.delete': 'Delete',
      'audit.action.skip': 'Skip',
      'audit.action.defer': 'Schedule deletion',
      'audit.action.requeue': 'Schedule again',
      'audit.action.cancel': 'Cancel queued',
      'audit.action.restore': 'Restore',
      'audit.action.purge': 'Purge',
      'audit.action.startupRun': 'Startup run',
      'audit.action.unknown': 'Action',
      'audit.status.trashed': 'Moved to trash',
      'audit.status.deleted': 'Deleted',
      'audit.status.failed': 'Failed',
      'audit.status.skipped': 'Skipped',
      'audit.status.queued': 'Queued',
      'audit.status.requeued': 'Requeued',
      'audit.status.cancelled': 'Cancelled',
      'audit.status.done': 'Done',
      'audit.status.restored': 'Restored',
      'audit.status.purged': 'Purged',
      'audit.status.unknown': 'Unknown status',
      'audit.notice.title': 'Last startup result',
      'audit.notice.body': 'Applied {applied} · skipped {skipped} · failed {failed}',
      'audit.notice.link': 'Open cleanup settings',
      'audit.notice.dismiss': 'Got it',
      'measure.button': 'Measure',
      'measure.matches': 'Measure matches',
      'measure.again': 'Measure again',
      'measure.relative': 'Bars are relative to the largest known size in the list ({size})',
      'measure.stopping': 'Stopping after this batch',
      'measure.measuring': 'Measuring…',
      'measure.progress': 'Measuring… {done}/{total}',
      'measure.stop': 'Stop measuring',
      'measure.stopped': 'Measuring stopped; the sizes measured so far are kept.',
      'measure.unmeasured': 'Not measured',
      'measure.truncated': 'The scan budget was reached; the real size is larger',
      'count.file_one': '{count} file',
      'count.file_other': '{count} files',
      'count.dir_one': '{count} dir',
      'count.dir_other': '{count} dirs',
      'workspace.sessions_one': '{count} session',
      'workspace.sessions_other': '{count} sessions',
      'workspace.extraDirectories_one': '{count} additional folder',
      'workspace.extraDirectories_other': '{count} additional folders',
      'workspace.extraDirectoriesHint': 'These additional folders keep the workspace from being deleted; remove them in DSH\'s Edit workspace dialog and try again.',
      'badge.missing': 'Missing',
      'badge.unsafe': 'Unsafe',
      'badge.running': 'Running',
      'badge.live': 'Open',
      'badge.archived': 'Archived',
      'badge.subagent': 'Subagent',
      'badge.notDeletable': 'Not deletable',
      'session.untitled': 'Untitled session',
      'action.delete': 'Delete…',
      'action.deleteDirectory': 'Delete folder…',
      'action.clearSessions': 'Clear sessions…',
      'action.viewBlockers': 'View reason',
      'action.deleteSelected_one': 'Delete selected ({count})',
      'action.deleteSelected_other': 'Delete selected ({count})',
      'action.deleteSelectedWorkspaces_one': 'Delete selected workspaces ({count})',
      'action.deleteSelectedWorkspaces_other': 'Delete selected workspaces ({count})',
      'action.clearSelection': 'Clear selection',
      'action.restore': 'Restore',
      'action.purge': 'Delete permanently',
      'action.purgeConfirm': 'Confirm permanent deletion',
      'action.undoDelete': 'Undo delete',
      'action.cancelUndo': 'Cancel undo',
      'action.retryFailedRestore_one': 'Retry the {count} failed restore',
      'action.retryFailedRestore_other': 'Retry the {count} failed restores',
      'action.reviewFailedItems_one': 'Review failed items ({count})',
      'action.reviewFailedItems_other': 'Review failed items ({count})',
      'action.openTrash': 'Open trash',
      'action.trimToLimit': 'Keep first 64 and check again',
      'action.stopAfterBatch': 'Stop after this batch',
      'dialog.clear.stopRequested': 'Will stop after this batch completes',
      'dialog.clear.stopAfterBatch': 'Stop when the current batch finishes; no further batches run',
      'action.clearSearch': 'Clear search',
      'action.restoreSibling': 'Restore as copy',
      'action.emptyTrash': 'Empty trash',
      'action.emptyTrashConfirm': 'Confirm empty trash',
      'action.cancel': 'Cancel',
      'action.retry': 'Retry',
      'action.close': 'Close',
      'action.done': 'Done',
      'a11y.rowAction': '{action}: {title}',
      'trash.summary_one': '{count} item · {size}',
      'trash.summary_other': '{count} items · {size}',
      'trash.matches_one': '{count} match · {size}',
      'trash.matches_other': '{count} matches · {size}',
      'trash.movedAt': 'Moved',
      'trash.search': 'Search trash',
      'trash.sort.newest': 'Recently moved',
      'trash.sort.oldest': 'Oldest first',
      'trash.sort.title': 'Name',
      'trash.noMatches': 'No matching trash entries.',
      'trash.listTruncated': 'More entries are outside this list.',
      'trash.pagination': 'Trash pages',
      'trash.previousPage': 'Previous page',
      'trash.nextPage': 'Next page',
      'trash.pageRange': '{first}–{last} of {total} entries',
      'trash.purgePreviewLoading': 'Preparing the entries to delete permanently…',
      'trash.purgeReviewed': 'Permanently delete the {count} reviewed entries, with a known size of {size}. This cannot be undone.',
      'trash.purgeMissing': '{count} entries changed or are already gone',
      'trash.purgeFailed': '{count} entries could not be cleared',
      'trash.purgeFailureDetails': 'View failed entries',
      'trash.purgeFailureLimit': 'Showing the first {count} failed entries.',
      'trash.purgeRetryFailed': 'Retry failed entries',
      'trash.partialPurge': 'Permanent deletion was interrupted. You can finish clearing the remaining files.',
      'trash.restored.workspaceAttached': 'Session returned to its workspace',
      'trash.restored.order': 'Relative order restored',
      'trash.restored.members': 'Restored workspace membership for {attached} of {total} sessions',
      'warn.RESTORE_ORDER_UNSUPPORTED': 'This Host cannot restore workspace order.',
      'warn.RESTORE_ORDER_FAILED': 'Workspace order could not be restored.',
      'warn.RESTORE_ORDER_ANCHOR_MISSING': 'The neighboring workspace is gone, so the old position could not be restored.',
      'warn.RESTORE_MEMBER_ATTACH_FAILED': 'Some sessions could not be returned to their original workspace.',
      'warn.RESTORE_MEMBER_ORDER_UNSUPPORTED': 'This Host cannot restore the order of sessions in a workspace.',
      'warn.RESTORE_MEMBER_ORDER_FAILED': 'Some sessions could not be returned to their previous positions.',
      'trash.parentSession': 'Parent {id}',
      'trash.restored.reRegistered': 'workspace re-registered',
      'trash.restored.statePinned': 'pinned state restored',
      'trash.restored.stateArchived': 'archived state restored',
      'warn.RESTORE_REGISTER_UNSUPPORTED': 'The workspace was not registered again: this Host cannot re-register a workspace.',
      'warn.RESTORE_REGISTER_FAILED': 'The workspace was not registered again: registration failed (see the Host message).',
      'warn.RESTORE_SESSION_ID_MISSING': 'The pinned/archived state was not restored: the trash entry records no session id.',
      'warn.RESTORE_PIN_UNSUPPORTED': 'The pinned state was not restored: this Host cannot pin a session again.',
      'warn.RESTORE_PIN_FAILED': 'The pinned state was not restored: the operation failed (see the Host message).',
      'warn.RESTORE_ARCHIVE_UNSUPPORTED': 'The archived state was not restored: this Host cannot archive a session again.',
      'warn.RESTORE_ARCHIVE_FAILED': 'The archived state was not restored: the operation failed (see the Host message).',
      'warn.RESTORE_STATE_UNREADABLE': 'The files were restored, but the recorded registry state could not be applied.',
      'trash.restored.to': 'Restored to {path}',
      'trash.restoreUnavailable': 'Cannot be restored',
      'trash.purgeArmed': 'Permanently delete “{title}”? This cannot be undone.',
      'trash.announce.restored': 'Restored from the trash: {title}',
      'trash.announce.purged_one': 'Permanently deleted {count} item from the trash.',
      'trash.announce.purged_other': 'Permanently deleted {count} items from the trash.',
      'deferred.section': 'Scheduled deletions',
      'deferred.notice_one': '{count} scheduled deletion · runs automatically at the next DSH start',
      'deferred.notice_other': '{count} scheduled deletions · run automatically at the next DSH start',
      'deferred.show': 'Show',
      'deferred.hide': 'Hide',
      'deferred.cancelAll': 'Cancel all scheduled deletions',
      'deferred.cancelAllConfirm': 'Confirm cancel all',
      'deferred.cancelEntry': 'Cancel this scheduled deletion',
      'deferred.cancelEntryConfirm': 'Confirm cancel',
      'deferred.cancelConfirm': 'Confirm cancel',
      'deferred.cancelArmed': 'Confirmation required: activate again to cancel this scheduled deletion.',
      'deferred.cancelAllArmed': 'Confirmation required: activate again to cancel every scheduled deletion.',
      'deferred.cancelled_one': 'Cancelled {count} scheduled deletion.',
      'deferred.cancelled_other': 'Cancelled {count} scheduled deletions.',
      'deferred.entryTitle_one': '{count} target',
      'deferred.entryTitle_other': '{count} targets',
      'deferred.workspaceTarget': 'Workspace {id}',
      'deferred.moreTargets_one': '{count} more target',
      'deferred.moreTargets_other': '{count} more targets',
      'deferred.queuedAt': 'Scheduled {time}',
      'deferred.mode': 'Mode: {mode}',
      'deferred.listTargets_one': '{count} target in total',
      'deferred.listTargets_other': '{count} targets in total',
      'deferred.lastRun_one': 'Last start processed {count} scheduled deletion across {items}',
      'deferred.lastRun_other': 'Last start processed {count} scheduled deletions across {items}',
      'deferred.lastRunItems_one': '{count} target',
      'deferred.lastRunItems_other': '{count} targets',
      'deferred.lastRunSkipped_one': '{count} skipped',
      'deferred.lastRunSkipped_other': '{count} skipped',
      'deferred.lastRunFailed_one': '{count} failed',
      'deferred.lastRunFailed_other': '{count} failed',
      'deferred.persistenceError': 'Could not persist the queue: {error}',
      'deferred.showDetails': 'Show non-successful entries',
      'deferred.hideDetails': 'Hide non-successful entries',
      'deferred.status.skipped': 'Skipped',
      'deferred.status.failed': 'Failed',
      'deferred.status.trashed': 'Moved to trash (partial failure)',
      'deferred.status.deleted': 'Deleted (partial failure)',
      'deferred.loading': 'Loading scheduled deletions…',
      'deferred.empty': 'Nothing is scheduled for deletion.',
      'sessions.sort.label': 'Sort',
      'sessions.workspaceFilter': 'Workspace',
      'sessions.workspaceFilter.all': 'All workspaces',
      'sessions.workspaceFilter.ungrouped': 'Ungrouped',
      'sessions.sort.newest': 'Newest first',
      'sessions.sort.oldest': 'Oldest first',
      'sessions.sort.largest': 'Largest first',
      'sessions.sort.inactive': 'Longest inactive',
      'sessions.sort.largestHint': 'Largest known sizes first, followed by unknown sizes.',
      'measure.logSnapshot': 'Session log file size',
      'measure.sharedStorage': 'No individual log size',
      'trash.restored.membersOmitted_one': '{count} session exceeded the saved membership limit',
      'trash.restored.membersOmitted_other': '{count} sessions exceeded the saved membership limit',
      'sessions.wizard.partialSummary': 'At least {count} matching sessions · {size}',
      'sessions.usage.partial': 'Partial usage',
      'sessions.filter.label': 'Archive status',
      'sessions.filter.all': 'All sessions',
      'sessions.filter.archived': 'Archived only',
      'sessions.filter.active': 'Hide archived',
      'sessions.searchLabel': 'Search',
      'sessions.searchPlaceholder': 'Title, ID or path',
      'sessions.countLine': 'Showing {shown} of {total}',
      'sessions.countLineMatched': 'Showing {shown} of {total} · {matched} matched',
      'sessions.emptySearch': 'No sessions match this search.',
      'sessions.lastActivity': 'Last activity {time}',
      'sessions.createdAtTitle': 'Created {time}',
      'sessions.wizard.action': 'Select by rules',
      'sessions.wizard.close': 'Close rule selection',
      'sessions.wizard.title': 'Select sessions by rules',
      'sessions.wizard.legend': 'Filter rules',
      'sessions.wizard.scope': 'Only the rules below apply to this preview. The list search and Ungrouped filter do not apply.',
      'sessions.wizard.olderThanDays': 'Older than (days)',
      'sessions.wizard.olderThanDaysHint': '0 = any',
      'sessions.wizard.inactiveForDays': 'No log activity for (days)',
      'sessions.wizard.inactiveForDaysHint': '0 = any; based on the latest log write, not creation',
      'sessions.wizard.archived': 'Archived',
      'sessions.wizard.archived.all': 'All',
      'sessions.wizard.archived.only': 'Only archived',
      'sessions.wizard.archived.exclude': 'Exclude archived',
      'sessions.wizard.minBytes': 'At least (MB)',
      'sessions.wizard.minBytesHint': '0 = any',
      'sessions.wizard.workspace': 'Workspace',
      'sessions.wizard.workspace.any': 'Any workspace',
      'sessions.wizard.workspaceUnknown': 'Unknown workspace',
      'sessions.wizard.origin': 'Origin',
      'sessions.wizard.origin.all': 'All',
      'sessions.wizard.origin.root': 'Root sessions',
      'sessions.wizard.origin.subagent': 'Subagents',
      'sessions.wizard.requireDeletable': 'Only show sessions that can be deleted now',
      'sessions.wizard.excludePinned': 'Exclude pinned sessions',
      'sessions.wizard.badge.pinned': 'Pinned',
      'sessions.wizard.quick': 'Quick rules',
      'sessions.wizard.quick.archivedInactive': 'Archived with no log activity for 90 days',
      'sessions.wizard.quick.largeUnpinned': 'At least 100 MB and not pinned',
      'sessions.wizard.sort': 'Sort',
      'sessions.wizard.sort.oldest': 'Oldest first',
      'sessions.wizard.sort.largest': 'Largest first',
      'sessions.wizard.capNote': 'Each page previews up to {limit} matches; a review plan holds at most {max} targets from this page',
      'sessions.wizard.idle': 'Adjust the rules to preview matching sessions',
      'sessions.wizard.loading': 'Finding sessions…',
      'sessions.wizard.error': 'Could not load candidates',
      'sessions.wizard.empty': 'No sessions match these rules',
      'sessions.wizard.summary_one': '{count} match · {size} known',
      'sessions.wizard.summary_other': '{count} matches · {size} known',
      'sessions.wizard.announce_one': 'Found {count} matching session · {size} known',
      'sessions.wizard.announce_other': 'Found {count} matching sessions · {size} known',
      'sessions.wizard.truncated': 'Truncated to the first {limit} matches',
      'sessions.wizard.lowerBound': 'Some session sizes are unknown, so the total is a lower bound',
      'sessions.wizard.unknownSizes': '{count} sessions have no measured size, so the total is a lower bound; measure them on the Sessions tab and refresh',
      'sessions.wizard.activityUnknown': '{count} sessions have unknown log activity and are not filtered by inactivity',
      'sessions.wizard.activityTruncated': 'The log activity scan was truncated, so some sessions were not checked',
      'sessions.wizard.selectAll': 'Select all deletable (up to {max})',
      'sessions.wizard.selectedCount_one': '{count} selected',
      'sessions.wizard.selectedCount_other': '{count} selected',
      'sessions.wizard.capWarning_one': '{count} match; this page reviews at most {max}',
      'sessions.wizard.capWarning_other': '{count} matches; this page reviews at most {max}',
      'sessions.wizard.selectCap': 'At most {max} can be selected',
      'sessions.wizard.review_one': 'Review and delete ({count})',
      'sessions.wizard.review_other': 'Review and delete ({count})',
      'sessions.wizard.age_one': '{days} day ago',
      'sessions.wizard.age_other': '{days} days ago',
      'sessions.wizard.createdAge_one': 'Created {days} day ago',
      'sessions.wizard.createdAge_other': 'Created {days} days ago',
      'sessions.wizard.activityAge_one': 'Last log write {days} day ago',
      'sessions.wizard.activityAge_other': 'Last log write {days} days ago',
      'sessions.wizard.activitySource': 'Based on {source}',
      'sessions.wizard.pageRange': '{from}–{to} of {total}',
      'sessions.wizard.prevPage': 'Previous page',
      'sessions.wizard.nextPage': 'Next page',
      'common.none': '—',
      'common.working': 'Working…',
      'error.network': 'The network request failed. Check the connection and try again.',
      'error.badResponse': 'The server returned a response that could not be read.',
      'error.purgeReviewUnavailable': 'This Host does not yet support reviewing a full trash purge. Try again after the Host is updated.',
      'error.RULE_FILTERS_UNAVAILABLE': 'This Host does not yet support activity or pin filters. Try again after the Host is updated.',
      'error.timeout': 'The request timed out. Retry; a deletion may still be running in the background, so refresh to check first.',
      'error.unknown': 'The operation failed. Try again.',
      'error.CANCELLED': 'The request was cancelled; the remaining targets were not processed.',
      'dialog.title.session': 'Delete session',
      'dialog.title.workspace': 'Delete workspace folder',
      'dialog.title.mixed': 'Delete selected items',
      'dialog.title.workspaceSessions': 'Clear workspace sessions',
      'dialog.targets.count_one': '{count} item',
      'dialog.targets.count_other': '{count} items',
      'dialog.select.count_one': '{count} of {total} selected',
      'dialog.select.count_other': '{count} of {total} selected',
      'dialog.select.all': 'Select all',
      'dialog.select.invert': 'Invert',
      'dialog.select.required': 'Select at least one target',
      'dialog.select.excluded': 'Not selected — nothing is deleted',
      'dialog.select.pending': 'Re-planning…',
      'dialog.groups.show': 'Show',
      'dialog.groups.hide': 'Hide',
      'dialog.groups.descendants_one': '{count} subagent session',
      'dialog.groups.descendants_other': '{count} subagent sessions',
      'dialog.groups.swept_one': '{count} Session inside the folder',
      'dialog.groups.swept_other': '{count} Sessions inside the folder',
      'dialog.planning': 'Checking…',
      'dialog.replanning': 'Checking again…',
      'dialog.deleting': 'Deleting…',
      'dialog.deleting.elapsed_one': '{seconds} second elapsed',
      'dialog.deleting.elapsed_other': '{seconds} seconds elapsed',
      'dialog.deleting.items_one': 'Deleting {count} item',
      'dialog.deleting.items_other': 'Deleting {count} items',
      'dialog.deleting.button_one': 'Deleting… {seconds} s',
      'dialog.deleting.button_other': 'Deleting… {seconds} s',
      'dialog.section.targets': 'The following will be deleted',
      'dialog.section.warnings': 'Warnings',
      'dialog.section.blockers': 'Blocked',
      'dialog.mode.label': 'Deletion mode',
      'dialog.mode.trash': 'Move to trash (recoverable)',
      'dialog.mode.perm': 'Delete permanently (irrecoverable)',
      'dialog.mode.permDisabled': 'Permanent deletion is disabled in this configuration',
      'dialog.mode.permMulti': 'One workspace folder per plan for permanent deletion; use the trash mode for batches.',
      'dialog.mode.permAutoTrash': 'Permanent deletion accepts one workspace folder at a time; switched to trash.',
      'dialog.mode.permDisabledNotice': 'Permanent deletion is disabled by the cleanup settings; switched to trash.',
      'dialog.mode.trashHint': 'The target moves to the trash and can be restored later from Storage cleanup → Trash.',
      'dialog.mode.permHint': 'Permanent deletion skips the trash and cannot be undone; make sure the target is backed up.',
      'toast.deleteTrash_one': 'Moved {count} item to the trash, {size} total',
      'toast.deleteTrash_other': 'Moved {count} items to the trash, {size} total',
      'toast.deletePermanent_one': 'Permanently deleted {count} item, {size} total',
      'toast.deletePermanent_other': 'Permanently deleted {count} items, {size} total',
      'toast.deleteMixed_one': 'Moved {trashed} to trash and permanently deleted {perm} (total {count}, {size})',
      'toast.deleteMixed_other': 'Moved {trashed} to trash and permanently deleted {perm} (total {count}, {size})',
      'toast.forceNote': '; force deletion closes Sessions in this process and removes their logs',
      'toast.cachePending_one': '; {count} projection-cache record not cleared',
      'toast.cachePending_other': '; {count} projection-cache records not cleared',
      'toast.undoFailed': 'Could not undo the deletion; retry from the trash',
      'dialog.includeSessions': 'Also delete session logs inside this folder',
      'dialog.includeDescendants': 'Also delete its subagent sessions',
      'dialog.descendants.autoOff': '“Also delete its subagent sessions” was turned off automatically: an un-checked subagent session must be kept. Re-check the subagent sessions to enable it again.',
      'dialog.confirm.label': 'Type the folder name "{name}" to confirm permanent deletion',
      'dialog.confirm.placeholder': 'Folder name',
      'dialog.confirm.mismatch': 'The folder name does not match',
      'dialog.typedReset': 'The review changed, so the typed folder name was cleared; type it again.',
      'dialog.force.toggle': 'Force-delete in-use sessions',
      'dialog.force.hint': 'Only applies to sessions open but not running in this process; turning it on closes those sessions in this process before removing their logs. Stop a running session first; a session another DSH process is writing still blocks deletion until that process closes it.',
      'dialog.force.active': 'Force deletion is on. These sessions in this process are closed first and their logs are removed, so they leave this window\'s session list immediately.',
      'dialog.force.warning': 'These sessions are in use and will be closed and deleted:',
      'dialog.force.affected_one': '{count} session affected',
      'dialog.force.affected_other': '{count} sessions affected',
      'dialog.force.runningBlocked': 'A running session still blocks deletion; stop it first.',
      'dialog.force.doneNote': 'Force deletion closed the sessions open in this process and removed their logs.',
      'dialog.footer.delete': 'Delete',
      'dialog.footer.clear': 'Clear sessions',
      'dialog.footer.forceDelete': 'Force delete',
      'dialog.footer.deletePermanent': 'Delete permanently (cannot undo)',
      'dialog.footer.deleteTrash': 'Move to trash',
      'dialog.footer.clearTrash': 'Clear sessions (to trash)',
      'dialog.footer.clearPermanent': 'Permanently clear sessions',
      'dialog.footer.forceDeletePermanent': 'Force permanent delete',
      'dialog.permAck': 'I understand that {count} session logs (including subagents) will be permanently deleted and cannot be restored',
      'dialog.permAckPlain': 'I understand that {count} session logs will be permanently deleted and cannot be restored',
      'dialog.timeoutRefresh': 'Refresh inventory and review again',
      'dialog.items.workspace': 'Workspace folder',
      'dialog.items.session': 'Session',
      'dialog.items.subagent': 'Subagent session',
      'dialog.items.truncated': 'The scan budget was reached; the size is a lower bound',
      'dialog.item.meta': '{size} · {files} · {dirs}',
      'dialog.item.metaFiles': '{size} · {files}',
      'dialog.totals': 'Total {size} · {files} · {dirs}',
      'dialog.space.trash': 'Items moved to Trash continue to use disk space.',
      'dialog.space.permanent': 'Reclaimed space depends on how the filesystem stores these files.',
      'dialog.totalsRefreshing': 'Recalculating the review…',
      'dialog.expires': 'This check is valid until {time}',
      'dialog.blocker.hint': 'Resolve the issues above, then try again.',
      'dialog.blocker.affected': 'Affected items ({count})',
      'dialog.blocker.sharedStorage': 'This session uses shared storage and its log cannot be deleted on its own.',
      'dialog.blocker.sessionHeld.title': 'Cannot be deleted in this app run',
      'dialog.blocker.sessionHeld.liveItem': 'This session was opened in this app run; DSH holds its write handle until the process exits.',
      'dialog.blocker.sessionHeld.runningItem': 'This session is running; DSH holds its write handle until the process exits.',
      'dialog.blocker.sessionHeld.workspaceItem': 'Sessions in this folder were opened in this app run; DSH holds their write handles until the process exits.',
      'dialog.blocker.sessionHeld.body': 'So it cannot be deleted now. Choose “{schedule}”, or “{cancel}” to leave it for now.',
      'dialog.defer.action': 'Schedule deletion for the next start',
      'dialog.defer.actionShort': 'Schedule for the next start',
      'dialog.defer.unavailable': 'Some blockers would not clear on a restart, so this plan cannot be scheduled for the next start.',
      'dialog.deferring': 'Scheduling…',
      'dialog.deferred.title': 'Deletion scheduled',
      'dialog.deferred.summary_one': 'Scheduled: {count} item will be deleted after DSH restarts',
      'dialog.deferred.summary_other': 'Scheduled: {count} items will be deleted after DSH restarts',
      'dialog.deferred.mode': 'Mode: {mode}',
      'dialog.deferred.queue_one': 'The queue now holds {count} scheduled deletion',
      'dialog.deferred.queue_other': 'The queue now holds {count} scheduled deletions',
      'dialog.deferred.replaced': 'This replaced the earlier scheduled deletion for the same targets.',
      'dialog.deferred.note': 'Review or cancel it in Storage cleanup.',
      'dialog.done.title': 'Deletion complete',
      'dialog.done.summary_one': 'Deleted {count} item, {size} in total',
      'dialog.done.summary_other': 'Deleted {count} items, {size} in total',
      'dialog.done.allFailedSummary_one': '{count} item failed and nothing was deleted.',
      'dialog.done.allFailedSummary_other': '{count} items failed and nothing was deleted.',
      'dialog.done.trashed': 'Moved to trash: {path}',
      'dialog.done.trashedMany': 'Moved to trash ({count} items):',
      'dialog.done.trashedMore_one': '{count} more is listed in Storage cleanup → Trash.',
      'dialog.done.trashedMore_other': '{count} more are listed in Storage cleanup → Trash.',
      'dialog.done.note': 'Restore it from Storage cleanup → Trash.',
      'dialog.undo.title': 'Delete undone',
      'dialog.undo.failedTitle': 'Undo incomplete',
      'dialog.undo.busy': 'Undoing…',
      'dialog.undo.result_one': 'Restored {count} item to its original location',
      'dialog.undo.result_other': 'Restored {count} items to their original locations',
      'dialog.undo.failed_one': '{count} item could not be restored; retry it from the Trash tab',
      'dialog.undo.failed_other': '{count} items could not be restored; retry them from the Trash tab',
      'dialog.undo.note': 'Restored entries left the Trash; failed ones are still there and can be retried individually.',
      'dialog.undo.busyRetry': 'Retrying…',
      'dialog.undo.cancelled_one': '{count} restore was cancelled and is still in the trash.',
      'dialog.undo.cancelled_other': '{count} restores were cancelled and are still in the trash.',
      'dialog.undo.failedListTitle': 'Why the restore failed:',
      'dialog.undo.failedListItem': '{target}: {reason}',
      'dialog.undo.partialNote': 'Only items moved to the trash are restored; items that were not moved or were deleted permanently are out of scope.',
      'dialog.undo.notRetained_one': '{count} more trashed item is not part of this undo; restore it from the Trash tab.',
      'dialog.undo.notRetained_other': '{count} more trashed items are not part of this undo; restore them from the Trash tab.',
      'dialog.undo.retryHint': 'Only failed restores are retried; items that already succeeded are not touched again.',
      'dialog.done.partial_one': '{count} item failed to delete; the window stays open so you can check it.',
      'dialog.done.partial_other': '{count} items failed to delete; the window stays open so you can check them.',
      'dialog.done.undoScope_one': 'Undo restores the {count} item moved to the trash from this result; items that were not moved or were deleted permanently stay as they are.',
      'dialog.done.undoScope_other': 'Undo restores the {count} items moved to the trash from this result; items that were not moved or were deleted permanently stay as they are.',
      'dialog.done.unaddressable_one': '{count} item was moved but has no trash entry to restore from; check the Trash tab.',
      'dialog.done.unaddressable_other': '{count} items were moved but have no trash entry to restore from; check the Trash tab.',
      'dialog.done.notRetained_one': '{count} more item was moved to the trash but is not part of this undo; restore it from the Trash tab.',
      'dialog.done.notRetained_other': '{count} more items were moved to the trash but are not part of this undo; restore them from the Trash tab.',
      'dialog.done.failedListTitle': 'Failed items and reasons:',
      'dialog.done.failedListItem': '{target}: {reason}',
      'dialog.done.failedMore_one': '{count} more failure is not listed.',
      'dialog.done.failedMore_other': '{count} more failures are not listed.',
      'dialog.clear.title': 'Workspace sessions cleared',
      'dialog.clear.stoppedTitle': 'Clearing stopped',
      'dialog.clear.emptyTitle': 'No sessions to clear',
      'dialog.clear.emptyNone': 'This workspace has no session logs yet.',
      'dialog.clear.emptyInUse_one': '{count} session log is open or running in this app run and cannot be deleted now; restart DSH and try again.',
      'dialog.clear.emptyInUse_other': '{count} session logs are open or running in this app run and cannot be deleted now; restart DSH and try again.',
      'dialog.clear.deferredMore_one': '{count} other Session is not part of this schedule; run the clear again after restarting.',
      'dialog.clear.deferredMore_other': '{count} other Sessions are not part of this schedule; run the clear again after restarting.',
      'dialog.clear.failedTitle': 'Could not read this workspace’s sessions',
      'dialog.clear.review_one': "“{title}” holds {count} session log; this review covers the first {batch}, and confirming clears the rest batch by batch.",
      'dialog.clear.review_other': "“{title}” holds {count} session logs; this review covers the first {batch}, and confirming clears the rest batch by batch.",
      'dialog.clear.reviewEmpty_one': "“{title}” holds {count} session log; check the ones to clear above, then confirm.",
      'dialog.clear.reviewEmpty_other': "“{title}” holds {count} session logs; check the ones to clear above, then confirm.",
      'dialog.clear.reviewLogs_one': 'This review covers {count} session log (including subagent sessions).',
      'dialog.clear.reviewLogs_other': 'This review covers {count} session logs (including subagent sessions).',
      'dialog.clear.scope': 'Only the session logs are deleted; the workspace folder and its registration stay as they are.',
      'dialog.clear.skipped_one': '{count} more is in use in this app run and is skipped; run the clear again after restarting DSH.',
      'dialog.clear.skipped_other': '{count} more are in use in this app run and are skipped; run the clear again after restarting DSH.',
      'dialog.clear.excluded_one': '{count} was un-checked and will not be cleared.',
      'dialog.clear.excluded_other': '{count} were un-checked and will not be cleared.',
      'dialog.clear.progress_one': 'Batch {batch} · {done} cleared',
      'dialog.clear.progress_other': 'Batch {batch} · {done} cleared',
      'dialog.clear.progressTotal_one': 'Cleared {done} of {total} · batch {batch}',
      'dialog.clear.progressTotal_other': 'Cleared {done} of {total} · batch {batch}',
      'dialog.clear.progressTotalAtLeast_one': 'Cleared {done} of at least {total} · batch {batch}',
      'dialog.clear.progressTotalAtLeast_other': 'Cleared {done} of at least {total} · batch {batch}',
      'dialog.clear.done_summary_one': 'Cleared {count} session log, {size} in total',
      'dialog.clear.done_summary_other': 'Cleared {count} session logs, {size} in total',
      'dialog.clear.stop.blocked_one': '{count} more cannot be deleted in its current state; try again later.',
      'dialog.clear.stop.blocked_other': '{count} more cannot be deleted in their current state; try again later.',
      'dialog.clear.stop.failed_one': '{count} more was not cleared: the delete request failed.',
      'dialog.clear.stop.failed_other': '{count} more were not cleared: the delete request failed.',
      'dialog.clear.stop.limit': 'The per-run safety limit was reached; run the clear again to continue.',
      'dialog.clear.stop.stopped_one': 'Stopped after this batch as requested; {count} more is not cleared. Run the clear again to continue.',
      'dialog.clear.stop.stopped_other': 'Stopped after this batch as requested; {count} more are not cleared. Run the clear again to continue.',
      'dialog.clear.trashNote': 'Cleared session logs can be restored from Storage cleanup → Trash.',
      'dialog.clear.permNote': 'Permanently deleted session logs cannot be restored.',
      'dialog.failed.planTitle': 'Could not prepare the deletion plan',
      'dialog.failed.deleteTitle': 'Deletion failed',
      'dialog.failed.deferTitle': 'Could not schedule the deletion',
      'dialog.failed.code': 'Error code: {code}',
      'dialog.failed.maybeExecuted': 'The Host may still be executing this deletion; refresh to check before trying again.',
      'menu.deleteSession': 'Delete session…',
      'menu.deleteWorkspace': 'Delete workspace folder…',
      'menu.clearWorkspaceSessions': 'Clear workspace sessions…',
      'menu.clearWorkspaceSessions.failed': 'Could not resolve this workspace menu target; refresh and try again.',
      'warn.WORKSPACE_MISSING': 'The workspace folder no longer exists; only the registration will be removed.',
      'warn.WORKSPACE_HAS_GIT': 'The folder contains .git, so uncommitted work will be lost.',
      'warn.SCAN_TRUNCATED': 'The scan budget was reached; the shown size is a lower bound.',
      'warn.LARGE_TARGET': 'The target is over 1 GB, so deletion may take a while.',
      'warn.FORCED_LIVE_SESSION': 'This session is in use in this app run; force deletion closes it and removes its log.',
      'warn.DEFERRED_ALREADY_APPLIED': 'The targets of this scheduled entry are already gone; treated as applied by the previous start.',
      'error.DEFERRED_ALREADY_APPLIED': 'The targets of this scheduled entry are already gone; treated as applied by the previous start.',
      'warn.SESSIONS_FROM_DIR': 'Some session logs live elsewhere but use this folder as their working directory; they will lose their grouping.',
      'warn.SESSION_HAS_DESCENDANTS': 'This session has subagent sessions, which will be deleted too.',
      'warn.SESSION_NOT_DELETABLE': 'A session with an unrecognizable stored layout was skipped instead of failing the whole plan.',
      'warn.WORKSPACE_CONTAINS_WORKSPACE': 'Another registered workspace is nested inside this folder and will be removed with it, without its own review step.',
      'warn.WORKSPACE_GIT_DIRTY': 'This repository has {count} uncommitted or untracked change(s); deleting this folder loses them.',
      'warn.WORKSPACE_GIT_UNPUSHED': 'This repository has {count} commit(s) that are not on any remote.',
      'warn.EXISTING_DATA_STAYS': 'Existing {field} data stays at the old location.',
      'error.BAD_REQUEST': 'The request was invalid. Refresh and try again.',
      'error.UNKNOWN_WORKSPACE': 'This workspace no longer exists. Refresh and try again.',
      'error.UNKNOWN_SESSION': 'This session no longer exists. Refresh and try again.',
      'error.PLAN_UNKNOWN': 'The check is no longer valid. Check again.',
      'error.PLAN_EXPIRED': 'The check expired. Check again.',
      'error.STATE_CHANGED': 'The target changed after the check. Review it again.',
      'error.CONFIRMATION_REQUIRED': 'The folder name is required for permanent deletion.',
      'error.CONFIRMATION_MISMATCH': 'The folder name does not match.',
      'error.PERMANENT_DISABLED': 'Permanent deletion is disabled; use the trash instead.',
      'error.PERMANENT_MULTIPLE_DIRECTORIES': 'Permanent deletion handles one workspace folder per plan; use the trash for batches.',
      'error.TRASH_UNAVAILABLE': 'The trash is unavailable, so the target cannot be moved.',
      'error.TRASH_CROSS_DEVICE': 'The target and the trash are on different disks and cannot be moved between them; permanent deletion is an alternative.',
      'error.TRASH_ENTRY_UNKNOWN': 'This trash entry no longer exists. Refresh.',
      'error.RESTORE_ORIGINAL_EXISTS': 'The original path already exists, so it cannot be restored.',
      'error.RESTORE_ORIGINAL_MISSING': 'The original parent directory is missing, so it cannot be restored.',
      'error.RESTORE_FAILED': 'Restoring failed. Try again.',
      'error.RESTORE_ENTRY_UNREADABLE': 'The trash entry cannot be read, so it cannot be restored.',
      'error.RESTORE_PAYLOAD_INVALID': 'The trash entry payload is invalid, so it cannot be restored.',
      'error.RESTORE_PAYLOAD_MISSING': 'The trash entry has no payload, so it cannot be restored.',
      'error.RESTORE_UNREADABLE': 'The trash entry contents cannot be read, so it cannot be restored.',
      'error.PATH_NOT_ABSOLUTE': 'This path is not absolute; deletion is refused.',
      'error.WORKSPACE_HAS_EXTRA_DIRECTORIES': 'This workspace lists additional folders beyond its main directory; remove them in DSH\'s Edit workspace dialog before deleting the workspace directory.',
      'error.WORKSPACE_ENVIRONMENT_UNREADABLE': 'The workspace\'s saved environment could not be read; the operation is refused to avoid an unsafe guess.',
      'error.PATH_NOT_DIRECTORY': 'This path is not a directory; deletion is refused.',
      'error.PATH_NOT_SESSION_DIR': 'This path is not a recognizable session directory; deletion is refused.',
      'error.SESSION_LIVE': 'This session is in use; deleting its log would corrupt it. Close the session or restart the app, then try again.',
      'error.SESSION_RUNNING': 'This session is running. Stop it or wait for it to finish, then try again.',
      'error.SESSION_NOT_DELETABLE': 'This session cannot be deleted.',
      'error.WORKSPACE_MISSING': 'The workspace folder no longer exists; only the registration will be removed.',
      'error.WORKSPACE_SYMLINK': 'This workspace is a symbolic link; deletion is refused.',
      'error.WORKSPACE_HAS_LIVE_SESSIONS': 'Sessions in this folder are in use, so it cannot be deleted. Close them or restart the app, then try again.',
      'error.WORKSPACE_CONTAINS_WORKSPACE': 'Another registered workspace is nested inside this folder, so permanent deletion of the whole folder is refused.',
      'error.PATH_PROTECTED': 'This path is protected; deletion is refused.',
      'error.PATH_SHALLOW': 'This path is too shallow; deletion is refused.',
      'error.PATH_CHANGED': 'The folder was moved or replaced. Refresh and try again.',
      'error.CONTAINS_DSH_HOME': 'This folder contains the DSH home directory; deletion is refused.',
      'error.IO_ERROR': 'A file system operation failed. Try again later.',
      'error.UNCHECKED_TARGET_LEAK': 'A target you un-checked would still be deleted, so the operation stopped; refresh and try again.',
      'error.INTERNAL': 'The server hit an internal error. Try again.',
      'error.DEFERRED_FULL': 'The scheduled-deletion queue is full. Cancel some entries and try again.',
      'error.DEFERRED_BUSY': 'Another process is updating or applying the deferred queue. Try again in a moment.',
      'error.BUSY': 'Another DSH process is deleting, restoring or emptying the trash. Try again in a moment.',
      'error.DEFERRED_TARGETS_CHANGED': 'The reviewed deletion set changed since it was queued. Review it anew and schedule it again.',
      'error.DEFERRED_ENTRY_UNKNOWN': 'That scheduled deletion no longer exists. Refresh and try again.',
      // 0.6.0: session usage (SPEC §10 "Usage (0.6.0)").
      'sessions.usage.toggle': 'Usage',
      'sessions.usage.toggleHint': 'Reads and folds this machine’s session logs on demand; shown only on this page and never uploaded.',
      'sessions.usage.unavailable': 'This DSH host does not provide session usage, so the usage columns are hidden.',
      'sessions.usage.total': 'Tokens',
      'sessions.usage.cacheHit': 'Cache hit',
      'sessions.usage.unknown': '—',
      'sessions.usage.totalTitle': 'Total tokens: {count}',
      'sessions.usage.cacheHitTitle': 'Cache hit rate: {rate}% (cache read {read} / miss {miss})',
      'sessions.usage.familyTitle': 'This session: {own}; family total including subagents: {family}',
      'sessions.usage.loading': 'Loading usage…',
      'sessions.usage.failed': 'Could not load usage',
      'sessions.usage.retry': 'Retry usage',
      'sessions.sort.usage': 'Largest usage',
      // 0.6.0: review-dialog family tree (SPEC §9 "The family tree (0.6.0)").
      'dialog.tree.label': 'Session tree with {count} subagent logs',
      'dialog.tree.badge.child': 'Subagent',
      'dialog.tree.badge.derived': 'Derived',
      'dialog.tree.selected_one': '{checked}/{total} log selected',
      'dialog.tree.selected_other': '{checked}/{total} logs selected',
      'dialog.tree.rootOff': 'This session is not selected, so its subagent logs will not be deleted.',
      // 0.6.0: permanent mode is irreversible; say so next to the mode selector.
      'dialog.mode.permIrreversible': 'Permanent deletion destroys the data immediately, cannot be undone, and does not go to the trash.',
      // 0.6.0: folder/cache opener (SPEC §4.11).
      'open.folder': 'Open folder',
      'open.cache': 'Open cache folder',
      'open.folderNamed': 'Open the folder for “{title}”',
      'open.cacheNamed': 'Open the session projection-cache folder',
      'open.errorTitle': 'Could not open the folder',
      'open.retry': 'Retry opening',
      'error.OPEN_FAILED': 'The system could not start a file manager to open that folder.',
      'error.OPEN_UNAVAILABLE': 'This platform has no file manager available to open folders.',
      'error.TOO_MANY_TARGETS': 'A review can name at most 64 targets; delete in batches or narrow the selection and try again.',
    }

    /**
     * Additional locale dictionaries, filled by the release script for the language-pack
     * ids activated in this build. The markers are load-bearing: the script rewrites only
     * the block between them. Baseline DSH UI locales are `zh` and `en`; other languages
     * arrive through language-pack plugins, so nothing is translated here upfront.
     */
    const EXTRA_LOCALE_DICTIONARIES = {
      // LOCALE_DICTIONARIES_START
      // LOCALE_DICTIONARIES_END
    }
    function hasKey(key) {
      return Object.prototype.hasOwnProperty.call(en, key)
    }

    // ---------------------------------------------------------------- format

    const numberFormat0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
    const numberFormat1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
    const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

    function formatNumber(value) {
      const numeric = typeof value === 'number' && isFinite(value) ? value : 0
      return numberFormat0.format(numeric)
    }

    /** KB/MB/GB thresholds with locale-aware grouping (SPEC §11). */
    function formatBytes(value) {
      const bytes = typeof value === 'number' && isFinite(value) && value > 0 ? value : 0
      if (bytes < 1024) return numberFormat0.format(bytes) + ' B'
      const units = ['KB', 'MB', 'GB', 'TB', 'PB']
      let scaled = bytes / 1024
      let index = 0
      while (scaled >= 1024 && index < units.length - 1) {
        scaled = scaled / 1024
        index += 1
      }
      const formatter = scaled < 10 ? numberFormat1 : numberFormat0
      return formatter.format(scaled) + ' ' + units[index]
    }

    /**
     * Compact token count for the usage column (`12.3k`, `1.2M`). Kept separate from
     * `formatBytes` because tokens are counts, not storage sizes.
     */
    function formatCompactTokens(value) {
      const tokens = typeof value === 'number' && isFinite(value) && value > 0 ? value : 0
      if (tokens < USAGE_COMPACT_STEP) return numberFormat0.format(tokens)
      const units = ['k', 'M', 'G', 'T']
      let scaled = tokens / USAGE_COMPACT_STEP
      let index = 0
      while (scaled >= USAGE_COMPACT_STEP && index < units.length - 1) {
        scaled = scaled / USAGE_COMPACT_STEP
        index += 1
      }
      const formatter = scaled < 10 ? numberFormat1 : numberFormat0
      return formatter.format(scaled) + units[index]
    }

    /** Whole-percent label for the cache-hit column (`87%`), or null when unknowable. */
    function formatUsagePercent(rate) {
      if (typeof rate !== 'number' || !isFinite(rate) || rate < 0 || rate > 1) return null
      return USAGE_PERCENT_FORMAT.format(Math.round(rate * 100)) + '%'
    }

    function formatTime(milliseconds) {
      if (typeof milliseconds !== 'number' || !isFinite(milliseconds) || milliseconds <= 0) return ''
      try {
        return timeFormat.format(new Date(milliseconds))
      } catch (error) {
        return ''
      }
    }
    // ---------------------------------------------------------- locale plurals

    /**
     * Active UI locale id, refreshed by `registerLocale` from the shared locale runtime.
     * Module-level on purpose: the copy layer (`plural`) and the bound translator are
     * shared by every mount of this plugin in one page.
     */
    let activeLocaleId = null
    /** One `Intl.PluralRules` per locale id; a language-pack registration needs no new code. */
    const pluralRulesCache = new Map()
    /**
     * The dictionaries actually registered with the locale runtime this load
     * (baseline zh/en plus EXTRA_LOCALE_DICTIONARIES). Kept module-level so the
     * variant lookup can see a language pack's extra plural keys (`_few`/`_many`),
     * which never exist in the English baseline.
     */
    let registeredDictionarySet = null

    /** @returns {Intl.PluralRules | null} rules for one locale id (cached, never throws). */
    function pluralRulesFor(localeId) {
      const id = typeof localeId === 'string' && localeId !== '' ? localeId : 'en'
      if (pluralRulesCache.has(id)) return pluralRulesCache.get(id)
      let rules = null
      try {
        rules = typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function'
          ? new Intl.PluralRules(id)
          : null
      } catch (error) {
        try {
          rules = typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function'
            ? new Intl.PluralRules('en')
            : null
        } catch (ignored) {
          rules = null
        }
      }
      pluralRulesCache.set(id, rules)
      return rules
    }

    /** The dictionary for one locale id in this load, else the English baseline. */
    function dictionaryFor(localeId) {
      const set = registeredDictionarySet
      if (!set) return en
      if (typeof localeId === 'string' && localeId !== '' && set[localeId] && typeof set[localeId] === 'object') {
        return set[localeId]
      }
      return set.en && typeof set.en === 'object' ? set.en : en
    }

    /**
     * Variant existence for the plural fallback chain. The active language's own
     * dictionary wins (a language pack may add `_few`/`_many`), then the English
     * baseline, which is the locale runtime's final fallback for every language.
     */
    function hasPluralVariant(key) {
      const active = dictionaryFor(activeLocaleId)
      if (active && Object.prototype.hasOwnProperty.call(active, key)) return true
      const set = registeredDictionarySet
      if (set && set.en && Object.prototype.hasOwnProperty.call(set.en, key)) return true
      return hasKey(key)
    }

    /** Pick `active` out of a locale snapshot, when it carries one. */
    function readLocaleIdFromSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return null
      const active = snapshot.active
      return typeof active === 'string' && active !== '' ? active : null
    }

    /** Read the current locale id from the shared locale runtime (all access guarded). */
    function readActiveLocaleId(locale) {
      if (!locale) return null
      try {
        if (typeof locale.getLocale === 'function') {
          const id = readLocaleIdFromSnapshot(locale.getLocale())
          if (id !== null) return id
        }
        if (typeof locale.getSnapshot === 'function') {
          const id = readLocaleIdFromSnapshot(locale.getSnapshot())
          if (id !== null) return id
        }
      } catch (error) {
        /* an unreadable locale runtime keeps the previous id (default `en` rules) */
      }
      return null
    }

    function setActiveLocaleId(value) {
      if (typeof value !== 'string' || value === '') return
      activeLocaleId = value
    }

    /**
     * Plural category for a count in the ACTIVE locale. A language pack that activates
     * `ru` (one/few/many/other) or `ja` (other only) is picked up without client changes;
     * zh/en output is unchanged because their baseline rules map to the same variants.
     */
    function pluralCategoryFor(count) {
      const value = typeof count === 'number' && isFinite(count) ? count : 0
      const rules = pluralRulesFor(activeLocaleId)
      if (rules !== null) {
        try {
          const category = rules.select(value)
          if (typeof category === 'string' && category !== '') return category
        } catch (error) { /* fall through to the numeric rule */ }
      }
      return value === 1 ? 'one' : 'other'
    }

    /**
     * `plural(t, 'count.file', 3)` → `key_<category>` → `key_other` → `key_one` → bare key,
     * with `{count}` filled. Missing variants fall through, so an English-only dictionary
     * still renders for a language pack that has more plural categories.
     */
    function plural(t, key, count, params) {
      const value = typeof count === 'number' && isFinite(count) ? count : 0
      const merged = Object.assign({ count: formatNumber(value) }, params)
      const category = pluralCategoryFor(value)
      const chain = [category, 'other', 'one']
      for (let i = 0; i < chain.length; i += 1) {
        const variant = key + '_' + chain[i]
        if (hasPluralVariant(variant)) return t(variant, merged)
      }
      return t(key, merged)
    }

    function middleEllipsis(text, max) {
      const value = typeof text === 'string' ? text : ''
      if (value.length <= max) return value
      const tail = Math.ceil((max - 1) / 2)
      const headLength = max - 1 - tail
      return value.slice(0, headLength) + '…' + value.slice(value.length - tail)
    }

    function baseName(path) {
      if (typeof path !== 'string' || path === '') return ''
      const parts = path.split(/[\\/]+/).filter(function (part) { return part.length > 0 })
      return parts.length > 0 ? parts[parts.length - 1] : ''
    }

    function shortId(id) {
      const value = typeof id === 'string' ? id : ''
      if (value.length <= 10) return value
      return value.slice(value.length - 8)
    }

    /** Turn an arbitrary target/session key into a DOM-id-safe fragment. */
    function domIdSafe(value) {
      return String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '-')
    }

    function isAbortError(error) {
      if (!error) return false
      return error.name === 'AbortError' || error.code === 20 || error.code === 'ABORT_ERR'
    }

    /** Read a plugin-owned boolean preference; a blocked or broken localStorage keeps the default. */
    function readBooleanPreference(key, fallback) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return fallback
        const raw = localStorage.getItem(key)
        if (raw === 'true') return true
        if (raw === 'false') return false
        return fallback
      } catch (error) {
        return fallback
      }
    }

    /** Persist a plugin-owned boolean preference; never throws (private mode may refuse writes). */
    function writeBooleanPreference(key, value) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        localStorage.setItem(key, value === true ? 'true' : 'false')
      } catch (error) {
        /* a blocked storage is not an error the page can act on */
      }
    }

    /**
     * Restore the page layout (`tab/sort/filter/limit`) from `PAGE_PREFS_STORAGE_KEY` (0.6.3 G).
     *
     * Every field is validated on its own: a corrupted blob, an unknown enum value or a nonsense
     * limit simply keeps the page default for that field instead of failing the whole restore.
     * Selection, search text and settings drafts are deliberately never persisted.
     * @returns {object} a partial page-state patch (possibly empty).
     */
    function readPagePrefs() {
      let raw = null
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return {}
        raw = localStorage.getItem(PAGE_PREFS_STORAGE_KEY)
      } catch (error) {
        return {}
      }
      if (typeof raw !== 'string' || raw === '') return {}
      let parsed = null
      try { parsed = JSON.parse(raw) } catch (error) { return {} }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const prefs = {}
      if (PAGE_PREFS_TABS.indexOf(parsed.tab) !== -1) prefs.tab = parsed.tab
      if (PAGE_PREFS_SORTS.indexOf(parsed.sessionSort) !== -1) prefs.sessionSort = parsed.sessionSort
      if (PAGE_PREFS_FILTERS.indexOf(parsed.sessionFilter) !== -1) prefs.sessionFilter = parsed.sessionFilter
      if (typeof parsed.sessionWorkspace === 'string' && parsed.sessionWorkspace.length <= PAGE_PREFS_WORKSPACE_MAX) {
        prefs.sessionWorkspace = parsed.sessionWorkspace
      }
      if (typeof parsed.sessionLimit === 'number' && isFinite(parsed.sessionLimit)) {
        const limit = Math.floor(parsed.sessionLimit)
        if (limit >= 1 && limit <= PAGE_PREFS_LIMIT_MAX) prefs.sessionLimit = limit
      }
      return prefs
    }

    /** Persist the page layout; guarded like every other plugin-owned localStorage access. */
    function writePagePrefs(state) {
      if (!state || typeof state !== 'object') return
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        const limit = typeof state.sessionLimit === 'number' && isFinite(state.sessionLimit)
          ? Math.max(1, Math.min(Math.floor(state.sessionLimit), PAGE_PREFS_LIMIT_MAX))
          : SESSION_PAGE_SIZE
        localStorage.setItem(PAGE_PREFS_STORAGE_KEY, JSON.stringify({
          tab: state.tab,
          sessionSort: state.sessionSort,
          sessionFilter: state.sessionFilter,
          sessionWorkspace: state.sessionWorkspace,
          sessionLimit: limit,
        }))
      } catch (error) {
        /* a blocked storage is not an error the page can act on */
      }
    }

    // --------------------------------------------------------- tiny utilities

    /** Minimal immutable store for React.useSyncExternalStore. */
    function createStore(initial) {
      let snapshot = initial
      const listeners = new Set()
      return {
        getSnapshot: function () { return snapshot },
        subscribe: function (listener) {
          listeners.add(listener)
          return function () { listeners.delete(listener) }
        },
        setState: function (patch) {
          const next = typeof patch === 'function' ? patch(snapshot) : Object.assign({}, snapshot, patch)
          if (next === snapshot) return
          snapshot = next
          Array.from(listeners).forEach(function (listener) {
            try { listener() } catch (error) { /* a broken subscriber must not break the store */ }
          })
        },
      }
    }

    /**
     * Stable inert store used only when the framework injects no `api` props into
     * a component (defensive: the registrations below always inject it). Keeping a
     * stable snapshot also satisfies useSyncExternalStore's identity contract.
     */
    const FALLBACK_DIALOG_STORE = (function () {
      const snapshot = initialDialogState()
      return {
        getSnapshot: function () { return snapshot },
        subscribe: function () { return function () { } },
      }
    })()

    const FALLBACK_PAGE_STORE = (function () {
      const snapshot = initialPageState()
      return {
        getSnapshot: function () { return snapshot },
        subscribe: function () { return function () { } },
        loadInventory: function () { return Promise.resolve() },
        dispose: function () { },
      }
    })()

    /** Stable inert catalog used when `api` is not injected (registration always injects it). */
    const FALLBACK_CATALOG = {
      getSnapshot: function () { return null },
      subscribe: function () { return function () { } },
    }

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
    // ------------------------------------------------------------------- HTTP

    /**
     * One deadline-guarded abort signal for a single `request` call (SPEC §8, 0.6.3 H).
     *
     * One manual `AbortController` + `setTimeout`, never `AbortSignal.timeout`/`any`: the timer
     * handle and the forwarded listener have to be released deterministically when the call
     * settles, or a page that keeps opening reviews leaks a timer per request. `dispose()` clears
     * both; `didTimeout()` keeps the "our deadline fired" signal distinct from a caller abort.
     * @param {AbortSignal | undefined} signal - caller's abort signal (supersede/unmount).
     * @param {number} timeoutMs - deadline in milliseconds.
     * @returns {{ signal: AbortSignal, didTimeout: () => boolean, dispose: () => void }}
     */
    function requestTimeoutGuard(signal, timeoutMs) {
      const controller = new AbortController()
      let timedOut = false
      let forward = null
      const timer = setTimeout(function () {
        timedOut = true
        try { controller.abort() } catch (error) { /* abort is best effort */ }
      }, timeoutMs)
      // Node keeps a pending deadline from holding the process open; browsers have no `unref`.
      if (timer && typeof timer.unref === 'function') timer.unref()
      if (signal) {
        if (signal.aborted === true) {
          try { controller.abort() } catch (error) { /* ignore */ }
        } else if (typeof signal.addEventListener === 'function') {
          forward = function () {
            try { controller.abort() } catch (error) { /* ignore */ }
          }
          signal.addEventListener('abort', forward)
        }
      }
      return {
        signal: controller.signal,
        didTimeout: function () { return timedOut },
        dispose: function () {
          clearTimeout(timer)
          if (forward !== null && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', forward)
          }
        },
      }
    }

    /**
     * POST JSON and normalize every inability to read the envelope into a
     * transport value (SPEC §8: non-JSON body, network failure, deadline expiry and
     * `{ok:false}` are distinct failures). A caller abort is re-thrown untouched; our own
     * deadline is reported as `{ transport: 'timeout' }` so the UI can offer a retry instead of
     * trusting a result that may never arrive. The deadline guard is always disposed in `finally`.
     * @param {string} path - document-relative API path.
     * @param {object} payload - request body.
     * @param {AbortSignal} [signal] - caller's abort signal.
     * @param {number} [timeoutMs] - deadline; one of the module-level REQUEST/PLAN/LONG values.
     */
    async function request(path, payload, signal, timeoutMs) {
      if (typeof fetch !== 'function') return { transport: 'network' }
      const deadline = typeof timeoutMs === 'number' && isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : REQUEST_TIMEOUT_MS
      const guard = requestTimeoutGuard(signal, deadline)
      try {
        let response
        try {
          response = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload === undefined ? {} : payload),
            signal: guard.signal,
          })
        } catch (error) {
          if (guard.didTimeout()) return { transport: 'timeout' }
          if (isAbortError(error)) throw error
          return { transport: 'network' }
        }
        if (path === ROUTE.trashPurgeReview && response.status === 404) return { transport: 'purgeReviewUnavailable' }
        let body
        try {
          body = await response.json()
        } catch (error) {
          if (guard.didTimeout()) return { transport: 'timeout' }
          if (isAbortError(error)) throw error
          return { transport: 'badResponse' }
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body) || typeof body.ok !== 'boolean') {
          return { transport: 'badResponse' }
        }
        return body
      } finally {
        guard.dispose()
      }
    }

    function toApiError(envelope) {
      if (envelope && envelope.transport) return { transport: envelope.transport }
      const error = envelope && envelope.error && typeof envelope.error === 'object' ? envelope.error : {}
      const details = error.details && typeof error.details === 'object' && !Array.isArray(error.details)
        ? error.details
        : null
      return {
        code: typeof error.code === 'string' ? error.code : null,
        message: typeof error.message === 'string' ? error.message : '',
        details: details,
      }
    }

    /** Localize a code, falling back to the Host message only for unknown codes. */
    function localizedCode(t, prefix, code, fallbackMessage) {
      if (typeof code === 'string' && code !== '') {
        const key = prefix + '.' + code
        if (hasKey(key)) return t(key)
      }
      if (typeof fallbackMessage === 'string' && fallbackMessage !== '') return fallbackMessage
      return t('error.unknown')
    }

    /**
     * Localize one plan warning. Count-bearing warnings (a `{count}` placeholder in the
     * dictionary) take the number from the payload when present, else from the Host
     * message's first integer (the Host messages carry exactly one count); when no
     * number is available the Host message is shown rather than a literal placeholder.
     */
    function warningText(t, warning) {
      const code = warning && typeof warning.code === 'string' ? warning.code : ''
      const message = warning && typeof warning.message === 'string' ? warning.message : ''
      if (code === '') return message !== '' ? message : t('error.unknown')
      const key = 'warn.' + code
      if (!hasKey(key)) return localizedCode(t, 'warn', code, message)
      const template = en[key]
      if (typeof template !== 'string' || template.indexOf('{count}') === -1) return t(key)
      let count = null
      if (warning && typeof warning.count === 'number' && isFinite(warning.count)) count = warning.count
      else if (warning && warning.details && typeof warning.details.count === 'number' && isFinite(warning.details.count)) count = warning.details.count
      else if (message !== '') {
        const found = message.match(/\d[\d,]*/)
        if (found !== null) {
          const parsed = Number(found[0].split(',').join(''))
          if (isFinite(parsed)) count = parsed
        }
      }
      if (count === null) return message !== '' ? message : t(key)
      return t(key, { count: formatNumber(count) })
    }

    function apiErrorText(t, error) {
      if (!error) return t('error.unknown')
      if (error.transport === 'network') return t('error.network')
      if (error.transport === 'badResponse') return t('error.badResponse')
      if (error.transport === 'purgeReviewUnavailable') return t('error.purgeReviewUnavailable')
      // The deadline fired: the Host may still be working (a delete can complete after the client
      // gave up), so the copy asks for a refresh before the user retries.
      if (error.transport === 'timeout') return t('error.timeout')
      return localizedCode(t, 'error', error.code, error.message)
    }

    function apiErrorCode(error) {
      if (!error || error.transport) return null
      return typeof error.code === 'string' && error.code !== '' ? error.code : null
    }
    // ------------------------------------------------------------- stylesheet

    const STYLE_ATTR = 'data-dsh-cleanup-styles'

    const STYLE_TEXT = [
      '.dsh-cleanup-page{container:cleanup / inline-size;display:flex;flex-direction:column;gap:12px;min-width:0;padding-block:14px max(16px,env(safe-area-inset-bottom));color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;overflow-wrap:anywhere}',
      '.dsh-cleanup-page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px 16px;flex-wrap:wrap}',
      '.dsh-cleanup-page-heading{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.dsh-cleanup-page-title{margin:0;font-size:17px;line-height:24px;font-weight:600}',
      '.dsh-cleanup-page-intro{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-page-updated{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}',
      '.dsh-cleanup-summary{display:flex;align-items:center;gap:4px 18px;flex-wrap:wrap;padding:10px 12px;background:var(--dsw-alias-bg-layer-2);border-radius:8px}',
      '.dsh-cleanup-summary-chip{font-size:12px;line-height:18px;font-weight:500;font-variant-numeric:tabular-nums}',
      // Contrast (0.7.0, P2-11): warning/success colour is a marker, never body text. Warning text
      // keeps the readable primary label colour and carries a semantic edge instead.
      '.dsh-cleanup-summary-chip-warn{color:var(--dsw-alias-label-primary);border-inline-start:2px solid var(--dsw-alias-state-warn-primary);padding-inline-start:6px}',
      '.dsh-cleanup-page-actions{display:flex;align-items:center;gap:8px;max-width:100%;flex-wrap:wrap;justify-content:flex-end}',
      '.dsh-cleanup-page-foot{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}',
      '.dsh-cleanup-tabs{display:flex;gap:2px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-cleanup-tab{appearance:none;border:0;background:transparent;font:inherit;font-size:13px;line-height:20px;padding:6px 10px;margin-bottom:-1px;color:var(--dsw-alias-label-secondary);border-bottom:2px solid transparent;cursor:pointer;border-radius:6px 6px 0 0}',
      '.dsh-cleanup-tab:hover{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}',
      '.dsh-cleanup-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:500}',
      '.dsh-cleanup-tab-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;margin-left:5px;padding:0 4px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 16%,transparent);color:var(--dsw-alias-brand-primary);font-size:10.5px;line-height:16px;font-variant-numeric:tabular-nums}',
      '.dsh-cleanup-panel{display:flex;flex-direction:column;gap:10px;min-height:120px;min-width:0}',
      '.dsh-cleanup-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;flex-wrap:wrap}',
      '.dsh-cleanup-list{display:flex;flex-direction:column;gap:8px;list-style:none;margin:0;padding:0}',
      '.dsh-cleanup-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);min-width:0}',
      '.dsh-cleanup-item-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.dsh-cleanup-item-head{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}',
      '.dsh-cleanup-item-title{font-size:13px;line-height:20px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}',
      '.dsh-cleanup-item-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:17px}',
      '.dsh-cleanup-item-actions{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}',
      '.dsh-cleanup-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}',
      '.dsh-cleanup-size{font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dsh-cleanup-sep{color:var(--dsw-alias-state-idle-primary)}',
      '.dsh-cleanup-badge{flex:none;display:inline-flex;align-items:center;font-size:11px;line-height:16px;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1)}',
      '.dsh-cleanup-badge-warn{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent)}',
      '.dsh-cleanup-badge-error{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}',
      '.dsh-cleanup-badge-success{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent)}',
      '.dsh-cleanup-badge-brand{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 40%,transparent)}',
      '.dsh-cleanup-badge-idle{color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-check{accent-color:var(--dsw-alias-brand-primary);flex:none;margin:0;width:14px;height:14px;cursor:pointer}',
      '.dsh-cleanup-row-select{display:inline-grid;place-items:center;flex:none;min-width:28px;min-height:28px;cursor:pointer;border-radius:6px}',
      '.dsh-cleanup-row-select:has(:focus-visible){outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dsh-cleanup-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;font:inherit;font-size:12.5px;line-height:18px;padding:5px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}',
      '.dsh-cleanup-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent)}',
      '.dsh-cleanup-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dsh-cleanup-btn:disabled{color:var(--dsw-alias-state-idle-primary);border-color:var(--dsw-alias-border-l1);cursor:not-allowed;background:transparent}',
      '.dsh-cleanup-btn-sm{padding:3px 10px;font-size:12px;line-height:17px}',
      '.dsh-cleanup-btn-ghost{border-color:transparent;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-btn-ghost:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-primary)}',
      // Outline danger: the red is a border/marker, never the label text. The primary label colour
      // keeps AA on every layer background in both schemes; no tinted fill at rest (0.7.0, P2-5).
      '.dsh-cleanup-btn-danger{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 65%,transparent)}',
      '.dsh-cleanup-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}',
      '.dsh-cleanup-btn-danger:disabled{color:var(--dsw-alias-state-idle-primary);border-color:var(--dsw-alias-border-l1);background:transparent}',
      // Solid danger for the irreversible permanent-delete confirmation (0.7.0, P1-3/P2-5). A deep
      // red with the on-colour label keeps >4.5:1 in both schemes; hover darkens further instead of
      // drifting towards the light label colour, which used to reduce contrast.
      '.dsh-cleanup-btn-danger-solid{color:var(--dsw-alias-label-on-color);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 65%,#000);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 65%,#000)}',
      '.dsh-cleanup-btn-danger-solid:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,#000);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,#000)}',
      '.dsh-cleanup-btn-danger-solid:disabled{color:var(--dsw-alias-state-idle-primary);border-color:var(--dsw-alias-border-l1);background:transparent}',
      '.dsh-cleanup-btn-accent{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent)}',
      // Sidebar workspace header control. DSH 0.4 renders the official
      // `sidebar.workspaces.header.action` slot and sizes the button itself; the width below only
      // matters to the legacy DOM fallback (installed when that slot is absent), whose marker
      // attribute below never exists on a Host that declares the slot.
      '.dsh-cleanup-sidebar-action{appearance:none;display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;padding:0;margin:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;-webkit-app-region:no-drag}',
      '.dsh-cleanup-sidebar-action:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dsh-cleanup-sidebar-action:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4176e6));outline-offset:-2px}',
      '.dsh-cleanup-sidebar-action svg{display:block;flex:none;width:16px;height:16px}',
      // Legacy-fallback-only: the native action cluster hugs two 28px icon buttons (max-width
      // 60px); the injected toggle makes three, so the cluster needs 92px while it is present.
      '[data-dsh-cleanup-workspace-actions]{max-width:92px!important}',
      '[data-dsh-cleanup-workspace-actions][class*="headerActionsHidden"]{max-width:0!important}',
      '.dsh-cleanup-banner{display:flex;align-items:flex-start;gap:10px;padding:8px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;background:var(--dsw-alias-bg-layer-2)}',
      '.dsh-cleanup-banner-warn{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);border-inline-start:3px solid var(--dsw-alias-state-warn-primary)}',
      '.dsh-cleanup-banner-error{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);border-inline-start:3px solid var(--dsw-alias-state-error-primary)}',
      '.dsh-cleanup-banner-text{flex:1;min-width:0}',
      '.dsh-cleanup-state{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:16px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-state-title{color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsh-cleanup-empty{padding:18px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;border:1px dashed var(--dsw-alias-border-l1);border-radius:10px}',
      '.dsh-cleanup-batchbar{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:10px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px;flex-wrap:wrap}',
      '.dsh-cleanup-batchbar-text{flex:1;color:var(--dsw-alias-label-secondary);min-width:0}',
      '.dsh-cleanup-selection-cap{flex-basis:100%;margin:0}',
      '.dsh-cleanup-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-toolbar-field{display:flex;align-items:center;gap:5px;min-width:0;max-width:100%}',
      '.dsh-cleanup-select{font:inherit;font-size:12.5px;line-height:18px;padding:4px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}',
      '.dsh-cleanup-select:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dsh-cleanup-deferred{display:flex;flex-direction:column;gap:8px}',
      '.dsh-cleanup-deferred-banner{align-items:center}',
      '.dsh-cleanup-deferred-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}',
      '.dsh-cleanup-deferred-entry{display:flex;align-items:center;gap:10px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);min-width:0;flex-wrap:wrap}',
      '.dsh-cleanup-deferred-entry-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.dsh-cleanup-deferred-lastrun{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-deferred-lastrun-block{display:flex;flex-direction:column;gap:4px}',
      '.dsh-cleanup-deferred-lastrun-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dsh-cleanup-deferred-listsum{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-deferred-results{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}',
      '.dsh-cleanup-deferred-result{display:flex;flex-direction:column;gap:2px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);min-width:0}',
      '.dsh-cleanup-deferred-result-head{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap}',
      '.dsh-cleanup-deferred-result-detail{font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);min-width:0}',
      '.dsh-cleanup-defer-hint{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}',
      '.dsh-cleanup-defer-hint-title{font-size:12px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-cleanup-done-paths{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}',
      '.dsh-cleanup-done-path{overflow-wrap:anywhere}',
      '.dsh-cleanup-overlay{position:fixed;inset:0;z-index:40;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;overscroll-behavior:contain}',
      // A dialog opened from the settings page renders inside the sheet, i.e. inside the
      // sheet's fixed, z-index-1000 stacking context, where its panel is z-index 1. 60 keeps
      // the review above every sheet surface without ever competing with the sheet itself.
      '.dsh-cleanup-overlay-inline{z-index:60}',
      '.dsh-cleanup-backdrop{position:absolute;inset:0;background:var(--dsw-alias-bg-base);opacity:.72}',
      '.dsh-cleanup-dialog{position:relative;z-index:1;display:flex;flex-direction:column;width:600px;max-width:100%;max-height:calc(100vh - 48px);container:cleanup / inline-size;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;box-shadow:0 18px 48px color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent);font-size:13px;line-height:20px;overflow:hidden}',
      '.dsh-cleanup-dialog:focus{outline:none}',
      '.dsh-cleanup-dialog-head{display:flex;flex-direction:column;gap:3px;padding:16px 20px 10px}',
      '.dsh-cleanup-dialog-title{margin:0;font-size:15px;line-height:22px;font-weight:600}',
      // The target line is a flex row (0.7.0): a long path ellipsizes instead of pushing the
      // "Open folder" button out of the clip box.
      '.dsh-cleanup-dialog-sub{display:flex;align-items:center;gap:8px;min-width:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-dialog-sub-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}',
      '.dsh-cleanup-dialog-sub .dsh-cleanup-open{flex:none}',
      '.dsh-cleanup-dialog-body{flex:1;min-height:200px;overflow:auto;padding:2px 20px 14px;display:flex;flex-direction:column;gap:14px}',
      '.dsh-cleanup-dialog-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding:10px 20px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}',
      '.dsh-cleanup-dialog-footer .dsh-cleanup-progress{margin-right:auto}',
      '.dsh-cleanup-progress{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-section{display:flex;flex-direction:column;gap:8px}',
      '.dsh-cleanup-section-title{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;line-height:17px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-section-title-error{color:var(--dsw-alias-label-primary);border-inline-start:3px solid var(--dsw-alias-state-error-primary);padding-inline-start:8px}',
      '.dsh-cleanup-notices{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}',
      '.dsh-cleanup-notice{display:flex;align-items:flex-start;gap:8px;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}',
      '.dsh-cleanup-notice-warn{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,transparent);border-inline-start:3px solid var(--dsw-alias-state-warn-primary)}',
      '.dsh-cleanup-notice-error{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent);border-inline-start:3px solid var(--dsw-alias-state-error-primary)}',
      // The mark stays a semantic marker; only the surrounding text is label-primary.
      '.dsh-cleanup-notice-error .dsh-cleanup-notice-mark{color:var(--dsw-alias-state-error-primary)}',
      '.dsh-cleanup-blocker-targets{margin-top:3px;overflow-wrap:anywhere}.dsh-cleanup-blocker-targets summary{cursor:pointer}.dsh-cleanup-blocker-targets ul{margin:3px 0;padding-inline-start:20px}',
      '.dsh-cleanup-notice-mark{flex:none;width:14px;text-align:center;font-weight:600}',
      '.dsh-cleanup-totals{font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.dsh-cleanup-muted{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-restore-notice{display:flex;flex-direction:column;gap:2px}',
      '.dsh-cleanup-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}',
      '.dsh-cleanup-modes{display:flex;align-items:flex-start;gap:8px}',
      '.dsh-cleanup-mode{position:relative;flex:1;min-width:0;display:flex}',
      '.dsh-cleanup-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
      '.dsh-cleanup-mode-card{display:flex;flex-direction:column;gap:2px;width:100%;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;cursor:pointer;background:transparent;min-width:0}',
      '.dsh-cleanup-mode-active .dsh-cleanup-mode-card{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent)}',
      '.dsh-cleanup-mode-disabled .dsh-cleanup-mode-card{cursor:not-allowed;opacity:.62}',
      '.dsh-cleanup-sr:focus-visible+.dsh-cleanup-mode-card{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dsh-cleanup-mode-label{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary)}',
      '.dsh-cleanup-radio{flex:none;width:12px;height:12px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);box-sizing:border-box;margin-top:3px}',
      '.dsh-cleanup-mode-card{flex-direction:row;align-items:flex-start;gap:8px}',
      '.dsh-cleanup-mode-card .dsh-cleanup-mode-text{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.dsh-cleanup-mode-active .dsh-cleanup-radio{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);box-shadow:inset 0 0 0 2px var(--dsw-alias-bg-layer-1)}',
      '.dsh-cleanup-mode-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-checkrow{display:flex;align-items:center;gap:8px;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary);cursor:pointer}',
      // Review rows: one checkbox per reviewed target; the plan items that ride along with it
      // (subagent logs, folder Sessions) collapse underneath instead of flooding the list.
      '.dsh-cleanup-inline-action{display:inline-flex;align-items:center;background:none;border:none;padding:3px 6px;margin:-3px -6px;min-height:24px;border-radius:6px;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}',
      '.dsh-cleanup-inline-action:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent)}',
      '.dsh-cleanup-inline-action:disabled{opacity:.5;cursor:default}',
      // Cascade fix (0.7.0, P2-7): the summary chip is a button carrying both classes; without this
      // later, more specific rule the generic inline-action reset would win colour/border/font.
      '.dsh-cleanup-summary-chip-warn.dsh-cleanup-inline-action{color:var(--dsw-alias-label-primary);border-inline-start:2px solid var(--dsw-alias-state-warn-primary);padding-inline-start:6px;font-weight:500}',
      '.dsh-cleanup-select-actions{display:flex;align-items:center;gap:12px;margin-left:auto}',
      '.dsh-cleanup-select-required{font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsh-cleanup-target-list{display:flex;flex-direction:column;gap:8px}',
      '.dsh-cleanup-target-block{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dsh-cleanup-target{display:flex;align-items:flex-start;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);cursor:pointer;min-width:0}',
      '.dsh-cleanup-target-off{opacity:.55}',
      '.dsh-cleanup-target-check{accent-color:var(--dsw-alias-brand-primary);flex:none;width:14px;height:14px;margin:2px 0 0;cursor:pointer}',
      '.dsh-cleanup-target-mark{flex:none;width:14px;text-align:center;color:var(--dsw-alias-label-secondary);font-weight:600}',
      '.dsh-cleanup-target-children{display:flex;flex-direction:column;gap:6px;padding-left:24px}',
      '.dsh-cleanup-target-more{align-self:flex-start;display:inline-flex;align-items:center;background:none;border:none;padding:3px 2px;margin:-3px -2px;min-height:24px;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;text-decoration:underline}',
      '.dsh-cleanup-target-more:disabled{opacity:.6;cursor:default;text-decoration:none}',
      '.dsh-cleanup-target-child-list{display:flex;flex-direction:column;gap:6px}',
      '.dsh-cleanup-tree{display:flex;flex-direction:column;gap:2px;padding:2px 0}',
      '.dsh-cleanup-tree-summary{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);padding:2px 0 4px}',
      '.dsh-cleanup-tree-node{display:flex;align-items:center;gap:8px;padding:4px 8px;border-radius:6px;min-width:0;cursor:pointer}',
      '.dsh-cleanup-tree-node:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dsh-cleanup-tree-check{accent-color:var(--dsw-alias-brand-primary);flex:none;width:13px;height:13px;cursor:pointer}',
      '.dsh-cleanup-tree-node .dsh-cleanup-item-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-cleanup-tree-meta{margin-left:auto;flex:none;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-usage{display:inline-flex;gap:10px;margin-left:8px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-usage-total{min-width:54px;text-align:right}',
      '.dsh-cleanup-usage-hit{min-width:42px;text-align:right}',
      '.dsh-cleanup-usage-unavailable{flex-basis:100%}',
      '.dsh-cleanup-usage-error{display:inline-flex;align-items:center;gap:8px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-primary);border-inline-start:2px solid var(--dsw-alias-state-error-primary);padding-inline-start:6px}',
      '.dsh-cleanup-perm-warning{margin-top:6px}',
      '.dsh-cleanup-session-group{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dsh-cleanup-field{display:flex;flex-direction:column;gap:5px}',
      '.dsh-cleanup-field-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}',
      '.dsh-cleanup-input{font:inherit;font-size:13px;line-height:20px;padding:5px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);outline:none;box-sizing:border-box}',
      '.dsh-cleanup-input:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.dsh-cleanup-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary)}',
      '.dsh-cleanup-field-error{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-primary);border-inline-start:2px solid var(--dsw-alias-state-error-primary);padding-inline-start:6px}',
      '.dsh-cleanup-spinner{flex:none;width:13px;height:13px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:dsh-cleanup-spin .8s linear infinite}',
      '@keyframes dsh-cleanup-spin{to{transform:rotate(360deg)}}',
      '.dsh-cleanup-skeleton{display:flex;flex-direction:column;gap:10px;padding:6px 0}',
      '.dsh-cleanup-skeleton-line{height:12px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);animation:dsh-cleanup-pulse 1.4s ease-in-out infinite}',
      '.dsh-cleanup-skeleton-line:nth-child(2){width:82%}',
      '.dsh-cleanup-skeleton-line:nth-child(3){width:64%}',
      '@keyframes dsh-cleanup-pulse{0%,100%{opacity:.55}50%{opacity:1}}',
      '.dsh-cleanup-done{display:flex;flex-direction:column;gap:8px}',
      '.dsh-cleanup-done-title{font-size:13.5px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary);border-inline-start:3px solid var(--dsw-alias-state-success-primary);padding-inline-start:8px}',
      '.dsh-cleanup-failed{display:flex;flex-direction:column;gap:8px}',
      '.dsh-cleanup-failed-title{font-size:13.5px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary);border-inline-start:3px solid var(--dsw-alias-state-error-primary);padding-inline-start:8px}',
      '.dsh-cleanup-settings{display:flex;flex-direction:column;gap:14px}',
      '.dsh-cleanup-group{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);min-width:0}',
      '.dsh-cleanup-setting{display:flex;align-items:center;gap:12px;flex-wrap:wrap;min-width:0}',
      '.dsh-cleanup-setting-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.dsh-cleanup-setting-label{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary)}',
      '.dsh-cleanup-setting-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-setting-control{display:flex;align-items:center;gap:6px;flex:none}',
      '.dsh-cleanup-input-sm{width:140px}',
      '.dsh-cleanup-search-input{width:180px}',
      '.dsh-cleanup-session-count{justify-content:flex-start}',
      '.dsh-cleanup-status-success{color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-status-success::before{content:"";display:inline-block;width:6px;height:6px;margin-inline-end:5px;border-radius:50%;background:var(--dsw-alias-state-success-primary);vertical-align:middle}',
      '.dsh-cleanup-status-warn{color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-status-warn::before{content:"";display:inline-block;width:6px;height:6px;margin-inline-end:5px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);vertical-align:middle}',
      '.dsh-cleanup-retention{flex-direction:column;align-items:stretch}',
      '.dsh-cleanup-retention .dsh-cleanup-item-actions{justify-content:flex-start}',
      '.dsh-cleanup-deferred-retained{display:flex;flex-direction:column;gap:6px;padding-top:4px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-cleanup-deferred-banner .dsh-cleanup-banner-text{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px}',
      '.dsh-cleanup-wizard{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);min-width:0}',
      '.dsh-cleanup-wizard:focus{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dsh-cleanup-wizard-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.dsh-cleanup-wizard-title{margin:0;font-size:13px;line-height:20px;font-weight:600}',
      '.dsh-cleanup-wizard-filters{display:flex;flex-wrap:wrap;gap:10px 14px;margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;min-width:0}',
      '.dsh-cleanup-wizard-legend{padding:0 4px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-wizard-field{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.dsh-cleanup-wizard-field-label{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-wizard-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-wizard-toggle{display:flex;align-items:center;gap:8px;font-size:12.5px;line-height:18px;cursor:pointer}',
      '.dsh-cleanup-wizard-capnote{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-wizard-result-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.dsh-cleanup-wizard-summary{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.dsh-cleanup-wizard-warn{font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);font-weight:500;text-decoration:underline dotted var(--dsw-alias-state-warn-primary);text-underline-offset:3px}',
      '.dsh-cleanup-wizard-selectbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:12px;line-height:18px}',
      '.dsh-cleanup-wizard-selectall{display:flex;align-items:center;gap:8px;cursor:pointer}',
      '.dsh-cleanup-wizard-results{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.dsh-cleanup-wizard-list{display:flex;flex-direction:column;gap:6px;max-height:360px;overflow:auto;min-width:0}',
      '.dsh-cleanup-wizard-row{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);min-width:0}',
      '.dsh-cleanup-wizard-row-blocked{opacity:.72}',
      '.dsh-cleanup-wizard-row-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.dsh-cleanup-wizard-blockers{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-primary);border-inline-start:2px solid var(--dsw-alias-state-error-primary);padding-inline-start:6px}',
      '.dsh-cleanup-wizard-footer{display:flex;justify-content:flex-end;gap:8px}',
      '.dsh-cleanup-progress-items{font-variant-numeric:tabular-nums}',
      '.dsh-cleanup-progress-elapsed{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}',
      '.dsh-cleanup-measure-progress{display:inline-flex;align-items:center;gap:6px;font-variant-numeric:tabular-nums}',
      '.dsh-cleanup-measure-progress progress{width:70px;height:6px;accent-color:var(--dsw-alias-brand-primary)}',
      // The settings sheet can be narrow on a wide monitor. Keep the list responsive to its own width.
      '.dsh-cleanup-page-heading{flex:1 1 300px}',
      // The dialog renders beside the page in the sheet, so it never inherited these size rules
      // (0.7.0, P3): scope them to the dialog root too. Neither rule reaches the side panel.
      '.dsh-cleanup-page :is(.dsh-cleanup-btn,.dsh-cleanup-select,.dsh-cleanup-input),.dsh-cleanup-dialog :is(.dsh-cleanup-btn,.dsh-cleanup-select,.dsh-cleanup-input){min-height:32px;min-width:0;max-width:100%;box-sizing:border-box}',
      '.dsh-cleanup-page .dsh-cleanup-btn,.dsh-cleanup-dialog .dsh-cleanup-btn{white-space:normal;overflow-wrap:anywhere}',
      '.dsh-cleanup-page .dsh-cleanup-input:focus-visible,.dsh-cleanup-dialog .dsh-cleanup-input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dsh-cleanup-filters{gap:8px 12px;align-items:flex-end}',
      '.dsh-cleanup-filters .dsh-cleanup-toolbar-field:not(.dsh-cleanup-usage-toggle){flex:1 1 130px;flex-direction:column;align-items:stretch;gap:3px}',
      '.dsh-cleanup-filters .dsh-cleanup-toolbar-field.dsh-cleanup-search{flex:2 1 170px}',
      '.dsh-cleanup-filters .dsh-cleanup-search-input{width:100%}',
      '.dsh-cleanup-usage-toggle{min-height:32px;cursor:pointer}',
      '.dsh-cleanup-filter-actions{flex-basis:100%}.dsh-cleanup-filter-actions>button{margin-inline-start:auto}',
      '.dsh-cleanup-session-count{gap:4px}.dsh-cleanup-session-count>span{margin-inline-end:auto}',
      '.dsh-cleanup-wizard-quick{display:flex;align-items:center;flex-wrap:wrap;gap:8px;flex-basis:100%;font-size:12px}',
      '.dsh-cleanup-wizard-field{flex:1 1 145px;max-width:100%}.dsh-cleanup-wizard-field .dsh-cleanup-input{width:100%}',
      '.dsh-cleanup-records{gap:0;border-block:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-cleanup-records>*+*,.dsh-cleanup-records .dsh-cleanup-target-child-list>*{border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-cleanup-records .dsh-cleanup-item{display:grid;grid-template-columns:32px minmax(0,1fr) 96px 138px;gap:8px;padding:10px 6px;background:transparent;border:0;border-radius:0;scroll-margin-top:72px}',
      '.dsh-cleanup-records .dsh-cleanup-trash-item{grid-template-columns:minmax(0,1fr) 96px 236px;padding-inline:10px}',
      '.dsh-cleanup-records>.dsh-cleanup-item+.dsh-cleanup-item{border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-cleanup-records .dsh-cleanup-item:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}',
      '.dsh-cleanup-records .dsh-cleanup-item:has(>.dsh-cleanup-row-select input:checked){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,transparent);box-shadow:inset 3px 0 var(--dsw-alias-brand-primary)}',
      '.dsh-cleanup-records .dsh-cleanup-item-title{font-weight:600}',
      '.dsh-cleanup-records :is(.dsh-cleanup-item-meta,.dsh-cleanup-path),.dsh-cleanup-settings .dsh-cleanup-setting-hint{font-size:12px;line-height:18px}',
      '.dsh-cleanup-records .dsh-cleanup-item-actions{gap:4px;min-width:0}',
      '.dsh-cleanup-records .dsh-cleanup-open{padding:0;width:32px;flex-shrink:0}',
      '.dsh-cleanup-records .dsh-cleanup-purge{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,transparent)}',
      '.dsh-cleanup-purge-warning{grid-column:1/-1;font-size:12px;color:var(--dsw-alias-label-primary);border-inline-start:2px solid var(--dsw-alias-state-error-primary);padding-inline-start:6px}',
      '.dsh-cleanup-row-size{display:grid;justify-items:end;align-content:center;gap:5px;text-align:right;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dsh-cleanup-row-size .dsh-cleanup-size{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-cleanup-size-track{display:flex;width:76px;height:4px;background:var(--dsw-alias-border-l1);border-radius:4px;overflow:hidden}',
      '.dsh-cleanup-size-track>span{background:var(--dsw-alias-brand-primary);border-radius:inherit}',
      '.dsh-cleanup-session-link{font-size:12px;color:var(--dsw-alias-brand-primary);text-decoration:underline;text-underline-offset:3px;min-height:24px}',
      '.dsh-cleanup-records :is(.dsh-cleanup-session-group,.dsh-cleanup-target-child-list){gap:0}',
      '.dsh-cleanup-records .dsh-cleanup-target-children{padding-left:16px;gap:0;border-left:2px solid var(--dsw-alias-border-l1)}',
      '.dsh-cleanup-records .dsh-cleanup-target-more{padding:0 0 6px 26px;min-height:28px;font-size:12px}',
      '.dsh-cleanup-records .dsh-cleanup-target-children .dsh-cleanup-target-children{padding-left:4px}',
      '.dsh-cleanup-settings .dsh-cleanup-group{padding:14px;gap:12px}',
      '.dsh-cleanup-settings .dsh-cleanup-section-title{font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.dsh-cleanup-settings .dsh-cleanup-setting+.dsh-cleanup-setting{padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-cleanup-settings .dsh-cleanup-setting-main{flex-basis:180px}',
      '.dsh-cleanup-settings .dsh-cleanup-setting-control{max-width:100%}',
      // 0.6.3 a11y: one visible focus ring for the controls that relied on the UA default (tabs and
      // inline text buttons were effectively invisible on the coloured cards).
      '.dsh-cleanup-tab:focus-visible,.dsh-cleanup-inline-action:focus-visible,.dsh-cleanup-target-more:focus-visible,.dsh-cleanup-open:focus-visible,.dsh-cleanup-usage-toggle input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dsh-cleanup-tree-node:focus-within,.dsh-cleanup-checkrow:focus-within,.dsh-cleanup-target:focus-within{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px;border-radius:8px}',
      '@media (prefers-reduced-motion:reduce){.dsh-cleanup-spinner{animation:none}.dsh-cleanup-skeleton-line{animation:none;opacity:.8}}',
      '@container cleanup (max-width:560px){',
      '.dsh-cleanup-modes{flex-direction:column}.dsh-cleanup-item{flex-wrap:wrap}',
      '.dsh-cleanup-page-heading{flex-basis:100%}.dsh-cleanup-page-actions{justify-content:flex-start}',
      '.dsh-cleanup-records .dsh-cleanup-item{grid-template-columns:36px minmax(0,1fr) 88px;gap:4px;padding-inline:2px}',
      '.dsh-cleanup-records .dsh-cleanup-trash-item{grid-template-columns:minmax(0,1fr) 88px}',
      '.dsh-cleanup-records .dsh-cleanup-item-actions{grid-column:1/-1;gap:8px}',
      '.dsh-cleanup-page :is(.dsh-cleanup-btn,.dsh-cleanup-tab,.dsh-cleanup-select,.dsh-cleanup-input,.dsh-cleanup-row-select,.dsh-cleanup-usage-toggle),.dsh-cleanup-dialog :is(.dsh-cleanup-btn,.dsh-cleanup-select,.dsh-cleanup-input){min-height:40px}',
      '.dsh-cleanup-tab{padding-inline:6px}.dsh-cleanup-batchbar{gap:6px;padding:6px}.dsh-cleanup-batchbar-text{flex-basis:100%}',
      '.dsh-cleanup-banner{flex-wrap:wrap}.dsh-cleanup-banner:not(.dsh-cleanup-retention)>.dsh-cleanup-banner-text{flex-basis:200px}.dsh-cleanup-usage{flex-wrap:wrap;margin-left:0;gap:4px}',
      '.dsh-cleanup-wizard-field{max-width:100%}.dsh-cleanup-wizard-footer{flex-wrap:wrap}',
      '}',
    ].join('')

    /**
     * Install the plugin stylesheet once and return its remover. A duplicate from a
     * crashed previous load is replaced rather than stacked.
     */
    function installStyles() {
      if (typeof document === 'undefined' || !document.head) return function () { }
      const previous = document.querySelectorAll('style[' + STYLE_ATTR + ']')
      for (let i = 0; i < previous.length; i += 1) {
        if (previous[i].parentNode) previous[i].parentNode.removeChild(previous[i])
      }
      const style = document.createElement('style')
      style.setAttribute(STYLE_ATTR, '')
      style.textContent = STYLE_TEXT
      document.head.appendChild(style)
      return function () {
        if (style.parentNode) style.parentNode.removeChild(style)
      }
    }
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
    // ------------------------------------------------------------------ dialog

    /**
     * Single review dialog. State lives in the module-level store owned by
     * `apply`, so the overlay entry can mount/unmount without losing an open
     * review; data and timers are owned by `apply` and disposed with the plugin
     * (and by this component on unmount, per SPEC §7).
     */
    function CleanupDialog(props) {
      const api = props.api
      const t = props.t || (api && api.t)
      // `settings` is the copy rendered inside the storage-cleanup settings page; it presents
      // only a review opened from that page. `overlay` is the shell.overlay entry, which serves
      // the context-menu actions. Each copy stands down for the other's dialog.
      const surface = props.surface === 'settings' ? 'settings' : 'overlay'
      const store = (api && api.dialogStore) || FALLBACK_DIALOG_STORE
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const catalogApi = (api && api.catalog) || FALLBACK_CATALOG
      const catalog = useSyncExternalStore(catalogApi.subscribe, catalogApi.getSnapshot)
      const titleId = useId()
      const modeLabelId = useId()
      const describedById = useId()
      const modeGroupName = 'dsh-cleanup-mode-' + String(titleId).replace(/[^a-zA-Z0-9_-]/g, '')
      const panelRef = useRef(null)
      const cancelRef = useRef(null)
      const closeRef = useRef(null)
      const retryRef = useRef(null)
      const doneRef = useRef(null)
      const backdropDownRef = useRef(false)
      const lastPhaseRef = useRef('idle')

      const phase = state.phase
      const busy = phase === 'deleting' || phase === 'deferring'
      // 0.6.5: a restore walk is a second busy state of the done view; it blocks dismissal and Done
      // while offering its own cancel control.
      const restoring = state.undoBusy === true
      // Both copies subscribe to one dialog store; only the copy that owns the current surface
      // may take the scroll lock, or the two would interleave their save/restore of
      // <html>.style.overflow and leave the page locked after the dialog closes.
      const modalVisible = state.surface === surface && phase !== 'idle'

      // SPEC §10 / P3 #14: report elapsed time while a delete is in flight. The timer
      // only runs during `deleting`, starts from the store's stamp, and is cleared when
      // the phase settles (success, failure, dismiss or unmount).
      const [deleteElapsedSeconds, setDeleteElapsedSeconds] = useState(0)
      // Which reviewed rows have their ride-along list (subagent logs / swept folder Sessions) open.
      // Presentation-only state, keyed by `kind:id`, so it survives a re-plan; it lives in the
      // dialog store so both mounted copies agree and tests can drive it.
      const expandedGroups = state.expandedGroups && typeof state.expandedGroups === 'object' ? state.expandedGroups : {}

      useEffect(function () {
        if (phase !== 'deleting') return undefined
        setDeleteElapsedSeconds(0)
        const timer = setInterval(function () {
          setDeleteElapsedSeconds(function (value) { return value + 1 })
        }, 1000)
        return function () { clearInterval(timer) }
      }, [phase, state.deletingStartedAt])

      useEffect(function () {
        if (!api) return undefined
        return function () {
          const snapshot = api.dialogStore.getSnapshot()
          // Only the copy that owns the current surface may tear the review down: an overlay review
          // opened while the sheet closed (and vice versa) belongs to the other copy and survives.
          if (snapshot.surface !== surface) return
          // P1-5 (0.7.0): a delete/queue/undo already on the wire is not cancelled by an overlay or
          // sheet unmount. The Host keeps executing; aborting would stop the batch halfway and lose
          // the results. Keep the state so any re-mount shows the settled result; a clean result
          // still closes itself with a toast (0.7.0).
          if (
            snapshot.phase === 'deleting'
            || snapshot.phase === 'deferring'
            || snapshot.undoBusy === true
          ) {
            api.dialogStore.setState({ keepSummary: true })
            return
          }
          // A sheet-hosted review dies with the sheet, but an overlay review must not tear down a
          // dialog the settings copy is still presenting (and vice versa).
          if (surface === 'settings') {
            api.closeDialog()
            return
          }
          api.disposeDialog()
        }
      }, [api, surface])

      // Focus moves only when the dialog ENTERS a phase. A re-plan keeps the
      // phase ('review') and only re-renders `state.plan` / `state.refreshing`, so
      // it must never steal focus from the control the user is operating.
      useEffect(function () {
        const entered = lastPhaseRef.current !== phase
        lastPhaseRef.current = phase
        if (!entered || phase === 'idle') return
        let target
        if (phase === 'planning' || phase === 'deleting' || phase === 'deferring') target = panelRef.current
        else if (phase === 'review') target = cancelRef.current
        else if (phase === 'failed') target = retryRef.current || closeRef.current || panelRef.current
        else if (phase === 'done') target = doneRef.current || panelRef.current
        else if (phase === 'deferred') target = closeRef.current || panelRef.current
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }) } catch (error) { /* focus is best effort */ }
        }
      }, [phase])

      // Lock background scrolling while the modal is mounted, and restore
      // whatever the host had set when it unmounts.
      useEffect(function () {
        if (!modalVisible || typeof document === 'undefined' || !document.documentElement) return undefined
        const root = document.documentElement
        const body = document.body
        const previousRootOverflow = root.style.overflow
        const previousBodyOverflow = body ? body.style.overflow : ''
        const previousPaddingRight = root.style.paddingRight
        let scrollbar = 0
        try {
          if (typeof window !== 'undefined' && typeof window.innerWidth === 'number') {
            scrollbar = Math.max(0, window.innerWidth - root.clientWidth)
          }
        } catch (error) { scrollbar = 0 }
        root.style.overflow = 'hidden'
        if (body) body.style.overflow = 'hidden'
        if (scrollbar > 0) root.style.paddingRight = scrollbar + 'px'
        return function () {
          root.style.overflow = previousRootOverflow
          if (body) body.style.overflow = previousBodyOverflow
          if (scrollbar > 0) root.style.paddingRight = previousPaddingRight
        }
      }, [modalVisible])

      // Keyboard contract (SPEC §9): Escape dismisses in review/failed (and while
      // planning), never while deleting; Tab keeps focus inside the dialog. The
      // listener is document-level so it still works if focus fell to <body>.
      useEffect(function () {
        if (typeof document === 'undefined' || !api) return undefined
        if (phase === 'idle') return undefined
        function handleKeyDown(event) {
          if (event.defaultPrevented) return
          if (event.key === 'Escape') {
            // Never dismiss mid-delete. The propagation stops also matter for a dialog hosted inside
            // the settings sheet: its own document-level Escape listener must not close the panel
            // underneath the review. stopPropagation alone cannot silence a listener already
            // registered on the same node, so stopImmediatePropagation covers those when available
            // (a listener registered earlier still runs first — that is the host's call, not ours).
            event.preventDefault()
            event.stopPropagation()
            if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
            if (busy || restoring) return
            api.dismissDialog()
            return
          }
          if (event.key === 'Tab') trapFocus(event, panelRef.current)
        }
        document.addEventListener('keydown', handleKeyDown, true)
        return function () { document.removeEventListener('keydown', handleKeyDown, true) }
      }, [api, phase, busy, restoring])

      if (!api) return null
      if (phase === 'idle') return null
      if (state.surface !== surface) return null

      const plan = state.plan
      const blockers = plan && Array.isArray(plan.blockers) ? plan.blockers : []
      const deletingItemCount = plan && Array.isArray(plan.items) ? plan.items.length : 0
      const confirmation = plan && isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
      const typedMatches = confirmation === null || state.typed.trim() === String(confirmation.expected)
      const forceDelete = plan !== null && plan.force === true
      // P1-3/P3: the acknowledgement is required for the same set the body describes (clear total
      // or planned Session logs); deferring the irreversible action must not bypass it.
      const permAckRequired = permanentAckInfo(state, plan).required
      const deleteDisabled = phase !== 'review' || state.refreshing === true || plan === null || blockers.length > 0 || typedMatches === false || (permAckRequired && state.permAck !== true)
      // The irreversible action says what it does (P1-3): permanent/trash, clear/delete, force.
      const confirmLabel = state.clear !== null
        ? t(state.mode === 'permanent' ? 'dialog.footer.clearPermanent' : 'dialog.footer.clearTrash')
        : (forceDelete
          ? t(state.mode === 'permanent' ? 'dialog.footer.forceDeletePermanent' : 'dialog.footer.forceDelete')
          : t(state.mode === 'permanent' ? 'dialog.footer.deletePermanent' : 'dialog.footer.deleteTrash'))
      const deferrability = planDeferrability(plan)
      // A workspace clear normally plans one batch that is immediately deletable, so queueing is
      // withheld; when nothing can run now (every row waits for a restart) the queue is the only
      // useful action and is offered instead.
      const canDefer = deferrability.canDefer && (state.clear === null || state.clear.deletable === 0)
      const deferDisabled = phase !== 'review' || state.refreshing === true || typedMatches === false || (permAckRequired && state.permAck !== true)
      const canDismiss = busy === false && restoring === false
      // 0.6.3 result controls (SPEC §9 "done"): the dialog can open the Trash tab only when its
      // host page passed a tab switcher (the settings surface does; the shell.overlay copy has no
      // page store). DSH exposes no public API for a plugin to open the Settings panel or select a
      // section, so the overlay keeps the panel's own Trash entry and the actionable undo instead of
      // a control that could only dead-end.
      const onOpenTrash = typeof props.onOpenTrash === 'function' ? props.onOpenTrash : null
      // 0.6.5: undo is driven by the restore journal, not by an all-or-nothing result total. A
      // partially failed result restores only the entries the result proves are in the trash; a
      // clear folds its batches into the same journal. A retry sends only the failed entries.
      const journal = phase === 'done' ? restoreJournalOf(state) : emptyRestoreJournal()
      const undoRetryCount = state.undoResult !== null && typeof state.undoResult.failed === 'number'
        ? state.undoResult.failed
        : 0
      const canUndoFirst = state.undoResult === null && journal.entries.length > 0
      const canRetryUndo = state.undoResult !== null && undoRetryCount > 0
      const showUndo = phase === 'done' && (canUndoFirst || canRetryUndo || restoring)
      // The settings copy always offers its own Trash tab once a result settled, so a successful or
      // partial result never dead-ends; the overlay has no page store to switch.
      const canOpenTrash = phase === 'done' && onOpenTrash !== null && restoring === false
      const canReviewFailed = phase === 'done' && restoring === false && journal.failedItems.length > 0
      // A workspace clear has its own batch trimming; the self-rescue control is for ordinary
      // reviews, where the failed view otherwise offers no way to narrow the selection.
      const canTrimToLimit = phase === 'failed' && state.clear === null
        && !!state.error && state.error.code === 'TOO_MANY_TARGETS'

      let footer
      if (phase === 'planning') {
        footer = [
          h('button', {
            key: 'cancel',
            ref: cancelRef,
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.dismissDialog,
          }, t('action.cancel')),
        ]
      } else if (phase === 'review') {
        footer = [
          h('button', {
            key: 'cancel',
            ref: cancelRef,
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.dismissDialog,
          }, t('action.cancel')),
          canDefer
            ? h('button', {
              key: 'defer',
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
              disabled: deferDisabled,
              onClick: api.deferPlan,
            }, t('dialog.defer.action'))
            : null,
          h('button', {
            key: 'delete',
            type: 'button',
            className: 'dsh-cleanup-btn ' + (state.mode === 'permanent' ? 'dsh-cleanup-btn-danger-solid' : 'dsh-cleanup-btn-danger'),
            disabled: deleteDisabled,
            onClick: api.confirmDelete,
          }, confirmLabel),
        ]
      } else if (phase === 'deleting') {
        footer = [
          h('div', { key: 'progress', className: 'dsh-cleanup-progress', role: 'status' },
            h(Spinner, null),
            h('span', null, t('dialog.deleting')),
            // Only the plan's own item count is reported: the Host does not stream
            // per-item progress, so a fake "i of N" counter would be a lie.
            deletingItemCount > 1
              ? h('span', { className: 'dsh-cleanup-progress-items' }, plural(t, 'dialog.deleting.items', deletingItemCount))
              : null,
            // A workspace clear walks the workspace in batches; the batch number and the folded
            // count are the only honest progress facts (the Host does not stream per-item events).
            // 0.6.3 E: when the pre-flight total is known it becomes the progress denominator.
            state.clear !== null
              ? h('span', { className: 'dsh-cleanup-progress-items' },
                state.clear.total > 0
                  ? plural(t, state.clear.truncated === true ? 'dialog.clear.progressTotalAtLeast' : 'dialog.clear.progressTotal', state.clear.batches + 1, {
                    batch: formatNumber(state.clear.batches + 1),
                    done: formatNumber(state.clear.done.count),
                    total: formatNumber(state.clear.total),
                  })
                  : plural(t, 'dialog.clear.progress', state.clear.batches + 1, {
                    batch: formatNumber(state.clear.batches + 1),
                    done: formatNumber(state.clear.done.count),
                  }))
              : null,
            h('span', {
              className: 'dsh-cleanup-progress-elapsed',
              'aria-hidden': 'true',
            }, plural(t, 'dialog.deleting.elapsed', deleteElapsedSeconds, {
              seconds: formatNumber(deleteElapsedSeconds),
            })),
          ),
          h('button', { key: 'cancel', type: 'button', className: 'dsh-cleanup-btn', disabled: true }, t('action.cancel')),
          // 0.6.3 E: stop the walk between batches without cancelling the one in flight.
          state.clear !== null && state.clear.stopRequested !== true
            ? h('button', {
              key: 'stop-after-batch',
              type: 'button',
              className: 'dsh-cleanup-btn',
              title: t('dialog.clear.stopAfterBatch'),
              onClick: api.requestClearStop,
            }, t('action.stopAfterBatch'))
            : null,
          state.clear !== null && state.clear.stopRequested === true
            ? h('span', { key: 'stop-pending', className: 'dsh-cleanup-muted' }, t('dialog.clear.stopRequested'))
            : null,
          h('button', {
            key: 'delete',
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger',
            disabled: true,
          }, plural(t, 'dialog.deleting.button', deleteElapsedSeconds, {
            seconds: formatNumber(deleteElapsedSeconds),
          })),
        ]
      } else if (phase === 'deferring') {
        footer = [
          h('div', { key: 'progress', className: 'dsh-cleanup-progress', role: 'status' },
            h(Spinner, null),
            h('span', null, t('dialog.deferring')),
          ),
          h('button', { key: 'cancel', type: 'button', className: 'dsh-cleanup-btn', disabled: true }, t('action.cancel')),
          h('button', { key: 'defer', type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-accent', disabled: true }, t('dialog.defer.action')),
        ]
      } else if (phase === 'done') {
        const undoButton = showUndo
          ? h('button', {
            key: 'undo',
            type: 'button',
            className: 'dsh-cleanup-btn',
            disabled: restoring,
            onClick: api.undoLastDelete,
          }, restoring
            ? t(state.undoResult === null ? 'dialog.undo.busy' : 'dialog.undo.busyRetry')
            : (state.undoResult === null
              ? t('action.undoDelete')
              : plural(t, 'action.retryFailedRestore', undoRetryCount)))
          : null
        const cancelUndoButton = restoring
          ? h('button', {
            key: 'cancel-undo',
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.cancelUndo,
          }, t('action.cancelUndo'))
          : null
        const reviewFailedButton = canReviewFailed
          ? h('button', {
            key: 'review-failed',
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.reviewFailedItems,
          }, plural(t, 'action.reviewFailedItems', journal.failedItems.length))
          : null
        const openTrashButton = canOpenTrash
          ? h('button', {
            key: 'open-trash',
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: function () {
              onOpenTrash()
              api.closeDialog()
            },
          }, t('action.openTrash'))
          : null
        footer = [
          undoButton,
          cancelUndoButton,
          reviewFailedButton,
          openTrashButton,
          h('button', {
            key: 'done',
            ref: doneRef,
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
            disabled: restoring,
            onClick: api.closeDialog,
          }, t('action.done')),
        ].filter(function (button) { return button !== null })
      } else if (phase === 'deferred') {
        footer = [
          h('button', {
            key: 'close',
            ref: closeRef,
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
            onClick: api.closeDialog,
          }, t('action.close')),
        ]
      } else {
        // 0.7.0 (P3): a delete that timed out may still have finished on the Host. Offer a fresh
        // inventory + re-plan next to Retry; retrying keeps the plan and clears the typed name.
        const timeoutRefresh = phase === 'failed' && state.failureStage === 'delete'
          && state.error !== null && state.error.transport === 'timeout'
        footer = [
          // An oversized review can be narrowed from the failure itself: keep the first 64 planned
          // targets and re-plan, instead of forcing a close and a manual re-selection (SPEC §9).
          canTrimToLimit
            ? h('button', {
              key: 'trim',
              type: 'button',
              className: 'dsh-cleanup-btn',
              onClick: api.trimToPlanLimit,
            }, t('action.trimToLimit'))
            : null,
          h('button', {
            key: 'close',
            ref: closeRef,
            type: 'button',
            className: 'dsh-cleanup-btn',
            onClick: api.closeDialog,
          }, t('action.close')),
          timeoutRefresh
            ? h('button', {
              key: 'timeout-refresh',
              type: 'button',
              className: 'dsh-cleanup-btn',
              onClick: api.refreshAfterTimeout,
            }, t('dialog.timeoutRefresh'))
            : null,
          h('button', {
            key: 'retry',
            ref: retryRef,
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-accent',
            onClick: api.retryDialog,
          }, t('action.retry')),
        ].filter(function (button) { return button !== null })
      }

      const bodyChildren = []
      if (phase === 'planning') {
        bodyChildren.push(h('div', { className: 'dsh-cleanup-progress', key: 'planning', role: 'status' },
          h(Spinner, null),
          h('span', null, t('dialog.planning')),
        ))
        bodyChildren.push(h(Skeleton, { key: 'skeleton', lines: 3 }))
      }
      if (state.refreshing === true && phase === 'review') {
        bodyChildren.push(h('div', { className: 'dsh-cleanup-progress', key: 'replanning', role: 'status' },
          h(Spinner, null),
          h('span', null, t('dialog.replanning')),
        ))
      }
      if (phase === 'deferring') {
        bodyChildren.push(h('div', { className: 'dsh-cleanup-progress', key: 'deferring', role: 'status' },
          h(Spinner, null),
          h('span', null, t('dialog.deferring')),
        ))
      }
      // `review` renders even without a plan: an empty selection keeps the rows (and their
      // checkboxes) on screen instead of collapsing the whole list. `deleting`/`deferring` only
      // happen with a plan in hand.
      if (phase === 'review' || (plan !== null && plan !== undefined && (phase === 'deleting' || phase === 'deferring'))) {
        bodyChildren.push(h('div', { key: 'review', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          renderReviewBody({
            t: t,
            state: state,
            catalog: catalog,
            modeLabelId: modeLabelId,
            modeGroupName: modeGroupName,
            expandedGroups: expandedGroups,
            onToggleGroup: api.toggleDialogGroup,
            onToggleSelection: api.setDialogSelection,
            onToggleNodeSelection: api.setDialogNodeSelection,
            onSelectAll: api.selectAllDialogTargets,
            onInvert: api.invertDialogTargetSelection,
            onIncludeDescendants: api.setIncludeDescendants,
            onMode: api.setDialogMode,
            onForce: api.setDialogForce,
            onIncludeSessions: api.setIncludeSessions,
            onTyped: api.setTypedText,
            onPermAck: api.setDialogPermAck,
          }),
        ))
      }
      if (phase === 'review' && state.clear !== null) bodyChildren.push(renderClearReviewNote(t, state))
      if (phase === 'done') {
        bodyChildren.push(h('div', {
          key: 'done',
          // Reading the summary must not race the dwell timer: hovering or focusing inside pauses
          // it, leaving re-arms it (unless the result stopped being auto-dismissable).
          onMouseEnter: api.pauseDoneDismiss,
          onMouseLeave: api.resumeDoneDismiss,
          onFocusCapture: api.pauseDoneDismiss,
          onBlurCapture: api.resumeDoneDismiss,
        }, state.undoResult !== null ? renderUndoBody(t, state, describedById, catalog) : renderDoneBody(t, state, describedById, catalog)))
      }
      if (phase === 'deferred') bodyChildren.push(h('div', { key: 'deferred' }, renderDeferredBody(t, state, describedById)))
      if (phase === 'failed') bodyChildren.push(h('div', { key: 'failed' }, renderFailedBody(t, state)))

      return h('div', {
        className: surface === 'settings' ? 'dsh-cleanup-overlay dsh-cleanup-overlay-inline' : 'dsh-cleanup-overlay',
        role: 'presentation',
      },
        h('div', {
          className: 'dsh-cleanup-backdrop',
          'aria-hidden': 'true',
          onMouseDown: function (event) {
            backdropDownRef.current = event.target === event.currentTarget
          },
          onClick: function (event) {
            if (event.target !== event.currentTarget) return
            if (!backdropDownRef.current) return
            backdropDownRef.current = false
            if (canDismiss) api.dismissDialog()
          },
        }),
        h('div', {
          className: 'dsh-cleanup-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
          // The result summary is a live region; the dialog points at it so a
          // screen reader announces the result together with the dialog name. A
          // queued deletion shows the same distinct result state, so it is included.
          'aria-describedby': phase === 'done' || phase === 'deferred' ? describedById : undefined,
          'aria-busy': busy || state.refreshing === true ? 'true' : undefined,
          tabIndex: -1,
          ref: panelRef,
        },
          h('div', { className: 'dsh-cleanup-dialog-head' },
            h('h2', { className: 'dsh-cleanup-dialog-title', id: titleId }, dialogTitleText(t, dialogTargetList(state), state)),
            h('div', { className: 'dsh-cleanup-dialog-sub', title: dialogSubText(t, dialogTargetList(state), state, catalog) },
              h('span', { className: 'dsh-cleanup-dialog-sub-text' }, dialogSubText(t, dialogTargetList(state), state, catalog)),
              // 0.6.0 "Open": the review summary carries an open-folder control for the one target
              // it reviews. The Host resolves the directory from the id; the client never sends a path.
              phase === 'review'
                && state.capabilities
                && state.capabilities.openPath === true
                && dialogTargetList(state).length === 1
                ? (function () {
                  const target = dialogTargetList(state)[0]
                  const label = dialogOpenTargetTitle(t, [target], state, catalog)
                  return h('button', {
                    type: 'button',
                    className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                    'aria-label': t('open.folderNamed', { title: label }),
                    onClick: function () { api.openTarget(target.kind, target.id, label) },
                  }, t('open.folder'))
                })()
                : null,
            ),
          ),
          h('div', { className: 'dsh-cleanup-dialog-body' }, bodyChildren),
          h('div', { className: 'dsh-cleanup-dialog-footer' }, footer),
        ),
      )
    }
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
      const filtered = props.matches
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
        h('span', { role: 'status' }, countLineText),
        searchValue !== '' ? h('button', {
          type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
          onClick: function () { store.setSessionSearch('') },
        }, t('action.clearSearch')) : null,
        workspaceFilter !== SESSION_WORKSPACE_ANY || filter !== 'all' ? h('button', {
          type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
          onClick: function () { store.resetSessionFilters() },
        }, t('sessions.resetFilters')) : null)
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
      const toolbar = h('div', { className: 'dsh-cleanup-toolbar dsh-cleanup-filters dsh-cleanup-session-filters' },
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
        h('label', { className: 'dsh-cleanup-toolbar-field dsh-cleanup-search', htmlFor: searchId },
          h('span', null, t('sessions.searchLabel')),
          h('input', {
            id: searchId,
            type: 'search',
            className: 'dsh-cleanup-input dsh-cleanup-input-sm dsh-cleanup-search-input',
            value: searchValue,
            placeholder: t('sessions.searchPlaceholder'),
            autoComplete: 'off',
            spellCheck: false,
            onChange: function (event) { store.setSessionSearch(event.target.value) },
          }),
        ),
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
        h('div', { className: 'dsh-cleanup-toolbar dsh-cleanup-filter-actions' },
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
        ),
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
          h('span', { className: 'dsh-cleanup-batchbar-text', role: 'status' }, plural(t, 'page.selectedCount', selectedSessions.length)),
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
          state.selectionNotice && selectedSessions.length >= MAX_PLAN_TARGETS ? renderSelectionCapNotice(t) : null,
        )
        : null

      if (allSessions.length === 0) {
        return h('div', { className: 'dsh-cleanup-panel' }, toolbar, wizardPanel, batch, countLine,
          h('div', { className: 'dsh-cleanup-empty' }, t('page.empty.sessions')))
      }
      if (filtered.length === 0) {
        return h('div', { className: 'dsh-cleanup-panel' }, toolbar, wizardPanel, batch, countLine,
          h('div', { className: 'dsh-cleanup-empty' }, searchActive ? t('sessions.emptySearch') : t('page.empty.sessionsFiltered')))
      }

      function renderSessionRow(session) {
        const title = resolveSessionLabel(t, catalog, { id: session.id, cwd: session.cwd })
        const sizeKnown = sessionSizeBytes(state, session)
        const measurement = state.measured.sessions[session.id]
        const sharedStorage = session.sharedStorage === true || measurement?.unknown === true
        const usedMeasurement = measurement && !measurement.unmeasured && measurement.missing !== true && Number.isFinite(measurement.bytes)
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
              session.pinned === true ? h(Badge, { tone: 'idle' }, t('sessions.wizard.badge.pinned')) : null,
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
              usageOn ? usageCell(session) : null,
            ),
          ),
          h(RowSize, {
            t, bytes: sizeKnown, maximum: props.maximum, truncated: usedMeasurement && measurement.truncated,
            hint: usedMeasurement ? undefined : t('measure.logSnapshot'),
          }, sharedStorage ? t('measure.sharedStorage') : h('button', {
            type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm', disabled: state.measuring,
            'aria-label': t('a11y.rowAction', { action: t('measure.button'), title }),
            onClick: function () { store.measure({ sessionIds: [session.id] }) },
          }, t('measure.button'))),
          h('div', { className: 'dsh-cleanup-item-actions' },
            openPath && !sharedStorage ? h(OpenFolderButton, { t, title, onClick: function () { store.openPath('session', session.id) } }) : null,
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
        h('div', { className: 'dsh-cleanup-list dsh-cleanup-records' }, rows),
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
    function TrashPanel(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const trash = state.trash
      const actionError = state.actionError
      const confirmPurge = state.confirmPurge === undefined ? null : state.confirmPurge
      const panelRef = useRef(null)

      // An armed "delete permanently" must be disarmed by an outside click,
      // Escape, or the window losing focus; the cooldown itself lives in the store.
      // This hook must run unconditionally, before the loading early return.
      useEffect(function () {
        if (confirmPurge === null || typeof document === 'undefined') return undefined
        function insideArmedControl(node) {
          return !!(node && typeof node.closest === 'function' && node.closest('[data-dsh-cleanup-confirm]'))
        }
        function handlePointerDown(event) {
          if (insideArmedControl(event.target)) return
          store.setConfirmPurge(null)
        }
        function handleKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') store.setConfirmPurge(null)
        }
        function handleWindowBlur() { store.setConfirmPurge(null) }
        document.addEventListener('mousedown', handlePointerDown, true)
        document.addEventListener('keydown', handleKeyDown, true)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('blur', handleWindowBlur)
        }
        return function () {
          document.removeEventListener('mousedown', handlePointerDown, true)
          document.removeEventListener('keydown', handleKeyDown, true)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('blur', handleWindowBlur)
          }
        }
      }, [confirmPurge, store])

      // P1-6 (0.7.0): when an arming state opens, move keyboard focus to the paired Cancel button.
      // `autoFocus` only fires on mount, and a row's Cancel button can reuse the previous button
      // node, so focus is moved explicitly after the armed render commits.
      useEffect(function () {
        if (confirmPurge === null) return undefined
        focusArmedDisarm(panelRef.current)
        return undefined
      }, [confirmPurge])

      if (!trash) {
        if (state.trashError) return renderErrorBlock(t, state.trashError, function () { store.loadTrash() })
        if (state.inventoryError) return renderErrorBlock(t, state.inventoryError, function () { store.loadInventory() })
        return h('div', { className: 'dsh-cleanup-list', 'aria-busy': 'true' },
          h('div', { className: 'dsh-cleanup-sr' }, t('page.loading')),
          h(Skeleton, { lines: 3 }),
        )
      }

      const entries = Array.isArray(trash.entries) ? trash.entries : []
      const totals = trash.totals && typeof trash.totals === 'object' ? trash.totals : {}
      const confirmAll = confirmPurge === 'all'
      const confirmSuggested = confirmPurge === 'suggest'
      const confirmRetry = confirmPurge === 'retry'
      const busy = state.actionBusy !== null && state.actionBusy !== undefined
      const loading = state.trashLoading === true
      const purgeReview = state.purgeReview
      const preparing = state.purgePreviewLoading === true
      const total = Number.isSafeInteger(totals.entries) ? totals.entries : entries.length

      // P1 item 2: lifecycle warnings from `inventory.trash` (never auto-deletes). The
      // configured limits come from the settings tab's fetch when it has landed.
      const inventoryTrash = state.inventory && state.inventory.trash ? state.inventory.trash : null
      const overRetention = !!(inventoryTrash && inventoryTrash.overRetention === true)
      const overCapacity = !!(inventoryTrash && inventoryTrash.overCapacity === true)
      const retentionWarned = overRetention || overCapacity
      const settingsValues = state.settings && typeof state.settings === 'object' ? state.settings : null
      const configuredMaxBytes = settingsValues && typeof settingsValues.trashMaxBytes === 'number' ? settingsValues.trashMaxBytes : null
      const configuredMaxDays = settingsValues && typeof settingsValues.trashRetentionDays === 'number' ? settingsValues.trashRetentionDays : null
      const oldestAgeDays = trashAgeDays(inventoryTrash && inventoryTrash.oldestMovedAt)
      const suggestedIds = inventoryTrash && Array.isArray(inventoryTrash.suggestedEntryIds)
        ? inventoryTrash.suggestedEntryIds
        : []
      const suggestedCount = confirmSuggested ? (state.purgeSuggestedIds?.length ?? 0) : suggestedIds.length

      function entryTitle(entry) {
        if (!entry) return ''
        if (typeof entry.title === 'string' && entry.title !== '') return entry.title
        return baseName(entry.originalPath)
      }

      let armedTitle = ''
      for (let i = 0; i < entries.length; i += 1) {
        if (String(entries[i].id) === confirmPurge) { armedTitle = entryTitle(entries[i]); break }
      }

      const inventoryOpenPath = !!(state.inventory && state.inventory.capabilities && state.inventory.capabilities.openPath === true)
      const searching = state.trashQuery.trim() !== ''
      const maximum = entries.reduce(function (max, entry) { return Math.max(max, entry.bytes || 0) }, 0)
      const showSearch = total > 0 || state.trashQuery !== '' || (inventoryTrash?.entries ?? 0) > 0
      const canOfferEmpty = !searching && !state.trashError && (total > 0 || (inventoryTrash?.entries ?? 0) > 0)
      const toolbar = showSearch ? h('div', { className: 'dsh-cleanup-toolbar dsh-cleanup-filters' },
        h('label', { className: 'dsh-cleanup-toolbar-field dsh-cleanup-search' },
          h('span', null, t('trash.search')),
          h('input', {
            type: 'search', className: 'dsh-cleanup-input dsh-cleanup-input-sm dsh-cleanup-search-input',
            placeholder: t('sessions.searchPlaceholder'), disabled: busy,
            value: state.trashQuery ?? '', onChange: function (event) { store.setTrashQuery(event.target.value) },
          }),
        ),
        h('label', { className: 'dsh-cleanup-toolbar-field' },
          h('span', null, t('sessions.sort.label')),
          h('select', {
            className: 'dsh-cleanup-select', value: state.trashSort ?? 'newest', disabled: busy,
            onChange: function (event) { store.setTrashSort(event.target.value) },
          },
            h('option', { value: 'newest' }, t('trash.sort.newest')),
            h('option', { value: 'oldest' }, t('trash.sort.oldest')),
            h('option', { value: 'largest' }, t('sessions.sort.largest')),
            h('option', { value: 'title' }, t('trash.sort.title')),
          ),
        ),
      ) : null
      const head = h('div', { className: 'dsh-cleanup-panel-head' },
        h('span', { role: 'status' }, loading ? t('page.loading') : state.trashError ? null : plural(t, searching ? 'trash.matches' : 'trash.summary', total, {
          size: (trash.bytesComplete === false || trash.truncated && trash.nextOffset === null ? '≥ ' : '') + formatBytes(totals.bytes),
        })),
        searching
          ? h('button', { type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm', disabled: busy,
            onClick: function () { store.setTrashQuery('') } }, t('action.clearSearch'))
          : inventoryOpenPath || canOfferEmpty || confirmAll
          ? h('div', { className: 'dsh-cleanup-item-actions' },
            // 0.6.0 "Open": the Trash tab header opens the Host's projection-cache directory
            // (`kind: "cache"`, no id — the Host resolves it, never a path).
            inventoryOpenPath
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-open dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
                'aria-label': t('open.cacheNamed'),
                onClick: function () { store.openPath('cache', '') },
              }, t('open.cache'))
              : null,
            confirmAll
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn',
                'data-dsh-cleanup-confirm': 'all',
                'data-dsh-cleanup-disarm': 'all',
                autoFocus: true,
                onClick: function () { store.setConfirmPurge(null) },
              }, t('action.cancel'))
              : null,
            canOfferEmpty || confirmAll
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-danger dsh-cleanup-btn-sm',
                disabled: busy || loading || preparing || purgeReview?.entries === 0 || !!state.trashError,
                'data-dsh-cleanup-confirm': confirmAll ? 'all' : undefined,
                onKeyDown: ignoreRepeatedActivation,
                onClick: function () { store.requestPurgeAll() },
              }, preparing ? t('common.working') : t(confirmAll ? 'action.emptyTrashConfirm' : 'action.emptyTrash'))
              : null,
          )
          : null,
      )

      const purgeReviewNotice = confirmAll
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn', role: 'status', 'data-dsh-cleanup-confirm': 'all' },
          h('div', { className: 'dsh-cleanup-banner-text' },
            preparing ? t('trash.purgePreviewLoading')
              : (purgeReview?.entries > 0 ? t('trash.purgeReviewed', {
                count: formatNumber(purgeReview.entries), size: formatBytes(purgeReview.bytes),
              }) : t('page.empty.trash'))))
        : null
      const armedNotice = confirmAll || confirmRetry ? '' : (confirmSuggested
          ? plural(t, 'trash.retention.armed', suggestedCount)
          : (confirmPurge !== null ? t('trash.purgeArmed', { title: armedTitle || t('common.none') }) : ''))
      const actionNotice = state.actionNotice
      let actionNoticeText = ''
      // What a 0.6.3 restore reports beyond the rename: re-registration, pinned/archived state and
      // any Host warnings. The announcement carries them, and the visible block below repeats the
      // same facts for sighted users (the live region alone is invisible).
      const restoreExtras = []
      let restoreNoticeBlock = null
      let purgeNoticeBlock = null
      if (actionNotice && actionNotice.kind === 'restored') {
        actionNoticeText = t('trash.announce.restored', { title: actionNotice.title || t('common.none') })
        if (actionNotice.reRegistered === true) restoreExtras.push(t('trash.restored.reRegistered'))
        if (actionNotice.workspaceAttached === true) restoreExtras.push(t('trash.restored.workspaceAttached'))
        if (actionNotice.orderRestored === true) restoreExtras.push(t('trash.restored.order'))
        if (actionNotice.membersRestored && actionNotice.membersRestored.total > 0) {
          restoreExtras.push(t('trash.restored.members', {
            attached: formatNumber(actionNotice.membersRestored.attached), total: formatNumber(actionNotice.membersRestored.total),
          }))
          if (actionNotice.membersRestored.omitted > 0) {
            restoreExtras.push(plural(t, 'trash.restored.membersOmitted', actionNotice.membersRestored.omitted))
          }
        }
        // `stateRestored` reports the values that came back, so a false/false pair is a recorded
        // "was neither pinned nor archived" state, not a restored set: only mention what is true.
        const stateRestored = actionNotice.stateRestored && typeof actionNotice.stateRestored === 'object'
          ? actionNotice.stateRestored
          : null
        if (stateRestored !== null && stateRestored.pinned === true) restoreExtras.push(t('trash.restored.statePinned'))
        if (stateRestored !== null && stateRestored.archived === true) restoreExtras.push(t('trash.restored.stateArchived'))
        if (restoreExtras.length > 0) actionNoticeText += ' · ' + restoreExtras.join(' · ')
        const warnings = Array.isArray(actionNotice.warnings) ? actionNotice.warnings : []
        const warningTexts = []
        for (let i = 0; i < warnings.length && i < TRASH_RESTORE_WARNINGS_MAX; i += 1) {
          const text = warningText(t, warnings[i])
          if (text !== '') warningTexts.push(text)
        }
        // The live region must carry the warnings too: a sighted user sees the block below, a screen
        // reader user only hears this announcement.
        const restoreLines = [h('span', { key: 'base', className: 'dsh-cleanup-muted' }, actionNoticeText)]
        if (warningTexts.length > 0) actionNoticeText += ' · ' + warningTexts.join(' · ')
        if (typeof actionNotice.restoredTo === 'string' && actionNotice.restoredTo !== '') {
          restoreLines.push(h('div', {
            className: 'dsh-cleanup-path',
            key: 'to',
            title: actionNotice.restoredTo,
          }, t('trash.restored.to', { path: middleEllipsis(actionNotice.restoredTo, 72) })))
        }
        for (let i = 0; i < warningTexts.length; i += 1) {
          restoreLines.push(h('div', { className: 'dsh-cleanup-muted', key: 'warn-' + i }, warningTexts[i]))
        }
        restoreNoticeBlock = h('div', {
          className: 'dsh-cleanup-restore-notice',
          key: 'restore-notice',
        }, restoreLines)
      } else if (actionNotice && actionNotice.kind === 'purged') {
        actionNoticeText = plural(t, 'trash.announce.purged', actionNotice.count)
        const failures = Array.isArray(actionNotice.failures) ? actionNotice.failures : []
        const missing = actionNotice.missing || 0
        if (missing > 0) actionNoticeText += ' · ' + t('trash.purgeMissing', { count: formatNumber(missing) })
        if (failures.length > 0) actionNoticeText += ' · ' + t('trash.purgeFailed', { count: formatNumber(failures.length) })
        const titles = new Map(entries.map(function (entry) { return [entry.id, entryTitle(entry)] }))
        const shownFailures = failures.slice(0, TRASH_PAGE_SIZE)
        purgeNoticeBlock = h('div', { className: failures.length > 0 ? 'dsh-cleanup-banner dsh-cleanup-banner-warn' : 'dsh-cleanup-restore-notice' },
          h('div', { className: 'dsh-cleanup-banner-text' },
            h('div', null, actionNoticeText),
            failures.length > 0 ? h('details', { className: 'dsh-cleanup-blocker-targets' },
              h('summary', null, t('trash.purgeFailureDetails')),
              h('ul', null, shownFailures.map(function (row) {
                return h('li', { key: row.id }, titles.get(row.id) || row.id, ' · ', localizedCode(t, 'error', row.code, row.message))
              })),
              failures.length > shownFailures.length ? h('p', { className: 'dsh-cleanup-muted' }, t('trash.purgeFailureLimit', {
                count: formatNumber(shownFailures.length),
              })) : null,
            ) : null,
          ),
          confirmRetry ? h('span', { role: 'status', 'data-dsh-cleanup-confirm': 'retry' },
            plural(t, 'trash.purgeRetryNotice', failures.length)) : null,
          confirmRetry ? h('button', {
          type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm', 'data-dsh-cleanup-confirm': 'retry',
            'data-dsh-cleanup-disarm': 'retry',
            autoFocus: true,
            onClick: function () { store.setConfirmPurge(null) },
          }, t('action.cancel')) : null,
          failures.length > 0 ? h('button', {
            type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm' + (confirmRetry ? ' dsh-cleanup-btn-danger' : ''),
            disabled: busy || loading || !!state.trashError || confirmAll,
            'data-dsh-cleanup-confirm': confirmRetry ? 'retry' : undefined,
            onKeyDown: ignoreRepeatedActivation,
            onClick: function () { store.retryPurgeFailures() },
          }, t(confirmRetry ? 'action.purgeConfirm' : 'trash.purgeRetryFailed')) : null,
        )
      }
      // Two sr-only polite live regions. The armed-region key changes
      // with the armed target so a repeated arming is announced again.
      const armedStatus = h('div', {
        key: 'armed-' + (confirmPurge === null ? 'none' : String(confirmPurge)),
        className: 'dsh-cleanup-sr',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
      }, armedNotice)
      const actionStatus = h('div', {
        key: 'notice-' + (actionNotice ? String(actionNotice.seq) : 'none'),
        className: 'dsh-cleanup-sr',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
      }, actionNoticeText)

      const errorBanners = []
      if (actionError) {
        errorBanners.push(h('div', {
          key: 'action-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert',
        },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, actionError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.retryAction() },
          }, t(store.purgeNeedsRefresh() ? 'page.refresh' : 'action.retry')),
        ))
      }
      if (state.trashError) {
        errorBanners.push(h('div', {
          key: 'trash-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert',
        },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.trashError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.loadTrash() },
          }, t('action.retry')),
        ))
      }

      let retentionBanner = null
      if (retentionWarned) {
        const lines = []
        if (overCapacity) {
          const sizeText = formatBytes(inventoryTrash && typeof inventoryTrash.bytes === 'number' ? inventoryTrash.bytes : 0)
          lines.push(h('div', { key: 'capacity' },
            configuredMaxBytes !== null && configuredMaxBytes > 0
              ? t('trash.retention.capacity', { size: sizeText, max: formatBytes(configuredMaxBytes) })
              : t('trash.retention.capacityGeneric', { size: sizeText })))
        }
        if (overRetention) {
          const days = formatNumber(oldestAgeDays)
          lines.push(h('div', { key: 'age' },
            configuredMaxDays !== null && configuredMaxDays > 0
              ? plural(t, 'trash.retention.age', oldestAgeDays, { days: days, maxDays: formatNumber(configuredMaxDays) })
              : plural(t, 'trash.retention.ageGeneric', oldestAgeDays, { days: days })))
        }
        lines.push(h('div', { key: 'note', className: 'dsh-cleanup-muted' }, t(searching ? 'trash.retention.filtered' : 'trash.retention.note')))
        const retentionActions = []
        if (overCapacity && suggestedCount === 0) {
          retentionActions.push(h('div', { key: 'manual', className: 'dsh-cleanup-muted' }, t('trash.retention.manual')))
        }
        if (suggestedCount > 0 && !searching && !state.trashError) {
          if (confirmSuggested) {
            lines.push(h('strong', { key: 'warning', 'data-dsh-cleanup-confirm': 'suggest' }, armedNotice))
            retentionActions.push(h('button', {
              key: 'cancel', type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              'data-dsh-cleanup-confirm': 'suggest', 'data-dsh-cleanup-disarm': 'suggest', autoFocus: true, onClick: function () { store.setConfirmPurge(null) },
            }, t('action.cancel')))
          }
          retentionActions.push(h('button', {
            key: 'purge-suggested',
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-danger dsh-cleanup-btn-sm',
            disabled: busy || loading || confirmAll || !!state.trashError,
            'data-dsh-cleanup-confirm': confirmSuggested ? 'suggest' : undefined,
            onKeyDown: ignoreRepeatedActivation,
            onClick: function () { store.requestPurgeSuggested() },
          }, confirmSuggested
            ? t('action.purgeConfirm')
            : plural(t, 'trash.retention.purgeSuggested', suggestedCount)))
        }
        retentionBanner = h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn dsh-cleanup-retention', role: 'status', key: 'retention' },
          h('div', { className: 'dsh-cleanup-banner-text' },
            h('strong', { style: { display: 'block' } }, t('trash.retention.title')),
            lines,
          ),
          retentionActions.length > 0 ? h('div', { className: 'dsh-cleanup-item-actions' }, retentionActions) : null,
        )
      }

      const rows = entries.map(function (entry) {
        const id = String(entry.id)
        const confirming = confirmPurge === id
        const entryBusy = busy && state.actionBusy.entryId === id
         const partial = entry.partialPurge === true
         const restorable = entry.restorable === true && !partial
        // SPEC §4.5 (0.6.3): a workspace-dir entry whose original path came back can still be
        // restored next to it; a session entry never gets this route (the Host refuses it).
         const canRestoreSibling = !restorable && !partial
          && entry.kind === 'workspace-dir'
          && entry.restorableCode === 'RESTORE_ORIGINAL_EXISTS'
        // The restore control is either the ordinary one or the copy route; a session entry never
        // gets the copy route (SPEC §4.5: the Host refuses it for session logs).
        const restoreMode = restorable ? 'original' : (canRestoreSibling ? 'sibling' : null)
        const restoreLabel = restorable ? t('action.restore') : t('action.restoreSibling')
        const rawTitle = typeof entry.title === 'string' && entry.title !== ''
          ? entry.title
          : baseName(entry.originalPath)
        const kindText = entry.kind === 'workspace-dir'
          ? t('dialog.items.workspace')
          : (entry.kind === 'session' ? t('dialog.items.session') : null)
        const title = rawTitle !== '' ? rawTitle : (kindText || t('common.none'))
        const originalPath = typeof entry.originalPath === 'string' ? entry.originalPath : ''
        // A copy-able workspace explains itself through the button; the "cannot be restored" reason
        // would contradict the control offered right next to it (SPEC §4.5).
         const restoreNote = partial ? t('trash.partialPurge') : restorable || canRestoreSibling
          ? null
          : localizedCode(t, 'error', entry.restorableCode, t('trash.restoreUnavailable'))
        return h('div', { className: 'dsh-cleanup-item dsh-cleanup-trash-item', key: id },
          h('div', { className: 'dsh-cleanup-item-main' },
            h('div', { className: 'dsh-cleanup-item-head' },
              h('span', { className: 'dsh-cleanup-item-title', title: title }, title),
              kindText ? h(Badge, { tone: 'idle' }, kindText) : null,
              entry.origin === 'subagent' ? h(Badge, { tone: 'idle' }, t('badge.subagent')) : null,
              restorable || canRestoreSibling ? null : h(Badge, { tone: 'warn' }, t('trash.restoreUnavailable')),
            ),
            originalPath !== ''
              ? h('div', { className: 'dsh-cleanup-path', title: originalPath }, middleEllipsis(originalPath, 64))
              : null,
            h('div', { className: 'dsh-cleanup-item-meta' },
              h('span', null, t('trash.movedAt') + ' ' + (formatTime(entry.movedAt) || t('common.none'))),
              typeof entry.parentSessionId === 'string' && entry.parentSessionId !== ''
                ? h('span', {
                  className: 'dsh-cleanup-muted',
                  title: entry.parentSessionId,
                }, t('trash.parentSession', { id: shortId(entry.parentSessionId) }))
                : null,
              restoreNote ? h('span', { className: 'dsh-cleanup-muted' }, restoreNote) : null,
            ),
          ),
          h(RowSize, { t, bytes: entry.bytes, maximum, truncated: entry.bytesTruncated }, t('measure.unmeasured')),
          h('div', { className: 'dsh-cleanup-item-actions' },
            inventoryOpenPath ? h(OpenFolderButton, { t, title, onClick: function () { store.openPath('trash', id) } }) : null,
            confirmAll ? null : (confirming
              ? h('button', {
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                   disabled: busy || loading,
                'data-dsh-cleanup-confirm': id,
                'data-dsh-cleanup-disarm': id,
                autoFocus: true,
                onClick: function () { store.setConfirmPurge(null) },
              }, t('action.cancel'))
              : (restoreMode !== null
                ? h('button', {
                  type: 'button',
                  className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
               disabled: busy || loading || confirmAll,
                  'aria-label': t('a11y.rowAction', { action: restoreLabel, title: title }),
                  onClick: function () { store.restoreEntry(id, restoreMode) },
                }, entryBusy ? t('common.working') : restoreLabel)
                : null)),
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm ' + (confirming ? 'dsh-cleanup-btn-danger' : 'dsh-cleanup-purge'),
              disabled: busy || confirmAll,
              'data-dsh-cleanup-confirm': confirming ? id : undefined,
              onKeyDown: ignoreRepeatedActivation,
              'aria-label': t('a11y.rowAction', {
                action: confirming ? t('action.purgeConfirm') : t('action.purge'),
                title: title,
              }),
              onClick: function () { store.requestPurge(id) },
            }, confirming ? t('action.purgeConfirm') : t('action.purge')),
          ),
          confirming ? h('div', { className: 'dsh-cleanup-purge-warning', 'data-dsh-cleanup-confirm': id, 'aria-hidden': true }, armedNotice) : null,
        )
      })

      const offset = trash.offset ?? 0
      const paging = !loading && (offset > 0 || trash.nextOffset != null)
        ? h('nav', { className: 'dsh-cleanup-toolbar', 'aria-label': t('trash.pagination') },
          h('button', {
            type: 'button', className: 'dsh-cleanup-btn', disabled: busy || offset === 0,
            onClick: function () { store.setTrashOffset(Math.max(0, offset - TRASH_PAGE_SIZE)) },
          }, t('trash.previousPage')),
          h('span', { className: 'dsh-cleanup-muted' }, t('trash.pageRange', {
            first: formatNumber(offset + 1), last: formatNumber(offset + entries.length), total: formatNumber(total),
          })),
          h('button', {
            type: 'button', className: 'dsh-cleanup-btn', disabled: busy || trash.nextOffset == null,
            onClick: function () { store.setTrashOffset(trash.nextOffset) },
          }, t('trash.nextPage')),
        ) : null
      return h('div', { className: 'dsh-cleanup-panel', ref: panelRef }, armedStatus, actionStatus,
        toolbar, head, purgeReviewNotice, restoreNoticeBlock, purgeNoticeBlock, errorBanners, retentionBanner,
        state.trashError ? null : loading ? h('div', { 'aria-busy': true }, h(Skeleton, { lines: 3 }))
          : (rows.length > 0 ? h('div', { className: 'dsh-cleanup-list dsh-cleanup-records' }, rows)
            : h('div', { className: 'dsh-cleanup-empty' }, t(state.trashQuery ? 'trash.noMatches' : 'page.empty.trash'))),
        trash.truncated && trash.nextOffset === null ? h('div', { className: 'dsh-cleanup-muted' }, t('trash.listTruncated')) : null,
        state.trashError ? null : paging,
      )
    }
    /** One-line "last start processed N items (M failed)" summary. */
    /** Processed/skipped/failed counts plus the total item count of one lastRun (F3). */
    function deferredLastRunStats(lastRun) {
      const results = lastRun && Array.isArray(lastRun.results)
        ? lastRun.results.filter(function (result) { return result && typeof result === 'object' })
        : []
      let skipped = 0
      let failed = 0
      let itemTotal = 0
      for (let i = 0; i < results.length; i += 1) {
        const result = results[i]
        if (result.status === 'skipped') skipped += 1
        if (result.status === 'failed') failed += 1
        // F3: count what the entry actually touched — its `items` when it executed,
        // otherwise the targets it attempted — never "one item per result".
        if (Array.isArray(result.items) && result.items.length > 0) itemTotal += result.items.length
        else if (Array.isArray(result.targets) && result.targets.length > 0) itemTotal += result.targets.length
        else itemTotal += 1
      }
      return { results: results, count: results.length, skipped: skipped, failed: failed, itemTotal: itemTotal }
    }

    /** Results worth expanding: skipped/failed, or executed with a failure code (partial failure). */
    function deferredLastRunAttention(results) {
      const attention = []
      for (let i = 0; i < results.length; i += 1) {
        const result = results[i]
        if (!result || typeof result !== 'object') continue
        const persistenceFailed = typeof result.persistenceError === 'string' && result.persistenceError !== ''
        if (persistenceFailed || result.status === 'skipped' || result.status === 'failed' || (typeof result.code === 'string' && result.code !== '')) {
          attention.push(result)
        }
      }
      return attention
    }

    /**
     * Settings-page deferred-deletion notice (task-9).
     *
     * Persistent line above the tabs while the queue is non-empty, an expandable
     * per-entry list with per-entry cancel plus "cancel all" (two-step + cooldown,
     * like the trash purge), an inline error/retry, the last-start summary with an
     * expandable non-success list, and a "Show details" toggle whose button is the
     * focus handoff target after a successful cancel.
     *
     * The cancel/armed/cancelled live announcements live in the always-mounted page
     * (CleanupPage), not here: this component can disappear with the last entry.
     */
    function DeferredBanner(props) {
      const t = props.t
      const state = props.state
      const store = props.store
      const catalog = props.catalog
      const ids = useId()
      const listId = ids + '-deferred-list'
      const resultsId = ids + '-deferred-results'
      const inventory = state.inventory
      const inventoryDeferred = inventory && inventory.deferred ? inventory.deferred : null
      const count = inventoryDeferred && typeof inventoryDeferred.count === 'number' && inventoryDeferred.count > 0
        ? inventoryDeferred.count
        : 0
      const retained = state.deferred && Array.isArray(state.deferred.retained) ? state.deferred.retained : []
      const inventoryRetained = inventoryDeferred && typeof inventoryDeferred.retained === 'number' && inventoryDeferred.retained > 0
        ? inventoryDeferred.retained
        : 0
      const retainedCount = retained.length > 0 ? retained.length : inventoryRetained
      const rootRef = useRef(null)
      const retainedConfirm = state.retainedConfirm === undefined ? null : state.retainedConfirm
      const retainedBusy = state.retainedActionBusy !== null && state.retainedActionBusy !== undefined
      const retainedLoaded = state.deferredLoaded === true
      const lastRun = (state.deferred && state.deferred.lastRun) || (inventoryDeferred && inventoryDeferred.lastRun) || null
      const lastRunStats = deferredLastRunStats(lastRun)
      const attention = deferredLastRunAttention(lastRunStats.results)
      const confirmValue = state.deferredConfirm === undefined ? null : state.deferredConfirm
      const confirmAll = confirmValue === 'all'
      const busy = state.deferredActionBusy !== null && state.deferredActionBusy !== undefined
      const expanded = state.deferredExpanded === true
      const detailsExpanded = state.deferredLastRunExpanded === true
      const entries = state.deferred && Array.isArray(state.deferred.entries) ? state.deferred.entries : []
      const workspaceLabels = deferredWorkspaceLabels(inventory)

      // Same disarm contract as the trash purge: outside click, Escape, window blur.
      // Called unconditionally (hooks order) and inert while nothing is armed.
      useEffect(function () {
        if (confirmValue === null || typeof document === 'undefined') return undefined
        function insideArmedControl(node) {
          return !!(node && typeof node.closest === 'function' && node.closest('[data-dsh-cleanup-deferred-confirm]'))
        }
        function handlePointerDown(event) {
          if (insideArmedControl(event.target)) return
          store.setDeferredConfirm(null)
        }
        function handleKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') store.setDeferredConfirm(null)
        }
        function handleWindowBlur() { store.setDeferredConfirm(null) }
        document.addEventListener('mousedown', handlePointerDown, true)
        document.addEventListener('keydown', handleKeyDown, true)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('blur', handleWindowBlur)
        }
        return function () {
          document.removeEventListener('mousedown', handlePointerDown, true)
          document.removeEventListener('keydown', handleKeyDown, true)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('blur', handleWindowBlur)
          }
        }
      }, [confirmValue, store])

      // The retained arm follows the same disarm contract as the queue cancel arm.
      useEffect(function () {
        if (retainedConfirm === null || typeof document === 'undefined') return undefined
        function insideArmedControl(node) {
          return !!(node && typeof node.closest === 'function' && node.closest('[data-dsh-cleanup-retained-confirm]'))
        }
        function handlePointerDown(event) {
          if (insideArmedControl(event.target)) return
          store.setRetainedConfirm(null)
        }
        function handleKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') store.setRetainedConfirm(null)
        }
        function handleWindowBlur() { store.setRetainedConfirm(null) }
        document.addEventListener('mousedown', handlePointerDown, true)
        document.addEventListener('keydown', handleKeyDown, true)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('blur', handleWindowBlur)
        }
        return function () {
          document.removeEventListener('mousedown', handlePointerDown, true)
          document.removeEventListener('keydown', handleKeyDown, true)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('blur', handleWindowBlur)
          }
        }
      }, [retainedConfirm, store])

      // P1-6 (0.7.0): arming puts keyboard focus on the paired Cancel button, so a held Enter/Space
      // cannot confirm a second time. Both arms are separate states, so each owns its own focus
      // move; `autoFocus` stays as the mount-time fallback.
      useEffect(function () {
        if (confirmValue === null) return undefined
        focusArmedDisarm(rootRef.current, 'deferred')
        return undefined
      }, [confirmValue])
      useEffect(function () {
        if (retainedConfirm === null) return undefined
        focusArmedDisarm(rootRef.current, 'retained')
        return undefined
      }, [retainedConfirm])

      // F8: an armed "cancel all" must not survive the queue emptying (or this banner
      // unmounting) — otherwise one later click would cancel a newly queued batch.
      useEffect(function () {
        if (count > 0) return undefined
        if (confirmValue !== null) store.setDeferredConfirm(null)
        return undefined
      }, [count, confirmValue, store])
      useEffect(function () {
        return function () {
          let snapshot = null
          try { snapshot = store.getSnapshot ? store.getSnapshot() : null } catch (error) { snapshot = null }
          if (snapshot && snapshot.deferredConfirm !== null && snapshot.deferredConfirm !== undefined) {
            try { store.setDeferredConfirm(null) } catch (error) { /* page is being disposed */ }
          }
        }
      }, [store])

      const startupNotice = props.startupNotice
      if (count <= 0 && lastRunStats.count === 0 && retainedCount <= 0 && !startupNotice) return null

      const showQueue = count > 0 || retainedCount > 0
      const showHead = showQueue || startupNotice
      const headText = []
      if (count > 0) headText.push(h('span', { key: 'queued' }, plural(t, 'deferred.notice', count)))
      if (retainedCount > 0) {
        if (count > 0) headText.push(h(Sep, { key: 'retained-sep' }))
        headText.push(h('span', { key: 'retained', className: 'dsh-cleanup-deferred-listsum' }, plural(t, 'deferred.retainedNotice', retainedCount)))
      }
      if (startupNotice) {
        if (headText.length > 0) headText.push(h(Sep, { key: 'startup-sep' }))
        headText.push(h('span', { key: 'startup' }, t('audit.notice.title'), ' ', t('audit.notice.body', {
          applied: formatNumber(startupNotice.applied),
          skipped: formatNumber(startupNotice.skipped),
          failed: formatNumber(startupNotice.failed),
        })))
      }
      const head = showHead
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn dsh-cleanup-deferred-banner', key: 'notice' },
          h('span', { className: 'dsh-cleanup-banner-text' }, headText),
          h('div', { className: 'dsh-cleanup-item-actions' },
            showQueue ? h('button', {
              key: 'toggle',
              ref: props.toggleRef,
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              'aria-expanded': expanded ? 'true' : 'false',
              'aria-controls': listId,
              onClick: function () { store.toggleDeferredExpanded() },
            }, expanded ? t('deferred.hide') : t('deferred.show')) : null,
            startupNotice ? h('button', {
              type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              onClick: function () { store.setTab('settings') },
            }, t('audit.notice.link')) : null,
            startupNotice ? h('button', {
              type: 'button', className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost dsh-cleanup-btn-sm',
              onClick: function () { store.dismissAuditNotice(startupNotice.at) },
            }, t('audit.notice.dismiss')) : null,
            confirmAll
              ? h('button', {
                key: 'disarm-all',
                type: 'button',
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                'data-dsh-cleanup-deferred-confirm': 'all',
                'data-dsh-cleanup-disarm': 'deferred',
                autoFocus: true,
                onClick: function () { store.setDeferredConfirm(null) },
              }, t('action.cancel'))
              : null,
            count > 0
              ? h('button', {
                key: 'cancel-all',
                type: 'button',
                // P3: cancelling a scheduled deletion is protective, not destructive; the danger
                // styling belongs to the deletion, not to calling it off.
                className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                disabled: busy,
                'data-dsh-cleanup-deferred-confirm': confirmAll ? 'all' : undefined,
                onKeyDown: ignoreRepeatedActivation,
                onClick: function () { store.requestDeferredCancelAll() },
              }, confirmAll ? t('deferred.cancelAllConfirm') : t('deferred.cancelAll'))
              : null,
          ),
        )
        : null

      const errorBanner = (state.deferredActionError || state.retainedActionError)
        ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert', key: 'error' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.retainedActionError || state.deferredActionError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () {
              if (state.retainedActionError) store.retryRetainedAction()
              else store.retryDeferredAction()
            },
          }, t('action.retry')),
        )
        : null

      // F3: one-line last-start summary + expandable non-successful results.
      let lastRunBlock = null
      if (lastRunStats.count > 0) {
        const lineChildren = [
          h('span', { key: 'processed' }, plural(t, 'deferred.lastRun', lastRunStats.count, {
            items: plural(t, 'deferred.lastRunItems', lastRunStats.itemTotal),
          })),
        ]
        if (lastRunStats.skipped > 0) {
          lineChildren.push(h(Sep, { key: 'sep-skipped' }))
          lineChildren.push(h('span', { key: 'skipped' }, plural(t, 'deferred.lastRunSkipped', lastRunStats.skipped)))
        }
        if (lastRunStats.failed > 0) {
          lineChildren.push(h(Sep, { key: 'sep-failed' }))
          lineChildren.push(h('span', { key: 'failed' }, plural(t, 'deferred.lastRunFailed', lastRunStats.failed)))
        }
        // P3: the last-run summary, its details toggle and the details list share one visibility
        // condition, so the toggle can never appear under a summary header that is not rendered.
        const showLastRunDetails = !startupNotice && (!showQueue || expanded)
        const blockChildren = []
        if (showLastRunDetails) {
          blockChildren.push(h('div', { className: 'dsh-cleanup-deferred-lastrun', role: 'status', key: 'line' }, lineChildren))
        }
        if (lastRun && typeof lastRun.persistenceError === 'string' && lastRun.persistenceError !== '') {
          blockChildren.push(h('div', { className: 'dsh-cleanup-muted', key: 'persistence' },
            t('deferred.persistenceError', { error: lastRun.persistenceError.slice(0, 160) })))
        }
        if (showLastRunDetails && attention.length > 0) {
          blockChildren.push(h('div', { className: 'dsh-cleanup-deferred-lastrun-actions', key: 'toggle' },
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-sm dsh-cleanup-btn-ghost',
              'aria-expanded': detailsExpanded ? 'true' : 'false',
              'aria-controls': resultsId,
              onClick: function () { store.toggleDeferredLastRunExpanded() },
            }, detailsExpanded ? t('deferred.hideDetails') : t('deferred.showDetails')),
          ))
        }
        if (showLastRunDetails && detailsExpanded && attention.length > 0) {
          blockChildren.push(h('ul', { className: 'dsh-cleanup-deferred-results', key: 'results', id: resultsId },
            attention.map(function (result, index) {
              const status = typeof result.status === 'string' && result.status !== '' ? result.status : 'failed'
              const statusKey = 'deferred.status.' + status
              const statusText = hasKey(statusKey) ? t(statusKey) : status
              const targets = Array.isArray(result.targets) ? result.targets : []
              const shownTargets = targets.slice(0, DEFERRED_TARGETS_MAX)
              const hiddenTargets = targets.length - shownTargets.length
              const detail = localizedCode(t, 'error', result.code, result.reason)
              const tone = status === 'failed' ? 'error' : 'warn'
              const persistenceError = typeof result.persistenceError === 'string' && result.persistenceError !== ''
                ? result.persistenceError.slice(0, 160)
                : null
              return h('li', { className: 'dsh-cleanup-deferred-result', key: 'result-' + index },
                h('div', { className: 'dsh-cleanup-deferred-result-head' },
                  h(Badge, { tone: tone }, statusText),
                  h('span', { className: 'dsh-cleanup-deferred-result-detail' }, detail),
                ),
                // 0.6.3 B2/H: the queue write failed, so the entry may run again next start.
                persistenceError !== null
                  ? h('div', { className: 'dsh-cleanup-muted' }, t('deferred.persistenceError', { error: persistenceError }))
                  : null,
                h('div', { className: 'dsh-cleanup-item-meta' },
                  h('span', null, t('deferred.mode', { mode: deferredModeText(t, result.mode) })),
                  shownTargets.length > 0 ? h(Sep, null) : null,
                  shownTargets.map(function (target, targetIndex) {
                    return h('span', { key: 'target-' + targetIndex }, deferredTargetLabel(t, catalog, workspaceLabels, target))
                  }),
                  hiddenTargets > 0
                    ? h('span', { className: 'dsh-cleanup-muted' }, plural(t, 'deferred.moreTargets', hiddenTargets))
                    : null,
                ),
              )
            }),
          ))
        }
        if (blockChildren.length > 0) lastRunBlock = h('div', { className: 'dsh-cleanup-deferred-lastrun-block', key: 'last-run' }, blockChildren)
      }

      let list = null
      let listSummary = null
      if (count > 0 && expanded) {
        if (state.deferredLoaded !== true && state.deferredLoading === true) {
          list = h('div', { className: 'dsh-cleanup-list', key: 'loading', 'aria-busy': 'true' },
            h('div', { className: 'dsh-cleanup-sr' }, t('deferred.loading')),
            h(Skeleton, { lines: 2 }),
          )
        } else if (state.deferredLoaded !== true && state.deferredError) {
          list = h('div', { key: 'load-error' }, renderErrorBlock(t, state.deferredError, function () { store.loadDeferred() }))
        } else if (entries.length === 0) {
          list = h('div', { className: 'dsh-cleanup-empty', key: 'empty' }, t('deferred.empty'))
        } else {
          let totalTargets = 0
          for (let i = 0; i < entries.length; i += 1) {
            totalTargets += Array.isArray(entries[i].targets) ? entries[i].targets.length : 0
          }
          listSummary = h('div', { className: 'dsh-cleanup-deferred-listsum', key: 'summary' },
            plural(t, 'deferred.listTargets', totalTargets))
          list = h('ul', { className: 'dsh-cleanup-deferred-list', key: 'list' },
            entries.map(function (entry, entryIndex) {
              const targets = Array.isArray(entry.targets) ? entry.targets : []
              const shownTargets = targets.slice(0, DEFERRED_TARGETS_MAX)
              const hiddenTargets = targets.length - shownTargets.length
              const entryTitle = plural(t, 'deferred.entryTitle', targets.length)
              const targetsId = listId + '-entry-' + entryIndex + '-targets'
              const confirming = confirmValue === entry.id
              const entryBusy = busy && state.deferredActionBusy === entry.id
              // P3: say what is being called off (the scheduled deletion), not a bare "Cancel".
              const cancelAction = confirming ? t('deferred.cancelEntryConfirm') : t('deferred.cancelEntry')
              return h('li', { className: 'dsh-cleanup-deferred-entry', key: entry.id || 'entry-' + entryIndex },
                h('div', { className: 'dsh-cleanup-deferred-entry-main' },
                  h('div', { className: 'dsh-cleanup-item-meta' },
                    h('span', null, t('deferred.queuedAt', { time: formatTime(entry.queuedAt) || t('common.none') })),
                    h(Sep, null),
                    h('span', null, t('deferred.mode', { mode: deferredModeText(t, entry.mode) })),
                    h(Sep, null),
                    h('span', null, entryTitle),
                  ),
                  // F6: the cancel button points at this list for its full target context.
                  h('div', { className: 'dsh-cleanup-item-meta', id: targetsId },
                    shownTargets.map(function (target, targetIndex) {
                      return h('span', { key: 'target-' + targetIndex }, deferredTargetLabel(t, catalog, workspaceLabels, target))
                    }),
                    hiddenTargets > 0
                      ? h('span', { className: 'dsh-cleanup-muted' }, plural(t, 'deferred.moreTargets', hiddenTargets))
                      : null,
                  ),
                ),
                h('div', { className: 'dsh-cleanup-item-actions' },
                  confirming
                    ? h('button', {
                      key: 'disarm',
                      type: 'button',
                      className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                      disabled: busy,
                      'data-dsh-cleanup-deferred-confirm': entry.id,
                      'data-dsh-cleanup-disarm': 'deferred',
                      'aria-describedby': targetsId,
                      autoFocus: true,
                      onClick: function () { store.setDeferredConfirm(null) },
                    }, t('action.cancel'))
                    : null,
                  h('button', {
                    key: 'cancel',
                    type: 'button',
                    className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                    disabled: busy || (confirmAll && !confirming),
                    'data-dsh-cleanup-deferred-confirm': confirming ? entry.id : undefined,
                    'aria-label': t('a11y.rowAction', { action: cancelAction, title: entryTitle }),
                    'aria-describedby': targetsId,
                    onKeyDown: ignoreRepeatedActivation,
                    onClick: function () { store.requestDeferredCancel(entry.id) },
                  }, entryBusy ? t('common.working') : cancelAction),
                ),
              )
            }),
          )
        }
      }

      // P1 item 3: skipped/failed entries kept from the last startup run. Requeue moves
      // one back into the active queue; forgetting goes through the same cancel route.
      let retainedSection = null
      if (expanded && (retainedCount > 0 || retainedLoaded)) {
        if (retained.length === 0) {
          retainedSection = h('div', { className: 'dsh-cleanup-deferred-retained', key: 'retained' },
            h('div', {
              className: 'dsh-cleanup-section-title',
              ref: props.retainedHeadingRef,
              tabIndex: -1,
              'data-dsh-cleanup-retained-heading': '',
            }, t('deferred.retained.title')),
            h('div', { className: 'dsh-cleanup-empty' }, t('deferred.retained.empty')),
          )
        } else {
          retainedSection = h('div', { className: 'dsh-cleanup-deferred-retained', key: 'retained' },
            h('div', {
              className: 'dsh-cleanup-section-title',
              ref: props.retainedHeadingRef,
              tabIndex: -1,
              'data-dsh-cleanup-retained-heading': '',
            }, t('deferred.retained.title')),
            h('ul', { className: 'dsh-cleanup-deferred-list' }, retained.map(function (record, recordIndex) {
              const targets = Array.isArray(record.targets) ? record.targets : []
              const shownTargets = targets.slice(0, DEFERRED_TARGETS_MAX)
              const hiddenTargets = targets.length - shownTargets.length
              const statusText = t(record.status === 'failed' ? 'deferred.status.failed' : 'deferred.status.skipped')
              const statusTone = record.status === 'failed' ? 'error' : 'warn'
              const detailText = localizedCode(t, 'error', record.code, record.reason !== '' ? record.reason : statusText)
              const summary = auditTargetsLabel(t, catalog, workspaceLabels, targets, DEFERRED_TARGETS_MAX)
              const rowTitleText = summary !== '' ? summary : plural(t, 'deferred.entryTitle', targets.length)
              const armedAction = retainedConfirm && retainedConfirm.id === record.id ? retainedConfirm.action : null
              const entryBusy = retainedBusy && state.retainedActionBusy.entryId === record.id
              const anyBusy = retainedBusy || busy
              const targetsId = listId + '-retained-' + recordIndex + '-targets'
              const requeueLabel = armedAction === 'requeue' ? t('deferred.retained.requeueConfirm') : t('deferred.retained.requeue')
              const forgetLabel = armedAction === 'forget' ? t('deferred.retained.forgetConfirm') : t('deferred.retained.forget')
              return h('li', {
                className: 'dsh-cleanup-deferred-entry',
                key: 'retained-' + record.id,
                'data-dsh-cleanup-retained-row': record.id,
              },
                h('div', { className: 'dsh-cleanup-deferred-entry-main' },
                  h('div', { className: 'dsh-cleanup-item-head' },
                    h(Badge, { tone: statusTone }, statusText),
                    h('span', { className: 'dsh-cleanup-item-title' }, plural(t, 'deferred.entryTitle', targets.length)),
                    h('span', { className: 'dsh-cleanup-deferred-listsum' },
                      t('deferred.retainedAt', { time: formatTime(record.at) || t('common.none') })),
                    h(Sep, null),
                    h('span', { className: 'dsh-cleanup-deferred-listsum' }, t('deferred.mode', { mode: deferredModeText(t, record.mode) })),
                  ),
                  h('div', { className: 'dsh-cleanup-deferred-result-detail' }, detailText),
                  h('div', { className: 'dsh-cleanup-item-meta', id: targetsId },
                    shownTargets.map(function (target, targetIndex) {
                      return h('span', { key: 'target-' + targetIndex }, deferredTargetLabel(t, catalog, workspaceLabels, target))
                    }),
                    hiddenTargets > 0
                      ? h('span', { className: 'dsh-cleanup-muted' }, plural(t, 'deferred.moreTargets', hiddenTargets))
                      : null,
                  ),
                ),
                h('div', { className: 'dsh-cleanup-item-actions' },
                  armedAction !== null
                    ? h('button', {
                      key: 'disarm',
                      type: 'button',
                      className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                      disabled: anyBusy,
                      'data-dsh-cleanup-retained-confirm': armedAction + ':' + record.id,
                      'data-dsh-cleanup-disarm': 'retained',
                      autoFocus: true,
                      onClick: function () { store.setRetainedConfirm(null) },
                    }, t('action.cancel'))
                    : null,
                  h('button', {
                    key: 'requeue',
                    type: 'button',
                    className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                    'data-dsh-cleanup-retained-action': '',
                    disabled: anyBusy || (retainedConfirm !== null && armedAction !== 'requeue'),
                    'data-dsh-cleanup-retained-confirm': armedAction === 'requeue' ? 'requeue:' + record.id : undefined,
                    'aria-label': t('a11y.rowAction', { action: requeueLabel, title: rowTitleText }),
                    'aria-describedby': targetsId,
                    onClick: function () { store.requestRetainedRequeue(record.id) },
                  }, entryBusy && retainedConfirm === null ? t('common.working') : requeueLabel),
                  h('button', {
                    key: 'forget',
                    type: 'button',
                    className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
                    disabled: anyBusy || (retainedConfirm !== null && armedAction !== 'forget'),
                    'data-dsh-cleanup-retained-confirm': armedAction === 'forget' ? 'forget:' + record.id : undefined,
                    'aria-label': t('a11y.rowAction', { action: forgetLabel, title: rowTitleText }),
                    'aria-describedby': targetsId,
                    onKeyDown: ignoreRepeatedActivation,
                    onClick: function () { store.requestRetainedForget(record.id) },
                  }, forgetLabel),
                ),
              )
            })),
          )
        }
      }

      return h('div', { className: 'dsh-cleanup-deferred', role: 'group', 'aria-label': t('deferred.section'), ref: rootRef },
        head,
        errorBanner,
        lastRunBlock,
        // aria-controls from the Show toggle must always resolve, so the id lives
        // on a container that exists while the queue or the retained list is non-empty.
        count > 0 || retainedCount > 0 ? h('div', { id: listId }, listSummary, list, retainedSection) : null,
      )
    }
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
    function CleanupPage(props) {
      const api = props.api
      const t = props.t || (api && api.t)
      const storeRef = useRef(null)
      if (storeRef.current === null && api) storeRef.current = api.createPageStore()
      const store = storeRef.current || FALLBACK_PAGE_STORE
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const catalogApi = (api && api.catalog) || FALLBACK_CATALOG
      const catalog = useSyncExternalStore(catalogApi.subscribe, catalogApi.getSnapshot)
      const ids = useId()
      const tablistRef = useRef(null)
      const pageTitleRef = useRef(null)
      const deferredToggleRef = useRef(null)
      const retainedHeadingRef = useRef(null)
      const pageRef = useRef(null)

      useEffect(function () {
        if (!storeRef.current) return undefined
        store.loadInventory()
        return function () { store.dispose() }
      }, [store])

      // F4: after a successful cancel the clicked control (or the whole banner) may
      // unmount under the focused element. The store records where focus should land
      // from the queue size the action left; both targets are persistent page-level
      // controls (the banner's Show/Hide toggle, else the page title).
      useEffect(function () {
        const request = state.deferredFocusRequest
        if (!request) return
        const toggle = deferredToggleRef.current
        const target = request.target === 'toggle' && toggle && toggle.isConnected !== false
          ? toggle
          : pageTitleRef.current
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }) } catch (error) { /* focus is best effort */ }
        }
        store.clearDeferredFocusRequest()
      }, [state.deferredFocusRequest, store])

      // Retained-row focus handoff (same contract as the deferred-cancel one):
      // the removed row's successor action, else the «上次未完成» heading, else the
      // banner toggle, else the page heading. The request is set after the reload
      // that removes the row, so this effect runs against the new DOM.
      useEffect(function () {
        const request = state.retainedFocusRequest
        if (!request) return
        let target = null
        if (request.nextEntryId && pageRef.current) {
          const rows = pageRef.current.querySelectorAll('[data-dsh-cleanup-retained-row]')
          for (let i = 0; i < rows.length; i += 1) {
            if (rows[i].getAttribute('data-dsh-cleanup-retained-row') !== request.nextEntryId) continue
            const action = rows[i].querySelector('[data-dsh-cleanup-retained-action]')
            if (action) target = action
            break
          }
        }
        if (!target) {
          const heading = retainedHeadingRef.current
          if (heading && heading.isConnected !== false && typeof heading.focus === 'function') target = heading
        }
        if (!target) {
          const toggle = deferredToggleRef.current
          if (toggle && toggle.isConnected !== false && typeof toggle.focus === 'function') target = toggle
        }
        if (!target) target = pageTitleRef.current
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }) } catch (error) { /* focus is best effort */ }
        }
        store.clearRetainedFocusRequest()
      }, [state.retainedFocusRequest, store])

      useEffect(function () {
        if (!api || !storeRef.current) return undefined
        return api.mutations.subscribe(function () { store.refresh() })
      }, [api, store])

      const tabNames = ['workspaces', 'sessions', 'trash', 'settings']
      const inventory = state.inventory
      // Use the exact same matches for the header, the measurement payload and the list.
      // A session scan includes all matches, including those behind “show more”.
      const sessionsTab = state.tab === 'sessions'
      const sort = sessionsTab ? state.sessionSort : state.workspaceSort
      const matches = useMemo(function () {
        if (!inventory) return []
        if (sessionsTab) return filteredSessionRows(state, catalog)
        return state.tab === 'workspaces' ? filteredWorkspaceRows(t, state) : []
      }, [inventory, state.tab, catalog, t, sort, state.workspaceSearch, state.sessionFilter,
        state.sessionWorkspace, state.sessionSearch, sort === 'usage' ? state.usage : null,
        sort === 'largest' ? state.measured : null])
      const sizes = useMemo(function () {
        const pending = []
        const measuredIds = []
        let maximum = 0
        for (const row of matches) {
          const measured = state.measured[state.tab][row.id]
          if (row.state === 'missing') continue
          const bytes = sessionsTab ? sessionSizeBytes(state, row) : measured?.bytes
          if (Number.isFinite(bytes)) {
            maximum = Math.max(maximum, bytes)
            if (Number.isFinite(measured?.bytes) && !row.sharedStorage) measuredIds.push(row.id)
          } else if (!row.sharedStorage && !measured?.unknown) pending.push(row.id)
        }
        return { pending, measuredIds, maximum }
      }, [matches, state.measured, state.tab])
      const toMeasure = sizes.pending.length ? sizes.pending : sizes.measuredIds
      const filtered = sessionsTab
        ? state.sessionWorkspace !== SESSION_WORKSPACE_ANY || state.sessionFilter !== 'all' || normalizedSessionSearch(state) !== ''
        : state.workspaceSearch.trim() !== ''

      // 0.6.3 page summary (SPEC §10 header row): cheap, Host-provided counts so the page answers
      // "how much is there?" before any tab is opened. Sizes for workspaces/sessions stay on their
      // rows because only a measure makes them exact.
      const summary = inventory === null
        ? null
        : {
          workspaces: Array.isArray(inventory.workspaces) ? inventory.workspaces.length : 0,
          sessions: Array.isArray(inventory.sessions) ? inventory.sessions.length : 0,
          trashEntries: inventory.trash && typeof inventory.trash.entries === 'number' ? inventory.trash.entries : 0,
          trashBytes: inventory.trash && typeof inventory.trash.bytes === 'number' ? inventory.trash.bytes : 0,
          deferred: inventory.deferred && typeof inventory.deferred.count === 'number' ? inventory.deferred.count : 0,
        }
      const summaryChips = summary === null
        ? null
        : h('div', { className: 'dsh-cleanup-summary' },
          h('button', {
            type: 'button', className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip', key: 'workspaces',
            onClick: function () { store.setTab('workspaces') },
          }, t('summary.workspaces', { count: formatNumber(summary.workspaces) })),
          h('button', {
            type: 'button', className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip', key: 'sessions',
            onClick: function () { store.setTab('sessions') },
          }, t('summary.sessions', { count: (inventory.truncated ? '≥ ' : '') + formatNumber(summary.sessions) })),
          h('button', {
            type: 'button', className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip', key: 'trash',
            onClick: function () { store.setTab('trash') },
          },
            inventory.trash?.unavailable ? t('error.TRASH_UNAVAILABLE') : t('summary.trash', {
              count: (inventory.trash?.truncated ? '≥ ' : '') + formatNumber(summary.trashEntries),
              size: (inventory.trash?.truncated || inventory.trash?.bytesComplete === false ? '≥ ' : '') + formatBytes(summary.trashBytes),
            })),
          summary.deferred > 0
            ? h('button', {
              type: 'button',
              className: 'dsh-cleanup-inline-action dsh-cleanup-summary-chip dsh-cleanup-summary-chip-warn',
              key: 'deferred',
              'aria-expanded': state.deferredExpanded === true ? 'true' : 'false',
              onClick: function () { store.toggleDeferredExpanded() },
            },
              t('summary.deferred', { count: formatNumber(summary.deferred) }))
            : null,
        )

      function focusTab(name) {
        const list = tablistRef.current
        if (!list) return
        const button = list.querySelector('[data-dsh-cleanup-tab="' + name + '"]')
        if (button && typeof button.focus === 'function') button.focus()
      }

      function onTabKeyDown(event) {
        const current = tabNames.indexOf(state.tab)
        if (current < 0) return
        if (event.key === 'ArrowRight') {
          event.preventDefault()
          const next = tabNames[(current + 1) % tabNames.length]
          store.setTab(next)
          focusTab(next)
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault()
          const next = tabNames[(current + tabNames.length - 1) % tabNames.length]
          store.setTab(next)
          focusTab(next)
        } else if (event.key === 'Home') {
          event.preventDefault()
          store.setTab(tabNames[0])
          focusTab(tabNames[0])
        } else if (event.key === 'End') {
          event.preventDefault()
          store.setTab(tabNames[tabNames.length - 1])
          focusTab(tabNames[tabNames.length - 1])
        }
      }

      function openDialogFor(targets) {
        if (!api) return
        // Open the review inside this settings page (the sheet-hosted CleanupDialog rendered
        // below). `shell.overlay` is painted at z-index 20 inside the app frame while the
        // settings sheet is a fixed layer at z-index 1000, so an overlay dialog can only be
        // seen by closing the sheet — which used to throw away the user's place in it.
        api.openDialog(targets, { surface: 'settings' })
      }

      function onDelete(targets) {
        openDialogFor(targets)
      }

      const trashBadge = inventory !== null && inventory.trash && typeof inventory.trash.entries === 'number' && inventory.trash.entries > 0
        ? (inventory.trash.truncated ? '≥ ' : '') + formatNumber(inventory.trash.entries)
        : null
      const tabs = tabNames.map(function (name) {
        return h('button', {
          key: name,
          type: 'button',
          role: 'tab',
          id: ids + '-tab-' + name,
          'aria-selected': state.tab === name ? 'true' : 'false',
          'aria-controls': ids + '-panel',
          tabIndex: state.tab === name ? 0 : -1,
          className: 'dsh-cleanup-tab',
          'data-dsh-cleanup-tab': name,
          onClick: function () { store.setTab(name) },
        },
          t('tab.' + name),
          name === 'trash' && trashBadge !== null
            ? h('span', { key: 'badge', className: 'dsh-cleanup-tab-badge' }, trashBadge)
            : null)
      })

      let panelContent
      if (state.tab === 'workspaces') {
        panelContent = h(WorkspacesPanel, { t, state, store, onDelete, matches, maximum: sizes.maximum,
          onClear: function (workspace) {
            if (api && typeof api.openWorkspaceClear === 'function') {
              api.openWorkspaceClear(workspace, { surface: 'settings' })
            }
          },
          onShowSessions: function (id) { store.showWorkspaceSessions(id); focusTab('sessions') },
        })
      } else if (state.tab === 'sessions') {
        panelContent = h(SessionsPanel, { t, state, store, onDelete, catalog, matches, maximum: sizes.maximum })
      } else if (state.tab === 'trash') {
        panelContent = h(TrashPanel, { t: t, state: state, store: store })
      } else {
        panelContent = h(SettingsPanel, { t: t, state: state, store: store, catalog: catalog })
      }

      const banners = []
      if (state.inventoryError) {
        banners.push(h('div', { key: 'inventory-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.inventoryError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.loadInventory() },
          }, t('action.retry')),
        ))
      }
      if (state.measureError) {
        banners.push(h('div', { key: 'measure-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' }, apiErrorText(t, state.measureError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
              onClick: function () { store.retryMeasure() },
          }, t('action.retry')),
        ))
      }
      // 0.6.0 "Open": a failed open is an inline page-level error (SPEC §10), never a toast here.
      if (state.openError) {
        banners.push(h('div', { key: 'open-error', className: 'dsh-cleanup-banner dsh-cleanup-banner-error', role: 'alert' },
          h('span', { className: 'dsh-cleanup-banner-text' },
            t('open.errorTitle') + ' · ' + apiErrorText(t, state.openError)),
          h('button', {
            type: 'button',
            className: 'dsh-cleanup-btn dsh-cleanup-btn-sm',
            onClick: function () { store.retryOpen() },
          }, t('open.retry')),
        ))
      }

      // F4: the armed/cancelled announcements live at page level so they survive the
      // banner (and its status region) being removed after the last entry is cancelled.
      const deferredConfirmValue = state.deferredConfirm === undefined ? null : state.deferredConfirm
      const deferredArmedText = deferredConfirmValue === 'all'
        ? t('deferred.cancelAllArmed')
        : (deferredConfirmValue !== null ? t('deferred.cancelArmed') : '')
      const deferredNoticeState = state.deferredNotice
      const deferredAnnounceText = deferredNoticeState && typeof deferredNoticeState.cancelled === 'number' && deferredNoticeState.cancelled > 0
        ? plural(t, 'deferred.cancelled', deferredNoticeState.cancelled)
        : ''
      const deferredArmedKey = 'deferred-armed-' + (deferredConfirmValue === null ? 'none' : String(deferredConfirmValue))
      const deferredNoticeKey = 'deferred-notice-' + (deferredNoticeState ? String(deferredNoticeState.seq) : 'none')
      const retainedNoticeState = state.retainedNotice
      const retainedAnnounceText = retainedNoticeState && typeof retainedNoticeState.count === 'number' && retainedNoticeState.count > 0
        ? plural(t, retainedNoticeState.kind === 'requeue' ? 'deferred.retained.requeued' : 'deferred.retained.forgotten', retainedNoticeState.count)
        : ''
      const retainedNoticeKey = 'retained-notice-' + (retainedNoticeState ? String(retainedNoticeState.seq) : 'none')
      const retainedConfirmState = state.retainedConfirm
      const retainedTargetLabel = (function () {
        if (!retainedConfirmState || retainedConfirmState.action !== 'forget') return ''
        const retainedRows = state.deferred && Array.isArray(state.deferred.retained) ? state.deferred.retained : []
        const record = retainedRows.find(function (row) { return row && row.id === retainedConfirmState.id })
        if (!record || !Array.isArray(record.targets) || record.targets.length === 0) return ''
        return auditTargetsLabel(t, catalog, deferredWorkspaceLabels(inventory), record.targets, 3)
      })()
      const retainedArmedText = retainedConfirmState && retainedConfirmState.action
        ? (retainedConfirmState.action === 'requeue'
          ? t('deferred.retained.requeueArmed')
          : (retainedTargetLabel !== ''
            ? t('deferred.retained.forgetArmedNamed', { target: retainedTargetLabel })
            : t('deferred.retained.forgetArmed')))
        : ''
      const retainedArmedKey = 'retained-armed-' + (retainedConfirmState ? String(retainedConfirmState.action) + ':' + String(retainedConfirmState.id) : 'none')
      // P1 item 4: one-time notice for a startup run that is recent and not acknowledged.
      const startupNotice = inventory ? auditStartupNoticeVisible(inventory.audit) : null
      const showStartupNotice = startupNotice !== null && state.auditNoticeAck !== startupNotice.at

      const page = h('section', { className: 'dsh-cleanup-page', 'aria-label': t('page.title'), ref: pageRef },
        // An array keeps the keys meaningful, so repeating the same announcement
        // remounts the region and is spoken again by screen readers.
        h('div', { key: 'deferred-live-regions', className: 'dsh-cleanup-sr' }, [
          h('div', { key: deferredArmedKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, deferredArmedText),
          h('div', { key: deferredNoticeKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, deferredAnnounceText),
          h('div', { key: retainedArmedKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, retainedArmedText),
          h('div', { key: retainedNoticeKey, className: 'dsh-cleanup-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, retainedAnnounceText),
        ]),
        h('header', { className: 'dsh-cleanup-page-head' },
          h('div', { className: 'dsh-cleanup-page-heading' },
            h('h2', { className: 'dsh-cleanup-page-title', ref: pageTitleRef, tabIndex: -1 }, t('page.title')),
            h('p', { className: 'dsh-cleanup-page-intro' }, t('page.intro')),
            inventory !== null && typeof inventory.generatedAt === 'number' && inventory.generatedAt > 0
              ? h('div', { className: 'dsh-cleanup-page-updated' },
                t('summary.updatedAt', { time: formatTime(inventory.generatedAt) || t('common.none') }))
              : null,
          ),
          h('div', { className: 'dsh-cleanup-page-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-cleanup-btn dsh-cleanup-btn-ghost',
              disabled: state.inventoryLoading,
              'aria-busy': state.inventoryLoading === true ? 'true' : undefined,
              onClick: function () { store.refresh() },
            }, state.inventoryLoading === true ? h(Spinner, null) : null, t('page.refresh')),
            // 0.6.3 F: chunked measuring shows progress and can be stopped between chunks.
            state.measuring
              ? h('span', {
                key: 'measure-progress',
                className: 'dsh-cleanup-muted dsh-cleanup-measure-progress',
                role: 'status',
                'aria-live': 'polite',
              },
                h('progress', {
                  value: state.measureProgress?.done ?? 0, max: state.measureProgress?.total || 1,
                  'aria-label': t('page.measure'),
                }),
                t('measure.progress', {
                  done: formatNumber(state.measureProgress ? state.measureProgress.done : 0),
                  total: formatNumber(state.measureProgress ? state.measureProgress.total : 0),
                }))
              : null,
            state.measuring
              ? h('button', {
                key: 'measure-stop',
                type: 'button',
                className: 'dsh-cleanup-btn',
                disabled: state.measureStopRequested,
                onClick: function () { store.stopMeasure() },
              }, t(state.measureStopRequested ? 'measure.stopping' : 'measure.stop'))
              : null,
            !state.measuring && toMeasure.length > 0
              ? h('button', {
                key: 'measure',
                type: 'button',
                className: 'dsh-cleanup-btn' + (sizes.pending.length ? ' dsh-cleanup-btn-accent' : ''),
                disabled: state.inventoryLoading,
                onClick: function () { store.measure(sessionsTab ? { sessionIds: toMeasure } : { workspaceIds: toMeasure }) },
              }, t(!sizes.pending.length ? 'measure.again' : filtered ? 'measure.matches' : 'page.measure'), ' (', formatNumber(toMeasure.length), ')')
              : null,
          ),
        ),
        summaryChips,
        state.measureNotice === 'stopped'
          ? h('div', { key: 'measure-stopped', className: 'dsh-cleanup-muted', role: 'status' }, t('measure.stopped'))
          : null,
        inventory && inventory.truncated
          ? h('div', { className: 'dsh-cleanup-banner dsh-cleanup-banner-warn', role: 'status' },
            h('span', { className: 'dsh-cleanup-banner-text' },
              typeof inventory.sessionListCap === 'number'
                ? t('page.truncated.cap', { count: formatNumber(inventory.sessionListCap) })
                : t('page.truncated')))
          : null,
        banners.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, banners) : null,
        inventory && (inventory.deferred || showStartupNotice)
          ? h(DeferredBanner, {
            t: t,
            state: state,
            store: store,
            catalog: catalog,
            toggleRef: deferredToggleRef,
            retainedHeadingRef: retainedHeadingRef,
            startupNotice: showStartupNotice ? startupNotice : null,
          })
          : null,
        h('div', { className: 'dsh-cleanup-tabs', role: 'tablist', 'aria-label': t('page.title'), ref: tablistRef, onKeyDown: onTabKeyDown }, tabs),
        h('div', {
          className: 'dsh-cleanup-panel',
          role: 'tabpanel',
          id: ids + '-panel',
          'aria-labelledby': ids + '-tab-' + state.tab,
        }, panelContent),
        h('footer', { className: 'dsh-cleanup-page-foot' }, t('page.footer.note')),
      )

      // The sheet-hosted review: painted above the sheet's own panel instead of behind it,
      // so dismissing the review returns to the same tab with the sheet still open.
      return h(React.Fragment, null,
        page,
        h(CleanupDialog, {
          api: api,
          t: t,
          surface: 'settings',
          // The result's "open trash" control needs the page store's tab switch; the overlay copy
          // of the dialog is rendered without one and simply hides the control.
          onOpenTrash: function () { store.setTab('trash') },
        }),
      )
    }
    // ---------------------------------------------------- context-menu glyph

    /** 16px trash glyph rendered with `currentColor` (SPEC §7 item 4). */
    function CleanupTrashGlyph() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('path', { d: 'M2.75 4.5h10.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        h('path', { d: 'M6 2.75h4', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        h('path', {
          d: 'M4.1 4.5l.55 8.05a1.3 1.3 0 0 0 1.3 1.2h4.1a1.3 1.3 0 0 0 1.3-1.2l.55-8.05',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M6.6 6.9v4.3M9.4 6.9v4.3', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      )
    }

    // ---------------------------------------------------------------- startup

    // ------------------------------------------------------- locale registration

    /**
     * Register the plugin dictionaries and bind the translator, then keep the module-level
     * active-locale id in sync so `plural()` can select locale-specific categories
     * (one/few/many/other). Baseline DSH locales are zh/en; a language pack that registers
     * another id automatically gets correct plurals once its dictionary is in
     * EXTRA_LOCALE_DICTIONARIES. Returns the bound translator, or null when the shared
     * locale service is missing (the whole UI must stay inactive then — SPEC §7).
     * @param {object} ctx - client plugin context.
     * @param {object} locale - the shared locale runtime (`ctx.locale`).
     * @returns {Function | null} bound `t`.
     */
    function registerLocale(ctx, locale) {
      if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function') return null
      const dictionaries = Object.assign({}, { zh: zh, en: en }, EXTRA_LOCALE_DICTIONARIES)
      registeredDictionarySet = dictionaries
      ctx.effect(function () {
        return locale.register(NS, dictionaries)
      }, 'dsh-cleanup: dictionaries')
      const t = locale.bind(NS)
      setActiveLocaleId(readActiveLocaleId(locale))
      if (typeof locale.subscribe === 'function') {
        ctx.effect(function () {
          return locale.subscribe(function () {
            setActiveLocaleId(readActiveLocaleId(locale))
          })
        }, 'dsh-cleanup: locale subscription')
      }
      if (typeof ctx.on === 'function') {
        ctx.effect(function () {
          return ctx.on('locale/change', function (snapshot) {
            const id = readLocaleIdFromSnapshot(snapshot)
            if (id !== null) setActiveLocaleId(id)
          })
        }, 'dsh-cleanup: locale change')
      }
      return t
    }


    // ------------------------------------------------------- single-file layout
    //
    // The browser module loader loads exactly one module per package and this bundle
    // has no build step, so client.js is intentionally one file. To keep that file
    // maintainable it is split into the focused factories below; `apply` at the end
    // only wires them together. Everything in this factory scope is shared by every
    // mount of the plugin in the page.

    /**
     * Mutation fan-out shared by the dialog and the settings page: a successful
     * destructive action refreshes mounted settings pages and the session catalog.
     * @returns {{ subscribe: (listener: Function) => Function, bump: () => void }}
     */
    function createMutationEmitter() {
      const mutationListeners = new Set()
      const mutationEmitter = {
        subscribe: function (listener) {
          mutationListeners.add(listener)
          return function () { mutationListeners.delete(listener) }
        },
        bump: function () {
          Array.from(mutationListeners).forEach(function (listener) {
            try { listener() } catch (error) { /* ignore */ }
          })
        },
      }

      return mutationEmitter
    }

    /**
     * Best-effort post-mutation refresh: re-list the Host-authoritative session catalog
     * (so the sidebar and this UI agree) and wake every mounted settings page.
     * @param {object} ctx - client plugin context.
     * @param {object} mutations - emitter from `createMutationEmitter`.
     * @returns {Function} notifyMutation.
     */
    function createMutationNotifier(ctx, mutations) {
      return function notifyMutation() {
        let pending = null
        try {
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          if (sessions && typeof sessions.refresh === 'function') {
            pending = sessions.refresh()
            if (pending && typeof pending.catch === 'function') pending.catch(function () { })
          }
        } catch (error) { /* refresh is best effort */ }
        mutations.bump()
        // Returned so a caller can schedule ONE follow-up after this refresh settles; the
        // single-flight refresh can otherwise swallow a row restored mid-flight (SPEC §9).
        return pending
      }
    }

    /**
     * One best-effort inventory probe at activation (SPEC §3/§10 "Open"): fills the shared
     * capability snapshot, so a review opened from a context menu offers the surfaces the Host
     * supports even when the user never opened Settings. Failures degrade silently; the returned
     * abort handle is owned by the plugin disposer.
     * @param {object} ctx - client plugin context.
     * @param {object} capabilities - shared mutable capability snapshot.
     * @returns {{ dispose: Function }}
     */
    function createCapabilityProbe(ctx, capabilities) {
      const controller = new AbortController()
      const target = capabilities && typeof capabilities === 'object' ? capabilities : {}
      request(ROUTE.inventory, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
        if (!envelope || envelope.transport || envelope.ok !== true) return
        const inventory = normalizeInventory(envelope)
        target.usage = inventory.capabilities.usage
        target.projectionCache = inventory.capabilities.projectionCache
        target.openPath = inventory.capabilities.openPath
      }).catch(function () { /* probe is best effort */ })
      return {
        dispose: function () {
          try { controller.abort() } catch (error) { /* ignore */ }
        },
      }
    }

    /**
     * One follow-up `ctx.get('sessions')?.refresh?.()` after an in-flight refresh settles (SPEC §9
     * restore): the catalog's single-flight refresh can swallow a Session restored mid-flight.
     * `schedule` is gated by `dispose`, which the plugin disposer runs.
     * @param {object} ctx - client plugin context.
     * @returns {{ schedule: Function, dispose: Function }}
     */
    function createRestoreRefreshScheduler(ctx) {
      let disposed = false
      return {
        schedule: function (previous) {
          if (disposed) return
          let sessions
          try {
            sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          } catch (error) {
            sessions = undefined
          }
          if (!sessions || typeof sessions.refresh !== 'function') return
          const wait = previous && typeof previous.then === 'function'
            ? previous.catch(function () { })
            : Promise.resolve()
          wait.then(function () {
            if (disposed) return
            try {
              const pending = sessions.refresh()
              if (pending && typeof pending.catch === 'function') pending.catch(function () { })
            } catch (error) { /* refresh is best effort */ }
          })
        },
        dispose: function () { disposed = true },
      }
    }

    /**
     * Live bridge to the optional session catalog (`ctx.sessions.list`), the same
     * authority the sidebar renders. Absent service degrades to the label fallbacks.
     * @param {object} ctx - client plugin context.
     * @returns {{ getSnapshot: Function, subscribe: Function, dispose: Function }}
     */
    function createSessionCatalogBridge(ctx) {
      // Live bridge to the optional session catalog (`ctx.sessions.list`).
      // The catalog is the same authority the sidebar shows: durable title →
      // project basename → session id. Absent service degrades to fallbacks.
      const catalogListeners = new Set()
      let catalogList = null
      let catalogSnapshot = null
      let catalogUnsubscribe = null

      function readCatalogSnapshot(list) {
        try {
          const snapshot = list.getSnapshot()
          return snapshot && typeof snapshot === 'object' ? snapshot : null
        } catch (error) {
          return null
        }
      }

      function ensureCatalog() {
        if (catalogList !== null) return catalogList
        let service
        try {
          service = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
        } catch (error) {
          service = undefined
        }
        const list = service && service.list
        if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') return null
        catalogList = list
        catalogSnapshot = readCatalogSnapshot(list)
        try {
          catalogUnsubscribe = list.subscribe(function () {
            catalogSnapshot = readCatalogSnapshot(list)
            Array.from(catalogListeners).forEach(function (listener) {
              try { listener() } catch (error) { /* a broken subscriber must not break the bridge */ }
            })
          })
        } catch (error) {
          catalogUnsubscribe = null
        }
        return catalogList
      }

      function catalogGetSnapshot() {
        if (catalogList === null) ensureCatalog()
        return catalogSnapshot
      }

      function catalogSubscribe(listener) {
        catalogListeners.add(listener)
        ensureCatalog()
        return function () { catalogListeners.delete(listener) }
      }

      ensureCatalog()

      return {
        getSnapshot: catalogGetSnapshot,
        subscribe: catalogSubscribe,
        dispose: function () {
          if (catalogUnsubscribe !== null) {
            try { catalogUnsubscribe() } catch (error) { /* ignore */ }
            catalogUnsubscribe = null
          }
          catalogList = null
          catalogSnapshot = null
          catalogListeners.clear()
        },
      }
    }


    // ------------------------------------------- sidebar workspace header controls

    /**
     * Shared expand/collapse-all state for the sidebar workspace header (0.7.0, P2-7).
     *
     * DSH 0.4 renders the official `sidebar.workspaces.header.action` slot; older Hosts do not.
     * Both the slot component and the DOM fallback read this one controller, which resolves the
     * workspace browser's persisted view store through the public slot ledger
     * (`ctx.slots.entries('sidebar.workspaces')`) and keeps a single subscription. Expansion is
     * still driven with the store's declared `setGroupExpanded` action, never by simulated clicks.
     * The snapshot exposes only what a header toggle needs: is the store available, is the view
     * grouped, and is any group currently expanded.
     *
     * @param {object} ctx - client plugin context.
     * @param {Function} t - bound translator for the cleanup namespace.
     * @returns {object} controller (`getSnapshot`, `subscribe`, `ensure`, `view`, `setAllGroups`, `dispose`).
     */
    function createWorkspaceExpansionController(ctx, t) {
      const slots = ctx && ctx.slots
      const listeners = new Set()
      let view = null
      let viewHandle = null
      let viewUnsubscribe = null
      let slotsUnsubscribe = null
      let disposed = false
      let snapshot = { available: false, grouped: false, expanded: false }

      function readSnapshot() {
        if (view === null) return { available: false, grouped: false, expanded: false }
        try {
          const current = view.getSnapshot()
          const grouped = !(current && current.groupBy === 'flat')
          let expanded = false
          const expansion = current && current.groupExpansion && typeof current.groupExpansion === 'object'
            ? current.groupExpansion
            : null
          if (expansion !== null) {
            const keys = Object.keys(expansion)
            for (let i = 0; i < keys.length; i += 1) {
              if (expansion[keys[i]] === true) { expanded = true; break }
            }
          }
          return { available: true, grouped: grouped, expanded: expanded }
        } catch (error) {
          return { available: false, grouped: false, expanded: false }
        }
      }

      function publish() {
        if (disposed) return
        const next = readSnapshot()
        if (
          next.available === snapshot.available
          && next.grouped === snapshot.grouped
          && next.expanded === snapshot.expanded
        ) return
        snapshot = next
        for (const listener of Array.from(listeners)) {
          try { listener() } catch (error) { /* a broken subscriber must not break the header */ }
        }
      }

      function resolveView() {
        if (disposed) return null
        let entries = []
        try {
          entries = slots && typeof slots.entries === 'function' ? slots.entries('sidebar.workspaces') || [] : []
        } catch (error) {
          entries = []
        }
        let foundHandle = null
        let found = null
        for (let index = 0; index < entries.length; index += 1) {
          const handle = entries[index] && entries[index].store
          if (!handle || typeof handle.create !== 'function') continue
          let instance
          try {
            instance = handle.create()
          } catch (error) {
            continue
          }
          if (
            instance
            && typeof instance.getSnapshot === 'function'
            && typeof instance.subscribe === 'function'
            && instance.actions
            && typeof instance.actions.setGroupExpanded === 'function'
          ) {
            foundHandle = handle
            found = instance
            break
          }
        }
        if (found !== view || foundHandle !== viewHandle) {
          if (viewUnsubscribe !== null) {
            try { viewUnsubscribe() } catch (error) { /* ignore */ }
            viewUnsubscribe = null
          }
          view = found
          viewHandle = foundHandle
          if (view !== null) {
            try {
              viewUnsubscribe = view.subscribe(publish)
            } catch (error) {
              viewUnsubscribe = null
            }
          }
        }
        publish()
        return view
      }

      /**
       * Expand or collapse every group key the browser can hold: the ungrouped bucket, every
       * registered workspace, previously recorded expansion keys and workspace rows already drawn.
       * One call covers nested Workspace-tree groups too. The official slot path passes no options
       * and never reads the host DOM: its keys come from the workspace service and the browser's
       * own expansion record. The legacy DOM fallback opts into `includeDomKeys` to also collect
       * workspace rows it drew itself (0.7.0, P3).
       * @param {boolean} expanded - target state.
       * @param {{ includeDomKeys?: boolean }} [options] - DOM-key escape hatch for the fallback.
       */
      function setAllGroups(expanded, options) {
        const store = resolveView()
        if (store === null) return
        const includeDomKeys = !!(options && options.includeDomKeys === true)
        const keys = []
        const seen = new Set()
        const add = function (key) {
          if (typeof key === 'string' && !seen.has(key)) {
            seen.add(key)
            keys.push(key)
          }
        }
        add('')
        try {
          const service = typeof ctx.get === 'function' ? ctx.get('workspaces') : undefined
          const list = service && service.list
          const current = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null
          if (current && Array.isArray(current.items)) {
            for (const item of current.items) {
              if (item !== null && typeof item === 'object') add(item.workspaceId)
            }
          }
        } catch (error) { /* the workspace service is optional for this additive control */ }
        try {
          const current = store.getSnapshot()
          if (current && current.groupExpansion && typeof current.groupExpansion === 'object') {
            for (const key of Object.keys(current.groupExpansion)) add(key)
          }
        } catch (error) { /* ignore */ }
        try {
          if (includeDomKeys && typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
            const rows = document.querySelectorAll('[data-row-key^="workspace:"]')
            for (let index = 0; index < rows.length; index += 1) {
              const raw = rows[index].getAttribute('data-row-key')
              if (typeof raw === 'string' && raw.indexOf('workspace:') === 0) add(raw.slice('workspace:'.length))
            }
          }
        } catch (error) { /* ignore */ }
        for (const key of keys) {
          try {
            store.actions.setGroupExpanded(key, expanded)
          } catch (error) { /* one bad action must not leave the rest unset */ }
        }
      }

      function subscribe(listener) {
        if (disposed || typeof listener !== 'function') return function () { }
        listeners.add(listener)
        return function () { listeners.delete(listener) }
      }

      function ensure() {
        resolveView()
      }

      function dispose() {
        if (disposed) return
        disposed = true
        listeners.clear()
        if (viewUnsubscribe !== null) {
          try { viewUnsubscribe() } catch (error) { /* ignore */ }
          viewUnsubscribe = null
        }
        if (slotsUnsubscribe !== null) {
          try { slotsUnsubscribe() } catch (error) { /* ignore */ }
          slotsUnsubscribe = null
        }
        view = null
        viewHandle = null
      }

      if (slots && typeof slots.subscribe === 'function') {
        try {
          slotsUnsubscribe = slots.subscribe('sidebar.workspaces', function () {
            if (!disposed) resolveView()
          })
        } catch (error) {
          slotsUnsubscribe = null
        }
      }
      resolveView()

      return {
        getSnapshot: function () { return snapshot },
        subscribe: subscribe,
        ensure: ensure,
        view: resolveView,
        setAllGroups: setAllGroups,
        dispose: dispose,
      }
    }

    /** 16px list + outward/inward chevrons for the official header slot button (0.7.0, P2-7). */
    function WorkspaceHeaderActionIcon(props) {
      const kind = props && props.kind === 'collapse' ? 'collapse' : 'expand'
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('path', { d: 'M2.5 4h5.5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M2.5 8h4', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M2.5 12h5.5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        kind === 'expand'
          ? h('path', { d: 'M10.75 5.25L12.5 3.5l1.75 1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' })
          : h('path', { d: 'M10.75 3.5L12.5 5.25l1.75-1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        kind === 'expand'
          ? h('path', { d: 'M10.75 10.75L12.5 12.5l1.75-1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' })
          : h('path', { d: 'M10.75 12.5L12.5 10.75l1.75 1.75', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    /**
     * The official `sidebar.workspaces.header.action` entry (0.7.0, P2-7): one state-aware
     * expand/collapse-all button. The Host's own header supplies size, hover and focus treatment;
     * the plugin class only carries the icon geometry. The button is labelled both for assistive
     * technology and with a native title (no shared tooltip, no document.body portal).
     *
     * @param {object} props - slot props plus the injected `api` and `expansion` controller.
     */
    function WorkspaceHeaderAction(props) {
      const expansion = props && props.expansion
      const translate = typeof props.t === 'function'
        ? props.t
        : (props.api && typeof props.api.t === 'function' ? props.api.t : null)
      const snapshot = useSyncExternalStore(
        expansion ? expansion.subscribe : function () { return function () { } },
        expansion ? expansion.getSnapshot : function () { return { available: false, grouped: false, expanded: false } },
      )
      useEffect(function () {
        if (expansion && typeof expansion.ensure === 'function') expansion.ensure()
      }, [expansion])
      if (!expansion || snapshot.available !== true || snapshot.grouped !== true) return null
      const kind = snapshot.expanded === true ? 'collapse' : 'expand'
      const fallbackLabel = kind === 'expand' ? 'Expand all projects' : 'Collapse all projects'
      const label = translate
        ? translate(kind === 'expand' ? 'sidebar.expandAllProjects' : 'sidebar.collapseAllProjects')
        : fallbackLabel
      return h('button', {
        type: 'button',
        className: 'dsh-cleanup-sidebar-action dsh-cleanup-sidebar-action-' + kind,
        title: label,
        'aria-label': label,
        'data-dsh-cleanup-sidebar-action': kind === 'expand' ? 'expand-all' : 'collapse-all',
        onClick: function () { expansion.setAllGroups(kind === 'expand') },
      }, h(WorkspaceHeaderActionIcon, { kind: kind }))
    }

    /**
     * Late fallback for Hosts without the official header slot (0.7.0, P2-7). `slots.inject` only
     * calls its callback when the owning package declares the slot, so a Host that has it clears
     * this timer at boot; a Host that never declares it installs the legacy DOM control after
     * WORKSPACE_HEADER_FALLBACK_MS. A slot declaration arriving after that removes the fallback
     * again. One disposer owns the timer, the fallback and the shared expansion controller.
     *
     * @param {object} ctx - client plugin context.
     * @param {Function} t - bound translator.
     * @param {object} expansion - controller from createWorkspaceExpansionController.
     * @returns {{ markSlotRegistered: Function, installFallback: Function, dispose: Function }}
     */
    function createWorkspaceHeaderFallback(ctx, t, expansion) {
      const slots = ctx && ctx.slots
      let timer = null
      let fallbackDispose = null
      let slotRegistered = false
      let disposed = false

      function clearTimer() {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }

      function disposeFallback() {
        if (fallbackDispose === null) return
        const dispose = fallbackDispose
        fallbackDispose = null
        try { dispose() } catch (error) { /* best effort */ }
      }

      function officialSlotDeclared() {
        try {
          return !!(slots && typeof slots.spec === 'function'
            && slots.spec('sidebar.workspaces.header.action') !== undefined)
        } catch (error) {
          return false
        }
      }

      function installFallback() {
        if (disposed || slotRegistered || fallbackDispose !== null) return
        if (typeof document === 'undefined' || !document.body) return
        if (officialSlotDeclared()) return
        fallbackDispose = installWorkspaceHeaderControls(ctx, t, expansion)
      }

      function markSlotRegistered() {
        slotRegistered = true
        clearTimer()
        disposeFallback()
      }

      function dispose() {
        if (disposed) return
        disposed = true
        clearTimer()
        disposeFallback()
        if (expansion && typeof expansion.dispose === 'function') expansion.dispose()
      }

      if (typeof document !== 'undefined' && !officialSlotDeclared()) {
        timer = setTimeout(function () {
          timer = null
          if (!disposed && !slotRegistered) installFallback()
        }, WORKSPACE_HEADER_FALLBACK_MS)
      }

      return { markSlotRegistered: markSlotRegistered, installFallback: installFallback, dispose: dispose }
    }

    /**
     * Legacy DOM fallback (Hosts without the official header slot). The browser's own persisted view
     * store comes from the shared expansion controller. The button's displayed state follows the
     * rendered group rows; it carries a native `title` (never a tooltip appended to document.body)
     * and the controls are removed by the returned disposer (plugin unload or hot reload).
     *
     * @param {object} ctx - client plugin context.
     * @param {Function} t - bound translator for the cleanup namespace.
     * @param {object} expansion - shared expansion controller.
     * @returns {Function} disposer.
     */
    function installWorkspaceHeaderControls(ctx, t, expansion) {
      if (typeof document === 'undefined' || !document.body) return function () { }
      if (!expansion || typeof expansion.view !== 'function' || typeof expansion.setAllGroups !== 'function') {
        return function () { }
      }
      const Observer = typeof MutationObserver === 'function'
        ? MutationObserver
        : (typeof window !== 'undefined' && typeof window.MutationObserver === 'function'
          ? window.MutationObserver
          : null)
      if (typeof Observer !== 'function') return function () { }

      const doc = document
      const HEADER_SELECTOR = '[data-sidebar-workspace-header]'
      const ACTION_ATTR = 'data-dsh-cleanup-sidebar-action'
      const ACTIONS_ATTR = 'data-dsh-cleanup-workspace-actions'

      /** @type {Map<Element, { button: HTMLButtonElement, kind: 'expand' | 'collapse' }>} */
      const records = new Map()
      let disposed = false
      let refreshQueued = false
      let observer = null
      let localeUnsubscribe = null
      let expansionUnsubscribe = null

      function labelFor(kind) {
        try {
          const value = t(kind === 'expand' ? 'sidebar.expandAllProjects' : 'sidebar.collapseAllProjects')
          if (typeof value === 'string' && value !== '') return value
        } catch (error) { /* fall through to the literal */ }
        return kind === 'expand' ? 'Expand all projects' : 'Collapse all projects'
      }

      /** Decorative 16px list + outward/inward chevrons; `currentColor` follows the header. */
      function createIcon(kind) {
        const namespace = 'http://www.w3.org/2000/svg'
        const svg = doc.createElementNS(namespace, 'svg')
        svg.setAttribute('viewBox', '0 0 16 16')
        svg.setAttribute('width', '16')
        svg.setAttribute('height', '16')
        svg.setAttribute('fill', 'none')
        svg.setAttribute('aria-hidden', 'true')
        svg.setAttribute('focusable', 'false')
        const addPath = function (d) {
          const path = doc.createElementNS(namespace, 'path')
          path.setAttribute('d', d)
          path.setAttribute('fill', 'none')
          path.setAttribute('stroke', 'currentColor')
          path.setAttribute('stroke-width', '1.25')
          path.setAttribute('stroke-linecap', 'round')
          path.setAttribute('stroke-linejoin', 'round')
          svg.appendChild(path)
        }
        addPath('M2.5 4h5.5')
        addPath('M2.5 8h4')
        addPath('M2.5 12h5.5')
        if (kind === 'expand') {
          addPath('M10.75 5.25L12.5 3.5l1.75 1.75')
          addPath('M10.75 10.75L12.5 12.5l1.75-1.75')
        } else {
          addPath('M10.75 3.5L12.5 5.25l1.75-1.75')
          addPath('M10.75 12.5L12.5 10.75l1.75 1.75')
        }
        return svg
      }

      function isFlatView(store) {
        try {
          const snapshot = store.getSnapshot()
          return !!(snapshot && snapshot.groupBy === 'flat')
        } catch (error) {
          return false
        }
      }

      /** Paint the single toggle as its current state: expand all when none is open, else collapse all. */
      function applyButtonKind(button, kind) {
        button.className = 'dsh-cleanup-sidebar-action dsh-cleanup-sidebar-action-' + kind
        button.setAttribute(ACTION_ATTR, kind === 'expand' ? 'expand-all' : 'collapse-all')
        // Native tooltip: the plugin must not append nodes to document.body (README promise), and a
        // title is not announced twice the way aria-label + a same-text describedby would be.
        const label = labelFor(kind)
        button.setAttribute('aria-label', label)
        button.title = label
        while (button.firstChild) button.removeChild(button.firstChild)
        button.appendChild(createIcon(kind))
      }

      function createButton(kind) {
        const button = doc.createElement('button')
        button.type = 'button'
        button.addEventListener('click', function () {
          expansion.setAllGroups(button.getAttribute(ACTION_ATTR) === 'expand-all', { includeDomKeys: true })
        })
        applyButtonKind(button, kind)
        return button
      }

      function refreshLabels() {
        for (const record of records.values()) {
          if (record.button.isConnected) applyButtonKind(record.button, record.kind)
        }
      }

      function findActionContainer(header) {
        const marked = header.querySelector('[' + ACTIONS_ATTR + ']')
        if (marked !== null) return marked
        return header.querySelector('[class*="headerActions"]')
      }

      function ensureControls(container, kind) {
        const existing = records.get(container)
        if (existing !== undefined) {
          if (existing.button.parentNode === container) {
            if (existing.kind !== kind) {
              existing.kind = kind
              applyButtonKind(existing.button, kind)
            }
            return
          }
          removeControls(container)
        }
        const strays = container.querySelectorAll('[' + ACTION_ATTR + ']')
        for (let index = 0; index < strays.length; index += 1) {
          if (strays[index].parentNode === container) container.removeChild(strays[index])
        }
        const button = createButton(kind)
        container.insertBefore(button, container.firstChild)
        container.setAttribute(ACTIONS_ATTR, '')
        records.set(container, { button: button, kind: kind })
      }

      function removeControls(container) {
        const record = records.get(container)
        if (record !== undefined) {
          if (record.button.parentNode === container) container.removeChild(record.button)
          records.delete(container)
        }
        const strays = container.querySelectorAll('[' + ACTION_ATTR + ']')
        for (let index = 0; index < strays.length; index += 1) {
          if (strays[index].parentNode === container) container.removeChild(strays[index])
        }
        if (container.hasAttribute(ACTIONS_ATTR)) container.removeAttribute(ACTIONS_ATTR)
      }

      /**
       * Reconcile the header control with the current DOM and view mode. Only one toggle is
       * shown at a time: collapse-all while any workspace group is expanded, expand-all while
       * none is. The wide workspace view gets the toggle prepended to the native action cluster;
       * the flat list, the rail, or a missing live store removes it (no dead control remains).
       */
      function refresh() {
        if (disposed) return
        const store = expansion.view()
        const grouped = store !== null && !isFlatView(store)
        const kind = doc.querySelector('[data-row-key^="workspace:"][aria-expanded="true"]') !== null
          ? 'collapse'
          : 'expand'
        const headers = doc.querySelectorAll(HEADER_SELECTOR)
        const liveContainers = new Set()
        for (let index = 0; index < headers.length; index += 1) {
          const header = headers[index]
          const container = findActionContainer(header)
          if (container === null) continue
          liveContainers.add(container)
          const wide = header.querySelector('[class*="sectionLabel"]') !== null
          if (wide && grouped) ensureControls(container, kind)
          else removeControls(container)
        }
        for (const container of Array.from(records.keys())) {
          if (!liveContainers.has(container) || !container.isConnected) removeControls(container)
        }
      }

      function scheduleRefresh() {
        if (disposed || refreshQueued) return
        refreshQueued = true
        const run = function () {
          refreshQueued = false
          if (!disposed) refresh()
        }
        if (typeof queueMicrotask === 'function') queueMicrotask(run)
        else Promise.resolve().then(run)
      }

      function nodeNeedsRefresh(node) {
        if (!node || node.nodeType !== 1) return false
        if (typeof node.matches === 'function') {
          if (node.matches(HEADER_SELECTOR) || node.matches('[data-row-key^="workspace:"]')) return true
        }
        if (typeof node.querySelector === 'function') {
          return node.querySelector(HEADER_SELECTOR) !== null
            || node.querySelector('[data-row-key^="workspace:"]') !== null
        }
        return false
      }

      function onMutations(mutations) {
        if (disposed) return
        for (let index = 0; index < mutations.length; index += 1) {
          const mutation = mutations[index]
          const target = mutation.target
          const element = target && target.nodeType === 1 ? target : target && target.parentElement
          if (mutation.type === 'attributes') {
            if (element && typeof element.closest === 'function'
              && (element.closest(HEADER_SELECTOR) !== null || element.closest('[data-row-key^="workspace:"]') !== null)) {
              scheduleRefresh()
              return
            }
            continue
          }
          if (element && typeof element.closest === 'function' && element.closest(HEADER_SELECTOR)) {
            scheduleRefresh()
            return
          }
          for (const node of mutation.addedNodes) {
            if (nodeNeedsRefresh(node)) {
              scheduleRefresh()
              return
            }
          }
          for (const node of mutation.removedNodes) {
            if (nodeNeedsRefresh(node)) {
              scheduleRefresh()
              return
            }
          }
        }
      }

      observer = new Observer(onMutations)
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-expanded'],
      })
      // The shared controller owns the view-store subscription; its snapshot changes when a group
      // opens/closes, which re-evaluates the DOM-based toggle state.
      try {
        expansionUnsubscribe = expansion.subscribe(scheduleRefresh)
      } catch (error) {
        expansionUnsubscribe = null
      }
      if (ctx.locale && typeof ctx.locale.subscribe === 'function') {
        try {
          localeUnsubscribe = ctx.locale.subscribe(refreshLabels)
        } catch (error) {
          localeUnsubscribe = null
        }
      }
      refresh()

      return function disposeWorkspaceHeaderControls() {
        if (disposed) return
        disposed = true
        if (observer !== null) {
          try { observer.disconnect() } catch (error) { /* ignore */ }
          observer = null
        }
        if (expansionUnsubscribe !== null) {
          try { expansionUnsubscribe() } catch (error) { /* ignore */ }
          expansionUnsubscribe = null
        }
        if (localeUnsubscribe !== null) {
          try { localeUnsubscribe() } catch (error) { /* ignore */ }
          localeUnsubscribe = null
        }
        for (const container of Array.from(records.keys())) removeControls(container)
        records.clear()
      }
    }
    /**
     * Review-dialog controller (SPEC §9): one immutable store plus the plan/delete/defer
     * transitions, focus restore, timer and fetch aborts. `apply` owns only its lifetime.
     * @param {{ ctx: object, mutations: object, notifyMutation: Function, scheduleRestoreRefresh?: Function }} deps -
     *   wiring. `scheduleRestoreRefresh` books one follow-up session refresh after an undo restore, whose
     *   row a single-flight refresh already in flight would otherwise miss (SPEC §9).
     * @returns {object} `store` and the dialog actions.
     */
    function createDialogController(deps) {
      const ctx = deps.ctx
      const t = deps.t
      const mutations = deps.mutations
      const notifyMutation = deps.notifyMutation
      const notifyToast = deps.notifyToast
      const dialogStore = createStore(initialDialogState())
      let dialogAbort = null
      let dialogToken = 0
      /** Pending re-plan timer for coalesced selection edits (0.6.3 D). */
      let planDebounceTimer = null
      let doneTimer = null
      /**
       * Legacy self-dismiss flag for the rare zero-item/no-residue done result; a normal successful
       * delete or clear closes with a toast before entering done (0.7.0).
       */
      let doneAutoClose = false
      /** Undo walk (0.6.3): one restore request at a time, superseded by close/dispose. */
      let undoAbort = null
      let undoToken = 0
      /**
       * Token of the restore walk the user asked to cancel (0.6.5). Kept separate from `undoToken`
       * so a cancel finishes the walk and records its partial outcome, while a close/dispose
       * supersedes it and discards the result entirely.
       */
      let undoCancelToken = null
      let returnFocus = null
      // 0.6.0 "Open in file manager": the Host resolves the directory from the id itself, so the
      // client only ever sends `{ kind, id }`. The request owns its own abort handle; failures are
      // reported through the context-menu toast because a review result must never be replaced by
      // an open error.
      let openAbort = null
      function abortOpenFetch() {
        if (openAbort !== null) {
          try { openAbort.abort() } catch (error) { /* ignore */ }
          openAbort = null
        }
      }

      function clearDoneTimer() {
        if (doneTimer !== null) {
          clearTimeout(doneTimer)
          doneTimer = null
        }
      }

      /**
       * (Re)arm the legacy dwell for the zero-item/no-residue fallback. A result with failures,
       * skipped/excluded rows or a queued deletion never dismisses itself (SPEC §9).
       */
      function scheduleDoneTimer() {
        clearDoneTimer()
        if (doneAutoClose !== true) return
        if (dialogStore.getSnapshot().keepSummary === true) return
        doneTimer = setTimeout(function () {
          doneTimer = null
          if (dialogStore.getSnapshot().phase === 'done') closeDialog()
        }, DONE_VISIBLE_MS)
      }

      /** Hover/focus inside the result pauses the auto-dismiss so a summary can be read. */
      function pauseDoneDismiss() {
        clearDoneTimer()
      }

      /** Leaving the result re-arms the dwell, unless the result is no longer auto-dismissable. */
      function resumeDoneDismiss() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done') return
        if (state.undoResult !== null || state.undoBusy === true) return
        if (doneTimer !== null) return
        scheduleDoneTimer()
      }

      function abortUndoFetch() {
        undoToken += 1
        if (undoAbort !== null) {
          try { undoAbort.abort() } catch (error) { /* ignore */ }
          undoAbort = null
        }
      }

      function abortDialogFetch() {
        dialogToken += 1
        if (dialogAbort !== null) {
          try { dialogAbort.abort() } catch (error) { /* ignore */ }
          dialogAbort = null
        }
      }

      function beginDialogFetch() {
        abortDialogFetch()
        const controller = new AbortController()
        dialogAbort = controller
        return { controller: controller, token: dialogToken }
      }

      function settleDialogFetch(handle) {
        if (handle.token !== dialogToken) return false
        if (dialogAbort === handle.controller) dialogAbort = null
        return true
      }

      /** Drop a queued (not yet sent) re-plan; every teardown/open path calls this. */
      function clearPlanDebounce() {
        if (planDebounceTimer !== null) {
          clearTimeout(planDebounceTimer)
          planDebounceTimer = null
        }
      }

      /**
       * Coalesce rapid review-selection edits into one plan request (SPEC §9, 0.6.3 D).
       *
       * The checkbox/selection UI updates immediately; the in-flight plan is cancelled at once (its
       * response is dropped by the token) and a fresh plan is sent once the edits stop for
       * `PLAN_DEBOUNCE_MS`. While the review no longer matches its plan the destructive controls
       * stay disabled, but the selection controls remain interactive.
       */
      function scheduleReviewPlan() {
        clearPlanDebounce()
        abortDialogFetch()
        if (dialogStore.getSnapshot().phase === 'review') {
          dialogStore.setState({ refreshing: true, typedReset: false, permAck: false })
        }
        planDebounceTimer = setTimeout(function () {
          planDebounceTimer = null
          startPlan()
        }, PLAN_DEBOUNCE_MS)
      }


      /** The checked subset of the reviewed targets. An empty selection means "nothing to plan". */
      function plannedTargets(state) {
        const selected = {}
        for (let i = 0; i < state.selection.length; i += 1) selected[state.selection[i]] = true
        return state.targets.filter(function (target) { return selected[targetKey(target)] === true })
      }

      /** Every known tree-node id of this review (SPEC §9 family tree). */
      function knownNodeIds(state) {
        const nodes = state && state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        return Object.keys(nodes)
      }

      /** Is one known node selected? The `includeDescendants` switch means "all nodes selected". */
      function nodeIsSelected(state, nodeId) {
        if (state.includeDescendants === true) return true
        if (!Array.isArray(state.nodeSelection)) return false
        return state.nodeSelection.indexOf(nodeId) !== -1
      }

      /** Ids of the checked reviewed Session rows; a tree node is only plannable under one. */
      function checkedRootSessionIds(state) {
        const roots = Object.create(null)
        const planned = plannedTargets(state)
        for (let i = 0; i < planned.length; i += 1) {
          const target = planned[i]
          if (target && target.kind === 'session' && typeof target.id === 'string') roots[target.id] = true
        }
        return roots
      }

      /** Is the reviewed Session row that owns this tree node still checked? */
      function nodeRootChecked(state, nodeId) {
        const nodes = state && state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        const node = nodes[nodeId]
        if (!node || typeof node.rootId !== 'string') return false
        return checkedRootSessionIds(state)[node.rootId] === true
      }

      /**
       * Explicit node ids for a plan body (SPEC §9): when the descendant switch is off, the checked
       * nodes under a checked root row are named targets, so the Host plans exactly the selected
       * logs. A node whose root row was un-checked is never named.
       */
      function explicitNodeTargets(state) {
        if (state.includeDescendants === true) return []
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        const roots = checkedRootSessionIds(state)
        const ids = Array.isArray(state.nodeSelection) ? state.nodeSelection : []
        const targets = []
        const seen = Object.create(null)
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i]
          if (typeof id !== 'string' || id === '' || seen[id] === true) continue
          const node = nodes[id]
          if (node === undefined) continue
          if (typeof node.rootId !== 'string' || roots[node.rootId] !== true) continue
          seen[id] = true
          targets.push({ kind: 'session', id: id })
        }
        return targets
      }

      /**
       * Explicit node targets whose parent chain reaches one of the given (checked) root targets.
       * Used by the plan body and by the workspace-clear batch trim (SPEC §9).
       */
      function explicitNodeTargetsForRoots(state, roots) {
        if (state.includeDescendants === true) return []
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        if (Object.keys(nodes).length === 0) return []
        const rootSet = Object.create(null)
        const rootList = Array.isArray(roots) ? roots : []
        for (let i = 0; i < rootList.length; i += 1) {
          const target = rootList[i]
          if (!target || target.kind !== 'session' || typeof target.id !== 'string') continue
          if (state.selection.indexOf(targetKey(target)) !== -1) rootSet[target.id] = true
        }
        const excluded = state.clear && state.clear.excluded && typeof state.clear.excluded === 'object'
          ? state.clear.excluded
          : null
        const targets = []
        const ids = Array.isArray(state.nodeSelection) ? state.nodeSelection : []
        for (let i = 0; i < ids.length; i += 1) {
          const nodeId = ids[i]
          if (typeof nodeId !== 'string' || nodes[nodeId] === undefined) continue
          if (excluded !== null && excluded['session:' + nodeId] === true) continue
          let cursor = nodes[nodeId]
          let reachable = false
          const seen = Object.create(null)
          while (cursor && typeof cursor === 'object') {
            const parentId = typeof cursor.parentSessionId === 'string' ? cursor.parentSessionId : ''
            if (parentId === '') break
            if (rootSet[parentId] === true) { reachable = true; break }
            if (seen[parentId] === true) break
            seen[parentId] = true
            cursor = nodes[parentId]
          }
          if (reachable) targets.push({ kind: 'session', id: nodeId })
        }
        return targets
      }

      /**
       * Merge the plan's Session items into the dialog's known-node set (SPEC §9): a node keeps
       * the nearest reviewed Session as its `rootId`, so the tree can still render a node after the
       * user un-checks it and the Host stops planning it.
       */
      function mergeKnownNodes(previous, plan, targets) {
        const next = {}
        if (previous && typeof previous === 'object') {
          const previousIds = Object.keys(previous)
          for (let i = 0; i < previousIds.length; i += 1) next[previousIds[i]] = previous[previousIds[i]]
        }
        if (!plan || !Array.isArray(plan.items)) return next
        const reviewed = Object.create(null)
        for (let i = 0; i < targets.length; i += 1) {
          if (targets[i] && targets[i].kind === 'session' && typeof targets[i].id === 'string') reviewed[targets[i].id] = true
        }
        const items = plan.items.filter(function (item) { return item && item.kind === 'session' && typeof item.id === 'string' })
        const itemById = Object.create(null)
        for (let i = 0; i < items.length; i += 1) itemById[items[i].id] = items[i]
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (reviewed[item.id] === true) continue
          let rootId = null
          let cursor = item
          const seen = Object.create(null)
          while (cursor) {
            const parentId = typeof cursor.parentSessionId === 'string' ? cursor.parentSessionId : ''
            if (parentId === '') break
            if (reviewed[parentId] === true) { rootId = parentId; break }
            const priorParent = next[parentId]
            if (priorParent && typeof priorParent.rootId === 'string') { rootId = priorParent.rootId; break }
            const parentItem = itemById[parentId]
            if (!parentItem || seen[parentId] === true) break
            seen[parentId] = true
            cursor = parentItem
          }
          const prior = next[item.id]
          if (rootId === null && prior && typeof prior.rootId === 'string') rootId = prior.rootId
          if (rootId === null) continue
          next[item.id] = {
            id: item.id,
            rootId: rootId,
            parentSessionId: typeof item.parentSessionId === 'string' && item.parentSessionId !== ''
              ? item.parentSessionId
              : (prior && typeof prior.parentSessionId === 'string' ? prior.parentSessionId : ''),
            isDescendant: item.isDescendant === true || (prior && prior.isDescendant === true),
            title: typeof item.title === 'string' && item.title !== '' ? item.title : (prior ? prior.title : null),
            bytes: typeof item.bytes === 'number' && isFinite(item.bytes) ? item.bytes : (prior ? prior.bytes : 0),
            files: typeof item.files === 'number' && isFinite(item.files) ? item.files : (prior ? prior.files : 0),
            dirs: typeof item.dirs === 'number' && isFinite(item.dirs) ? item.dirs : (prior ? prior.dirs : 0),
            truncated: item.truncated === true || (prior && prior.truncated === true),
            path: typeof item.path === 'string' ? item.path : (prior && prior.path ? prior.path : ''),
          }
        }
        return next
      }

      /**
       * True when the plan brings back a reviewed row or a known tree node the user un-checked.
       * The Host expands every checked Session into its subagent closure, and a workspace target
       * sweeps the Sessions inside its folder, so either can smuggle an explicitly removed target
       * back in. The checkbox is authoritative: the first fallback drops descendant expansion, and
       * a plan that still leaks is refused instead of deleting an un-checked target (SPEC §9).
       */
      function planLeaksUncheckedTargets(plan, state) {
        const checked = {}
        for (let i = 0; i < state.selection.length; i += 1) checked[state.selection[i]] = true
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        const items = plan && Array.isArray(plan.items) ? plan.items : []
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (!item || item.kind !== 'session' || typeof item.id !== 'string') continue
          const key = 'session:' + item.id
          if (checked[key] === true) continue
          // A named node is only allowed when the tree selection says it is checked AND the
          // reviewed Session row that owns it is still checked (SPEC §9).
          if (nodes[item.id] !== undefined) {
            if (nodeIsSelected(state, item.id) === true && nodeRootChecked(state, item.id) === true) continue
            return true
          }
          for (let j = 0; j < state.targets.length; j += 1) {
            if (targetKey(state.targets[j]) === key) return true
          }
        }
        return false
      }

      /** Count workspace targets in the checked subset. */
      function plannedWorkspaceTargets(planned) {
        let count = 0
        for (let i = 0; i < planned.length; i += 1) {
          if (planned[i] && planned[i].kind === 'workspace') count += 1
        }
        return count
      }

      /**
       * Fit a workspace-clear batch under the Host's 64-target cap (SPEC §9): keep the longest
       * prefix of checked rows whose rows + explicit node targets fit, and report the dropped
       * tail so the caller can keep it queued for the next batch.
       * @returns {{ rows: object[], nodeTargets: object[], dropped: object[] } | null} null when
       *   even one root cannot fit.
       */
      function fitClearBatchTargets(state, rows, includeDescendants) {
        const list = Array.isArray(rows) ? rows : []
        let keep = Math.min(list.length, MAX_PLAN_TARGETS)
        while (keep >= 1) {
          const prefix = list.slice(0, keep)
          const nodeTargets = includeDescendants === true ? [] : explicitNodeTargetsForRoots(state, prefix)
          if (prefix.length + nodeTargets.length <= MAX_PLAN_TARGETS) {
            return { rows: prefix, nodeTargets: nodeTargets, dropped: list.slice(keep) }
          }
          keep -= 1
        }
        if (list.length === 0) return { rows: [], nodeTargets: [], dropped: [] }
        return null
      }

      /** Push a trimmed clear batch's dropped rows to the front of the remaining queue (deduped). */
      function queueDroppedClearTargets(clear, dropped) {
        if (clear === null || clear === undefined) return clear
        const excluded = clear.excluded && typeof clear.excluded === 'object' ? clear.excluded : {}
        const existing = Array.isArray(clear.queued) ? clear.queued : []
        const seen = Object.create(null)
        const queued = []
        const tail = Array.isArray(dropped) ? dropped : []
        for (let i = 0; i < tail.length; i += 1) {
          const target = tail[i]
          if (!target || typeof target.id !== 'string' || target.id === '') continue
          const key = targetKey(target)
          // Never re-add a row the user excluded, and never duplicate a queued row.
          if (excluded[key] === true || seen[key] === true) continue
          seen[key] = true
          const queuedTarget = { kind: 'session', id: target.id }
          if (typeof target.cwd === 'string' && target.cwd !== '') queuedTarget.cwd = target.cwd
          queued.push(queuedTarget)
        }
        for (let i = 0; i < existing.length; i += 1) {
          const target = existing[i]
          if (!target) continue
          const key = targetKey(target)
          if (seen[key] === true) continue
          seen[key] = true
          queued.push(target)
        }
        return Object.assign({}, clear, { queued: queued })
      }

      /** Fail locally before the wire: the Host would refuse a plan naming more than 64 targets. */
      function failPlanTooManyTargets() {
        dialogStore.setState({
          phase: 'failed',
          refreshing: false,
          failureStage: 'plan',
          error: { code: 'TOO_MANY_TARGETS' },
        })
      }

      /**
       * Self-rescue for a review that failed with `TOO_MANY_TARGETS` (SPEC §9): keep the first
       * `MAX_PLAN_TARGETS` planned rows/nodes (the same order the plan body would name them) and
       * re-plan. The reviewed rows all stay on screen, so the user can still un-check more.
       */
      function trimToPlanLimit() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'failed') return
        // A clear trims its own batches; rewriting the selection here would desync its queue.
        if (state.clear !== null) return
        if (!state.error || state.error.code !== 'TOO_MANY_TARGETS') return
        const rows = plannedTargets(state)
        const nodes = explicitNodeTargets(state)
        const keptRows = []
        const keptNodes = []
        let budget = MAX_PLAN_TARGETS
        for (let i = 0; i < rows.length && budget > 0; i += 1) {
          keptRows.push(rows[i])
          budget -= 1
        }
        for (let i = 0; i < nodes.length && budget > 0; i += 1) {
          keptNodes.push(nodes[i])
          budget -= 1
        }
        dialogStore.setState({
          selection: keptRows.map(targetKey),
          nodeSelection: keptNodes.map(function (node) { return node.id }),
          plan: null,
          force: false,
          permAck: false,
          error: null,
          failureStage: null,
          refreshing: false,
        })
        startPlan()
      }

      function startPlan() {
        clearPlanDebounce()
        let state = dialogStore.getSnapshot()
        if (state.phase === 'idle' || state.targets.length === 0) return
        const planned = plannedTargets(state)
        if (planned.length === 0) {
          // Every row is un-checked: drop the stale plan so the review renders the empty selection
          // (with its "select at least one" hint) instead of numbers for targets the user removed.
          dialogStore.setState({
            plan: null,
            refreshing: false,
            error: null,
            failureStage: null,
            // Keep the typed name: the expected name is not known until the next plan returns, and a
            // re-check of the same targets must not make the user retype it.
            typedReset: false,
          })
          return
        }
        if (state.mode === 'permanent' && plannedWorkspaceTargets(planned) > 1) {
          // The Host refuses a permanent plan over several directories. The selection can grow after
          // the user narrowed it, so re-validate the real planned set here and fall back to trash
          // with an explanation instead of sending a plan that can only fail (SPEC §9).
          dialogStore.setState({ mode: 'trash', typed: '', modeNotice: true, modeNoticeReason: 'workspace-multiple' })
          startPlan()
          return
        }
        // SPEC §9: with the descendant switch off the checked nodes are named explicitly, so the
        // Host plans exactly the selected logs; with it on the family is planned through
        // `includeDescendants: true` and only the reviewed rows are targets. Both forms must fit
        // the Host's 64-target plan cap (`MAX_PLAN_TARGETS`, SPEC §4.3); a workspace clear trims
        // its batch instead of failing, keeping the overflow queued for the next round.
        let planRows = planned
        let explicit = explicitNodeTargets(state)
        if (state.clear !== null) {
          const fit = fitClearBatchTargets(state, planned, state.includeDescendants === true)
          if (fit === null) {
            failPlanTooManyTargets()
            return
          }
          if (fit.dropped.length > 0) {
            dialogStore.setState({
              targets: fit.rows,
              selection: fit.rows.map(targetKey),
              clear: queueDroppedClearTargets(state.clear, fit.dropped),
              plan: null,
              refreshing: false,
            })
            state = dialogStore.getSnapshot()
          }
          planRows = fit.rows
          explicit = fit.nodeTargets
        }
        if (planRows.length + explicit.length > MAX_PLAN_TARGETS) {
          failPlanTooManyTargets()
          return
        }
        const hasPlan = state.plan !== null && state.plan !== undefined
        // Re-checking a row after emptying the selection must not drop back to the planning skeleton:
        // the reviewed rows stay on screen while the new plan loads (SPEC §9).
        const keepReview = hasPlan || state.phase === 'review'
        const handle = beginDialogFetch()
        dialogStore.setState({
          phase: keepReview ? 'review' : 'planning',
          refreshing: keepReview,
          error: null,
          failureStage: null,
          permAck: false,
        })
        const planTargets = planRows.map(function (target) { return { kind: target.kind, id: target.id } })
        for (let i = 0; i < explicit.length; i += 1) planTargets.push(explicit[i])
        const body = {
          targets: planTargets,
          mode: state.mode,
          includeSessions: state.includeSessions === true,
          includeDescendants: state.includeDescendants === true,
          ...(state.force === true ? { force: true } : {}),
        }
        request(ROUTE.plan, body, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: { transport: envelope.transport } })
            return
          }
          if (envelope.ok !== true) {
            const apiError = toApiError(envelope)
            if (apiError.code === 'PERMANENT_DISABLED' && state.mode === 'permanent') {
              // Session reviews default to permanent mode; a Host/cleanup setting may still
              // disallow it. Fall back to trash with an explicit notice and re-plan once.
              dialogStore.setState({
                mode: 'trash',
                typed: '',
                modeNotice: true,
                modeNoticeReason: 'permanent-disabled',
              })
              startPlan()
              return
            }
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: apiError })
            return
          }
          const plan = envelope.plan
          if (!isPlan(plan)) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: { transport: 'badResponse' } })
            return
          }
          if (planLeaksUncheckedTargets(plan, state)) {
            if (state.includeDescendants === true) {
              // Drop descendant expansion and plan again: the un-checked row must stay on disk.
              dialogStore.setState({ includeDescendants: false, descendantsAutoOff: true })
              startPlan()
              return
            }
            // Even without descendants the Host's plan still contains a target the user removed
            // (for example a folder sweep). Refuse to delete it: fail closed instead of ignoring the
            // checkbox (SPEC §9).
            dialogStore.setState({
              phase: 'failed',
              refreshing: false,
              failureStage: 'plan',
              error: { code: 'UNCHECKED_TARGET_LEAK' },
            })
            return
          }
          // 0.6.3 D: the typed folder name survives a re-plan while the expected name is the same;
          // when the plan now asks for a different one (or none), clearing it is explained.
          const current = dialogStore.getSnapshot()
          const previousConfirmation = current.plan && isTypedConfirmation(current.plan.confirmation)
            ? String(current.plan.confirmation.expected)
            : null
          const nextConfirmation = isTypedConfirmation(plan.confirmation)
            ? String(plan.confirmation.expected)
            : null
          const keepTyped = previousConfirmation !== null
            && nextConfirmation !== null
            && previousConfirmation === nextConfirmation
          const currentTyped = typeof current.typed === 'string' ? current.typed : ''
          dialogStore.setState({
            phase: 'review',
            refreshing: false,
            failureStage: null,
            error: null,
            plan: plan,
            mode: plan.mode === 'permanent' ? 'permanent' : 'trash',
            permAck: false,
            typed: keepTyped ? currentTyped : '',
            typedReset: keepTyped !== true && currentTyped !== '',
            knownNodes: mergeKnownNodes(state.knownNodes, plan, state.targets),
          })
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'plan', error: { transport: 'network' } })
        })
      }

      function openDialog(rawTargets, options) {
        const targets = normalizeTargets(rawTargets)
        if (targets.length === 0) return
        // A workspace clear owns the dialog until it settles, and no review may replace one whose
        // delete/queue request is on the wire: closing it would abort the request and drop its result
        // (SPEC §9).
        const current = dialogStore.getSnapshot()
        if (current.clear !== null && current.phase !== 'idle' && current.phase !== 'done') return
        if (current.phase === 'deleting' || current.phase === 'deferring') return
        const surface = options && options.surface === 'settings' ? 'settings' : 'overlay'
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const activeIsBody = typeof document !== 'undefined' && active === document.body
        returnFocus = active && !activeIsBody && typeof active.focus === 'function' ? active : null
        clearDoneTimer()
        clearPlanDebounce()
        abortDialogFetch()
        abortUndoFetch()
        // A re-review of failed items keeps the user's mode but narrows the scope: only the named
        // targets are planned, so a workspace failure cannot sweep its Session history back in and a
        // Session failure cannot expand into its subagent family (0.6.5).
        const restored = {}
        if (options && (options.mode === 'trash' || options.mode === 'permanent')) restored.mode = options.mode
        else if (targets.every(function (target) { return target.kind === 'session' })) restored.mode = 'permanent'
        if (options && typeof options.includeSessions === 'boolean') restored.includeSessions = options.includeSessions
        if (options && typeof options.includeDescendants === 'boolean') restored.includeDescendants = options.includeDescendants
        dialogStore.setState(Object.assign(initialDialogState(), {
          phase: 'planning',
          targets: targets,
          surface: surface,
          selection: targets.map(targetKey),
          capabilities: {
            openPath: !!(deps.capabilities && deps.capabilities.openPath === true),
            // Needed to decide whether a `cacheDropped: false` result is a real leftover record or
            // just a Host without a projection-cache storage domain (0.7.0, P3).
            projectionCache: !!(deps.capabilities && deps.capabilities.projectionCache === true),
          },
        }, restored))
        startPlan()
      }

      // ------------------------------------------------ workspace session clear

      /** Fresh bookkeeping for one "清空工作区会话…" run (SPEC §7 item 5). */
      function initialClearState(workspace) {
        return {
          workspaceId: workspace.id,
          title: typeof workspace.title === 'string' ? workspace.title : '',
          /** Session logs matched by the pre-flight; the Host `total` counts before `limit`. */
          total: 0,
          deletable: 0,
          skipped: 0,
          /** `kind:id` keys already counted in `skipped`; a refilled page may repeat them. */
          skippedKeys: {},
          /** `UNKNOWN_SESSION` queue rebuilds already attempted for this clear. */
          resyncs: 0,
          /** `kind:id` keys the user un-checked; they must never reappear in a later batch. */
          excluded: {},
          /** Targets waiting for their own batch; the batch in flight lives in `targets`. */
          queued: [],
          /** The last candidates page was cut by the Host limit, so drain it and refill. */
          truncated: false,
          rounds: 0,
          batches: 0,
          done: { count: 0, trashed: 0, deleted: 0, bytes: 0, failed: 0, cachePending: 0 },
          // 0.6.5: one growing restore journal for the whole walk, so a multi-batch clear can still
          // undo every moved log from its final summary.
          restore: emptyRestoreJournal(),
          stop: null,
          /** The user asked to stop after the batch on the wire (0.6.3 E). */
          stopRequested: false,
        }
      }

      /**
       * One candidates page → deletable Session targets. `deletable: false` rows (live or running
       * in this app run) are counted instead of queued: a plan holding them could never execute.
       */
      function clearTargetsFrom(rows, excluded) {
        const targets = []
        const skippedTargets = []
        let skipped = 0
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]
          if (!row || typeof row.id !== 'string' || row.id === '') continue
          const target = { kind: 'session', id: row.id }
          if (typeof row.cwd === 'string' && row.cwd !== '') target.cwd = row.cwd
          if (row.deletable !== true) {
            skipped += 1
            skippedTargets.push(target)
            continue
          }
          // A row the user un-checked earlier must never be swept up by a later page.
          if (excluded && excluded[targetKey(target)] === true) continue
          targets.push(target)
        }
        return { targets: targets, skipped: skipped, skippedTargets: skippedTargets }
      }

      /**
       * Fold one candidates page's in-use rows into the clear's running count without double
       * counting: the same live Session reappears on every refilled page until the app restarts
       * (SPEC §9).
       * @param {object} clear - current clear bookkeeping.
       * @param {object[]} skippedTargets - rows this page reported as not deletable.
       * @returns {{ skipped: number, skippedKeys: Record<string, boolean>, added: number }}
       */
      function absorbSkipped(clear, skippedTargets) {
        const keys = Object.assign({}, clear && clear.skippedKeys && typeof clear.skippedKeys === 'object' ? clear.skippedKeys : {})
        let added = 0
        for (let i = 0; i < skippedTargets.length; i += 1) {
          const key = targetKey(skippedTargets[i])
          if (keys[key] === true) continue
          keys[key] = true
          added += 1
        }
        const previous = typeof clear?.skipped === 'number' ? clear.skipped : 0
        return { skipped: previous + added, skippedKeys: keys, added: added }
      }

      /**
       * True when every skipped row waits only on this app run (an open or running Session). Those
       * rows cannot be deleted now but can be queued for the next start, so the clear offers that
       * route instead of a dead end.
       */
      function skippedRowsWaitForRestart(rows) {
        let seen = 0
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]
          if (!row || row.deletable === true) continue
          seen += 1
          const codes = Array.isArray(row.blockerCodes) ? row.blockerCodes : []
          if (codes.length === 0) return false
          for (let j = 0; j < codes.length; j += 1) {
            if (DEFERRABLE_BLOCKER_CODES[codes[j]] !== true) return false
          }
        }
        return seen > 0
      }

      /**
       * One clear page. `sort: 'deletable'` keeps blocked rows (live/running/unreadable) behind the
       * deletable ones, so the first plan-sized batch is never filled with rows that cannot run.
       * `sortOverride` exists only for the one retry an older Host needs.
       */
      function clearCandidatesBody(clear, sortOverride) {
        return {
          // Only Session logs: the folder and its registration are untouched.
          filters: { workspaceId: clear.workspaceId, requireDeletable: false },
          sort: sortOverride === 'oldest' ? 'oldest' : 'deletable',
          limit: CLEAR_CANDIDATE_LIMIT,
        }
      }

      /**
       * Ask for one clear page, retrying once with the pre-0.6.5 `oldest` sort when an older Host
       * rejects the sort it does not know. Every other failure is returned untouched so the
       * existing error paths still see it.
       */
      function requestClearCandidates(clear, signal) {
        return request(ROUTE.candidates, clearCandidatesBody(clear), signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!envelope || envelope.transport || envelope.ok === true) return envelope
          const error = toApiError(envelope)
          const field = error.details && typeof error.details.field === 'string' ? error.details.field : ''
          if (error.code !== 'BAD_REQUEST' || field !== 'sort') return envelope
          return request(ROUTE.candidates, clearCandidatesBody(clear, 'oldest'), signal, PLAN_TIMEOUT_MS)
        })
      }

      /**
       * Context-menu entry "清空工作区会话…": pre-flight the workspace, then open the ordinary
       * review on its first batch. The dialog always opens (an empty or failed pre-flight is shown
       * inside it); the resolved `{ ok, empty?, total? }` only lets the caller answer a malformed
       * menu target with a toast.
       */
      function openWorkspaceClear(workspace, options) {
        const workspaceId = workspace && typeof workspace.id === 'string' ? workspace.id : ''
        if (workspaceId === '') return Promise.resolve({ ok: false, reason: 'badTarget' })
        // The settings page hosts its own copy of the dialog; opening the clear from there must use
        // that surface or the overlay copy would render behind the settings sheet.
        const surface = options && options.surface === 'settings' ? 'settings' : 'overlay'
        // A clear already in progress owns the dialog (its folded totals and queue would be lost if a
        // second context-menu action reset the store mid-walk).
        const running = dialogStore.getSnapshot()
        if (running.clear !== null && running.phase !== 'idle') return Promise.resolve({ ok: false, reason: 'busy' })
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const activeIsBody = typeof document !== 'undefined' && active === document.body
        returnFocus = active && !activeIsBody && typeof active.focus === 'function' ? active : null
        clearDoneTimer()
        clearPlanDebounce()
        abortDialogFetch()
        abortUndoFetch()
        const clear = initialClearState({ id: workspaceId, title: workspace.title })
        dialogStore.setState(Object.assign(initialDialogState(), {
          phase: 'planning',
          surface: surface,
          clear: clear,
        }))
        return runClearPreflight()
      }

      /**
       * Resolve the workspace's Session logs into the first batch. Nothing here closes the dialog:
       * a workspace that cannot be cleared, or a failed pre-flight, keeps the window and its review
       * so the reason is readable and retryable (SPEC §9).
       */
      function runClearPreflight() {
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return Promise.resolve({ ok: false, reason: 'badState' })
        const handle = beginDialogFetch()
        return requestClearCandidates(clear, handle.controller.signal).then(function (envelope) {
          if (!settleDialogFetch(handle)) return { ok: false, reason: 'superseded' }
          if (envelope.transport) {
            failDelete('plan', { transport: envelope.transport })
            return { ok: false, reason: envelope.transport }
          }
          if (envelope.ok !== true) {
            failDelete('plan', toApiError(envelope))
            return { ok: false, reason: 'api', error: toApiError(envelope) }
          }
          if (!Array.isArray(envelope.candidates)) {
            failDelete('plan', { transport: 'badResponse' })
            return { ok: false, reason: 'badResponse' }
          }
          const picked = clearTargetsFrom(envelope.candidates, clear.excluded)
          const total = typeof envelope.total === 'number' && envelope.total >= 0 ? envelope.total : envelope.candidates.length
          const absorbed = absorbSkipped(clear, picked.skippedTargets)
          if (picked.targets.length === 0) {
            if (picked.skippedTargets.length > 0 && skippedRowsWaitForRestart(envelope.candidates)) {
              // Every log waits only on this app run: show them with their blockers and offer the
              // "runs after this app exits" route instead of a dead end.
              const batch = picked.skippedTargets.slice(0, CLEAR_BATCH_TARGETS)
              dialogStore.setState({
                clear: Object.assign({}, dialogStore.getSnapshot().clear, {
                  total: total,
                  deletable: 0,
                  skipped: absorbed.skipped,
                  skippedKeys: absorbed.skippedKeys,
                  queued: picked.skippedTargets.slice(CLEAR_BATCH_TARGETS),
                  truncated: false,
                }),
                targets: batch,
                selection: batch.map(targetKey),
              })
              startPlan()
              return { ok: true, empty: false, total: total, deferredRoute: true }
            }
            // Nothing can be cleared now (no logs, or blockers a restart would not clear): say so
            // in the dialog instead of a toast that vanishes with the reason still unknown.
            dialogStore.setState({
              phase: 'done',
              refreshing: false,
              failureStage: null,
              error: null,
              result: null,
              clear: Object.assign({}, dialogStore.getSnapshot().clear, {
                total: total,
                deletable: 0,
                skipped: absorbed.skipped,
                skippedKeys: absorbed.skippedKeys,
                stop: { code: 'empty', remaining: total },
              }),
            })
            return { ok: true, empty: true, total: total, skipped: absorbed.skipped }
          }
          const current = dialogStore.getSnapshot()
          dialogStore.setState({
            clear: Object.assign({}, current.clear, {
              total: total,
              deletable: picked.targets.length,
              skipped: absorbed.skipped,
              skippedKeys: absorbed.skippedKeys,
              queued: picked.targets.slice(CLEAR_BATCH_TARGETS),
              truncated: envelope.truncated === true,
            }),
            targets: picked.targets.slice(0, CLEAR_BATCH_TARGETS),
            selection: picked.targets.slice(0, CLEAR_BATCH_TARGETS).map(targetKey),
          })
          startPlan()
          return { ok: true, empty: false, total: total }
        }).catch(function (error) {
          if (isAbortError(error)) return { ok: false, reason: 'superseded' }
          if (!settleDialogFetch(handle)) return { ok: false, reason: 'superseded' }
          failDelete('plan', { transport: 'network' })
          return { ok: false, reason: 'network' }
        })
      }

      /**
       * Retry the pre-flight of a clear that failed before any batch existed. The surface the
       * dialog was opened on (settings sheet or shell overlay) must survive the retry: switching
       * to `overlay` from the settings page hides the dialog behind the sheet (0.7.0, P2-2).
       */
      function reopenClearPreflight(clear, surface) {
        const current = dialogStore.getSnapshot()
        const nextSurface = surface === 'settings' || surface === 'overlay'
          ? surface
          : (current.surface === 'settings' ? 'settings' : 'overlay')
        dialogStore.setState(Object.assign(initialDialogState(), {
          phase: 'planning',
          surface: nextSurface,
          clear: initialClearState({ id: clear.workspaceId, title: clear.title }),
        }))
        void runClearPreflight()
      }

      /** Stable host element that outlives the settings panel the dialog was opened from. */
      function stableFocusFallback() {
        if (typeof document === 'undefined') return null
        const selectors = [
          // 0.7.0 (P2-10): plugin-owned stable controls first. After a successful delete the opener
          // row is usually gone, so focus lands on the selected page tab (or the page heading)
          // rather than a host selector that does not exist in the current shell.
          '.dsh-cleanup-tab[aria-selected="true"]',
          '.dsh-cleanup-page-title',
          // Overlay discoveries after a successful delete have no settings page to fall back to;
          // the plugin's sidebar toggle and the legacy header stay connected, so prefer them over
          // the host selectors that often do not exist in the current shell (0.7.0, P3).
          '.dsh-cleanup-sidebar-action',
          '[data-sidebar-workspace-header] button',
          '[data-sidebar-workspace-header]',
          '[data-dsh-settings-trigger]',
          '[data-testid="settings-trigger"]',
          '[data-settings-trigger]',
          '[role="main"]',
          '[data-dsh-app-frame]',
          '#root',
        ]
        for (let i = 0; i < selectors.length; i += 1) {
          let candidate = null
          try { candidate = document.querySelector(selectors[i]) } catch (error) { candidate = null }
          if (!candidate || candidate === document.body) continue
          return candidate
        }
        return null
      }

      function focusWithoutScroll(element) {
        if (!element || typeof element.focus !== 'function') return false
        if (element.isConnected === false) return false
        try { element.focus({ preventScroll: true }) } catch (error) {
          try { element.focus() } catch (ignored) { return false }
        }
        return typeof document !== 'undefined' && document.activeElement === element
      }

      /**
       * Focus-restore fallback: the element that opened the dialog often lives in
       * the settings section, which the host unmounts before the dialog appears.
       * Focus must not silently fall to <body> in that case, so fall back to a
       * stable host control (sidebar settings trigger or app frame), made
       * programmatically focusable for that one call and restored right after.
       */
      function focusStableFallback() {
        const fallback = stableFocusFallback()
        if (!fallback) return false
        if (focusWithoutScroll(fallback)) return true
        const alreadyProgrammatic = fallback.getAttribute('tabindex') === '-1'
        if (!alreadyProgrammatic) fallback.setAttribute('tabindex', '-1')
        const focused = focusWithoutScroll(fallback)
        if (focused && !alreadyProgrammatic) {
          fallback.addEventListener('blur', function () {
            if (fallback.getAttribute('tabindex') === '-1') fallback.removeAttribute('tabindex')
          }, { once: true })
        }
        return focused
      }

      function restoreFocus() {
        const target = returnFocus
        returnFocus = null
        if (target && focusWithoutScroll(target)) return
        focusStableFallback()
      }

      function closeDialog() {
        clearDoneTimer()
        clearPlanDebounce()
        doneAutoClose = false
        abortDialogFetch()
        abortOpenFetch()
        abortUndoFetch()
        dialogStore.setState(initialDialogState())
        restoreFocus()
      }

      /**
       * Close after a success that was already reported (toast or done summary). The opener is
       * frequently the row or settings section the deletion itself refreshed away, so drop the
       * captured element and let restoreFocus fall back to a stable control; focusing a detached
       * button would bounce to #root and restart Tab at the top of the page (0.7.0, P2-10).
       */
      function closeDialogAfterSuccess() {
        returnFocus = null
        closeDialog()
      }

      function dismissDialog() {
        const state = dialogStore.getSnapshot()
        const phase = state.phase
        if (phase === 'idle' || phase === 'deleting' || phase === 'deferring') return
        // 0.6.5: a running restore walk must not be dropped by a backdrop click or Escape: its
        // completed restores would vanish from the summary and the rest would be left ambiguous.
        // The walk offers its own cancel control instead.
        if (state.undoBusy === true) return
        closeDialog()
      }

      function disposeDialog() {
        const state = dialogStore.getSnapshot()
        // P1-5 (0.7.0): an in-flight delete, queue write or restore walk is never aborted or reset by
        // a teardown. The Host keeps executing; dropping the state would lose the result and the
        // undo credentials. Record that a summary should be preserved once it settles and return.
        if (
          state.phase === 'deleting'
          || state.phase === 'deferring'
          || state.undoBusy === true
        ) {
          dialogStore.setState({ keepSummary: true })
          return
        }
        clearDoneTimer()
        clearPlanDebounce()
        doneAutoClose = false
        abortDialogFetch()
        abortOpenFetch()
        abortUndoFetch()
        dialogStore.setState(initialDialogState())
        returnFocus = null
      }

      /**
       * 0.6.0 "Open in file manager" (SPEC §4.11/§10): ask the Host to open the folder it resolves
       * from the id. The client never sends a path. A failure is reported through the context-menu
       * toast, because replacing the review with an open error would drop the user's place.
       */
      function openTarget(kind, id, title) {
        if (!deps.capabilities || deps.capabilities.openPath !== true) return Promise.resolve()
        if (kind !== 'workspace' && kind !== 'session' && kind !== 'trash' && kind !== 'cache') return Promise.resolve()
        const payload = { kind: kind }
        if (kind !== 'cache') {
          if (typeof id !== 'string' || id === '') return Promise.resolve()
          payload.id = id
        }
        abortOpenFetch()
        const controller = new AbortController()
        openAbort = controller
        return request(ROUTE.open, payload, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (openAbort === controller) openAbort = null
          if (envelope && envelope.transport === undefined && envelope.ok === true) return
          const error = toApiError(envelope)
          const label = typeof title === 'string' && title !== '' ? title : ''
          notifyToast(label !== ''
            ? t('open.errorTitle') + ' · ' + apiErrorText(t, error)
            : apiErrorText(t, error))
        }).catch(function (error) {
          if (openAbort === controller) openAbort = null
          if (isAbortError(error)) return
          notifyToast(t('open.errorTitle') + ' · ' + apiErrorText(t, { transport: 'network' }))
        })
      }

      function retryDialog() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'failed') return
        // A workspace clear keeps its folded totals: retrying resumes the walk instead of dropping
        // back to a single-batch review (or closing the window and losing the summary).
        if (state.clear !== null) {
          if (state.clear.truncated === true && state.clear.rounds < CLEAR_MAX_ROUNDS) {
            dialogStore.setState({
              phase: 'deleting',
              failureStage: null,
              error: null,
              refreshing: false,
              clear: Object.assign({}, state.clear, { resyncs: 0 }),
            })
            refillClearQueue()
            return
          }
          if (state.targets.length > 0) {
            // An explicit retry gets a fresh `UNKNOWN_SESSION` budget: the user asked to try again,
            // so the walk may rebuild the queue a couple more times instead of dead-ending on the
            // previous attempt's exhausted counter.
            dialogStore.setState({
              phase: 'deleting',
              failureStage: null,
              error: null,
              refreshing: false,
              deletingStartedAt: Date.now(),
              clear: Object.assign({}, state.clear, { resyncs: 0 }),
            })
            runClearBatch()
            return
          }
          // Nothing is in flight: the failure happened before any batch, so re-run the pre-flight.
          reopenClearPreflight(state.clear, state.surface)
          return
        }
        if (state.targets.length === 0) {
          closeDialog()
          return
        }
        if (state.failureStage === 'defer') {
          // The plan is still the one the user reviewed; retrying the queue write
          // must not consume time re-planning.
          dialogStore.setState({ phase: 'review', failureStage: null, error: null, refreshing: false })
          deferPlan()
          return
        }
        // P3 (0.7.0): a delete that timed out may have completed on the Host. Re-planning must not
        // keep a typed folder confirmation that was given for an inventory that may have changed.
        const timedOut = state.failureStage === 'delete'
          && state.error !== null && state.error !== undefined
          && state.error.transport === 'timeout'
        if (timedOut) dialogStore.setState({ typed: '', typedReset: false, permAck: false })
        startPlan()
      }

      /**
       * "Refresh inventory and review again" for a delete that timed out (0.7.0, P3). A timeout
       * only means the client stopped waiting, so re-read the Host state and plan again instead of
       * retrying the same reviewed set blind. The typed confirmation and acknowledgement are
       * cleared because the target set may have changed while the Host was still working.
       */
      function refreshAfterTimeout() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'failed' || state.failureStage !== 'delete') return
        if (!state.error || state.error.transport !== 'timeout') return
        notifyMutation()
        dialogStore.setState({ typed: '', typedReset: false, permAck: false })
        startPlan()
      }

      function setDialogMode(mode) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (mode !== 'trash' && mode !== 'permanent') return
        if (mode === state.mode) return
        if (mode === 'permanent') {
          if (state.plan && state.plan.allowPermanentDeletion === false) return
          // The refusal is about the targets that are actually planned, not every reviewed row.
          const planned = plannedTargets(state)
          let workspaceTargets = 0
          for (let i = 0; i < planned.length; i += 1) {
            if (planned[i].kind === 'workspace') workspaceTargets += 1
          }
          if (workspaceTargets > 1) return
        }
        dialogStore.setState({ mode: mode, modeNotice: false, modeNoticeReason: null, permAck: false })
        startPlan()
      }

      /**
       * Explicit force-delete toggle for sessions that are open in this app run but idle. The Host
       * re-plans with `force: true`; a running session remains a blocker (SPEC §9). Any change to the
       * reviewed session set clears the flag so a later selection is never force-deleted implicitly.
       * @param {boolean} value - whether the user accepted the force-delete risk.
       */
      function setDialogForce(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (state.clear !== null) return
        if (state.force === (value === true)) return
        dialogStore.setState({ force: value === true, permAck: false })
        startPlan()
      }

      function setIncludeSessions(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (state.includeSessions === (value === true)) return
        dialogStore.setState({ includeSessions: value === true, permAck: false })
        startPlan()
      }

      /**
       * Light acknowledgement for a permanent review covering more than one Session log (0.7.0,
       * P1-3). The dialog disables its confirm button until this is true; the guard is deliberately
       * UI-only so `confirmDelete` and the Host contract are unchanged. Every mode/selection/force/
       * plan change resets it, so an old acknowledgement can never authorize a new target set.
       * @param {boolean} value - whether the user ticked the acknowledgement.
       */
      function setDialogPermAck(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        const next = value === true
        if (state.permAck === next) return
        dialogStore.setState({ permAck: next })
      }

      /**
       * Keep `clear.excluded` in step with the visible batch's checkboxes: an un-checked row must
       * not be swept up again when the walk refills from the next candidates page.
       */
      function clearExclusionPatch(clear, targets, selection) {
        if (clear === null) return null
        const included = {}
        for (let i = 0; i < selection.length; i += 1) included[selection[i]] = true
        const excluded = Object.assign({}, clear.excluded)
        for (let i = 0; i < targets.length; i += 1) {
          const key = targetKey(targets[i])
          if (included[key] === true) delete excluded[key]
          else excluded[key] = true
        }
        // The queued tail is filtered when the next batch is formed (advanceClear), not here: an
        // un-check followed by a re-check must keep the target eligible for a later batch.
        return Object.assign({}, clear, { excluded: excluded })
      }

      /**
       * A tree node un-checked inside a workspace clear must be recorded like an un-checked row,
       * so a refilled candidates page can never bring it back (SPEC §9).
       */
      function clearNodeExclusionPatch(clear, nodes, checkedNodeSet) {
        if (clear === null) return null
        const excluded = Object.assign({}, clear.excluded)
        const ids = Object.keys(nodes)
        for (let i = 0; i < ids.length; i += 1) {
          const key = 'session:' + ids[i]
          if (checkedNodeSet[ids[i]] === true) delete excluded[key]
          else excluded[key] = true
        }
        // As above: keep the queue intact so a re-check can make the target eligible again; the
        // batch builder skips currently excluded targets.
        return Object.assign({}, clear, { excluded: excluded })
      }

      /**
       * Store patch for a new selection: exclusions are recorded immediately, while the typed
       * confirmation is left alone — whether it survives is decided when the re-plan lands
       * (0.6.3 D: same `confirmation.expected` keeps it, a different one clears it with a notice).
       */
      function selectionPatch(state, selection) {
        return {
          selection: selection,
          clear: clearExclusionPatch(state.clear, state.targets, selection),
        }
      }

      /**
       * Review checkbox. Only checked targets are planned, so un-checking a row re-plans without
       * it — also inside a workspace clear, where the un-checked row is additionally excluded from
       * the remaining batches.
       */
      function setDialogSelection(key, checked) {
        const state = dialogStore.getSnapshot()
        // Selection stays editable while a re-plan is in flight; the edits are coalesced below.
        if (state.phase !== 'review') return
        if (typeof key !== 'string' || key === '') return
        const selected = {}
        for (let i = 0; i < state.selection.length; i += 1) selected[state.selection[i]] = true
        const wasChecked = selected[key] === true
        if ((checked === true) === wasChecked) return
        if (checked === true) selected[key] = true
        else delete selected[key]
        const patch = selectionPatch(state, Object.keys(selected))
        patch.force = false
        patch.permAck = false
        // Row/tree coherence (SPEC §9): an un-checked Session row must not leave its known
        // subagent nodes checked, or an explicit re-plan could still name them.
        if (checked !== true && key.indexOf('session:') === 0) {
          const rootId = key.slice('session:'.length)
          const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
          const nodeChecked = checkedNodeSet(state)
          const nodeIds = Object.keys(nodes)
          for (let i = 0; i < nodeIds.length; i += 1) {
            const node = nodes[nodeIds[i]]
            if (node && node.rootId === rootId) delete nodeChecked[nodeIds[i]]
          }
          const nextNodes = []
          for (let i = 0; i < nodeIds.length; i += 1) {
            if (nodeChecked[nodeIds[i]] === true) nextNodes.push(nodeIds[i])
          }
          patch.nodeSelection = nextNodes
          if (state.clear !== null) patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, nodes, nodeChecked)
        }
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      /** Current node-checked set, materialized (`includeDescendants: true` means every node). */
      function checkedNodeSet(state) {
        const checked = Object.create(null)
        const ids = knownNodeIds(state)
        for (let i = 0; i < ids.length; i += 1) {
          if (nodeIsSelected(state, ids[i]) === true) checked[ids[i]] = true
        }
        return checked
      }

      /**
       * One family-tree checkbox (SPEC §9). Checking a node checks its subtree, un-checking it
       * un-checks its subtree; either action turns the `同时删除子代理会话` switch off (with the
       * existing auto-off explanation) and plans an explicit target set. The switch and the tree
       * stay two views of one set, so the same node set is also what the plan body names.
       */
      function setDialogNodeSelection(nodeId, checked) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        if (typeof nodeId !== 'string' || nodeId === '') return
        const nodes = state.knownNodes && typeof state.knownNodes === 'object' ? state.knownNodes : {}
        if (nodes[nodeId] === undefined) return
        const selected = checkedNodeSet(state)
        const subtree = nodeSubtreeIds(nodes, nodeId)
        let changed = false
        for (let i = 0; i < subtree.length; i += 1) {
          const id = subtree[i]
          const shouldCheck = checked === true
          const wasChecked = selected[id] === true
          if (wasChecked === shouldCheck) continue
          changed = true
          if (shouldCheck) selected[id] = true
          else delete selected[id]
        }
        if (changed === false) return
        const nextSelection = []
        const ids = Object.keys(nodes)
        for (let i = 0; i < ids.length; i += 1) {
          if (selected[ids[i]] === true) nextSelection.push(ids[i])
        }
        const patch = selectionPatch(state, state.selection)
        patch.nodeSelection = nextSelection
        patch.force = false
        patch.permAck = false
        patch.includeDescendants = false
        // The auto-off explanation only applies when THIS toggle turned the switch off; a node
        // edit while it was already off (or inside a workspace clear) must not raise it (§9).
        patch.descendantsAutoOff = state.includeDescendants === true || state.descendantsAutoOff === true
        if (state.clear !== null) patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, nodes, selected)
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      /** Expand/collapse one reviewed row's ride-along list; presentation only, never re-plans. */
      function toggleDialogGroup(key) {
        if (typeof key !== 'string' || key === '') return
        dialogStore.setState(function (current) {
          const expanded = Object.assign({}, current.expandedGroups)
          if (expanded[key] === true) delete expanded[key]
          else expanded[key] = true
          return Object.assign({}, current, { expandedGroups: expanded })
        })
      }

      /** Invert every reviewed row and tree node ("反选"), which may leave nothing checked. */
      function invertDialogTargetSelection() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        const selected = {}
        for (let i = 0; i < state.selection.length; i += 1) selected[state.selection[i]] = true
        const next = []
        for (let i = 0; i < state.targets.length; i += 1) {
          const key = targetKey(state.targets[i])
          if (selected[key] !== true) next.push(key)
        }
        const patch = selectionPatch(state, next)
        patch.force = false
        patch.permAck = false
        const nodeIds = knownNodeIds(state)
        if (nodeIds.length > 0) {
          const checkedNodes = checkedNodeSet(state)
          const nextNodes = []
          for (let i = 0; i < nodeIds.length; i += 1) {
            if (checkedNodes[nodeIds[i]] !== true) nextNodes.push(nodeIds[i])
          }
          patch.nodeSelection = nextNodes
          patch.includeDescendants = false
          if (state.clear !== null) {
            const checkedSet = Object.create(null)
            for (let i = 0; i < nextNodes.length; i += 1) checkedSet[nextNodes[i]] = true
            patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, state.knownNodes, checkedSet)
          }
        }
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      /** Include or exclude subagent descendants (SPEC §4.3 `includeDescendants`). */
      function setIncludeDescendants(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review' || state.refreshing === true) return
        if (state.clear !== null) return
        if (state.includeDescendants === (value === true)) return
        // Switch on ⇒ every node is selected again. Switch off ⇒ no node is selected: the family
        // stays on disk unless the user checks single nodes in the tree afterwards (SPEC §9).
        dialogStore.setState({
          includeDescendants: value === true,
          nodeSelection: [],
          descendantsAutoOff: false,
          force: false,
          permAck: false,
        })
        startPlan()
      }

      /** Re-check every reviewed row and every tree node after the user narrowed the selection. */
      function selectAllDialogTargets() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        const nodeIds = knownNodeIds(state)
        const allRows = state.selection.length === state.targets.length
        const allNodes = checkedNodeSet(state)
        let everyNode = true
        for (let i = 0; i < nodeIds.length; i += 1) {
          if (allNodes[nodeIds[i]] !== true) { everyNode = false; break }
        }
        if (allRows && (nodeIds.length === 0 || everyNode)) return
        const patch = selectionPatch(state, state.targets.map(targetKey))
        patch.force = false
        patch.permAck = false
        if (nodeIds.length > 0 && state.includeDescendants !== true) {
          patch.nodeSelection = nodeIds
          const checkedSet = Object.create(null)
          for (let i = 0; i < nodeIds.length; i += 1) checkedSet[nodeIds[i]] = true
          if (state.clear !== null) patch.clear = clearNodeExclusionPatch(patch.clear || state.clear, state.knownNodes, checkedSet)
        }
        dialogStore.setState(patch)
        scheduleReviewPlan()
      }

      function setTypedText(value) {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'review') return
        dialogStore.setState({ typed: typeof value === 'string' ? value : '', typedReset: false })
      }

      /**
       * Queue the reviewed deletion for the next DSH start (task-9). Only offered
       * for plans whose only blockers are cleared by a restart, so the queued
       * entry is expected to succeed then. Sends the reviewed mode/options and, for
       * a permanent workspace-dir plan, the typed confirmation text.
       */
      function deferPlan() {
        const state = dialogStore.getSnapshot()
        const plan = state.plan
        if (state.phase !== 'review' || state.refreshing === true || !plan) return
        if (!Array.isArray(plan.targets) || plan.targets.length === 0) {
          dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: 'badResponse' } })
          return
        }
        if (!planDeferrability(plan).canDefer) return
        // P2-1 (0.7.0): queueing a permanent deletion for the next start is as irreversible as
        // deleting now, so the permanent acknowledgement is required here too, not only in the
        // disabled footer button.
        if (permanentAckInfo(state, plan).required && state.permAck !== true) return
        const confirmation = isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
        if (confirmation !== null && state.typed.trim() !== String(confirmation.expected)) return
        const handle = beginDialogFetch()
        const body = deferRequestBody(state, plan)
        dialogStore.setState({ phase: 'deferring', error: null, failureStage: null, deferred: null })
        request(ROUTE.defer, body, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: envelope.transport } })
            return
          }
          if (envelope.ok !== true) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: toApiError(envelope) })
            return
          }
          if (!isDeferResult(envelope.deferred)) {
            dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: 'badResponse' } })
            return
          }
          const deferred = envelope.deferred
          const entryIds = []
          for (let i = 0; i < deferred.entryIds.length; i += 1) {
            if (typeof deferred.entryIds[i] === 'string' && deferred.entryIds[i] !== '') entryIds.push(deferred.entryIds[i])
          }
          const count = deferred.count > 0 ? Math.floor(deferred.count) : 0
          dialogStore.setState({
            phase: 'deferred',
            refreshing: false,
            failureStage: null,
            error: null,
            deferred: { count: count, entryIds: entryIds, replaced: deferred.replaced === true, mode: body.mode },
          })
          // Any mounted settings page should reload its deferred notice.
          mutations.bump()
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: 'defer', error: { transport: 'network' } })
        })
      }

      function confirmDelete() {
        const state = dialogStore.getSnapshot()
        const plan = state.plan
        if (state.phase !== 'review' || state.refreshing === true || !plan) return
        if (Array.isArray(plan.blockers) && plan.blockers.length > 0) return
        const confirmation = isTypedConfirmation(plan.confirmation) ? plan.confirmation : null
        const typed = state.typed.trim()
        if (confirmation !== null && typed !== String(confirmation.expected)) return
        const handle = beginDialogFetch()
        dialogStore.setState({ phase: 'deleting', error: null, failureStage: null, deletingStartedAt: Date.now() })
        executePlan(plan, confirmation !== null ? typed : '', handle.controller.signal).then(function (outcome) {
          if (!settleDialogFetch(handle)) return
          if (!outcome.ok) {
            failDelete('delete', outcome.error)
            return
          }
          // A workspace clear keeps going batch by batch instead of settling on the first result.
          if (dialogStore.getSnapshot().clear !== null) {
            advanceClear(outcome.result)
            return
          }
          finishDelete(outcome.result)
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('delete', { transport: 'network' })
        })
      }

      // --------------------------------------------------- delete result / batches

      function resultCounts(result) {
        const totals = result && result.totals && typeof result.totals === 'object' ? result.totals : {}
        const trashed = typeof totals.trashed === 'number' ? totals.trashed : 0
        const deleted = typeof totals.deleted === 'number' ? totals.deleted : 0
        return {
          count: trashed + deleted,
          trashed: trashed,
          deleted: deleted,
          bytes: typeof totals.bytes === 'number' ? totals.bytes : 0,
          failed: typeof totals.failed === 'number' ? totals.failed : 0,
        }
      }

      /**
       * Success feedback for a fully successful delete or clear (SPEC §9). The review closes with
       * this toast instead of a done summary; a partial or failed result keeps the done view.
       * @param {{ count: number, trashed?: number, deleted?: number, bytes: number }} counts - counts.
       * @returns {string}
       */
      function successToastText(counts) {
        const count = typeof counts.count === 'number' ? counts.count : 0
        const trashed = typeof counts.trashed === 'number' ? counts.trashed : 0
        const deleted = typeof counts.deleted === 'number' ? counts.deleted : 0
        const size = formatBytes(typeof counts.bytes === 'number' ? counts.bytes : 0)
        if (trashed > 0 && deleted > 0) {
          // Both numbers are named explicitly (0.7.0): the old copy made the reader subtract.
          return plural(t, 'toast.deleteMixed', count, {
            size: size,
            trashed: formatNumber(trashed),
            perm: formatNumber(deleted),
          })
        }
        if (trashed > 0) return plural(t, 'toast.deleteTrash', count, { size: size })
        return plural(t, 'toast.deletePermanent', count, { size: size })
      }

      /** Successful Session removals whose projection-cache record could not be dropped. */
      function cachePendingOf(items) {
        // `cacheDropped: false` is also what a Host without a projection-cache storage domain
        // reports; only a Host with the capability can have a pending record (0.7.0, P3).
        if (!deps.capabilities || deps.capabilities.projectionCache !== true) return 0
        const list = Array.isArray(items) ? items : []
        let count = 0
        for (let i = 0; i < list.length; i += 1) {
          if (list[i] && list[i].cacheDropped === false) count += 1
        }
        return count
      }

      /**
       * Inline "Undo delete" toast action for moved items (0.7.0, P2-4). The restore journal's
       * entry ids are captured in this closure: the dialog store is reset when the review closes,
       * so the action must not read it when the toast button is clicked. Every entry is attempted
       * even when an earlier one fails; the accumulated failure still rejects afterwards so the
       * Host shows `failureLabel`, while a partial success triggers the mutation refresh.
       * @param {Array} entries - restore-journal entries.
       * @returns {object | null} host toast action, or null when nothing is restorable.
       */
      function undoActionForEntries(entries) {
        const ids = []
        if (Array.isArray(entries)) {
          for (let i = 0; i < entries.length; i += 1) {
            const entry = entries[i]
            if (entry && typeof entry.entryId === 'string' && entry.entryId !== '') ids.push(entry.entryId)
          }
        }
        if (ids.length === 0) return null
        return {
          label: t('action.undoDelete'),
          failureLabel: t('toast.undoFailed'),
          run: function () {
            let chain = Promise.resolve()
            let failed = 0
            let lastError = null
            for (let i = 0; i < ids.length; i += 1) {
              const entryId = ids[i]
              chain = chain.then(function () {
                return request(ROUTE.trashRestore, { entryId: entryId }, undefined, REQUEST_TIMEOUT_MS)
                  .then(function (envelope) {
                    if (envelope && envelope.transport === undefined && envelope.ok === true) return undefined
                    failed += 1
                    lastError = new Error('cleanup restore failed')
                    return undefined
                  }, function (error) {
                    failed += 1
                    lastError = error instanceof Error ? error : new Error('cleanup restore failed')
                    return undefined
                  })
              })
            }
            return chain.then(function () {
              notifyMutation()
              if (failed > 0) throw lastError || new Error('cleanup restore failed')
              return undefined
            })
          },
        }
      }

      /**
       * One plan → admission → execute round. Resolves instead of writing a phase, so the batch
       * walker can decide whether to continue, stop or report a failure.
       */
      function executePlan(plan, typedText, signal) {
        const body = { planId: plan.planId }
        if (typeof typedText === 'string' && typedText !== '') body.confirmationText = typedText
        return request(ROUTE.delete, body, signal, LONG_REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (envelope.transport) return { ok: false, error: { transport: envelope.transport } }
          if (envelope.ok !== true) return { ok: false, error: toApiError(envelope) }
          if (!isDeleteResult(envelope.result)) return { ok: false, error: { transport: 'badResponse' } }
          return { ok: true, result: envelope.result }
        })
      }

      /** Settle a one-shot deletion: success closes with a toast, a partial/failed result stays. */
      function finishDelete(result) {
        const counts = resultCounts(result)
        notifyMutation()
        let toastUnavailable = false
        if (counts.failed === 0 && counts.count > 0) {
          const state = dialogStore.getSnapshot()
          const plan = state.plan
          const forceNote = plan && plan.force === true ? t('toast.forceNote') : ''
          let text = successToastText(counts) + forceNote
          // P2-4: a Session whose projection cache was not dropped still succeeded; say so rather
          // than presenting a clean result that leaves stale cache behind.
          const cachePending = cachePendingOf(result && result.items)
          if (cachePending > 0) text += plural(t, 'toast.cachePending', cachePending)
          // Only moved (trashed) items can be undone; permanent deletes never enter the journal.
          const action = counts.trashed > 0 ? undoActionForEntries(resultRestoreJournal(result).entries) : null
          // If the Host cannot show a toast (no contextMenus.notify, or it threw), keep the done
          // summary with its Undo / Open trash controls instead of closing with no feedback.
          if (notifyToast(text, true, action) !== false) {
            closeDialogAfterSuccess()
            return
          }
          toastUnavailable = true
        }
        dialogStore.setState({
          phase: 'done',
          refreshing: false,
          failureStage: null,
          error: null,
          result: result,
          undoBusy: false,
          undoResult: null,
          undoEntries: [],
        })
        // This fallthrough is a zero-item success or a result with failures. Failures (and the
        // occasional zero-item fallback) stay in the live region; only the zero-item fallback may
        // arm the legacy dwell, while normal clean results already closed with a toast above.
        doneAutoClose = counts.failed === 0 && toastUnavailable !== true && dialogStore.getSnapshot().keepSummary !== true
        scheduleDoneTimer()
      }

      function failDelete(stage, error) {
        dialogStore.setState({ phase: 'failed', refreshing: false, failureStage: stage, error: error })
      }

      /**
       * Undo the moved items of a result straight from the done view (SPEC §4.5/§9, 0.6.3/0.6.5).
       *
       * The restore journal names the trash entries the result proves are in the trash: a `trashed`
       * item, plus a `failed` item whose payload moved before its registration write failed. Items
       * that never moved, and items permanently deleted, are not touched. Restores run one at a time
       * and record their own outcome, so a partial failure or a cancel keeps the successes and names
       * each failure with its reason. A later close or dispose supersedes the walk (its result must
       * not overwrite a newer review), while `cancelUndo` finishes it with the partial outcome.
       * @returns {Promise<void>} resolves when the walk settles.
       */
      function undoLastDelete() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done') return Promise.resolve()
        if (state.undoBusy === true) return Promise.resolve()
        const journal = restoreJournalOf(state)
        const previous = Array.isArray(state.undoEntries) ? state.undoEntries : []
        let work
        if (state.undoResult === null) {
          // First click: address every entry the result proves is in the trash.
          if (journal.entries.length === 0) return Promise.resolve()
          work = journal.entries.map(function (entry) {
            return {
              entryId: entry.entryId,
              kind: entry.kind,
              id: entry.id,
              title: entry.title,
              status: 'pending',
              error: null,
            }
          })
        } else {
          // Retry: only the entries that failed, so a successful restore is never repeated.
          work = previous.map(function (entry) { return Object.assign({}, entry) })
          if (!work.some(function (entry) { return entry.status === 'failed' })) return Promise.resolve()
        }
        abortUndoFetch()
        const token = undoToken
        undoCancelToken = null
        const controller = new AbortController()
        undoAbort = controller
        // A summary being undone must not vanish under the user: the dwell timer stops for good.
        clearDoneTimer()
        dialogStore.setState({ undoBusy: true, undoEntries: work })
        const attempt = work.filter(function (entry) { return entry.status === 'pending' || entry.status === 'failed' })
        let newlyRestored = 0
        const cancelFrom = function (start) {
          for (let index = start; index < attempt.length; index += 1) {
            if (attempt[index].status === 'restored') continue
            attempt[index].status = 'failed'
            attempt[index].error = { code: 'CANCELLED', message: '' }
          }
        }
        let chain = Promise.resolve()
        for (let i = 0; i < attempt.length; i += 1) {
          const entry = attempt[i]
          chain = chain.then(function () {
            if (token !== undoToken || controller.signal.aborted) return undefined
            if (undoCancelToken === token) {
              cancelFrom(i)
              return undefined
            }
            return request(ROUTE.trashRestore, { entryId: entry.entryId }, controller.signal, REQUEST_TIMEOUT_MS)
              .then(function (envelope) {
                if (token !== undoToken) return
                if (envelope && envelope.transport === undefined && envelope.ok === true) {
                  entry.status = 'restored'
                  entry.error = null
                  newlyRestored += 1
                  return
                }
                entry.status = 'failed'
                entry.error = toApiError(envelope)
              })
              .catch(function (error) {
                if (token !== undoToken) return undefined
                if (isAbortError(error)) {
                  // The user cancelled (or a teardown aborted): the outcome of this one request is
                  // unknown, and the rest were never attempted. Both stay retryable with a reason.
                  cancelFrom(i)
                  return undefined
                }
                entry.status = 'failed'
                entry.error = { transport: 'network' }
                return undefined
              })
          })
        }
        return chain.then(function () {
          if (undoAbort === controller) undoAbort = null
          if (token !== undoToken) return
          // A cancel between two requests leaves the unattempted entries pending: fold them into
          // the failed set so the retry covers them and the summary never looks complete.
          for (let i = 0; i < attempt.length; i += 1) {
            if (attempt[i].status === 'restored') continue
            if (attempt[i].status === 'failed') continue
            attempt[i].status = 'failed'
            attempt[i].error = { code: 'CANCELLED', message: '' }
          }
          let restored = 0
          let failed = 0
          for (let i = 0; i < work.length; i += 1) {
            if (work[i].status === 'restored') restored += 1
            else if (work[i].status === 'failed') failed += 1
          }
          dialogStore.setState({ undoBusy: false, undoEntries: work, undoResult: { ok: restored, failed: failed } })
          // The trash list and the session catalog changed; a mounted settings page reloads both, and
          // one follow-up refresh makes a restored sidebar row visible even if the refresh above was
          // already in flight (the same single-flight rule the trash-tab restore follows).
          const refreshPending = notifyMutation()
          if (newlyRestored > 0 && typeof deps.scheduleRestoreRefresh === 'function') deps.scheduleRestoreRefresh(refreshPending)
        })
      }

      /**
       * Ask a running restore walk to stop (0.6.5). The request on the wire is aborted; the walk
       * records its completed restores and marks the current/remaining entries as cancelled with a
       * reason, so "retry failed" can finish them without repeating a success.
       */
      function cancelUndo() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done' || state.undoBusy !== true) return
        if (undoAbort === null) return
        undoCancelToken = undoToken
        try { undoAbort.abort() } catch (error) { /* abort is best effort */ }
      }

      /**
       * Re-review only the delete failures that never moved (0.6.5): a fresh plan over their exact
       * ids, preserving the user's mode but never reusing the consumed plan. Defaults narrow the
       * scope to the named rows (`includeSessions`/`includeDescendants` false), so a workspace
       * failure cannot sweep its Session history and a Session failure cannot expand its family.
       */
      function reviewFailedItems() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'done' || state.undoBusy === true) return
        const journal = restoreJournalOf(state)
        const targets = []
        for (let i = 0; i < journal.failedItems.length; i += 1) {
          const item = journal.failedItems[i]
          if (!item || typeof item.id !== 'string' || item.id === '') continue
          targets.push({ kind: item.kind, id: item.id })
        }
        if (targets.length === 0) return
        openDialog(targets, {
          surface: state.surface,
          mode: state.mode === 'permanent' ? 'permanent' : 'trash',
          includeSessions: false,
          includeDescendants: false,
        })
      }

      /** `kind:id` keys a delete result reports as removed from disk. */
      function completedTargetKeys(result) {
        const keys = Object.create(null)
        const items = result && Array.isArray(result.items) ? result.items : []
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (!item || typeof item.id !== 'string') continue
          if (item.status !== 'trashed' && item.status !== 'deleted') continue
          keys[String(item.kind) + ':' + item.id] = true
        }
        return keys
      }

      /**
       * Ask a running workspace clear to stop once the batch on the wire finishes (0.6.3 E).
       *
       * Only a flag is set: the current batch still completes (its result must be counted and the
       * Host has already started mutating), and `advanceClear` settles with `stopped` instead of
       * planning the next batch. Nothing else in the dialog is disabled by the request.
       */
      function requestClearStop() {
        const state = dialogStore.getSnapshot()
        if (state.phase !== 'deleting' || state.clear === null) return
        if (state.clear.stopRequested === true) return
        dialogStore.setState({ clear: Object.assign({}, state.clear, { stopRequested: true }) })
      }

      /**
       * Advance a workspace clear after one executed batch: fold its counts, then start the next
       * batch, refill from the Host when the page is drained, or settle. No batch is reviewed on
       * its own — the review the user confirmed covers the whole clear.
       */
      function advanceClear(result) {
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return
        const counts = resultCounts(result)
        // A batch plan expands subagent descendants, so a batch can delete a log that is queued for
        // a later batch. Prune those ids before the next plan: planning a vanished target fails the
        // whole batch with UNKNOWN_SESSION (SPEC §9).
        const completed = completedTargetKeys(result)
        const queued = clear.queued.filter(function (target) {
          const key = targetKey(target)
          // A target the user un-checked must not be re-added by the next batch either: the queue may
          // still hold it from the first candidates page (SPEC §9 unchecked/excluded rows).
          if (clear.excluded && typeof clear.excluded === 'object' && clear.excluded[key] === true) return false
          return completed[key] !== true
        })
        const next = Object.assign({}, clear, {
          queued: queued,
          resyncs: 0,
          done: {
            count: clear.done.count + counts.count,
            trashed: (typeof clear.done.trashed === 'number' ? clear.done.trashed : 0) + counts.trashed,
            deleted: (typeof clear.done.deleted === 'number' ? clear.done.deleted : 0) + counts.deleted,
            bytes: clear.done.bytes + counts.bytes,
            failed: clear.done.failed + counts.failed,
            cachePending: (typeof clear.done.cachePending === 'number' ? clear.done.cachePending : 0)
              + cachePendingOf(result && result.items),
          },
          batches: clear.batches + 1,
          // Fold this batch into the running journal: every batch result is merged by entry id, so
          // the final undo covers the whole clear without losing or duplicating a moved log (0.6.5).
          restore: mergeRestoreJournal(clear.restore, result),
        })
        notifyMutation()
        // 0.6.3 E: a stop request takes effect between batches, never mid-batch. The remainder is
        // the queue plus the unread part of a truncated pre-flight total (queued is 0 when only
        // unread pages are left, so it would understate the work that remains).
        if (next.stopRequested === true) {
          const remaining = clearStopRemaining({ ...state, clear: next, targets: [] })
          dialogStore.setState({ targets: [], plan: null, refreshing: false, clear: next })
          // A stop that arrives with nothing left is not a stopped walk: everything was cleared, so
          // settle as drained instead of telling the user 0 items remain "uncleared".
          settleClear(remaining > 0 ? 'stopped' : null, remaining)
          return
        }
        if (next.queued.length > 0) {
          const nextBatch = next.queued.slice(0, CLEAR_BATCH_TARGETS)
          dialogStore.setState({
            targets: nextBatch,
            selection: nextBatch.map(targetKey),
            plan: null,
            refreshing: false,
            clear: Object.assign({}, next, { queued: next.queued.slice(CLEAR_BATCH_TARGETS) }),
          })
          runClearBatch()
          return
        }
        if (next.truncated === true && next.rounds < CLEAR_MAX_ROUNDS) {
          dialogStore.setState({ targets: [], plan: null, refreshing: false, clear: Object.assign({}, next, { queued: [] }) })
          refillClearQueue()
          return
        }
        dialogStore.setState({ targets: [], plan: null, clear: next })
        settleClear(next.truncated === true ? 'limit' : null)
      }

      /** End a clear: `stopCode` null means the workspace is drained. */
      function settleClear(stopCode, stopRemaining) {
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return
        const excludedCount = clear.excluded && typeof clear.excluded === 'object' ? Object.keys(clear.excluded).length : 0
        const drained = stopCode === null && clear.done.failed === 0 && clear.skipped === 0 && excludedCount === 0
        let toastUnavailable = false
        // A fully successful clear closes the review with a toast; skipped, excluded, failed or
        // stopped walks keep their summary so the remaining work stays visible (SPEC §9).
        if (drained && clear.done.count > 0) {
          let text = successToastText({
            count: clear.done.count,
            trashed: typeof clear.done.trashed === 'number' ? clear.done.trashed : 0,
            deleted: typeof clear.done.deleted === 'number' ? clear.done.deleted : 0,
            bytes: clear.done.bytes,
          })
          // P2-4: report cache records the clear could not drop, and attach the same one-click undo
          // as a single delete. The journal's entry ids are captured before the store is reset.
          const cachePending = typeof clear.done.cachePending === 'number' ? clear.done.cachePending : 0
          if (cachePending > 0) text += plural(t, 'toast.cachePending', cachePending)
          const trashed = typeof clear.done.trashed === 'number' ? clear.done.trashed : 0
          const action = trashed > 0 ? undoActionForEntries(restoreJournalOf(state).entries) : null
          if (notifyToast(text, true, action) !== false) {
            closeDialogAfterSuccess()
            return
          }
          toastUnavailable = true
        }
        // What is left when the walk stops early: an explicit count when the caller knows it,
        // otherwise the queue plus the batch that was not executed.
        const remaining = stopCode === null
          ? 0
          : (typeof stopRemaining === 'number' && stopRemaining >= 0
            ? stopRemaining
            : clear.queued.length + (Array.isArray(state.targets) ? state.targets.length : 0))
        dialogStore.setState({
          phase: 'done',
          refreshing: false,
          failureStage: null,
          error: null,
          result: null,
          undoBusy: false,
          undoResult: null,
          undoEntries: [],
          clear: Object.assign({}, clear, { stop: stopCode === null ? null : { code: stopCode, remaining: remaining } }),
        })
        // Only a fully drained clear may dismiss itself. "Skipped", "excluded" or a stopped walk all
        // mean the workspace is not empty, so the summary must stay until the user closes it (SPEC §9).
        doneAutoClose = drained && toastUnavailable !== true
        scheduleDoneTimer()
      }

      /**
       * How many logs a stopped clear still has to delete, as a lower bound. The queue plus the batch
       * that was not executed is always known; a truncated pre-flight adds an estimate for pages not
       * read yet (the Host total minus what this walk already counted).
       * @param {object} state - page/dialog snapshot.
       * @returns {number}
       */
      function clearStopRemaining(state) {
        const clear = state && state.clear ? state.clear : null
        if (clear === null) return 0
        const queued = Array.isArray(clear.queued) ? clear.queued.length : 0
        const targets = Array.isArray(state.targets) ? state.targets.length : 0
        const excludedCount = clear.excluded && typeof clear.excluded === 'object' ? Object.keys(clear.excluded).length : 0
        const unread = clear.truncated === true && typeof clear.total === 'number' && clear.total > 0
          // 0.6.5: an executed-but-failed item was processed, so it is not "remaining" work.
          ? Math.max(0, clear.total - clear.done.count - (typeof clear.done.failed === 'number' ? clear.done.failed : 0) - clear.skipped - excludedCount)
          : 0
        return Math.max(queued + targets, unread)
      }

      /**
       * Settle a stopped clear if the user asked for it while a plan/refill/resync request was in
       * flight (0.6.3 E). Called before every continuation step: a stop request must stop the walk,
       * not wait until after the next batch or a page refresh.
       * @returns {boolean} whether the clear was stopped (and settled).
       */
      function settleClearIfStopRequested() {
        const state = dialogStore.getSnapshot()
        if (state.clear === null || state.clear.stopRequested !== true) return false
        const remaining = clearStopRemaining(state)
        dialogStore.setState({ targets: [], plan: null, refreshing: false, clear: state.clear })
        settleClear(remaining > 0 ? 'stopped' : null, remaining)
        return true
      }

      /** True when a clear batch plan brings back a target the user un-checked earlier. */
      function planLeaksExcludedTargets(plan, clear) {
        if (!clear || typeof clear !== 'object') return false
        const excluded = clear.excluded && typeof clear.excluded === 'object' ? clear.excluded : null
        if (excluded === null) return false
        const items = plan && Array.isArray(plan.items) ? plan.items : []
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (!item || item.kind !== 'session' || typeof item.id !== 'string') continue
          if (excluded['session:' + item.id] === true) return true
        }
        return false
      }

      /**
       * Plan and execute the current batch without returning to the review state. The batch first
       * asks for descendant expansion (a clear deletes every log); when that brings back a target the
       * user un-checked in this batch, it re-plans without descendants once, and refuses if the target
       * still leaks — a checkbox the user cleared must never be deleted by a later batch (SPEC §9).
       */
      function runClearBatch() {
        requestClearBatchPlan(true)
      }

      /** @param {boolean} includeDescendants - ask the Host for the subagent closure. */
      function requestClearBatchPlan(includeDescendants) {
        if (settleClearIfStopRequested()) return
        let state = dialogStore.getSnapshot()
        if (state.clear === null || state.targets.length === 0) return
        // A batch normally asks for the descendant closure; when an un-checked node forced the
        // expansion off, the checked nodes of this batch are named explicitly so a refilled page
        // cannot re-add the excluded ones (SPEC §9).
        // The Host caps a plan at 64 targets: an explicit batch that would overflow is trimmed
        // here (longest fitting prefix) and the overflow is pushed back onto the clear queue.
        const fit = fitClearBatchTargets(state, state.targets, includeDescendants)
        if (fit === null) {
          failPlanTooManyTargets()
          return
        }
        if (fit.dropped.length > 0) {
          dialogStore.setState({
            targets: fit.rows,
            selection: fit.rows.map(targetKey),
            clear: queueDroppedClearTargets(state.clear, fit.dropped),
          })
          state = dialogStore.getSnapshot()
        }
        const handle = beginDialogFetch()
        const planTargets = fit.rows.map(function (target) { return { kind: target.kind, id: target.id } })
        for (let i = 0; i < fit.nodeTargets.length; i += 1) planTargets.push(fit.nodeTargets[i])
        const body = {
          targets: planTargets,
          mode: state.mode,
          includeSessions: false,
          includeDescendants: includeDescendants === true,
        }
        request(ROUTE.plan, body, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) { failDelete('plan', { transport: envelope.transport }); return }
          if (envelope.ok !== true) {
            const error = toApiError(envelope)
            // A reviewed target can disappear outside this app run (another Host process, a second
            // window). The Host refuses the whole plan for it, so rebuild the queue from fresh
            // candidates instead of aborting the walk (SPEC §9).
            if (error.code === 'UNKNOWN_SESSION' && state.clear !== null && state.clear.resyncs < CLEAR_RESYNC_MAX) {
              resyncClearQueue()
              return
            }
            failDelete('plan', error)
            return
          }
          const plan = envelope.plan
          if (!isPlan(plan)) { failDelete('plan', { transport: 'badResponse' }); return }
          if (planLeaksExcludedTargets(plan, dialogStore.getSnapshot().clear)) {
            if (includeDescendants) {
              requestClearBatchPlan(false)
              return
            }
            // Even without descendants the plan still contains an un-checked row: fail closed.
            failDelete('plan', { code: 'UNCHECKED_TARGET_LEAK' })
            return
          }
          if (Array.isArray(plan.blockers) && plan.blockers.length > 0) {
            // A target became undeletable between batches: keep the plan for context and stop.
            dialogStore.setState({ plan: plan, refreshing: false, knownNodes: mergeKnownNodes(state.knownNodes, plan, state.targets) })
            settleClear('blocked')
            return
          }
          // The plan request may have been in flight when the user asked to stop: the batch has not
          // started mutating yet, so stop here instead of executing one more batch.
          if (settleClearIfStopRequested()) return
          const typed = isTypedConfirmation(plan.confirmation) ? String(plan.confirmation.expected) : ''
          dialogStore.setState({
            plan: plan,
            mode: plan.mode === 'permanent' ? 'permanent' : 'trash',
            refreshing: false,
            knownNodes: mergeKnownNodes(state.knownNodes, plan, state.targets),
          })
          const execHandle = beginDialogFetch()
          executePlan(plan, typed, execHandle.controller.signal).then(function (outcome) {
            if (!settleDialogFetch(execHandle)) return
            if (!outcome.ok) { failDelete('delete', outcome.error); return }
            advanceClear(outcome.result)
          }).catch(function (error) {
            if (isAbortError(error)) return
            if (!settleDialogFetch(execHandle)) return
            failDelete('delete', { transport: 'network' })
          })
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('plan', { transport: 'network' })
        })
      }

      /**
       * Recover a clear whose batch plan named a target that no longer exists: re-read the
       * workspace, keep the exclusions and folded totals, and continue with a fresh queue. Bounded
       * by CLEAR_RESYNC_MAX so a repeatedly failing Host cannot loop forever (SPEC §9).
       */
      function resyncClearQueue() {
        if (settleClearIfStopRequested()) return
        const state = dialogStore.getSnapshot()
        const clear = state.clear
        if (clear === null) return
        dialogStore.setState({ clear: Object.assign({}, clear, { resyncs: clear.resyncs + 1 }) })
        const handle = beginDialogFetch()
        requestClearCandidates(clear, handle.controller.signal).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) { failDelete('plan', { transport: envelope.transport }); return }
          if (envelope.ok !== true) { failDelete('plan', toApiError(envelope)); return }
          if (!Array.isArray(envelope.candidates)) { failDelete('plan', { transport: 'badResponse' }); return }
          if (settleClearIfStopRequested()) return
          const current = dialogStore.getSnapshot().clear
          if (current === null) return
          const picked = clearTargetsFrom(envelope.candidates, current.excluded)
          const absorbed = absorbSkipped(current, picked.skippedTargets)
          const pageTotal = typeof envelope.total === 'number' && envelope.total >= 0 ? envelope.total : envelope.candidates.length
          if (picked.targets.length === 0) {
            dialogStore.setState({
              targets: [],
              plan: null,
              refreshing: false,
              clear: Object.assign({}, current, { skipped: absorbed.skipped, skippedKeys: absorbed.skippedKeys, queued: [] }),
            })
            settleClear(pageTotal > 0 && absorbed.added > 0 ? 'blocked' : null, pageTotal)
            return
          }
          const nextBatch = picked.targets.slice(0, CLEAR_BATCH_TARGETS)
          dialogStore.setState({
            targets: nextBatch,
            selection: nextBatch.map(targetKey),
            plan: null,
            refreshing: false,
            clear: Object.assign({}, current, {
              skipped: absorbed.skipped,
              skippedKeys: absorbed.skippedKeys,
              queued: picked.targets.slice(CLEAR_BATCH_TARGETS),
              truncated: envelope.truncated === true,
            }),
          })
          runClearBatch()
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('plan', { transport: 'network' })
        })
      }

      /** Load the next candidates page after the queue drained mid-workspace. */
      function refillClearQueue() {
        if (settleClearIfStopRequested()) return
        const clear = dialogStore.getSnapshot().clear
        if (clear === null) return
        const handle = beginDialogFetch()
        requestClearCandidates(clear, handle.controller.signal).then(function (envelope) {
          if (!settleDialogFetch(handle)) return
          if (envelope.transport) { failDelete('plan', { transport: envelope.transport }); return }
          if (envelope.ok !== true) { failDelete('plan', toApiError(envelope)); return }
          if (!Array.isArray(envelope.candidates)) { failDelete('plan', { transport: 'badResponse' }); return }
          if (settleClearIfStopRequested()) return
          // Re-read the snapshot after the request: the user may have requested a stop meanwhile, and
          // writing the pre-request `clear` back would erase that flag and keep deleting.
          const current = dialogStore.getSnapshot().clear
          if (current === null) return
          const picked = clearTargetsFrom(envelope.candidates, current.excluded)
          const absorbed = absorbSkipped(current, picked.skippedTargets)
          // A page that yields nothing deletable may still hold matches. Only rows not already counted
          // as skipped mean the walk is actually blocked; a page that merely repeats known in-use
          // Sessions is drained, and reporting it as blocked would double count them (SPEC §9).
          const pageTotal = typeof envelope.total === 'number' ? envelope.total : envelope.candidates.length
          if (picked.targets.length === 0) {
            dialogStore.setState({ clear: Object.assign({}, current, { skipped: absorbed.skipped, skippedKeys: absorbed.skippedKeys }) })
            settleClear(absorbed.added > 0 && pageTotal > 0 ? 'blocked' : null, pageTotal)
            return
          }
          const nextBatch = picked.targets.slice(0, CLEAR_BATCH_TARGETS)
          dialogStore.setState({
            targets: nextBatch,
            selection: nextBatch.map(targetKey),
            plan: null,
            clear: Object.assign({}, current, {
              queued: picked.targets.slice(CLEAR_BATCH_TARGETS),
              truncated: envelope.truncated === true,
              skipped: absorbed.skipped,
              skippedKeys: absorbed.skippedKeys,
              rounds: current.rounds + 1,
            }),
          })
          runClearBatch()
        }).catch(function (error) {
          if (isAbortError(error)) return
          if (!settleDialogFetch(handle)) return
          failDelete('plan', { transport: 'network' })
        })
      }

      return {
        store: dialogStore,
        openDialog: openDialog,
        openWorkspaceClear: openWorkspaceClear,
        closeDialog: closeDialog,
        dismissDialog: dismissDialog,
        disposeDialog: disposeDialog,
        retryDialog: retryDialog,
        deferPlan: deferPlan,
        confirmDelete: confirmDelete,
        setDialogMode: setDialogMode,
        setDialogForce: setDialogForce,
        setDialogPermAck: setDialogPermAck,
        setDialogSelection: setDialogSelection,
        setDialogNodeSelection: setDialogNodeSelection,
        toggleDialogGroup: toggleDialogGroup,
        invertDialogTargetSelection: invertDialogTargetSelection,
        setIncludeDescendants: setIncludeDescendants,
        selectAllDialogTargets: selectAllDialogTargets,
        setIncludeSessions: setIncludeSessions,
        setTypedText: setTypedText,
        openTarget: openTarget,
        trimToPlanLimit: trimToPlanLimit,
        undoLastDelete: undoLastDelete,
        cancelUndo: cancelUndo,
        reviewFailedItems: reviewFailedItems,
        pauseDoneDismiss: pauseDoneDismiss,
        resumeDoneDismiss: resumeDoneDismiss,
        requestClearStop: requestClearStop,
        refreshAfterTimeout: refreshAfterTimeout,
      }
    }
    /**
     * Per-request-family lifetime bookkeeping for the settings page: one abortable
     * controller per family, a monotonic token so a superseded response is dropped,
     * and one dispose that cancels everything. This replaces the hand-written
     * `begin`/`release`/`seq` boilerplate each loader used to carry.
     * @returns {{ begin: Function, stale: Function, end: Function, dispose: Function }}
     */
    function createRequestTracker() {
      const controllers = {}
      const sequences = {}
      return {
        /** Start (and abort the previous) request for one family. */
        begin: function (family) {
          const key = typeof family === 'string' && family !== '' ? family : 'default'
          const previous = controllers[key]
          if (previous) { try { previous.abort() } catch (error) { /* ignore */ } }
          const controller = new AbortController()
          controllers[key] = controller
          sequences[key] = (sequences[key] || 0) + 1
          return { key: key, controller: controller, seq: sequences[key] }
        },
        /** True when a newer request has since started (the response must be ignored). */
        stale: function (handle) {
          return !handle || controllers[handle.key] !== handle.controller || sequences[handle.key] !== handle.seq
        },
        /** Release the controller slot if this handle is still the current one. */
        end: function (handle) {
          if (!handle) return
          if (controllers[handle.key] === handle.controller) controllers[handle.key] = null
        },
        /** Abort and invalidate every family (page unmount). */
        dispose: function () {
          const keys = Object.keys(controllers)
          for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i]
            sequences[key] = (sequences[key] || 0) + 1
            const controller = controllers[key]
            delete controllers[key]
            if (controller) { try { controller.abort() } catch (error) { /* ignore */ } }
          }
        },
      }
    }

    /**
     * Settings-page store factory, one per mounted page (SPEC §10): inventory, measurement,
     * trash, deferred queue, retained list, cleanup settings and audit. Fetch lifetimes use
     * `createRequestTracker`; the store itself is plain immutable state.
     * @param {{ t: Function, notifyMutation: Function }} deps - wiring.
     * @returns {object} page store handle.
     */
    function createPageStore(deps) {
      const t = deps.t
      const notifyMutation = deps.notifyMutation
      // Shared, page-independent capability facts: the review dialog (which can open from a
      // context menu without this page) reads the same snapshot when it opens.
      const capabilities = deps.capabilities && typeof deps.capabilities === 'object'
        ? deps.capabilities
        : { usage: false, projectionCache: false, openPath: false }
      const catalogApi = deps.catalog && typeof deps.catalog.getSnapshot === 'function' ? deps.catalog : null
      const scheduleRestoreRefresh = typeof deps.scheduleRestoreRefresh === 'function' ? deps.scheduleRestoreRefresh : null
      // 0.6.3 G: a reopened settings page returns to the last tab/sort/filter/limit; each stored
      // field is validated independently (see readPagePrefs).
      const pageStore = createStore(Object.assign(initialPageState(), readPagePrefs()))
      // One tracker for every request family (inventory/trash/deferred/settings/...):
      // it owns the AbortController per family and drops superseded responses by token.
      const requests = createRequestTracker()
      let actionNoticeSeq = 0
      let deferredNoticeSeq = 0
      let retainedNoticeSeq = 0
      let deferredFocusSeq = 0
      let retainedFocusSeq = 0
      let disposed = false
      let lastDeferredAction = null
      let lastRetainedAction = null
      // The retry closure remembers the operation AND the re-entry point,
      // so `retryAction` re-runs through `runAction` (busy flag, abort handle,
      // one in-flight request, reload on success) instead of a bare fetch.
      let lastAction = null
      let trashQueryTimer = null
      // Session usage (SPEC §10 "Usage (0.6.0)"): ids waiting for a chunk, one in-flight request
      // at a time, plus the ids of the last failed chunk so the retry re-asks exactly those.
      let usageQueue = []
      let usageQueued = Object.create(null)
      let usageRequesting = false
      let usageFailedIds = []
      // Bumped whenever an in-flight usage walk is abandoned, so the aborted request can never
      // clear the flags of the request that replaced it (one in-flight request at a time).
      let usageGeneration = 0
      let lastOpenTarget = null
      let failedMeasure = null

      /** Drop a measurement only when its target is gone from the inventory. */
      function pruneMeasured(previous, alive) {
        const next = {}
        if (previous && typeof previous === 'object') {
          const keys = Object.keys(previous)
          for (let i = 0; i < keys.length; i += 1) {
            if (alive[keys[i]] === true) next[keys[i]] = previous[keys[i]]
          }
        }
        return next
      }

      /**
       * Abandon the usage walk (SPEC §10: abortable on unmount/refresh). The rows stay cached; the
       * reload that follows re-enqueues whatever the visible page still needs.
       */
      function abortUsageWalk() {
        usageGeneration += 1
        const handle = requests.begin('usage')
        requests.end(handle)
        usageQueue = []
        usageQueued = Object.create(null)
        usageRequesting = false
        if (pageStore.getSnapshot().usageLoading === true) pageStore.setState({ usageLoading: false })
      }

      function loadInventory() {
        // A refresh starts a new world: an in-flight usage fold may predate a changed log, so the
        // walk is abandoned and rebuilt against the fresh signatures after the inventory lands.
        abortUsageWalk()
        const handle = requests.begin('inventory')
        const controller = handle.controller
        pageStore.setState({ inventoryLoading: true, inventoryError: null })
        return request(ROUTE.inventory, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            pageStore.setState({ inventoryLoading: false, inventoryError: toApiError(envelope) })
            loadRestoredTabAfterInventoryFailure()
            return
          }
          const inventory = normalizeInventory(envelope)
          // The review dialog reads the shared capability snapshot when it opens; refresh it here
          // so a settings-page review knows whether the Host can open folders (SPEC §3).
          capabilities.usage = inventory.capabilities.usage
          capabilities.projectionCache = inventory.capabilities.projectionCache
          capabilities.openPath = inventory.capabilities.openPath
          if (trashNeedsSettings(trashOf(inventory))) ensureSettingsLoaded()
          pageStore.setState(function (current) {
            const workspaceIds = {}
            for (let i = 0; i < inventory.workspaces.length; i += 1) workspaceIds[inventory.workspaces[i].id] = true
            // A persisted workspace filter can name a workspace this profile no longer has (deleted
            // elsewhere, different profile, stale localStorage). Falling back to "all workspaces" is
            // better than a select whose value matches no option and a list that can only be empty.
            const workspaceFilterValid = current.sessionWorkspace === SESSION_WORKSPACE_ANY
              || current.sessionWorkspace === SESSION_WORKSPACE_UNGROUPED
              || workspaceIds[current.sessionWorkspace] === true
            const sessionIds = {}
            for (let i = 0; i < inventory.sessions.length; i += 1) sessionIds[inventory.sessions[i].id] = true
            const measured = current.measured || {}
            // F8: a queue that emptied elsewhere must not leave an armed "cancel all"
            // behind — it would let one later click cancel a newly queued batch.
            const deferredCount = inventory.deferred && typeof inventory.deferred.count === 'number'
              ? inventory.deferred.count
              : 0
            const deferredConfirm = deferredCount === 0 ? null : current.deferredConfirm
            // A suggested-purge arm only makes sense while the capacity warning exists.
            const capacityWarning = !!(inventory.trash && inventory.trash.overCapacity)
            const confirmPurge = current.confirmPurge === 'suggest' && !capacityWarning ? null : current.confirmPurge
            // SPEC §10 "Usage": a cached fold is discarded for a Session whose `eventCount`/
            // `sizeBytes` changed (the Host re-folds on the same key, §5.11); a vanished Session
            // drops its row entirely.
            const usage = {}
            const usageSignatures = {}
            const usageFailed = {}
            const rawUsage = current.usage && typeof current.usage === 'object' ? current.usage : {}
            const rawSignatures = current.usageSignatures && typeof current.usageSignatures === 'object' ? current.usageSignatures : {}
            const rawFailedUsage = current.usageFailed && typeof current.usageFailed === 'object' ? current.usageFailed : {}
            for (let i = 0; i < inventory.sessions.length; i += 1) {
              const session = inventory.sessions[i]
              if (!session || typeof session.id !== 'string') continue
              const signature = usageSignatureOf(session) || 'unknown'
              usageSignatures[session.id] = signature
              if (rawSignatures[session.id] === signature && rawUsage[session.id] !== undefined) {
                usage[session.id] = rawUsage[session.id]
              }
              if (rawSignatures[session.id] === signature && rawFailedUsage[session.id] !== undefined) {
                usageFailed[session.id] = rawFailedUsage[session.id]
              }
            }
            return Object.assign({}, current, {
              inventoryLoading: false,
              inventoryError: null,
              inventory: inventory,
              confirmPurge: confirmPurge,
              confirmPurgeAt: confirmPurge === current.confirmPurge ? current.confirmPurgeAt : 0,
              measured: {
                workspaces: pruneMeasured(measured.workspaces, workspaceIds),
                sessions: pruneMeasured(measured.sessions, sessionIds),
              },
              selected: current.selected.filter(function (id) { return workspaceIds[id] === true }),
              selectedSessions: current.selectedSessions.filter(function (id) { return sessionIds[id] === true }),
              // A pruned list can no longer be at the cap; never leave a stale "selection is full"
              // warning behind after the inventory shrank under it.
              selectionNotice: current.selectionNotice === true && (
                current.selected.filter(function (id) { return workspaceIds[id] === true }).length >= MAX_PLAN_TARGETS
                || current.selectedSessions.filter(function (id) { return sessionIds[id] === true }).length >= MAX_PLAN_TARGETS
              ),
              deferredConfirm: deferredConfirm,
              deferredConfirmAt: deferredConfirm === current.deferredConfirm ? current.deferredConfirmAt : 0,
              usageAvailable: inventory.capabilities.usage ? current.usageAvailable : null,
              usageError: inventory.capabilities.usage ? current.usageError : null,
              sessionSort: !inventory.capabilities.usage && current.sessionSort === 'usage'
                ? 'newest'
                : current.sessionSort,
              sessionWorkspace: workspaceFilterValid ? current.sessionWorkspace : SESSION_WORKSPACE_ANY,
              usage: usage,
              usageSignatures: usageSignatures,
              usageFailed: usageFailed,
            })
          })
          // Do not leave a stale value in the persisted layout after the fallback above: the next
          // mount must not restore it again.
          writePagePrefs(pageStore.getSnapshot())
          // A restored tab (0.6.3 G) has to load its own data: the setters do that on a user click,
          // but the page can mount directly into Trash or Settings from `pagePrefs`.
          const activeTab = pageStore.getSnapshot()
          if (activeTab.tab === 'trash' && activeTab.trashLoaded !== true && activeTab.trashLoading !== true) {
            loadTrash()
          } else if (activeTab.tab === 'settings') {
            ensureSettingsLoaded()
          }
          // While usage is on, keep the visible rows fresh against the new inventory; the fold
          // cache above already dropped the rows whose signature changed.
          const snapshot = pageStore.getSnapshot()
          if (snapshot.usageEnabled === true && snapshot.inventory && snapshot.inventory.capabilities.usage === true) {
            const visible = visibleSessionRows(snapshot, catalogApi ? catalogApi.getSnapshot() : null)
            enqueueUsageFor(visible.map(function (session) { return session.id }))
          }
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({ inventoryLoading: false, inventoryError: { transport: 'network' } })
          loadRestoredTabAfterInventoryFailure()
        })
      }

      /**
       * A tab restored from pagePrefs still needs its own data even when the inventory request
       * failed; otherwise it would sit on an endless skeleton with no reason shown. Both inventory
       * failure shapes (`{ok:false}` and a network throw) call this.
       */
      function loadRestoredTabAfterInventoryFailure() {
        const snapshot = pageStore.getSnapshot()
        if (snapshot.tab === 'trash' && snapshot.trashLoaded !== true && snapshot.trashLoading !== true) {
          loadTrash()
        } else if (snapshot.tab === 'settings') {
          ensureSettingsLoaded()
        }
      }

      /**
       * A failed list reload cannot validate the entries behind a pending confirmation. Drop every
       * armed purge state (including an in-flight empty-trash preview) instead of leaving a stale
       * confirmation on screen or behind the error banner.
       */
      function failTrashLoad(error) {
        setConfirmPurge(null)
        pageStore.setState({ trashLoading: false, trashError: error })
      }

      function loadTrash() {
        if (trashQueryTimer !== null) {
          clearTimeout(trashQueryTimer)
          trashQueryTimer = null
        }
        const handle = requests.begin('trash')
        const controller = handle.controller
        const state = pageStore.getSnapshot()
        const query = { offset: state.trashOffset, limit: TRASH_PAGE_SIZE, sort: state.trashSort, query: state.trashQuery.trim() }
        pageStore.setState({ trashLoading: true, trashError: null })
        return request(ROUTE.trashList, query, controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            failTrashLoad(toApiError(envelope))
            return
          }
          const trash = normalizeTrash(envelope)
          const total = trash.totals.entries
          if (query.offset > 0 && trash.entries.length === 0 && Number.isSafeInteger(total) && total <= query.offset) {
            pageStore.setState({ trashOffset: Math.floor(Math.max(0, total - 1) / TRASH_PAGE_SIZE) * TRASH_PAGE_SIZE })
            return loadTrash()
          }
          pageStore.setState(function (current) {
            // If the armed entry disappeared (restored elsewhere / refreshed
            // away), disarm instead of leaving an invisible pending confirmation.
            let confirmPurge = current.confirmPurge
            if (confirmPurge !== null && !['all', 'suggest', 'retry'].includes(confirmPurge)) {
              const entries = Array.isArray(trash.entries) ? trash.entries : []
              let found = false
              for (let i = 0; i < entries.length; i += 1) {
                if (String(entries[i].id) === String(confirmPurge)) { found = true; break }
              }
              if (!found) confirmPurge = null
            }
            return Object.assign({}, current, {
              trashLoading: false,
              trashError: null,
              trashLoaded: true,
              trash: trash,
              confirmPurge: confirmPurge,
              confirmPurgeAt: confirmPurge === current.confirmPurge ? current.confirmPurgeAt : 0,
            })
          })
          const inventoryTrash = trashOf(pageStore.getSnapshot().inventory)
          if (trashNeedsSettings(inventoryTrash)) ensureSettingsLoaded()
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          failTrashLoad({ transport: 'network' })
        })
      }

      function resetTrashScope() {
        setConfirmPurge(null)
        lastAction = null
        pageStore.setState({ actionError: null, actionNotice: null })
      }

      function setTrashQuery(value) {
        const query = String(value || '').slice(0, SESSION_SEARCH_MAX)
        const state = pageStore.getSnapshot()
        if (state.actionBusy || query === state.trashQuery) return
        resetTrashScope()
        requests.end(requests.begin('trash'))
        pageStore.setState({ trashQuery: query, trashOffset: 0, trashLoading: true, trashError: null })
        if (trashQueryTimer !== null) clearTimeout(trashQueryTimer)
        trashQueryTimer = setTimeout(loadTrash, TRASH_QUERY_DEBOUNCE_MS)
      }

      function setTrashSort(sort) {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || !['newest', 'oldest', 'largest', 'title'].includes(sort) || state.trashSort === sort) return
        resetTrashScope()
        pageStore.setState({ trashSort: sort, trashOffset: 0 })
        return loadTrash()
      }

      function setTrashOffset(offset) {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading || !Number.isSafeInteger(offset) || offset < 0 || offset === state.trashOffset) return
        resetTrashScope()
        pageStore.setState({ trashOffset: offset })
        return loadTrash()
      }

      /** Load the queued-deletion entries (lazy: only when the notice is expanded). */
      function loadDeferred() {
        const handle = requests.begin('deferred')
        const controller = handle.controller
        pageStore.setState({ deferredLoading: true, deferredError: null })
        return request(ROUTE.deferredList, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            pageStore.setState({ deferredLoading: false, deferredError: toApiError(envelope) })
            return
          }
          const deferred = normalizeDeferredList(envelope)
          pageStore.setState(function (current) {
            // If the armed entry vanished (cancelled elsewhere / reloaded) or the
            // whole queue is gone, disarm; a stale arm must not cancel a new queue.
            let deferredConfirm = current.deferredConfirm
            if (deferredConfirm !== null && deferred.entries.length === 0) deferredConfirm = null
            if (deferredConfirm !== null && deferredConfirm !== 'all') {
              let found = false
              for (let i = 0; i < deferred.entries.length; i += 1) {
                if (deferred.entries[i].id === deferredConfirm) { found = true; break }
              }
              if (!found) deferredConfirm = null
            }
            // The retained arm dies with its entry (forgot elsewhere / reloaded away).
            let retainedConfirm = current.retainedConfirm
            if (retainedConfirm !== null && retainedConfirm !== undefined) {
              let retainedFound = false
              for (let i = 0; i < deferred.retained.length; i += 1) {
                if (deferred.retained[i].id === retainedConfirm.id) { retainedFound = true; break }
              }
              if (!retainedFound) retainedConfirm = null
            }
            return Object.assign({}, current, {
              deferredLoading: false,
              deferredError: null,
              deferredLoaded: true,
              deferred: deferred,
              deferredConfirm: deferredConfirm,
              deferredConfirmAt: deferredConfirm === current.deferredConfirm ? current.deferredConfirmAt : 0,
              retainedConfirm: retainedConfirm,
              retainedConfirmAt: retainedConfirm === current.retainedConfirm ? current.retainedConfirmAt : 0,
            })
          })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({ deferredLoading: false, deferredError: { transport: 'network' } })
        })
      }

      // ---- cleanup wizard (SPEC §4.9) ------------------------------------------
      let wizardDebounceTimer = null
      let wizardRequestKey = null
      let wizardNoticeSeq = 0
      let wizardFocusSeq = 0
      /**
       * One-click common rules (0.6.5). They are presets, not cumulative tweaks: applying one
       * resets the other candidate filters so the result is what the label promises.
       */
      const WIZARD_QUICK_RULES = {
        archivedInactive: { archived: 'only', inactiveForDays: '90' },
        largeUnpinned: { minBytesMb: '100', excludePinned: true },
      }

      function clearWizardDebounce() {
        if (wizardDebounceTimer !== null) {
          clearTimeout(wizardDebounceTimer)
          wizardDebounceTimer = null
        }
      }

      function abortWizardPreview() {
        wizardRequestKey = null
        const handle = requests.begin('candidates')
        requests.end(handle)
      }

      /**
       * A rule or page change must never leave the previous page confirmable: drop the rows and the
       * page-scoped selection at once, before the debounce elapses or a slow request answers.
       */
      function invalidateWizardPreview() {
        clearWizardDebounce()
        abortWizardPreview()
        pageStore.setState(function (current) {
          return Object.assign({}, current, {
            wizardPreview: Object.assign(initialWizardPreview(), { status: 'loading' }),
            wizardSelected: [],
          })
        })
      }

      /** Open the inline wizard with fresh rules; the first preview is immediate. */
      function openWizard() {
        clearWizardDebounce()
        abortWizardPreview()
        wizardFocusSeq += 1
        const { sessionWorkspace, sessionFilter } = pageStore.getSnapshot()
        const filters = defaultWizardFilters()
        if (sessionWorkspace !== SESSION_WORKSPACE_UNGROUPED) filters.workspaceId = sessionWorkspace
        if (sessionFilter === 'active') filters.archived = 'exclude'
        if (sessionFilter === 'archived') filters.archived = 'only'
        pageStore.setState({
          wizardOpen: true,
          wizardFilters: filters,
          wizardSort: 'oldest',
          wizardOffset: 0,
          wizardSelected: [],
          wizardPreview: initialWizardPreview(),
          wizardNotice: null,
          wizardFocusRequest: { seq: wizardFocusSeq, target: 'panel' },
        })
        scheduleWizardPreview(0)
        return Promise.resolve()
      }

      function closeWizard() {
        clearWizardDebounce()
        abortWizardPreview()
        wizardFocusSeq += 1
        pageStore.setState({
          wizardOpen: false,
          wizardOffset: 0,
          wizardSelected: [],
          wizardPreview: initialWizardPreview(),
          wizardNotice: null,
          wizardFocusRequest: { seq: wizardFocusSeq, target: 'toggle' },
        })
        return Promise.resolve()
      }

      function clearWizardFocusRequest() {
        if (pageStore.getSnapshot().wizardFocusRequest === null) return
        pageStore.setState({ wizardFocusRequest: null })
      }

      function setWizardFilter(field, value) {
        const state = pageStore.getSnapshot()
        if (!state.wizardFilters || !Object.prototype.hasOwnProperty.call(state.wizardFilters, field)) return
        if (state.wizardFilters[field] === value) return Promise.resolve()
        pageStore.setState(function (current) {
          const filters = Object.assign({}, current.wizardFilters)
          filters[field] = value
          // Any rule change starts a new result set at its first page.
          return Object.assign({}, current, { wizardFilters: filters, wizardOffset: 0, wizardNotice: null })
        })
        invalidateWizardPreview()
        scheduleWizardPreview()
        return Promise.resolve()
      }

      function setWizardSort(sort) {
        if (sort !== 'oldest' && sort !== 'largest') return
        if (pageStore.getSnapshot().wizardSort === sort) return
        pageStore.setState({ wizardSort: sort, wizardOffset: 0, wizardNotice: null })
        invalidateWizardPreview()
        scheduleWizardPreview()
        return Promise.resolve()
      }

      /** Apply one of the common rules as a complete preset. */
      function applyWizardQuickRule(rule) {
        const patch = WIZARD_QUICK_RULES[rule]
        if (!patch) return Promise.resolve()
        pageStore.setState(function (current) {
          return Object.assign({}, current, {
            wizardFilters: Object.assign(defaultWizardFilters(), patch, { workspaceId: current.wizardFilters.workspaceId }),
            wizardOffset: 0,
            wizardNotice: null,
          })
        })
        invalidateWizardPreview()
        scheduleWizardPreview()
        return Promise.resolve()
      }

      /** Fetch one page of the current result set; a page change is immediate, not debounced. */
      function setWizardPage(offset) {
        const state = pageStore.getSnapshot()
        if (state.wizardOpen !== true) return Promise.resolve()
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return Promise.resolve()
        if (offset === (typeof state.wizardOffset === 'number' ? state.wizardOffset : 0)) return Promise.resolve()
        pageStore.setState({ wizardOffset: offset, wizardNotice: null })
        invalidateWizardPreview()
        scheduleWizardPreview(0)
        return Promise.resolve()
      }

      function scheduleWizardPreview(delay) {
        clearWizardDebounce()
        const wait = typeof delay === 'number' ? delay : WIZARD_DEBOUNCE_MS
        wizardDebounceTimer = setTimeout(function () {
          wizardDebounceTimer = null
          runWizardPreview()
        }, wait)
      }

      /** Ask the Host for candidate rows; abortable, deduped and debounced. */
      function runWizardPreview() {
        if (disposed) return Promise.resolve()
        const state = pageStore.getSnapshot()
        if (state.wizardOpen !== true) return Promise.resolve()
        const requestedOffset = typeof state.wizardOffset === 'number' && Number.isSafeInteger(state.wizardOffset) && state.wizardOffset > 0
          ? state.wizardOffset
          : 0
        const validation = validateWizardForm(t, state.wizardFilters, state.wizardSort, state.inventory, requestedOffset)
        if (validation.ok !== true) {
          wizardRequestKey = null
          pageStore.setState({
            wizardPreview: Object.assign(initialWizardPreview(), {
              status: 'error',
              fieldErrors: validation.fieldErrors,
            }),
            wizardSelected: [],
          })
          return Promise.resolve()
        }
        const key = JSON.stringify(validation.request)
        const preview = state.wizardPreview
        if (key === wizardRequestKey && (preview.status === 'loading' || preview.status === 'ready')) return Promise.resolve()
        wizardRequestKey = key
        const handle = requests.begin('candidates')
        pageStore.setState(function (current) {
          return Object.assign({}, current, {
            wizardPreview: Object.assign({}, current.wizardPreview, { status: 'loading', error: null, fieldErrors: {} }),
          })
        })
        return request(ROUTE.candidates, validation.request, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport) {
            pageStore.setState({
              wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: { transport: envelope.transport } }),
              wizardSelected: [],
            })
            return
          }
          if (envelope.ok !== true) {
            const error = toApiError(envelope)
            const field = error.details && typeof error.details.field === 'string' && error.details.field !== ''
              ? error.details.field
              : null
            // The old validator reports unsupported filter names as `filters.<name>`. Keep the
            // user's selection intact and withhold review instead of rerunning a broader rule.
            if (error.code === 'BAD_REQUEST' && (field === 'filters.inactiveForDays' || field === 'filters.excludePinned')) {
              error.code = 'RULE_FILTERS_UNAVAILABLE'
            }
            if (error.code === 'BAD_REQUEST' && field !== null) {
              const formField = field === 'minBytes' ? 'minBytesMb' : field
              const fieldErrors = {}
              fieldErrors[formField] = settingsFieldError(t, error, field, wizardFieldLabel(t, field))
              pageStore.setState({
                wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: error, fieldErrors: fieldErrors }),
                wizardSelected: [],
              })
              return
            }
            pageStore.setState({
              wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: error }),
              wizardSelected: [],
            })
            return
          }
          const normalized = normalizeCandidates(envelope)
          wizardNoticeSeq += 1
          pageStore.setState({
            wizardPreview: {
              status: 'ready',
              candidates: normalized.candidates,
              total: normalized.total,
              // Older Hosts echo neither offset nor nextOffset; keep the requested page number.
              offset: normalized.offset === null ? requestedOffset : normalized.offset,
              nextOffset: normalized.nextOffset,
              totalComplete: normalized.totalComplete,
              truncated: normalized.truncated,
              totals: normalized.totals,
              activity: normalized.activity,
              filters: normalized.filters,
              sort: normalized.sort,
              error: null,
              fieldErrors: {},
            },
            wizardSelected: wizardDefaultSelection(normalized.candidates),
            wizardNotice: { seq: wizardNoticeSeq, kind: 'preview', count: normalized.total },
          })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({
            wizardPreview: Object.assign(initialWizardPreview(), { status: 'error', error: { transport: 'network' } }),
            wizardSelected: [],
          })
        })
      }

      function retryWizardPreview() {
        clearWizardDebounce()
        wizardRequestKey = null
        return runWizardPreview()
      }

      function toggleWizardCandidate(sessionId) {
        const state = pageStore.getSnapshot()
        if (state.wizardOpen !== true || typeof sessionId !== 'string' || sessionId === '') return
        if (!state.wizardPreview || state.wizardPreview.status !== 'ready') return
        const rows = Array.isArray(state.wizardPreview.candidates) ? state.wizardPreview.candidates : []
        let row = null
        for (let i = 0; i < rows.length; i += 1) {
          if (rows[i] && rows[i].id === sessionId) { row = rows[i]; break }
        }
        if (row === null || row.deletable !== true) return
        const selected = state.wizardSelected.slice()
        const index = selected.indexOf(sessionId)
        if (index >= 0) {
          selected.splice(index, 1)
        } else {
          if (selected.length >= WIZARD_TARGET_MAX) {
            wizardNoticeSeq += 1
            pageStore.setState({ wizardNotice: { seq: wizardNoticeSeq, kind: 'cap', count: WIZARD_TARGET_MAX } })
            return
          }
          selected.push(sessionId)
        }
        pageStore.setState({ wizardSelected: selected })
      }

      function selectAllWizardCandidates() {
        const state = pageStore.getSnapshot()
        if (!state.wizardPreview || state.wizardPreview.status !== 'ready') return
        pageStore.setState({ wizardSelected: wizardDefaultSelection(state.wizardPreview.candidates) })
      }

      function clearWizardSelection() {
        pageStore.setState({ wizardSelected: [] })
      }

      /** Choice → plan targets, in the preview's list order (never a direct delete). */
      function wizardTargets() {
        const state = pageStore.getSnapshot()
        const preview = state.wizardPreview
        if (!preview || preview.status !== 'ready') return []
        const rows = Array.isArray(preview.candidates) ? preview.candidates : []
        const selected = state.wizardSelected
        const chosen = {}
        for (let i = 0; i < selected.length; i += 1) chosen[selected[i]] = true
        const targets = []
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]
          if (!row || chosen[row.id] !== true || row.deletable !== true) continue
          targets.push({ kind: 'session', id: row.id })
        }
        return targets
      }

      function toggleDeferredExpanded() {
        const state = pageStore.getSnapshot()
        const expanded = state.deferredExpanded !== true
        pageStore.setState({ deferredExpanded: expanded, deferredConfirm: null, deferredConfirmAt: 0 })
        if (expanded && state.deferredLoaded !== true && state.deferredLoading !== true) loadDeferred()
        return Promise.resolve()
      }

      function setDeferredConfirm(value) {
        const next = value === undefined ? null : value
        pageStore.setState({
          deferredConfirm: next,
          deferredConfirmAt: next === null ? 0 : Date.now(),
        })
      }

      function toggleDeferredLastRunExpanded() {
        pageStore.setState(function (current) {
          return Object.assign({}, current, { deferredLastRunExpanded: current.deferredLastRunExpanded !== true })
        })
        return Promise.resolve()
      }

      /** Focus handoff consumed by the mounted page after a successful cancel. */
      function clearDeferredFocusRequest() {
        if (pageStore.getSnapshot().deferredFocusRequest === null) return
        pageStore.setState({ deferredFocusRequest: null })
      }

      function runDeferredCancel(entryIds) {
        if (pageStore.getSnapshot().deferredActionBusy) return Promise.resolve()
        // Keep the original body so a retry of a failed cancel is identical.
        lastDeferredAction = { entryIds: entryIds }
        const handle = requests.begin('deferredAction')
        const controller = handle.controller
        pageStore.setState({
          deferredActionBusy: entryIds === null ? 'all' : entryIds[0],
          deferredActionError: null,
          deferredNotice: null,
        })
        const payload = entryIds === null ? { all: true } : { entryIds: entryIds }
        return request(ROUTE.deferredCancel, payload, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({ deferredActionBusy: null, deferredActionError: { transport: envelope.transport }, deferredConfirm: null, deferredConfirmAt: 0 })
            return
          }
          if (!envelope || envelope.ok !== true) {
            pageStore.setState({ deferredActionBusy: null, deferredActionError: toApiError(envelope || {}), deferredConfirm: null, deferredConfirmAt: 0 })
            return
          }
          const cancelled = typeof envelope.cancelled === 'number' && isFinite(envelope.cancelled) && envelope.cancelled > 0
            ? Math.floor(envelope.cancelled)
            : 0
          deferredNoticeSeq += 1
          // F4: the clicked control (or the whole banner) can unmount under focus.
          // Compute where focus should land from the queue size this action leaves:
          // the Show/Hide toggle while the banner survives with a non-empty queue,
          // otherwise the page heading (both are persistent page-level controls).
          const before = pageStore.getSnapshot()
          const knownEntries = before.deferred && Array.isArray(before.deferred.entries) && before.deferredLoaded === true
            ? before.deferred.entries.length
            : null
          const inventoryCount = before.inventory && before.inventory.deferred && typeof before.inventory.deferred.count === 'number'
            ? before.inventory.deferred.count
            : 0
          const previousCount = knownEntries !== null ? knownEntries : inventoryCount
          const remaining = Math.max(0, previousCount - cancelled)
          deferredFocusSeq += 1
          pageStore.setState({
            deferredActionBusy: null,
            deferredActionError: null,
            deferredConfirm: null,
            deferredConfirmAt: 0,
            deferredNotice: { seq: deferredNoticeSeq, cancelled: cancelled },
            deferredFocusRequest: { seq: deferredFocusSeq, target: remaining > 0 ? 'toggle' : 'heading' },
          })
          loadInventory()
          if (pageStore.getSnapshot().deferredLoaded === true) loadDeferred()
        }).catch(function (error) {
          requests.end(handle)
          if (isAbortError(error)) return
          pageStore.setState({ deferredActionBusy: null, deferredActionError: { transport: 'network' }, deferredConfirm: null, deferredConfirmAt: 0 })
        })
      }

      function requestDeferredCancel(entryId) {
        const state = pageStore.getSnapshot()
        if (state.deferredActionBusy) return Promise.resolve()
        if (state.deferredConfirm === entryId) {
          // Two-step confirmation: the second click of a double click cannot cancel.
          if (Date.now() - (state.deferredConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runDeferredCancel([entryId])
        }
        setDeferredConfirm(entryId)
        return Promise.resolve()
      }

      function requestDeferredCancelAll() {
        const state = pageStore.getSnapshot()
        if (state.deferredActionBusy) return Promise.resolve()
        if (state.deferredConfirm === 'all') {
          if (Date.now() - (state.deferredConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runDeferredCancel(null)
        }
        setDeferredConfirm('all')
        return Promise.resolve()
      }

      function retryDeferredAction() {
        const action = lastDeferredAction
        if (!action) return Promise.resolve()
        return runDeferredCancel(action.entryIds)
      }

      /** Load `settings.get` (effective values + defaults + persisted flag). */
      function loadSettings() {
        // A save and a reload are different request families: a background refresh must never abort
        // an in-flight save (which used to leave `settingsSaving` stuck true). A save in progress also
        // owns the form, so a reload skips instead of racing it.
        if (pageStore.getSnapshot().settingsSaving === true) return Promise.resolve()
        const handle = requests.begin('settings-load')
        const controller = handle.controller
        pageStore.setState({ settingsLoading: true, settingsError: null, settingsErrorSource: null })
        return request(ROUTE.settingsGet, {}, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.transport || envelope.ok !== true) {
            pageStore.setState({
              settingsLoading: false,
              settingsLoaded: false,
              settingsError: toApiError(envelope),
              settingsErrorSource: 'load',
            })
            return
          }
          const normalized = normalizeSettings(envelope)
          pageStore.setState(function (current) {
            let dirty = false
            try {
              dirty = current.settingsForm !== null && current.settings !== null
                && settingsFormHasChanges(t, current.settingsForm, current.settings)
            } catch (error) { dirty = false }
            const next = {
              settingsLoading: false,
              settingsLoaded: true,
              settingsError: null,
              settingsErrorSource: null,
              settings: normalized.settings,
              settingsDefaults: normalized.defaults,
              settingsPersisted: normalized.persisted,
            }
            // A background refresh must not discard an unsaved draft: only a clean form is replaced.
            if (!dirty) {
              next.settingsForm = settingsFormFromValues(normalized.settings)
              next.settingsFieldErrors = {}
              next.settingsStatus = null
            }
            return Object.assign({}, current, next)
          })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({
            settingsLoading: false,
            settingsLoaded: false,
            settingsError: { transport: 'network' },
            settingsErrorSource: 'load',
          })
        })
      }

      /** Fetch the settings once, when the settings tab (or the retention banner) first needs them. */
      function ensureSettingsLoaded() {
        const state = pageStore.getSnapshot()
        if (state.settingsLoaded === true || state.settingsLoading === true) return Promise.resolve()
        return loadSettings()
      }

      /** One form field edit; clears that field's server error and any stale status line. */
      function setSettingsField(field, value) {
        const state = pageStore.getSnapshot()
        if (!state.settingsForm) return
        if (!Object.prototype.hasOwnProperty.call(state.settingsForm, field)) return
        pageStore.setState(function (current) {
          const form = Object.assign({}, current.settingsForm)
          form[field] = value
          const fieldErrors = Object.assign({}, current.settingsFieldErrors)
          delete fieldErrors[field]
          return Object.assign({}, current, {
            settingsForm: form,
            settingsFieldErrors: fieldErrors,
            settingsStatus: null,
            settingsError: null,
            settingsErrorSource: null,
          })
        })
      }

      function setSettingsBoolean(field, value) {
        if (SETTINGS_BOOLEAN_FIELDS.indexOf(field) === -1) return
        setSettingsField(field, value === true)
      }

      /** Validate client-side (SPEC §4.8), then persist only the changed fields. */
      function saveSettings() {
        const state = pageStore.getSnapshot()
        if (state.settingsSaving === true) return Promise.resolve()
        if (!state.settings || !state.settingsForm) return Promise.resolve()
        // P2-3 (0.7.0): a save owns the form from here on. Invalidate (and abort) any in-flight
        // background load now, so its older payload cannot overwrite the values this save writes
        // when that response settles later. `begin` bumps the load sequence and `end` releases its
        // controller slot; the superseded load sees `requests.stale(handle)` and drops its result.
        requests.end(requests.begin('settings-load'))
        const validated = validateSettingsForm(t, state.settingsForm, state.settings)
        if (Object.keys(validated.fieldErrors).length > 0) {
          pageStore.setState({ settingsLoading: false, settingsFieldErrors: validated.fieldErrors, settingsStatus: null, settingsError: null, settingsErrorSource: null })
          return Promise.resolve()
        }
        if (Object.keys(validated.patch).length === 0) {
          pageStore.setState({ settingsLoading: false, settingsFieldErrors: {}, settingsStatus: { kind: 'unchanged' } })
          return Promise.resolve()
        }
        const handle = requests.begin('settings-save')
        const controller = handle.controller
        pageStore.setState({
          settingsSaving: true,
          settingsLoading: false,
          settingsFieldErrors: {},
          settingsError: null,
          settingsErrorSource: null,
          settingsStatus: null,
        })
        return request(ROUTE.settingsSet, { patch: validated.patch }, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) {
            if (pageStore.getSnapshot().settingsSaving === true) pageStore.setState({ settingsSaving: false })
            return
          }
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({ settingsSaving: false, settingsError: { transport: envelope.transport }, settingsErrorSource: 'save' })
            return
          }
          if (!envelope || envelope.ok !== true) {
            const error = toApiError(envelope)
            const details = error.details
            const field = details && typeof details.field === 'string' && details.field !== '' ? details.field : null
            if (error.code === 'BAD_REQUEST' && field !== null) {
              const fieldErrors = {}
              fieldErrors[field] = settingsFieldError(t, error, field)
              pageStore.setState({ settingsSaving: false, settingsFieldErrors: fieldErrors, settingsError: null, settingsErrorSource: null })
              return
            }
            pageStore.setState({ settingsSaving: false, settingsError: error, settingsErrorSource: 'save' })
            return
          }
          const normalized = normalizeSettings(envelope)
          const nextSettings = Object.keys(normalized.settings).length > 0 ? normalized.settings : state.settings
          pageStore.setState(function (current) {
            return Object.assign({}, current, {
              settingsSaving: false,
              settingsError: null,
              settingsErrorSource: null,
              settings: nextSettings,
              settingsPersisted: normalized.persisted,
              settingsForm: settingsFormFromValues(nextSettings),
              settingsFieldErrors: {},
              settingsStatus: {
                kind: 'saved',
                persisted: normalized.persisted,
                persistError: normalized.persistError,
                warnings: normalized.warnings,
              },
            })
          })
          // The trash retention banner and the audit section read the live settings.
          loadInventory()
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) {
            if (pageStore.getSnapshot().settingsSaving === true) pageStore.setState({ settingsSaving: false })
            return
          }
          requests.end(handle)
          pageStore.setState({ settingsSaving: false, settingsError: { transport: 'network' }, settingsErrorSource: 'save' })
        })
      }

      /** Put the defaults into the form; the user still presses Save to persist them. */
      function resetSettings() {
        const state = pageStore.getSnapshot()
        if (!state.settingsDefaults) return Promise.resolve()
        pageStore.setState({
          settingsForm: settingsFormFromValues(state.settingsDefaults),
          settingsFieldErrors: {},
          settingsStatus: { kind: 'reset' },
          settingsError: null,
          settingsErrorSource: null,
        })
        return Promise.resolve()
      }

      /** Retry whichever settings request failed last (load or save). */
      function retrySettings() {
        const state = pageStore.getSnapshot()
        if (state.settingsErrorSource === 'save') return saveSettings()
        return loadSettings()
      }

      /** Arm then purge exactly the entries the Host suggested for the capacity warning. */
      function requestPurgeSuggested() {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading || state.trashQuery.trim() || state.trashError) return Promise.resolve()
        if (state.confirmPurge === 'suggest') {
          if (Date.now() - state.confirmPurgeAt < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runPurge({ entryIds: state.purgeSuggestedIds })
        }
        const trash = trashOf(state.inventory)
        const ids = trash && Array.isArray(trash.suggestedEntryIds) ? trash.suggestedEntryIds : []
        if (ids.length === 0) return Promise.resolve()
        setConfirmPurge('suggest')
        pageStore.setState({ purgeSuggestedIds: ids.slice() })
        return Promise.resolve()
      }

      function setRetainedConfirm(value) {
        const next = value === undefined ? null : value
        pageStore.setState({
          retainedConfirm: next,
          retainedConfirmAt: next === null ? 0 : Date.now(),
        })
      }

      /** Requeue one retained entry (`deferred.requeue`) or forget it (`deferred.cancel`). */
      function runRetainedAction(action, entryId) {
        if (pageStore.getSnapshot().retainedActionBusy) return Promise.resolve()
        if (typeof entryId !== 'string' || entryId === '') return Promise.resolve()
        lastRetainedAction = { action: action, entryId: entryId }
        const handle = requests.begin('retainedAction')
        const controller = handle.controller
        pageStore.setState({
          retainedActionBusy: { action: action, entryId: entryId },
          retainedActionError: null,
          retainedNotice: null,
          retainedConfirm: null,
          retainedConfirmAt: 0,
        })
        const path = action === 'requeue' ? ROUTE.deferredRequeue : ROUTE.deferredCancel
        return request(path, { entryIds: [entryId] }, controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({ retainedActionBusy: null, retainedActionError: { transport: envelope.transport }, retainedConfirm: null, retainedConfirmAt: 0 })
            return
          }
          if (!envelope || envelope.ok !== true) {
            pageStore.setState({ retainedActionBusy: null, retainedActionError: toApiError(envelope || {}), retainedConfirm: null, retainedConfirmAt: 0 })
            return
          }
          const changed = action === 'requeue'
            ? (typeof envelope.requeued === 'number' && isFinite(envelope.requeued) ? envelope.requeued : 0)
            : (typeof envelope.cancelled === 'number' && isFinite(envelope.cancelled) ? envelope.cancelled : 0)
          retainedNoticeSeq += 1
          // The acted-on row disappears after the reload. Hand focus to the next
          // retained row's action, else the «上次未完成» heading, else the banner
          // toggle, else the page heading (consumed by the mounted page).
          const before = pageStore.getSnapshot().deferred
          const beforeRetained = before && Array.isArray(before.retained) ? before.retained : []
          let nextRetainedId = null
          for (let i = 0; i < beforeRetained.length; i += 1) {
            const record = beforeRetained[i]
            if (!record || record.id !== entryId) continue
            const next = beforeRetained[i + 1]
            nextRetainedId = next && typeof next.id === 'string' && next.id !== '' ? next.id : null
            break
          }
          pageStore.setState({
            retainedActionBusy: null,
            retainedActionError: null,
            retainedConfirm: null,
            retainedConfirmAt: 0,
            retainedNotice: { seq: retainedNoticeSeq, kind: action, count: changed },
          })
          loadInventory()
          const reload = pageStore.getSnapshot().deferredLoaded === true ? loadDeferred() : Promise.resolve()
          Promise.resolve(reload).then(function () {
            if (disposed) return
            retainedFocusSeq += 1
            pageStore.setState({ retainedFocusRequest: { seq: retainedFocusSeq, nextEntryId: nextRetainedId } })
          })
        }).catch(function (error) {
          requests.end(handle)
          if (isAbortError(error)) return
          pageStore.setState({ retainedActionBusy: null, retainedActionError: { transport: 'network' }, retainedConfirm: null, retainedConfirmAt: 0 })
        })
      }

      function requestRetainedRequeue(entryId) {
        const state = pageStore.getSnapshot()
        if (state.retainedActionBusy) return Promise.resolve()
        const armed = state.retainedConfirm
        if (armed && armed.action === 'requeue' && armed.id === entryId) {
          if (Date.now() - (state.retainedConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runRetainedAction('requeue', entryId)
        }
        setRetainedConfirm({ action: 'requeue', id: entryId })
        return Promise.resolve()
      }

      function requestRetainedForget(entryId) {
        const state = pageStore.getSnapshot()
        if (state.retainedActionBusy) return Promise.resolve()
        const armed = state.retainedConfirm
        if (armed && armed.action === 'forget' && armed.id === entryId) {
          if (Date.now() - (state.retainedConfirmAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runRetainedAction('forget', entryId)
        }
        setRetainedConfirm({ action: 'forget', id: entryId })
        return Promise.resolve()
      }

      function retryRetainedAction() {
        const action = lastRetainedAction
        if (!action) return Promise.resolve()
        return runRetainedAction(action.action, action.entryId)
      }

      /** Focus handoff consumed by the mounted page after a retained row disappears. */
      function clearRetainedFocusRequest() {
        if (pageStore.getSnapshot().retainedFocusRequest === null) return
        pageStore.setState({ retainedFocusRequest: null })
      }

      /** Acknowledge the one-time "last startup processed entries" notice. */
      function dismissAuditNotice(at) {
        acknowledgeAuditNotice(at)
        if (pageStore.getSnapshot().auditNoticeAck === at) return
        pageStore.setState({ auditNoticeAck: at })
      }

      /**
       * Measure the requested workspaces/Sessions in serial chunks (SPEC §4.2, 0.6.3 F).
       *
       * One request per `MEASURE_CHUNK_SIZE` ids keeps a 2000-Session page from becoming a single
       * minutes-long request: each finished chunk is merged into `measured` immediately and moves
       * `measureProgress`, so the page can show `done/total`, stop between chunks, and keep the
       * sizes it already has when a later chunk fails.
       * @param {{ workspaceIds?: string[], sessionIds?: string[] }} ids - ids to measure.
       * @returns {Promise<void>} resolves when the walk settles (complete, stopped or failed).
       */
      function measure(ids) {
        const state = pageStore.getSnapshot()
        if (state.measuring) return Promise.resolve()
        const requested = ids && typeof ids === 'object' ? ids : {}
        const workspaceIds = Array.isArray(requested.workspaceIds) ? requested.workspaceIds : []
        const sessionIds = Array.isArray(requested.sessionIds) ? requested.sessionIds : []
        if (workspaceIds.length === 0 && sessionIds.length === 0) return Promise.resolve()
        // One queue for both kinds: workspaces first, then Sessions. A chunk only names its own ids.
        const queue = []
        for (let i = 0; i < workspaceIds.length; i += 1) {
          if (typeof workspaceIds[i] === 'string' && workspaceIds[i] !== '') queue.push({ kind: 'workspace', id: workspaceIds[i] })
        }
        for (let i = 0; i < sessionIds.length; i += 1) {
          if (typeof sessionIds[i] === 'string' && sessionIds[i] !== '') queue.push({ kind: 'session', id: sessionIds[i] })
        }
        const total = queue.length
        if (total === 0) return Promise.resolve()
        failedMeasure = null
        const handle = requests.begin('measure')
        const controller = handle.controller
        let done = 0
        pageStore.setState({
          measuring: true,
          measureError: null,
          measureNotice: null,
          measureStopRequested: false,
          measureProgress: { done: 0, total: total },
        })

        /** Settle the walk once; every terminal path funnels through here. */
        function finish(patch) {
          if (requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState(Object.assign({ measuring: false, measureProgress: { done: done, total: total } }, patch))
        }

        function measureNextChunk() {
          if (requests.stale(handle)) return Promise.resolve()
          // Nothing left means the walk is complete: a stop that arrives after the last chunk has
          // nothing to stop and must not report a partial result.
          if (queue.length === 0) {
            finish({ measureNotice: null })
            return Promise.resolve()
          }
          if (pageStore.getSnapshot().measureStopRequested === true) {
            finish({ measureNotice: 'stopped' })
            return Promise.resolve()
          }
          const chunk = queue.splice(0, MEASURE_CHUNK_SIZE)
          const payload = {}
          const chunkWorkspaces = []
          const chunkSessions = []
          for (let i = 0; i < chunk.length; i += 1) {
            if (chunk[i].kind === 'workspace') chunkWorkspaces.push(chunk[i].id)
            else chunkSessions.push(chunk[i].id)
          }
          if (chunkWorkspaces.length > 0) payload.workspaceIds = chunkWorkspaces
          if (chunkSessions.length > 0) payload.sessionIds = chunkSessions
          function fail(error) {
            // Retry only the unfinished part of this scan, even after a filter or tab change.
            failedMeasure = { workspaceIds: chunkWorkspaces, sessionIds: chunkSessions }
            for (const item of queue) {
              if (item.kind === 'workspace') failedMeasure.workspaceIds.push(item.id)
              else failedMeasure.sessionIds.push(item.id)
            }
            finish({ measureError: error, measureNotice: null })
          }
          return request(ROUTE.measure, payload, controller.signal, LONG_REQUEST_TIMEOUT_MS).then(function (envelope) {
            if (requests.stale(handle)) return undefined
            if (envelope.transport || envelope.ok !== true) {
              // Keep what earlier chunks measured; the error banner offers the retry.
              fail(toApiError(envelope))
              return undefined
            }
            // Count what the Host actually returned, not what was requested: an unknown/vanished id
            // stays unmeasured, and the progress must not claim it was handled.
            const returnedWorkspaces = envelope.workspaces && typeof envelope.workspaces === 'object' ? envelope.workspaces : {}
            const returnedSessions = envelope.sessions && typeof envelope.sessions === 'object' ? envelope.sessions : {}
            for (let i = 0; i < chunk.length; i += 1) {
              const key = chunk[i].id
              if (chunk[i].kind === 'workspace') {
                if (Object.prototype.hasOwnProperty.call(returnedWorkspaces, key)) done += 1
              } else if (Object.prototype.hasOwnProperty.call(returnedSessions, key)) {
                done += 1
              }
            }
            pageStore.setState(function (current) {
              return Object.assign({}, current, {
                measureProgress: { done: done, total: total },
                measured: {
                  workspaces: Object.assign({}, current.measured.workspaces, envelope.workspaces || {}),
                  sessions: Object.assign({}, current.measured.sessions, envelope.sessions || {}),
                },
              })
            })
            return measureNextChunk()
          }).catch(function (error) {
            if (isAbortError(error) || requests.stale(handle)) return undefined
            fail({ transport: 'network' })
            return undefined
          })
        }

        return measureNextChunk()
      }

      /**
       * Stop the running measure walk between chunks (0.6.3 F). The chunk on the wire still lands
       * (its sizes are merged); the notice explains why the remaining rows stay unmeasured.
       */
      function stopMeasure() {
        const state = pageStore.getSnapshot()
        if (state.measuring !== true) return
        if (state.measureStopRequested === true) return
        pageStore.setState({ measureStopRequested: true })
      }

      function setWorkspaceSearch(value) {
        pageStore.setState({ workspaceSearch: value, selected: [], selectionNotice: false })
      }

      function setWorkspaceSort(value) {
        pageStore.setState({ workspaceSort: value === 'largest' ? 'largest' : 'registry' })
      }

      // Start a fresh list scope, even if the user previously searched this same workspace.
      function resetSessionFilters(workspaceId = SESSION_WORKSPACE_ANY) {
        pageStore.setState({
          sessionSearch: '', sessionFilter: 'all', sessionWorkspace: workspaceId,
          sessionLimit: SESSION_PAGE_SIZE, selectedSessions: [], selectionNotice: false,
        })
        persistPagePrefs()
      }

      function showWorkspaceSessions(id) {
        if (pageStore.getSnapshot().wizardOpen) closeWizard()
        clearWizardFocusRequest()
        resetSessionFilters(id)
        setTab('sessions')
      }

      // ---- session usage (SPEC §4.10 / §10 "Usage (0.6.0)") --------------------

      /** Sessions of the current inventory keyed by id (empty map before the first load). */
      function sessionsById(inventory) {
        const byId = Object.create(null)
        const sessions = inventory && Array.isArray(inventory.sessions) ? inventory.sessions : []
        for (let i = 0; i < sessions.length; i += 1) {
          if (sessions[i] && typeof sessions[i].id === 'string') byId[sessions[i].id] = sessions[i]
        }
        return byId
      }

      /** Is this Session's usage cached against the current `(eventCount, sizeBytes)` key? */
      function usageIsFresh(state, session) {
        if (!session || typeof state.usage !== 'object' || state.usage[session.id] === undefined) return false
        const signature = usageSignatureOf(session) || 'unknown'
        return state.usageSignatures[session.id] === signature
      }

      /**
       * Queue the usage fetch for these Session ids (≤ `USAGE_CHUNK_MAX` per request, one request
       * in flight). Rows already folded at the current signature are answered from memory; the
       * Host re-folds only changed logs (SPEC §5.11).
       */
      function enqueueUsageFor(ids) {
        if (disposed) return
        const state = pageStore.getSnapshot()
        if (state.usageEnabled !== true) return
        const inventory = state.inventory
        if (!inventory || !inventory.capabilities || inventory.capabilities.usage !== true) return
        const byId = sessionsById(inventory)
        const list = Array.isArray(ids) ? ids : []
        let queued = false
        for (let i = 0; i < list.length; i += 1) {
          const id = list[i]
          if (typeof id !== 'string' || id === '') continue
          const session = byId[id]
          if (!session || usageQueued[id] === true) continue
          if (usageIsFresh(state, session)) continue
          usageQueued[id] = true
          usageQueue.push(id)
          queued = true
        }
        if (queued) pumpUsage()
      }

      /** Put a failed chunk back at the front of the queue; the retry re-asks exactly it. */
      function requeueUsage(ids) {
        usageFailedIds = ids.slice()
        const restored = []
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i]
          if (typeof id !== 'string' || id === '') continue
          if (usageQueued[id] === true) continue
          usageQueued[id] = true
          restored.push(id)
        }
        usageQueue = restored.concat(usageQueue)
      }

      /** Send the next chunk; exactly one usage request may be in flight at a time. */
      function pumpUsage() {
        if (disposed || usageRequesting) return
        const state = pageStore.getSnapshot()
        if (state.usageEnabled !== true) return
        if (state.usageError !== null) return
        if (usageQueue.length === 0) return
        const chunk = usageQueue.splice(0, Math.min(USAGE_CHUNK_MAX, usageQueue.length))
        for (let i = 0; i < chunk.length; i += 1) delete usageQueued[chunk[i]]
        const handle = requests.begin('usage')
        const generation = usageGeneration
        usageRequesting = true
        pageStore.setState({ usageLoading: true })
        request(ROUTE.usage, { sessionIds: chunk }, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (disposed || requests.stale(handle) || generation !== usageGeneration) return
          requests.end(handle)
          usageRequesting = false
          if (envelope.transport) {
            requeueUsage(chunk)
            pageStore.setState({ usageLoading: false, usageError: { transport: envelope.transport } })
            return
          }
          if (envelope.ok !== true) {
            requeueUsage(chunk)
            pageStore.setState({ usageLoading: false, usageError: toApiError(envelope) })
            return
          }
          const normalized = normalizeUsageEnvelope(envelope)
          if (normalized.available === false) {
            // The Host cannot fold usage at all: hide every usage surface (SPEC §4.10/§10).
            usageQueue = []
            usageQueued = Object.create(null)
            usageFailedIds = []
            pageStore.setState(function (current) {
              return Object.assign({}, current, {
                usageLoading: false,
                usageAvailable: false,
                usage: {},
                usageSignatures: {},
                usageFailed: {},
                usageError: null,
                // The usage sort option disappears with the surfaces; never leave the select on a
                // value it no longer offers (SPEC §10).
                sessionSort: current.sessionSort === 'usage' ? 'newest' : current.sessionSort,
              })
            })
            return
          }
          pageStore.setState(function (current) {
            const byId = sessionsById(current.inventory)
            const usage = Object.assign({}, current.usage)
            const usageSignatures = Object.assign({}, current.usageSignatures)
            const usageFailed = Object.assign({}, current.usageFailed)
            for (let i = 0; i < chunk.length; i += 1) {
              const id = chunk[i]
              const row = normalized.usage[id]
              if (row !== undefined) {
                usage[id] = row
                delete usageFailed[id]
              } else {
                // Unknown (never a zero): the row renders the muted dash.
                delete usage[id]
                if (typeof normalized.failed[id] === 'string') usageFailed[id] = normalized.failed[id]
                else delete usageFailed[id]
              }
              const session = byId[id]
              usageSignatures[id] = session ? (usageSignatureOf(session) || 'unknown') : 'unknown'
            }
            return Object.assign({}, current, {
              usageLoading: false,
              usageAvailable: true,
              usageError: null,
              usage: usage,
              usageSignatures: usageSignatures,
              usageFailed: usageFailed,
            })
          })
          pumpUsage()
        }).catch(function (error) {
          if (disposed || isAbortError(error)) return
          if (requests.stale(handle) || generation !== usageGeneration) return
          requests.end(handle)
          usageRequesting = false
          requeueUsage(chunk)
          pageStore.setState({ usageLoading: false, usageError: { transport: 'network' } })
        })
      }

      /** Toggle the opt-in usage surfaces; the preference is plugin-owned and persisted (guarded). */
      function setUsageEnabled(enabled) {
        const value = enabled === true
        const state = pageStore.getSnapshot()
        if (state.usageEnabled === value) return Promise.resolve()
        writeBooleanPreference(USAGE_PREF_STORAGE_KEY, value)
        if (value !== true) {
          // Stop the walk but keep the folded rows cached for a later re-enable.
          usageGeneration += 1
          const handle = requests.begin('usage')
          requests.end(handle)
          usageQueue = []
          usageQueued = Object.create(null)
          usageFailedIds = []
          usageRequesting = false
          pageStore.setState({
            usageEnabled: false,
            usageLoading: false,
            usageError: null,
            sessionSort: state.sessionSort === 'usage' ? 'newest' : state.sessionSort,
          })
          return Promise.resolve()
        }
        // Re-probe `available` on every opt-in: a Host that answered `available: false` may have
        // gained the query seam in the meantime (and a fresh toggle is a user action, not a loop).
        pageStore.setState({ usageEnabled: true, usageAvailable: null, usageError: null })
        const visible = visibleSessionRows(pageStore.getSnapshot(), catalogApi ? catalogApi.getSnapshot() : null)
        enqueueUsageFor(visible.map(function (session) { return session.id }))
        return Promise.resolve()
      }

      /** Lazy hook for the mounted Sessions tab: fetch only the rows it is showing. */
      function ensureUsageFor(ids) {
        enqueueUsageFor(Array.isArray(ids) ? ids : [])
        return Promise.resolve()
      }

      /** Retry the chunk that failed; the list itself never blocks on a usage error. */
      function retryUsage() {
        const state = pageStore.getSnapshot()
        if (state.usageEnabled !== true) return Promise.resolve()
        const ids = usageFailedIds.slice()
        usageFailedIds = []
        pageStore.setState(function (current) {
          const usage = Object.assign({}, current.usage)
          const usageSignatures = Object.assign({}, current.usageSignatures)
          const usageFailed = Object.assign({}, current.usageFailed)
          for (let i = 0; i < ids.length; i += 1) {
            delete usage[ids[i]]
            delete usageSignatures[ids[i]]
            delete usageFailed[ids[i]]
          }
          return Object.assign({}, current, {
            usageLoading: false,
            usageError: null,
            usage: usage,
            usageSignatures: usageSignatures,
            usageFailed: usageFailed,
          })
        })
        // The failed chunk was put back on the queue by `requeueUsage`. Drain those exact entries
        // (and their queued flags) before re-enqueuing, or the retry would ask for every id twice.
        if (ids.length > 0) {
          const retried = Object.create(null)
          for (let i = 0; i < ids.length; i += 1) {
            retried[ids[i]] = true
            delete usageQueued[ids[i]]
          }
          usageQueue = usageQueue.filter(function (id) { return retried[id] !== true })
        }
        if (ids.length > 0) {
          enqueueUsageFor(ids)
        } else {
          const visible = visibleSessionRows(pageStore.getSnapshot(), catalogApi ? catalogApi.getSnapshot() : null)
          enqueueUsageFor(visible.map(function (session) { return session.id }))
        }
        pumpUsage()
        return Promise.resolve()
      }

      // ---- folder/cache opener (SPEC §4.11 / §10 "Open (0.6.0)") ----------------

      /**
       * Ask the Host to open the directory it resolves from this id. The payload is a kind plus
       * an id — never a path. Failures land in `openError` for the page-level inline banner.
       */
      function openPath(kind, id) {
        if (disposed) return Promise.resolve()
        if (kind !== 'workspace' && kind !== 'session' && kind !== 'trash' && kind !== 'cache') return Promise.resolve()
        const payload = { kind: kind }
        if (kind !== 'cache') {
          if (typeof id !== 'string' || id === '') return Promise.resolve()
          payload.id = id
        }
        lastOpenTarget = { kind: kind, id: kind === 'cache' ? '' : id }
        const handle = requests.begin('open')
        pageStore.setState({ openError: null })
        return request(ROUTE.open, payload, handle.controller.signal, REQUEST_TIMEOUT_MS).then(function (envelope) {
          if (disposed || requests.stale(handle)) return
          requests.end(handle)
          if (envelope && envelope.transport === undefined && envelope.ok === true) return
          pageStore.setState({ openError: toApiError(envelope) })
        }).catch(function (error) {
          if (disposed || isAbortError(error)) return
          if (requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({ openError: { transport: 'network' } })
        })
      }

      /** Re-issue the failed open through the same guarded path. */
      function retryOpen() {
        if (lastOpenTarget === null) return Promise.resolve()
        return openPath(lastOpenTarget.kind, lastOpenTarget.id)
      }

      /** Persist the layout-only page preferences after a setter changed them (0.6.3 G). */
      function persistPagePrefs() {
        writePagePrefs(pageStore.getSnapshot())
      }

      function setTab(tab) {
        if (tab !== 'workspaces' && tab !== 'sessions' && tab !== 'trash' && tab !== 'settings') return
        const state = pageStore.getSnapshot()
        if (state.tab === tab) return
        // Switching tabs disarms a pending permanent-delete confirmation and
        // drops an announcement from a previous action so a remount cannot repeat it.
        setConfirmPurge(null)
        pageStore.setState({
          tab: tab,
          actionError: null,
          actionNotice: null,
          // The inline open error belongs to the tab the user was on; leaving it clears the banner.
          openError: null,
          deferredConfirm: null,
          deferredConfirmAt: 0,
          retainedConfirm: null,
          retainedConfirmAt: 0,
        })
        if (tab === 'trash') {
          const next = pageStore.getSnapshot()
          if (!next.trashLoaded && next.trashLoading !== true) loadTrash()
          if (trashNeedsSettings(trashOf(next.inventory))) ensureSettingsLoaded()
        }
        if (tab === 'settings') ensureSettingsLoaded()
        persistPagePrefs()
      }

      /**
       * One plan holds at most 64 targets (SPEC §4.3), so the page refuses the 65th selected row
       * and raises a visible explanation instead of letting the review dead-end on
       * `TOO_MANY_TARGETS` after a full selection round trip.
       * @param {string[]} list - the selection list being extended.
       * @returns {boolean} true when the next add must be refused.
       */
      function selectionAtCap(list) {
        if (list.length < MAX_PLAN_TARGETS) return false
        pageStore.setState({ selectionNotice: true })
        return true
      }

      function toggleSelect(workspaceId) {
        const state = pageStore.getSnapshot()
        const index = state.selected.indexOf(workspaceId)
        const selected = state.selected.slice()
        if (index >= 0) selected.splice(index, 1)
        else {
          if (selectionAtCap(selected)) return
          selected.push(workspaceId)
        }
        pageStore.setState({ selected: selected, selectionNotice: false })
      }

      function clearSelection() {
        pageStore.setState({ selected: [], selectionNotice: false })
      }

      function toggleSessionSelect(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const state = pageStore.getSnapshot()
        const index = state.selectedSessions.indexOf(sessionId)
        const selectedSessions = state.selectedSessions.slice()
        if (index >= 0) selectedSessions.splice(index, 1)
        else {
          if (selectionAtCap(selectedSessions)) return
          selectedSessions.push(sessionId)
        }
        pageStore.setState({ selectedSessions: selectedSessions, selectionNotice: false })
      }

      function clearSessionSelection() {
        pageStore.setState({ selectedSessions: [], selectionNotice: false })
      }

      function setSessionSort(sort) {
        if (PAGE_PREFS_SORTS.indexOf(sort) === -1) return
        if (pageStore.getSnapshot().sessionSort === sort) return
        pageStore.setState({ sessionSort: sort })
        persistPagePrefs()
      }

      function setSessionFilter(filter) {
        if (filter !== 'all' && filter !== 'archived' && filter !== 'active') return
        if (pageStore.getSnapshot().sessionFilter === filter) return
        // Rows hidden by the new filter must not stay selected for a batch deletion the user can no
        // longer see in the list; the review would show them, but clearing is the least surprising.
        pageStore.setState({ sessionFilter: filter, sessionLimit: SESSION_PAGE_SIZE, selectedSessions: [], selectionNotice: false })
        persistPagePrefs()
      }

      /**
       * Free-text Sessions filter (title / id / cwd, case-insensitive). Changing it restarts paging
       * and drops the batch selection, for the same reason the workspace/archive filters do: a
       * selection made under another search must never be deleted unseen (SPEC §10).
       */
      function setSessionSearch(value) {
        const raw = typeof value === 'string' ? value : ''
        const next = raw.length > SESSION_SEARCH_MAX ? raw.slice(0, SESSION_SEARCH_MAX) : raw
        if (pageStore.getSnapshot().sessionSearch === next) return
        pageStore.setState({
          sessionSearch: next,
          sessionLimit: SESSION_PAGE_SIZE,
          selectedSessions: [],
          selectionNotice: false,
        })
      }

      /** Workspace filter for the Sessions tab; a narrower list restarts paging. */
      function setSessionWorkspace(workspace) {
        const value = typeof workspace === 'string' ? workspace : SESSION_WORKSPACE_ANY
        if (pageStore.getSnapshot().sessionWorkspace === value) return
        // A selection made under the previous workspace filter must not leak into a batch deletion
        // of the newly narrowed list (SPEC §10).
        pageStore.setState({ sessionWorkspace: value, sessionLimit: SESSION_PAGE_SIZE, selectedSessions: [], selectionNotice: false })
        persistPagePrefs()
      }

      /** The "show more" limit lives in the store, so a tab switch keeps it. */
      function showMoreSessions() {
        pageStore.setState(function (current) {
          const limit = typeof current.sessionLimit === 'number' && current.sessionLimit > 0
            ? current.sessionLimit
            : SESSION_PAGE_SIZE
          return Object.assign({}, current, { sessionLimit: limit + SESSION_PAGE_SIZE })
        })
        persistPagePrefs()
      }

      function setConfirmPurge(value) {
        const next = value === undefined ? null : value
        requests.end(requests.begin('purge-preview'))
        pageStore.setState({
          confirmPurge: next,
          confirmPurgeAt: next === null ? 0 : Date.now(),
          purgePreviewLoading: false,
          purgeReview: null,
          purgeSuggestedIds: [],
        })
      }

      function findTrashEntry(entryId) {
        const trash = pageStore.getSnapshot().trash
        const entries = trash && Array.isArray(trash.entries) ? trash.entries : []
        for (let i = 0; i < entries.length; i += 1) {
          if (String(entries[i].id) === String(entryId)) return entries[i]
        }
        return null
      }

      /**
       * Announced/visible notice for a successful restore/purge (SPEC §4.5).
       *
       * A 0.6.3 restore reports what happened beyond the rename: whether the workspace was
       * re-registered, whether pinned/archived state came back, and any warnings the Host could not
       * turn into a failure. Those travel with the notice so the UI never claims a clean restore
       * when part of the state was lost.
       */
      function makeActionNotice(kind, entryId, envelope) {
        actionNoticeSeq += 1
        if (kind === 'restore') {
          const entry = findTrashEntry(entryId)
          const title = entry
            ? (typeof entry.title === 'string' && entry.title !== '' ? entry.title : baseName(entry.originalPath))
            : ''
          const restoredTo = envelope && typeof envelope.restoredTo === 'string' ? envelope.restoredTo : ''
          const stateRestored = envelope && envelope.stateRestored && typeof envelope.stateRestored === 'object'
            ? envelope.stateRestored
            : null
          const warnings = []
          const rawWarnings = envelope && Array.isArray(envelope.warnings) ? envelope.warnings : []
          for (let i = 0; i < rawWarnings.length && warnings.length < TRASH_RESTORE_WARNINGS_MAX; i += 1) {
            const raw = rawWarnings[i]
            // Host warnings are `{ code, message }` objects so the client can localize the known ones;
            // a bare string from an older Host is still shown verbatim.
            if (typeof raw === 'string' && raw !== '') warnings.push({ code: '', message: raw })
            else if (raw && typeof raw === 'object' && typeof raw.message === 'string' && raw.message !== '') {
              warnings.push({ code: typeof raw.code === 'string' ? raw.code : '', message: raw.message })
            }
          }
          return {
            seq: actionNoticeSeq,
            kind: 'restored',
            title: title,
            restoredTo: restoredTo,
             reRegistered: !!(envelope && envelope.reRegistered === true),
             stateRestored: stateRestored,
             orderRestored: envelope.orderRestored === true || envelope.memberOrderRestored === true,
             membersRestored: envelope.membersRestored ?? null,
             workspaceAttached: envelope.workspaceAttached === true,
             warnings: warnings,
           }
         }
        const count = envelope && typeof envelope.purged === 'number' && isFinite(envelope.purged)
          ? envelope.purged
          : (entryId === 'all' ? 0 : 1)
        const failures = Array.isArray(envelope.results)
          ? envelope.results.filter(function (row) { return row && row.status === 'failed' && typeof row.id === 'string' })
          : []
        return {
          seq: actionNoticeSeq, kind: 'purged', count: count, failures: failures,
          missing: boundedCount(envelope.missing, 0),
          purgePlanId: envelope.retryable === true && typeof envelope.purgePlanId === 'string' ? envelope.purgePlanId : null,
        }
      }

      function runAction(kind, entryId, operation) {
        if (pageStore.getSnapshot().actionBusy) return Promise.resolve()
        lastAction = { kind: kind, entryId: entryId, operation: operation }
        const handle = requests.begin('action')
        const controller = handle.controller
        setConfirmPurge(null)
        pageStore.setState({ actionBusy: { kind: kind, entryId: entryId }, actionError: null, actionNotice: null })
        return operation(controller.signal).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope && envelope.transport) {
            pageStore.setState({
              actionBusy: null,
              actionError: { transport: envelope.transport },
              confirmPurge: null,
              confirmPurgeAt: 0,
            })
            return
          }
          if (!envelope || envelope.ok !== true) {
            pageStore.setState({
              actionBusy: null,
              actionError: toApiError(envelope || {}),
              confirmPurge: null,
              confirmPurgeAt: 0,
            })
            return
          }
          pageStore.setState({
            actionBusy: null,
            actionError: null,
            confirmPurge: null,
            confirmPurgeAt: 0,
            actionNotice: makeActionNotice(kind, entryId, envelope),
          })
          // Restoring a session changes the catalog the sidebar renders;
          // use the same refresh path a dialog delete uses. The mutation bump is
          // what reloads the mounted settings page (inventory + loaded trash), so
          // an extra explicit load here would double every request.
          const refreshPending = notifyMutation()
          // A restore can land while the catalog's single-flight refresh is already in flight; one
          // follow-up refresh after it settles makes sure the restored row appears without reload.
          if (kind === 'restore' && scheduleRestoreRefresh !== null) scheduleRestoreRefresh(refreshPending)
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          requests.end(handle)
          pageStore.setState({
            actionBusy: null,
            actionError: { transport: 'network' },
            confirmPurge: null,
            confirmPurgeAt: 0,
          })
        })
      }

      /**
       * Restore one trash entry (SPEC §4.5). `mode: 'sibling'` asks the Host to restore a workspace
       * directory next to the original as `"<name> (restored)"`; it is only offered for a
       * workspace-dir entry whose original path came back. A session never sends it (the Host
       * refuses: renaming a session directory breaks DSH's layout).
       */
      function restoreEntry(entryId, mode) {
        const body = { entryId: entryId }
        if (mode === 'sibling') body.restoreMode = 'sibling'
        return runAction('restore', entryId, function (signal) {
          return request(ROUTE.trashRestore, body, signal, REQUEST_TIMEOUT_MS)
        })
      }

      function runPurge(payload) {
        const reviewed = typeof payload.purgePlanId === 'string'
        return runAction('purge', reviewed ? 'all' : payload.entryIds[0], function (signal) {
          return request(reviewed ? ROUTE.trashPurgeReview : ROUTE.trashPurge, payload, signal, LONG_REQUEST_TIMEOUT_MS)
        })
      }

      function requestPurge(entryId) {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading) return Promise.resolve()
        if (state.confirmPurge === entryId) {
          // The second click of a double click cannot complete the
          // irreversible action; the confirmation only counts after the cooldown.
          if (Date.now() - (state.confirmPurgeAt || 0) < CONFIRM_COOLDOWN_MS) return Promise.resolve()
          return runPurge({ entryIds: [entryId] })
        }
        setConfirmPurge(entryId)
        return Promise.resolve()
      }

      function requestPurgeAll() {
        const state = pageStore.getSnapshot()
        if (state.actionBusy || state.trashLoading || state.purgePreviewLoading || state.trashQuery.trim() || state.trashError) return Promise.resolve()
        if (state.confirmPurge === 'all' && state.purgeReview && state.purgeReview.expiresAt > Date.now()) {
          if (Date.now() - state.confirmPurgeAt < CONFIRM_COOLDOWN_MS || state.purgeReview.entries === 0) return Promise.resolve()
           return runPurge({ purgePlanId: state.purgeReview.purgePlanId })
        }
        lastAction = { kind: 'purge-preview' }
        const handle = requests.begin('purge-preview')
        pageStore.setState({
          confirmPurge: 'all', confirmPurgeAt: 0, purgePreviewLoading: true,
          purgeReview: null, purgeSuggestedIds: [], actionError: null,
        })
         return request(ROUTE.trashPurgeReview, { preview: true }, handle.controller.signal, PLAN_TIMEOUT_MS).then(function (envelope) {
          if (requests.stale(handle)) return
          requests.end(handle)
          if (envelope.ok !== true || typeof envelope.purgePlanId !== 'string' || envelope.purgePlanId === ''
            || !Number.isSafeInteger(envelope.entries) || envelope.entries < 0
            || !Number.isFinite(envelope.expiresAt) || !Number.isFinite(envelope.bytes) || envelope.bytes < 0) {
            setConfirmPurge(null)
            pageStore.setState({ actionError: envelope.ok === true ? { transport: 'badResponse' } : toApiError(envelope) })
            return
          }
          pageStore.setState({ purgePreviewLoading: false, purgeReview: envelope, confirmPurgeAt: Date.now() })
        }).catch(function (error) {
          if (isAbortError(error) || requests.stale(handle)) return
          setConfirmPurge(null)
          pageStore.setState({ actionError: { transport: 'network' } })
        })
      }

      function retryPurgeFailures() {
        const state = pageStore.getSnapshot()
        const notice = state.actionNotice
        if (state.actionBusy || state.trashLoading || state.trashError || !notice || notice.kind !== 'purged' || notice.failures.length === 0) return Promise.resolve()
        if (state.confirmPurge !== 'retry') {
          setConfirmPurge('retry')
          return Promise.resolve()
        }
        if (Date.now() - state.confirmPurgeAt < CONFIRM_COOLDOWN_MS) return Promise.resolve()
        return runPurge(notice.purgePlanId !== null
          ? { purgePlanId: notice.purgePlanId }
          : { entryIds: notice.failures.map(function (row) { return row.id }) })
      }

      function retryAction() {
        const state = pageStore.getSnapshot()
        const action = lastAction
        if (!state.actionError) return Promise.resolve()
        if (action?.kind === 'purge-preview') {
          if (!state.trashError) return requestPurgeAll()
          // Recover the list first: the preview request is guarded by trashError, and replaying it
          // against an unreadable list would leave the Retry action silently inert. Only re-issue
          // the non-destructive preview if this exact error is still current after the reload.
          const failedError = state.actionError
          return loadTrash().then(function () {
            const current = pageStore.getSnapshot()
            if (current.trashError || current.actionError !== failedError || lastAction?.kind !== 'purge-preview') return undefined
            return requestPurgeAll()
          })
        }
        // A transport error may hide a successful deletion. Reconcile first, never replay it.
        if (action?.kind === 'purge') {
          resetTrashScope()
          return refresh()
        }
        if (!action || typeof action.operation !== 'function') return Promise.resolve()
        return runAction(action.kind, action.entryId, action.operation)
      }

      function refresh() {
        const state = pageStore.getSnapshot()
        const pending = [loadInventory()]
        if (state.tab === 'trash' || state.trashLoaded === true) pending.push(loadTrash())
        if (state.deferredLoaded === true) pending.push(loadDeferred())
        if (state.settingsLoaded === true) pending.push(loadSettings())
        return Promise.all(pending)
      }

      function disposePage() {
        disposed = true
        clearWizardDebounce()
        if (trashQueryTimer !== null) clearTimeout(trashQueryTimer)
        requests.dispose()
        usageGeneration += 1
        usageQueue = []
        usageQueued = Object.create(null)
        usageFailedIds = []
        usageRequesting = false
        lastAction = null
        lastDeferredAction = null
        lastRetainedAction = null
        lastOpenTarget = null
      }

      return {
        getSnapshot: pageStore.getSnapshot,
        subscribe: pageStore.subscribe,
        loadInventory: loadInventory,
        loadTrash: loadTrash,
        setTrashQuery: setTrashQuery,
        setTrashSort: setTrashSort,
        setTrashOffset: setTrashOffset,
        measure: measure,
        retryMeasure: function () { return measure(failedMeasure) },
        setWorkspaceSearch: setWorkspaceSearch,
        setWorkspaceSort: setWorkspaceSort,
        showWorkspaceSessions: showWorkspaceSessions,
        resetSessionFilters: resetSessionFilters,
        stopMeasure: stopMeasure,
        setTab: setTab,
        toggleSelect: toggleSelect,
        clearSelection: clearSelection,
        toggleSessionSelect: toggleSessionSelect,
        clearSessionSelection: clearSessionSelection,
        setSessionSort: setSessionSort,
        setSessionWorkspace: setSessionWorkspace,
        setSessionFilter: setSessionFilter,
        setSessionSearch: setSessionSearch,
        setUsageEnabled: setUsageEnabled,
        ensureUsageFor: ensureUsageFor,
        retryUsage: retryUsage,
        openPath: openPath,
        retryOpen: retryOpen,
        showMoreSessions: showMoreSessions,
        setConfirmPurge: setConfirmPurge,
        loadDeferred: loadDeferred,
        toggleDeferredExpanded: toggleDeferredExpanded,
        toggleDeferredLastRunExpanded: toggleDeferredLastRunExpanded,
        clearDeferredFocusRequest: clearDeferredFocusRequest,
        setDeferredConfirm: setDeferredConfirm,
        requestDeferredCancel: requestDeferredCancel,
        requestDeferredCancelAll: requestDeferredCancelAll,
        retryDeferredAction: retryDeferredAction,
        restoreEntry: restoreEntry,
        requestPurge: requestPurge,
        requestPurgeAll: requestPurgeAll,
        requestPurgeSuggested: requestPurgeSuggested,
        retryPurgeFailures: retryPurgeFailures,
        purgeNeedsRefresh: function () { return lastAction?.kind === 'purge' },
        retryAction: retryAction,
        loadSettings: loadSettings,
        ensureSettingsLoaded: ensureSettingsLoaded,
        setSettingsField: setSettingsField,
        setSettingsBoolean: setSettingsBoolean,
        saveSettings: saveSettings,
        resetSettings: resetSettings,
        retrySettings: retrySettings,
        setRetainedConfirm: setRetainedConfirm,
        requestRetainedRequeue: requestRetainedRequeue,
        requestRetainedForget: requestRetainedForget,
        retryRetainedAction: retryRetainedAction,
        clearRetainedFocusRequest: clearRetainedFocusRequest,
        dismissAuditNotice: dismissAuditNotice,
        openWizard: openWizard,
        closeWizard: closeWizard,
        setWizardFilter: setWizardFilter,
        applyWizardQuickRule: applyWizardQuickRule,
        setWizardSort: setWizardSort,
        setWizardPage: setWizardPage,
        retryWizardPreview: retryWizardPreview,
        toggleWizardCandidate: toggleWizardCandidate,
        selectAllWizardCandidates: selectAllWizardCandidates,
        clearWizardSelection: clearWizardSelection,
        wizardTargets: wizardTargets,
        clearWizardFocusRequest: clearWizardFocusRequest,
        refresh: refresh,
        dispose: disposePage,
      }
    }
    /**
     * The frozen slot registrations (SPEC §7): trash glyph, review dialog, settings page.
     * @param {object} ctx - client plugin context.
     * @param {object} api - injected api object.
     * @param {Function} t - bound translator.
     */
    function registerSlotEntries(ctx, api, t, expansion, headerFallback) {
      const slots = ctx.slots
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        slots.inject('contextMenu.icon', function () {
          return slots.register({ name: 'contextMenu.icon', key: 'cleanup.trash' }, CleanupTrashGlyph)
        })

        // SPEC §7 item 2: the review dialog.
        slots.inject('shell.overlay', function () {
          return slots.register({
            name: 'shell.overlay',
            id: 'dsh-cleanup-dialog',
            order: 900,
            locale: NS,
            inject: function () { return { api: api } },
          }, CleanupDialog)
        })

        // SPEC §7 item 3: the storage cleanup page.
        slots.inject('settings.section', function () {
          return slots.register({
            name: 'settings.section',
            id: 'cleanup',
            order: 85,
            label: function () { return t('section.label') },
            locale: NS,
            inject: function () { return { api: api } },
          }, CleanupPage)
        })

        // 0.7.0 (P2-7): the official DSH 0.4 sidebar workspace header action. `slots.inject` calls
        // this callback only when ui-workspace declares the slot; doing so clears the legacy DOM
        // fallback timer (older Hosts never call it and keep the fallback).
        try {
          slots.inject('sidebar.workspaces.header.action', function () {
            if (headerFallback && typeof headerFallback.markSlotRegistered === 'function') {
              headerFallback.markSlotRegistered()
            }
            return slots.register({
              name: 'sidebar.workspaces.header.action',
              id: 'dsh-cleanup-expand-all',
              order: 100,
              locale: NS,
              inject: function () { return { api: api, expansion: expansion } },
            }, WorkspaceHeaderAction)
          })
        } catch (error) {
          // An older Host may reject an unknown slot key outright instead of waiting for its
          // declaration. The DOM fallback (armed in apply) still provides the control there.
        }
      }
    }

    /**
     * The two dangerous context-menu contributions (SPEC §7 item 5). Labels are resolved
     * to strings at menu-open time because the host renders `MenuActionView.label`.
     * @param {object} ctx - client plugin context.
     * @param {{ t: Function, openDialog: Function, clearWorkspaceSessions: Function }} deps - wiring.
     */
    function registerMenuContributions(ctx, deps) {
      const t = deps.t
      const openDialog = deps.openDialog
      const clearWorkspaceSessions = deps.clearWorkspaceSessions
      const contextMenus = ctx.contextMenus
      if (contextMenus && typeof contextMenus.register === 'function') {
        // SPEC §7 item 5: session action. `resolve` receives the plain captured
        // value (never `.value`). MenuActionView.label is a string rendered as a
        // React child, so it is resolved here, on each menu opening, rather than
        // being a function (which React cannot render).
        ctx.effect(function () {
          return contextMenus.register({
            id: 'delete-session',
            target: 'session',
            order: 500,
            resolve: function (target) {
              if (!target || typeof target.sessionId !== 'string') return []
              return [{
                id: 'delete-session',
                label: t('menu.deleteSession'),
                danger: true,
                icon: { key: 'cleanup.trash' },
                separatorBefore: true,
                run: function () {
                  openDialog([{ kind: 'session', id: target.sessionId, title: target.displayTitle }])
                },
              }]
            },
          })
        }, 'dsh-cleanup: session menu action')

        ctx.effect(function () {
          return contextMenus.register({
            id: 'delete-workspace-dir',
            target: 'workspace',
            order: 400,
            resolve: function (target) {
              if (!target || typeof target.workspaceId !== 'string') return []
              return [{
                id: 'delete-workspace-dir',
                label: t('menu.deleteWorkspace'),
                danger: true,
                icon: { key: 'cleanup.trash' },
                run: function () {
                  openDialog([{
                    kind: 'workspace',
                    id: target.workspaceId,
                    title: target.displayTitle,
                    path: target.path,
                  }])
                },
              }]
            },
          })
        }, 'dsh-cleanup: workspace menu action')

        // SPEC §7 item 5: clear every Session log of a workspace without touching its folder.
        // The separator before this row groups both destructive actions at the bottom of the menu.
        ctx.effect(function () {
          return contextMenus.register({
            id: 'clear-workspace-sessions',
            target: 'workspace',
            order: 350,
            resolve: function (target) {
              if (!target || typeof target.workspaceId !== 'string') return []
              return [{
                id: 'clear-workspace-sessions',
                label: t('menu.clearWorkspaceSessions'),
                danger: true,
                icon: { key: 'cleanup.trash' },
                separatorBefore: true,
                run: function () {
                  if (typeof clearWorkspaceSessions === 'function') clearWorkspaceSessions(target)
                },
              }]
            },
          })
        }, 'dsh-cleanup: clear workspace sessions menu action')
      }
    }

    // ------------------------------------------------------------------ startup

    /**
     * Plugin entry (SPEC §7): register the locale dictionaries and slot/menu surfaces,
     * then hand every mounted component the same services and store factories.
     * @param {object} ctx - client plugin context.
     */
    function apply(ctx) {
      const locale = ctx && ctx.locale
      if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function') return

      const disposeStyles = installStyles()
      ctx.effect(function () { return disposeStyles }, 'dsh-cleanup: stylesheet')

      const t = registerLocale(ctx, locale)
      if (t === null) return

      // 0.4+ renders the expand/collapse-all toggle through the official sidebar header action
      // slot; the fallback helper arms the legacy DOM control only if that slot never declares
      // (0.7.0, P2-7). The shared expansion controller owns the workspace view-store subscription.
      const sidebarExpansion = createWorkspaceExpansionController(ctx, t)
      const sidebarFallback = createWorkspaceHeaderFallback(ctx, t, sidebarExpansion)
      ctx.effect(function () { return sidebarFallback.dispose }, 'dsh-cleanup: workspace header controls')

      const mutations = createMutationEmitter()
      const notifyMutation = createMutationNotifier(ctx, mutations)
      const catalog = createSessionCatalogBridge(ctx)
      // One shared capability snapshot: the settings page refreshes it on every inventory load,
      // and a review dialog snapshots it when it opens (a context-menu review may never mount
      // the page, in which case the surface stays hidden rather than guessing).
      const capabilities = { usage: false, projectionCache: false, openPath: false }
      const notifyToast = function (text, success, action) {
        const menus = ctx.contextMenus
        if (!menus || typeof menus.notify !== 'function') return false
        try {
          if (action && typeof action === 'object') menus.notify(text, success === true, action)
          else menus.notify(text, success === true)
          return true
        } catch (error) {
          // Feedback is best effort, but the caller must know it failed so a successful delete can
          // fall back to its done summary instead of closing with no confirmation (0.7.0, P2-4).
          return false
        }
      }
      const capabilityProbe = createCapabilityProbe(ctx, capabilities)
      ctx.effect(function () { return capabilityProbe.dispose }, 'dsh-cleanup: capability probe')
      const restoreRefresh = createRestoreRefreshScheduler(ctx)
      ctx.effect(function () { return restoreRefresh.dispose }, 'dsh-cleanup: session refresh follow-up')
      const dialog = createDialogController({
        ctx: ctx,
        t: t,
        mutations: mutations,
        notifyMutation: notifyMutation,
        capabilities: capabilities,
        notifyToast: notifyToast,
        scheduleRestoreRefresh: restoreRefresh.schedule,
      })
      const createPageStoreForMount = function () {
        return createPageStore({
          t: t,
          notifyMutation: notifyMutation,
          capabilities: capabilities,
          catalog: catalog,
          scheduleRestoreRefresh: restoreRefresh.schedule,
        })
      }
      const api = {
        t: t,
        dialogStore: dialog.store,
        mutations: mutations,
        catalog: { getSnapshot: catalog.getSnapshot, subscribe: catalog.subscribe },
        createPageStore: createPageStoreForMount,
        openDialog: dialog.openDialog,
        openWorkspaceClear: dialog.openWorkspaceClear,
        closeDialog: dialog.closeDialog,
        dismissDialog: dialog.dismissDialog,
        disposeDialog: dialog.disposeDialog,
        retryDialog: dialog.retryDialog,
        deferPlan: dialog.deferPlan,
        confirmDelete: dialog.confirmDelete,
        setDialogMode: dialog.setDialogMode,
        setDialogForce: dialog.setDialogForce,
        setDialogPermAck: dialog.setDialogPermAck,
        setIncludeSessions: dialog.setIncludeSessions,
        setDialogSelection: dialog.setDialogSelection,
        setDialogNodeSelection: dialog.setDialogNodeSelection,
        toggleDialogGroup: dialog.toggleDialogGroup,
        invertDialogTargetSelection: dialog.invertDialogTargetSelection,
        setIncludeDescendants: dialog.setIncludeDescendants,
        selectAllDialogTargets: dialog.selectAllDialogTargets,
        setTypedText: dialog.setTypedText,
        openTarget: dialog.openTarget,
        trimToPlanLimit: dialog.trimToPlanLimit,
        undoLastDelete: dialog.undoLastDelete,
        // 0.6.5: cancel a running restore walk, and re-review only the delete failures that never
        // moved (a fresh plan over their exact ids, never a replay of the consumed plan).
        cancelUndo: dialog.cancelUndo,
        reviewFailedItems: dialog.reviewFailedItems,
        pauseDoneDismiss: dialog.pauseDoneDismiss,
        resumeDoneDismiss: dialog.resumeDoneDismiss,
        requestClearStop: dialog.requestClearStop,
        refreshAfterTimeout: dialog.refreshAfterTimeout,
      }

      ctx.effect(function () {
        return function () {
          dialog.disposeDialog()
        }
      }, 'dsh-cleanup: dialog teardown')

      ctx.effect(function () {
        return catalog.dispose
      }, 'dsh-cleanup: session catalog bridge')

      /**
       * Context-menu entry "清空工作区会话…" (SPEC §7 item 5): pre-flight the workspace, then open
       * the ordinary review on its first batch. The dialog always opens (an empty or failed
       * pre-flight is shown inside it); only a malformed menu target answers with a toast.
       */
      function clearWorkspaceSessions(target) {
        const workspace = {
          id: target && typeof target.workspaceId === 'string' ? target.workspaceId : '',
          title: target && typeof target.displayTitle === 'string' ? target.displayTitle : '',
        }
        Promise.resolve(dialog.openWorkspaceClear(workspace)).then(function (outcome) {
          // Every other outcome is presented inside the dialog (empty pre-flight, failed pre-flight,
          // superseded); only a malformed menu target has nowhere else to go.
          if (outcome && outcome.ok !== true && outcome.reason === 'badTarget') {
            notifyToast(t('menu.clearWorkspaceSessions.failed'), false)
          }
        }).catch(function () {
          notifyToast(t('menu.clearWorkspaceSessions.failed'), false)
        })
      }

      registerSlotEntries(ctx, api, t, sidebarExpansion, sidebarFallback)
      registerMenuContributions(ctx, {
        t: t,
        openDialog: dialog.openDialog,
        clearWorkspaceSessions: clearWorkspaceSessions,
      })
    }

    function initialDialogState() {
      return {
        phase: 'idle',
        // Which surface opened the review: `overlay` for the context menus, `settings` for
        // the storage-cleanup page. Only the matching copy of the dialog renders it.
        surface: 'overlay',
        // Non-null while a workspace clear walks the workspace batch by batch (SPEC §7 item 5).
        clear: null,
        // Checked targets (`kind:id`). Only the checked ones are planned; the review can narrow
        // the selection before confirming, and a workspace clear keeps the pre-flight batch.
        selection: [],
        targets: [],
        mode: 'trash',
        includeSessions: true,
        includeDescendants: true,
        // Explicit force-delete review flag for idle sessions that are open in this app run. It is
        // reset for every new review and whenever the reviewed session set changes (SPEC §9).
        force: false,
        // 0.7.0 (P1-3): light acknowledgement for a permanent review covering more than one Session
        // log. UI-only: the controller resets it whenever the mode, selection, force or plan changes,
        // and the dialog disables its confirm button until it is ticked.
        permAck: false,
        plan: null,
        refreshing: false,
        typed: '',
        // True when a re-plan cleared the typed confirmation because `confirmation.expected`
        // changed; the review explains it instead of silently emptying the field (0.6.3 D).
        typedReset: false,
        error: null,
        failureStage: null,
        result: null,
        deferred: null,
        // 0.6.0 family tree: every Session item the plans returned that is not a reviewed row,
        // keyed by id, plus the explicitly checked node ids. `includeDescendants: true` means
        // "every node selected"; the two representations are kept in step by the controller.
        knownNodes: {},
        nodeSelection: [],
        // Presentation-only: which reviewed rows have their ride-along group expanded (`kind:id`).
        expandedGroups: {},
        // Capability snapshot taken when the review opened (the Host cannot open folders on all
        // platforms); the summary's open control is hidden when `openPath` is false.
        capabilities: { openPath: false },
        // A permanent review whose planned selection grew again falls back to trash; this notice
        // explains the mode change instead of sending a plan the Host would refuse (SPEC §9).
        modeNotice: false,
        modeNoticeReason: null,
        // The descendant switch was forced off because an un-checked subagent row must stay on
        // disk; the review explains it next to the switch (SPEC §9).
        descendantsAutoOff: false,
        // Legacy preserved-summary flag for the zero-item done fallback; clean results close with a
        // toast and partial/failed results stay open regardless (0.7.0).
        keepSummary: false,
        deletingStartedAt: null,
        // 0.6.3 undo: a trashed result can be reverted from the done view. `undoBusy` disables the
        // control while the restore walk runs, and `undoResult` replaces the delete summary with
        // what the undo actually restored (SPEC §9 "done").
        undoBusy: false,
        undoResult: null,
        // 0.6.5: per-entry restore outcome (status + failure reason). Kept beside `undoResult` so a
        // retry re-sends only the failed entries and never repeats a successful restore.
        undoEntries: [],
      }
    }

    function initialPageState() {
      return {
        inventory: null,
        inventoryLoading: true,
        inventoryError: null,
        measured: { workspaces: {}, sessions: {} },
        measuring: false,
        measureError: null,
        // 0.6.3 F: chunked measuring reports {done,total}, accepts a stop, and explains a stop.
        measureProgress: null,
        measureStopRequested: false,
        measureNotice: null,
        workspaceSearch: '',
        workspaceSort: 'registry',
        selected: [],
        selectedSessions: [],
        // Set when a selection click was refused because one plan holds at most 64 targets; the
        // page shows an explanation instead of silently ignoring the click (SPEC §4.3/§9).
        selectionNotice: false,
        sessionSort: 'newest',
        sessionWorkspace: SESSION_WORKSPACE_ANY,
        sessionFilter: 'all',
        sessionLimit: SESSION_PAGE_SIZE,
        // Sessions-tab free-text filter (title/id/cwd); an empty string means "no search".
        sessionSearch: '',
        // 0.6.0 usage opt-in (SPEC §10 "Usage (0.6.0)"): off by default, plugin-owned key.
        usageEnabled: readBooleanPreference(USAGE_PREF_STORAGE_KEY, false),
        usageAvailable: null,
        usage: {},
        usageSignatures: {},
        usageFailed: {},
        usageLoading: false,
        usageError: null,
        // 0.6.0 "Open" failure, shown as a page-level inline banner (SPEC §10 "Open (0.6.0)").
        openError: null,
        wizardOpen: false,
        wizardFilters: defaultWizardFilters(),
        wizardSort: 'oldest',
        // Real candidate pagination (0.6.5): the offset of the page currently requested.
        wizardOffset: 0,
        wizardPreview: initialWizardPreview(),
        wizardSelected: [],
        wizardNotice: null,
        wizardFocusRequest: null,
        tab: 'workspaces',
        trash: null,
        trashLoading: false,
        trashLoaded: false,
        trashError: null,
        trashQuery: '',
        trashSort: 'newest',
        trashOffset: 0,
        actionBusy: null,
        actionError: null,
        actionNotice: null,
        confirmPurge: null,
        confirmPurgeAt: 0,
        purgePreviewLoading: false,
        purgeReview: null,
        purgeSuggestedIds: [],
        deferred: null,
        deferredLoading: false,
        deferredLoaded: false,
        deferredError: null,
        deferredExpanded: false,
        deferredActionBusy: null,
        deferredActionError: null,
        deferredConfirm: null,
        deferredConfirmAt: 0,
        deferredNotice: null,
        deferredLastRunExpanded: false,
        deferredFocusRequest: null,
        retainedConfirm: null,
        retainedConfirmAt: 0,
        retainedActionBusy: null,
        retainedActionError: null,
        retainedNotice: null,
        retainedFocusRequest: null,
        settings: null,
        settingsDefaults: null,
        settingsPersisted: null,
        settingsLoading: false,
        settingsLoaded: false,
        settingsError: null,
        settingsErrorSource: null,
        settingsForm: null,
        settingsFieldErrors: {},
        settingsSaving: false,
        settingsStatus: null,
        auditNoticeAck: null,
      }
    }

    return { inject: ['slots', 'locale', 'contextMenus'], apply: apply }
  },
})

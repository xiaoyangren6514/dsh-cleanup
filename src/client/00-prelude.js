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

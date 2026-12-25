# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.7.1] - 2026-12-25

Patch release for 0.7.0 that fixes the GitHub Actions failures on Node 20/22 and Windows.

### Fixed

- **A hanging `AgentHandle.dispose()` now reaches its timeout even when nothing else keeps the
  process alive.** `createLiveSessionCloser` keeps its deadline timer referenced while the close is
  awaited. The previous unref'd timer let the event loop drain first on Node 20/22, so the awaited
  close never settled and the test runner cancelled the rest of `test/index.test.mjs`. The timeout
  still answers `IO_ERROR`, and a late dispose rejection remains handled.
- **The strict deferred-queue read test works on Windows.** It now uses a directory path (`EISDIR`
  on Windows, macOS and Linux) instead of a file as an intermediate path component, which Windows
  reports as `ENOENT` rather than `ENOTDIR`.

### Added

- **A cross-version regression test for the close deadline.** A child process with no other
  referenced handle awaits a hanging `dispose()`, so the event-loop dependency is covered on every
  Node version.

## [0.7.0] - 2026-12-25

Feature release on the 0.6.9 line for DSH 0.4.0-alpha.1, with `engines.dsh` at
`>=0.3.0-rc.1 <0.5.0`. A DSH 0.4 Workspace no longer carries a directory: its default environment
owns the main directory and may list more folders. Session-only delete reviews now default to
permanent deletion, fully successful deletions and clears close with a success toast, and this
release carries both 0.7.0 review passes: DSH 0.4 membership-based workspace sweeps (with the DSH
0.3 cwd-inside sweep preserved), official `reserveDeletion`/`capabilities().delete` Session
deletion **on the DSH 0.4 line from 0.4.0-alpha.1**, the historical open/close probe with its documented
cross-process window on DSH 0.3.x, detach/attach of Workspace membership, force semantics that
never override another Host's write claim, start-up queue hardening, richer audit records, a 1 MiB
request-body cap, and the confirmation/result/accessibility work. The only runtime-verified Host is
DSH 0.4.0-alpha.1; 0.3 support is the path model covered by unit tests. No HTTP route was removed
and the trash-metadata schema is unchanged.

### Fixed

- **Workspace rows and workspace deletion work on DSH 0.4.0-alpha.1 again.** The Host now reads the
  main directory from `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`
  and falls back to `Workspace.path` on DSH 0.3 and earlier. Inventory, planning, admission,
  execution, measurement, the folder opener, trash restore, and the deferred permanent-deletion anchor
  all use the same resolved main directory. On DSH 0.4.0-alpha.1 the inventory reports real workspace
  paths instead of the empty `PATH_NOT_ABSOLUTE` rows seen with 0.6.9.
- **No silent orphan folders.** A DSH 0.4 workspace whose default environment lists additional
  directories is blocked with `WORKSPACE_HAS_EXTRA_DIRECTORIES` in every mode, including when the
  main directory is missing; the review explains that those folders must be removed in DSH's Edit
  workspace dialog first. A missing/unreadable environment store or resource list is blocked with
  `WORKSPACE_ENVIRONMENT_UNREADABLE` instead of guessing a directory.
- **Nested-workspace and state-root checks cover all environment folders.** `WORKSPACE_CONTAINS_WORKSPACE`
  compares the target's main directory with every directory of every other workspace's default
  environment, including extra folders and equal main directories. `trashRoot` setting validation also
  protects additional environment directories from overlap.
- **Trash restore and deferred deletion.** Restore finds a re-registered workspace by its main
  directory or any environment directory, and registers it with the main directory. On DSH 0.4 an
  existing Session attaches to a workspace regardless of its `cwd`, so restored member attachment no
  longer depends on the directory comparison. The deferred permanent-deletion anchor uses the main
  directory.
- **Session deletion uses the official reservation on DSH 0.4.0-alpha.1 and the write probe on 0.3.**
  Every Session item with a stored directory takes `sessionPersistence.reserveDeletion(id, { signal })`
  on 0.4; permanent deletion goes through `reservation.delete()` (letting the backend forget its
  cached listing, then verifying the directory is really gone before a bounded fallback removal), and
  trash mode moves the directory while the reservation is held. A 0.4 backend whose
  `capabilities().delete` is `false` blocks an explicit Session at plan and at admission with
  `SESSION_NOT_DELETABLE`. `capabilities()` and `reserveDeletion()` first appear in 0.4.0-alpha.1;
  DSH 0.3.x has neither and keeps the open/close probe, so its cross-process write window remains.
  A failed reservation leaves the log and registry state untouched. A cancellation while waiting
  for a reservation reports the remaining items as `CANCELLED` individually, still returns the
  results that already ran, and still writes the audit record.
- **DSH 0.4 workspace sweeps use membership; DSH 0.3 keeps the cwd-inside sweep.** On 0.4 deleting
  a workspace folder sweeps `entity.sessionIds` plus subagent descendants that inherit a member's
  workspace; a Session of another workspace (or an ungrouped Session) that merely started inside the
  folder survives and is reported by `SESSIONS_FROM_DIR`. On 0.3 `entity.sessionIds` is only an
  exact-cwd list, so the historical rule sweeps every stored Session whose recorded `cwd` is inside
  the folder, subdirectories included. The cwd-inside set still drives display, local liveness and
  the cross-process write-lease probe.
- **Nested additional folders of another workspace block in every mode.** A contained additional
  environment directory of a separately registered workspace reports `WORKSPACE_CONTAINS_WORKSPACE`
  as a blocker even in trash mode (moving it breaks that workspace and emptying the trash later would
  delete it unreviewed); a contained main directory keeps warning-in-trash / blocker-in-permanent.
- **Deleting a Session detaches it from its Workspace; restoring attaches it again.** After the
  final re-check and before the mutation, the engine drops `pin`/`archive` and calls
  `detachSession` on the owning Workspace whenever that entity exposes the method (`detachSession`
  is not 0.4-only: 0.3.0-rc.4 Workspace entities already have it; earlier 0.3 builds may not, and
  the call is guarded). A failed detach fails the item with the files untouched; if the registry
  state was already dropped, the engine tries to restore it best-effort, keeps the original error
  code, and appends any rollback failure to the message. Trash restore already re-registers
  workspaces and re-attaches recorded members, and now does the same through the restored Session
  metadata.
- **Force no longer overrides another Host's write claim.** A cross-process write claim stays a
  `SESSION_LIVE` blocker at plan time, and force never skips the execution-time check: the official
  reservation on 0.4, the open/close probe (with its window) on 0.3. Force closes only idle local Agents, the
  AgentHandle dispose is bounded to 20 seconds, and the pin/archive/membership cleanup runs only
  after a successful close and final re-check. `SESSION_RUNNING`, unverifiable probes and
  uncloseable live Sessions still block.
- **Start-up queue hardening.** A busy run no longer marks the queue processed in this process; the
  start-up gate retries a busy run for a bounded 30 seconds (250 ms apart). A dead run claim is
  taken over immediately, an ownerless claim/lock after a 30-second grace, and a delayed deferred
  lock release removes only its own token. Write paths read the queue strictly (a corrupt/unknown
  document is never overwritten; read-only views still degrade), an in-flight entry reclaimed from a
  crashed runner is retried immediately, and a reclaimed entry whose targets are all gone completes
  as `DEFERRED_ALREADY_APPLIED` instead of failing and being retained. The completion check now
  requires **both every queued root and every frozen reviewed item** to be gone, so a surviving
  swept member Session keeps the retry; a recovered completion writes item detail derived from the
  reviewed set.
- **Audit records stay traceable.** Deletion and start-up audit records now carry the planned
  `path`, display-name `title` (the trash display name, not a `SessionHeader` title) and failure
  `message` per item (text bounded to 1,024 characters), the item cap is raised from 64 to 512 with
  `itemsTotal`/`itemsFailedTotal` retained when capped, and the `lastRun` summary keeps its frozen
  item shape. The start-up run reads the Session display name from the internal plan record, and an
  already-applied recovery carries reviewed-item detail instead of an empty list.
- **Request bodies are capped at 1 MiB.** `readJsonObject` rejects an oversized declared
  `content-length` or decoded text with HTTP 400 `BAD_REQUEST` before parsing; the Host bridge's much
  larger default no longer applies to cleanup routes.
- **Confirmation safety and results.** The review leads with the deletion-mode section, labels the
  destructive button by mode (permanent uses a solid danger style), and requires an acknowledgement
  for a permanent review covering more than one Session log; the same acknowledgement disables
  **Schedule deletion for the next start** and the controller refuses to defer without it. A
  workspace-clear acknowledgement counts the whole pre-flight total and uses the plain wording when
  the reviewed plan contains no subagent log. A fully successful trash result's toast carries
  **Undo delete** (captured trash entry ids, restore + mutation refresh) and attempts every entry
  even when an earlier restore fails; a missing/failing toast channel falls back to the `done`
  summary, mixed counts are explicit, a pending projection cache is called out only when the Host
  reports the capability, and a timed-out delete offers **Refresh inventory and review again**,
  clearing the typed confirmation and acknowledgement. A teardown during an in-flight
  delete/defer/restore no longer aborts the request or drops the result.
- **Keyboard, contrast and accessibility.** Purge/queue/retained arming uses an 800 ms cooldown, a
  key-repeat guard and focus hand-off to Cancel; cancelling scheduled deletions is styled as
  protective; the retained action reads **Remove from queue (do not retry)**. Warning, error and
  success body copy uses the primary label colour and semantic colours only mark icons/borders; the
  permanent button deepens the error token with on-colour text, and the warning summary chip keeps
  its primary text and red border; the dialog is its own size container and control hit areas match
  the page; `trapFocus` includes `<summary>` and wraps by document order; closing a review falls back
  to the active settings tab or page title, and an overlay delete with no opener row prefers the
  plugin's sidebar toggle or legacy header; settings hints use `aria-describedby`; horizontal tabs
  respond only to left/right/Home/End; Save stays disabled only while the raw form matches the saved
  values; the audit list drops default list chrome. The cleanup
  wizard's Escape handler stands down while a review dialog is open (and ignores a held repeat), so
  cancelling the review no longer closes the wizard and clears its rules.
- **Sidebar header toggle uses the official slot on DSH 0.4.** The button is registered through
  `sidebar.workspaces.header.action` and reads the workspace view store's `groupExpansion` without
  reading host DOM row markers. Older Hosts keep a DOM fallback (1.2 s grace, removed when the slot
  declares) that reads the rendered rows, now with a native `title` — the plugin no longer appends
  a tooltip to `document.body`. The README promise is now accurate.
- **Settings saves are isolated from refreshes.** Load and save use separate request families, a
  background refresh does not abort an in-flight save or overwrite an unsaved draft, and starting a
  save invalidates any in-flight settings load so an older response cannot overwrite the saved
  values. An invalid numeric draft counts as dirty so Save stays available to show the error, and
  the saving flag is cleared when a stale/aborted request settles. Retrying a failed workspace-clear
  pre-flight from settings preserves the settings surface instead of dropping the dialog behind the
  sheet.
- **Registry rollback is best-effort and visible.** A later local re-check or file mutation that
  fails while the log remains restores the dropped pin/archive/workspace state best-effort; the
  item keeps its original error code and appends any rollback failure to its message.

### Added

- **Inventory and tool rows expose `extraPaths`.** The 0.7.0 Host adds the array to every workspace
  row (empty for one-directory and older-shape workspaces); the read-only `cleanup_inventory` tool
  projects it and adds a note when extra folders make a workspace undeletable. The storage-cleanup page
  shows `另含 n 个目录` / `n additional folders` under the main path as an expandable `<details>`
  disclosure with the full paths and the explanation. Workspace rows also gain **Clear sessions…**
  and rename the folder action to **Delete folder…**.
- New localization for `WORKSPACE_HAS_EXTRA_DIRECTORIES` and `WORKSPACE_ENVIRONMENT_UNREADABLE`, plus
  the extra-folder row label, the permanent-disabled fallback notice, and the success toast
  (`toast.deleteTrash` / `toast.deletePermanent` / `toast.deleteMixed` / `toast.forceNote`) in zh/en;
  locale mirrors synced.
- Engine and client coverage: environment-backed workspaces (resolution, extra folders, unreadable
  environments, nested/shared directories, trash/restore, measurement, state root, open, deferred),
  the permanent Session default, the permanent-disabled fallback, mixed success toast text, and the
  toast/close paths for delete and workspace clear; existing partial-result tests retain the
  done/undo coverage. A DOM case covers the extra-folder row and the preselected permanent mode.

### Changed

- **Session deletion reviews default to permanent mode.** A review whose targets are all Sessions
  starts on permanent deletion, with the irreversible warning beside the selector; workspace reviews
  keep trash as their default. If the Host or cleanup settings disable permanent deletion
  (`PERMANENT_DISABLED`), the review falls back to trash, re-plans once, and explains the fallback
  next to the mode selector.
- **Fully successful deletions close with a toast.** A delete or workspace-clear result with no
  failed items (and no skipped/excluded rows for a clear) reports the count and size through the
  shared DSH Toast and closes the review immediately; the 8s dwell summary is no longer used for a
  clean result. The done summary, Undo strip and Open-trash footer remain only for partial, failed,
  skipped, stopped or empty results, where they still explain what was left behind. Toast text
  distinguishes trash, permanent and mixed results; a trash result now passes the Host's Undo action,
  and a toast channel that is missing or throws keeps the done summary instead of closing silently.
- **DSH 0.4.0-alpha.1 verified in a running web profile.** After a plugin-manager profile
  recomposition, inventory returned the real main directories and `extraPaths` for all nine
  registered workspaces (the empty-path `PATH_NOT_ABSOLUTE` rows seen with 0.6.9 are gone; three were
  correctly held by live Sessions), and a read-only plan for one workspace succeeded with no
  blockers. This is the only Host verified at runtime for 0.7.0; the DSH 0.3 path model is covered
  by compatibility unit tests, not a live 0.3 run.
- **`engines.dsh` is now `>=0.3.0-rc.1 <0.5.0`.** DSH matches with `includePrerelease`, so the range
  admits 0.3.0-rc.1 and later 0.3.x, 0.4.x (including 0.4.0 final) and 0.5.0 prereleases; the
  declared range is still checked before install/enable. The official deletion reservation
  (`capabilities()`/`reserveDeletion()`) exists only on 0.4.0-alpha.1; DSH 0.3.x uses the
  historical open/close write probe and keeps its cross-process write window.
- SPEC, README, long-form detail and FAQ documentation updated for the environment model, the
  main-directory deletion target, the 0.4 membership sweep vs the 0.3 cwd-inside sweep, the
  0.4-only official deletion reservation with the honest 0.3 write window, `detachSession` on both
  lines where present, force's cross-process limit, start-up queue recovery, the audit detail and
  display-name semantics, the 1 MiB body cap, the default Session mode, confirmation/result safety,
  accessibility, and the compatibility/tested range.

## [0.6.9] - 2026-12-21

Feature release on the 0.6.8 line: idle Sessions open in the current app run can now be
force-deleted and leave the list immediately, the sidebar Workspaces header gains one-click
expand/collapse for every project group, and the cleanup pages add workspace→Sessions navigation,
a unified row layout with filtered measuring, and isolated Trash confirmations and errors.
DSH 0.3.0-rc.4 verified. No route was removed and the trash-metadata schema is unchanged.

### Added

- **Force-delete idle Sessions that are open in the current app run and remove them from the
  session list immediately.** The Session review now offers a default-off **强制删除 / Force
  delete** switch when every target is a Session and the plan has an idle `SESSION_LIVE` blocker.
  Turning it on re-plans with `force: true`. To close the in-process Session safely, the Host wraps
  the optional `agents` service's `create`/`resume`/`createFromData` methods at run time and retains
  each returned AgentHandle (a version-coupled integration; unloading restores the methods and
  removes its `agent/disposed` listener without disposing handles). A definite idle local
  `SESSION_LIVE` becomes the new `FORCED_LIVE_SESSION` warning instead of a blocker only while that
  handle is available; admission and the per-mutation re-check use the same condition, the engine
  disposes the handle before the first file mutation, and a second re-check proves the Session is no
  longer live. DSH's normal agent/session disposal path then drops the sidebar row immediately.
  A Session opened before the plugin attached (for example after a Host or plugin hot reload) keeps
  the ordinary `SESSION_LIVE` blocker until DSH restarts once. A running Session
  (`SESSION_RUNNING`), an unverifiable liveness probe, a shared-storage Session, and every
  workspace target or workspace-clear batch remain blocked; `/api/cleanup.defer` rejects `force`.
  A cross-process writer is warned as `FORCED_LIVE_SESSION`, but that other Host keeps its own row
  until it closes or restarts. Any change to the checked rows, family-tree nodes or descendant
  switch clears the switch so a later selection cannot be force-deleted implicitly. Forced
  immediate deletions record `forced: true` in the audit log.
- **One-click expand/collapse for every workspace group in the sidebar.** The DSH sidebar's
  Workspaces header now receives one icon toggle, **展开全部项目** / **收起全部项目**, with a
  DSH-style hover/focus tooltip. It shows only its current state: **收起全部项目** while any
  project group is expanded (including Ungrouped and nested workspaces in the Workspace-tree
  view), otherwise **展开全部项目**; the two states never appear together. Clicking it sets every
  workspace group through the `setGroupExpanded` action of the `dsh-client-ui-workspace` view
  store, so the choice is persisted by DSH and survives a reload. The toggle appears only in wide,
  grouped views; the flat list, collapsed rail and a missing view store remove it automatically.
  The installer owns its observer, store subscription, tooltip and DOM node, and removes all of
  them on unload or hot reload. No route, setting or stored state is added; DSH 0.3.0 exposes no
  header-action slot, so this is a version-coupled DOM-edge integration (a missing header/store
  hides the toggle; a changed header cluster, group-row marker or store interface needs an update).
- **Workspace rows link to their Sessions.** Each workspace row now computes its Session count from
  the loaded Session catalog, including inherited subagent membership, and the count opens the
  Sessions tab filtered to that workspace with search, filters, and paging reset. Workspace search
  and sort moved into the page store, so they survive switching tabs, and a search offers a
  clear-search control.
- **Clearer Sessions controls.** The Sessions count line now offers clear-search and
  clear-all-filters actions, pinned Sessions carry a `置顶` / `Pinned` badge, and **Select by rules**
  seeds its workspace and archive filters from the current Sessions view while stating that the
  list search and Ungrouped filter do not apply to the preview.
- **Store listing icon assets.** Adds 180px raster `assets/icon.png` and `assets/icon-180.png` for
  storefront listings.

### Changed

- **Unified list layout and measurement scope.** Workspaces, Sessions, and Trash rows now share one
  layout, with size bars relative to the largest known value in the current list. The header measure
  button targets the unmeasured rows among the current filter matches (including Session rows
  behind Show more), becomes a remeasure action once every match is known, and per-row measure
  controls are available on workspace and Session rows. A failed scan or walk keeps completed
  measurements and retries only the unfinished part.
- **Trash confirmations and errors are isolated from list state.** Searching, sorting, or paging
  Trash disarms pending purge confirmations and clears stale action notices/errors; a failed Trash
  reload disarms them as well. Action errors and list-load errors now render as separate banners
  with the right Retry/Refresh behavior, a transport-failed purge reconciles by refreshing instead
  of replaying, and retrying failed purge items requires a second explicit confirmation. Empty-trash
  and suggested-purge actions are unavailable while a Trash query or load error is active, and the
  retention warning says when it covers the whole trash under a search.
- **DSH 0.3.0-rc.4 verified.** In the running 0.3.0-rc.4 web profile the connected page reports all
  three client slots active (`settings.section` id `cleanup`, `shell.overlay` id
  `dsh-cleanup-dialog`, `contextMenu.icon` key `cleanup.trash`), and the Host
  `agents`/`sessions` surfaces used by force deletion still match (`create`/`resume`/
  `createFromData` returning an `AgentHandle` with `dispose`; `sessions.get`/`list`). The README,
  DETAIL and FAQ now list rc.4 as tested.

### Fixed

- **Workspace Session counts no longer treat a truncated catalog as complete.** Counts follow the
  same Session catalog and inherited membership as the Sessions tab; when the catalog is capped, a
  row shows a `≥ n` lower bound or `会话数未完整统计` / `Session count incomplete`, and the page summary
  and Trash badge show `≥` for truncated totals.
- **The 64-target selection notice appears only when the current selection actually reaches the
  cap**, instead of lingering after rows are unchecked.

### Documentation

- **SPEC §1, §3, §4.3, §4.7, §5.2, §5.4–§5.6, §5.9 and §9, README (both languages), DETAIL (both
  languages) and the FAQ** describe the force-delete switch, the AgentHandle capture and closure,
  the `force` plan flag, the
  `FORCED_LIVE_SESSION` warning, the audit marker and the restart caveat.
- **SPEC §7, README (both languages), DETAIL (both languages) and the FAQ** describe the sidebar
  header controls, their lifecycle and the grouping-mode limits.
- **SPEC §10, README (both languages), DETAIL (both languages) and the FAQ** describe the
  workspace→Sessions navigation, truncation-aware counts, unified row layout, measurement scope and
  retry, Trash confirmation/error isolation, and the Sessions wizard's filter scope.

## [0.6.8] - 2026-12-14

Compatibility release for DSH 0.3.0-rc.1, carrying the deferred start-up gate fix that was
waiting unreleased. No route, error code or trash-metadata change.

### Fixed

- **The deferred start-up run no longer loses the race against a reconnecting browser.** The
  WebServer starts listening independently of this plugin and an already-open tab reconnects and
  restores its selected Session immediately; that activation took the Session's write lease ahead
  of the asynchronous queue run, so every restart recorded `WORKSPACE_HAS_LIVE_SESSIONS` and moved
  the entry to the retained list. `apply()` now installs a gate on `webserver/request` and
  `webserver/upgrade` before starting the run and removes it once the run settles, so browser
  transports cannot reach session activation until the queued deletions have been applied. The
  ordinary liveness and writability checks remain in force for non-browser activation paths.

### Changed

- **DSH 0.3.0-rc.1 verified.** The plugin was installed into a live desktop profile running
  0.3.0-rc.1 and re-checked seam by seam against that release's contracts: the bundle loads
  active with no compatibility error, all three client slots (`settings.section`,
  `shell.overlay`, `contextMenu.icon`) register, and the inventory route answers. Every Host
  surface this plugin uses is unchanged from rc.3 — `sessionQuery` `observeSession`/
  `readSession`, the `sessionPersistence` snapshot (including the SQLite no-`location`
  classification), the `workspaceRegistry` ordering APIs, the `storageDomain`
  `session_projcache` table delete, `agents`/`sessions`/`workingDirectory` liveness probes,
  `tools.register`, `connection.fetch.register`, and the `webserver/request` /
  `webserver/upgrade` waterfall signatures the new start-up gate relies on — and the client
  half uses no API React 19 removes. No code change was needed beyond the range widening
  below, so no route, payload or trash-metadata shape changed.
- **`engines.dsh` widened from `<0.3.0` to `<0.4.0`.** The previous bound admitted the 0.3.0
  release candidates (a prerelease sorts below its release in semver) but would have made the
  plugin manager refuse this plugin on the 0.3.0 release itself — a stale declaration, not a
  code incompatibility. The 0.2.2 line stays the floor because the persistence snapshot's
  `location` field this plugin needs only exists from there.
- **Test dependencies follow the host's React major.** `react`/`react-dom` devDependencies move
  from `^18.3.1` to `^19.3.1`, so the jsdom suite exercises the same React the Web shell now
  provides. The shipped client still loads `react` externally through the module loader and
  bundles no React copy, so this changes no shipped bytes.
- **Client `inject` list re-checked, unchanged.** In 0.3.0 the `ui-slots`/`ui-primitives`/
  `ui-dockkit` packages are composition-level `immediately` rows rather than per-plugin inject
  entries (no shipped client plugin lists them), and this plugin already declares the slot
  owners it registers into (`dsh-client-ui-layout`, `dsh-client-ui-settings`,
  `dsh-client-ui-context-menu`, `dsh-client-locale`, `dsh-api-session-controller`,
  `dsh-client-ui-workspace`), so the list stays as it was.

### Documentation

- README (both languages), DETAIL (both languages) and the FAQ now name DSH 0.3.0-rc.1 as a
  tested environment, state the widened `engines.dsh` range, and point the install commands
  at 0.6.8.

## [0.6.7] - 2026-12-08

Follow-up to the 0.6.6 review: a stuck cross-process lock can now recover on its own, the contract
gate covers runtime-built locale keys, and Windows runs the whole suite. No route, error code or
trash-metadata change.

### Added

- **A lock claim records its owner's process start identity.** A live holder is never taken over, so
  a claim left behind by a crashed Host whose pid was reused by an unrelated process stayed `BUSY`
  until someone deleted the file by hand. `processStartIdentity` reads `/proc/<pid>/stat` on Linux
  and `ps -o lstart=` on macOS; a recorded identity that no longer matches proves reuse and lets the
  claim be recovered. A claim without an identity, or a platform that cannot report one, keeps the
  fail-safe rule.
- **`npm run check` verifies dynamic locale prefixes.** `t('error.' + code)` and
  `localizedCode(t, 'error', code)` build keys at runtime, so the literal-key gate could not see
  them; every prefix must now match at least one key.

### Fixed

- **Windows ran a hand-picked file list instead of the suite.** A CRLF checkout broke two static
  source assertions in `client.test.mjs`, and the per-file exclusion hid the rest of
  `test/engine.test.mjs`. `.gitattributes` now pins tracked text files to LF, the test reads a
  normalized source, the three cases that assert POSIX mode bits skip themselves on win32, and
  `windows-native` runs `npm test`.
- **The start-up run log is awaited.** `runDeferred()`'s continuation logs after the queue document
  is on disk, so the test that polled the document and asserted the log immediately raced on
  Ubuntu / Node 22.
- **Dropped the unreachable `trash.purgeAllArmed` key** from both dictionaries and both locale
  mirrors; a test keeps it from coming back.

## [0.6.6] - 2026-12-08

Review remediation for the 0.6.5 line: two surfaces that hid a broken audit log, a lower-bound byte
total that was never projected, a dead plural key, and documentation that described the opposite of
the shipped lock behaviour. No route, error code or trash-metadata change; every 0.6.5 payload stays
valid, and a 0.6.5 page keeps working against a 0.6.6 Host.

### Added

- **`inventory.audit.health`.** The write-health fields are now also grouped in a `health` object.
  The flat fields stay for older clients and always carry the same values.
- **`inventory.trash.bytesComplete`.** The overview reports `bytesComplete: false` when an entry's
  metadata could not be read, so the storage header marks the byte total as a lower bound — the same
  fact `trash.list` already reported.
- **`BUSY` names the lock file.** A conflict answers `details.lockPath` next to `holderPid` /
  `heldSince`. A live holder is never taken over, so a claim left behind by a crashed Host whose PID
  was reused by an unrelated process stays `BUSY` until someone inspects and removes that file.

### Fixed

- **The audit warnings could never appear.** The page read `inventory.audit.health` while every
  shipped Host reported those fields at the top level, so "the audit log stopped recording" and
  "rotation failed" were never shown — the one signal that deletions left no trail. The page now
  reads either shape, and the Host sends both.
- **A legacy `{ all: true }` purge says what to do.** A page still running the pre-review client is
  refused with an instruction to reload instead of an opaque `BAD_REQUEST`.
- **`trash.restored.membersOmitted` rendered its raw key.** Its variants were written as
  `…membersOmitted.one` / `.other`, while `plural()` resolves `…_one` / `…_other`.
- **`usage` de-duplicates before the 200-id cap.** Repeating an id no longer turns into a refusal;
  the cap counts distinct ids, exactly like `measure`.

### Changed

- **`npm run check` verifies every `plural()` call.** A base with no `base`, `_one` or `_other`
  variant now fails the contract gate instead of shipping a raw key.

### Documentation

- The 0.6.5 lock entry described the opposite of the shipped behaviour: it claimed an unwritable
  state directory "degrades to in-process serialization" and that a live owner may be taken over
  after 5 minutes. The implementation refuses loudly (`IO_ERROR`, nothing mutated) and never takes
  over a live owner. The entry now describes the shipped protocol (atomic `link` of a `wx`-created
  record holding `{ pid, at, token }`). The annotation of the already-published `v0.6.5` tag still
  carries the old wording and cannot be rewritten.

## [0.6.5] - 2026-11-27

Correctness and safety patch for backlog §2.2–§2.8 and the 0.6.3 batch-2 review leftovers. No
runtime dependencies were added; trash metadata v1/v2 and every existing route stay compatible.

### Maintenance improvements after the tag

- Bind immediate plans to filesystem identities and recheck them before each mutation. Keep an
  active Host's cross-process lock for the duration of its work, and report unavailable locks.
- Keep a running queue entry protected from cancellation or replacement while its Host is alive.
  Queue edits made during start-up become eligible on the next start.
- Review the exact set before emptying the trash on a dedicated route. Preserve incomplete entries
  for retry and report the applied, missing and failed entries. Restore known workspace memberships
  and relative order.
- Filter the full session inventory before paging, expose scan coverage and distinguish a log
  snapshot from a directory measurement. Sessions stored without an independent JSONL directory
  are blocked from file deletion.
- Use exact session observations for Token totals on modern Hosts. Bound pending reads and skip
  over-budget logs before opening them when the persistence snapshot has the required metadata.
- Add workspaces and trash search, paged rule previews, quick rules, grouped blockers, and undo for
  items recovered from partially successful and workspace-wide operations.
- Run DOM, native filesystem and package-install regression checks in CI.

### Added

- **Cross-process mutation lock.** Delete, restore, empty-trash and clear-workspace now also take
  `<state dir>/mutation.lock` (atomic `link` of a `wx`-created record holding `{ pid, at, token }`;
  a dead pid is taken over immediately, an unreadable owner after 5 minutes, a live owner never).
  A conflict answers the structured `BUSY` error (`details.holderPid`, `details.heldSince`,
  `details.lockPath` since 0.6.6) and the page shows a localized retry message (`error.BUSY`,
  zh/en). The lock is always released in `finally`; reads never take it; a lock that cannot be
  created, read or recovered answers `IO_ERROR` and mutates nothing — it never degrades to
  in-process serialization, which would let a second Host race a delete.
- **`cleanup_inventory` reports the queue and trash warnings.** The tool value gains
  `deferred: { count, retained, lastRun }` and `trash.overRetention` / `trash.overCapacity`, with
  matching notes.
- **Plan items carry `bytesSource`** (`snapshot` | `walk` | `none`).
- **Capped listings say so.** `trash.list` adds `truncated`/`listCap` and `inventory.trash` adds
  `truncated` once more than 2000 entries exist (absent otherwise). Audit records whose `items`
  (64) or `entries` (50) were capped keep `itemsTotal`/`itemsFailedTotal`/`entriesTotal`, and the
  audit list renders "N of M".

### Fixed

- **`trashRoot` is validated as a state root.** A shared `validateStateRoot()` refuses a file-system
  root or top-level directory, the home directory itself, a path equal to or containing `$DSH_HOME`,
  and anything equal to, containing or inside a registered workspace, comparing lexical and native
  realpath spellings. `settings.set` answers `BAD_REQUEST` (`details.reason: STATE_ROOT_REJECTED`)
  and every use re-checks it (`TRASH_UNAVAILABLE`), so a workspace registered later cannot end up
  holding the trash.
- **Settings persistence is serialized.** Writes go through an in-process queue plus a
  `settings.json.lock` file around the read-merge-atomic-rename, so concurrent saves of different
  fields (two tabs, two Hosts) no longer lose updates. The writable probe uses a `randomUUID` file
  name, and `settings.get` no longer creates the state directory.
- **`measure` cannot walk a shared parent.** A session's location must pass the JSONL layout check
  before it is walked (otherwise `unmeasured: <code>`), and a request naming more than 500 ids is
  refused with `BAD_REQUEST` (`details: { limit, count }`).
- **Stopping a clear-workspace run** no longer counts executed-but-failed items as remaining.
- **A deferred entry whose claim cannot be released** (queue directory not writable) now reports
  `claimReleased: false` and says it is retried once the claim goes stale.

### Changed

- **DSH home comes from the platform first.** The entry installs a resolver reading
  `ctx.dshHomePath()` then `ctx.profileContext.home`, falling back to `DSH_HOME` and `~/.dsh`.
  The projection-cache directory comes from the injected view's `directoryOf()` when present.
  Path canonicalization uses `realpathSync.native` everywhere.
- **Scan cost.** Plans use the persistence snapshot's `sizeBytes` for session items and walk only
  when it is missing; inventory derives each session's liveness once per request; inventory reads
  opted into by the agent tool reuse a 3 s snapshot invalidated by a revision counter bumped on
  every delete/restore/purge/clear and settings change (the page always reads fresh); the tool's
  `includeSizes` measures only the returned (limited) rows within a 10 s budget.

### Internal

- **`client.js` is generated** from ordered area fragments in `src/client/` (`NN-area.js`) by the
  zero-dependency `scripts/build-client.mjs` (plain concatenation; `npm run build`). The output is
  byte-identical to the previous hand-maintained file, and `npm run check` fails when it is stale.
- **Version check.** `npm run check` fails when `package.json` version differs from the latest
  CHANGELOG heading.
- **Tests.** jsdom DOM tests (`test/dom.test.mjs`, devDependencies `jsdom`, `react`, `react-dom`;
  skipped when not installed) and Windows path semantics through an injectable `path.win32` seam
  (`test/paths.win32.test.mjs`). No runtime dependencies were added.

## [0.6.3] - 2026-11-13

### Added

- **Undo after a deletion.** A fully successful trash-mode review result now offers `撤销删除`: the
  client restores each result item by its new `entryId` through `trash.restore`, replaces the summary
  with the per-entry undo result, and offers `打开回收站` on the settings surface. The result dwell
  grew from 3.2 s to 8 s and pauses while the pointer is over it or focus is inside it.
- **The Sessions list is searchable and activity-aware.** A search box filters by title, Session id
  and recorded `cwd`; the header reports `shown / total` plus matches; an empty result renders a
  localized no-match state with a clear action. A new **least recently active** sort orders by
  activity time ascending, and each row's time column is its most recent activity with the creation
  time in the `title`.
- **A summary line on the storage-cleanup page.** Workspace/session counts, trash entries and bytes,
  scheduled deletions, and `数据更新于 <generatedAt>`; the refresh button shows a spinner and
  `aria-busy` while reloading, and the Trash tab carries its entry count as a badge.
- **Trash restore now restores the DSH state.** Trash metadata moved to `version: 2` and records a
  workspace's display title and a Session's pin/archive set. `trash.restore` re-registers a restored
  workspace (`reRegistered`), puts a Session's recorded set back (`stateRestored`), and reports
  best-effort failures as `warnings` without failing the restore. A workspace entry whose original
  path came back can be restored as a copy (`restoreMode: "sibling"`, Host-generated `<name>
  (restored)`); a Session log directory still refuses that mode because renaming it breaks the DSH
  layout. Entries written by 0.6.2 and earlier (`version: 1`) remain listable, restorable and
  purgeable.
- **Deletion results carry `entryId`** for every trashed item, and the review dialog's failed state
  can trim a `TOO_MANY_TARGETS` selection to the first 64 planned targets and re-plan
  (`保留前 64 项并重新复核`) instead of dead-ending.
- **Selection is capped in the UI**: checking a 65th workspace/session is refused with an inline
  notice before a doomed plan is ever requested.

- **The audit trail now says what happened, and whether it is still recording.** A deletion record
  carries bounded per-item detail (`items`, ≤64 `{kind,id,status,code}`) plus the trash `entryIds` of
  the items that really moved; a purge records the entries it actually removed (`entries`, ≤50
  `{id,kind,title,originalPath}` plus their ids) instead of an empty list for `{all:true}`. The
  running log reports write health (`healthy/writeFailures/lastWriteAt/lastError/lastRotationError`)
  through `inventory.audit`, and Recent deletions warns when the log stopped recording. Appends are
  serialized inside one instance, so concurrent records cannot race a rotation.
- **Deferred entries delete the part that is possible.** When a queued entry names several roots and a
  blocker attributes to some of them, those blocked roots stay queued while the rest is deleted (the
  run only claims entries that existed when it started, so it cannot re-claim its own remainder);
  the result reports `retainedTargets`. A
  blocker on a swept-in item (a subagent log, a cross-process claim on a non-root item) keeps the
  whole entry untouched. A queue write failure after the deletion ran is reported as
  `persistenceError` and the claim is released best-effort so the next start retries.
- **A session log on another volume is refused at plan time** in trash mode (`TRASH_CROSS_DEVICE`),
  matching the existing workspace-directory precheck, instead of failing item by item after the user
  confirmed.
- **The review no longer blocks on every checkbox.** Selection changes coalesce into one plan request
  behind a 350 ms debounce; while it is in flight only the confirm/queue buttons and the
  semantics-changing controls (mode, include-sessions, include-descendants) are disabled, while the
  rows, select-all/invert, tree toggles and the typed input stay interactive, and the typed directory
  name survives a re-plan whose expected name did not change (it is cleared with an explanation when
  it did).
- **Long tasks are steerable.** A workspace clear offers **stop after the current batch**, settles with
  a `stopped` result and the remaining count, and its progress reads `cleaned / total` when the
  pre-flight knows the total. **Measure sizes** now runs in chunks of at most 200 ids, shows
  `measuring n/m`, offers Stop, keeps every already-measured row when stopped or when a chunk fails,
  and never sends the whole history in one request.
- **The storage-cleanup page remembers its view.** Tab, session sort/archive/workspace filters and the
  show-more limit persist in one plugin-owned `localStorage` key (`dsh-cleanup.pagePrefs`) with
  per-field validation and a default fallback (a workspace filter for a workspace this profile no
  longer has falls back to "all"); selection, search text and settings drafts are not persisted.

### Fixed

- **A workspace folder is no longer deleted while another Host process is writing inside it.** The
  workspace inspection now probes the persistence write lease of the stored Sessions inside the
  folder (bounded to the first 32 per pass) at plan time, at admission, and immediately before the
  mutation; a held lease is `WORKSPACE_HAS_LIVE_SESSIONS`. The inventory overview deliberately does
  not run this probe, so its rows stay cheap.
- **An effective-working-directory probe failure fails closed.** A live Agent whose
  `workingDirectory.get()` throws is no longer treated as if it still worked in its header `cwd`;
  the plugin facade no longer swallows that throw, and the workspace inspection refuses instead of
  guessing.
- **The permanent-deletion switch is re-read at execute.** A plan produced while the switch was on
  answers `PERMANENT_DISABLED` if it is turned off before execution; the plan's stale copy is never
  trusted.
- **Settings changes have explicit effect boundaries.** A `trashRoot` change invalidates every
  retained plan (`PLAN_UNKNOWN`, a fresh review is required); `auditEnabled`/`auditMaxBytes` now
  rebuild the audit log so the new ceiling and switch apply to the next write (they previously only
  applied when `auditFile` changed); other fields leave a reviewed plan alive.
- **`plan` and `measure` observe the request signal.** The persistence listing, every directory walk
  and the per-target inspections check the caller's `AbortSignal` and answer `CANCELLED`, so closing
  a review or a settings page no longer leaves a long scan running. `measure` gained the same
  cancellation plumbing on its route.
- **A pathological Session log is refused instead of blocking the Host.** Usage folding now refuses
  a log over 50,000 events with `failed: "LOG_TOO_LARGE"` (rendered as an unknown `—`) instead of
  folding it synchronously.
- **Client requests have deadlines.** Read/view routes get 20 s, `plan`/`candidates`/`usage`/`defer`
  60 s, and `delete`/`measure` 600 s, composed with the caller's signal; a timeout is its own
  `transport: "timeout"` failure with distinct copy, and a timed-out delete tells the user it may
  still be running instead of retrying automatically.
- **Accessibility and localization polish.** One `:focus-visible` rule now covers tabs, inline row
  actions, tree/ride-along toggles and open controls; `prefers-reduced-motion` disables the spinner
  and skeleton animations; settings save warnings are localized by code (`warn.
  EXISTING_DATA_STAYS` with the localized field label) and fall back to the Host message only for an
  unknown code.

- **A wall-clock rollback can no longer starve a requeued remainder.** Run eligibility is the set of
  entry ids present when the run claimed the queue (not a timestamp ordering), so the same run cannot
  re-claim its own remainder, an entry queued mid-run waits, and an old entry is not skipped forever
  after a restored VM / timezone change.
- **A start-up audit record describes what actually ran.** Its `targets` are the executed roots (not
  every root the entry named, which may still be queued), and it carries the executed bytes and trash
  `entryIds`; the retained roots stay in the run summary.
  probe failure at the client facade, so a workspace a live Session is working in is refused instead
  of falling back to the header `cwd`.
  appends continue, instead of disappearing behind `healthy: true`.
- **Replacing or cancelling a freshly claimed queue entry answers `DEFERRED_BUSY`.** Another Host that
  is already executing the entry keeps its claim, so a new defer cannot silently lose that deletion.
- **A failed queued root stays retryable after a partial execution**, and a requeued remainder drops
  the permanent typed-name anchor when the workspace it named is no longer part of it; otherwise the
  next start would wrongly answer `PATH_CHANGED`.
- **Audit rotation failures are reported and recovery is honest.** A `rename` failure is no longer
  swallowed: `lastRotationError` is set, the audit view shows it while appends continue, and a
  successful write after a failed one makes `healthy` true again while `writeFailures` keeps the
  historical count.
- **A stop requested during a clear's plan/refill/resync window is honoured before the next
  mutation.** The refill writes back the latest snapshot (no more erasing `stopRequested`), an
  un-checked row or tree node is filtered out when the next batch is formed (a re-check keeps it
  eligible again), so a later batch can neither keep clearing after a stop nor trip
  `UNCHECKED_TARGET_LEAK`.
- **Restored Trash/Settings tabs show their own error instead of an endless skeleton** when the
  inventory request fails, because the page now loads that tab's data on failure and renders the
  reason.
- **Review semantics fixes:** a typed name survives include-sessions/descendant toggles whose expected
  name did not change, a re-checked row no longer drops the dialog back to the planning skeleton, the
  persisted show-more limit is clamped to the readable bound, and measurement progress counts only
  ids the Host actually answered.
- **A failed queue write no longer aborts the whole start-up run.** `finalize`/`requeue`/claim helper
  write failures are caught: the result is reported with `persistenceError`, the in-flight marker is
  released when possible, and the remaining entries still run.
- **The request deadline guard no longer leaves a timer behind.** It uses one `AbortController` plus a
  cleared timer (forwarding the caller's abort), instead of `AbortSignal.timeout`/`any` whose deadline
  signal lived until its deadline even after the request settled.
- **The audit log can no longer claim records it did not persist.** `recent` is updated only after a
  successful append; a failed append is counted in the health block instead.

### Changed

- **DSH 0.2.2-rc.3 verified.** The plugin (packaged tarball) was installed with rc.3's plugin
  manager into an isolated profile and booted against an isolated `DSH_HOME`: inventory
  capabilities, plan -> trash -> restore, `PERMANENT_DISABLED`, `PLAN_UNKNOWN`, sibling restore,
  audit detail/health, purge records and the in-flight queue guard all behaved as on rc.2, and the
  real Web GUI loaded the settings page and the workspace context-menu entries with no console
  errors. No code change was needed: rc.3 adds one client slot and leaves the Host services / client
  seams this plugin uses unchanged, while `engines.dsh: >=0.2.2-alpha.3 <0.3.0` already admits rc.3.
- docs/SPEC/README/DETAIL/FAQ now describe the audit/health shape, partial queue execution,
  cross-volume precheck, the review debounce/stop/measure behavior, the persisted page preferences,
  and the explicit settings effect boundaries.
- Test baseline grew from 489 to 548 passing tests; `npm run check` still passes (16 routes,
  38 error + 28 warning codes, 526 locale keys, 29 shipped paths).

## [0.6.2] - 2026-11-12

### Changed

- **DSH 0.2.2-rc.2 verified.** The plugin was re-tested against DSH 0.2.2-rc.2 in an isolated
  `DSH_HOME`: every Host route behaved as on rc.1 (`inventory` capabilities, usage folding and
  the revision-keyed fold cache, plan -> trash -> restore, the open-folder error paths, and the
  64-target boundary), and the browser half loaded with no console errors or exceptions. No code
  change was needed: `engines.dsh: >=0.2.2-alpha.3 <0.3.0` already admits rc.2.
- README, DETAIL (both languages) and the FAQ now name DSH 0.2.2-rc.1 **and** 0.2.2-rc.2 as tested
  environments, and explain why rc.2's stricter exact-version plugin guard (which disables plugins
  pinning exact `@deepseek-ai/*` peer requirements) does not affect this plugin.
- `engines.dsh` is now written as the explicit range `>=0.2.2-alpha.3 <0.3.0` (semantically identical
  to the previous caret range, which already meant exactly that): the 0.2.2 line and future 0.2.x
  releases are accepted, while DSH 0.2.0/0.2.1 stay refused because the persistence snapshot's
  `location` field this plugin needs only exists from the 0.2.2 line.

## [0.6.1] - 2026-11-10

### Fixed

- **The Sessions tab no longer crashes while the inventory is loading.** The usage effect sat below
  an early return, so the first render (inventory still null) and the loaded render ran a different
  number of hooks; React threw and the storage-cleanup section blanked. All hooks now run
  unconditionally, with a regression test that renders both phases.
- **The usage fold cache actually works.** The reader required `eventCount` in the persistence
  snapshot, which the shipped JSONL backend never emits, so every request re-read every named log.
  The cache key now uses the snapshot's opaque `revision` (plus `sizeBytes` when present), falls back
  to `(eventCount, sizeBytes)`, and is skipped when neither exists.
- **Targets above 64 no longer dead-end a review.** Checked rows plus per-node tree logs are measured
  before the plan request; an over-budget ordinary review fails locally with `TOO_MANY_TARGETS`
  instead of sending a plan the Host would reject, and a workspace-clear batch shrinks itself and
  re-queues the rest.
- **Row and tree selection agree.** Un-checking a reviewed row clears its descendants from the
  explicit node selection, its tree renders unchecked and disabled with an explanation, and the
  family count covers only checked roots — the dialog can no longer delete logs under a row that
  says "not selected".
- **A restored Session reappears.** A trash restore schedules one follow-up session-list refresh so
  a refresh already in flight cannot swallow the restored row.
- **The opener cannot hang the route.** The Host answers once the launcher process is spawned
  instead of waiting for it to exit; on macOS `.app`/`.bundle`/`.workflow`/`.pkg` paths are revealed
  with `open -R` instead of being launched.
- **Usage retries no longer duplicate a chunk.** A failed chunk is drained from the queue before the
  retry re-enqueues it, so one retry means one request.
- **Projection-cache cleanup reports honestly.** An absent record (a Session never checkpointed)
  counts as dropped instead of reporting a failure it never had.
- **Usage requests carry the caller's abort signal** and fold at most four cold reads concurrently;
  `usage`/`failed` maps are prototype-less so an id such as `__proto__` appears as data.
- **Contract and release hygiene.** The contract check now expands the `files` globs (a renamed
  module can no longer silently drop out of the tarball), parses every plugin-manager locale file,
  scans the opener module for undocumented wire codes, and checks the documented open-kind and
  capability vocabulary. `npm test` runs `scripts/run-tests.mjs`, which expands the test glob itself
  so Node 20 and 22 behave identically; CI runs `npm test`, the contract check and
  `npm pack --dry-run`.

### Changed

- The review dialog's open-folder control is documented as single-target only and its accessible
  name uses the target title instead of a raw workspace path; usage columns gained accessible names
  and the usage sort falls back to newest-first when the Host cannot fold usage.

## [0.6.0] - 2026-11-09

### Added

- **Usage insight.** The Sessions tab gains an opt-in `用量` toggle that adds total-tokens and
  cache-hit-rate columns, an `按用量排序` option, and an own/family total for a row with
  descendants. Usage is folded from each Session's own log through the Host's `sessionQuery` seam:
  only `assistant/message` events count, the leading inherited fork prefix is excluded, and requests
  are de-duplicated by model message id. Cache read, cache miss (input + cache write), cache write,
  and output are reported, with total tokens = miss + read + output and hit rate = read / (read +
  miss). The surface is hidden with an explanation when the Host has no query seam, and an unknown
  row renders `—`, never 0.

- **The Session family as a tree.** The review dialog renders subagent descendants as a tree with
  one checkbox per node: depth-first by `parentSessionId`, indented, `子代理`/`派生` badges,
  tri-state parents (`aria-checked="mixed"`), subtree check/uncheck, `全选`/`反选`, and an explicit
  per-node target set (`includeDescendants: false`) once a node is un-checked. A workspace-clear
  batch records un-checked nodes in its exclusion set, and the `UNCHECKED_TARGET_LEAK` guard covers
  nodes. A workspace-folder sweep keeps its "also delete sessions in this folder" switch instead of
  a tree, because its Sessions are selected by path, not by id.

- **Projection-cache cleanup.** Deleting a Session now also drops its `session_projcache` record
  when the Host exposes the storage-domain service; a deleted item reports `cacheDropped: true` and
  a skipped or failed drop reports `false` without failing the deletion. `inventory` reports
  `capabilities.projectionCache`, so the missing capability is explained once instead of warning on
  every plan. The record is a disposable fold cache, never user data.

- **Instant sidebar removal.** Every successful Session deletion emits the shipped
  `api-session/removed` event, so connected Clients drop the sidebar row without a page refresh.
  Emitting is best-effort and never changes a deletion result.

- **Open in the file manager.** Workspaces rows, Sessions rows, Trash entries, the review dialog
  summary, and a Trash-header `打开缓存目录` ("Open cache folder") control call the Host's new
  `POST /api/cleanup.open` with a kind and an id — never a path. The Host resolves the directory
  itself (`workspace`, `session`, `trash`, or `cache`), answers `OPEN_UNAVAILABLE` / `OPEN_FAILED` /
  `IO_ERROR` / `TRASH_ENTRY_UNKNOWN` on failure, and the controls are hidden when the platform has no
  opener.

- **Permanent-delete prominence.** Choosing permanent mode states in the dialog that it cannot be
  undone, and that the default trash keeps the log on disk until purged.

### Changed

- Contract: two new routes, `POST /api/cleanup.usage` and `POST /api/cleanup.open`;
  `inventory.capabilities` gains `{ usage, projectionCache, openPath }`; session result items may
  carry `cacheDropped`; deleting a Session emits `api-session/removed`. SPEC §1, §3-§5, §9-§11
  document the additions.
- The READMEs and detail documents describe the new capabilities and carry a "Known limits" section;
  `docs/FAQ.md` gains usage, family-tree, cache-residue, live-deferral, and open-folder entries.
- Version 0.6.0.

### Fixed

- Deleting a Session no longer leaves its sidebar row stale until the next page refresh: the Host
  emits the shipped disposal event after the item succeeds.
- A deleted Session no longer leaves its projection-cache record behind on Hosts that expose the
  storage-domain service.

## [0.5.1] - 2026-11-09

First public release. Version `0.5.0` was consumed by the registry's staged-publishing bootstrap and
never became installable, so this release carries the same code under a fresh version.

## [0.5.0] - 2026-11-05

### Added

- The Sessions tab has a workspace filter ahead of the sort control (`全部工作区` / `未分组` / one entry
  per registered workspace). It narrows the list before sorting and restarts paging when changed.
  Membership is inherited from `parentSessionId`, so a subagent log is listed under its parent's
  workspace (and folds under it) instead of flooding `未分组`.

- The Sessions tab groups subagent logs under the Session they belong to (`展开 · N 个子代理会话`),
  matching the review dialog; a log whose parent is filtered out or past the page limit stays a
  top-level row with its `子代理` badge. Grouping is layout only — every row keeps its own checkbox,
  measure and delete controls.

- The trash records a Session's `origin` and `parentSessionId` when it is deleted and reports them
  from `trash.list`, so a subagent log stays recognizable after its parent is gone: the Trash tab
  badges it `子代理` and names its `父会话`. Entries written by older builds report both as `null`.

- The review dialog groups the plan by reviewed target: one row per Session or workspace — always
  with a checkbox, checked by default, even when the review has a single target — and its subagent
  logs (or the Sessions swept in by a folder) collapsed underneath instead of flooding the list.
  `全选` and `反选` sit above the rows, un-checking re-plans with only the checked targets, and an
  empty selection keeps every row (with its checkbox) on screen, drops the plan, shows
  `请至少选择一个目标` and disables the destructive button. A `同时删除子代理会话` switch controls
  `includeDescendants`.

- **Clear workspace sessions…** in the workspace context menu: deletes every Session log of one
  workspace in one confirmed flow while keeping the folder and its registration. It pre-flights the
  workspace, skips logs that are open or running in this app run (counted once per Session and
  reported in the review), reviews the first plan-sized batch with the same per-Session checkboxes,
  then continues batch by batch with folded totals, per-batch progress, and a result that reports
  where the walk stopped. An un-checked Session is remembered and never swept up by a later batch.
  An empty or failed pre-flight renders inside the dialog — `没有可清理的会话`, or the ordinary
  `failed` state with `重试` — and only a malformed menu target answers with a toast. When no batch
  can run because every matched log merely waits for a restart (`clear.deletable === 0`), the rows
  open in the review with their blockers and `安排删除`, and the deferred view says how many
  Sessions are not yet included.

### Changed

- SPEC §1 now lists all three deletions, §7 documents the in-dialog pre-flight answer (only a
  malformed menu target notifies), §5.7 documents the optional `origin`/`parentSessionId` trash
  metadata, and §9/§10 document the final selection, re-plan, workspace-clear, Sessions-selection
  and Trash-id behavior.
- `locale/ui/en.json` and `locale/ui/zh.json` are regenerated as mirrors of the inline dictionaries
  (`npm run sync-locale`) and are covered by `npm run check`.
- Version 0.5.0.

### Fixed

- **“Schedule deletion” never worked**: `deferPlan` referenced an undeclared `mutationEmitter`, so a
  successful queue write was thrown away and reported as a network failure. It now bumps the real
  mutation emitter, and the deferred result survives.

- A workspace whose Session logs are all open or running no longer dead-ends on “没有可清理的会话”: those
  rows open in the review with their blockers and the `安排删除（本次启动结束后自动执行）` action, so the
  next start does the work instead of asking the user to remember it.

- “Clear workspace sessions…” always opens its review instead of answering with a toast: a workspace
  whose logs are all open or running (or that has none) shows `没有可清理的会话` in the dialog with the
  in-use count, and a failed pre-flight keeps the dialog in its `failed` state so `重试` re-runs the
  pre-flight. Only a malformed menu target still reports through a toast.

- Un-checking a subagent row no longer lets its parent's descendant expansion delete it anyway: when a
  plan would contain an un-checked reviewed row, the dialog re-plans with `includeDescendants: false`
  so the checkbox wins.
- A workspace clear that stops early reports what is left: a refilled page that brings new
  undeletable rows ends as `blocked` with the remaining count, while a page that only repeats
  already-counted in-use Sessions drains normally; retrying resumes the walk instead of closing the
  summary, and closing the settings sheet no longer tears down an overlay review opened while that
  sheet happened to be open.

- The “select by rules” preview listed every candidate by its raw Session id. It now renders the
  same label the sidebar shows (title → `cwd` basename → short id), keeping the full id in the
  hover title and the checkbox's accessible name.

- Deleting from the storage-cleanup settings page no longer closes the settings sheet. The review
  dialog opened from that page now renders inside it, stacked above the sheet's own panel, so
  dismissing the review returns to the same tab instead of dropping the user back to the app; Escape
  closes only the dialog, and closing the sheet closes the review. Context-menu deletions keep the
  `shell.overlay` path.

- A workspace clear no longer dead-ends when a queued target has already vanished: every executed
  batch prunes the queued ids it reports as `trashed`/`deleted` (including logs an earlier batch
  removed as subagent descendants), and a batch plan that still answers `UNKNOWN_SESSION` re-reads
  the workspace and rebuilds the queue while keeping un-checked rows and folded totals; a failing
  batch rebuilds at most twice in a row (the budget resets after a successful batch or an explicit
  retry), and a rebuild that yields no targets ends normally.
- Workspace-clear skipped counts are de-duplicated per `kind:id`, so a refilled candidates page
  cannot report the same in-use Session twice or turn an already-counted page into `blocked`.
- A later clear batch whose plan brings back a Session the user un-checked re-plans without
  descendant expansion, and refuses with the client-only `UNCHECKED_TARGET_LEAK` code if the target
  still leaks; the un-checked log stays on disk, and that fallback may leave the batch's other
  subagent logs for a later clear.
- A partially completed clear no longer auto-closes: the result stays until the user closes it unless
  the walk ended with no stop reason, no failures, no skipped rows and no excluded rows.
- A permanent review whose selection grows past one workspace folder switches back to trash mode and
  explains why, instead of sending a plan the Host would reject with
  `PERMANENT_MULTIPLE_DIRECTORIES`.
- While a re-plan is in flight, a checked row that is not in the new plan yet shows `重新规划中…`
  instead of `已取消选择，不会删除`, and the totals area shows `正在重新计算复核结果…` instead of
  the previous plan's numbers.
- Un-checking a subagent row turns the descendant switch off with the reason shown next to it; if a
  re-plan still contains any un-checked target (for example one swept in by a workspace folder), the
  dialog fails closed with the client-only `UNCHECKED_TARGET_LEAK` code and sends no delete request.
- `安排删除` is built from the reviewed plan: when that plan carries no targets the dialog fails as a
  malformed Host response instead of falling back to rows the user un-checked.
- Switching the Sessions tab workspace or archive filter clears the current batch selection, so rows
  that are filtered out cannot be deleted by a batch the user cannot see.
- The Trash tab's `父会话` short id carries the full Session id in its `title`.
- `trash.list` reports `null` for an empty-string `origin`/`parentSessionId` written by a hand-edited
  or legacy `meta.json` instead of leaking `""` to API consumers.
- A review that is still deleting or queueing when the settings sheet unmounts is no longer aborted:
  the request finishes and its progress/result is shown when Settings → Storage cleanup is reopened,
  and a clean result produced during that window no longer disappears with the dwell timer; a review
  that is not in flight still closes with the sheet.
- The review dialog's and Sessions tab's group expand buttons expose `aria-controls` pointing at the
  list they expand.
- A "Clear workspace sessions…" action that receives a malformed menu target now reports
  `无法识别该工作区的菜单目标，请刷新后重试。` instead of a misleading "could not read the session
  list" toast.

## [0.4.0] - 2026-11-05

First public release.

### Added

- Deleting a registered workspace's real folder, and a Session's event log together with its
  subagent Sessions, behind plan → review → confirm.
- A recoverable trash by default, with restore and an explicit purge; every entry carries an
  ownership marker, so a `trashRoot` that points at an unrelated directory is never listed, restored,
  or deleted.
- A deferral queue for Sessions open in the current Host, applied at the next start through the same
  plan → admission → execute pipeline.
- Storage overview, rule-based Session picking, an audit log, and the read-only `cleanup_inventory`
  tool. Deletion stays a user action: the agent has no delete entry point.
- A cross-process Session write-handle probe on the immediate and the deferred path, so a log owned
  by another Host process is refused (`SESSION_LIVE`) instead of being corrupted.
- Windows support: `dsh.bundle.platforms` names `win32`, path depth is counted below the drive or UNC
  root, comparison is case-insensitive there, and the system directories come from the environment.
- Chinese as the default long-form document (`docs/DETAIL.md`), with the English edition in
  `docs/DETAIL.en.md`.

### Changed

- `execute`, trash restore, and trash purge are serialized by one mutation lock; a cancelled request
  answers `CANCELLED`.
- One plan deletes at most 1,000 Session logs, and requeue at the queue limit answers
  `DEFERRED_FULL` instead of silently dropping the oldest entry.
- The published package contains only runtime files and user documentation: no tests or build/contract
  scripts.

### Fixed

- A blocked permanent workspace deletion keeps its typed folder name, so the queued run can validate
  it instead of refusing forever.
- A Session directory that disappears after admission is reported as deleted with 0 bytes rather than
  with the bytes planned earlier.
- A zero-valued budget setting clamps to at least 1 instead of making new plans expire instantly.
- A throw from the liveness probe fails closed (`SESSION_LIVE`) instead of treating the Session as
  deletable.
- A trash entry whose payload is a symlink or a regular file is refused by restore, matching what the
  trash list reports.

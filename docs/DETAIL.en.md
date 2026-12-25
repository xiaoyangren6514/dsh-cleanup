---
description: "Long-form description of dsh-cleanup: workspace folder and Session deletion for DeepSeek Harness, its review-first safety model, opt-in usage insight and family tree, installation, compatibility, and privacy posture."
kind: "package-bundle"
---

# dsh-cleanup — delete workspace folders and Session logs safely

[中文](https://github.com/xiaoyangren6514/dsh-cleanup/blob/main/docs/DETAIL.md) | English

`dsh-cleanup` is a bundle for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) that adds the deletions DSH deliberately leaves out:

- **Deleting a registered workspace's real folder** from disk, recursively.
- **Deleting a Session's event log**, including its subagent Sessions.
- **Clearing every Session log of one workspace**, keeping its folder and registration.

DSH itself only unregisters a workspace — the folder, its files, and its Session history stay on disk — and Sessions can only be archived, never deleted. `dsh-cleanup` fills that gap while keeping the destructive surface narrow: targets are addressed by DSH identity, never by arbitrary path; every deletion is planned, reviewed, and confirmed; workspace deletion and clears default to the trash, while a Session review defaults to permanent deletion (switchable to trash).

- Package: `dsh-cleanup`. The source and the public npm package are both at 0.7.0.
- Repository: <https://github.com/xiaoyangren6514/dsh-cleanup>
- License: MIT © 2026 fly
- Tested with: DSH 0.2.2-rc.1 / 0.2.2-rc.2 / 0.2.2-rc.3 / 0.3.0-rc.1 / 0.3.0-rc.4 / 0.4.0-alpha.1

## What you get

| Capability | Where it lives |
|---|---|
| Delete a registered workspace's main folder (recursive); a DSH 0.4 workspace that lists other folders is refused | Sidebar workspace right-click → **Delete workspace folder…** |
| Show a DSH 0.4 workspace's additional environment folders and why a multi-folder delete is refused | Settings → Storage cleanup → Workspaces (under the main path) |
| Delete a Session (with its subagent Session logs) | Sidebar Session right-click → **Delete Session…** |
| Clear every Session log of a workspace (the folder and its registration stay) | Sidebar workspace right-click → **Clear workspace sessions…** |
| A Session deletion review **defaults to permanent deletion** (switch to trash in the review; falls back automatically with a notice when permanent deletion is disabled) | Review dialog |
| One-click **Expand all projects** / **Collapse all projects** beside the sidebar Workspaces title (one state-aware icon toggle with a hover tooltip) | Left sidebar **Workspaces** header |
| Filter the Sessions list by workspace; subagent logs fold under the Session they belong to | Settings → Storage cleanup → Sessions |
| Check individual review targets (a checkbox per target, plus **Select all** / **Invert**) | Review dialog |
| Pick the Session family per node: subagent logs render as a tree, one checkbox per node, tri-state parent states | Review dialog |
| Opt-in usage insight: total tokens and cache-hit rate per Session, own/family totals, sort by usage | Settings → Storage cleanup → Sessions → **Usage** toggle |
| Trash entries keep the subagent family: a `Subagent` badge and a `Parent` line | Settings → Storage cleanup → Trash |
| Storage overview with sizes, bulk selection, sorting and archived filtering | Settings → **Storage cleanup** |
| Workspace rows show a Session count and link to that workspace's Sessions; a capped catalog reads `≥ n` / "Session count incomplete" | Settings → Storage cleanup → Workspaces |
| One row layout with relative size bars; **Measure sizes** covers only the rows matching the current filters, and a failure retries only the unfinished part | Storage cleanup header and Workspaces / Sessions rows |
| Searching, sorting, paging, or a failed load disarms pending Trash purges; action and list errors are handled separately | Settings → Storage cleanup → Trash |
| Open a workspace folder, a Session folder, a trash entry, or the projection-cache directory in the file manager | Workspaces / Sessions / Trash rows, review summary, Trash header |
| A deleted Session leaves the sidebar immediately, and its projection-cache record goes with the log | Automatic, after a Session deletion |
| Recoverable trash with restore and explicit purge | Settings → Storage cleanup → **Trash** |
| A fully successful delete or clear closes the review with a toast; partial or failed results keep the result view and Undo | Review dialog / toast |
| Sessions open in the Host: **force-delete while idle and remove from the list immediately**, or queue for the next start | Review dialog → **Force delete** / **Schedule deletion (runs automatically after this app exits)**; manage queued entries in Settings |
| Cleanup policy: trash location/retention/capacity, audit log, scan budget, permanent-deletion switch, Git safety check | Settings → Storage cleanup → **Cleanup settings** |
| Audit trail of deletions, skips, restores and purges, plus the last start-up run | Settings → Storage cleanup → Cleanup settings → **Recent deletions** |
| Rule-based Session picking (age, archived state, size, workspace, origin) with preview before review | Settings → Storage cleanup → Sessions → **Select by rules** |
| Read-only agent inspection of cleanable Sessions and folders | Tool `cleanup_inventory` |

**Deletion is a user action.** The only agent-facing surface is a read-only inventory tool: the model can report what exists, how large it is, and why something is blocked, but it has no way to delete anything.

### The review dialog and per-row selection

The review dialog groups the plan by *reviewed target*: one row per Session or workspace, with its subagent logs (or the Sessions swept in by a folder) collapsed underneath. Every row always carries a checkbox — a single-target review included — and rows can be checked one by one or through **Select all** / **Invert**; only checked targets enter the plan, un-checking re-plans with the remaining targets, and an empty selection keeps every row on screen with "Select at least one target" and a disabled destructive button. While a re-plan is in flight, checked rows that are not in the new plan yet read "Re-planning…" and the totals area reads "Recalculating the review…", so the previous plan is never presented as current. Permanent deletion accepts one workspace folder per plan: a selection change that crosses that limit switches back to trash with an explanation instead of sending a plan the Host would refuse. If a re-plan still contains an un-checked target (for example one swept back in by a workspace folder), the client fails closed with `UNCHECKED_TARGET_LEAK` and sends no delete request.

### The Session family tree (0.6.0)

The subagent logs inside a review are no longer a flat list: they render as a **tree**, ordered depth-first by the `parentSessionId` chain and indented one step per level. Each node shows its title and size, a `Subagent`/`Fork` badge, and its own checkbox. The target row's checkbox still means "the root target itself"; the **Also delete its subagent sessions** switch and the tree are two views of one set — switch **on** means the whole family (`includeDescendants: true`), and un-checking any node turns the switch off and submits an **explicit target set** (checked rows plus checked node ids, `includeDescendants: false`), so the Host plans exactly the named logs. Checking a node checks its subtree and un-checking it un-checks its subtree; a partially selected node renders `aria-checked="mixed"`, the group header reports "n/m logs selected", and **Select all** / **Invert** apply to rows and nodes together.

A workspace-clear batch renders the same tree, and a node un-checked there is recorded in the batch's exclusion set so a refilled candidates page cannot bring it back. **Deleting a workspace folder** has no tree: its Sessions are swept in by the "path is inside the folder" predicate, not addressed by id, so their control stays the **Also delete session logs inside this folder** switch plus the row checkbox. If a plan ever contains an item that is neither a checked row nor a checked node, the review fails closed with the client-only `UNCHECKED_TARGET_LEAK` code and sends no delete request.

### Usage insight (0.6.0)

Settings → Storage cleanup → Sessions has an opt-in **Usage** toggle (a plugin-owned `localStorage` key, off by default). When it is on and the Host supports it, every row gains two columns — **Tokens** and **Cache hit** (the rate is in the tooltip) — plus a **Largest usage** sort option, and a parent row with descendants also shows its own and family totals: own counts only the requests that Session made itself, family adds its subagent Sessions. A row whose usage is not known yet (or cannot be read) shows a muted `—`, never a zero.

Usage reads each Session's **own** log through the Host's persistence stack. It uses exact `observeSession` reads on current Hosts and `readSession` on older Hosts.

- Every distinct `assistant/message` counts toward requests. A missing or unreadable token count leaves the known total marked **Partial usage**. A session with no model replies or explicit zero usage can show a measured zero.
- **A fork never re-counts its ancestor.** The leading `inheritedEventCount` events are the copied ancestor prefix and are skipped; a log whose inherited count covers the whole array reports zero usage of its own.
- **A request is counted once**, de-duplicated by the model message id (a repeated id is reported through `duplicateRequests`). A request without a usable id is still counted, but the result is marked `complete: false` with a reason.
- **The four buckets:** cache read (`cacheReadTokens`), cache miss (`inputTokens + cacheWriteTokens`), cache write (`cacheWriteTokens`), and output (`outputTokens`). Total tokens = miss + read + output. A cache write stays in both the miss and the write bucket so the shares never double-count and still add up to 100%.
- **Cache-hit rate = read ÷ (read + miss).**
- The Host caches at most 200 folded Sessions by persistence revision or by event count and size. It limits cold reads to four and rejects known oversized logs before opening them.
- Folding is read-only: it never opens a write handle, never makes a Session live, and one unreadable log only appears in that request's `failed` map instead of failing the whole batch.

A Host with no query seam (`inventory.capabilities.usage` is `false`) hides the usage columns and explains why; the list itself keeps working.

### Open in the file manager and the cache directory (0.6.0)

When the Host platform has a directory opener (macOS, Windows, Linux; `inventory.capabilities.openPath`), an **Open folder** control appears on workspace rows, Session rows, trash entries, the review dialog summary, and the Trash tab header (**Open cache folder**).

The call carries only a `kind` — `workspace`, `session`, `trash`, or `cache` — and an `id`, **never a path**: the Host resolves the directory itself from the id (the workspace directory, the Session directory, the trash entry directory, or `<DSH_HOME>/storages/session_projcache`) and hands it to the platform opener. The UI therefore cannot ask to open an arbitrary path, and the Host never trusts a caller-supplied one. Failures use the ordinary error copy: no opener on this platform (`OPEN_UNAVAILABLE`), the opener cannot start (`OPEN_FAILED`), the target no longer exists or cannot be read (`IO_ERROR`), an unknown trash entry (`TRASH_ENTRY_UNKNOWN`), a workspace or Session that no longer exists (`UNKNOWN_WORKSPACE` / `UNKNOWN_SESSION`). The call is fire-and-forget: the Host answers as soon as the launcher process is **spawned** (it never waits for it to exit, so a launcher that stays alive cannot hold the request open), and a file manager that does not end up focused is not a failure. The review-summary control exists only for a **single-target** review (a multi-target summary names no one directory) and its accessible name uses the target title, not the raw path. On macOS a path ending in `.app`, `.bundle`, `.workflow` or `.pkg` is an application bundle that plain `open` would **launch**, so the Host reveals it with `open -R` instead.

### Sidebar workspace header controls

One icon button sits after the search control and before the view-options and add-workspace controls in the left sidebar's Workspaces header, switching between **Expand all projects** and **Collapse all projects** by state: it shows Collapse all projects while any rendered project group (Ungrouped included) is expanded, otherwise Expand all projects; the two never appear together. Hovering or keyboard-focusing it shows the same label as a tooltip; clicking it marks every workspace group in DSH's workspace browser (including Ungrouped and nested workspaces in Workspace-tree mode) as expanded or collapsed and writes that immediately into DSH's own view state, so the choice survives a reload. The toggle appears only in the wide, grouped views; the flat list, the collapsed rail and a missing live workspace-browser store hide it, and it hides with the header action cluster while the inline search is expanded. In Workspace-tree mode the state follows rendered groups: nested workspaces hidden under a collapsed parent do not by themselves make the toggle offer Collapse all projects. It lives under the plugin's client lifecycle: unloading or hot-reloading the plugin removes the button, tooltip, observers and listeners.

DSH 0.3.0 and 0.4.0 offer no action slot in this header, so this is a DOM-edge integration: the button joins the header's native action cluster, its current Expand/Collapse state is read from the rendered group rows' `aria-expanded` attribute (followed with a MutationObserver), and expansion goes through the `setGroupExpanded` action of the `dsh-client-ui-workspace` view store exposed by `ctx.slots.entries('sidebar.workspaces')`. It neither simulates clicks nor keeps extra local state. A missing header or store hides the button; a DSH release that changes the header action cluster, those row markers or the store interface needs an update to this integration.

### Storage cleanup page experience

- **Workspace rows and direct Session navigation.** A workspace row counts Sessions from the loaded Session catalog, including inherited subagent membership through `parentSessionId`, matching the Sessions tab. A non-zero count is a link that switches to the Sessions tab filtered to that workspace and resets search, filters, and paging. When the catalog is capped (`inventory.truncated`), counts read `≥ n`, a workspace with no visible Session says "Session count incomplete", and the page summary and Trash badge also show `≥`. Workspace search and sort live in the page store and survive tab switches; an active workspace search shows a count line with a clear-search control, and sorting by size explains when nothing has been measured yet.
- **Uniform row layout and measurement scope.** Workspaces, Sessions, and Trash rows share one layout with relative size bars (relative to the largest known value in that list). The header **Measure sizes** action targets the unmeasured rows among the current filter matches (including Session rows behind **Show more**); when every match is known it becomes **Measure again** for those matches, and its label distinguishes measuring all rows, measuring matches, and measuring again, with the count. Workspace and Session rows also have their own measure controls. A failure keeps completed measurements and the error banner's Retry re-measures only the ids not yet answered, even after filters or tabs change.
- **Trash confirmations and errors are isolated.** Searching, sorting, paging, or a failed Trash reload disarms all pending purge confirmations and clears stale action notices/errors. Action errors and list errors render as separate banners: an action error offers Retry (or Refresh for a transport-failed purge, which reloads the list instead of replaying the deletion), while a list error retries the list. Retrying failed purge items requires its own confirmation and Cancel; **Empty trash** and the suggested purge are unavailable while a Trash query or load error is active. Under a filtered view, the retention warning says it covers the whole Trash and hides the suggested purge. A Trash search shows the match count and **Clear search**, replacing the global actions.
- **Sessions and rule-based previews.** The count line offers **Clear search** while searching and **Clear all filters** when a workspace or archive filter is active; pinned Sessions add a `Pinned` badge. The count line and batch selection count use `role="status"`. Opening **Select by rules** seeds its workspace filter from the current Sessions workspace filter (unless it is `Ungrouped`) and its archive filter from the current active/archived filter; rule changes preserve the seeded workspace, and a note states that only the rules below apply while list search and `Ungrouped` do not.

### Target budget for one review

One plan carries at most 64 targets (the Host's safety budget). When the checked rows plus per-node Session logs exceed it, the dialog fails **before sending any request** with the client-only code `TOO_MANY_TARGETS` and asks the user to narrow the selection or clear in batches; a workspace-clear batch never fails this way — it shrinks itself (rows + nodes <= 64) and re-queues the dropped rows for later batches. A single family larger than the budget gets the same message.

### After a deletion (0.6.0)

- **No projection-cache residue.** Once a Session's log directory is gone, the plugin also drops that Session's `session_projcache` record when the Host exposes the storage-domain service (`inventory.capabilities.projectionCache`); the item then reports `cacheDropped: true`. A missing service, a closed domain, or a throwing delete is skipped silently (`cacheDropped: false`) and never fails the deletion — the record is a disposable fold cache rebuilt on demand, not user data, so it produces no plan warning. On a Host without the capability the Trash tab's **Open cache folder** control lets the user see the leftover.
- **The sidebar updates immediately.** Every successful Session item (`trashed` or `deleted`) makes the Host emit DSH's own `api-session/removed` event, so every connected browser drops the sidebar row exactly as it does for a released Session — no page refresh. Emitting is best-effort: a minimal Host or a test context without `emit` ignores it and the deletion result does not change.

### Clearing a workspace's Sessions

"Clear workspace sessions…" deletes only the Session logs of one workspace; the folder and its registration stay untouched. It pre-flights, lets the user review the first batch (at most 64 logs), and then continues automatically batch by batch: the pre-flight lists logs opened or running in this app run as skipped and says how many (the same Session is never counted twice across refilled pages), each executed batch prunes the ids it actually removed, and a target deleted by another process makes the client re-read the workspace and rebuild the queue instead of failing the whole walk. When nothing is left over (no failures, no skipped rows, no excluded rows, no early stop), the review closes immediately with a success toast instead of a result view; otherwise the result view stays until the user dismisses it. When every remaining log can only be deleted after a restart, the review offers "Schedule deletion" and the queued result reports how many are not included.

### Undo, search, and a more complete restore (0.6.3)

- **Result-view Undo and success toast (0.7.0).** A fully successful delete or clear shows one toast and closes the review; moved items can still be restored from Trash. A result view that remains for a partially successful, failed, skipped or stopped operation still offers **Undo delete** for its recorded trash entry IDs, including a workspace clear; each restore failure has a status and can be retried independently. In settings, the result view can open Trash directly.
- **The selection cap is enforced up front.** Checking a 65th target is refused at the checkbox with an inline notice (the Host would refuse the plan anyway); if a review still fails with `TOO_MANY_TARGETS`, the dialog offers **Keep the first 64 and check again**, which trims the checked rows/nodes and re-plans without leaving the dialog.
- **The Sessions list is searchable and explainable.** A search box filters by title / Session id / recorded path and the header reports `shown / total` (plus matches); the sort menu gains **Least recently active**, and each row's time column is its most recent activity with the creation time in the `title` — the cleanup decision is "least recently used", not "oldest created".
- **Restore restores the files and, best effort, the DSH state.** v2 trash metadata records a workspace's display title and a Session's pin/archive state: restoring a workspace registers it again (`reRegistered`), restoring a Session puts its pin/archive set back (`stateRestored`). Both are best-effort and reported as `warnings` without failing the restore. When the original path is occupied, a workspace entry can be **restored as a copy** (`<name> (restored)`); a Session log directory cannot be renamed, so the occupying path must move first. v1 entries written by 0.6.2 and earlier remain listable, restorable and purgeable.
- **The safety switch is re-read at execute.** The permanent-deletion switch is checked at plan time and again at execute: turning it off after a plan was produced refuses with `PERMANENT_DISABLED` instead of honoring the plan's stale copy.

### Observability and long-running work (0.6.3)

- **A more honest audit trail.** A deletion record carries per-item results (≤64 `{kind,id,status,code}`) and the `entryIds` of the items that actually moved; a purge records what it really removed (id/kind/title/originalPath, ≤50). The log's write health (`healthy/writeFailures/lastWriteAt/lastError/lastRotationError`) travels with the inventory, and Recent deletions warns separately when the log stopped recording or rotation failed; appends are serialized per instance so concurrent records cannot race a rotation.
- **Deferred entries execute what they can.** When a queued entry names several roots, blocked roots that a blocker attributes to them stay queued (a run only claims entries that existed when it started, so it cannot retry its own remainder) while the rest is deleted. A blocker on a swept-in item (for example a subagent log) keeps the whole entry untouched. If the deletion ran but the queue could not be written, the result carries `persistenceError` and the entry stays for the next start.
- **Session cross-volume precheck.** In trash mode the plan compares a Session log directory's device with the trash volume and answers `TRASH_CROSS_DEVICE` up front instead of failing item by item after confirmation.
- **Long tasks are steerable.** Re-checking targets coalesces into one re-plan every 350 ms and only the confirm button plus the controls that change deletion semantics (mode, include-sessions, include-descendants) are disabled while it runs; the typed directory name survives when the target set did not change it. A workspace clear offers **stop after the current batch** and reports cleaned/total; **Measure sizes** runs in chunks of 200 with progress and a stop control, keeping what was already measured.
- **The view is remembered.** Tab, sort, archive/workspace filter and the show-more limit live in one plugin-owned `localStorage` key with validated fallback; selection, search and settings drafts are never persisted.

## Safety model

Five gates stand between a click and a deleted byte.

### 1. Plan before execute

A delete request first asks the Host for a *plan*: the exact targets, the files and directories they contain, total bytes, warnings (for example uncommitted Git changes), blockers (for example a live Session), and — for permanent folder deletion — the typed-name confirmation requirement. The plan is one-time and expires after 5 minutes. Execution re-validates the world first: if a target moved, changed identity, or became blocked, the Host refuses with `STATE_CHANGED` and nothing is deleted.

### 2. Trash and permanent modes

Workspace deletion reviews and workspace clears move targets to the trash under `<DSH_HOME>/trash/dsh-cleanup/` instead of erasing them, so the common mistake is recoverable. A review whose targets are all Sessions defaults to permanent deletion and shows the irreversible warning; switch to trash in the review to make it recoverable. If permanent deletion is disabled by settings or the Host, the review falls back to trash with a notice. Permanent deletion is the explicit other mode; the review dialog states plainly that it **cannot be undone**, while the trash keeps the log on disk until the user purges it. Deleting a workspace folder permanently additionally requires typing the folder name, and one permanent plan can contain at most one existing workspace folder — a single typed name must never authorize deleting another directory. Batch permanent deletion is refused; delete directories one at a time or use trash mode.

A cross-device move cannot be expressed as a rename. The plugin refuses that case and asks you to choose permanent deletion instead of silently copying gigabytes.

### 3. The switch is re-read at execute

The permanent-deletion switch and the trash location are safety/path settings: execute re-reads the switch (refusing with `PERMANENT_DISABLED` when it is now off), and changing `trashRoot` invalidates every reviewed plan (`PLAN_UNKNOWN`, so a fresh plan is required). Other settings (audit, scan budget, ...) do not discard a reviewed delete.

### 4. Only registered, canonical targets

A workspace folder can only be deleted through a workspace id from DSH's registry. DSH 0.4 resolves the main folder from the default environment (`environments.mainDirectory`); older releases expose `Workspace.path`. Before execution the path is re-resolved (`lstat` + `realpath`) and must still equal that canonical path; a symlink or a replaced directory is refused. A workspace whose environment lists other folders is refused with an explanation instead of deleting the main folder and leaving the rest unregistered. A static path policy also refuses the filesystem root, the home directory, `~/.dsh`, the Host process working directory **and its ancestors**, the trash itself, paths containing `~/.dsh`, and paths that are too shallow to be a project.

The set of deletable things is therefore the intersection of "DSH knows it" and "the filesystem still agrees", re-checked at execution time.

### 5. Live Sessions and force deletion

DSH keeps an Agent — and its Session write handle — alive for the whole process lifetime, and it exposes no API to release it. Deleting a Session log while that handle exists corrupts the log. The plugin therefore probes the Session persistence write handle for immediate and deferred deletions, including Sessions held by another Host process, and refuses with `SESSION_RUNNING` (actively running) or `SESSION_LIVE` (open but idle). Deleting a workspace folder is likewise blocked while any live Session's working directory is inside it.

The Session review also offers a default-off **Force delete** switch, shown only when every target is a Session and the plan has an idle `SESSION_LIVE` blocker (never for workspace folders or workspace-clear batches). Turning it on re-plans with `force: true`: a definite idle local `SESSION_LIVE` becomes the `FORCED_LIVE_SESSION` warning instead of a blocker only when the Host can close that Session in this process (it captured the Session's AgentHandle); otherwise the ordinary `SESSION_LIVE` blocker stays. A running `SESSION_RUNNING`, an unverifiable liveness probe, a shared-storage Session (`SESSION_NOT_DELETABLE`), and every path, identity, trash and confirmation check still apply. A cross-process write claim is reported as `FORCED_LIVE_SESSION` too, but that other Host keeps its own Session row until it closes or restarts. Execution and admission follow the reviewed flag: admission still rechecks local liveness and bypasses an idle live Session only while it can be closed, and execution skips the cross-process write probe for that force plan; before any file mutation the engine disposes the captured AgentHandle and re-checks that the Session is no longer live, failing the item without touching files if the close fails. DSH's normal Agent/Session disposal path then removes the Session from the sidebar immediately, and the review as well as the success toast / result view state that. The plugin captures handles by wrapping the optional `agents` service's `create`/`resume`/`createFromData` at run time; a Session opened before capture attached (for example after a Host or plugin hot reload) keeps `SESSION_LIVE` until DSH restarts once. Any change to the checked rows, tree nodes or descendant switch clears the flag so a later selection cannot be force-deleted implicitly.

Deleting a **workspace folder** additionally probes the stored Sessions inside it (by persistence `cwd`, at most 32 per pass) for another Host's write lease at plan time, at admission and again immediately before the mutation; a held lease is `WORKSPACE_HAS_LIVE_SESSIONS`. A failure of the live Agent's *effective* working-directory probe is a refusal (`IO_ERROR`) instead of a fallback to the header `cwd` — the effective directory is exactly what that check exists to establish.

For Sessions opened in the current Host, the review dialog offers **Schedule deletion (runs automatically after this app exits)**: the reviewed targets and options are recorded under `<DSH_HOME>/cleanup/deferred.json` and applied as early as the next Host start allows (best-effort: before the browser can resume a Session) through the same plan → admission → execute pipeline. Blocked entries are recorded with their reason instead of failing the run, and the queue can be inspected and cancelled in Settings. Plugin hot-reload inside a running process deliberately does not consume the queue.

### Bookkeeping guards

- **Trash ownership.** Trash entries carry an ownership marker. A configured `trashRoot` may only point at a directory dedicated to this plugin, and foreign directories are never listed or deleted, so pointing the trash at an unrelated folder cannot destroy its contents.
- **Self-owned state.** The deferral queue, the settings override file, and the audit log live under `<DSH_HOME>/cleanup/`, are owner-only, and are written atomically. They are user-writable state, not a security boundary.

## Install

```sh
# Published npm version
dsh plugin --profile web add dsh-cleanup@0.7.0

# Tagged 0.7.0 release on GitHub
dsh plugin --profile web add github:xiaoyangren6514/dsh-cleanup#v0.7.0

# From the parent of the local checkout (same code as the tag)
dsh plugin --profile web add "$PWD/dsh-cleanup"
```

Then refresh the browser page once: the Host half hot-applies, but the browser half is a client module the page must load again. Remove the bundle with `dsh plugin --profile web remove dsh-cleanup`; the trash and `<DSH_HOME>/cleanup/` state are left in place.

A locally linked checkout must stay in place while installed, or the profile may fail to start.

### Discover and community indexes

DSH 0.2.2 (rc.1 / rc.2 / rc.3) ships **no official plugin market or index**. The Discover tab is provided by the optional experimental plugin-market bundle, and no index is configured by default — users add an index URL themselves. Community-run catalogs that publish DSH plugin indexes include [awesome-dsh-plugin.com](https://awesome-dsh-plugin.com) (index at <https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json>) and [dshopen.org](https://dshopen.org). Once this package is published and listed in such an index, add the index URL and install from Discover, or use the CLI commands above.

## Requirements and compatibility

- **DSH 0.2.2-rc.1, 0.2.2-rc.2, 0.2.2-rc.3, 0.3.0-rc.1, 0.3.0-rc.4 and 0.4.0-alpha.1** tested; `engines.dsh: >=0.2.2-alpha.3 <0.5.0` is enforced before install/enable, and incompatible runtimes are refused rather than half-supported. rc.2 also added an exact-version plugin guard that disables plugins pinning exact `@deepseek-ai/*` peer requirements; this plugin declares only a semver range, so it stays enabled. 0.6.3 was re-verified against rc.3 in an isolated instance: rc.3 adds only one client slot, and the Host services / client seams this plugin uses are unchanged from rc.2, so no code change was needed. 0.6.8 was verified against 0.3.0-rc.1 in a live desktop profile: the bundle is active with no compatibility error, all three client slots (`settings.section` / `shell.overlay` / `contextMenu.icon`) are registered, and the inventory route answers; every relevant rc.1 contract was re-checked first (`sessionQuery` `observeSession`/`readSession`, the `sessionPersistence` snapshot including the SQLite no-`location` classification, the `workspaceRegistry` ordering APIs, the `storageDomain` `session_projcache` table, `agents`/`sessions`/`workingDirectory`, `tools.register`, `connection.fetch.register`, the `webserver` waterfall events, and the React 19 client runtime) and is unchanged from rc.3, so no code change was needed beyond widening the range — the previous `<0.3.0` bound admitted the 0.3.0 release candidates but would have refused the 0.3.0 release itself. 0.6.9 was checked against 0.3.0-rc.4 in the running web profile: the connected page reports all three client slots active (`settings.section` id `cleanup`, `shell.overlay` id `dsh-cleanup-dialog`, `contextMenu.icon` key `cleanup.trash`), and the Host `agents`/`sessions` surfaces used by force deletion still match (`create`/`resume`/`createFromData` returning an `AgentHandle` with `dispose`; `sessions.get`/`list`).
- **DSH 0.4.0-alpha.1 (0.7.0).** Workspace directories are resolved from the default environment (`environments.mainDirectory`); a multi-folder environment is blocked with `WORKSPACE_HAS_EXTRA_DIRECTORIES`, and an unreadable environment with `WORKSPACE_ENVIRONMENT_UNREADABLE`. Inventory, planning, execution, measurement, the folder opener, trash restore and the deferred queue use the same resolution. 0.7.0 was verified in a running 0.4.0-alpha.1 web profile after a plugin-manager profile recomposition: all nine registered workspaces returned their real main directories and `extraPaths`, and a read-only plan succeeded with no blockers; the client half is covered by the DOM tests. The same release widens `engines.dsh` to `>=0.2.2-alpha.3 <0.5.0`: DSH matches with `includePrerelease`, so the whole 0.4.x line (including 0.4.0 final) and 0.5.0 prereleases are admitted; the tested build remains 0.4.0-alpha.1.
- **Node.js ≥ 20** (Host half).
- **Web GUI** — the browser half registers through the DSH client module loader and the `shell.overlay`, `settings.section`, and `contextMenu.*` extension points.
- **macOS (`darwin`), Linux, and Windows (`win32`)** — `dsh.bundle.platforms: ["darwin", "linux", "win32"]`. On Windows the plugin works with drive roots and backslash paths: drive roots (`C:\`), the system directories (`C:\Windows`, `Program Files`, `ProgramData`), and the home directory's parent are protected, path comparison is case-insensitive, and directory depth is counted in segments below the drive root, so `C:\proj` is refused as a top-level directory just like `/proj`. Junctions, which appear as symlinks, are refused like symlinks. POSIX-only permission cases are skipped on Windows. These Windows semantics are implemented and unit-tested, but this release was validated on macOS only — see [Known limits](#known-limits).
- **Local filesystem paths** — remote or non-local filesystem providers are not understood. The trash must be on the same volume as its targets; a cross-volume move is always refused in favor of permanent deletion.

## Languages

Plugin UI copy (settings page, review dialog, menus, notifications) is shipped in **Simplified Chinese and English** only. DSH 0.2.2 also ships Japanese, Spanish, French, German, Russian, and Brazilian Portuguese; on those UI languages this plugin falls back to English rather than showing untranslated or machine-translated claims. Plugin-manager display metadata in `locale/*.json` ships **eight languages**.

The long-form detail document uses **Chinese as its default** ([DETAIL.md](https://github.com/xiaoyangren6514/dsh-cleanup/blob/main/docs/DETAIL.md)); this file is the English edition. A Chinese UI reads the Chinese document, an English UI reads this file, and languages without their own edition read the Chinese default.

## Privacy

The plugin is fully local:

- No outbound network requests, no telemetry, no analytics, no remote sync; the browser half only calls the local Host API on the same origin.
- It reads the paths the Host already manages (workspace folders, Session logs, its own trash and state files) and writes only under `<DSH_HOME>/trash/dsh-cleanup/` and `<DSH_HOME>/cleanup/`. Usage insight reads logs through the Host's query seam and folds them in memory; nothing is persisted or sent anywhere.
- It does not read or write DSH's own configuration, does not modify the profile's `cordis.patch.yml`, and does not send Session content anywhere.
- The Git safety check runs the local `git` executable read-only and only reports counts; it can be disabled in cleanup settings and silently skips when Git is absent, the directory is not a repository, or the probe times out.

## Known limits

These are properties of DSH or of this release, not bugs to report:

- **A DSH 0.4 multi-folder workspace is refused, not partially deleted.** A workspace's default environment may list several directories; since 0.7.0 a workspace target covers only the main directory. Extra directories block the workspace with `WORKSPACE_HAS_EXTRA_DIRECTORIES` (even when the main directory is missing): remove them in DSH's Edit workspace dialog (which does not delete the disk folders) before deleting the main directory. An unreadable environment or directory list blocks with `WORKSPACE_ENVIRONMENT_UNREADABLE` instead of guessing a directory.

- **Deferred partial execution has boundaries.** Only blockers attributable to a queued root can be split off; a swept-in subagent log or a cross-process claim on a non-root item keeps the whole entry untouched. A queue write failure after a completed deletion is reported as `persistenceError` and cannot be rolled back.
- **Audit health is process-local.** `writeFailures`/`lastError` count the current Host's log instance and reset on restart; Recent deletions can prove this process's health, not that every historical deletion was recorded.
- **Undo appears only in a partial or failed result view.** A fully successful delete or clear shows a toast and closes the review; restore moved items from Trash. The result view's Undo restores up to 512 entries per action, and any remaining entries can be restored individually in Trash.
- **Restore restores the files, and best-effort the DSH state.** The payload always comes back; re-registering a workspace and restoring a Session's pin/archive set depend on Host APIs and are reported as `warnings` (with `reRegistered: false`) without failing the restore. An occupied original path can be restored as a copy for a workspace; a Session log directory cannot be renamed.
- **The cross-process workspace probe uses stored `cwd` values.** It checks all known matches within the scan budget. Effective runtime working directories are visible within one Host.
- **Workspace Session counts can be lower bounds.** The Session catalog is capped (`inventory.truncated`, `sessionListCap`). When it is truncated, workspace rows show `≥ n` or "Session count incomplete" and the page summary and Trash badge use `≥` instead of treating the capped number as exact.
- **Settings have explicit effect boundaries.** A `trashRoot` change invalidates all reviewed plans; the permanent-deletion switch is re-read at execute; the audit ceiling applies once the audit log is rebuilt; the remaining fields apply to the next plan/measure.
- **An open Session can be force-closed and deleted, or scheduled.** DSH keeps a Session's Agent — and its log write handle — alive for the whole Host process and exposes no public API to close one Session. The plugin captures the AgentHandle DSH receives when it creates or resumes a Session; the review's **Force delete** switch disposes that handle before deleting the log, so the Session leaves the sidebar immediately. A running Session must be stopped first. Capture only covers Sessions opened after the plugin attached: a Session opened before a Host or plugin hot reload keeps the `SESSION_LIVE` blocker until DSH restarts once. A Session held by another Host process sharing the same `$DSH_HOME` cannot be closed here; that process keeps its own row until it closes or restarts. Otherwise **Schedule deletion** applies at the next DSH start before any Session is restored. Workspace folders are never force-deleted.
- **Usage needs the Host's query service.** The Usage view appears when `sessionQuery` exposes `observeSession` or `readSession`. A fork's inherited history is excluded and a repeated request is counted once.
- **Projection-cache cleanup needs the Host's storage-domain service.** A deleted Session's `session_projcache` record is dropped with its files only when the Host exposes that service; otherwise the drop is silently skipped (`inventory.capabilities.projectionCache` is `false`, `cacheDropped: false` on the result). The record is a disposable fold cache, never user data, and it is rebuilt on demand.
- **The trash never auto-cleans.** Retention days and capacity are warnings only, and the user purges. Trashed payloads keep occupying disk until purged — a trashed Session's log is still on disk, which is exactly what makes restore possible.
- **Permanent deletion cannot be undone.** Session reviews default to permanent deletion; workspace reviews and clears still default to trash, which keeps the log on disk until you purge it. Permanent deletion of a workspace folder also requires typing the folder name.
- **Attachments are never cleaned, and the search index is the Host's.** The deletion set is the Session's stored log (plus its subagent logs). Attachment blobs a Session produced are outside that set and stay in place, and DSH reconciles its own search index.
- **Plugin state is not a security boundary.** The queue, settings overrides, audit log, and trash metadata are user-writable files under `<DSH_HOME>/cleanup/` (and the trash under `<DSH_HOME>/trash/dsh-cleanup/`). A process running as the same user could edit them or delete files directly; "deletion is a user action" is a rule of this plugin's own surfaces, not a sandbox.
- **Opening a folder is best-effort.** The controls exist only when the Host platform has an opener (macOS, Windows, Linux). The Host resolves the directory itself and asks the OS to open it; a file manager that does not end up focused is not reported as an error.
- **Windows semantics are implemented but not machine-tested.** Drive/UNC roots, case-insensitive comparison, depth below the root, and junction refusal are covered by unit tests, but this release was validated on macOS; no Windows machine ran the destructive path.
- **The test suite is unit-level.** Host and browser logic are covered by `node --test` with fake services and real temporary directories; there is no automated end-to-end run inside a real DSH GUI, so browser wiring and Host-version compatibility are verified by hand.

## See also

- [README](https://github.com/xiaoyangren6514/dsh-cleanup/blob/main/README.md)
- [FAQ](https://github.com/xiaoyangren6514/dsh-cleanup/blob/main/docs/FAQ.md)
- [Specification](https://github.com/xiaoyangren6514/dsh-cleanup/blob/main/SPEC.md)
- [Issues](https://github.com/xiaoyangren6514/dsh-cleanup/issues)

## License

MIT © 2026 fly. See [LICENSE](https://github.com/xiaoyangren6514/dsh-cleanup/blob/main/LICENSE).

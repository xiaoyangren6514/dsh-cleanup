---
description: "Workspace folder and Session log deletion with an explicit review, a recoverable trash for workspace deletion/clears and a default-permanent Session review, token-usage insight, a selectable Session family tree, projection-cache cleanup, and a storage overview page"
kind: "package-bundle"
---

# dsh-cleanup

English | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) bundle that adds the deletions DSH deliberately leaves out: removing a **registered workspace's real folder** from disk, **deleting a Session's event log** including its subagent Sessions, and **clearing every Session log of one workspace** while keeping its folder. Every deletion goes through plan → review → confirm; workspace deletion and workspace clears default to a recoverable trash, while a Session review defaults to permanent deletion (switchable to trash in the review), and nothing happens on a single click.

DSH itself only unregisters a workspace (the folder and its Sessions stay on disk) and only archives Sessions. `dsh-cleanup` fills that gap without exposing `rm -rf`: you can only delete things DSH already knows about, by id, after seeing exactly what will disappear.

Since 0.6.0 it also shows what it deletes: an opt-in **usage** view (per-Session total tokens and cache-hit rate, with own/family totals and a sort-by-usage option), the Session family rendered as a **tree** with one checkbox per node, an **Open folder** control on Workspaces, Sessions and Trash rows plus the review summary, and no projection-cache residue — a deleted Session also leaves the sidebar without a page refresh.

| | |
|---|---|
| Package | `dsh-cleanup` (imports no `@deepseek-ai/*` package, zero runtime dependencies) |
| Source version | 0.7.0 |
| Public npm version | 0.7.0 |
| Repository | <https://github.com/xiaoyangren6514/dsh-cleanup> |
| Author | fly |
| License | [MIT](LICENSE) |
| Tested with | DSH 0.2.2-rc.1 / 0.2.2-rc.2 / 0.2.2-rc.3 / 0.3.0-rc.1 / 0.3.0-rc.4 / 0.4.0-alpha.1 |
| Host platforms | macOS (`darwin`), Linux, and Windows (`win32`) |

## Features

| Capability | Where |
|---|---|
| Delete a registered workspace's **main folder** (recursive); a DSH 0.4 workspace that lists other folders is refused so no folder is orphaned | Sidebar workspace right-click → **Delete workspace folder…** |
| Show a DSH 0.4 workspace's additional environment folders and why a multi-folder delete is refused | Settings → Storage cleanup → Workspaces (under the main path) |
| Delete a **Session** (with its subagent Session logs) | Sidebar Session right-click → **Delete session…** |
| Clear **every Session log** of a workspace in automatic batches after one review (the folder and its registration stay) | Sidebar workspace right-click → **Clear workspace sessions…** |
| A Session deletion review **defaults to permanent deletion** (switch to trash in the review; falls back automatically with a notice when permanent deletion is disabled); workspace deletion and clears still default to trash | Review dialog |
| See each workspace's Session count and **jump to that workspace's Sessions**; a capped catalog shows `≥ n` / **Session count incomplete** | Settings → Storage cleanup → Workspaces |
| One-click **Expand all projects** / **Collapse all projects** in the sidebar Workspaces header (one state-aware icon toggle with a hover tooltip) | Left sidebar **Workspaces** header |
| Choose exactly what a review deletes — one checkbox per reviewed target, **Select all** / **Invert**, and a permanent mode that drops back to trash when the selection spans several folders | Review dialog |
| Pick the Session family **per node** — subagent descendants render as a tree, one checkbox per log, tri-state parent states, explicit selection | Review dialog |
| Filter the Sessions list by workspace, **search** by title / id / path, and see `shown / total` (plus matches) | Settings → Storage cleanup → Sessions |
| Clear search or **reset all filters** from the count line; pinned Sessions carry a `Pinned` badge; **Select by rules** seeds workspace/archive filters from the current view and states that list search and Ungrouped filtering do not apply to its preview | Settings → Storage cleanup → Sessions |
| Sort by created, most recent activity, **least recently active**, size, or usage | Settings → Storage cleanup → Sessions → sort |
| **Partial/failed results** keep Undo for moved items, retry controls, and an Open trash jump in the result view; a fully successful delete or clear shows a toast and closes the review instead | Review dialog result / toast |
| Re-checking targets stays responsive: changes inside 350 ms coalesce into one re-plan, and the rows remain interactive while it runs | Review dialog |
| A workspace clear can **stop after the current batch**, and reports `cleaned / total`; **Measure sizes** runs in chunks with progress and a stop control | Review dialog, storage-cleanup header |
| One row layout and relative size bars for Workspaces, Sessions, and Trash; **Measure sizes** targets the unmeasured rows among the current filter matches (including rows behind **Show more**), becomes **Measure again** once every match is known, and retries only the unfinished part after a failure | Storage cleanup header and Workspaces/Sessions rows |
| **Recent deletions** warns when the audit log stopped recording; each record carries bounded detail (failed items; the entries a purge actually removed) | Cleanup settings → Recent deletions |
| The 65th checked target is refused up front, and a review that still fails can **keep the first 64 and check again** | Workspaces / Sessions batch bars, review dialog |
| A restored workspace is **registered again** and a Session gets its pin/archive state back; a workspace whose original path is occupied can be **restored as a copy** | Trash → Restore (workspace entries) |
| Subagent logs fold under the Session they belong to | Settings → Storage cleanup → Sessions |
| Opt-in **Tokens** and **Cache hit** columns per Session (own and family totals, sort by usage) | Settings → Storage cleanup → Sessions → **Usage** toggle |
| See which trash entries were subagent logs and which Session they belong to | Settings → Storage cleanup → Trash (`Subagent` badge, `Parent` line) |
| See how much every workspace and Session uses, delete in bulk | Settings → **Storage cleanup** |
| **Open in the file manager**: a workspace folder, a Session folder, a trash entry, or the projection-cache directory | Workspaces / Sessions / Trash rows, single-target review summary, Trash header; on macOS an application bundle (`.app` etc.) is revealed in Finder instead of launched |
| A deleted Session leaves the sidebar immediately, without a page refresh | Any Session deletion |
| A deleted Session's `session_projcache` record goes with its files (skipped when the Host exposes no storage-domain service) | Automatic, after a Session deletion |
| Recover a mistake (items moved to the trash can be restored) | Settings → Storage cleanup → **Trash** |
| An idle Session open in the current Host can be **force-deleted and removed from the list immediately** (another Host process's held Session only has its log removed; its row there remains until that process closes or restarts), or queued for the next start | Review dialog → **Force delete** / **Schedule deletion for the next start**. Inspect or cancel queued entries in Settings |
| Tune cleanup policy (trash location/retention/capacity, audit log, scan budget, permanent deletion) | Settings → Storage cleanup → **Cleanup settings** |
| Read an audit trail and the result of the last start-up run | Settings → Storage cleanup → Cleanup settings → **Recent deletions** |
| Get warned when the trash is too large or too old, and clean the oldest entries (never automatic) | Settings → Storage cleanup → Trash |
| Search, sort, page, or failed Trash loads disarm pending purges; action and list errors have separate **Retry**/**Refresh** banners; failed-purge retry asks for confirmation; retention warnings note when they cover a filtered view | Settings → Storage cleanup → Trash |
| Read-only Git safety check (uncommitted changes, unpushed commits) before deleting a workspace folder | Workspace review dialog; can be disabled in cleanup settings |
| Pick Sessions by rules (creation, recent writes, archive, pin, size, workspace and origin), then preview and review one page at a time | Settings → Storage cleanup → Sessions → **Select by rules** |
| Let the agent see what could be cleaned and how much space it uses | Read-only tool `cleanup_inventory` |

**Only you can delete.** The agent-facing tool is read-only: it can report which Sessions and folders exist, how large they are, and why something cannot be deleted, but it has no delete entry point.

## Safety model

Five gates stand between a click and a deleted byte:

1. **Plan before execute.** A delete request first produces a *plan*: the exact targets, file/directory counts, bytes, warnings, and blockers. The plan is one-time and expires after 5 minutes; executing re-validates the world and refuses with `STATE_CHANGED` if anything moved.
2. **Trash and permanent modes.** Workspace deletion reviews and workspace clears move targets to `<DSH_HOME>/trash/dsh-cleanup/<time>-<name>/`, where they can be restored or permanently purged later. A review whose targets are all Sessions defaults to permanent deletion and shows the irreversible warning; switch to trash in the review to make it recoverable. If permanent deletion is disabled by settings or the Host, the review falls back to trash with a notice. Permanent deletion is the explicit other mode; for a workspace folder it also requires typing the folder name.
3. **The switch is re-read at execute.** The permanent-deletion switch is checked at plan and again at execute: turning it off after a plan was produced refuses with `PERMANENT_DISABLED`. Changing the trash location invalidates every reviewed plan (a fresh one is required); other settings do not disturb a reviewed delete.
4. **Only registered, canonical targets.** A workspace folder must be the main directory of a workspace DSH has registered (on DSH 0.4 it is read from the default environment's `mainDirectory`; older releases expose `Workspace.path`); before execution its path is re-resolved (`lstat` + `realpath`) and must still be that canonical path. Symlinks are refused. A workspace whose environment lists other folders is refused with an explanation instead of deleting the main folder and leaving the rest unregistered. The filesystem root, the home directory, `~/.dsh`, the Host process working directory **and its ancestors**, the trash itself, and shallow paths are protected.
5. **Check for active writers.** Immediate and deferred deletions probe the persistence write handle, including Sessions held by another Host. Workspace-folder deletion probes every Session with a stored `cwd` inside the folder, within the scan budget, at plan, admission and execution. A held handle or incomplete safety check blocks the operation. The explicit **Force delete** choice in the Session review is the only exception: it applies to idle Sessions and closes a local one through its captured AgentHandle before removing files, so the row leaves the list immediately; another Host process's claim is warned instead, and that process keeps its own row until it closes or restarts. A running Session, an unverifiable probe, or a locally live Session without a captured handle still blocks.

Two more guards apply to the bookkeeping:

- **Trash ownership.** Trash entries carry an ownership marker, a configured `trashRoot` may only point at a directory dedicated to this plugin, and foreign directories are never listed or deleted.
- **Self-owned state.** The plugin's queue, settings, and audit files live under `<DSH_HOME>/cleanup/` and are user-writable state, not a security boundary (see [Security note](#security-note)).

## Known limits

These are properties of DSH or of this release, not bugs to report:

- **A fully successful delete shows a toast instead of a result view.** After a clean delete or clear, the review closes and the shared DSH toast reports the count and size; moved items are restored from Settings → Storage cleanup → Trash. Partial, failed, skipped or stopped results keep the result view with Undo, retry and Open trash controls.
- **A DSH 0.4 multi-folder workspace is refused, not partially deleted.** A DSH 0.4 workspace's default environment may list several directories; since 0.7.0 a workspace target covers only the main directory. Extra directories block the workspace with `WORKSPACE_HAS_EXTRA_DIRECTORIES` (even when the main directory is missing): remove them in DSH's Edit workspace dialog (which does not delete the disk folders) before deleting the main directory. An unreadable environment or directory list blocks with `WORKSPACE_ENVIRONMENT_UNREADABLE` instead of guessing a directory.

- **An open Session can be force-closed and deleted, or queued for the next DSH start.** DSH holds its write handle for the life of the process and exposes no public API to close one Session. While active, the plugin captures the AgentHandle DSH receives when a Session is created or resumed, and a reviewed **Force delete** disposes that handle before deleting the log — the Session leaves the sidebar immediately. Capture only covers Sessions opened after the plugin attached; a Session opened before a Host or plugin reload keeps the ordinary `SESSION_LIVE` blocker until DSH restarts (restart once after updating the plugin). A running Session must be stopped first, and a Session held by another Host process sharing `$DSH_HOME` is not closed there: its row in that process remains until it closes or restarts. Workspace folders are never force-deleted. The workspace probe sees stored `cwd` values from other Hosts; DSH does not expose effective working directories across processes.
- **File deletion requires an independent Session log directory.** Session logs held in a shared database are listed with an unknown size and an explanation in review. Cleanup uses a hard-linked lock on the plugin's state filesystem. If that filesystem cannot create the lock, the Host reports an I/O error before deletion, restore or purge.
- **Restore restores the files, and best-effort the DSH state.** The payload always comes back. Registering a workspace again and restoring a Session's pin/archive set are best-effort: when the Host lacks the API or the registration fails, the files are still restored and the response reports it (`reRegistered: false`, `warnings`). When the original path is occupied, a workspace can be restored as a copy (`<name> (restored)`); a Session log directory cannot be renamed, so move the occupying path first.
- **The deferred queue deletes what it can.** When a queued entry names several roots, the roots a blocker attributes to stay queued for the next start while the rest runs; a blocker on a swept-in item (for example a subagent log) keeps the whole entry untouched. If the deletion ran but the queue file could not be written, the result says `persistenceError` and the entry stays for the next start.
- **The trash cross-volume precheck covers what can be known early.** In trash mode a Session log directory on another volume is reported as `TRASH_CROSS_DEVICE` at plan time; an unreadable directory or unknown device is still reported at execution.
- **A stopped audit log is visible, not silent.** Audit write failures never block a deletion, but the audit view warns with the last error; rotation trouble is reported separately while appends continue.
- **Settings have explicit effect boundaries.** A `trashRoot` change invalidates all reviewed plans (generate a fresh one); the permanent-deletion switch is re-read at execute; the audit ceiling applies once the audit log is rebuilt; the remaining fields apply to the next plan/measure.
- **Usage needs the Host's query seam.** The `Usage` view only appears when the Host exposes `sessionQuery.readSession(id)`; without it the columns are hidden (and `inventory.capabilities.usage` is `false`). Usage is folded from replay-validated logs, so a fork's inherited history is excluded from its own counts and a repeated request is counted once.
- **Projection-cache cleanup needs the Host's storage-domain service.** A deleted Session's `session_projcache` record is dropped with its files only when the Host exposes that service; otherwise the drop is silently skipped (`inventory.capabilities.projectionCache` is `false`, `cacheDropped: false` on the result). The record is a disposable fold cache, never user data, and it is rebuilt on demand.
- **The trash never auto-cleans.** Retention days and capacity are warnings only, and the user purges. Trashed payloads keep occupying disk until purged — a trashed Session's log is still on disk, which is exactly what makes restore possible.
- **Workspace Session counts can be lower bounds.** The Session catalog is capped (`inventory.truncated`, `sessionListCap`). When it is truncated, workspace rows show `≥ n` or "Session count incomplete" and the page summary and Trash badge use `≥` instead of presenting the capped number as exact.
- **Permanent deletion cannot be undone.** Session reviews default to permanent deletion; workspace reviews and clears still default to trash, which keeps the log on disk until you purge it. Permanent deletion of a workspace folder also requires typing the folder name.
- **Attachments are never cleaned, and the search index is the Host's.** The deletion set is the Session's stored log (plus its subagent logs). Attachment blobs a Session produced are outside that set and stay in place, and DSH reconciles its own search index.
- **Plugin state is not a security boundary.** The queue, settings overrides, audit log, and trash metadata are user-writable files under `<DSH_HOME>/cleanup/` (and the trash under `<DSH_HOME>/trash/dsh-cleanup/`). A process running as the same user could edit them or delete files directly; "deletion is a user action" is a rule of this plugin's own surfaces, not a sandbox.
- **One review plans at most 64 targets.** The family tree can name Session logs one by one, but the Host's plan carries at most 64 targets. A selection that needs more fails before any request is sent (`TOO_MANY_TARGETS`) and asks you to narrow it or clear in batches; a workspace-clear batch shrinks itself to fit and continues with the rest in later batches.
- **Opening a folder is best-effort.** The controls exist only when the Host platform has an opener (macOS, Windows, Linux). The Host resolves the directory itself and answers once the opener is started; a file manager that does not end up focused is not reported as an error. On macOS a bundle-looking path (`.app`, `.bundle`, `.workflow`, `.pkg`) is revealed in Finder rather than executed.
- **The sidebar header toggle depends on DSH's sidebar structure.** DSH 0.3.0 and 0.4.0 expose no action slot in the Workspaces header, so the icon toggle is mounted in that header's native action cluster and sets every workspace group's expansion through the `dsh-client-ui-workspace` view store. It appears only in the wide, grouped views (Workspaces or Workspace tree); the flat list, the collapsed rail and a missing live store remove it automatically instead of leaving a dead control. Only one state is shown: **Collapse all projects** while any rendered project is expanded, otherwise **Expand all projects** (read from the rendered group rows' `aria-expanded`). In Workspace-tree mode a nested workspace hidden under a collapsed parent does not by itself trigger Collapse all projects. A missing header or store hides the toggle; a later DSH change to the header action cluster, the group-row markers or the store interface needs an update for that DSH version.
- **Windows semantics are implemented but not machine-tested.** Drive/UNC roots, case-insensitive comparison, depth below the root, and junction refusal are covered by unit tests, but this release was validated on macOS; no Windows machine ran the destructive path.
- CI runs temporary-directory, browser DOM and package-install smoke tests. The Windows job covers native junction handling, volume rules and filesystem rename.

## Install

Install the bundle into a DSH profile, then refresh the Web page once. The Host half hot-applies, but the browser half is a client module that the page only picks up after a reload.

```sh
# Published npm version
dsh plugin --profile web add dsh-cleanup@0.7.0

# Tagged 0.7.0 release on GitHub
dsh plugin --profile web add github:xiaoyangren6514/dsh-cleanup#v0.7.0

# From the parent of the local checkout (same code as the tag)
dsh plugin --profile web add "$PWD/dsh-cleanup"
```

Use the profile you run (`web`, `demo`, `headless`, …). The npm version and the GitHub tag refer to the same fixed release. `dsh plugin --profile <name> <pnpm args>` forwards to pnpm inside the profile.

Remove it with `dsh plugin --profile web remove dsh-cleanup`, or disable/remove the bundle in Settings → Plugins. Removing the bundle does **not** delete the trash or the plugin's state files under `<DSH_HOME>/cleanup/`.

A local checkout is installed as a linked directory: do not move or delete it while it is in use, or the profile may fail to start. npm and GitHub installs are regular profile dependencies.

### Discover

DSH 0.2.2 (rc.1 / rc.2 / rc.3) ships **no official plugin market or index**. The Discover tab comes from the optional experimental plugin-market bundle (shipped profiles keep it off), and no index source is configured by default — you add an index URL yourself in Discover or Settings → Plugins. Community-run catalogs that publish DSH plugin indexes include:

- [awesome-dsh-plugin.com](https://awesome-dsh-plugin.com) — index at <https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json>
- [dshopen.org](https://dshopen.org)

Once `dsh-cleanup` is published and listed in one of those indexes, add that index URL, then install from Discover (it runs the same `dsh plugin add` step shown above) or from the CLI. Until then, use the npm/GitHub/local commands.

## Requirements and compatibility

- **DSH 0.2.2-rc.1, 0.2.2-rc.2, 0.2.2-rc.3, 0.3.0-rc.1, 0.3.0-rc.4 and 0.4.0-alpha.1** (tested). `package.json` declares `engines.dsh: >=0.2.2-alpha.3 <0.5.0`; the plugin manager checks it before install/enable and refuses incompatible runtimes instead of running on a half-broken API. rc.2 also added an exact-version plugin guard: it disables plugins that pin exact `@deepseek-ai/*` peer requirements, while this plugin declares only a semver range and therefore stays enabled. 0.6.3 was re-verified against rc.3 in an isolated instance with no code change (rc.3 only adds one client slot; the Host/Client seams this plugin uses are identical to rc.2). 0.6.8 was verified against 0.3.0-rc.1 in a live desktop profile — bundle active with no compatibility error, all three client slots registered, and the inventory route answering — again with no code change beyond widening the range: the previous `<0.3.0` bound admitted the 0.3.0 release candidates (a prerelease sorts below its release) but would have refused the 0.3.0 release itself. 0.6.9 was checked against 0.3.0-rc.4 in the running web profile: the connected page reports all three client slots active (`settings.section` id `cleanup`, `shell.overlay` id `dsh-cleanup-dialog`, `contextMenu.icon` key `cleanup.trash`), and the Host `agents`/`sessions` surfaces used by force deletion still match (`create`/`resume`/`createFromData` returning an `AgentHandle` with `dispose`; `sessions.get`/`list`).
- **DSH 0.4.0-alpha.1 (0.7.0).** Workspace directories are resolved from the default environment (`environments.mainDirectory`); a multi-folder environment is blocked with `WORKSPACE_HAS_EXTRA_DIRECTORIES`, and an unreadable environment with `WORKSPACE_ENVIRONMENT_UNREADABLE`. Inventory, planning, execution, measurement, the folder opener, trash restore and the deferred queue use the same resolution. 0.7.0 was verified in a running 0.4.0-alpha.1 web profile after a plugin-manager profile recomposition: all nine registered workspaces returned their real main directories and an `extraPaths` array (the empty-path `PATH_NOT_ABSOLUTE` rows seen with 0.6.9 are gone), and a read-only plan for one workspace succeeded with no blockers. The client half is covered by the DOM tests; refresh the page to load its new module. The same release widens `engines.dsh` to `>=0.2.2-alpha.3 <0.5.0`: DSH matches with `includePrerelease`, so the whole 0.4.x line (including 0.4.0 final) and 0.5.0 prereleases are admitted; the tested build remains 0.4.0-alpha.1.
- **Node.js ≥ 20** for the Host half.
- The 0.6.5 maintenance code was exercised with DSH 0.2.3-alpha.4's JSONL persistence, exact session observations, and workspace registry in an isolated process.
- **Web GUI.** The browser half is a web client module, registered through `window.__ModuleLoader__` and the `shell.overlay` / `settings.section` / `contextMenu.*` slots.
- **macOS (`darwin`), Linux, and Windows (`win32`).** The bundle declares `dsh.bundle.platforms: ["darwin", "linux", "win32"]`. On Windows the plugin works with drive roots and backslash paths: drive roots, the system directories (`C:\Windows`, `Program Files`, `ProgramData`), and the home directory's parent are protected, path comparison is case-insensitive, and depth is counted below the drive root, so `C:\proj` is refused as a top-level path just like `/proj`. Junctions are refused like symlinks. These Windows semantics are implemented and unit-tested, but this release was validated on macOS only — see [Known limits](#known-limits).
- **Local filesystem.** The plugin acts on paths the Host process can see; remote or non-local filesystem providers are not understood.

## UI language

Plugin surfaces (settings page, review dialog, menus, notifications) are written in **Simplified Chinese and English** only. DSH 0.2.2 also ships Japanese, Spanish, French, German, Russian, and Brazilian Portuguese; on those DSH UI languages this plugin's pages **fall back to English** rather than showing machine-translated text. There is no translation of the plugin UI into those six languages.

The plugin-manager display metadata (`locale/*.json`) ships **eight languages**, so the plugin title and short description in Settings → Plugins render in the active language. The long-form detail document is Chinese by default: [docs/DETAIL.md](docs/DETAIL.md), with the English edition in [docs/DETAIL.en.md](docs/DETAIL.en.md). A Chinese UI reads the Chinese document, an English UI reads the English one, and the other built-in languages read the Chinese default.

## Docs

- [FAQ](docs/FAQ.md) — deletion, recovery, live Sessions, the queue, the trash, settings, audit, Git checks, usage, opening directories, languages, troubleshooting
- [Detail document](docs/DETAIL.md) — long-form capability and safety description, Chinese by default, also the market detail page ([English edition](docs/DETAIL.en.md))
- [Specification](SPEC.md) — the frozen Host ↔ browser contract
- [Changelog](CHANGELOG.md) — release notes

## License

[MIT](LICENSE) © 2026 fly.

## Security note

Deletion is a user action, not an agent action: the only agent-facing surface is the read-only `cleanup_inventory` tool. The plugin never writes into DSH's own configuration, never appends to `document.body`, and makes no outbound network requests — its only HTTP calls are same-origin requests to the local Host API, and everything runs against paths the Host already knows. The remaining trust boundary is OS-level: any process with the same permissions as the Host can read and write the plugin's state files and can delete files directly. Treat the profile directory as private.

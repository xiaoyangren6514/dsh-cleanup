# dsh-cleanup — implementation contract (frozen)

Read this file completely before writing code. Anything not stated here is an implementation
decision you own; anything stated here is frozen so the two halves and the tests agree.

## 1. What this plugin is

A persistent DSH bundle (`dsh-cleanup`) that deletes three things the shipped product
deliberately never deletes:

1. **A registered Workspace's main directory** — the real folder on disk (recursively).
2. **A Session** — its stored log and its subagent-descendant logs.
3. **Every Session log of a Workspace** — the logs only; the folder and its registration stay.

Since 0.7.0 a DSH 0.4 workspace is resolved through its default environment:
`workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` is the main directory the plugin
may delete. A workspace whose environment lists additional directories is blocked rather than
deleting the main directory and leaving the others unregistered (§5.3).

Four product rules drive every design decision:

- **Review before destruction.** Nothing is deleted on a single click. The user first sees a
  *plan*: exactly which directories and sessions, how many files, how many bytes, what will
  break, what is blocked.
- **Recoverable by default, except for Session reviews.** Workspace deletion reviews and workspace
  clears default to moving the target into a trash directory inside `$DSH_HOME`, with restore and
  permanent purge available from the same page. A review whose targets are all Sessions starts in
  permanent-deletion mode (0.7.0) and shows the irreversible warning; the user may switch it to trash
  in the review. If the Host or cleanup settings disable permanent deletion, the review falls back to
  trash with a notice. Permanent deletion for a Workspace directory additionally requires typing the
  folder name.
- **Ownership, not paths.** Only a **registered Workspace** may have its directory deleted, and
  only at the registry's stored canonical path, re-canonicalized at delete time. There is no
  "delete any path" API.
- **Refuse rather than guess.** A live session, a symlink, a re-pointed path, a protected root, a
  cross-volume trash move, or a directory that contains `$DSH_HOME` blocks the deletion with a
  precise code and message. The plugin never works around a refusal, except through the explicit
  force-delete review (§4.3): a session that is open in this app run but **idle** may be closed and
  deleted now after the user opts in, while a running session, an unverifiable liveness probe, a
  session this Host cannot close, a Session whose write lease another Host process holds, and every
  workspace folder stay blocked.

The agent gets a **read-only** inventory tool. Deletion is user-only, performed from the UI.

Since 0.6.0 the plugin also *shows what it deletes*, and stops leaving residue:

- **Usage insight.** Per-Session token usage and cache-hit rate folded from the Session's own log
  through the Host's query seam (§4.10, §5.11), opt-in from the Sessions list and switchable off.
- **The Session family as a tree.** The review dialog renders subagent descendants as a tree with one
  checkbox per node (§9), so a user can keep one runaway subagent log while deleting its parent.
- **No projection-cache residue.** A deleted Session's `session_projcache` record goes with its files
  (§5.5), and deleting emits the shipped `api-session/removed` event, so the sidebar row leaves
  without a page reload.
- **Open in the file manager.** A folder/cache opener that only ever opens a directory the Host
  resolved itself from an id — never a caller-supplied path (§4.11).

The published bundle declares `dsh.bundle.platforms: ["darwin", "linux", "win32"]`: the destructive
path handling is written for both POSIX and Windows spellings — a drive or UNC root, a
case-insensitive comparison, and a depth counted below that root, so `C:\proj` is refused as a
top-level path just like `/proj` — and the plugin manager skips the layer only on the platforms the
manifest does not name.

The published manifest declares `engines.dsh: ">=0.3.0-rc.1 <0.5.0"`; the plugin manager refuses
older runtimes before install or enable, and `includePrerelease` matching admits 0.3.0-rc.1 and
later 0.3.x, 0.4.x (including 0.4.0 final) and 0.5.0 prereleases. This release is verified at runtime
only with DSH 0.4.0-alpha.1; the DSH 0.3 path model is covered by compatibility unit tests, not a
live 0.3 run.

`sessionPersistence.capabilities()` and `reserveDeletion(id, { signal })` first appear in DSH
0.4.0-alpha.1; DSH 0.3.x (0.3.0-rc.1, 0.3.0-rc.4, 0.3.0) has neither. On 0.4 the reservation holds the
backend's single-writer lease for the whole deletion (`reservation.delete()` for permanent removal;
trash mode moves the directory while the reservation is held and releases it afterwards) and
`capabilities().delete` reports whether the backend can delete stored data at all. On 0.3 execution
keeps the historical open/close write probe, which releases the claim before the mutation, so a
cross-process write window remains on that line. The engine does not claim an official reservation
on 0.3.

## 2. Files and write scopes

| Path | Owner | Notes |
|---|---|---|
| `package.json`, `CHANGELOG.md`, `cordis.patch.yml`, `locale/*.json`, `icon.svg`, `README.md`, `docs/*`, `.github/workflows/*` | Lead | Do not edit |
| `lib/paths.js` | Lead | Frozen; do not edit. Read it and use it |
| `lib/engine.js` | host-dev | Host domain logic (scan, plan, execute, trash, usage, open) |
| `lib/usage.js` | host-dev | Usage folding (§5.11); pure, imports Node builtins only |
| `lib/open.js` | host-dev | Platform directory opener (§4.11); argument vector, never a shell string |
| `index.js` | host-dev | `apply(ctx, config)`: routes + read-only tool |
| `client.js` | client-dev | Browser half |
| `test/*.test.mjs` | qa-dev | `node --test 'test/**/*.test.mjs'` |
| `scripts/check-contract.mjs` | Lead | `npm run check`: SPEC ↔ routes ↔ emitted codes ↔ locale dictionary gate |

Only the runtime and user-facing documentation ship in the package: `index.js`, `client.js`,
`lib/*.js`, `cordis.patch.yml`, `locale/**`, `icon.svg`, `docs/{DETAIL,DETAIL.en,FAQ}.md`,
`README.md`, `README.zh.md`, `CHANGELOG.md`, `LICENSE`, and this SPEC (see `package.json` `files`).
`test/` and `scripts/` stay in the repository, and `docs/internal/` holds local engineering records
(gitignored); none of them are published with the bundle.

`index.js` and `lib/engine.js` must import **only Node builtins** (`node:fs/promises`,
`node:path`, `node:os`, `node:crypto`, `node:v8`?) and each other by relative path
(`./lib/paths.js`, `./lib/engine.js`). Never import an `@deepseek-ai/*` package: the bundle is
installed as a link into the profile, so a bare import would not resolve.

`client.js` may `require('react')` only; it must not require any `@deepseek-ai/*` package.
Inline its own styles with a `<style>` element it owns and removes on dispose.

ESM only (`"type": "module"`). `index.js` exports `name`, `inject`, and `apply`.

## 3. Host: lifecycle

```js
export const name = 'dsh-cleanup'
// Required: without these the plugin has nothing to operate on and must stay inactive.
export const inject = ['connection', 'workspaceRegistry', 'sessionPersistence']
// Optional members are read with ctx.get(...) and degrade, never throw:
//   ctx.get('sessions')      SessionStore      — live check
//   ctx.get('agents')        AgentRegistry     — live/running check; force-close AgentHandle capture
//   ctx.get('tools')         ToolRegistry      — read-only inventory tool
//   ctx.get('sessionQuery')  SessionQuery      — token usage folding (§4.10, §5.11)
//   ctx.get('storageDomain') StorageDomain     — projection-cache record drop (§5.5)
export function apply(ctx, config) { /* ... */ }
```

A workspace is resolved through the shipped registry shape in force. DSH 0.4 exposes
`workspaceRegistry.environments` and each Workspace names `defaultEnvironmentId`; older releases expose
`Workspace.path`. The environment is required for an environment-backed workspace: an absent or
unreadable environment store blocks that workspace (`WORKSPACE_ENVIRONMENT_UNREADABLE`, §5.3).

`config` (plain object, no Schema export; read with defaults):

| Field | Default | Meaning |
|---|---|---|
| `trashRoot` | `$DSH_HOME/trash/dsh-cleanup` | Where trash entries are moved |
| `maxScanEntries` | `200000` | Walk budget per directory before reporting `truncated` |
| `scanTimeoutMs` | `4000` | Wall-clock budget per directory walk |
| `planTtlMs` | `300000` | Plan validity window |
| `allowPermanentDeletion` | `true` | When false, only trash mode is offered |
| `maxPlans` | `32` | Retained plan count; oldest evicted. Numeric knobs are clamped to at least 1 (`0` becomes `1`); `maxScanEntries`, `scanTimeoutMs`, and `planTtlMs` fall back to their defaults for non-positive values |
| `deferredFile` | `$DSH_HOME/cleanup/deferred.json` | Persistent deferred-deletion queue (see §4.7) |
| `settingsFile` | `<queue dir>/settings.json` (default `$DSH_HOME/cleanup/settings.json`) | User overrides edited from the Settings page (§4.8). Precedence: this file > the row `config` > the defaults above. Missing/corrupt file means "no overrides". Plugin state files are colocated: configuring `deferredFile` moves the default settings/audit files next to it |
| `auditFile` | `<queue dir>/audit.jsonl` (default `$DSH_HOME/cleanup/audit.jsonl`) | Append-only deletion audit log, rotated to `audit.jsonl.1` past `auditMaxBytes` (§5.9) |
| `auditEnabled` | `true` | Record deletions/skips/queue operations in the audit log |
| `auditMaxBytes` | `2097152` | Rotate the audit log past this size |
| `trashRetentionDays` | `0` | Warn when the oldest trash entry is older than this; `0` disables the warning. Never deletes automatically |
| `trashMaxBytes` | `0` | Warn when the trash exceeds this size; `0` disables the warning. Never deletes automatically |
| `gitSafetyCheck` | `true` | Before a workspace directory is deleted, run read-only `git status`/`git rev-list` probes and warn about uncommitted/unpushed work. Never blocks; a missing `git`, a non-repository folder, or a probe timeout is silently skipped |

Register every resource with `ctx.effect(...)` and return the disposer. All route registrations
go through `ctx.connection.fetch.register`. `apply` must never throw for an optional service.

Two optional capabilities are services that may be absent; one is a platform fact. `inventory`
(§4.1) reports all three as `capabilities`, and the Client hides a surface whose flag is false:

| Flag | True when |
|---|---|
| `usage` | The `sessionQuery` service exposes `observeSession(id, options)` or the legacy `readSession(id)` |
| `projectionCache` | The `storageDomain` service resolves a `session_projcache` domain with a `sessions` table |
| `openPath` | `process.platform` is `darwin`, `win32`, or `linux` |

Deleting a Session also emits the shipped `api-session/removed` event with the Session id, so every
connected Client drops the sidebar row exactly as it does for a disposed Session. Emitting is
best-effort: a minimal Host or a test context may have no `emit`, which must never change a result.

`sessionPersistence` on DSH 0.4.0-alpha.1 exposes `capabilities()` and `reserveDeletion(id, options)`;
DSH 0.3.x does not. On 0.4, a backend whose `capabilities().delete` is `false` cannot delete stored
Sessions: an explicit Session target is blocked with `SESSION_NOT_DELETABLE` at plan and at
admission, while a Session swept in by a workspace target is skipped rather than made a blocker
(§5.2/§5.5). On 0.3 execution uses the historical open/close write probe and the cross-process write
window documented in §5.2; the plugin does not pretend a reservation exists there.

## 4. Host: HTTP routes

All routes are on the authenticated shared channel: `path` starts with `/api/`, `methods: ['POST']`,
`requestBody: 'buffered'`. Exactly one route may own a path. Every route body is JSON; an invalid
or missing body — and any request whose fields are invalid — answers HTTP 400 with
`{ ok: false, error: { code: 'BAD_REQUEST', message } }`. Every other domain failure is HTTP 200
with `ok: false`, including one raised by a route before the engine is reached.

The cleanup API only accepts small control payloads: a request whose declared `content-length` or
decoded UTF-8 text exceeds 1 MiB answers HTTP 400 `BAD_REQUEST` before the body is parsed, and a body
that parses to something other than a JSON object is `BAD_REQUEST` too. The browser half only sends
small control payloads.

**Response envelope.** HTTP 200 for every handled request, success or domain failure:

```jsonc
{ "ok": true,  "...": "payload" }
{ "ok": false, "error": { "code": "SESSION_LIVE", "message": "…", "details": { } } }
```

`message` is English, model/log-facing. The UI translates from `code`; it falls back to
`message` only for codes it does not know. HTTP 500 is reserved for a programming error
(the client shows a generic failure); still answer with the envelope.

### 4.1 `POST /api/cleanup.inventory`

Request: `{}`.

```jsonc
{
  "ok": true,
  "generatedAt": 1730000000000,
  "dshHome": "/Users/x/.dsh",
  "capabilities": { "usage": true, "projectionCache": true, "openPath": true },  // see §3
  "trash": { "root": "/Users/x/.dsh/trash/dsh-cleanup", "entries": 2, "bytes": 4096,
             "oldestMovedAt": 1730000000000, "overRetention": false, "overCapacity": false,
             "suggestedEntryIds": [] },   // oldest entries whose purge gets under trashMaxBytes
             // optional, present only when they apply:
             //   "truncated": true       — enumeration hit its cap, so counts/bytes are lower bounds
             //   "bytesComplete": false  — an entry meta was unreadable, so `bytes` is a lower bound
             //   "unavailable": true, "code": "TRASH_UNAVAILABLE" — the configured root cannot be used
  "workspaces": [{
    "id": "ws-…",
    "path": "/abs/dir",            // main directory: default environment (0.4) or stored path (0.3)
    "extraPaths": ["/abs/other"],  // 0.4: additional environment directories (block the workspace)
    "title": "proj",               // registry title
    "state": "ok",                 // "ok" | "missing" | "unsafe"
    "stateCode": null,             // "WORKSPACE_MISSING" | "WORKSPACE_SYMLINK" | "PATH_PROTECTED" | "WORKSPACE_HAS_EXTRA_DIRECTORIES" | …
    "sessionCount": 3,             // registry account size (entity.sessionIds.length)
    "sessionsInside": 5,           // stored sessions whose header.cwd is inside path
    "hasGit": true,
    "liveSessions": ["session-…"], // live or running sessions with cwd inside path
    "deletable": false,
    "blockerCodes": ["WORKSPACE_HAS_LIVE_SESSIONS"]
  }],
  "sessions": [{
    "id": "session-…",
    "workspaceId": "ws-…",         // explicit membership or an inherited subagent workspace
    "cwd": "/abs/dir",             // header.cwd, null when absent
    "createdAt": 1730000000000,    // header.createdAt (epoch ms)
    "eventCount": 42,              // snapshot.eventCount when present
    "sizeBytes": 12345,            // main log size from the snapshot, or null when unknown
    "bytesSource": "snapshot",    // "snapshot" | "none"
    "origin": "subagent",          // header.origin, else null
    "parentSessionId": "session-…",// header.parentSession, else null
    "live": false,
    "running": false,
    "archived": false,
    "pinned": false,
    "deletable": true,             // true exactly when blockerCodes is empty
    "blockerCodes": []
  }],
  "truncated": false,              // true when the session list hit an internal cap
  "sessionListCap": 2000,         // the cap named above, so consumers never hardcode it
  "deferred": { "count": 0, "retained": 0, "lastRun": null },   // queued deletions, see §4.7
  "audit": {
    "enabled": true,
    "healthy": true,                 // false when the last write failed (0.6.3)
    "writeFailures": 0,
    "lastWriteAt": 1730000000000,    // or null
    "lastError": null,               // last append failure message, or null
    "lastRotationError": null,       // last rotation trouble, or null
    "lastStartup": { "at": 0, "applied": 0, "skipped": 0, "failed": 0 },   // or null
    // 0.6.6: the same five health fields grouped; the flat fields above stay for older clients
    "health": { "healthy": true, "writeFailures": 0, "lastWriteAt": 1730000000000,
                "lastError": null, "lastRotationError": null },
    "recent": [ { "at": 0, "source": "immediate", "action": "delete", "mode": "trash",
                  "targets": [ { "kind": "session", "id": "session-…" } ],
                  "status": "trashed", "code": null, "bytes": 0,
                  "items": [ { "kind": "session", "id": "session-…", "status": "trashed", "code": null,
                               "path": "/Users/x/.dsh/sessions/…", "title": null } ],
                  "entryIds": ["20261112T…-session-…"] } ]               // newest first, max 10
  }
}
```

`workspaces` comes from `ctx.workspaceRegistry.list()`; `sessions` from
`ctx.sessionPersistence.list()`. The response must be pure JSON (no `undefined`, no `Date`).
A subagent with no explicit registry membership inherits the nearest explicit workspace in its
known parent chain. Shared-storage rows carry `sharedStorage: true` and have no per-log size.
For a DSH 0.4 workspace, `path` and `extraPaths` are read from its default environment
(`environments.mainDirectory` and the remaining `resources`); the environment's directories are
ordered with the main directory first. `extraPaths` is always an array on a 0.7.0 Host (empty when
the environment lists one directory or the row is an older shape) and is also projected by the
read-only tool (§6).

`audit.healthy` / `writeFailures` / `lastError` / `lastRotationError` are the running log's write
health: auditing never blocks a deletion (§5.9), so this is how the UI can tell the user their audit
trail stopped recording. `healthy` describes the **current** append state (a later success clears
`lastError` and is healthy again); `writeFailures` is the cumulative count since start. A rotation
failure leaves `lastRotationError` while appends continue — the file may stay above `auditMaxBytes`
until a rotation succeeds. Since 0.6.6 the same five fields are also grouped as `audit.health`; the
flat fields stay and always carry the same values, so a client may read either shape — a Host older
than 0.6.6 sends only the flat fields. A record's `items` (≤512), `entries` (≤50, purge) and
`entryIds` (≤200) are optional bounded detail; they are omitted when empty. A deletion item may carry
the pre-execution `path`, `title` and failure `message`; each text field is bounded to 1,024
characters. When the item list was capped, `itemsTotal` and `itemsFailedTotal` report the real totals.

### 4.2 `POST /api/cleanup.measure`

Request: `{ "workspaceIds": ["ws-…"], "sessionIds": ["session-…"] }` (both optional).
Bounded node:fs walks, honoring `maxScanEntries`/`scanTimeoutMs`.
A workspace id measures the main directory of its default environment (or the stored path on older
DSH); additional environment directories are reported by `extraPaths` on the inventory row (§4.1) and
are not part of this measurement.

```jsonc
{
  "ok": true,
  "workspaces": { "ws-…": { "bytes": 10, "files": 12, "dirs": 3, "newestMtime": 1730000000000, "truncated": false } },
  "sessions":   { "session-…": { "bytes": 99, "files": 2, "bytesSource": "walk", "truncated": false, "missing": false } }
}
```
A missing directory reports `{ "bytes": 0, "files": 0, "dirs": 0, "truncated": false, "missing": true }`.
Unknown ids are absent from the maps. Walks skip symlinks and disappearing descendants, and flag the
result as `truncated` when a permissions error or scan budget leaves part of the tree unread. Sizes
sum logical file lengths. Sparse files, hard links, shared filesystem blocks and files moved within
the same volume can make reclaimed space different from that sum. A stored session without an
independent log directory reports `bytes: null`, `unknown: true` and `bytesSource: "none"`. A request whose client aborts answers `CANCELLED` before any
walk starts (or as soon as the in-flight walk observes the abort), so a closed dialog cannot leave a
scan running.

### 4.3 `POST /api/cleanup.plan`

Request:

```jsonc
{
  "targets": [ { "kind": "workspace", "id": "ws-…" }, { "kind": "session", "id": "session-…" } ],
  "mode": "trash",                 // "trash" | "permanent"
  "includeSessions": true,         // workspace targets: also delete the Sessions the workspace owns (registry members + inherited subagent members)
  "includeDescendants": true,      // session targets: also delete subagent descendants
  "force": false                   // optional; only session targets, only bypasses idle live sessions
}
```

Response `{ ok: true, plan: Plan }` where

```jsonc
{
  "planId": "b3f0…",               // opaque, single-use
  "createdAt": 1730000000000,
  "expiresAt": 1730000300000,
  "mode": "trash",
  "allowPermanentDeletion": true,
  "force": true,                   // present only when the review accepted force-deleting idle live sessions
  "targets": [ { "kind": "workspace", "id": "ws-…", "title": "proj", "path": "/abs/dir" } ],
  "items": [
    { "kind": "workspace-dir", "id": "ws-…", "title": "proj", "path": "/abs/dir",
      "bytes": 1024, "files": 10, "dirs": 3, "truncated": false },
    { "kind": "session", "id": "session-…", "workspaceId": "ws-…", "title": null,
      "path": "/Users/x/.dsh/sessions/--…--/session-…", "bytes": 99, "files": 2, "bytesSource": "walk",
      "parentSessionId": null, "isDescendant": true }
  ],
  "totals": { "workspaces": 1, "sessions": 2, "files": 12, "dirs": 3, "bytes": 1123 },
  "warnings": [ { "code": "WORKSPACE_HAS_GIT", "message": "…", "sessionId": null, "workspaceId": "ws-…" } ],
  "blockers": [ { "code": "SESSION_LIVE", "message": "…", "sessionId": "session-…", "workspaceId": null } ],
  "confirmation": { "kind": "typed-name", "expected": "proj", "label": "proj" } // or null
}
```

`force` is an optional boolean (default `false`) accepted only when every target is a `session`; a
`workspace` target answers `BAD_REQUEST` because a workspace folder is never force-deleted. With
`force: true`, a definite idle **local** `SESSION_LIVE` stops being a blocker only while the Host
holds the AgentHandle captured when DSH created or resumed that Session; it is reported as the
`FORCED_LIVE_SESSION` warning instead. **A cross-process write claim is never downgraded:** another
Host process's claim on an explicitly targeted Session remains a `SESSION_LIVE` blocker at plan time,
and force never skips the execution-time cross-process check. On DSH 0.4 that check is the official
deletion reservation, so a claim acquired after review fails that item with the log untouched; on
DSH 0.3 it is the open/close probe, whose window remains. `SESSION_RUNNING`, an unverifiable liveness probe, a locally
live Session whose handle was not captured, and a backend that reports deletion unsupported keep
their blockers. The plan carries `"force": true`, and `execute` follows the reviewed flag: admission
and the per-mutation re-check bypass the idle-live refusal only while the Session is closable; before
any file mutation the engine closes the captured AgentHandle (bounded to 20 seconds) and re-checks
that the Session is no longer live. Force never skips the per-item cross-process write lease; a
closer timeout or failure leaves the log and registry state untouched. Path, identity, trash and
confirmation rules remain fully in force. Disposing the handle uses DSH's normal agent/session
disposal path, so the Session leaves the session list immediately. A Session live in this Host
before capture attached (for example after a plugin hot reload) keeps `SESSION_LIVE` until DSH
restarts; another Host process that holds the Session keeps its own row and log because the deletion
is blocked. The UI must therefore offer `force` as an explicit, default-off review choice that states
this closure and the cross-process limit (§9). `/api/cleanup.defer` rejects `force` with
`BAD_REQUEST`; the deferred queue applies only the ordinary non-force rules.

Blocking and warning decisions are in §5. A session item records its byte source (`snapshot`, `walk`,
or `none`). A `snapshot` counts the main log only. A truncated walk is a lower bound and
`bytesUnknown` marks a stored target with no independent log directory. A deletion plan blocks that
target with `SESSION_NOT_DELETABLE`. In `trash` mode a Session log directory whose device differs
from the trash volume is reported as a `TRASH_CROSS_DEVICE` blocker at plan time (0.6.3), matching
the workspace-directory check in §5.3: the user learns before confirming that the move cannot be
atomic. `totals.dirs` sums the nested directories the size walk
finds inside each target (a target directory itself is not counted, by the same rule for session and
workspace items). `confirmation` is non-null exactly when the plan deletes one **workspace directory**
that still exists and `mode === "permanent"`; `expected` is that directory's final path segment;
`label` is the same directory's workspace title, falling back to `expected`, for the prompt.

A request whose client aborts answers `CANCELLED` before any resolve/scan begins (or as soon as the
in-flight scan observes the abort); the persistence listing, the directory walks and the per-target
inspection all observe the same signal.

This is deliberately **independent of `blockers`**: a blocked plan cannot execute now, but the user can
still choose the deferred route (§4.7), and the typed folder name is the same deliberation gate the
start-up run re-validates. The dialog keeps its destructive button disabled while blockers exist; the
typed input is what enables the deferred action. An **existing workspace directory** is a workspace target
the plan does not report `WORKSPACE_MISSING` for. A permanent plan naming more than one of them is
refused outright with `PERMANENT_MULTIPLE_DIRECTORIES` and creates no plan, so one typed name never
authorizes deleting several folders (the trash mode covers batch deletion); `PERMANENT_DISABLED` is
decided before this refusal, and a blocked target keeps its blockers on a plan that stays single.
The UI enables its destructive button only when `blockers` is empty and the typed text equals
`expected` (when required).
A DSH 0.4 workspace target names the main directory of its default environment. A workspace that also
lists other environment directories is blocked (`WORKSPACE_HAS_EXTRA_DIRECTORIES`) and cannot be
executed; an environment whose directory set cannot be read is blocked with
`WORKSPACE_ENVIRONMENT_UNREADABLE`. Neither case deletes anything.

### 4.4 `POST /api/cleanup.delete`

Request: `{ "planId": "b3f0…", "confirmationText": "proj" }` (text omitted when not required).

The plan is consumed once this call looks it up, even when the call then fails: a second call answers
`PLAN_UNKNOWN`.
A plan older than `expiresAt` answers `PLAN_EXPIRED` and requires a fresh plan — expiry is classified
at execute time, so an expired plan is still found until the `maxPlans` bound evicts it. Only a plan that was actually looked up is consumed: a request rejected for its own invalid shape (`BAD_REQUEST`) leaves the plan
usable, including a valid `planId` with a non-string `confirmationText`.

```jsonc
{
  "ok": true,
  "result": {
    "items": [
      { "kind": "workspace-dir", "id": "ws-…", "status": "trashed",  // "trashed" | "deleted" | "failed"
        "error": null, "movedTo": "/Users/x/.dsh/trash/dsh-cleanup/…",
        "entryId": "20261112T101500Z-proj-8f3a", "bytes": 1024 },
      { "kind": "session", "id": "session-…", "status": "trashed", "error": null, "movedTo": "…",
        "entryId": "20261112T101500Z-session-…", "bytes": 99 }
    ],
    "totals": { "trashed": 2, "deleted": 0, "failed": 0, "bytes": 1123 }
  }
}
```

A plan is all-or-nothing at admission: before touching anything, re-check state (§5.6). If the
world changed, answer `{ ok: false, error: { code: "STATE_CHANGED", … } }` and change nothing.
The permanent-deletion switch is re-read here, not trusted from the plan: a plan whose mode is
`permanent` while `allowPermanentDeletion` is now false answers `PERMANENT_DISABLED` and changes
nothing. This check runs after plan lookup/expiry and **before** the typed confirmation is validated,
so a disabled mode answers the precise reason rather than a confirmation error.
After admission, each item succeeds or fails independently; one failure does not roll back the
others, and the result reports every item.

For a Session item with a stored directory on **DSH 0.4.0-alpha.1**, the per-item mutation is
preceded by the persistence backend's deletion reservation (`reserveDeletion(id, { signal })`). The
reservation holds the cross-process write lease for the whole mutation: a permanent item is removed
through `reservation.delete()` (the directory is then checked; a tree the backend left behind is
removed through the bounded safety walk or fails the item), while a trash item moves the directory
while the reservation is held and releases it afterwards. A failed reservation reports `SESSION_LIVE`
(the lease is owned), `SESSION_NOT_DELETABLE` (the backend cannot delete stored data) or `IO_ERROR`,
and leaves the log and its registry state untouched. A 0.4 backend whose `capabilities().delete` is
`false` blocks the explicit target at plan and at admission with `SESSION_NOT_DELETABLE`. A
cancellation while an item waits for the reservation is an item-level `CANCELLED`; earlier results
are still returned and the audit record is still written, with no rollback. **DSH 0.3.x has no
`capabilities()`/`reserveDeletion()`**: execution opens the write handle, closes it and then mutates,
so a cross-process writer can acquire in the gap (§5.2). Deleting a Session item also drops its
pin/archive sets and detaches it from its owning Workspace (`detachSession`) before the mutation
whenever the entity exposes that method (DSH 0.3.0-rc.4 Workspace entities already do; earlier 0.3
builds may not). A failed registry drop restores what it can; the item keeps its original error code
and any rollback failure is appended to its message.

A workspace item can fail **after** its directory already moved: the trash move succeeded and only the
registration delete failed. That item is `failed` with `IO_ERROR` **and** still reports the trash entry
in `movedTo`, because the payload really is there and the user needs to know where. The trash entry is
fully prepared (ownership marker + `meta.json`, §5.7) **before** the payload moves, so a metadata
failure happens while the user's data is still in place: the item fails with `IO_ERROR` and
`movedTo: null`, nothing was moved, and no entry is left. A permanent deletion that failed after the
directory was removed keeps `movedTo: null` (nowhere to recover from).
`totals.bytes` counts only items whose status is `trashed` or `deleted`; a failed item contributes to
`totals.failed` only.

Every item carries `entryId`: the trash entry id for `status: "trashed"` items, `null` for
`deleted` items, and for a `failed` item it is the entry id **only** when the payload already moved
into the trash and a later step failed (the same case that keeps `movedTo` non-null), otherwise
`null`. The client uses it to offer a one-click undo (`trash.restore`) without re-reading the trash
list. A fully successful result closes with a toast instead (0.7.0); the done view that offers this
undo is reserved for partial or failed results.

A Session item that removed its artifact directory — or found it already missing, including a
Session that never materialized on disk — additionally reports
`"cacheDropped": true` when the shipped projection-cache record was dropped with it **or there was
no record to drop** (a Session that was never checkpointed), `false` when an existing record could
not be dropped (the storage service is absent, the domain is closed, or the delete threw). The field is absent for workspace items and for items that failed before touching the
filesystem. After every Session item with status `trashed` or `deleted` the Host emits
`api-session/removed` with that id (§5.5).

### 4.5 Trash routes

`POST /api/cleanup.trash.list` accepts `{ offset?, limit?, sort?, query? }`. `offset` starts at zero,
`limit` is 1–2000, and `sort` accepts `newest`, `oldest`, `largest` or `title`. The default is the
first 2,000 entries, newest first. `query` is a case-insensitive substring of the title, original
path or entry id. The response reports matching totals, the current page and `nextOffset` (or null).

```jsonc
{
  "ok": true,
  "entries": [{
    "id": "20261104T101500Z-proj-8f3a",
    "kind": "workspace-dir",         // "workspace-dir" | "session"
    "title": "proj",
    "originalPath": "/abs/dir",
    "movedAt": 1730000000000,
    "bytes": 1024, "files": 10, "dirs": 3,
    "origin": null,                  // session header.origin when it was recorded ("subagent" marks a subagent log)
    "parentSessionId": null,         // session header.parentSession when it was recorded
    "restorable": true,
    "restorableCode": null           // "RESTORE_ORIGINAL_EXISTS" | "RESTORE_ORIGINAL_MISSING" | …
  }],
  "totals": { "entries": 1, "bytes": 1024 },
  "total": 1, "offset": 0, "limit": 2000, "returned": 1,
  "truncated": false, "nextOffset": null, "sort": "newest", "query": ""
}
```
An unreadable trash entry is listed with `restorable: false` rather than omitted; such an entry
reports `kind: null`, `originalPath: null`, and its entry id as `title`; `bytes`/`files`/`dirs` fall
back to `0`, and `movedAt` falls back to the entry directory's mtime.

`origin` and `parentSessionId` are recorded from the Session header when the entry is created, so a
subagent log stays recognizable after its parent is gone (the trash UI marks it). Entries written by
older builds carry no such fields and report `null` for both; a hand-edited or legacy `meta.json`
that stores an empty string for either field also reports `null` (the client keeps its own
non-empty guard only as defense in depth).

`POST /api/cleanup.trash.restore` — request `{ "entryId": "…", "restoreMode?": "original" | "sibling" }`
(default `original`) →

```jsonc
{
  "ok": true,
  "restoredTo": "/abs/dir",            // the original path, or the Host-generated sibling path
  "reRegistered": true,               // workspace-dir: registration restored; false when unavailable/failed;
                                      // session entries and v1 entries: null
  "stateRestored": { "pinned": false, "archived": false }, // session entries with a v2 snapshot; else null
  "warnings": [                       // best-effort registry failures; empty when clean
    { "code": "RESTORE_REGISTER_FAILED", "message": "English fallback the client may show for an unknown code" }
  ]
}
```

`restoreMode: "sibling"` moves the payload to a Host-generated free path `<original> (restored)`,
`<original> (restored 2)`, … when the original path is occupied. It is accepted **only** for a
workspace-directory entry: a Session log directory is located by its DSH layout, so renaming it would
make the Session undiscoverable (`RESTORE_FAILED`). The client never sends a path; it only asks for
the mode. Restoring a v2 workspace entry registers the workspace again
(`workspaceRegistry.create`); restoring a v2 Session entry puts its recorded pin/archive set back.
Both are best effort: the files are already restored, so a failure is a `warnings[]` entry on a
successful restore, never a failed restore. Entries written by 0.6.2 and earlier (meta `version: 1`)
carry no state and restore exactly as before, with `reRegistered: null`/`stateRestored: null`; they
also report their restore-state warning codes instead of silently claiming a full restore.
New entries can record relative order and workspace membership. A workspace result reports
`orderRestored` and `membersRestored` (`total`, `attached`, `missing`, `failed`) when these can be
evaluated. The member snapshot retains up to 1,000 IDs. For larger workspaces, `total` reports the
original member count and `omitted` reports how many IDs were beyond the snapshot limit. Workspace
order records a window of up to 500 workspace IDs around the original target. A session result
reports `workspaceAttached` and `memberOrderRestored` when known.

`restorableCode` is `null` when the entry can be restored, otherwise one of `RESTORE_ENTRY_UNREADABLE`,
`RESTORE_ORIGINAL_EXISTS`, `RESTORE_ORIGINAL_MISSING`, `RESTORE_PAYLOAD_INVALID`,
`RESTORE_PAYLOAD_MISSING`, `RESTORE_UNREADABLE` (the client localizes every one). A workspace entry
with `RESTORE_ORIGINAL_EXISTS` is still restorable through `restoreMode: "sibling"`.
`POST /api/cleanup.trash.purge` accepts explicit `{ "entryIds": ["…"] }` only.

`POST /api/cleanup.trash.purge.review` receives `{ "preview": true }` and returns
`{ ok, purgePlanId, entries, bytes, expiresAt }`. Confirmation uses the same route with
`{ "purgePlanId": "…" }`. The dedicated route also isolates preview requests from older Hosts.
The Host binds the plan to the reviewed
root and to the exact directory identity of each reviewed entry. Newly added or replaced entries
remain outside the operation. A bare `all: true` returns `BAD_REQUEST` and must be reviewed again.
Execution returns `{ ok, purged, bytes, failed, missing, retryable, results }`. Each result contains
`id`, `status` (`purged`, `missing`, `failed`) and `bytes`, with `code` and `message` for failures or
missing entries. A reviewed purge also returns `purgePlanId` and retains only failed entries for a
retry while the plan is valid. An incomplete purge remains listable as `partialPurge: true` and
cannot be restored as a complete item. Read and write operations validate the configured trash root.

### 4.7 Deferred deletions

DSH keeps every Session's Agent alive for the process lifetime and exposes no API to release one, so
a Session that was opened in this app run cannot have its log deleted now without corrupting it. The
plugin queues the reviewed deletion instead and applies it at the next Host start. Browser
transports are held at the WebServer waterfall until that start-up run settles, so a reconnecting
page cannot resume a Session (and take its write lease) ahead of the queued deletion.

`POST /api/cleanup.defer` — request:

```jsonc
{ "targets": [{ "kind": "session", "id": "session-…" }],
  "mode": "trash", "includeSessions": true, "includeDescendants": true,
  "confirmationText": "proj" }   // only for a permanent workspace-directory plan
```

→ `{ ok: true, deferred: { count, entryIds: ["…"], replaced: false } }`. `count` is the number of
queued **entries**, not the number of targets one entry deletes. Every target must exist now, a plan
may name at most 64 targets, and a malformed `confirmationText` type is `BAD_REQUEST`. The endpoint
fails with `DEFERRED_BUSY` while another process is applying or updating the queue.
The request accepts the §4.3 target/mode/option fields **except `force`**: sending `force` answers
`BAD_REQUEST`, and the start-up re-plan always runs without it (a still-live session is skipped, never
forced).
A permanent workspace-directory deletion must carry the plan's typed name **even when the plan is
blocked** (that is the common case this feature exists for); the name is validated here with the same
plan rules and stored for the start-up run, which re-derives it. The start-up run skips the entry with
`CONFIRMATION_REQUIRED` when the re-derived expected name differs, with `PATH_CHANGED` when the
confirmed directory no longer exists (or was replaced), and fails it with
`PERMANENT_MULTIPLE_DIRECTORIES` when a second existing directory now makes the permanent plan invalid —
a changed expectation is never guessed.

Each entry also freezes the **reviewed item set** (`{kind,id}` of every planned item) and, for a
permanent workspace-directory deletion, the **confirmed directory identity** of the workspace's main
directory (workspace id + canonical path + device + inode). The start-up run refuses to delete
anything outside the reviewed set (it
answers `DEFERRED_TARGETS_CHANGED` and touches nothing) and requires the confirmed directory to still be
that same directory object — a replaced folder, or a different workspace whose name merely ends with the
confirmed segment, is `PATH_CHANGED`. Reviewed items that vanished meanwhile are simply absent from the
re-derived plan; that is not a change of the reviewed set.
Queueing the **same target set** again replaces its mode/options instead of duplicating it
(`replaced: true`, same entry id). The queue holds at most 100 entries; beyond that the request fails
with `DEFERRED_FULL`.

`POST /api/cleanup.deferred.list` — request `{}` →
`{ ok: true, deferred: { entries: [{ id, queuedAt, mode, targets, includeSessions, includeDescendants }], lastRun: { at, results } | null } }`.
`confirmationText` is never projected. One `lastRun` result is:

```jsonc
{ "entryId": "…", "mode": "trash" | "permanent",
  "targets": [{ "kind": "session", "id": "…" }],
  "status": "trashed" | "deleted" | "skipped" | "failed",
  "code": "SESSION_LIVE",        // present when skipped, failed, executed with a failed item, or DEFERRED_ALREADY_APPLIED
  "reason": "…",                 // same conditions as `code`
  "items": [{ "kind": "session", "id": "…", "status": "trashed" | "deleted" | "failed" }],
                               // `items` is present only when the entry executed
  "retainedTargets": [{ "kind": "session", "id": "…" }],
                               // 0.6.3: blocked or failed roots left queued after a partial execution
  "persistenceError": "…" }    // 0.6.3: the queue file could not record this result
```

`status` describes what actually happened: any item moved to the trash is `trashed`, items that only
removed files/registrations are `deleted`, every item failing is `failed`. When a queued entry names
several roots and only some are blocked, the executable roots run and the blocked ones stay queued:
`status` describes the executed part, `code`/`reason` name the first blocker and the leftover count, and
`retainedTargets` lists what remains. A `persistenceError` means the deletion ran but the queue could not
be updated; the entry is released for the next start instead of waiting out the stale claim window.
An entry reclaimed from a crashed runner whose every queued target is already gone is `trashed` or
`deleted` with code `DEFERRED_ALREADY_APPLIED` rather than `failed`; it leaves the queue and is
audited as a startup deletion.

`POST /api/cleanup.deferred.cancel` — request `{ "entryIds": ["…"] }` or `{ "all": true }` →
`{ ok: true, cancelled }`. Idempotent: unknown ids are simply not counted. Cancelling an id that
appears in the **retained** list forgets that retained record too (same control, no separate route).

`POST /api/cleanup.deferred.requeue` — request `{ "entryIds": ["…"] }` or `{ "all": true }` →
`{ ok: true, requeued, count }`. The start-up run keeps skipped/failed entries in a bounded **retained**
list (last 20) instead of dropping them; requeue moves them back into the active queue (replacing an
equivalent target set, exactly like `defer`). `deferred.list` projects them after `entries`:

```jsonc
"retained": [ { "id": "…", "at": 1730000000000, "status": "skipped" | "failed",
                "code": "SESSION_LIVE", "reason": "…",
                "mode": "trash", "targets": [ { "kind": "session", "id": "…" } ] } ]
```

Replacing an existing entry with the same target set clears the old claim by design; when that
claim is still fresh the replacement (and a cancel naming it) answers `DEFERRED_BUSY` instead, because
overwriting the entry would desynchronize the Host that is already executing it.

### 4.9 Cleanup wizard candidates

`POST /api/cleanup.candidates` — request:

```jsonc
{ "filters": {
    "olderThanDays": 0,          // 0..3650; age measured from header.createdAt
    "inactiveForDays": 0,        // 0..3650; age measured from the JSONL file's mtime
    "archived": "all",           // "all" | "only" | "exclude"
    "excludePinned": false,
    "minBytes": 0,               // keep sessions whose snapshot size is >= this; an unknown size never matches a positive bound
    "workspaceId": "ws-…",       // explicit or inherited workspace membership id
    "origin": "all",             // "all" | "root" | "subagent"
    "requireDeletable": false    // keep only sessions with no blockers
  },
  "sort": "oldest",              // "oldest" | "largest" | "deletable"
  "offset": 0,                  // start of the requested page
  "limit": 100 }                 // 1..500
```

→ `{ ok: true, candidates: [ { id, workspaceId, cwd, createdAt, sizeBytes, origin, live, running,
archived, pinned, deletable, blockerCodes, bytesSource, activityAt, activitySource } ], total, totalComplete,
offset, nextOffset, truncated, totals: { count, bytes, bytesComplete, unknownSizeCount },
filters: { …normalized… }, sort, activity? }`.

The request reads the full session snapshot once and filters it before sorting and paging. It
shares the session projection with §4.1 and bypasses the dashboard's list cap and unrelated disk I/O.
`limit` defaults to 100 (bounds 1..500), `sort` defaults to `oldest`, and
the ordering is deterministic: under `oldest` a session with an unknown `createdAt` sorts after every
known time, under `largest` a session with an unknown `sizeBytes` sorts after every known size, and ties
break by session id. `deletable` puts eligible rows first, with oldest first in each group. The client turns
the chosen candidates into an ordinary §4.3 plan (at most 64 targets, the plan cap). `total` counts
matches before pagination. `nextOffset` is null when the page reaches the end. `totals.bytes` sums
known `sizeBytes` across all matches. When `bytesComplete` is false it is a lower bound. The optional
inactivity filter checks the mtime of recognized JSONL logs only. `activity` reports the known and
unknown counts and whether the scan budget ran out. Sessions with unknown activity do not match.
Each page scans the current snapshot. When the scan runs out of budget, `totalComplete: false`
indicates a lower bound. `truncated` reports whether another page of the currently known matches exists.
Out-of-range values return `BAD_REQUEST` with `details.field`.

### 4.8 Settings

`POST /api/cleanup.settings.get` — request `{}` →

```jsonc
{ "ok": true,
  "settings": { "trashRoot": "…", "allowPermanentDeletion": true, "maxScanEntries": 200000,
                "scanTimeoutMs": 4000, "planTtlMs": 300000, "maxPlans": 32,
                "auditEnabled": true, "auditMaxBytes": 2097152,
                "trashRetentionDays": 0, "trashMaxBytes": 0, "gitSafetyCheck": true },
  "defaults": { … }, "overrides": { … }, "persisted": true }
```

`POST /api/cleanup.settings.set` — request `{ "patch": { …subset of settings… } }` → validates, applies
to the running engine immediately, and persists the merged overrides atomically to `settingsFile` (best
effort: an unwritable location answers `ok:true` with `persisted:false` and a `persistError`). Invalid
values are `BAD_REQUEST` with `details.field`. The patch applies to the running engine immediately,
with one explicit consequence per field: a `trashRoot` change invalidates every retained plan
(§4.3 `planId`s answer `PLAN_UNKNOWN`, because a plan embeds the volume assumptions it was reviewed
under); `auditEnabled`/`auditMaxBytes` rebuild the audit log so the new ceiling is used by the next
write; the permanent-deletion switch is re-read by the next `execute` (§4.4). Other fields affect the
next plan/measure only, so a reviewed plan survives them. `trashRoot` is accepted but answered with
an `EXISTING_DATA_STAYS` warning: existing trash stays at the old location. `deferredFile`/`auditFile`
are deployment-level paths and are **not** editable from the Settings page (they are not part of the
settings object). Bounds: `maxScanEntries`
1..5,000,000; `scanTimeoutMs` 1..600,000; `planTtlMs` 1,000..86,400,000; `maxPlans` 1..1,000;
`auditMaxBytes` 0..1,073,741,824; `trashRetentionDays` 0..3650; `trashMaxBytes` 0..1e15 (1,000,000,000,000,000); `gitSafetyCheck` boolean.

### 4.10 `POST /api/cleanup.usage`

Request `{ "sessionIds": ["session-…", …] }` — 1 to 200 ids, each a non-empty string; an empty list,
a non-array, a non-string element, or more than 200 ids answers `BAD_REQUEST`. Duplicates are
de-duplicated **before** the cap is applied, so the cap counts distinct ids — the same order
`measure` uses.

```jsonc
{
  "ok": true,
  "available": true,              // false when this Host has no sessionQuery seam (§3)
  "usage": {
    "session-…": {
      "cacheReadInputTokens": 100,      // prompt tokens served from cache
      "cacheMissInputTokens": 900,      // prompt tokens not served from cache (input + cache write)
      "cacheWriteTokens": 0,
      "outputTokens": 50,
      "totalTokens": 1050,              // miss + read + output
      "requestCount": 3,                // distinct model requests counted
      "complete": true,                 // false when a model reply lacked usable accounting or a message id
      "note": null,                     // English reason when `complete` is false
      "inheritedEvents": 0,             // leading forked events skipped (§5.11)
      "duplicateRequests": 0            // repeated message ids counted once
    }
  },
  "failed": { "session-…": "UNKNOWN_SESSION" }   // omitted when empty
}
```

One unreadable Session never fails the request: it appears in `failed` (`UNKNOWN_SESSION` when the
persistence seam does not know the id, `READ_FAILED` when reading or replay validation throws,
`LOG_TOO_LARGE` when the log exceeds 50,000 events and is refused instead of folded synchronously)
while every other named id still folds. `available: false` means the Host cannot fold usage at all: `usage`
is `{}`, `failed` is omitted, and the client hides every usage surface. Folding rules are §5.11; a
successful read is cached until that Session's log changes (§5.11), so repeated requests cost one
read per changed Session.

The route forwards the request's `AbortSignal`: an abort before any folding starts answers
`CANCELLED`; an abort while ids are still being read stops starting new reads and answers whatever
has been folded so far (a caller that cancelled ignores that body). Folding one id never blocks the
others, and the reader keeps at most four cold reads in flight (§5.11).

### 4.11 `POST /api/cleanup.open`

Request `{ "kind": "session" | "workspace" | "trash" | "cache", "id": "…" }`. `id` is required for
`session`, `workspace` and `trash` and is ignored for `cache`; an unknown `kind`, a missing `id`, or a
malformed id answers `BAD_REQUEST`.

```jsonc
{ "ok": true, "path": "/abs/path" }
```

The Host resolves the directory itself and never accepts a path from the caller:

- `session` — the stored Session directory, resolved exactly like §5.1; an id the persistence seam
  does not know answers `UNKNOWN_SESSION`, an unreadable one `IO_ERROR`, and a directory that no
  longer exists `IO_ERROR` with "the directory no longer exists".
- `workspace` — the registered Workspace's own directory, resolved through
  `workspaceRegistry.get(id)` (never a path from the caller); an id the registry does not know
  answers `UNKNOWN_WORKSPACE`, a stored path that is not absolute answers `PATH_NOT_ABSOLUTE`, and a
  directory that no longer exists answers `IO_ERROR`. Opening is read-only: the §5.3 protection rules
  decide *deletion*, not opening, so a registered workspace is opened even when deleting it would be
  refused.
- `trash` — one trash entry directory from §5.7; an unknown entry answers `TRASH_ENTRY_UNKNOWN`.
- `cache` — the `session_projcache` directory underneath the active JSON storage entry's evaluated
  root. On a Host without a readable evaluated root, use `<DSH_HOME>/storages/session_projcache`.
  A missing directory answers `IO_ERROR`.

`OPEN_UNAVAILABLE` answers when the platform has no opener (any `process.platform` outside
`darwin`/`win32`/`linux`), `OPEN_FAILED` when the opener cannot be started. The call is
fire-and-forget: the answer reports the resolved path whether or not a file manager ends up focused,
and a launcher that exits non-zero on a success path (Windows `explorer.exe`) is not a failure. The
answer is produced as soon as the launcher process is **spawned** — never after it exits — so a
launcher that stays alive cannot hold this route open.

On macOS a directory whose path ends in `.app`, `.bundle`, `.workflow` or `.pkg` is an application
bundle: plain `open <dir>` would **launch** it. The Host reveals such a path instead
(`open -R <dir>`), so a registered Workspace that happens to be a bundle is never executed by the
"open folder" control.

### 4.6 Error codes

`BAD_REQUEST`, `UNKNOWN_WORKSPACE`, `UNKNOWN_SESSION`, `PLAN_UNKNOWN`, `PLAN_EXPIRED`,
`STATE_CHANGED`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_MISMATCH`, `OPEN_FAILED`, `OPEN_UNAVAILABLE`,
`PERMANENT_DISABLED`, `PERMANENT_MULTIPLE_DIRECTORIES`, `WORKSPACE_CONTAINS_WORKSPACE`, `DEFERRED_FULL`, `DEFERRED_BUSY`, `BUSY`,
`DEFERRED_TARGETS_CHANGED`, `PATH_NOT_ABSOLUTE`,
`PATH_NOT_DIRECTORY`, `PATH_NOT_SESSION_DIR`,
`TRASH_UNAVAILABLE`, `TRASH_CROSS_DEVICE`, `TRASH_ENTRY_UNKNOWN`, `RESTORE_ORIGINAL_EXISTS`,
`RESTORE_FAILED`, `SESSION_LIVE`, `SESSION_RUNNING`, `SESSION_NOT_DELETABLE`,
`WORKSPACE_MISSING`, `WORKSPACE_SYMLINK`, `WORKSPACE_HAS_LIVE_SESSIONS`, `WORKSPACE_HAS_EXTRA_DIRECTORIES`,
`WORKSPACE_ENVIRONMENT_UNREADABLE`, `PATH_PROTECTED`,
`PATH_SHALLOW`, `PATH_CHANGED`, `CONTAINS_DSH_HOME`, `IO_ERROR`, `INTERNAL`, `CANCELLED`.
The vocabulary splits three ways. `PATH_PROTECTED`, `PATH_SHALLOW`, and `CONTAINS_DSH_HOME` are
`lib/paths.js` codes emitted as-is (§5.3 passes the classification through). `PATH_NOT_ABSOLUTE` is
also emitted as-is, for a stored workspace path that is not absolute. `CANCELLED` reports a request
whose `AbortSignal` fired (before the first item, or before an individual item started). `PATH_NOT_DIRECTORY` and
`PATH_NOT_SESSION_DIR` exist in that module but never reach the wire: §5.3 maps not-a-directory to
`PATH_PROTECTED` and §5.1 maps an unrecognizable session layout to `IO_ERROR`.
`WORKSPACE_HAS_EXTRA_DIRECTORIES` and `WORKSPACE_ENVIRONMENT_UNREADABLE` are §5.3 workspace blockers
for DSH 0.4 environments; the first is also an inventory `stateCode`, and the second can also be
returned by the folder opener when the directory cannot be resolved.

## 5. Host: domain rules (the part that must be exactly right)

`lib/engine.js` exports one factory so tests inject fakes. Besides the services above, the factory
accepts two additive test seams — `platform` (the platform string `capabilities.openPath` and the
opener use) and `openDirectory` (the opener function §4.11 calls) — so a test never launches a real
file manager; neither seam exists on the wire.

```js
export function createEngine(deps) // → { inventory, measure, plan, execute, trashList, trashRestore, trashPurge }
```

`deps` = `{ workspaceRegistry, sessionPersistence, sessions?, agents?, config, now?, fsOps? }`.
`now()` returns epoch ms; `fsOps` defaults to a thin wrapper over `node:fs/promises` so tests can
substitute a temp-dir implementation. Implement everything below against `deps`, not globals,
except `node:path`/`node:fs` reads that have no reason to be faked.

### 5.1 Resolution and the deletion set

- **Session targets.** Resolve `id` against `sessionPersistence.stat(id)`; a miss is
  `UNKNOWN_SESSION`. Its directory is `path.dirname(stat.location.path)`, and it is accepted only
  when that directory's parent (the project directory) is named `--…--` or `_no-cwd`
  (the JSONL layout) and the session directory itself is at least three segments deep; an
  unrecognizable or implausibly shallow layout is `IO_ERROR` — never delete a directory we do not
  recognize. The plan also records the directory's canonical spelling (`realpath` + `lstat`, symlink
  and non-directory refused) so admission and the pre-mutation check can prove the directory did not
  move or turn into a link.
  With `includeDescendants`, add every stored session whose `origin === 'subagent'` and whose
  `parentSession` chain leads to the target. **Ordinary forks are never included**: a fork with
  `isSeeded` and no `parentSession` (or a `parentSession` pointing elsewhere) is an independent
  session even when it inherits log history.
- **Workspace targets.** Resolve `id` with `workspaceRegistry.get(id)`; a miss is
  `UNKNOWN_WORKSPACE`. `path` is the workspace's main directory: on DSH 0.4
  `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` (a Workspace entity carries no
  `path`), and on older releases the stored canonical `Workspace.path`. The Host model decides the
  sweep. On **DSH 0.4** (the environment model), `includeSessions` adds every stored session the
  workspace owns: its registry member list (`entity.sessionIds`) plus the subagent descendants that
  inherit a member's workspace through `parentSessionId` (the same membership projection the
  inventory uses). `header.cwd` is **not** a sweep predicate there and never authorizes deleting a
  Session that merely ran inside the folder. On **DSH 0.3** (the path model), `entity.sessionIds` is
  only an exact-cwd projection, so `includeSessions` keeps the historical rule and adds every stored
  Session whose `header.cwd` lies inside the main directory (recursively, subdirectories included)
  plus its subagent descendants. On both lines cwd-inside Sessions are reported by `SESSIONS_FROM_DIR`
  and drive display, local liveness and the cross-process write-lease probe (§5.2/§5.3). The engine
  selects the rule by testing for the 0.4 environment API, not by a hard-coded version string. Other
  directories of the same environment are never deleted and block the target in every mode (§5.3).
- De-duplicate across targets: one session or one directory appears at most once.
- **One-plan bound.** A plan may contain at most 1000 session items (explicit targets plus swept-in
  sessions). A larger deletion set answers `BAD_REQUEST` and tells the user to delete sessions in
  batches from the Sessions tab first, then delete the directory without `includeSessions`. This
  keeps a single reviewed execution's duration and risk bounded (the same bound is enforced for the
  deferred queue's re-plan).

### 5.2 When a session may be deleted

`live` = `deps.sessions?.get(id) !== undefined || deps.agents?.get(id) !== undefined`.
`running` = `deps.agents?.get(id)?.status === 'running'`.

- A liveness probe that **throws** is not "not live": it is treated as live/unknown and refused as
  `SESSION_LIVE`. Only a resolved absence counts as absent — the gate must fail closed.
- `running` → blocker `SESSION_RUNNING`.
- `live` → blocker `SESSION_LIVE`. DSH keeps a resumed Agent alive for the process lifetime and
  holds that Session's write handle, so deleting its files under a live Agent would corrupt the
  log. The message must say what to do: open the session list in another page / restart the app,
  or stop using that session, then retry. The UI will surface this verbatim (translated by code).
- A reviewed `force: true` session plan (§4.3) exempts a definite idle **local** `live` session from
  this blocker only while the Host can close it through the AgentHandle it captured when DSH
  created or resumed that Session, and reports one `FORCED_LIVE_SESSION` warning per affected
  Session. The engine disposes the handle before the first file mutation and second-checks that the
  Session is no longer live; the close is bounded (20 seconds) and a closer failure or timeout fails
  that item with no file or registry mutation. It never exempts `running`, an unknown/throwing
  probe, `SESSION_NOT_DELETABLE`, any path/identity/trash or confirmation rule, a locally live
  Session whose handle was not captured, or **another Host process's write lease**. A cross-process
  claim is never downgraded to a warning: force closes only Agents in this process, so the lease
  stays a `SESSION_LIVE` blocker at plan time, and force never skips the execution-time cross-process
  check. On DSH 0.4 that check is the official reservation and refuses a claim acquired later; on
  DSH 0.3 it is the open/close probe, which releases the claim before the mutation, so the
  cross-process write window remains there. The other Host keeps its own Session row and log until it
  closes the Session. DSH exposes no public release API, so the Host obtains the closing capability by
  wrapping the optional `agents` service's `create`/`resume`/`createFromData` methods (§3); when that
  seam is absent or cannot be wrapped, force degrades to the ordinary `SESSION_LIVE` blocker rather
  than deleting under a live Agent.
- On DSH 0.4, a backend that reports `capabilities().delete === false` cannot delete stored Sessions.
  An explicit Session target is blocked with `SESSION_NOT_DELETABLE` at plan time and again at
  admission; a Session swept into a workspace target is skipped with `SESSIONS_FROM_DIR` rather than
  turned into a blocker. A backend that reports deletion supported is still expected to answer an
  unsupported `reserveDeletion` with `SESSION_DELETE_UNSUPPORTED`, which maps to the same code. DSH
  0.3 exposes no `capabilities()`; its deletion path relies on the snapshot/`persisted-no-path`
  classification and the open/close probe.
- A stored snapshot with persistence metadata and no `location` has no independent log directory.
  Explicit deletion reports `SESSION_NOT_DELETABLE`. Workspaces leave those logs untouched and report
  surviving sessions together. Admission reclassifies the storage snapshot before any mutation.
- A pending snapshot without a log location or persistence metadata has no directory. Its plan
  removes the registry sets and reports `deleted` with `bytes: 0`.

A live Agent's **effective** working directory (`ctx.workingDirectory.get(session)`) counts as
"using the directory" for §5.3: a `working_directory` change can move a session into a folder without
touching its header. When that probe exists but throws, the walk **fails closed**: the workspace
inspection reports a blocker (`IO_ERROR`) instead of falling back to the header `cwd`, because the
effective directory is exactly the fact the check exists to establish.

**Cross-process writers.** The in-process `sessions`/`agents` services cannot see a Session opened by
another Host that shares `$DSH_HOME`, so when the persistence backend exposes `open(id, 'write')` the
single-writer claim is the cross-process authority (a claim held elsewhere raises
`SessionAlreadyOwnedError`, matched by name or message as "already owned").

- The **plan** probes explicit session targets and reports a `SESSION_LIVE` blocker for a held claim.
  A reviewed `force: true` plan does **not** convert that claim into a warning: force only closes
  local Agents, so another Host's lease stays a blocker.
  A **workspace** target additionally probes all stored sessions whose `cwd` lies inside the
  directory, checking cancellation and the time budget between probes. A held claim reports
  `WORKSPACE_HAS_LIVE_SESSIONS`. Unverified scope after the budget expires is an `IO_ERROR` blocker.
- **Execution** on DSH 0.4 takes the backend's deletion reservation for every Session item with a
  stored directory immediately before that item's mutation (after the plan's admission and the local
  re-check), and re-probes the workspace item's recorded inside set immediately before the directory
  is touched. A held claim fails that item alone with `SESSION_LIVE` (session item) or
  `WORKSPACE_HAS_LIVE_SESSIONS` (workspace item); nothing is mutated for it. The reservation holds
  the lease for the whole mutation (permanent: `reservation.delete()`, trash: move under the
  reservation). A reviewed `force: true` plan never skips this lease; its locally live idle item is
  closed through the captured handle and re-checked before any file mutation, and a workspace item
  can never be part of such a plan. On **DSH 0.3** the same point uses the open/close write probe;
  the start-up run may skip the fallback probe because it already proved the whole planned set, but
  the probe still releases its claim before the mutation, so the cross-process window remains. The
  other Host process keeps its own Session row and log until it closes or restarts.
- The **deferred start-up run** probes the whole planned set once, before executing (§5.8).
- A backend without `open()` degrades to the in-process signal. A claim held elsewhere is
  `SESSION_LIVE`. A log that is already missing, corrupt, or written in a format this build cannot open is **not** a live writer (the
  backend claims its write lease before reading the log, so an ownership conflict is reported first):
  the probe is skipped, nothing blocks the deletion, and a directory that disappeared in the meantime
  is reported `deleted` with `bytes: 0` (§5.5). Any other probe error is `IO_ERROR` (fail closed).
- The probe releases its handle immediately. Note that a backend's write open may parse (and, for a
  legacy or torn log, migrate/repair) the log before handing out the handle; the plan therefore does
  not promise "no write touches the log during review". Races after the probe are inherent to the
  backend, not something a probe can close.

### 5.3 When a workspace directory may be deleted

Re-run at plan time and again at admission:

- **Environment resolution (DSH 0.4).** The target directory is the main directory of the
  workspace's default environment. The engine reads the environment's complete `resources` list to
  detect extra directories. A missing or unreadable environment store, an unreadable environment, or a
  resource list that is empty, malformed or does not include the main directory → block with
  `WORKSPACE_ENVIRONMENT_UNREADABLE` (fail closed; never guess a directory). A workspace with any
  directory besides the main one → block with `WORKSPACE_HAS_EXTRA_DIRECTORIES` in every mode and even
  when the main directory is missing: deleting the main directory and the registration would leave
  the other registered directories orphaned and their workspace binding lost. The user must remove the
  extra folders in DSH's Edit workspace dialog first.
- `lstat(path)`: `ENOENT` → not a blocker; the plan deletes the registration only
  (`WORKSPACE_MISSING` warning). A missing directory takes that registration-only path and short-circuits
  the rest of this section: it has no directory whose state can change, so the canonical-path,
  classification, live-session, and cross-device checks do not apply and it is never blocked by them
  (its inventory row still reports the informational `sessionsInside`/`liveSessions`). It also sweeps
  **no** stored sessions: `includeSessions` only applies to a directory that still exists, so the plan
  really is registration-only. Anything that is
  not a directory → `PATH_PROTECTED` blocker. A symlink → `WORKSPACE_SYMLINK` blocker.
- `realpath(path)` must equal the registry's stored path (`PATH_CHANGED` blocker otherwise: the
  directory was moved or replaced).
- `lib/paths.js#classifyTargetPath` must accept it. Its codes are blockers as-is.
- Any **live** session with `header.cwd` (or effective working directory) inside the directory →
  `WORKSPACE_HAS_LIVE_SESSIONS` blocker, whether or not those sessions are in the deletion set ("a
  live session is using this folder").
- Any stored session whose `cwd` lies inside the directory and whose persistence write claim is held
  by **another Host process** → the same `WORKSPACE_HAS_LIVE_SESSIONS` blocker at plan time and again
  at admission and just before mutation. The inventory overview
  deliberately does not run this probe: it is the destructive boundary, not the overview, that must
  prove the directory is idle.
- The target must not be one of `lib/paths.js#protectedRoots()` — the file-system root, the home
  directory and its parent, `$DSH_HOME`, the temporary directory, system directories, or the Harness
  process's own working directory and any directory that **contains** it (deleting the launch
  directory or one of its ancestors breaks the running process and the plugin's own checkout).
- The directory must not contain `$DSH_HOME`, and `$DSH_HOME` must not contain the directory
  unless it is inside the plugin's own trash root (never a legit target). Both spellings of every
  protected path are compared (lexical and `realpath`), so a symlinked home cannot hide it.
- The target must not contain the configured trash root: deleting it would destroy recoverable data.
- Another **registered** workspace nested inside the target is unreviewed collateral: the plan warns
  (`WORKSPACE_CONTAINS_WORKSPACE`), and the mode determines whether it blocks. On DSH 0.4 this
  compares the target's main directory with **every** directory of every other workspace's default
  environment (main and extras), so a nested extra folder is found too; equal main directories also
  count as containment. A contained **additional** directory of another workspace blocks in every
  mode (trash included): moving it away breaks that workspace, and emptying the trash later would
  delete it unreviewed. Only when the contained directories are main directories (including equal
  main directories) does the old rule hold: warning in trash mode, blocker in permanent mode.
- `mode === 'permanent'` with `config.allowPermanentDeletion === false` → the whole plan call fails
  top-level with `PERMANENT_DISABLED` (no plan object); it applies to session-only permanent plans too,
  because it is a deployment capability rather than a property of one target.
- `mode === 'permanent'` with more than one existing workspace directory → the whole plan call fails
  top-level with `PERMANENT_MULTIPLE_DIRECTORIES` (see §4.3).
- `mode === 'trash'` and the target and trash root are on different devices (`st_dev`) →
  `TRASH_CROSS_DEVICE` blocker suggesting permanent deletion. Determine this at plan time by
  `stat`-ing the target and the nearest existing ancestor of the trash root.

### 5.4 Warnings (never blocking)

`WORKSPACE_MISSING`, `WORKSPACE_HAS_GIT` (`.git` present — uncommitted work is lost),
`SCAN_TRUNCATED` (walk budget hit, or an unexpected read error made the size a lower bound),
`LARGE_TARGET` (> 1 GiB), `SESSIONS_FROM_DIR` (n sessions whose logs live elsewhere but whose cwd is
inside — deleting the folder leaves them ungrouped; never emitted for a missing directory),
`SESSION_HAS_DESCENDANTS` (informational count), `SESSION_NOT_DELETABLE` (an indirectly swept session
whose stored layout is unrecognizable; it is skipped instead of failing the whole plan),
`WORKSPACE_CONTAINS_WORKSPACE` (§5.3), `WORKSPACE_GIT_DIRTY` (n changed/untracked entries in the
repository), `WORKSPACE_GIT_UNPUSHED` (n commits not on any remote), `FORCED_LIVE_SESSION` (one per
locally idle session in this process that the reviewed `force` plan will close before deleting its
log; a Session held by another Host process is a blocker, never this warning; §4.3/§5.2), and
`DEFERRED_ALREADY_APPLIED` (a start-up entry reclaimed from a dead runner whose targets are all
already gone; the previous start is treated as having applied it). The git warnings are produced only
when `gitSafetyCheck` is on: the probe is read-only and bounded (3 s, output cap), skips non-repositories
and a missing `git` binary silently, and never changes a blocker into an allow or vice versa.
`WORKSPACE_CONTAINS_WORKSPACE` is computed against every directory of each other workspace's default
environment on DSH 0.4, not just its main directory.

A trash restore reports its best-effort registry failures as `warnings` entries of the same
`{ code, message }` shape (§4.5): `RESTORE_REGISTER_UNSUPPORTED`, `RESTORE_REGISTER_FAILED`,
`RESTORE_SESSION_ID_MISSING`, `RESTORE_PIN_UNSUPPORTED`, `RESTORE_PIN_FAILED`,
`RESTORE_ARCHIVE_UNSUPPORTED`, `RESTORE_ARCHIVE_FAILED`, `RESTORE_STATE_UNREADABLE`,
`RESTORE_ORDER_UNSUPPORTED`, `RESTORE_ORDER_FAILED`, `RESTORE_ORDER_ANCHOR_MISSING`,
`RESTORE_MEMBER_ATTACH_FAILED`, `RESTORE_MEMBER_ORDER_UNSUPPORTED`, `RESTORE_MEMBER_ORDER_FAILED`. The client
localizes every one and falls back to the Host message only for a code it does not know.

### 5.5 Deletion execution order

1. Re-validate the whole plan (§5.6).
2. For each session item, immediately before that item's own file mutation, in this order:
   (a) re-check local liveness/identity (§5.6). A reviewed `force` plan then disposes the captured
   AgentHandle of a locally live idle Session (bounded to 20 seconds) and re-runs that check with the
   idle-live exception removed, so a closer failure or timeout, or a Session that is live again,
   fails the item before any file or registry mutation;
   (b) if the item has a stored directory, then on **DSH 0.4** take the persistence backend's
   deletion reservation `reserveDeletion(id, { signal })`; on **DSH 0.3** use the open/close write
   probe (the deferred start-up run may skip that fallback probe because it already proved the
   whole planned set — the probe still releases its claim before the mutation, so the 0.3
   cross-process window remains). A failed reservation (owned lease, unsupported backend, or I/O)
   fails the item with its log and registry state untouched. A cancellation while waiting for the
   reservation is an item-level `CANCELLED`: earlier results are returned and the audit record is
   still written;
   (c) while the reservation is held, re-check local state again;
   (d) drop the durable registry state that points at the Session: `unpinSession(id)`,
   `unarchiveSession(id)`, and `detachSession(id)` on the owning Workspace when this Host exposes
   it. The shipped registry documents an absent id as an idempotent no-op that resolves, so every
   rejection is a real storage failure and fails the item with the files untouched;
   (e) re-check once more after the registry write (the reservation stays held), then perform the
   mutation. A later re-check or file-mutation failure while the Session log remains in place
   restores the dropped pin/archive/workspace state best-effort; the item keeps its original error
   code and any rollback failure is appended to its message. A force plan's later failure can
   therefore leave the sets already dropped while the files remain; the rollback is why the drop
   follows the close and the reservation.
3. Sessions first, then workspace directories. On DSH 0.4, while a deletion reservation is held,
   permanent deletion uses `reservation.delete()` (never the plugin's own `rm -rf`); the directory is
   then checked, and a tree the backend left behind is removed through the bounded safety walk or
   fails the item. Trash mode moves the directory (`rename`) while the reservation is held and
   releases it afterwards. On DSH 0.3 there is no reservation: trash-move falls back to
   `TRASH_CROSS_DEVICE` when `EXDEV`, and permanent deletion uses `rm -rf`
   (`fs.rm(dir, { recursive: true, force: true })` — but only after the tree was verified to be the
   intended directory). Workspace directories use the same trash-move or `rm -rf` rules.
4. After a workspace directory is gone (or was already missing), call
   `workspaceRegistry.delete(workspaceId)`. If that throws, the item is `failed` with `IO_ERROR`
   and the directory stays gone — report exactly that.
5. Immediately before each item's mutation, re-derive its safety (`§5.6` per item): a session that
   became live, a directory that vanished or became a symlink, or a live Agent whose effective working
   directory moved inside a workspace item fails that item alone. A vanished session directory is
   reported `deleted` with `bytes: 0`; a replaced one is `failed` with `PATH_CHANGED`.
6. The trash entry is prepared (marker + metadata, §5.7) **before** the payload moves. A prepare
   failure therefore happens with the user's data untouched: discard the empty allocation and fail the
   item with `IO_ERROR` and "nothing was moved". There is no rollback; the only copy of the data is
   never at risk.
7. After a Session item's artifact directory is gone (or was already missing), drop its
   projection-cache record when the capability is available (§4.1 `projectionCache`): resolve the
   `session_projcache` domain through `storageDomain` and delete the `sessions` table row for that id.
   The record is a disposable fold shortcut: an absent service, a closed domain, or a throwing delete
   is a per-item `cacheDropped: false`; it never fails a deletion and adds no plan warning. The
   missing capability is reported once through `inventory.capabilities.projectionCache` (§4.1), which
   is what the Client uses to explain the leftover instead of warning on every plan.
8. After each Session item succeeds (`trashed` or `deleted`), emit `api-session/removed` with its id
   (§3). A context without `emit` is ignored.
9. Never throw out of `execute`: every item gets a status.

`rm -rf` must be implemented as a bounded recursive walk with `lstat` (never following
symlinks), the configured entry budget plus a fixed internal depth bound, and it must refuse to run on an empty or
one-segment path.

A plan that was created with `blockers` can never mutate anything: admission re-seeds every planned
blocker as a changed-world reason, so executing it answers `STATE_CHANGED` even when nothing about the
world actually changed. One refinement: when the plan also requires a typed name (a blocked permanent
workspace-directory plan, §4.3), `execute` validates the typed name **before** admission, so a call
without it answers `CONFIRMATION_REQUIRED` instead (and consumes the plan). The UI disables the
destructive action while blockers exist, so this path is defence in depth rather than a user flow.

Admission itself is expected to be cheap: it must locate every planned session from a **single**
persistence listing rather than one `stat()` per session (the JSONL backend's `stat` scans every
project directory, so a per-session loop can stall the destructive flow for tens of seconds).

### 5.6 Admission re-check

Immediately before the first mutation, redo §5.2/§5.3 for every item and compare each session's
`stat.location.path`. Recheck the reviewed filesystem identity for each workspace or session directory
when the filesystem provides an identity. A changed target yields `STATE_CHANGED` before any
mutation. The per-item check also catches replacements that happen after admission.
A plan carrying `force: true` applies the force-aware idle-live rule at admission and at the
per-mutation re-check only while the Host can close the idle local Session; after closing it, a
second per-mutation check runs without that exception. A `running` session, an unverifiable probe,
or a locally live Session whose handle is not captured still yields `STATE_CHANGED`. The force flag
never skips the cross-process write check: on DSH 0.4 execution takes the deletion reservation and a
claim another Host acquired after review fails that item with `SESSION_LIVE`; on DSH 0.3 the
open/close probe runs and releases its claim before the mutation, so the write window remains.

Executions are serialized **inside one Host process** (a second `execute` waits for the first): two
plans over one target used to race into a spurious `IO_ERROR`, and the second run now re-checks the
already-changed world and answers `STATE_CHANGED` instead. Across processes the per-item cross-process
probe (§5.2) is the authority; there is no cross-process deletion lock.

The plan and execute routes forward the request's `AbortSignal`. An abort before the first mutation
answers `CANCELLED` with nothing deleted; an abort between items stops before the next item, which is
reported failed with `CANCELLED` (items that already succeeded stand, and their results are returned).
A cancelled item never drops registry sets or touches files.

### 5.8 Deferred queue

`$DSH_HOME/cleanup/deferred.json` is one plugin-owned document (`version: 2`, `entries`, `retained`,
`lastRun`; a `version: 1` document is migrated on read and rewritten as 2), written atomically (temp
file + rename, owner-only). Queue mutations (queue, cancel, start-up run) are
serialized inside one Host process, so two tabs cannot lose each other's updates. Across two Host
processes sharing one `$DSH_HOME` a lock file serializes them as well: an overlapping mutation answers
`DEFERRED_BUSY` rather than being silently overwritten, and the atomic rename still guarantees a
never-torn file. The once-per-process "already applied" guard is keyed by the queue-file path, so a hot
reload of the same queue is skipped while independent homes do not block each other.

**Trust boundary.** The queue is user-writable state inside the profile home, like the trash itself.
The plugin's "deletion is a user action" rule is a property of its own surfaces (the UI performs it and
the agent tool is read-only), not a sandbox: any process running as the same user that can write
`$DSH_HOME` could also delete files directly, and a forged queue entry cannot be distinguished from a
reviewed one. The startup run therefore still applies every rule (§5.2 liveness, §5.3 path safety,
§5.6 admission), but it cannot re-authenticate the human. Keep the profile home owner-only (the Host
creates it `0700`); the audit log is diagnostic only, and a future iteration can add an out-of-band
confirmation for queued permanent deletions if the threat model requires it. Read-only views treat a
missing or corrupt document as an empty queue — losing the queue can only cancel work, never cause an
unexpected deletion. **Write paths use a strict read**: only `ENOENT` means "no queue yet"; an
unreadable file, malformed JSON, unknown version, or a present field of the wrong shape fails the
mutation (`IO_ERROR` on the route, a quiet failed run at start-up) instead of overwriting a document
it could not interpret. Entries are normalized when read: an entry whose targets are not well-formed
`{kind,id}` pairs is ignored rather than projected, so a hand-edited document degrades to "nothing
scheduled" on every route (never a partial 500). A document whose `version` is neither 1 nor 2 is
treated as empty by read-only views (the queue is destructive state; an unknown schema is never
guessed at) and is refused by write paths. The 100-entry cap is enforced on read as well as on write,
so a hand-written document cannot make the boot run unbounded.

At plugin activation the plugin applies the queue **once per process**. Because the WebServer can
already be listening while this plugin activates, registration first installs a start-up gate on
`webserver/request` and `webserver/upgrade`: until the run settles, browser HTTP requests and
upgrades wait at the waterfall instead of reaching session follow/activation. The gate is removed
when the run settles (including a hot-reload no-op run), and a Host without a WebServer simply has
no transport to gate. The run first takes the queue's cross-process **run claim**
(`deferred.json.run.lock`, atomic create, owner-only). The claim records its pid and time: a claim whose
process no longer exists is removed immediately, a claim whose pid is still alive is kept regardless of
age (a legitimately long run owns the queue), and a claim without a usable pid (empty, corrupt, or
missing a numeric pid) is taken over after a **30-second grace** by its recorded time or, when that is
missing too, by the claim file's mtime. The age-based takeover inside `acquireDeferredLock` is
deliberately disabled for this claim (`staleMs: Infinity`), so a second Host never breaks a live run;
only the pid-aware check above may take it over. Queue mutations (queue, cancel, start-up run) use
the separate `deferred.json.lock` with a 30 s stale takeover; its release re-reads the file and
unlinks it only while the token is still the owner's, so a delayed release cannot delete a lock a new
owner took over. A second Host that finds a mutation lock held answers `DEFERRED_BUSY` instead of
reporting success while being overridden. A second Host that finds the run claim held applies nothing
(the holder applies the queue), so two processes sharing `$DSH_HOME` never double-delete. A busy run
does **not** mark the queue as processed in this process, so a hot reload retries instead of skipping
it; the start-up caller retries a busy run for a bounded 30 seconds (250 ms apart) before the
transport gate releases. The run is still started asynchronously so plugin activation never blocks on
it; the transport gate above supplies the ordering for browser clients. Safety does not rely on
ordering alone — each entry runs through the ordinary `plan` → admission → `execute` pipeline **including
the per-item pre-mutation re-check**, so a Session that became live in the meantime is recorded as
`skipped`/`SESSION_LIVE` and its log is left alone. Because §5.2 liveness is process-local, the start-up
run additionally proves each planned Session is writable by opening the persistence write handle and
closing it again (the backend's single-writer claim is the cross-process authority). On DSH 0.4
execution additionally takes the deletion reservation; on DSH 0.3 the fallback write probe may be
skipped there because the run just proved the whole planned set (it still releases the claim before
the mutation). A Session held live by another Host is `skipped` as `SESSION_LIVE`
rather than deleted under a live writer. An entry that is still blocked is recorded as
`skipped` with the blocking code, one that vanished is `failed`, and a permanent directory entry whose
stored typed name no longer matches the plan is `skipped` with `CONFIRMATION_REQUIRED`. The queue is cleared only after
a successful write of the results; on a write failure the entries are kept for the next start. A
plugin hot-reload re-enters `apply` in the same process and must never consume the queue, so the
once-per-process guard is process-global rather than per-instance.

**Recovered runs.** Taking over an abandoned run claim is the proof that no other runner owns the
queue, so that run may reclaim an entry whose `inFlightAt` is still fresh instead of waiting out the
10-minute entry-claim window. If the re-derived plan fails with `UNKNOWN_SESSION`/`UNKNOWN_WORKSPACE`
and every queued root target **and every frozen reviewed item** is really gone, the previous start
is treated as having applied the entry: the result is `trashed`/`deleted` with code
`DEFERRED_ALREADY_APPLIED`, it is audited as a start-up deletion with item detail derived from the
reviewed set, and it leaves the queue instead of entering `retained`. If any queued root or reviewed
item survives (for example a member Session of a workspace sweep), the ordinary failure/retained
path applies and nothing is deleted by the recovery path.

### 5.9 Audit log, retention warnings, and queue retention

Every destructive action appends one JSON line to `auditFile` when `auditEnabled`: deletion plans
(`action: "delete"`, source `immediate`), start-up entries (`action: "delete"`, source `startup`, with
`entryId`), skips (`action: "skip"` with `code`), trash restore/purge, and queue defer/cancel/requeue.
Records are owner-only; the log rotates to `audit.jsonl.1` past `auditMaxBytes` (one generation). A
write failure never fails the action (auditing is diagnostic), but it is **not silent** (0.6.3): the
running log tracks `healthy`, `writeFailures`, `lastWriteAt`, `lastError` and `lastRotationError` and
the inventory (§4.1) exposes them so the UI can warn that the trail stopped recording. Appends are
serialized inside one log instance, so concurrent records cannot interleave with each other's
rotation; rotation trouble is recorded separately and does not stop new records.
One action writes exactly one record: the start-up run suppresses the interactive `immediate` record
for the plans it executes and writes the `startup` record itself. A deletion record carries bounded
per-item detail (`items`, ≤512: `{kind,id,status,code}` plus the pre-execution `path`, display-name
`title` and failure `message`, each text bounded to 1,024 characters) plus the trash `entryIds` of the
items that really moved; `title` is the trash display name (workspace title or Session display name),
**not** a `SessionHeader` title; when the list was capped, `itemsTotal`/`itemsFailedTotal` carry the
real totals; a forced deletion additionally records `forced: true`. A purge
record carries the entries it actually removed (`entries`, ≤50 `{id,kind,title,originalPath}` plus
their `entryIds`), so emptying the trash stays answerable afterwards. A **startup** record for a
partially executed entry describes only the roots that actually ran (its `targets` are the executed
roots, not every root the entry named) and carries the executed `bytes`/`entryIds` and the same
path/display-name/message item detail (the start-up run reads the Session display name from the
internal plan record, because the wire plan intentionally carries `title: null` for Sessions); the
retained roots
are reported in the run summary's `reason`/`retainedTargets` (§4.7).
A recovered entry whose targets were already gone writes its 0-byte startup deletion record with
code `DEFERRED_ALREADY_APPLIED` and item detail derived from `reviewedItems` (or the queued roots
for older entries), not an empty list.

`trashRetentionDays` / `trashMaxBytes` are **warnings only**: the inventory reports
`oldestMovedAt`/`overRetention`/`overCapacity` and `suggestedEntryIds` (oldest entries whose purge brings
the trash under `trashMaxBytes`, at most 50). The UI may offer one click to purge exactly those entries;
nothing is ever deleted automatically.

The start-up run claims one entry at a time under the queue lock. A fresh claim, or an older claim
whose start-up process is still alive, refuses cancellation and replacement with `DEFERRED_BUSY`.
Other entries remain editable while the claimed entry runs.

`deferred.requeue` refuses with `DEFERRED_FULL` when putting the selected retained entries back would
exceed the 100-entry active-queue cap; it never evicts an already-queued deletion to make room. Only entries
queued **at or before the moment the run started** are applied: one queued while the run is in progress (a page
reconnecting) waits for the next start instead of being deleted by a run it was not reviewed for.
Skipped and failed entries move to the bounded `retained` list (20) with their `code`/`reason`, from
where the user can requeue or drop them.

**Partial execution (0.6.3).** A queued entry may name several roots. When the freshly derived plan
reports blockers, the run splits off the roots **a blocker attributes to** (an explicit queued session
or workspace root) and plans the remainder again (at most two split rounds plus a final planning pass). The executable part runs;
the blocked roots — and any queued root whose own execution failed while a sibling part succeeded —
are written back into the same queue entry and retried at the next start. A root that failed alone
(no sibling succeeded) keeps the whole entry for the retained list instead of shrinking it. A
blocker on a swept-in item (a subagent log, a session pulled in by `includeSessions`, a cross-process
write claim on a non-root item) cannot be isolated without changing what the user reviewed, so such
an entry is not split at all: nothing runs and it is recorded `skipped`.
The run snapshots eligible entry IDs and their reviewed options. New entries and replacements made
during the run wait for the next start, even if a replacement retains the same queue ID. The run
cannot claim its own remainder again. A wall-clock rollback does not change eligibility.
A result whose queue write failed carries `persistenceError`: the entry's in-flight marker is cleared
best-effort so the next start retries it instead of waiting out the 10-minute stale window.

### 5.10 Preview cache

Directory-size walks for the measure preview (`§4.2 workspace` sizes) are cached per workspace directory
for 30 s: the key is the canonical path plus the directory's device/inode, so a replaced directory is
never served from cache. Any mutation that changes the disk (delete, trash restore) clears the cache.
Sizes are advisory previews only — the deletion path never trusts a cached size — and a cache miss is
always a fresh bounded walk.

### 5.11 Usage folding (the numbers a user decides with)

A Session's own usage is folded through `sessionQuery.observeSession` when the Host provides it,
using a short-lived observation without projections. Legacy Hosts use `sessionQuery.readSession(id)`.
Both read through the Host persistence stack. The underlying observation provides
`{ session, inheritedEventCount, events }`; `session` is the header, `events` the raw event array.

- **Only model answers count.** Each distinct `assistant/message` contributes one request. A
  missing or unusable `data.usage` contributes no invented tokens and marks the row incomplete.
  The fold keeps tokens from any usable replies. No replies and explicit zero usage remain measured
  zero. Optional cache counters may be absent.
- **A fork never re-counts its ancestor.** The first `inheritedEventCount` events are the ancestor's
  copied prefix (the loader reports that count next to the header); start folding after them. A log whose inherited
  count covers the whole array reports zero usage — the Session made no request of its own yet.
- **A request is counted once.** De-duplicate by the assistant message id (`data.message.id`); a
  repeated id is counted once and reported through `duplicateRequests`. A request without a usable id
  is still counted but reported through `complete: false` and a note, because it cannot be
  de-duplicated.
- **The four buckets.** `cacheReadInputTokens = usage.cacheReadTokens`,
  `cacheMissInputTokens = usage.inputTokens + usage.cacheWriteTokens`,
  `cacheWriteTokens = usage.cacheWriteTokens`, `outputTokens = usage.outputTokens`, and
  `totalTokens = miss + read + output`. This keeps the three-way share bar addable to 100 %: a
  provider that ever bills cache writes still has those tokens in the miss bucket exactly once.
- **Cache until the log changes.** The reader keeps at most 200 folded Sessions keyed by the
  persistence snapshot's identity — its opaque `revision` (the JSONL backend's size+mtime token) plus
  `sizeBytes` when the backend reports one — falling back to `(eventCount, sizeBytes)` for a backend
  that reports that pair instead. A Session whose snapshot key changed is re-folded, an unchanged one
  is answered from memory; a snapshot with neither identity is simply not cached. The cache is never
  written to disk. The engine shares four cold-read slots across usage requests. Cancellation stops
  queued reads and is passed to observation leases. Known over-budget event counts, or snapshots above
  64 MiB without an event count, are rejected before the log is opened (§4.10).
- **Refusals are snapshot-keyed too.** A log refused for size (`LOG_TOO_LARGE`) is remembered under
  the same snapshot identity, so a page refresh does not re-read and re-parse it just to refuse it
  again; a changed snapshot retries.
- **Read-only by construction.** Folding never opens a write handle, never makes a Session live, and
  never throws for one bad log: the failure is that id's entry in `failed` (§4.10).

### 5.7 Trash layout

```
$trashRoot/<entryId>/                 entryId = <UTC yyyymmddThhmmssZ>-<slug>-<4 hex>
  .dsh-cleanup-entry                  ownership marker (new in 0.4.0), written before the payload moves
  meta.json                           { version: 2, kind, title, originalPath, movedAt, bytes, files, dirs,
                                        workspaceId?, sessionIds?, origin?, parentSessionId?,
                                        workspaceState?: { title }, sessionState?: { pinned, archived } }
  payload/                            the moved directory (session dir or workspace dir)
  payload.purging/                    remaining payload during an interrupted permanent purge
  .dsh-cleanup-purging                purge marker retained until metadata cleanup succeeds
```

`origin` and `parentSessionId` (new in 0.5.0) are copied from the Session header when a `session`
entry is created and only when they are non-empty strings; other entries and entries written by
older builds omit them, and §4.5 reports `null` for both.

`workspaceState`/`sessionState` (new in 0.6.3, meta `version: 2`) record what a restore cannot infer:
the workspace display title, and whether the Session was pinned or archived when it was deleted. They
are written from the registry snapshot taken immediately before the sets are dropped (§5.5) and only
for the matching kind. A v1 entry (0.6.2 and earlier) stays listable, restorable and purgeable: this
build reads versions 1 and 2, writes 2, and never rewrites an existing entry's metadata (a 0.6.2 Host
reading a v2 entry treats it as unreadable — downgrades should restore v2 entries first).
A workspace-dir entry's `originalPath` is the workspace's main directory; restoring it registers the
workspace again with that one directory. A workspace with additional environment directories is never
trashed or purged because §5.3 blocks it first.

The optional `bytesTruncated` flag records a lower bound when a complete directory walk was
unavailable. For a session whose review used the main log size, a bounded walk measures the whole
directory before it is moved. Historical trash metadata retains the byte estimate recorded at the
time. Recorded sizes use logical file lengths.

An entry is **prepared before the payload moves**: allocate the directory, write the ownership
marker, write `meta.json`, and only then `rename` the payload in. A failure while preparing discards
the empty plugin-owned allocation and reports `IO_ERROR` with "nothing was moved" — the user's data
is still in place, so there is no rollback and no entry to keep. A crash between the metadata write
and the rename leaves a listed entry whose payload is missing (`RESTORE_PAYLOAD_MISSING`); a crash
between the rename and nothing else cannot occur because the rename is the last step.

**Ownership.** Only a directory that carries the marker, or (for 0.3.0 entries) whose
`meta.json` has this plugin's exact shape (`version: 1`, `kind` in {`workspace-dir`, `session`},
absolute `originalPath`, finite `movedAt`), is a trash entry. A directory under `trashRoot` that
matches neither is **ignored** by list, restore and purge — never deleted — so a `trashRoot` that
was pointed at an existing data directory cannot turn "empty the trash" into `rm -rf` over unrelated
data. Restore answers `TRASH_ENTRY_UNKNOWN` for such a directory.

Restore moves `payload/` back to a vacant path with an existing parent, then removes the entry
directory. Purge marks the operation in the owned entry and finishes removing the payload before it
discards the restoration metadata. Incomplete entries remain visible for retry. Trash entry
directories are created with mode `0o700`. The marker and `meta.json` are `0o600`.

Restore, purge and planned execution share the mutation lock across cooperating Hosts in the same
state directory. A read can briefly show a prepared entry whose payload has yet to move. A conflict
answers `BUSY` with `details.holderPid`, `details.heldSince` and, since 0.6.6, `details.lockPath`.
A live holder is never taken over, so a claim left behind by a crashed Host whose pid was reused by
an unrelated process stays `BUSY` until someone inspects and removes that file.

## 6. Host: read-only agent tool

Register with `ctx.tools.register` when `ctx.get('tools')` exists. Name `cleanup_inventory`.
Description states: lists workspaces and sessions with disk usage and deletion blockers; it
cannot delete anything; deletion is a user action in Settings → Storage cleanup, so tell the user
to open that page and describe what you found.

Parameters (JSON Schema object, `additionalProperties: false`):

```jsonc
{ "workspaceId": { "type": "string" }, "includeSizes": { "type": "boolean" }, "limit": { "type": "integer" } }
```

The parameters stay inside the `dsh-tools` enforced subset (`type`, `oneOf`, `properties`, `required`,
`additionalProperties`, `items`, `enum`, `const`, and annotations); `minimum`/`maximum` are outside it
and are enforced by the tool's own argument validation instead.

Output schema: object with `workspaces` (array), `sessions` (array), `trash` (object, with `overRetention`/`overCapacity` since 0.6.5), `deferred` (object `{count, retained, lastRun}` since 0.6.5; `lastRun` is `{at, results}` or null), `notes`
(array of strings), all required. `render` returns one text content block: a short Markdown
summary (counts, total bytes, the largest three targets, the note that deletion is user-only).
Each workspace row carries `path` (the main directory) and `extraPaths` (additional directories of its
default environment, an array since 0.7.0). When any shown workspace has extra folders, a note explains
that the plugin's workspace target covers only the main directory and those workspaces remain blocked
until the extra folders are removed from the workspace.

## 7. Client: module shape

`client.js` is a classic browser script:

```js
window.__ModuleLoader__.load({
  id: 'dsh-cleanup',
  factory(require) {
    const React = require('react')
    // ... everything else inline, no other require()
    return { inject: ['slots', 'locale', 'contextMenus'], apply(ctx) { /* ... */ } }
  },
})
```

`apply(ctx)` must register, each through `ctx.slots.inject(...)` where a slot is involved:

1. **Locale dictionaries** — `ctx.effect(() => ctx.locale.register('cleanup', { zh, en }))` then
   `const t = ctx.locale.bind('cleanup')`. Guard against a missing `ctx.locale` (skip UI if absent).
2. **`shell.overlay`** — one entry `id: 'dsh-cleanup-dialog'`, `order: 900`, the review dialog for a
   review opened from a context menu (a settings-page review renders inside that page instead, §9).
3. **`settings.section`** — one entry `id: 'cleanup'`, `order: 85`,
   `label: () => t('section.label')`, `locale: 'cleanup'`, the storage page.
4. **`contextMenu.icon`** — key `cleanup.trash`, a 16px trash glyph (inline SVG, `currentColor`).
5. **Context-menu contributions** via `ctx.contextMenus.register(...)`:
   - `target: 'session'`: one danger action `delete-session`, `label: t('menu.deleteSession')` (a
     resolved **string** — the host renders `MenuActionView.label` as a React child, so it must not be a
     function; resolve it when the menu opens), `icon: { key: 'cleanup.trash' }`, `separatorBefore: true`,
     `run()` opens the dialog for `{ kind: 'session', id: target.sessionId, title: target.displayTitle }`.
   - `target: 'workspace'`: one danger action `delete-workspace-dir`,
     `label: t('menu.deleteWorkspace')`, `icon: { key: 'cleanup.trash' }`,
     `run()` opens the dialog for `{ kind: 'workspace', id: target.workspaceId, title: target.displayTitle, path: target.path }`.
   - `target: 'workspace'`: one danger action `clear-workspace-sessions`, `order: 350` (above the
     folder deletion), `label: t('menu.clearWorkspaceSessions')`, `icon: { key: 'cleanup.trash' }`,
     `separatorBefore: true` (the folder deletion no longer carries one, so the two destructive rows
     share a single divider). `run()` pre-flights §4.9 with `filters: { workspaceId }` and hands the
     result to §9's workspace clear, which always opens: an empty or failed pre-flight renders inside
     the dialog (`done` with `没有可清理的会话` plus the in-use count, or the ordinary `failed` state
     with `重试`), never as a toast. Only a malformed menu target — the registry value missing its id
     — reports through `ctx.contextMenus.notify` (`无法识别该工作区的菜单目标，请刷新后重试。`).
   - Reading `target.value` twice is a bug: the registry passes the *value*, so implement
     `resolve(target)` against the plain `{ sessionId, displayTitle }` / `{ workspaceId, path, displayTitle }`.

6. **Workspace header toggle (0.4 slot, older-Host fallback)** — one icon button in the DSH
   sidebar's Workspaces header, labelled `展开全部项目` / `收起全部项目`
   (`sidebar.expandAllProjects` / `sidebar.collapseAllProjects`) with a native `title` and
   `aria-label`. Only one state exists at a time: `collapse-all` while any project group is
   expanded, `expand-all` while none is; the two never both appear. Clicking it calls the workspace
   browser view store's `setGroupExpanded(key, expanded)` for the ungrouped key `''`, every current
   workspace id (from the optional `ctx.get('workspaces').list` snapshot) and previously recorded
   expansion keys. The old-Host fallback additionally collects rendered
   `[data-row-key^="workspace:"]` rows; the official slot path does not read host DOM row markers.
   It never simulates clicks and keeps no expansion state of its own.

   On **DSH 0.4** the button is registered as the official
   `sidebar.workspaces.header.action` slot entry (`id: 'dsh-cleanup-expand-all'`, order `100`,
   `locale: 'cleanup'`). Its state comes from the browser's view store
   (`groupExpansion`, exposed through `ctx.slots.entries('sidebar.workspaces')`), not from DOM
   markers, and the Host supplies the header's size, hover and focus treatment. On a **Host
   without the slot** the client waits `WORKSPACE_HEADER_FALLBACK_MS` (1.2 s), then prepends an
   equivalent button to the action cluster of every `[data-sidebar-workspace-header]`, marking
   the cluster with `data-dsh-cleanup-workspace-actions`; that fallback reads the rendered group
   rows' `aria-expanded` (watching it and row addition/removal with a MutationObserver) and is
   removed again when the official slot declares, the header is not wide, the rail is collapsed or
   the view is the flat list. Both forms use a native `title` (never a `document.body` tooltip or
   `aria-describedby` duplicate), and both hide when no ui-workspace store exists. A missing
   store, slot declaration or header element leaves no dead control. The action-cluster class, the
   group-row `data-row-key`/`aria-expanded` markers and the store interface are the version-coupled
   seams of the fallback. The installer owns its timer, MutationObserver, view-store subscription,
   locale subscription, listeners and injected node; `ctx.effect` disposal removes all of them
   (plugin unload / HMR). No new HTTP route, setting or plugin-owned storage is introduced.

A Session row's `⋯` menu and its right-click menu are the **same** context-menu target: the shipped
row opens `contextMenus.open({ kind: 'session', value: { sessionId, displayTitle } })` for both, and
the `sidebar.workspaces.session.menu.item` slot the row's menu renders consumes the same registered
items. Contributing one `contextMenus.register({ target: 'session' })` action therefore surfaces in
both places (order 500 puts it after pin/rename/fork/archive); registering a second slot row as well
would duplicate the action and is wrong.

All registrations are disposed by their owning slot/effect; the dialog and page must also cancel
in-flight fetches and clear timers on unmount.

## 8. Client: HTTP

```js
const ROUTE = {
  inventory: '/api/cleanup.inventory'.slice(1),
  measure:   '/api/cleanup.measure'.slice(1),
  plan:      '/api/cleanup.plan'.slice(1),
  delete:    '/api/cleanup.delete'.slice(1),
  trashList: '/api/cleanup.trash.list'.slice(1),
  trashRestore: '/api/cleanup.trash.restore'.slice(1),
  trashPurge: '/api/cleanup.trash.purge'.slice(1),
  trashPurgeReview: '/api/cleanup.trash.purge.review'.slice(1),
  usage:     '/api/cleanup.usage'.slice(1),
  open:      '/api/cleanup.open'.slice(1),
}
```
`fetch` is **document-relative** (no leading slash) exactly like the shipped session export. Send
`POST`, `content-type: application/json`, `body: JSON.stringify(payload)`, and pass an
`AbortSignal` from the modal/page lifetime. Treat a non-JSON body, a network failure, a **deadline**
and `{ ok: false }` as distinct failures with distinct copy.

Every request carries a deadline composed with the caller's signal (`AbortSignal.any` when the
runtime has it, otherwise a guarded controller): 20 s for view/read routes (inventory, trash,
deferred, settings, open, restore, purge, cancel), 60 s for `plan`/`candidates`/`usage`/`defer`, and
600 s for `delete` and `measure` — the two routes that legitimately walk large trees. A deadline
answers the client-only `transport: "timeout"` failure; the dialog explains that a delete may still
be running on the Host (deleting is not retried automatically, because a second plan could act twice)
while read routes keep their ordinary retry.

## 9. Client: the review dialog

A single review dialog driven by a module-level store (`getSnapshot`/`subscribe`, consumed with
`React.useSyncExternalStore`). It is mounted twice — once as the `shell.overlay` entry and once
inside the storage-cleanup settings page (§10) — and the store records which **surface** opened it
(`overlay` for the context menus, `settings` for that page). Only the copy matching the current
surface renders, so exactly one review is on screen. States:

| state | UI |
|---|---|
| `idle` | render `null` |
| `planning` | skeleton: "正在检查…" with a spinner |
| `review` | full review (below) |
| `deleting` | progress line, buttons disabled |
| `deferring` | the queued-deletion request is in flight; buttons and dismissal are disabled |
| `deferred` | queued result: distinct title, the number of **items this plan deletes** (from the reviewed plan, not the Host's entry count), mode, the current queue size as a separate sentence, a replaced note, and where to review/cancel; a live region, never auto-closed |
| `done` | Only partial, failed, skipped, excluded, stopped or empty results enter this state; a fully successful non-empty delete or clear closes with a toast (0.7.0). Show counts, bytes and locations, with failure details and a fresh review for failed, unmoved items. Partial results, including a workspace clear with residue, offer sequential undo for known trash entry IDs and report per-entry failures and any entries outside the one-click limit. Retry only the failed restores. The settings surface can open Trash directly. These results stay open until the user closes them. |
| `failed` | code → localized message, `message` as a fallback line, "重试" and "关闭" |

Selection is bounded in the UI: a 65th checked workspace/session is refused at the checkbox with an
inline cap notice (the Host would refuse the plan), and a review that still ends in the client-only
`TOO_MANY_TARGETS` failure offers `保留前 64 项并重新复核`, which trims the checked row/node set to the
first 64 planned targets and re-plans -- the user never has to close the dialog, scroll back and
re-select by hand.

Changing the selection never blocks the review: the checkboxes update immediately, a plan request is
coalesced behind a short debounce (350 ms) so several clicks cost one round trip, and while the plan is
in flight only the confirm/queue buttons and the controls that change **deletion semantics** (mode,
`includeSessions`, `includeDescendants`) are disabled — the rows, select-all/invert, tree toggles and
the typed input stay interactive (0.6.3). The typed confirmation survives a re-plan when the plan's
`confirmation.expected` did not change; when it did, the text is cleared and a notice explains why.

Review shows, in order: title (`删除会话` / `删除工作区目录`), the **deletion-mode section** (two
radio-like buttons; permanent disabled when `allowPermanentDeletion` is false or the config forbids
it; an automatic fallback notice and the irreversible warning are live/alert regions), the
**target rows** (below), warning list, the force section when applicable, blocker list (red, with
the localized reason), for a workspace target a checkbox "同时删除该目录内的会话记录"
(re-plans on toggle; `includeSessions`), typed confirmation input when `confirmation` is non-null,
and the footer. The destructive button states the mode: `永久删除（不可恢复）` / `Move to trash`,
with `清空会话` and `强制删除` variants, and the permanent variant uses a solid danger style while
the trash variant is an outline. It is disabled while blockers exist, the typed text mismatches,
or a required acknowledgement is unchecked.
The mode section leads the body so the least visible safety control is not at the end of a long
target list. A permanent review covering more than one planned Session item renders an
acknowledgement checkbox; a workspace clear counts the whole pre-flight (`clear.total`), and the
copy uses `dialog.permAckPlain` unless the reviewed plan actually contains a subagent log. The
acknowledgement is a UI-only guard (the Host contract is unchanged) and is cleared by every
selection change, mode change, force/include toggle, re-plan and retry that re-plans. It also
disables `安排下次启动删除` and makes the controller refuse `deferPlan`, so scheduling the permanent
deletion cannot bypass the confirmation. When the dialog was opened for more than one workspace target, the permanent
mode option is disabled with an explanation (one typed folder name must never authorize several
folders); a session-only batch keeps both modes.
When the dialog was opened for more than one workspace target, the permanent mode option is disabled
with an explanation (one typed folder name must never authorize several folders); a session-only batch
keeps both modes. A selection change that grows the planned workspace targets past one while the mode
is permanent switches the mode back to trash and shows the reason next to the selector, instead of
sending a permanent plan the Host would refuse; the manual restriction above is unchanged. A top-level
`PERMANENT_MULTIPLE_DIRECTORIES` answer still renders as the localized `failed` state in case the two
halves disagree.
A review whose targets are all Sessions starts in permanent mode (0.7.0) with the irreversible
warning visible; a workspace review or workspace-clear batch starts in trash. If the Host refuses a
permanent plan with `PERMANENT_DISABLED`, the client sets the mode to trash, clears the typed
confirmation, sets the mode notice reason to `permanent-disabled`, and re-plans once; the notice
explains the fallback. The workspace-multiple fallback above uses the same notice with reason
`workspace-multiple`. A `failed` delete whose error is the client `transport: "timeout"` offers
`刷新库存并重新复核` next to Retry; both clear the typed confirmation and the permanent
acknowledgement before re-planning, because the Host may still be deleting the old target set.
Escape and the backdrop dismiss it in `review`/`failed` but not while `deleting`. Focus starts on
the cancel button; the dialog is `role="dialog"` `aria-modal="true"` with an accessible title.

**Target rows and selection.** The list is grouped by *reviewed target*, never by plan item: one row
per target (checkbox, badge, title, path, size/files). Every reviewed row always carries a checkbox —
a single-target review included — and it starts checked. A Session row owns the plan item of the same
id plus every subagent descendant whose `parentSessionId` chain reaches it; a workspace row owns its
directory item plus the member Sessions the workspace sweep covers. Ride-along items are collapsed
under their row behind a `展开 · N 个子代理会话` toggle (or `N 个目录内会话` for a folder), so a
Session with 30 subagent logs still renders as one row; the toggle carries `aria-controls` pointing
at the list it expands. Items that belong to no row are listed last instead of disappearing.

Each row's checkbox narrows what is planned: un-checking re-plans with only the checked targets, and
`全选` re-checks every row while `反选` inverts the set. A checked parent never brings an un-checked
row back through its subagent closure: when a plan would contain one, the dialog re-plans with
`includeDescendants: false` so the checkbox wins, and explains why next to the switch (it stays off
until the user turns it back on). If a re-plan nevertheless returns a plan containing **any** un-checked target —
a workspace folder sweep can carry Sessions whose own row is un-checked even with
`includeDescendants: false` — the dialog fails closed with the client-only code
`UNCHECKED_TARGET_LEAK` and sends no delete request. `state.targets` keeps every reviewed row (the
plan carries the checked subset in `plan.targets`), so un-checking is reversible — including the last
row: an empty selection keeps every row on screen (dimmed with `已取消选择，不会删除`), drops the
plan, shows `请至少选择一个目标`, and keeps the destructive button disabled, so the Host is never
asked to plan an empty target set. While a re-plan is in flight (`refreshing`), a checked row whose
item is not in the new plan yet renders `重新规划中…` instead of `已取消选择，不会删除`, and the totals
area shows `正在重新计算复核结果…` instead of the previous plan's numbers, so a slow plan never
presents stale rows or totals as the current review. Inside a workspace clear the same checkboxes
narrow the current batch, and an un-checked row is recorded in `clear.excluded` so no later
candidates page brings it back. Subagent descendants follow a `同时删除子代理会话` switch
(`includeDescendants`), shown whenever a Session target is planned outside a workspace clear and
re-planning on toggle, so the collapsed group disappears and reappears with it; when the dialog
turned the switch off automatically, the reason from above is shown next to it.

**The family tree (0.6.0).** When a Session target's plan items include descendants, the collapsed
ride-along group expands into a tree instead of a flat list: one row per Session item, ordered
depth-first by the `parentSessionId` chain inside the plan, indented one step per level, carrying the
item's title, size, and a `子代理`/`派生` badge. Every node has its own checkbox and the family's own
counts:

- The reviewed target row's checkbox still means "the root target itself" and keeps narrowing the
  plan like any other row.
- The `同时删除子代理会话` switch and the tree are two views of one set. Switch **on** selects every
  node and plans the family through `includeDescendants: true`. Un-checking any node switches it off
  (the existing auto-off explanation) and plans an **explicit** set: `targets` = every checked
  reviewed target plus every checked node id, `includeDescendants: false`, so the Host plans exactly
  the named logs. Switching it back on re-checks every node. Checking one node while the switch is
  off adds that node and its subtree to the explicit set.
- Checking a node checks its subtree; un-checking it un-checks its subtree. A node whose subtree is
  partially selected renders `aria-checked="mixed"`, and the group header reports `已选 n/m 条日志`.
- Row and node selection are one coherent set: un-checking a reviewed row also clears that row's
  known nodes from the explicit selection (the row means "delete nothing under it"), its tree renders
  with every node unchecked and **disabled** plus a one-line explanation, and the group header counts
  only checked roots. Un-checking a node never leaves an un-checked root's descendant in the explicit
  target list.
- **Target budget.** One plan accepts at most 64 targets (§4.3). Before sending a plan the dialog
  adds up its checked rows and explicit node ids; over the budget it fails locally with the
  client-only code `TOO_MANY_TARGETS` (no request is sent) and tells the user to narrow the selection
  or clear in batches. A workspace-clear batch instead shrinks itself: it keeps a prefix of rows whose
  rows+nodes still fit and re-queues the dropped rows for the next batch; a single family larger than
  the budget fails the same way.
- `全选` selects every row and node; `反选` inverts both.
- The tree applies wherever the review renders Session ride-alongs, including a workspace-clear
  batch: a node un-checked there is recorded in `clear.excluded` exactly like an un-checked row, so a
  refilled candidates page cannot bring it back.
- A **workspace folder sweep** has no tree: its Sessions are swept by workspace membership, not by
  id, so their control stays the `同时删除该目录内的会话记录` switch plus the row checkbox.
- The tree is a `role="group"`; each node's checkbox keeps the ordinary row keyboard pattern (Tab,
  Space), and the expand control is a button with `aria-expanded`/`aria-controls`.
- The `UNCHECKED_TARGET_LEAK` guard extends to nodes: a plan item that is neither a checked target
  nor a checked node fails the review closed instead of being deleted.

A review opened from the settings page renders **inside** that page, not in `shell.overlay`: the host
paints the overlay seat at `z-index: 20` inside the app frame while the settings sheet is a fixed
layer at `z-index: 1000`, so an overlay dialog could only be shown by closing the sheet. The
sheet-hosted copy is fixed and stacked above the sheet's own panel, which keeps the user's place:
dismissing the review returns to the same tab with the sheet still open, Escape closes only the
dialog (never the sheet underneath, including while a delete is in flight), no new review may replace
one whose delete/queue request is still on the wire, and closing the sheet
closes the review — unless a delete or queued-deletion request is still in flight in that copy, in
which case only the copy unmounts: the request is not aborted and its state is kept, so reopening
Settings → Storage cleanup shows the progress or the result. A summary produced after such an unmount
is kept for a partial, failed, skipped or stopped result; a clean result closes the dialog state with
its toast instead. An overlay copy that unmounts while its own delete/queue request or restore walk is
in flight likewise sets `keepSummary` and leaves the request running; a later remount presents the
settled result or toast. A context-menu review keeps the overlay path and closes nothing else.

When the plan is blocked **only** by blockers that a restart clears — `SESSION_LIVE`,
`SESSION_RUNNING`, or `WORKSPACE_HAS_LIVE_SESSIONS` for a folder held by a live session — the review
footer offers `安排下次启动删除` next to the disabled destructive button: it queues
the same reviewed targets through `/api/cleanup.defer` (forwarding the typed name when the plan
requires one) and switches to the `deferred` state. The request is derived from the reviewed plan's
`targets`: when the reviewed plan carries no targets at all, the dialog treats it as a malformed
response (`badResponse`) instead of falling back to rows the user un-checked. Any other blocker kind
withholds the offer and explains that it would not clear on a restart. The blocker copy explains the
cause (the session was opened in this app run; DSH holds its write handle until exit) instead of
telling the user to restart and retry blindly.

When that plan contains only session targets, the review also offers an unchecked, default-off
**force delete** switch (never for a workspace target or a workspace-clear batch). Turning it on
re-plans with `force: true`; turning it off restores the ordinary plan. A running session stays a
blocker, an unverifiable liveness probe stays `SESSION_LIVE`, and a locally live Session whose
AgentHandle was not captured also stays `SESSION_LIVE` (the user restarts DSH to make it closable);
only a definite idle local session the Host can close becomes the `FORCED_LIVE_SESSION` warning.
A cross-process write claim stays a `SESSION_LIVE` blocker at plan time and force never skips the
execution-time check: on DSH 0.4 that check is the deletion reservation, so force cannot delete
under another Host's writer; on DSH 0.3 it is the open/close probe and the window remains. The
other Host keeps its own row and log until it closes the Session. The force hint, active notice and toast note all
say that force closes only Sessions in this process and removes their logs; the old
`toast.forceNote` wording no longer implies another Host's log was removed. The warnings are
rendered in the force section with the affected session labels, the
explanatory copy says the in-process session is closed before its log is removed so it leaves the
session list immediately, and the destructive button reads `强制删除` / `Force delete`.
Every change to the checked rows, checked tree nodes, the descendant switch, or the plan target
limit clears the flag so a later selection can never be force-deleted implicitly. A successful
forced deletion appends the caveat that force deletion closes only Sessions in this process and
removes their logs to its toast; the `done` state for a partial or failed result notes that a
Session held by another DSH process may remain there until that process restarts. The ordinary
`安排下次启动删除` deferred
route remains available when the plan is still blocked; it never carries `force`.

The `done`/`deferred`/`failed` result renders inside a `role="status"` `aria-live="polite"` region
associated with the dialog through `aria-describedby`, because the result of an irreversible action
must be announced and readable. A fully successful delete or clear — no failed items, at least one
succeeded item, and for a clear no skipped/excluded rows and no stop code — does not enter `done`: the client calls the shared DSH
toast (`ctx.contextMenus.notify(text, true)`) with the count and size (distinguishing trash,
permanent and mixed results; a mixed result names both the trashed and permanently deleted counts),
appends the force caveat when the plan carried `force`, and appends a cache note only when the
inventory reports the `projectionCache` capability and an item reported `cacheDropped: false` (a
capability-less false is not a failure). For a result with moved items it passes the host's third
`action` argument (`{ label: '撤销删除', failureLabel, run }`) whose `run` restores the captured trash
entry ids — captured before the dialog state resets — and attempts every entry even when an earlier
restore fails; after all attempts it refreshes mutations and throws if any failed so the Host shows
`failureLabel`. If the toast channel is unavailable or throws, the client does **not** close
silently: it falls back to the `done` summary with its Undo and Open trash controls. A result with
failures, skipped/excluded rows, an early stop or a queued deletion stays until the user closes it.
Focus is moved only on phase entry, never when a re-plan replaces the plan in place, and closing
returns focus to the trigger when it still exists, then to the active settings tab or page title,
then to the plugin's sidebar toggle / legacy header when an overlay delete removed the opener row,
then to a stable frame element, instead of dropping focus to `<body>`.

On success: refresh client data — call `ctx.get('sessions')?.refresh?.()` (guard the promise) — and
let the Workspace follow stream update by itself. The same refresh runs after a trash restore/purge,
so a restored session reappears in the sidebar. A restore additionally schedules exactly one
follow-up refresh after the first one settles: the client's session-list refresh is single-flight, so
a refresh already in flight when the restore lands would otherwise answer without the restored row.

### Workspace clear

`clear-workspace-sessions` (§7 item 5) deletes every Session log of one workspace and keeps the
folder and its registration. One plan holds at most 64 targets (§4.3), so the clear walks the
workspace in batches inside the same dialog:

- **Pre-flight.** §4.9 with `filters: { workspaceId, requireDeletable: false }`, `sort: 'oldest'`,
  `limit: 500`. Rows with `deletable: false` (open or running in this app run) are counted as
  skipped and never queued — a plan holding them could never execute. The skipped count is keyed by
  `kind:id`, so a refilled candidates page that repeats an in-use Session never counts it twice. The
  dialog always opens and stays; a second clear/pre-flight request while one is running is ignored
  because the running walk owns the dialog. A workspace whose logs all merely wait for a restart opens the
  review with their blockers and `安排删除` (Review); otherwise a pre-flight with nothing to queue
  lands in `done` with `没有可清理的会话` plus how many logs are skipped, when any, and a failed
  pre-flight lands in the ordinary `failed` state, where `重试` re-runs the pre-flight. Neither case
  is reported through `ctx.contextMenus.notify` (only a malformed menu target is). Retrying the
  pre-flight preserves the surface that opened the dialog (`settings` stays inside the settings
  sheet; only an overlay review uses `shell.overlay`), so a retry can never drop the dialog behind
  the sheet.
- **Review.** The first batch of at most 64 targets becomes an ordinary plan. The title is
  `清空工作区会话`, the footer button reads `清空会话`, and a note states how many logs the workspace
  holds, that the review covers the first batch, and that only logs are deleted. When the plan covers
  more log items than the batch's checked root targets (subagent logs and folder-swept Sessions), an
  extra note reads `本次复核包含 N 条日志（含子代理会话）`; a deferred result derives its
  not-yet-included count from the batch's planned root targets. The review rows are checkboxes here too (`全选` /
  `反选` included): un-checking a row re-plans the batch without it and records the id in
  `clear.excluded`, so neither the drained queue nor a refilled page ever brings it back, and the
  result reports how many rows were left out. The mode selector still applies (trash by default).
  When every matched log merely waits for a restart (open or running in this app run), the same rows
  open in the review with their blockers and `安排删除` — queueing is withheld only while a batch can
  actually run.
- **Confirmed walk.** Each executed batch folds its totals into the running `clear.done` and
  immediately plans and executes the next batch without a second review. Progress reads
  `已清理 M / 共 T 条（第 N 批）` when the pre-flight knows the total (0.6.3). While a clear is running the
  footer offers **完成本批后停止**: it stops after the batch in flight (never mid-batch) and settles the
  ordinary done state with a `stopped` reason and the remaining count. A stop requested while a batch
  plan, a page refill or a queue resync is in flight is honoured **before** the next mutation: the
  in-flight response is discarded as a plan (nothing is deleted) and the walk settles stopped.
  Un-checking a reviewed row or tree node also removes it from the queued tail of later batches, so
  the exclusion cannot resurface as `UNCHECKED_TARGET_LEAK`. After each batch, the ids that batch reports as `trashed`/`deleted` are
  removed from the remaining queue, so a log an earlier batch already removed as a subagent
  descendant cannot make the next plan fail wholesale with `UNKNOWN_SESSION`. If a batch plan still
  answers `UNKNOWN_SESSION` (a target deleted outside this app run), the client re-reads the
  candidates and rebuilds the queue while keeping `clear.excluded` and the folded totals, then
  continues; a batch rebuilds this way at most `CLEAR_RESYNC_MAX = 2` times in a row (the budget
  resets after a successful batch or an explicit retry), and a rebuild that yields no targets
  settles normally instead of failing. A batch plan that names a target the user un-checked in the
  reviewed batch first re-plans with `includeDescendants: false`; if the Host still plans the
  un-checked target, the walk fails closed with the client-only `UNCHECKED_TARGET_LEAK` code and
  never deletes it. That fallback keeps the un-checked log on disk but leaves the batch's other
  subagent logs un-expanded, so a later clear may still find them. When the queued targets drain, the next
  candidates page is fetched, bounded by `CLEAR_MAX_ROUNDS`. The walk stops early on a plan blocker,
  a failed request, or that bound; a fetched page that brings new undeletable rows ends the walk as
  `blocked` with the remaining count instead of claiming the workspace is clear, while a page that
  only repeats already-counted in-use Sessions is drained and settles normally. Retrying a failed
  walk resumes it: refetch when a page is pending, otherwise re-run the current batch — the folded
  totals are never dropped, and a walk with nothing left to try keeps the failure on screen.
- **Result.** A walk completely free of residue — `stop === null && failed === 0 && skipped === 0 &&
  excluded === 0` — with at least one cleared item closes the review with the shared success toast
  (0.7.0). A walk with residue, or one that cleared nothing, keeps the `done` view with the folded
  totals, the reason the walk stopped, the skipped count and where the logs can be restored from,
  until the user dismisses it. A failed request renders the ordinary `failed` state with the
  already-cleared total above the error.

## 10. Client: the settings page

A `settings.section` page titled "存储清理" with four tabs: **工作区**, **会话**, **回收站**, **清理设置**.

- Header row: section title, one-paragraph explanation ("Workspace folders and clears default to
  the trash; Session reviews default to permanent deletion and can be switched in the review"),
  `刷新` button (spinner + `aria-busy`
  while a reload is in flight), and a size-measuring button driven by the rows matching the active
  tab's current filters. It measures the unmeasured matches (including Session rows behind
  `显示更多`), and when every match is known it becomes `重新测量` for those matches; its label
  distinguishes measuring all rows, the filtered matches and remeasuring, and carries the count.
  Workspaces and Sessions rows also carry a per-row measure control. Measuring runs in bounded
  chunks (at most 200 ids per request, serially; 0.6.3), reports `测量中… n/m` counting the ids the
  Host actually answered, offers **停止** and keeps every already-measured row when stopped or
  when one chunk fails; the failure banner's `重试` measures only the ids not yet answered, even
  after the filter or tab changed.
  Below the title, a summary line renders from the current inventory when it has landed: workspaces,
  sessions, trash entries with their byte total, scheduled deletions (only when non-zero), and
  `数据更新于 <generatedAt>`, so a stale page is visible instead of silently trusted. The trash tab
  carries its entry count as a badge. A truncated Session catalog or Trash list prefixes the
  corresponding summary chip and Trash badge with `≥`, and an incomplete Trash byte total is shown
  with `≥` as well.
- The four-tab strip is a horizontal `tablist`: arrow-key handling responds only to
  `ArrowLeft`/`ArrowRight`/`Home`/`End` (vertical arrows still scroll the page), and the tabs keep
  the roving `aria-selected`/`aria-controls` relationship. Switching tabs disarms a pending Trash
  purge confirmation and clears a previous action announcement.
- Above the tabs, a **deferred notice** renders whenever `inventory.deferred.count > 0` or a
  `lastRun` exists: the notice counts queued **entries** (`N scheduled deletions · applied at the next
  DSH start`), an expandable list (fetched lazily through `/api/cleanup.deferred.list` on first
  expansion) with queued time, mode, the number of targets the entry covers, resolved target labels
  (workspace titles from the current inventory, otherwise the path basename or short id) and a two-step
  `取消` per entry plus `全部取消` (same 800 ms cooldown, key-repeat guard and disarm rules as the
  trash purge; arming moves focus to the paired Cancel control; cancelling is a protective action
  and does not use the danger style; an arm is cleared when the queue empties), and a **last-start summary** reporting entries processed, total
  targets, skipped and failed counts, with an optional expanded list of non-successful entries
  (localized status/code, Host reason for unknown codes). After a successful cancel focus moves to the
  banner toggle (or the page heading when the banner disappears) and the announcement lives in a
  persistent page-level live region.
- Workspaces tab: one row per workspace — title, canonical path (the main directory, mono, middle-ellipsis),
  a Session count computed from the loaded Session catalog including inherited subagent membership,
  a relative size bar (unknown size → per-row `测量`; missing directory → `—`), state badge
  (`缺失`/`不安全`), a `删除目录…` button that opens the folder-deleting review (a blocked row
  reads `查看原因` instead), and a `清空会话…` button on rows with Sessions that opens the same
  workspace-clear flow as the context menu. A non-zero count is a link that
  switches to the Sessions tab filtered to that workspace, resetting its search, filters, and
  paging. When `inventory.truncated` is true the count reads `≥ n`, and a workspace with no visible
  Session says its count is incomplete. Multi-select checkbox per row plus a batch bar
  "删除选中 (n)"; the 64-target inline notice appears only while the current selection actually
  reaches the cap. Workspace search and sort live in the page store and survive tab switches within
  the open page; an active search shows a count line with a clear-search action, and sorting by size
  explains when there is nothing measured yet.
  When the row has `extraPaths`, a `<details>` disclosure reads `另含 n 个目录` / `n additional
  folders` and expands to the full paths plus the explanation; such a row is normally `不安全` and
  `不可删除` with the localized `WORKSPACE_HAS_EXTRA_DIRECTORIES` reason.
- Sessions tab: one row per session — title (fall back to `cwd` + short id), created date, a
  relative size bar with the snapshot hint and a per-row `测量` control (shared-storage rows explain
  why it is unavailable), badges for `运行中` / `已打开` / `归档` / `置顶` / `子代理` / `不可删除`, a
  coloured row checkbox, and a `删除…` button. The page computes the filtered matches once from the
  current filters and passes the same set to the list, the header measure button and the count
  line, so what is shown and what is measured cannot disagree. Subagent logs whose parent is on the
  page collapse under that parent behind a `展开 · N 个子代理会话` toggle; a log whose parent was
  filtered out or is past the page limit stays a top-level row and keeps its `子代理` badge.
  Grouping is layout only: every row keeps its own checkbox, measure and delete controls; the
  expand toggle carries `aria-controls` pointing at the list it expands. A workspace selector comes
  first — `全部工作区`, `未分组`, and one entry per registered workspace — and narrows the list
  before the sort and archive filters apply; changing it restarts paging and clears the current
  batch selection, so rows that are filtered out can never be deleted by a batch the user cannot
  see. The archive filter clears the batch selection and restarts paging for the same reason.
  Membership is inherited: a subagent log takes its parent's workspace through `parentSessionId`,
  so it never shows up under `未分组` while its parent is registered (and it folds under that
  parent in the workspace view); only a log whose parent is gone stays ungrouped. A search box
  (`type="search"`) filters the list case-insensitively by title, session id and recorded `cwd`;
  changing it restarts paging and clears the batch selection (like the workspace/archive filters),
  and the count line (`role="status"`) states `已显示 X / 共 N` plus `匹配 M` while a query is
  active and offers `清除搜索`; it also offers `清除全部筛选` whenever a workspace or archive filter
  is active. An empty result renders a localized no-match state. A sort selector offers newest /
  oldest / largest (largest only among measured rows, unmeasured last) and **最久未活动**
  (ascending activity time; unknown times sort first), and each row's time column is its most
  recent activity with the creation time in the `title` — the cleanup decision is "least recently
  used", not "oldest created". An archive filter offers all / only archived / hide archived, and a
  batch bar `删除选中 (n)` opens the review dialog with every selected session as a target. A 65th
  checked row is refused with the inline cap notice (§9) instead of failing the plan later, and
  that notice is shown only while the current selection actually reaches the cap. Pagination stays
  at 300 rows with `显示更多`, and its expanded limit survives switching tabs. Row controls carry
  the row title in their accessible name.
- Trash tab: one row per entry — title, original path, moved time, a relative size bar (prefixed
  with `≥` when the entry bytes are a lower bound), a `子代理` badge and a `父会话 …` line when the
  entry recorded a Session family (§4.5), `恢复` and `彻底删除`; a workspace entry whose original
  path came back (`RESTORE_ORIGINAL_EXISTS`) offers **恢复为副本** (`restoreMode: "sibling"`)
  instead of a dead-end reason, and a successful restore reports the restored path, whether the
  workspace was registered again, which registry set came back, and any best-effort warnings
  (§4.5); the `父会话` line shows the short id but carries the full Session id in its `title`.
  A `清空回收站` action in the tab header and both permanent actions are confirmed inline (a
  second click within the row, not a browser `confirm()`); retrying failed purge items also needs
  its own confirmation and a Cancel, and a double-confirm cooldown applies (800 ms; a held
  Enter/Space repeat is ignored, the armed control moves focus to its Cancel button, and disarming
  happens on an outside click, Escape or window blur). Changing the Trash
  search, sort or page disarms every pending purge confirmation and clears stale action
  notices/errors; a failed Trash load disarms them too. The debounced Trash search matches
  title/original path and shows `匹配 n 项` plus a `清除搜索` control in place of the global
  actions; while a query or list error is active, `清空回收站` and the suggested purge are
  unavailable. Action errors and list-load errors render as separate banners: an action error
  offers `重试` (or `刷新` for a transport-failed purge, which reconciles by reloading the list and
  never replays the mutation), while a list error offers `重试` on the list. When
  `inventory.trash` reports `overRetention`/`overCapacity`, a warning banner states the
  size/max and oldest-age/retention and offers `清理最旧条目 (n)` which purges exactly
  `inventory.trash.suggestedEntryIds` through the same two-step confirmation; it never deletes
  automatically. Under an active search the banner says the warning covers the whole trash, and
  the suggested purge is hidden until the search is cleared.
- Sessions tab: a `按规则选择` (cleanup wizard) action opens an inline wizard — age/archived/size/
  workspace/origin/sort filters, a debounced `candidates` preview with match count, known bytes,
  truncation note and a "review at most 64" cap — then continues through the ordinary review flow;
  the wizard itself never deletes and the review dialog remains the only confirmation. Opening it
  seeds the workspace filter from the current Sessions workspace filter (except `未分组`) and the
  archive filter from the active/archived Session filter; rule changes preserve the seeded
  workspace. A note states that only the rules below apply to the preview and that the list search
  and `未分组` filter do not.
- Settings tab: `settings.get` form (permanent-deletion toggle, trash retention days/capacity,
  audit toggle/rotation, scan budgets, read-only trash root), client-side bound checks, changed-only
  patch on save, a Save button disabled only while the raw form matches the saved values (an invalid
  numeric draft counts as dirty and keeps Save available to show validation errors; a background
  load only replaces a clean form), starting a save invalidating any in-flight `settings-load`
  (load and save use separate request families, so an older load response can never overwrite the
  saved values), inline `persisted:false`/`persistError`
  and per-field `details.field` errors, reset
  to defaults; save warnings are localized by their `code` (e.g. `warn.EXISTING_DATA_STAYS` with the
  localized field label) and fall back to the Host message only for an unknown code; plus a **recent deletions** list from `inventory.audit.recent` and a last-start line
  from `inventory.audit.lastStartup`. A one-time page notice shows the last start-up result when it is
  within 24 h and not yet acknowledged (localStorage, guarded).
- The deferred notice also lists `retained` (skipped/failed) entries with status/code/reason and
  two-step `重新安排` (`deferred.requeue`) / `不再重试（移出队列）` (`deferred.cancel`) actions,
  and its collapsed head
  reports the retained count.
- The audit view warns when the running log stopped recording (`audit.health.healthy === false`,
  showing the last error), separately warns when rotation failed (`lastRotationError`; appends continue
  and the file may exceed its ceiling), and each recent record shows its bounded detail when present
  (`items`: `n 项 · m 失败`; `entries`: purge count). The deferred last-start summary shows a
  `persistenceError` line when the queue could not record a run whose deletion already happened.
- The page remembers its view across sheet re-mounts and reloads: active tab, session sort/archive/
  workspace filters and the `显示更多` limit live in one plugin-owned `localStorage` key
  (`dsh-cleanup.pagePrefs`); an invalid or hand-edited value falls back to the defaults, a
  workspace filter naming a workspace this profile no longer has falls back to "all workspaces", and
  the selection, list search, workspace search/sort, and settings draft are never persisted. A
  restored Trash/Settings tab loads its own
  data even when the inventory request failed, so it renders that tab's error instead of an endless
  skeleton.
- Empty/loading/error states for each tab; errors show the localized reason and a `重试`.
- Footer note: the recovery window is not time-limited — trash is manual — and permanent deletion
  cannot be undone.

**Usage (0.6.0).** The Sessions tab gains an opt-in `用量` toggle (a plugin-owned `localStorage`
key, default off) and, while it is on and `inventory.capabilities.usage` is true, two per-row
columns: total tokens (compact, `12.3k`) and cache-hit rate (`87%`), a `按用量排序` option, and the
family total for a row that has descendants (`own/family` — a parent row counts only the requests it
made itself, never its children's). Usage comes from `/api/cleanup.usage` in chunks of at most 200
ids, merged into a page-level map and discarded for a Session whose observed usage signature changed
(`eventCount` when the inventory reports one, otherwise `sizeBytes` — a real JSONL inventory row
carries only the size).
A Host that answers `available: false` hides the columns and says why; it never blocks the list. A
row whose usage is not known yet renders a muted `—`, never a zero. Both metrics carry a visually
hidden label prefix (`令牌` / `缓存命中` from the locale dictionary, with the full numbers in the
hover title) rather than an `aria-label` on a role-less span, and a `按用量排序` selection falls back
to newest-first when usage becomes unavailable.

**Open (0.6.0).** While `inventory.capabilities.openPath` is true, Workspaces rows, Sessions rows,
Trash entries, and the review dialog's summary carry a `打开文件夹` control, and the Trash tab header
carries `打开缓存目录`. All of them call `/api/cleanup.open` with a kind and an id — never a path —
and report `OPEN_FAILED`/`OPEN_UNAVAILABLE` through the ordinary error text. Each control's
accessible name names its target (`打开「proj」所在文件夹`); the dialog summary control exists only
for a **single-target** review (a multi-target summary names no one folder) and uses the target's
display title, never the raw workspace path. The dialog's capability snapshot is filled by one
best-effort inventory probe at plugin activation, so a context-menu review shows the control without
the user opening Settings first.

Data: `inventory` on mount (and after every mutation), `measure` on demand from the page,
`trashList` for the trash tab. The review dialog never measures separately: its plan already carries
the per-item sizes computed at plan time, so the numbers it shows are exactly the numbers the Host
will act on. Keep one module-level store per mounted page; no
polling. Re-render from the store with `useSyncExternalStore`.

## 11. Styling and capability rules

- Only design tokens from the Theme inspection may carry color: `--dsw-alias-bg-base`,
  `--dsw-alias-bg-layer-1`, `--dsw-alias-bg-layer-2`, `--dsw-alias-bg-overlay`,
  `--dsw-alias-border-l1`, `--dsw-alias-border-l2`, `--dsw-alias-brand-primary`,
  `--dsw-alias-label-primary`, `--dsw-alias-label-secondary`,
  `--dsw-alias-state-error-primary`, `--dsw-alias-state-warn-primary`,
  `--dsw-alias-state-success-primary`, `--dsw-alias-state-idle-primary`,
  `--dsw-specific-sidebar-fill`. Literal colors only for artwork (the icon glyph).
- Inline styles are acceptable; a single injected `<style>` keyed by the package name is better
  for hover/focus states. Rename every class with a `dsh-cleanup-` prefix. Remove the style tag
  when the plugin unloads.
- No `@deepseek-ai/*` require, no `document.body` appends outside the overlay root, no
  `alert`/`confirm`/`prompt`. The only host-DOM reads are the documented old-Host sidebar fallback
  (§7 item 6: the header action cluster and group rows); the DSH 0.4 path uses the official slot.
- **Semantic colours are markers, not body text.** Warning/success/error body copy uses
  `--dsw-alias-label-primary`; `state-warn`/`state-success`/`state-error` colour the icon, marker or
  border. `.dsh-cleanup-btn-danger` is an outline with no tinted fill at rest; the permanent
  confirmation uses a solid dangerous button whose background deepens the error token (mixed with
  black) and whose text is `--dsw-alias-label-on-color`, so both themes clear the contrast target.
  A warning summary chip keeps its own primary text and red inline-start border even when it is also
  a generic inline action (the selector must outrank the inline-action rule). The dialog is its own
  `container: cleanup / inline-size` root and shares the page's 32/40 px hit-target sizes for its
  buttons, selects and inputs; a long path row is a flex row whose path ellipsizes while
  **Open folder** stays `flex: none`.
- Every visible string goes through `t(...)`; no hard-coded Chinese or English in components.
- Keyboard focus is always visible: one `:focus-visible` rule (2 px outline in
  `--dsw-alias-brand-primary`, 1 px offset) covers tabs, inline row actions, tree/ride-along toggles
  and the open-folder controls, and row/setting labels expose `:focus-within` where the visible
  control is an inner input. `@media (prefers-reduced-motion: reduce)` disables the spinner and
  skeleton animations; no other motion is load-bearing.
- DSH ships **eight built-in UI languages** (`zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, `pt`): its
  locale plugin registers the six non-Chinese/English languages itself. This client plugin
  translates its visible strings into **zh and en only**; the other six built-in languages fall back
  through the locale chain to English for this plugin's pages. `EXTRA_LOCALE_DICTIONARIES` is the
  extension point for adding a language without touching the registration code. Plugin-manager
  metadata (`locale/*.json`) still ships all eight display languages. Its `meta.detail` link points
  to `docs/DETAIL.md` for `zh` and to `docs/DETAIL.en.md` for every other language; there are only
  the English and Chinese detail documents.
  Both `zh` and `en` dictionaries must have identical key sets (and identical `{param}` sets).
  `locale/ui/en.json` and `locale/ui/zh.json` are generated mirrors of those inline dictionaries
  (same keys and `{param}` sets); regenerate them with `npm run sync-locale`, and `npm run check`
  fails on drift.
  Count-bearing copy selects `_one`/`_other` variants through `Intl.PluralRules`; Chinese stores the
  same single form for both, English must not print "1 items".
- Sizes formatted with `Intl.NumberFormat` + KB/MB/GB thresholds; times with the browser locale.

## 12. Verification the owner of each half runs before reporting

- `node --check <file>` for every JS file.
- `node -e "JSON.parse(require('node:fs').readFileSync('package.json','utf8'))"` and the locale files.
- Contract: `npm run check` must pass — it compares the SPEC route list with the implemented route
  table, the codes the engine can emit with the SPEC vocabulary and the client dictionary, and the
  zh/en dictionary shapes. Treat a failure as a real drift, not a warning.
- Host: `npm test` — it runs `scripts/run-tests.mjs`, which expands `test/**/*.test.mjs` itself and
  spawns `node --test` with explicit paths, so the command works on every supported Node version
  (Node 20 does not expand a quoted test glob). Run it before reporting; a bare positional directory
  is not expanded by this Node build.
- Packaging: `npm pack --dry-run` must include every shipped module and document; the contract check
  also expands the `files` globs and fails when a shipped path disappears.
- Client: `test/client.test.mjs` loads `client.js` through a fake `window.__ModuleLoader__` and a
  React shim and drives the exported component/store API. Add a case for every surface you add; keep
  the existing suite green. Prove the module still returns `{inject, apply}`, and that registration
  ids and slot names match §7 exactly (grep them).
- Usage/open: the Host tests must cover an unusable `sessionQuery`/`storageDomain` (capability false,
  `available: false`, `cacheDropped: false`) and a hostile caller (path-shaped id, unknown kind,
  over-limit id list).
- Report what you could not verify (no browser control in this environment).

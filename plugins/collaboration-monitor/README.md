# Collaboration monitor / 协作监控

The DSH right sidebar shows public collaboration tasks and replies. The panel is read-only and limited to the authenticated owner. It has no actions for sending, cancelling, authorizing or retrying tasks.

## Building and loading the client

The [Agent Collaboration client](../agent-collaboration/client.js) bundles both the monitor and desktop pairing panels. Edit the Host adapter in `client-entry.js` or the shared presentation, history and styles under [collab-monitor-ui](../../integrations/collab-monitor-ui/). Run these commands at the repository root after changing either source.

```text
node scripts/build-monitor-client.mjs
node scripts/build-monitor-client.mjs --check
```

The first command builds `plugins/agent-collaboration/client.js` and `integrations/collab-monitor-ui/template.html` in the repository. The second compares both files with fresh in-memory builds. Both run offline using Node's built-in modules. The generated lazy factory gets React from DSH. A React effect mounts the shared DOM interface and stylesheet inside a shadow root and forwards locale and visibility changes. DSH supplies five owner RPC reads. The MCP document has its own transport and never supplies credentials to this client.

Building does not install, enable, reload or restart anything. An already open sidebar can continue using previously loaded code. Verify a new build in the client only after an authorized plugin or application reload. Installation and visual acceptance are separate steps. The Host starts its own read-only worker on the first authorized read. A new worker imports the shared core and composite reader afresh. Keep the repository layout intact when using a local-directory installation so these modules are available.

Validated API target: DSH **0.3.0-rc.5**, installed Electron **44.11.5**. The manifest deliberately declares no `engines.dsh` hard gate, so a different installed version still loads and backward compatibility is preferred; a genuinely incompatible API surfaces as a concrete load or read error to report for repair.

## Open and read

Select a DSH session, expand the right sidebar, open the guide (`+`) and choose **Collaboration / 协作**. The directory follows the session’s working folder and groups its latest 100 outgoing ACP turns by channel and direction. It uses the same folder as the DSH project row. While the working directory projection is unavailable, the sidebar uses the session’s creation directory or the workspace that lists that session. Switching sessions or changing the working folder updates the monitor.

Select a turn to inspect its activity and result. Chat shows up to eight turns initially, with earlier turns available on demand. For new monitored DSH sends, the model and reasoning effort come from the calling request’s resolved configuration, including any effort DSH recorded from the adapter. If no request header exists, the plugin reads the calling agent’s selection. It never fills a missing effort from another selection or changes older records. The worker checks the recorded source, transport and destination before pagination and on every detail read. Incoming desktop jobs and tasks between other agents are outside this scope. Session names never determine the source.

- Use **并排** to compare tasks as space allows, **总览** to search and select from the directory, and **专注** to read one conversation. Requests appear on the right and replies on the left. Activity uses a separate view. Narrow panels show a single column.
- The DSH adapter tracks tab visibility and cancellation. The shared interface also watches document visibility. Hiding the panel aborts automatic history reads. Unmounting disposes the UI, listeners, timers and outstanding reads. These actions leave all backend tasks running as before.
- The adapter reads the sidebar's computed CSS `color-scheme` at mount and when document root attributes change. If it cannot identify a single light or dark scheme, the default follows the system preference. Layout settings allow an explicit theme for the panel.
- Conversation and activity use separate cursors. The owner endpoint `conversation` returns up to 50 public message fragments and scans up to 10,000 raw events or 50 internal pages within a time budget. Tool events advance `nextSeq`. The optional `tools` array carries the last 500 public tool observations from the same scan for the latest activity indicator. It excludes tool output and resets with the message snapshot. Chat does not poll the activity endpoint. An empty page with `scanLimited` and `hasMore` means more history may be available. Activity reads `events` in pages of 50.
- Conversation retains up to 10,000 fragments or 16 MiB of UTF-16 text. The activity window retains up to 500 events. UI limits, saved snapshot retention and missing source events have separate meanings. A changed snapshot version starts a new read from zero unless the server already returned a reset page.
- Message previews use up to 8,192 UTF-16 units. Expanding a retained message reads up to 32,768 units per page with a display cap of 16,777,216 units. A producer's truncation marker is independent of the preview and display limits.
- Switching between raw and formatted text preserves loaded message and result pages. Each visible task has an independent history request. In the overview, pausing or reading earlier messages holds the displayed task even if it leaves the current status filter.
- The independent final reply uses `result` in pages of up to 32,768 units with a 16 MiB display cap. Only available completed public answers qualify. The client keeps this evidence separate from the conversation.
- A status of `unknown` may reflect incomplete observation. Reading history never modifies the journal. Activity is recorded telemetry and cannot by itself verify that a test passed or a file was changed.

## Observation details (read-only)

**Workspace checks / 工作区检查** groups the loaded list by exact directory and executor, using the greatest valid `observationDetails.workspaceHealth.checkedAt` for each pair, not the task's creation or update time. This is history, not a global or live health query. Select a group to open the contributing task. Undated checks remain visible on individual tasks. Missing evidence (including metadata-only records) does not prove health, failure or prompt submission. **Check failures / 检查故障** filters individual permission-blocked and runtime-error snapshots; an external executor without a trusted command probe is not a failure. Repair and recheck guidance is text only. Refresh never probes, repairs or resends.

`list` jobs and `events` / `conversation` pages may carry bounded `observationDetails`:
`{schemaVersion:1,sourceGap,reasons:[{code,droppedEvents,deliveryUncertain}],reasonUnknown,final:{availability,sourceTruncated,characters},snapshotRetention}`.
It is derived from the core's **already-read** validated snapshot; no result request or 50-page history scan is added to each poll. Reasons are allowlisted codes (at most eight), counts are reported nonnegative safe integers or `null`, and the same result/event gap is deduplicated rather than adding repeated warning counts. Raw warning prose, private metadata and result text are not included. Gap-event previews also omit raw warning prose.

Both monitor clients explain known causes/counts (for example `EVENT_SINK_OVERFLOW`, 482 reported dropped events) and uncertainty. Unknown legacy reasons explicitly say **reason not recorded**, not task failure. The original sticky gap remains; this feature does not recover or rewrite old history. Snapshot retention and consumer display limits remain separate notices.

**Final reply independently saved** requires an actual persisted result with nonempty public `answer`, not a completed-state label or joined conversation events. Only that authoritative result permits **source not marked truncated**; unavailable result reads return `sourceTruncated:null`. Saved-but-truncated results explicitly say so; absence of a marker is not a promise of semantic completeness. Character counts are UTF-16 code units.

The fresh read worker must be recycled through the approved monitor plugin lifecycle before loading changed core/helper modules. This change itself performs no plugin reload, server restart, browser action or journal mutation; fresh process tests are not proof of live UI deployment.

## Host boundary

Root precedence: plugin `config.root` → Host environment `DSH_COLLAB_ROOT` → `~/.acpx/collaboration-v1` computed by Host `homedir()`. The selected value must be a nonempty absolute operator-owned local path; every other config key is rejected. The environment option matches the worker/MCP source-root convention. The Client never supplies a root, filename or executable. Missing root displays no jobs and creates no directory.

The worker uses a single read-only collaboration reader scoped to DSH outbound jobs. Neither `createCollaborationService`, `execute`, recovery, lock creation, repair, append nor writes are used by this bundle. A damaged local journal is counted as unavailable without suppressing healthy jobs; exact status/events and execution-admission checks remain strict. Reloading this monitor only recycles its reader, not executors or desktop grants. Worker disconnect/timeout fails closed for that lifecycle; ordinary page retry does not spawn a replacement. Reload the monitor plugin to restore its read channel after inspecting the read failure; this does not resend a task.

Transport uses five public `ctx.connection.fetch.register` exact buffered POST routes under `/api/collaboration-monitor/{list,events,conversation,text,result}`. Client uses the verified `ctx.connection.rpc.call('/api', 'collaboration-monitor/list', payload, signal)` envelope. It shares the existing authenticated Host carrier, Host/Origin checks and request-body cap; no listener is started. Exact Fetch dispatch rejects non-owner principals with 403 **before invoking the route**. The callback receives a `Request`, not a Peer; its internal trusted owner adapter is never supplied from the wire. Strict RPC-envelope checks, exact method matching and a 4096-byte monitor body cap apply. The business handler independently checks owner for direct calls. This is **not a capability-limited external client grant**, not app-only MCP, and must not be forwarded to Antigravity.

The initial `connection.rpc.handle` attempt failed activation on this installation (`cannot get property "webServer" without inject`). This was reproduced using actual installed Cordis + HostConnectionService instances: Cordis's service shadow resolves service-body dependencies against the provider definition site, where Connection injects only credentials. Adding webServer to the consumer cannot fix that upstream path. The supported exact Fetch registry avoids it without changing ASAR, service internals or injection checks. A separate actual-installed-runtime fixture activated the revised monitor, parsed its 200 response with the shipped `serverResponseSchema`, and verified non-owner 403. Live profile/browser activation remains the integrator's responsibility.

Strict endpoints (unknown keys rejected):

| Endpoint | Arguments | Result |
|---|---|---|
| `list` | `limit?` integer 1–100, `offset?` integer 0–10000, `cwd?` absolute project path | Public job fields, `hasMore`. Project matching precedes pagination. |
| `events` | `jobId`, `afterSeq?` integer ≥0, `limit?` integer 1–50 | Public event whitelist, previews, cursor, gap |
| `conversation` | `jobId`, `afterSeq?` integer ≥0, `limit?` integer 1–50 | Public `message.*` events, optional bounded `tools` for chat, raw `nextSeq` / `hasMore`, `scanned`, `scanLimited`, reset/gap/version metadata |
| `result` | `jobId`, `offset?`, `limit?` integer 1–32768 | `jobId`, `state`, `available`, public `text`, `nextOffset`, `hasMore`, `sourceTruncated`. Only completed native public answers are available |
| `text` | `jobId`, `seq`, `offset?`, `limit?` integer 1–32768 | Retained public text page, cursor, source-truncation marker |

The optional `cwd` only filters recorded project paths. It cannot select a storage root, cause a filesystem read at that path or extend the caller’s access. The sender projection keeps only public model and reasoning effort identifiers. It excludes provider routes, absolute paths and other request settings.

UUID job IDs are strictly validated; no arbitrary path traversal. Unknown event types and private visibility fail closed. Shared core validates journals; Host additionally selects known public fields. Errors return stable codes and generated messages, never raw exceptions or stack paths. The source root must be trusted/operator-owned; this is not a hostile same-directory writer or comprehensive secret-redaction boundary. Core still scans journals linearly: unsuitable for unbounded stores, and a timed-out Client read does not interrupt a filesystem read already underway.

### Why not commands or guessed Remote

Installed `dsh-commands` documents that `execute()` appends `command/run` and `command/done` to a session. Polling through it would violate this task's read-only boundary. Typert Remote uses generated `/remote` descriptors and explicit mount contributions; `dsh-api-remotes` is a fixed build-time selection, not arbitrary discovery. This plugin uses the Connection exact-Fetch registry carrying RPC envelopes.

### Installed-source evidence

Read through ASAR-aware Host read, rooted at the running installation's `DSH_INSTALL_DIR` (not native glob):

- `@deepseek-ai/dsh-client-ui-sidebar-right/README.md` lines 83–88, 110–121; `src/client/tab-registry.ts` and `src/client/index.ts`: `sidebarRightTabs.register`, guide, slot key by definition id, injected `useTabInfo`, tab visibility and ownership.
- `@deepseek-ai/dsh-client-ui-session-panel/src/client/ProjectRow.tsx` shows the session folder using `useProjection('workingDirectory')`, `useSessions` and `useWorkspaces`. The right sidebar tab receives these standard session and global hooks.
- `@deepseek-ai/dsh-agent-loop/src/agent.ts` records the resolved request in `session.requestHeader().config`. The next choice in `@deepseek-ai/dsh-agent/src/model-selection.ts` can differ and omits adapter-default efforts.
- `@deepseek-ai/dsh-client-resources/README.md`: resource protocol lifecycle inspected. A page is sufficient here; no `dsh-resource://` provider is registered, avoiding sidebar pins keeping hidden polling alive.
- `@deepseek-ai/dsh-client-connection/src/rpc.ts` lines 152–175 and 294–309: exact-Fetch route and Client RPC signatures; `src/rpc-host.ts` lines 215–222: owner-only exact dispatch; 234–250: effect-owned registry. `src/rpc-schema.ts` lines 35–47: request/response envelopes. The initial `rpc.handle` implementation at 253–276 exposes the def-site injection failure described above.
- `@deepseek-ai/dsh-typert-protocol/README.md` lines 30–63 and `@deepseek-ai/dsh-api-remotes/README.md` lines 53–78: generated Remote requirement.
- `@deepseek-ai/dsh-client-locale/README.md` and shipped sidebar registration: locale registration/bind and slot `locale`.
- Shipped sidebar CSS: `--dsw-alias-label-secondary` and `--dsw-alias-interactive-bg-hover`; remaining surfaces/text inherit the host rather than inventing tokens. Installed primitive package was not resolvable from the CLI anchor; no primitive runtime import or copied component implementation is used.

## Display resources and license

English/Chinese manager locale exports, license, original transparent 36×36 speech-thread SVG and package runtime exports are supplied. Optional marketing/detail image is deliberately omitted; README describes actual implemented behavior. The related shipped sidebar/subagent/goal/schedule manifests exposed no icon resource to compare; the icon is original restrained stroke geometry, not copied third-party artwork. Rendered icon/theme appearance remains unverified.

## Tests and verification limits

Run from the repository root.

```text
node scripts/build-monitor-client.mjs --check
node --check plugins/agent-collaboration/client.js
node --test plugins/collaboration-monitor/*.test.mjs
node scripts/test.mjs
```

The offline tests use temporary stores and fixture services. They verify the owner boundary, strict requests, public-field projection, read-only storage access, deterministic client build, locale and tab registration, visibility and cleanup, cursor and snapshot handling, text paging and observation evidence. The sidebar lifecycle fixture uses a small hook and DOM test double. It cannot verify actual DSH layout, theme, text selection, plugin activation or end-to-end delivery. Check those separately in an authorized client session.

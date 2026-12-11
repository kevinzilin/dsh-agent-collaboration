# Collaboration monitor / 协作监控

A build-free, owner-only **read-only** DSH right-sidebar bundle. This task does not implement desktop pairing, authorization grants, message submission, cancellation, or an Antigravity-to-DSH bridge.

## Install boundary

The integrating agent installs this **local directory** through Plugin Manager after reviewing it. This implementation task has not installed/enabled anything, changed a profile, modified ASAR, launched a server, or called a real model.

The Host imports the single shared `../../integrations/collab-core/index.mjs` implementation. Keep this checkout and relative layout intact. DSH local-directory installation links the checkout; a standalone npm/tarball copy is **not supported** because it would omit shared core. There are no dependencies, build steps or install scripts; the hand-authored browser artifact follows the shipped lazy `window.__ModuleLoader__.load({ id, factory })` template. An exported `testing` object contains pure controller/fold seams, not a remote API.

Validated API target: DSH **0.2.2-rc.5**, installed Electron **44.7.0**. Manifest pins this DSH version; upgrading needs API re-verification, not a compatibility exemption by default.

## Open and read

With a DSH session selected, expand the right sidebar, open its guide (`+`), and choose **Collaboration / 协作**. The entry is an ordinary page type, not a fake native subagent conversation. It lists the newest 100 jobs across the configured store, explicitly **not filtered by the current DSH session**. Select a job to read public messages and activity. There are no write controls.

- Shared-store visibility is independent of conversation namespaces. Antigravity → Codex tasks can appear here; `agy-` prevents accidental session-name collisions, not viewing. The UI hides that prefix in the friendly title and shows a namespace hint, with the exact stored session in details. It does not assert authenticated initiator identity from a prefix or treat every other task as DSH-originated.
- Message/activity/stored-update timestamps use the browser's local timezone, full date and 24-hour seconds. The view names the timezone and retains original timestamps in time metadata; absent/invalid timestamps remain unknown, never epoch time. Stored history is unchanged.
- Polls after each completed read: 1 s while any listed job is pending, otherwise 3.5 s. This is near-real-time polling, **not a Remote push stream**, and no measured latency claim is made.
- Tab/document hidden: stops polling and aborts in-flight reads. Re-show continues from the job-local cursor. Unmount/unload releases timers and route/tab/locale registrations. Closing the view does not cancel backend tasks.
- Events are read in 50-row pages and de-duplicated by sequence. Up to 500 loaded events are retained in memory. Older rows are explicitly marked unavailable in the current window; **Read history from beginning** allows replay. Page button reads additional retained history; polling also advances one page per interval.
- Host previews cap message text at 8192 characters. **Read full retained message** reads chunks of up to 32768 characters without HTML interpretation. Producer truncation and journal gaps are separately visible. A final answer replaces provisional assistant deltas, not the requester message.
- User scrolling upward disables following; the explicit follow button restores it without focus stealing. One atomic status region announces connection/loading/state, not message tokens. Controls use searchable task cards, native buttons and an explicit conversation/activity switch; there is no native select popup. IDs and paths have expandable details. Host theme tokens supply light/dark styles.
- Pause updates stops reads and aborts in-flight requests through the existing visibility gate. It does not pause or cancel the underlying task; resume updates before using manual read controls. Task filtering never changes the stored jobs.
- State comes from the read-only core projection. Core may conservatively show `unknown` plus `storedState`/`observationNote` for a dead owner or incomplete tail; this **does not rewrite the journal**. Other pending labels remain observations, not a process-liveness guarantee.
- Activity is schema-limited telemetry, not independently verified tests/files/audit evidence. Legacy trace files are not imported or presented as historical dialogue.

## Host boundary

Root precedence: plugin `config.root` → Host environment `DSH_COLLAB_ROOT` → `~/.acpx/collaboration-v1` computed by Host `homedir()`. The selected value must be a nonempty absolute operator-owned local path; every other config key is rejected. The environment option matches the worker/MCP source-root convention. The Client never supplies a root, filename or executable. Missing root displays no jobs and creates no directory.

The only dependency instantiated is `createCollaborationReader({root})`. Neither `createCollaborationService`, `execute`, recovery, lock creation, repair, append nor writes are used by this bundle.

Transport uses three public `ctx.connection.fetch.register` exact buffered POST routes under `/api/collaboration-monitor/{list,events,text}`. Client uses the verified `ctx.connection.rpc.call('/api', 'collaboration-monitor/list', payload, signal)` envelope. It shares the existing authenticated Host carrier, Host/Origin checks and request-body cap; no listener is started. Exact Fetch dispatch rejects non-owner principals with 403 **before invoking the route**. The callback receives a `Request`, not a Peer; its internal trusted owner adapter is never supplied from the wire. Strict RPC-envelope checks, exact method matching and a 4096-byte monitor body cap apply. The business handler independently checks owner for direct calls. This is **not a capability-limited external client grant**, not app-only MCP, and must not be forwarded to Antigravity.

The initial `connection.rpc.handle` attempt failed activation on this installation (`cannot get property "webServer" without inject`). This was reproduced using actual installed Cordis + HostConnectionService instances: Cordis's service shadow resolves service-body dependencies against the provider definition site, where Connection injects only credentials. Adding webServer to the consumer cannot fix that upstream path. The supported exact Fetch registry avoids it without changing ASAR, service internals or injection checks. A separate actual-installed-runtime fixture activated the revised monitor, parsed its 200 response with the shipped `serverResponseSchema`, and verified non-owner 403. Live profile/browser activation remains the integrator's responsibility.

Strict endpoints (unknown keys rejected):

| Endpoint | Arguments | Result |
|---|---|---|
| `list` | `limit?` integer 1–100 | Public job fields, `hasMore` |
| `events` | `jobId`, `afterSeq?` integer ≥0, `limit?` integer 1–50 | Public event whitelist, previews, cursor, gap |
| `text` | `jobId`, `seq`, `offset?`, `limit?` integer 1–32768 | Retained public text page, cursor, source-truncation marker |

UUID job IDs are strictly validated; no arbitrary path traversal. Unknown event types and private visibility fail closed. Shared core validates journals; Host additionally selects known public fields. Errors return stable codes and generated messages, never raw exceptions or stack paths. The source root must be trusted/operator-owned; this is not a hostile same-directory writer or comprehensive secret-redaction boundary. Core still scans journals linearly: unsuitable for unbounded stores, and a timed-out Client read does not interrupt a filesystem read already underway.

### Why not commands or guessed Remote

Installed `dsh-commands` documents that `execute()` appends `command/run` and `command/done` to a session. Polling through it would violate this task's read-only boundary. Typert Remote uses generated `/remote` descriptors and explicit mount contributions; `dsh-api-remotes` is a fixed build-time selection, not arbitrary discovery. This build-free bundle does **not** fake decorators/generated schemas or register a guessed `ctx.remote` service. The parent approved the verified Connection exact-Fetch registry carrying RPC envelopes as the build-free alternative.

### Installed-source evidence

Read through ASAR-aware Host read, rooted at the running installation's `DSH_INSTALL_DIR` (not native glob):

- `@deepseek-ai/dsh-client-ui-sidebar-right/README.md` lines 83–88, 110–121; `src/client/tab-registry.ts` and `src/client/index.ts`: `sidebarRightTabs.register`, guide, slot key by definition id, injected `useTabInfo`, tab visibility and ownership.
- `@deepseek-ai/dsh-client-resources/README.md`: resource protocol lifecycle inspected. A page is sufficient here; no `dsh-resource://` provider is registered, avoiding sidebar pins keeping hidden polling alive.
- `@deepseek-ai/dsh-client-connection/src/rpc.ts` lines 152–175 and 294–309: exact-Fetch route and Client RPC signatures; `src/rpc-host.ts` lines 215–222: owner-only exact dispatch; 234–250: effect-owned registry. `src/rpc-schema.ts` lines 35–47: request/response envelopes. The initial `rpc.handle` implementation at 253–276 exposes the def-site injection failure described above.
- `@deepseek-ai/dsh-typert-protocol/README.md` lines 30–63 and `@deepseek-ai/dsh-api-remotes/README.md` lines 53–78: generated Remote requirement.
- `@deepseek-ai/dsh-client-locale/README.md` and shipped sidebar registration: locale registration/bind and slot `locale`.
- Shipped sidebar CSS: `--dsw-alias-label-secondary` and `--dsw-alias-interactive-bg-hover`; remaining surfaces/text inherit the host rather than inventing tokens. Installed primitive package was not resolvable from the CLI anchor; no primitive runtime import or copied component implementation is used.

## Display resources and license

English/Chinese manager locale exports, license, original transparent 36×36 speech-thread SVG and package runtime exports are supplied. Optional marketing/detail image is deliberately omitted; README describes actual implemented behavior. The related shipped sidebar/subagent/goal/schedule manifests exposed no icon resource to compare; the icon is original restrained stroke geometry, not copied third-party artwork. Rendered icon/theme appearance remains unverified.

## Tests and verification limits

Run from workspace root:

```text
node --check plugins/collaboration-monitor/client.js
node --check plugins/collaboration-monitor/index.js
node --test plugins/collaboration-monitor/monitor.test.mjs
```

Tests use mock Connection/slot/locale services, pure controller/fold functions and fresh temporary journals; no React/DOM renderer, browser, user store, model, profile or network. They cover owner denial, strict arguments and endpoint allowlist, preview/full-text paging, public-field filtering, missing-root no-mkdir, byte-identical partial-tail reads, disposal, lazy registration, locales, cursor resume/hidden pause, and final/provisional replacement. They do not prove actual browser display or install success.

A self-review (delegation depth exhausted) checked discoverability, reading flow, loading/error/gap states, keyboard controls, localized copy and conservative stale-state wording. Browser control and live inspection are unavailable. The integrating agent must still install, verify activation at the existing DSH URL, test guide/open/close/session switch/hidden resume and long history, inspect console for slot crashes, and check light/dark themes plus both locales. No screenshot, visual approval, native sidebar acceptance or end-to-end real-model result is claimed.

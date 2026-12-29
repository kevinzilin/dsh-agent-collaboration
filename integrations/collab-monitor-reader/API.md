# Authorized composite monitor reader

All factories are synchronous, all reader methods async. Node built-ins only; no model, MCP, pairing discovery, or native-log access. Explicit absolute operator-owned roots required. This is not a hostile local-user filesystem isolation boundary: protect roots/ancestors with OS ACLs.

```js
import { createCollaborationReader } from '../collab-core/index.mjs';
import { createDesktopOwnerReader, createDesktopRouteRegistry,
  createDesktopExternalReader, createCompositeReader } from './index.mjs';
const local = createCollaborationReader({ root: collaborationRoot });
// Owner-only Host routes. No external access to this instance.
const owner = createCompositeReader({ local,
  desktop: createDesktopOwnerReader({ root: desktopJobsRoot }) });
// External MCP uses only already registered exact routes, never owner files.
const registry = createDesktopRouteRegistry({ root: routesRoot, client: desktopClient });
await registry.register({ pairingId, childHandle, jobId });
const external = createCompositeReader({ local,
  desktop: createDesktopExternalReader({ registry, client: desktopClient }) });
```

`desktopClient(action,args)` must be the original authorization-enforcing desktop client. Register only after explicit authorized send/status recovery. Registration calls status itself and validates exact job/grant/host/session/client. Optional childHandle is preserved. Non-secret route records contain only schemaVersion/pairingId/childHandle/binding. Bearer, endpoint, public body and job payload hash are never stored. Atomic no-replace publishing refuses rebinding, including concurrent registrars. Registry reads scan only its own route records, never pairing files. Expired/revoked routes are retained but authorize nothing.

External `list/status/events` revalidate the exact original pair/child on **every** access using fresh status. Events additionally go through the original client events action; no fallback to local owner files or cached job contents. Unauthorized/unavailable entries are omitted from list and contribute only a numeric unavailableCount (no identifiers/titles/bodies). Returning to an active authorization requires the original authorization to remain valid, not a reader granting anything.

Owner reader validates the entire schema-version-1 desktop JSON, up to 4 MiB/2000 events and 200 jobs. Strict fields reject raw/private extras, invalid seq/attribution/status/path. Root and file symlinks/junction aliases, non-files and oversized files are rejected; fd reads are bounded and file identity checked. It performs no mkdir, lock, recovery or writes, including old unknown/running records. Pending owner records include storedState/observationNote because this reader cannot prove the desktop writer is live. Only a supplied operator-owned desktop root is scanned, not arbitrary native chats.

## Public API

- `list({limit=50,offset=0}={})`: `{jobs,hasMore,partial,unavailableCount}`. Limit 1..500, offset 0..10000, stable newest-created/jobId ordering within each read. Composite deduplicates jobId, merges bounded pages; offset pagination is live, not a historical snapshot. Source failure is partial/unavailable, not a false empty-success. A count can include unavailable source roots as well as entries.
- Composite `list({projectsOnly:true})` forwards the on-demand project picker query to the local reader alone and returns `{projects:string[],partial?:boolean}`. It skips desktop discovery and returns only distinct authorized ACP project paths across all job pages.
- `status(jobId)`: public job. Desktop fields include schemaVersion/jobId/requestId/backend=dsh/transport=desktop-bridge/session/cwd/state/version/createdAt/updatedAt/observationGap. The owner view derives `sourceBackend` from exact desktop `clientId` (`antigravity` or `codex`); native jobs retain their trusted caller metadata. Unknown sources remain absent. No grant/hash/host/attribution/cursor or invented channelId. The external route registry remains Antigravity-only.
- `events({jobId,afterSeq=0,limit=100})`: `{jobId,events,nextSeq,hasMore,reset,snapshotVersion,gap,observationGap}` for desktop. Limit 1..500, external page may cap to 200 (hasMore is authoritative). Each event has schemaVersion/jobId/requestId/seq/occurredAt/kind/actor/visibility/public payload, plus messageId/toolCallId from the stored event id. Native readers retain their existing page shape.
- `result(jobId)`: local core/owner desktop only. External deliberately returns UNSUPPORTED_READ; use original authorized result tool if needed.

Native `status`, `list` and `events` preserve the [core failure diagnostics](../collab-core/API.md#public-failure-diagnostics) in `observationDetails`. An explicit error can explain an `unknown` outcome without resolving it. Desktop snapshots expose only the bridge's verified `EMPTY_RESPONSE` code. Neither reader infers a cause from activity text or loads an independent result to populate the list.

Native `job-UUID` and desktop `djob-UUID` route only to their explicit reader; arbitrary IDs fail before any file access. Same job has same identity across both sides, never a synthetic duplicate card. Desktop `reset` replaces the retained event window and does not itself imply observationGap. Old bridge `gap=gap||reset` is corrected only against a fresh matching authorized snapshot. Desktop stored seq increments across reset; old seq cannot alias a replacement message. Host full text reads an exact seq and returns not-found after its window disappears.

## Verification

`node --test integrations/collab-monitor-reader/reader.test.mjs plugins/collaboration-monitor/index.test.mjs integrations/collab-core/service.test.mjs`

Temporary real-filesystem fixtures cover nonmutation, missing roots, junction rejection, strict schema/size/path bounds, full text paging, owner/external equality, restart routes, revoked/mismatched child bindings, old reset semantics, optional trusted provenance, no origin guessing, unknown states, merge/dedup/pagination. No model calls, user pairing reads or visual UI acceptance are represented by these tests.

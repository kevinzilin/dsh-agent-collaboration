# collab-core v1 — isolated persistent collaboration jobs

Node.js built-ins only. Import `createCollaborationService` from `./index.mjs`. This module does **not** import the ACP runner, connect to a model, use a network, read credentials, choose a default data directory, or change any existing session configuration.

```js
const service = createCollaborationService({
  root: '/explicit/operator-owned/local/path',
  execute: (input, { signal, onEvent, onEvents }) => adapter(input, { signal, onEvent, onEvents }),
  trustedContext: { sourceBackend: 'antigravity', transport: 'acp' }, // optional operator-owned context
});
const job = await service.send({
  backend: 'codex', cwd: '/absolute/project', session: 'agy-example',
  requestId: 'client-stable-request-1', prompt: 'Public task',
  permissions: 'approve-reads', timeout: 180,
});
const page = await service.events({ jobId: job.jobId, afterSeq: 0, limit: 100 });
```

## Methods

Factory is synchronous; all methods are asynchronous. `createCollaborationReader({root})` is also exported for monitor-only consumers: it exposes `status/list/events/result` with the same shapes, but never creates directories, takes a write lock, repairs a tail, changes a state, or executes anything. A missing root lists empty. Incomplete tail sets `events.gap=true` without modifying the file. For a known-dead owner or incomplete tail it projects `observationGap:true`, `storedState` and `observationNote`, and shows a pending job as `unknown` without changing its version or journal. This is a read-only observation, **not active owner reconciliation**; a concurrent append may be seen on the next poll. Pass an absolute `root` explicitly, even in tests. Roots must be local, trusted, operator-owned directories; this is not a multi-tenant authorization boundary. The caller is responsible for ACLs and authentication. No default home/profile path exists.

| Method | Contract |
|---|---|
| `send({backend,cwd,session,requestId,prompt,permissions?,timeout?,executionConfig?})` | Durably records receipt and public prompt, then returns a Job without waiting for execution. Execution is deferred to a later event-loop turn. |
| `withIdleChannel({backend,cwd,session},fn)` | Checks the catalog and reserves one channel in a short transaction. Awaits `fn()` outside the store lock, then releases only after a verified settlement. For short bounded configuration only; never wrap a native prompt. See atomic idle configuration below. |
| `status(jobId)` | Current Job; detects an owner PID known dead and marks pending state `unknown`. |
| `events({jobId,afterSeq=0,limit=100})` | `{events,nextSeq,hasMore,gap}`. Limit 1–500; `nextSeq` is the last returned seq, or input cursor for an empty page. `gap` is a sticky boolean, not a count. |
| `result(jobId)` | `{jobId,state,result:null\|{answer,limitations,warnings?,error?}}`. Pending result is null; never infer success from idle. |
| `list({limit=50,offset=0}={})` | `{jobs,hasMore}`, newest created first; limit 1–500, offset 0–10000. Offset pagination is a live view, not a fixed snapshot. |
| `wait(jobId,timeoutMs=25000)` | `{job,timedOut}`; wait range 0–60000 ms. Timeout does not cancel or resubmit execution. |
| `cancel(jobId,expectedVersion)` | Conditional state transition to `cancelling`; stale version throws `VERSION_CONFLICT`. Terminal jobs are returned unchanged. Cancellation is not confirmation. |
| `close()` | Stops accepting operations; aborts owned pending executions and records `unknown`, not `cancelled`. Does not await an executor that ignores abort; its late output cannot overwrite unknown. Idempotent. |

Job fields: `{schemaVersion:1,jobId,channelId,requestId,backend,cwd,session,state,version,createdAt,updatedAt,observationGap?,sourceBackend?,transport?}`. Internal owner and payload hash never appear in this object. Version is a **state** version, not an event counter. Event collection does not invalidate a cancel version.

Errors are thrown `Error` instances with stable `code` and public `message`. RPC wrappers should serialize only `{code,message}`, never arbitrary stack/details. Public method codes include `INVALID_ROOT`, `INVALID_EXECUTOR`, `INVALID_INPUT`, `INVALID_JOB_ID`, `JOB_NOT_FOUND`, `REQUEST_CONFLICT`, `CHANNEL_BUSY`, `VERSION_CONFLICT`, `STORE_LOCKED`, `STORE_CORRUPT`, `SERVICE_CLOSED`. Execution errors retain only an enumerated code plus a generated message; raw exceptions are never persisted.

### Identity and admission

- Channel is a SHA-256 identity over `[backend,cwd,session]`. **Codex/Antigravity use the runner's resolved absolute cwd spelling** (`path.resolve`, so a trailing `/.` is not a separate channel), with no filesystem existence requirement, realpath lookup or case folding. Legacy raw spellings are checked during matching and replay without rewriting stored jobs. **DSH only** resolves cwd with `realpath`, requires a directory via `stat`, and lowercases the real path on Windows; that canonical value reaches the executor and request hash. No Git-root remapping or silent session recreation. Supported backends: `codex`, `antigravity`, `dsh`. This enum enables storage/dispatch only; an explicit executor must implement the actual backend.
- DSH admission scans all journals, not only the new channel hash: old raw spellings, Windows case variants, symlinks/junctions resolving to the same canonical backend/cwd/session remain one channel. An unreadable/deleted legacy cwd with the same backend/session is conservatively a possible identity match: active/unknown/tail work blocks; a matching requestId whose identity cannot be proven conflicts. A proven distinct existing directory is independent. A unique identical legacy request returns its original record without invoking the executor (the stored cwd spelling reconstructs the old payload hash); multiple possible records or changed payload fail closed. Old records/identifiers/provenance are not migrated. DSH admission does not repair journal tails.
- Optional factory `trustedContext:{sourceBackend,transport}` persists controlled caller provenance on new jobs. Backend values: `codex|antigravity|dsh`; transport: `acp|desktop-bridge`. These fields are rejected in `send` input. Replays retain the original provenance; a different known caller context conflicts, while old unknown records remain unknown. No namespace/session/prompt inference or old-journal migration occurs.
- Request idempotency key is `(channelId,requestId)`. Persisted SHA-256 covers normalized defaults and all accepted payload fields, including prompt. Same key/same hash returns the original job; same key/different hash throws `REQUEST_CONFLICT` even after restart.
- `requestId`: 1–128 letters/digits/underscore/dot/colon/hyphen. Session: runner-compatible 1–64 name. Prompt: nonempty, at most 1 MiB UTF-8. Unknown input fields are rejected.
- `permissions`: `approve-reads` (default) or `deny-all`. Only a trusted DSH activation with `trustedContext:{sourceBackend:'dsh',transport:'acp',metadataOnly:true}` accepts an explicitly authorized `approve-all` Codex/Antigravity send. It uses the same channel and request hash, but keeps no prompt, output text, activity or arbitrary diagnostics in the collaboration log. A replay returns the original job without its answer. This is an approval policy, **not a sandbox**.
- `timeout`: 10–1800 seconds (default 180), passed to executor as a backend deadline. Service `wait` timeout is independent.
- Optional `executionConfig:{model?,reasoningEffort?}` is accepted only for Codex/Antigravity, nonempty object with those exact keys and nonempty 1–256 character strings without control characters. Native IDs remain opaque. DSH instead accepts **only** `executionConfig:{permissionMode:string}` with the strict named-mode syntax `^[a-z][a-z0-9-]{0,63}$`; no model, effort or other keys. Core checks syntax only: the DSH adapter must verify the mode is in its operator-approved allowed snapshot and apply/read back the actual native permission state. Omitting executionConfig remains compatible with v1 DSH input.
- All accepted executionConfig fields are included in the request payload hash (canonical key order); changing or removing configuration on the same request conflicts. Passed only to executor; no unconfirmed configuration is added to public Job. This does not itself configure a backend: executor must hold its session lock while ensuring/configuring/prompting.
- One active job per channel **across cooperating processes using the same root** (canonical/legacy-alias-aware for DSH, exact v1 identity otherwise). A second different request gets `CHANNEL_BUSY`, not queued. Different channels may run concurrently. This does not protect unrelated legacy callers or workspace-wide writes.

### Read-only idle configuration guard

`createCollaborationReader({root}).assertChannelIdle({backend,cwd,session})` scans the **complete** catalog (DSH canonical/legacy-alias-aware; other backends retain exact channel hash), not the newest UI page. Returns `{idle:true,channelId}` or throws `CHANNEL_BUSY` for any active/unknown record, known-dead pending owner, or incomplete matching journal tail (including terminal state with a tail). Does not recover, write, acquire a mutation lock, or clear stale state. Corrupt journals fail closed. This check is **not** an atomic configuration reservation. Trusted source metadata does not split a native channel or bypass its busy state.

### Atomic idle configuration

`service.withIdleChannel({backend,cwd,session}, fn)` checks for an existing control reservation, matching active/unknown jobs and incomplete tails, and publishes a token-owned reservation inside the admission transaction. DSH paths retain their canonical and legacy alias checks. The control RPC runs **outside** the shared store lock. Unrelated channels may continue writing while the control is pending. A new conflicting operation gets `CHANNEL_BUSY`; replay of an identical previously admitted request does not execute it again.

Use only for control operations, never a prompt. The adapter still owns its deadline, permission verification, native identity and lifecycle locks. Release uses another short transaction and verifies the reservation token. Unconfirmed controls, crashes and ambiguous failures leave the reservation for explicit operator reconciliation; a timeout or old PID is not proof of safe release. Read-only status and result queries remain available. The controller and all other processes must use the same store and updated admission logic.

Structured acpx queue disconnect, missing acknowledgement and indeterminate protocol errors are `SESSION_OUTCOME_UNKNOWN`, even inside a generic `RUNTIME` envelope. Never treat an uncertain submission as safe to retry. A confirmed first-turn parameter rejection may instead be explicitly corrected under the empty-thread proof in the runner; its fixed informational warning is not an event gap.

## Executor seam and public events

`execute(input, {signal,onEvent,onEvents})` receives a cloned validated input (original prompt, stable requestId, explicit defaults). Input is not a credential envelope. Prefer `onEvents(array)` for a batch; `onEvent(event)` delegates to the same collector. Both return a durable acknowledgement Promise: all admitted events in that worker are fsynced before it resolves. Adapters should await acknowledgement **only where the producer supports backpressure**. Non-awaited calls share one bounded worker (not an unbounded Promise chain), retaining at most 2048 projected events / 4 MiB including in-flight data. Overflow or persistence failure aborts the owned execution, prevents successful terminal persistence, and marks the outcome unknown; rejected acknowledgements already have an observer so fire-and-forget adapters cannot leak unhandled rejections. Intake closes before the terminal transition; accepted writes drain before terminal persistence, including a write whose external sink acknowledgement timed out. No batch is retried after an uncertain write. Never expose raw session events directly to an MCP or UI.

The persistent ACP shared-send sink prefers `onEvents` and falls back to serial `onEvent`. It coalesces up to 256 events / 256 KiB per callback (a single larger event may occupy a batch), with a hard 16384-event / 8 MiB **burst budget including in-flight items**. This is not just a larger queue: each core batch takes one journal replay, lock, append and fsync rather than doing those per event. An event-loop yield every 64 source events and between batches lets disk/cancel work progress during bursts. A callback which does not settle in 1 s disables later delivery fail-closed; finish has a separate 30 s absolute drain bound, with at most 2 s grace after cancellation (including cancellation arriving mid-drain). Thus progressing backlog is not mislabeled stalled at the old 1 s total finish deadline. `EVENT_SINK_DRAIN_LIMIT` identifies exhausted final-drain budget. Callback rejection/timeout or abandoned in-flight delivery reports `droppedEvents:null`, since delivery may still commit; overflow-only counts known rejected events. These delivery gaps never claim backend cancellation or failure.

**Upstream limitation verified against installed ACPX 0.23.0:** shared runtime `onAcpMessage` synchronously parses and calls `AsyncEventQueue.push`; that queue has an unbounded `items` array and the callback is not awaited by the IPC observer. Awaiting disk inside its async iterator only relocates the backlog upstream. This change therefore does not claim end-to-end bounded memory or sustainable transport backpressure for arbitrarily fast sources. The local sink/core bounds remain enforced and overload is explicit. A truly bounded ACP ingress requires an upstream producer/IPC pause or credit contract, not a hidden unlimited Promise queue.

Supported input shapes only:

1. ACP output: `{type:'text_delta',stream:'output',tag:'agent_message_chunk',text}`.
2. Canonical public assistant message: `{visibility:'public',kind:'message.started'|'message.delta'|'message.completed'|'message.corrected',actor:{role:'assistant'},messageId?,payload:{text}}`.
3. ACP tools: `{type:'tool_call'|'tool_call_update',tag?:'tool_call_update',toolCallId,status?,kind?,exitCode?}`. Native completed/failed statuses map to `tool.completed/failed`; updates identified by type **or tag** map to `tool.updated`, otherwise `tool.started`.
4. Canonical tools: `{visibility:'public',kind:'tool.started'|'tool.updated'|'tool.completed'|'tool.failed',toolCallId,payload:{status?,kind?,exitCode?}}`.

Tool projection accepts a bounded identifier, known status/kind enums, and integer exitCode only. It **does not collect tool title, arguments, command text, input, output, content, rawInput, env or credentials**. Think tools are discarded. This intentionally limited activity stream is not a complete tool/file audit.

Unknown types, ambiguous text origins, thought/reasoning/analysis/private-tagged events are dropped before persistence. Arbitrary fields are never spread into storage. Output text and prompt get best-effort common-token/private-key/Bearer/credential-assignment filtering. This is **not comprehensive redaction/DLP**: arbitrary secrets embedded in allowed natural-language public text cannot be identified reliably. Adapters must only feed already-public text; do not feed private reasoning under a public tag. Raw error details and stacks never enter the journal.

Output envelope:

```json
{
  "schemaVersion": 1,
  "channelId": "ch-...",
  "jobId": "job-...",
  "requestId": "client-stable-request-1",
  "seq": 4,
  "occurredAt": "2026-12-10T12:00:00.000Z",
  "kind": "message.delta",
  "actor": {"backend":"codex", "role":"assistant"},
  "visibility": "public",
  "payload": {"text":"Public reply"}
}
```

`seq` is contiguous **per job**, not per channel; pagination is job-scoped. Client must not pass a cursor from another job. Prompt is `message.completed` with `actor:{backend:'client',role:'user'}`. System emits `request.accepted`, `job.running`, `job.cancelling`, `job.completed/failed/cancelled/unknown`, and `observation.gap`. A recovered unknown may use `job.state` with `payload.state:'unknown'`. Optional `messageId` / `toolCallId` are validated identifiers.

Final `{text}` (or `{answer}`) becomes `result.answer` plus an authoritative assistant `message.completed`; UI should replace accumulated provisional deltas with this answer rather than concatenate both. Final adapter `warnings`/`traceWarning`/`eventWarning` are preserved as bounded public warnings. `eventGap:{code,droppedEvents,deliveryUncertain:true}` is shape-filtered, stored in result, and creates a persistent `observation.gap`; failure-path `error.details.eventWarning/eventGap/traceWarning` receive the same treatment. Adapter `turn_result` and `backendReported:true` are not job completion; only the execute promise establishes a final outcome. Unknown final metadata, traces, credentials, native objects and reasoning are discarded.

Warnings, dynamic limitations and truncation are also surfaced as `observation.gap` events with a safe `reason` and sticky `job.observationGap`, so event-only monitors can display them. The two static generic projection caveats remain in result limitations without flagging every otherwise-successful job as incomplete. Final truncation propagates to `result.truncated` and `message.completed.payload.truncated`.

## Cancellation and outcome

State path: `accepted → running → completed | failed`; `accepted/running → cancelling → cancelled | completed | failed | unknown`. Unknown is terminal for waiting but **does not release channel ownership**. It requires external/operator reconciliation; no reconciliation mutation API is implemented yet.

- `cancel` is a durable compare-and-set. The owning process polls for another process's cancellation every ~50 ms and aborts only that executor's injected signal.
- `cancelled` only follows `{status:'cancelled',cancellationConfirmed:true}` while cancelling, or local confirmation that cancellation happened before executor invocation.
- An executor resolving ordinary `{text}` after a cancel request is `completed`: completion wins the race.
- An AbortError/`ABORTED` rejection is **not** cancellation confirmation; aborted/timeout outcomes become `unknown` and block the channel. Explicit unresolved throws (`EXECUTION_TIMEOUT`, `SESSION_OUTCOME_UNKNOWN`, `CONFIGURATION_OUTCOME_UNKNOWN`, `CLEANUP_TIMEOUT`, `CLEANUP_FAILED`, `TURN_INCOMPLETE`, `DSH_ACP_OUTCOME_UNKNOWN`, `DSH_ACP_TURN_INCOMPLETE`, `DSH_ACP_CONTROL_UNKNOWN`, `DSH_ACP_DISCONNECTED`, `DSH_ACP_CLEANUP_UNKNOWN`) also preserve `unknown` rather than release the channel as failed. Adapters must not claim confirmed cancellation merely because a signal was sent.
- Explicit `{ok:false}`/`{status:'failed'}` is failed unless its nested error has an unresolved code or nonempty cleanupErrors. A thrown error carrying nonempty cleanupErrors also remains unknown regardless of its primary code; only this boolean affects state and raw cleanup details are never persisted. Other explicit non-success statuses (`unknown`, `running`, etc.) remain unknown even with partial text or `ok:true`. Without an explicit status, only a string `text`/`answer` or explicit `ok:true` establishes success; `{text:null}` does not. Public error codes preserve capacity/authentication classifications only when the adapter explicitly provides them; timeout does not imply capacity.
- Closing a browser or abandoning `wait` has no effect. `close()` is service shutdown, not browser disconnect.

## Persistence, crash recovery and limits

Jobs are append-only JSONL journals; each record can contain state plus events plus final result together, avoiding a separate index/result crash window. Initial record is fsynced to a temporary file and renamed into discovery. Every append is fsynced. Index/list are derived from journals; no database dependency.

A short root-wide `transaction.lock` opened with `wx` serializes admission, recovery and append across processes. A job's durable `{host,pid,token}` owner is its active lease: no time-based stealing. A known-dead local PID changes unresolved jobs to `unknown` on reads, without invoking execute. A foreign host/unknown PID is treated conservatively as live. PID reuse can conservatively block recovery, never authorize replay.

**Residual transaction locks are never auto-deleted**, even if the PID looks dead: avoiding lock ABA corruption is more important than automatic progress. After a crash while holding the short lock, reads return `STORE_LOCKED` after 5 s. An operator must verify no writer is active before removing that exact lock. Network/distributed filesystems and hostile same-root writers are unsupported. Unknown jobs are not auto-resubmitted or silently cleared.

An incomplete final JSONL line is truncated under lock on mutation/read-recovery paths, an `observation.gap` is appended, and a pending job becomes unknown. For DSH, even a previously terminal job with a tail becomes `unknown` during recovery (and is projected that way by the read-only reader), so a status/list call cannot silently clear the admission block. Non-DSH recovery retains v1 behavior. DSH send and withIdleChannel themselves do not repair tails. Malformed **complete** records fail closed (`STORE_CORRUPT`). Empty/partial initial journals also fail closed. This is process-crash safety, not a claim of transactional power-loss safety on all filesystems.

Public event text is bounded to 1 MiB per event with `payload.truncated`; final answer is bounded to 16 MiB and reports a limitation. After 20,000 events or a 32 MiB journal threshold (at most one bounded-event overshoot), detailed collection stops with a persistent gap; final result remains separate. No retention expiry, compaction, channel-total quota, token-level retransmission de-duplication, multi-host lock takeover, source-cursor reconciliation, desktop authorization, evidence verification or automatic retry exists in this minimal version. Each **batch** replays/validates its journal and fsyncs once, with up to 256 events / 256 KiB per transaction (one bounded larger event may occupy a batch). Count/byte retention thresholds are checked inside each batch, preserving the at-most-one-event byte overshoot rather than overshooting by a whole batch. Locks are released with a 12 ms cooperative retry window after every batch, including the last batch before acknowledgement: the store polls lock contention every 10 ms, so an immediate-only yield can otherwise let a hot writer starve status/cancel. This is not a cross-process FIFO guarantee. Full journal validation is retained; no stale cache can hide another process's cancellation, tail or corruption. Total replay work is still superlinear for long streams, but no longer one full read/fsync per event. These are logical JSONL record commits, not guaranteed physical all-or-none writes; partial tails and uncertain fsync failures keep the existing fail-closed semantics. Untrusted unbounded event sources must be rate-limited by a producer that supports it. Read boundaries also validate stored shape/identity and reject unknown fields/kinds instead of relaying arbitrary JSON.

## Tests

`node --test integrations/collab-core/*.test.mjs`

`dsh-admission.test.mjs` additionally covers DSH canonical cwd and configuration hashes, legacy raw/case/junction aliases, identical replay and ambiguous collisions, accepted/unknown/tail blocking across the full catalog, missing legacy cwd fail-closed behavior, atomic configuration/send concurrency across service instances, callback failure cleanup, the 5-second `STORE_LOCKED` boundary, no root-wide prompt lock, and unchanged non-DSH exact/nonexistent cwd behavior.

`event-batching.test.mjs` exercises the real `sharedSend` sink → core → fsynced temporary store chain with a callback-push async-iterator producer matching the inspected ACP seam: 10000 mixed public events, 1000/10000 parser bursts, private-event exclusion, exact ordering/contiguous sequences, batch append counts, final ordering after a timed-out durable write, non-awaited overflow and retention limits. This is not a live-model or historical-data replay; historical lost events are neither invented nor modified.

Tests create only fresh OS temporary roots and synthetic subprocesses; no real models, network, user profile or existing traces. Covered: async receipt, durable idempotency/conflict, exact channel isolation, cross-process lease and owner-death recovery, cancel CAS and confirmation/completion race, wait timeout, unknown no-retry, 1000+ public events and pagination, long final body, deny-by-default privacy projection, explicit gap/tail corruption, close/late-result race. These are unit/integration tests of the core, not live ACP or host UI acceptance evidence.

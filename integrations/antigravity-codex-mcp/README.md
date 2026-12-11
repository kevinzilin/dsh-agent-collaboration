# Antigravity collaboration MCP

This local stdio MCP server lets Antigravity call Codex and owner-authorized DSH desktop sessions. The historical registration key `antigravity-codex` is a service identifier, not the current task's executor. Public task views distinguish the calling side (when recorded), executing backend, and transport; no PowerShell or terminal command is needed in chat.

Native DSH ACP is implemented as a separate opt-in route (`delegate_to_dsh` / `dsh_session`), not by the desktop tools. V2 uses the existing DSH installation/configuration with operator-approved workspace rules and permission modes; it no longer requires separate homes or a fixed project list. Each call supplies its actual project cwd and optional permissionMode. Idle changes use a private same-Host native permission extension, not a standard ACP config option; see [setup](<../dsh-acp/SETUP.md>) and [implementation status](<../../docs/native-dsh-acp-implementation-status.md>).

## Everyday use

Users can simply say “使用 Codex 审查当前项目” or “使用 DSH 修改登录功能”. The calling agent manages tool names, session labels and request/job/child handles internally. It reuses the related persistent conversation for follow-ups and chooses a new persistent conversation for genuinely independent work. Persistence is automatic; users need not ask for it or name a session. Busy/unknown/timeouts never justify silently starting a replacement.

Ordinary DSH delegation uses ACP under an explicit operator policy; missing setup is reported without automatic desktop fallback. Only explicitly requested desktop conversations require a human-issued pairing/creation grant. If its reference is missing, request it rather than inventing permission or reading bearer credentials. This is not automatic discovery of every DSH session. The MCP initialize response includes these instructions; reconnect MCP to load them.

Both monitors read the shared local collaboration store, so Antigravity → Codex work can appear in DSH. The `agy-` namespace separates conversation identity, not monitor visibility; it is not an authenticated origin claim.

### Load monitor fixes without invalidating desktop grants

Reconnect this MCP and reopen the monitor to load its updated metadata and HTML. This does not require reloading the DSH desktop bridge. Non-secret desktop routes are now persisted; each monitor read revalidates the original grant. Previously unregistered jobs can be added by explicitly querying `dsh_desktop_status` with their existing pairing/child handle. A successful exact-scope status can register that job for the monitor without sending a prompt, scanning credentials, or inventing a new grant. Expired/revoked grants cannot be recovered this way. The historical registration key may still appear as `antigravity-codex` until the user separately renames their MCP configuration.

The monitor distinguishes recorded source, target backend and transport. Window replacement (`reset`) is not an observation gap. For older desktop bridges that conflate these, the MCP adapter only removes the reset-only warning after a fresh matching job/scope/window status confirms `gap:false`; actual or unverifiable gaps remain visible.

## Persistence policy

`codex_send` is **persistent by default**. If `session` is omitted, the server
uses `default`; the session is scoped by the exact project `cwd`. The first
call creates the record and later calls resume it. The server prefixes labels
with `agy-`, so Antigravity's records do not accidentally share DSH's named
sessions. A different cwd is a different conversation.

`codex_exec` is the explicit one-shot exception and never updates a persistent
conversation.

Model and reasoning effort may change in the same confirmed-idle session even with history. Use `codex_configure` or include configuration with the next delegated job. Busy/unknown sessions are rejected; a healthy owner may need its ~30s TTL to expire because alive alone cannot prove idle. Native strict resume never falls back to creating a replacement. Partial/uncertain configuration is recorded and blocks send. The default approval policy is `approve-reads`, not an OS sandbox; these asynchronous tools do not accept unrestricted approvals.

`delegate_to_codex`/`codex_send` now return a durable job immediately, not a completed answer. Use `collab_wait`/status/events/result; a 180s observation hint is not an execution deadline. Only explicit cancellation or a separately specified execution budget requests termination. MCP process shutdown still interrupts owned execution: there is no independent daemon guarantee. Reconnect only after current work settles or after an explicitly requested cancellation is confirmed.

## Tools

- `delegate_to_codex`: persistent asynchronous delegation; returns the original durable job identity and receipt. Poll the same job, never treat its empty receipt answer as completion.
- `codex_configure`: change model/effort while the original native session and collaboration channel are confirmed idle.
- `delegate_to_dsh` / `dsh_session`: native DSH ACP, opt-in reviewed policy required.
- `codex_send`: compatibility alias for `delegate_to_codex` (persistent send/resume)
- `codex_status`: inspect a session
- `codex_history`: inspect recent turns
- `codex_trace`: query the runner's persisted bounded trace (`traceAvailable:false` when unavailable)
- `codex_cancel`: cancel its active turn
- `codex_close`: retire it; use a new session label for a fresh conversation
- `codex_exec`: explicit one-shot send

All project-scoped tools require an explicit absolute `cwd`; the MCP process working directory is never assumed to be the user's active project. `notifications/cancelled` ends the current observation request, not an admitted asynchronous task; `collab_cancel` explicitly requests job cancellation with its latest version.

## Configuration

The server is registered as a stdio MCP server in:

```text
%USERPROFILE%\\.gemini\\config\\mcp_config.json
```

It uses the workspace's Node executable and `server.mjs`. It does not copy
credentials or alter `CODEX_HOME`; it reuses the already configured local
`codex-acp` launcher through the persistent-agents runner.

## Example Antigravity prompts

> Ask Codex to inspect the authentication flow.

> Ask Codex to continue the previous review and fix the race condition.

> Use a one-shot Codex check for this file only.

The first two use `delegate_to_codex` and persist automatically. The last should use
`codex_exec` because it explicitly requests a one-shot operation.

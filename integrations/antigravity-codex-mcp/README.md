# Antigravity collaboration MCP

This local stdio MCP server lets Antigravity call Codex and owner-authorized DSH desktop sessions. The historical registration key `antigravity-codex` is a service identifier, not the current task's executor. Public task views distinguish the calling side (when recorded), executing backend, and transport; no PowerShell or terminal command is needed in chat.

Native DSH ACP is implemented as a separate opt-in route (`delegate_to_dsh` / `dsh_session`), not by the desktop tools. V2 uses the existing DSH installation/configuration with operator-approved workspace rules and permission modes; it no longer requires separate homes or a fixed project list. Each call supplies its actual project cwd and optional permissionMode. Idle changes use a private same-Host native permission extension, not a standard ACP config option; see [setup](<../dsh-acp/SETUP.md>) and [implementation status](<../../docs/native-dsh-acp-implementation-status.md>).

## Everyday use

For direct delegation without a DSH installation or policy, see [standalone setup](../../docs/standalone.md). Persistent Codex requests can use `access:"develop"` with an explicit project grant for this direction. One-shot execution remains read-only or deny-all.

`collab_access` is observational. `collab_check_workspace` checks Codex launch prerequisites only, or rechecks an existing authorized idle DSH write session. The latter can provision persistent Windows sandbox permissions; it does not submit a model prompt. See [workspace health](../../docs/workspace-health.md). Do not automatically resend blocked or uncertain turns.

See [project permissions and migration](../../docs/project-access.md). Use `collab_access` for this caller, target and absolute project, then `collab_inspect` only with a review grant. Use `access:"review"` for persistent reviews, including follow-ups after development. Codex confirms native `read-only` on the prompt connection and may run local read-only commands such as `rg` and `git --no-pager diff --no-ext-diff --no-textconv`. The same sandbox check applies to `codex_exec`. DSH uses its built-in readers. Report gaps when evidence is unavailable. `inspection:false` concerns the separate metadata tool only. Neither `codex_exec` nor persistent tools allow unrestricted approvals. A new native DSH session prefers read-only. Native workspace writes require effective development access for this direction and the v2 policy. A failed empty reply is not success or an automatic retry instruction.

Use `codex_models` with the absolute project `cwd` and optional native `model` to inspect the current effort catalog in a temporary, non-generating session. Discovery requires the protected global Codex launcher and no project override. Send `model` and/or `reasoning_effort` on `delegate_to_codex` or `codex_send`; use `codex_configure` to change an idle conversation without sending a turn. For DSH use `dsh_session config` for approved pairs, `delegate_to_dsh` with `model` and `reasoningEffort`, or `dsh_session configure` when idle. Both targets retain existing history and reject unconfirmed changes.

Users can simply say “使用 Codex 审查当前项目” or “使用 DSH 修改登录功能”. The calling agent manages tool names, session labels and request/job/child handles internally. It reuses the related persistent conversation for follow-ups and chooses a new persistent conversation for genuinely independent work. Persistence is automatic; users need not ask for it or name a session. Busy/unknown/timeouts never justify silently starting a replacement.

Ordinary DSH delegation uses ACP under an explicit operator policy; missing setup is reported without automatic desktop fallback. Only explicitly requested desktop conversations require a human-issued pairing/creation grant. If its reference is missing, request it rather than inventing permission or reading bearer credentials. This is not automatic discovery of every DSH session. The MCP initialize response includes these instructions; reconnect MCP to load them.

The Antigravity monitor reads only jobs issued by Antigravity. ACP project discovery, catalog pages, direct links and events use the recorded source and transport. The regular integration includes Codex and DSH targets. Standalone mode includes Codex only. Session names and prefixes do not establish origin. Desktop routes retain their own grant checks. Shared job controls outside the monitor keep their existing scope.

`collab_open_monitor` and the app-only `collab_app_snapshot` accept an optional `jobId` in both regular and standalone mode. With it, the response contains just that authorized job, even beyond the first 100 entries. Without it, the ordinary catalog limits apply. Desktop reads revalidate the original route. Missing or revoked jobs yield `JOB_NOT_FOUND` and temporary read failures yield `MONITOR_UNAVAILABLE`. Both error codes are available in `structuredContent` and the JSON text block.

### Load monitor fixes without invalidating desktop grants

Reconnect this MCP and reopen the monitor to load its updated metadata and HTML. This does not require reloading the DSH desktop bridge. Non-secret desktop routes are now persisted; each monitor read revalidates the original grant. Previously unregistered jobs can be added by explicitly querying `dsh_desktop_status` with their existing pairing/child handle. A successful exact-scope status can register that job for the monitor without sending a prompt, scanning credentials, or inventing a new grant. Expired/revoked grants cannot be recovered this way. The historical registration key may still appear as `antigravity-codex` until the user separately renames their MCP configuration.

The monitor distinguishes recorded source, target backend and transport. Window replacement (`reset`) is not an observation gap. For older desktop bridges that conflate these, the MCP adapter only removes the reset-only warning after a fresh matching job/scope/window status confirms `gap:false`; actual or unverifiable gaps remain visible.

## Persistence policy

`codex_send` is **persistent by default**. If `session` is omitted, the server
uses `default`; the session is scoped by the exact project `cwd`. The first
call creates the record and later calls resume it. The server prefixes labels
with `agy-`, so Antigravity's records do not accidentally share DSH's named
sessions. A different cwd is a different conversation.

`codex_exec` runs in a temporary session. Slash-prefixed tasks are passed as
literal text. A successful call returns the complete public reply up to 16 MiB
of UTF-8 text. Larger replies fail with `OUTPUT_LIMIT` and an empty or entirely
private reply fails with `EMPTY_RESPONSE`.

Model and reasoning effort may change in the same confirmed-idle session even with history. Use `codex_configure` or include configuration with the next delegated job. Busy/unknown sessions are rejected; a healthy owner may need its ~30s TTL to expire because alive alone cannot prove idle. Native strict resume never falls back to creating a replacement. Partial/uncertain configuration is recorded and blocks send. The default approval policy is `approve-reads`, not an OS sandbox; these asynchronous tools do not accept unrestricted approvals.

`delegate_to_codex` and `codex_send` share one asynchronous submission path. Both return a durable job receipt immediately. Use `collab_wait`, `collab_status`, `collab_events` or `collab_result` to follow the original job. The default 180s hint only bounds observation. MCP process shutdown can interrupt owned execution. Reconnect only after current work settles or after an explicitly requested cancellation is confirmed.

## Tools

- `delegate_to_codex`: persistent asynchronous delegation; returns the original durable job identity and receipt. Poll the same job, never treat its empty receipt answer as completion.
- `codex_configure`: change model/effort while the original native session and collaboration channel are confirmed idle.
- `delegate_to_dsh` / `dsh_session`: native DSH ACP, opt-in reviewed policy required.
- `codex_send`: compatibility alias for `delegate_to_codex` (persistent send/resume)
- `codex_status`: inspect a session
- `codex_history`: inspect recent turns
- `codex_trace`: query the runner's persisted bounded trace (`traceAvailable:false` when unavailable)
- `codex_cancel` requests cancellation of the active Codex job sent by Antigravity for this exact project and session. Check the job state to confirm cancellation.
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

## Sender hook

The optional [Antigravity PreToolUse hook](https://antigravity.google/docs/hooks/) runs `sender-hook.mjs` with Node. Register it in the host's `hooks.json` with matcher `^(call_mcp_tool|mcp_antigravity-codex_(delegate_to_codex|codex_send|collab_send|delegate_to_dsh))$`. Use absolute paths to Node and the script. For a different server name, update the matcher and pass the registered name as the script's first argument.

For lazy calls the hook checks the server and tool and preserves the original nested arguments. It only supplies the initiating model and an explicit effort suffix for supported model families. The server treats these as declarations. The hook does not set permissions, open transcript files, persist input, or change target model configuration.

### Project selection from the side panel

[Manual side-panel launches](https://antigravity.google/docs/mcp-apps/) pass empty tool arguments. Catalog polling follows the latest authorized ACP dispatch for this exact Antigravity conversation. Without a matching reference, the panel uses `antigravity.google/workspace_paths` if provided. When only `antigravity.google/conversation_id` is available, the Antigravity server uses Node's built-in SQLite reader to look up just `workspace_uris` for that ID in `~/.gemini/antigravity/conversation_summaries.db`. The connection is read-only and closed after each lookup. The ID stays on the server. The local index format is host-specific. If the index or SQLite support is unavailable, the panel uses advertised roots when available or shows the retry state. Multiple roots have no unique selection. Use the project picker for older sessions without a dispatch reference.

## Example Antigravity prompts

Follow the [shared delegation conventions](../../README.md#三端持久委派约定). In PowerShell, the following example starts one Antigravity CLI turn using the registered MCP tools. Use the actual project directory for both occurrences of cwd and resolve the file path against it before sending. This exercises the CLI host only.

```powershell
agy --disable-slash-commands --output-format json --print 'Check collab_access for backend codex and cwd D:/work/demo. If read is allowed, call delegate_to_codex once with {"cwd":"D:/work/demo","session":"label-check","access":"read","prompt":"Read LABEL.\nfile_path=\"D:/work/demo/fixtures/带 空格.py\"\nReturn its value or the read error."}. Wait for that job and report its result. Do not retry.'
```

> Ask Codex to inspect the authentication flow.

> Ask Codex to continue the previous review and fix the race condition.

> Use a one-shot Codex check for this file only.

The first two use `delegate_to_codex` and persist automatically. The last should use
`codex_exec` because it explicitly requests a one-shot operation.

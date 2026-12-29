# Workspace health and recheck boundaries

`collab_access` exposes a bounded `workspaceHealth` observation; it does not grant access and does not certify a command. `collab_check_workspace` is the explicit recheck tool.

## Native DSH

Use `collab_access({backend:"dsh",cwd,session})` for cached evidence only. Omit the caller prefix. The default label is `default`. Only the same in-process idle write binding can yield a cached result. A cold or busy session remains unchecked. Control operations are serialized per session, so a slow probe does not queue unrelated sessions behind it.

On the Windows installed-v2 route, only an explicit `collab_check_workspace` runs the fixed random-marker PowerShell probe. The probe is restricted to the exact idle root session, canonical workspace, current project grant, current policy and `workspace-write` + `ask`. It never accepts a command, sends a model prompt, changes a permission mode, or repairs ACLs. A probe may have the same first-run side effect as a real restricted command: DSH can provision persistent workspace ACL/integrity state and a temporary sandbox root.

Write admission verifies the live session, canonical workspace, project grant, permission preset and model selection without running a command. Native file operations enforce their own writable roots. An actual restricted command still requires native sandbox preparation. A confirmed grant failure is reported with the tool outcome and invalidates cached health. A completed file edit says nothing about command health.

An unconfirmed control operation or probe still fences the session. Do not retry, replace the session, switch executors, broaden permissions, or interpret a permission-blocked probe as a test failure.

On Windows the native ACP launcher selects a trusted absolute PowerShell executable and pins the DSH sandbox executor through the invocation-only overlay. A bundled shell earlier on the parent's PATH cannot take priority. The launcher leaves PATH intact for other tools. See [the installation guide](../integrations/dsh-acp/SETUP.md) for selection order and activation.

The probe independently verifies the loaded providers, workspace exclusion and actual executable using the same path checks. Store PowerShell aliases require a verified WindowsApps PowerShell target. A same-directory `SetNamedSecurityInfoW` Win32 5 preparation error is reported as `WINDOWS_WORKSPACE_GRANT_DENIED`. Other preparation and runtime failures retain their own classification.

## Codex and Antigravity

Their `collab_check_workspace` path only checks protected launcher prerequisites with a fixed no-MCP configuration. It does not create a session, start a model, execute a project command, or prove command sandbox health. `unchecked` is the expected result when the launcher is admissible; `EXTERNAL_LAUNCH_UNAVAILABLE` is a fixed pre-launch failure. A result from an external worker cannot be used to manufacture native `healthy` evidence.

## Storage and monitoring boundary

Health records and project grants use bounded private files, canonical directory and generation checks, and fail closed on malformed or damaged state. The filesystem owner/ACL model remains the operator's responsibility on Windows: this release does not claim to be a multi-user authorization boundary for a profile directory writable by another account. If another account or service can modify the configured state root, treat any grant or health record as untrusted and move the state root to an operator-owned ACL-protected location before use.

The two monitors are read-only. They show only bounded public health fields and preserve task failures, unknown outcomes and event gaps independently. Historical or metadata-only jobs do not acquire health evidence. External jobs are displayed as unchecked even if an old or untrusted journal says `healthy`.

## After changing the source

This workspace contains source changes only. Rebuild/reload the DSH plugin, both MCP integrations and the monitor host, then reconnect. No installation, profile change, ACL repair, restart, or real model/smoke invocation is implied by the source change.

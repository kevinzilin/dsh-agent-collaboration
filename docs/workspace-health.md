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

The native health cache holds at most 256 entries in process memory, with a 15-minute TTL. It writes no cache files and does not survive a restart. Evidence is scoped to the caller, policy, launch configuration, provider instance, workspace, grant generation and native session. Expired evidence reads as `stale`; missing or evicted evidence reads as `unchecked`.

An explicit recheck clears prior evidence before probing. Concurrent checks for the same key can share a probe; cancelling a waiter does not cancel the probe. Invalidation prevents a late result from repopulating the cache. Confirmed failures are observable but never reused as successes. Cancelled or unconfirmed probes supply no cached evidence.

Project grants and the session ledger still use private files. Keep their directories under operator-controlled ACLs; a profile writable by another account is not an authorization boundary.

The two monitors are read-only. They show only bounded public health fields and preserve task failures, unknown outcomes and event gaps independently. Historical or metadata-only jobs do not acquire health evidence. External jobs are displayed as unchecked even if an old or untrusted journal says `healthy`.

## After changing the source

This workspace contains source changes only. Rebuild/reload the DSH plugin, both MCP integrations and the monitor host, then reconnect. No installation, profile change, ACL repair, restart, or real model/smoke invocation is implied by the source change.

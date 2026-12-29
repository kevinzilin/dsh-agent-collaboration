// CLI controls and native turns must agree on approvals even when the
// optional turn implementation cannot load.
export function validateApprovalMode(permissions) {
  if (permissions !== undefined && !['approve-reads','approve-writes','deny-all','approve-all'].includes(permissions))
    throw Object.assign(new Error('Unsupported ACP approval mode'), {code:'PROJECT_ACCESS_UNSUPPORTED'});
}

// ACPX 0.23 accepts three native modes. File edits use a per-turn ACP policy.
// Rules also match tool names and titles, so deny non-file kinds first.
export function acpxApprovals({ permissions, cliConfig = {} }) {
  if (permissions === 'approve-writes') return {
    permissionMode: 'approve-reads',
    nonInteractivePermissions: 'deny',
    permissionPolicy: {
      autoApprove: ['read', 'search', 'edit', 'delete', 'move'],
      autoDeny: ['execute', 'fetch', 'switch_mode', 'think', 'other'],
      defaultAction: 'deny',
    },
  };
  return {
    permissionMode: permissions ?? cliConfig.permissionMode ?? 'approve-reads',
    nonInteractivePermissions: cliConfig.nonInteractivePermissions ?? 'deny',
    ...(cliConfig.permissionPolicy !== undefined ? { permissionPolicy: cliConfig.permissionPolicy } : {}),
  };
}

// Display scope only. Never resolve, authorize or access a path supplied by a panel.
export function monitorPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return '';
  if (value.startsWith('file://')) {
    try {
      const url = new URL(value);
      if (url.hostname || url.search || url.hash) return '';
      value = decodeURIComponent(url.pathname).replace(/^\/([a-z]:\/)/i,'$1');
    } catch { return ''; }
  }
  return !value.includes('\0') && /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(value) ? value : '';
}

// A root list is not an active-folder selection. Only a single root is unambiguous.
export function singleProject(paths) {
  if (typeof paths === 'string' && paths.startsWith('[')) {
    try { paths = JSON.parse(paths); } catch { return ''; }
  }
  if (Array.isArray(paths)) return paths.length === 1 ? monitorPath(paths[0]) : '';
  return monitorPath(paths);
}

export function projectHintKey(cwd) {
  if (!cwd) return '';
  if (cwd.startsWith('/')) return cwd.replace(/\/+$/, '') || '/';
  if (!/^[a-z]:[\\/]/i.test(cwd)) return cwd;
  return cwd.replace(/\\/g,'/').toLowerCase().replace(/([^/:])\/+$/, '$1');
}

export function inMonitorProject(job, cwd) {
  return !cwd || (job.transport !== 'desktop-bridge' && projectHintKey(job.cwd) === projectHintKey(cwd));
}

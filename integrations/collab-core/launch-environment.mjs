// Each caller owns its allowlist and spells keys as the consumer reads them.
// Windows main-thread process.env folds case; records and Workers do not.
export const systemKeys = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'];
export const profileKeys = ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR'];
export const workerKeys = [...systemKeys, ...profileKeys, 'PATH', 'PATHEXT', 'COMSPEC', 'PROGRAMDATA', 'LANG', 'LC_ALL'];

// Only caller-supplied, trusted deployment overrides. Never copy the host here.
export function launchOverrides(source, extra = [], platform = process.platform) {
  if (platform !== 'win32') return source;
  return select(source, [...workerKeys, ...extra], platform, true);
}

// The two historical case-insensitive filters preserve original spellings
// on Unix; other callers use exact names there.
export function inheritedEnvironment(source, names, platform = process.platform) {
  if (platform === 'win32') return launchEnvironment(source, names, platform);
  const allowed = new Set(names.map(name => name.toUpperCase()));
  return Object.fromEntries(Object.keys(source).filter(key => allowed.has(key.toUpperCase())).map(key => [key, source[key]]));
}

export function launchEnvironment(source, names, platform = process.platform) {
  return select(source, names, platform, false);
}

function select(source, names, platform, overrides) {
  const windows = platform === 'win32';
  const canonical = new Map(names.map(name => [windows ? name.toUpperCase() : name, name]));
  const result = new Map();
  // Read only declared keys from the host. Plain records may contain aliases.
  const keys = source === process.env || !windows ? names : Object.keys(source);
  for (const key of keys) {
    const name = canonical.get(windows ? key.toUpperCase() : key) ?? (overrides ? key : undefined);
    if (name === undefined) continue;
    const value = source[key];
    if (!overrides && value === undefined) continue;
    if (!overrides && windows && name === 'SystemRoot' &&
        (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value) || value.includes('\0'))) continue;
    if (result.has(name) && result.get(name) !== value) throw new Error('Conflicting Windows launch environment names');
    result.set(name, value);
  }
  return Object.fromEntries(result);
}

// Run from the project root after npm ci --ignore-scripts.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

if (process.argv.length !== 3) throw new Error('用法：node scripts/build-slim.mjs <仓库外的新目录>');
const root = realpathSync('.');
const target = resolve(process.argv[2]);
const out = join(realpathSync(dirname(target)), basename(target));
if (out === root || out.startsWith(root + sep)) throw new Error('输出目录必须在仓库外');

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const lock = read('package-lock.json').packages;
const matches = pkg => (!pkg.os || pkg.os.includes(process.platform)) && (!pkg.cpu || pkg.cpu.includes(process.arch));
const packages = Object.keys(lock).filter(key => key && matches(lock[key]));
function unsupported() {
  throw new Error('安装树与当前精简规则不匹配，请使用完整部署');
}
const installed = new Map();
for (const key of packages) {
  const pkg = read(join(key, 'package.json'));
  if (pkg.version !== lock[key].version) unsupported();
  installed.set(key, pkg);
}

function dependency(parent, name) {
  const file = createRequire(resolve(parent, 'package.json')).resolve(name + '/package.json');
  const key = relative(root, dirname(file)).split(sep).join('/');
  if (!installed.has(key)) unsupported();
  return key;
}

// Resolve from the actual consumer so both nested and hoisted installs work.
const adapter = dependency(root, '@agentclientprotocol/codex-acp');
const name = '@openai/codex';
const wrapper = dependency(adapter, name);
const alias = name + '-' + process.platform + '-' + process.arch;
const omit = dependency(wrapper, alias);
const platform = installed.get(omit);
const spec = 'npm:' + name + '@' + platform.version;
if (!lock[adapter].dependencies?.[name] ||
    installed.get(adapter).dependencies?.[name] !== lock[adapter].dependencies[name] ||
    installed.get(wrapper).name !== name || installed.get(wrapper).optionalDependencies?.[alias] !== spec ||
    lock[wrapper].optionalDependencies?.[alias] !== spec || !lock[omit].optional ||
    lock[omit].name !== name || platform.name !== name || !matches(platform)) unsupported();
for (const key of packages) {
  if (key !== wrapper && (lock[key].dependencies?.[alias] || lock[key].optionalDependencies?.[alias])) unsupported();
}

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
mkdirSync(out);
const copy = (path, options) => cpSync(path, join(out, path), { verbatimSymlinks: true, ...options });
for (const path of tracked) copy(path);
const skip = /^(node_modules|\.cache|\.npmrc|\.env(?:\..*)?|.*\.(log|tmp|bak))$/i;
for (const key of packages) {
  if (key === omit) continue;
  // Nested packages are copied by their own lock entries, never via their parent.
  copy(key, { recursive: true, filter: path => !skip.test(basename(path)) });
  const bin = key.slice(0, key.lastIndexOf('node_modules/')) + 'node_modules/.bin';
  for (const command of Object.keys(lock[key].bin ?? {})) {
    for (const suffix of process.platform === 'win32' ? ['', '.cmd', '.ps1'] : ['']) copy(join(bin, command + suffix));
  }
}
console.log('已生成', out, '，省略', omit, platform.version);

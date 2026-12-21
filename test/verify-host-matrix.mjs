// Usage: node test/verify-host-matrix.mjs [--full] [--sdk-modules=<node_modules>] [<0.2>] <0.3.x 自 rc.1 起>
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkHost, hosts03, rcHosts } from './host-versions.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const full = process.argv.includes('--full');
const sdkArg = process.argv.slice(2).find(arg => arg.startsWith('--sdk-modules='));
const hosts = process.argv.slice(2).filter(arg => arg !== '--full' && arg !== sdkArg);
// 日常只跑 RC，保留原先显式传入多个安装目录的用法。
const allowed = {
  1: [rcHosts],
  2: [['0.2.2-rc.5'], hosts03],
  3: [['0.2.2-rc.5'], ['0.3.0-alpha.1'], rcHosts],
}[hosts.length];
if (!allowed) throw new Error('请传入 0.3.x（自 rc.1 起）的 node_modules 目录，可选在前面加上 0.2 的目录');
const focus = ['client-entry', 'host-tool-mounts', 'stage2-policy-enforcement',
  'stage3-granularity-cold', 'host-tools', 'host-activation-wiring'];
const files = full ? readdirSync(join(root, 'test')).filter(f => f.endsWith('.test.js')).sort()
  : focus.map(name => name + '.test.js');
const version = (modules, pkg) => JSON.parse(readFileSync(join(modules, pkg, 'package.json'), 'utf8')).version;
const local = join(root, 'node_modules');
const sdk = '@tencent-connect/qqbot-nodejs';
const sdkModules = sdkArg ? resolve(sdkArg.slice('--sdk-modules='.length)) : local;
const { dependencies, devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const deps = { ...dependencies, ...devDependencies };
console.log('Node', process.version, 'QQ SDK', version(sdkModules, sdk), 'files', files.length);
for (const [i, host] of hosts.entries()) {
  const modules = resolve(host);
  const expected = checkHost(modules, allowed[i]);
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-host-matrix-'));
  try {
    for (const name of ['package.json', 'package-lock.json', 'README.md', 'CHANGELOG.md', 'LICENSE',
      'cordis.patch.yml', 'lib', 'test', 'docs', 'custom/templates', 'scripts', 'web/src', 'web/dist', 'web/package.json']) {
      cpSync(join(root, name), join(cwd, name), { recursive: true });
    }
    for (const [name, base] of [['@deepseek-ai', modules], ...Object.keys(deps).map(dep => [dep, dep === sdk ? sdkModules : local])]) {
      const target = join(cwd, 'node_modules', name);
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(join(base, name), target, 'junction');
    }
    const home = join(cwd, 'home');
    mkdirSync(home);
    const env = { PATH: process.env.PATH, HOME: home, DSH_HOME: join(home, '.dsh'), QQBOT_E2E: '0' };
    console.log('DSH', expected);
    const run = spawnSync(process.execPath, ['--test', ...(full ? [] : ['--test-isolation=none']),
      ...files.map(file => join('test', file))], { cwd, env, stdio: 'inherit' });
    if (run.error) throw run.error;
    if (run.status !== 0) process.exitCode = 1;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

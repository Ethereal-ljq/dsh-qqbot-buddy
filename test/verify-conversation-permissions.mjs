// node test/verify-conversation-permissions.mjs [DSH 所在的 node_modules]
// 同时兼容 npm 全局安装（CLI 的依赖嵌套在 dsh/node_modules 内）。只在临时目录拼接依赖树。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkHost, rcHosts } from './host-versions.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const installed = resolve(process.argv[2] || join(dirname(process.execPath), '../lib/node_modules'));
const root = mkdtempSync(join(tmpdir(), 'buddy-p0-'));

function hostTree() {
  const cli = join(installed, '@deepseek-ai/dsh');
  const nested = join(cli, 'node_modules/@deepseek-ai');
  if (!existsSync(join(nested, 'dsh-agent/package.json'))) return installed;
  const dir = join(root, 'modules/@deepseek-ai');
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(nested)) {
    if (name !== 'dsh') symlinkSync(join(nested, name), join(dir, name), 'junction');
  }
  symlinkSync(cli, join(dir, 'dsh'), 'junction');
  return dirname(dir);
}

function run(script, ...args) {
  console.log('P0', script, ...args.filter(arg => arg.startsWith('--')));
  execFileSync(process.execPath, [script, ...args], {
    cwd, stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, '.dsh'), QQBOT_E2E: '0' },
  });
}

try {
  const modules = hostTree();
  console.log('P0', process.version, 'DSH', checkHost(modules, rcHosts, { cli: true }));
  run('test/verify-host-matrix.mjs', '--full', modules);
  run('test/verify-dsh-030.mjs', modules);
  run('test/verify-agent-loop.mjs', modules, '--permissions-only');
  run('test/verify-agent-loop.mjs', modules);
  run('test/verify-agent-loop.mjs', modules, '--avatar-only');
  run('test/verify-agent-loop.mjs', modules, '--imagegen-only');
  run('test/verify-agent-loop.mjs', modules, '--imagegen-only', '--sheet');
  run('test/verify-upgrade.mjs');
  const pack = join(root, 'pack');
  run('scripts/verify-standalone-install.mjs', '--pack-only', '--keep', '--root', pack);
  run('test/verify-packed-upgrade.mjs', modules, join(pack, 'standalone-report.json'));
  console.log('P0 OK');
} finally {
  rmSync(root, { recursive: true, force: true });
}

// 用法：Node 24.22.3+ 执行 node test/verify-dsh-030.mjs /path/to/host/node_modules
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkHost } from './host-versions.mjs';

if (!process.argv[2]) throw new Error('请传入隔离安装的 DSH 0.3 node_modules 路径');
const modules = resolve(process.argv[2]);
console.log('DSH', checkHost(modules));
const root = mkdtempSync(join(tmpdir(), 'buddy-dsh-contract-'));
try {
  cpSync(new URL('../lib', import.meta.url), join(root, 'lib'), { recursive: true });
  cpSync(new URL('./dsh-030.contract.mjs', import.meta.url), join(root, 'contract.mjs'));
  symlinkSync(modules, join(root, 'node_modules'), 'junction');
  execFileSync(process.execPath, ['contract.mjs'], { cwd: root, stdio: 'inherit' });
} finally {
  rmSync(root, { recursive: true, force: true });
}

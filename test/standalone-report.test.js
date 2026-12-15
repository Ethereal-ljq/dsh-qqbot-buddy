import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/verify-standalone-install.mjs', import.meta.url));

test('本地验收中断后替换前次成功报告，清理本次临时目录', t => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const json = join(dir, 'report.json');
  const root = join(dir, 'run');
  writeFileSync(json, '{"failed":0,"meta":{"version":"old"}}');
  writeFileSync(join(dir, 'broken.tgz'), 'damaged');
  const result = spawnSync(process.execPath, [script, '--pack-only', '--spec', 'broken.tgz',
    '--root', root, '--json', json], { cwd: dir, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 1);
  assert.match(result.stderr, /无法读取本地安装包目录/);
  const report = JSON.parse(readFileSync(json, 'utf8'));
  assert.ok(report.failed > 0, '不能遗留上次的成功结果');
  assert.equal(report.meta.interrupted, true);
  assert.equal(report.meta.packOnly, true);
  assert.equal(existsSync(root), false);
});

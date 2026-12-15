// node test/verify-local-archive.mjs <保留 tgz 的本地预检报告>
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const { meta, failed } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.equal(failed, 0);
assert.match(meta.sha256, /^[a-f0-9]{64}$/);
const home = mkdtempSync(join(tmpdir(), 'buddy-local-archive-'));
const script = fileURLToPath(new URL('../scripts/verify-standalone-install.mjs', import.meta.url));
function run(...args) {
  const result = spawnSync(process.execPath, [script, '--pack-only', ...args], {
    cwd: home, encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, HOME: home, DSH_BIN: join(home, 'no-cli') },
  });
  if (result.error) throw result.error;
  assert.doesNotMatch(result.stdout, /npm pack|dsh plugin|启动 dsh/);
  return result;
}
try {
  const spec = relative(home, meta.tarball);
  const report = join(home, 'check.json');
  const ok = run('--spec', spec, '--sha256', meta.sha256, '--json', report);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const good = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(good.meta.sha256, meta.sha256);
  assert.notEqual(good.meta.tarball, meta.tarball);
  assert.equal(good.meta.packOnly, true);
  assert.ok(good.results.some(r => r.name.includes('数据库迁移') && r.ok));
  const bad = run('--spec', 'file:' + spec, '--sha256', '0'.repeat(64), '--json', report);
  assert.equal(bad.status, 1);
  const mismatch = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(mismatch.meta.skippedInstall, true);
  assert.equal(mismatch.meta.sha256, meta.sha256);
  assert.equal(mismatch.failed, 1);
  assert.match(mismatch.results.at(-1).name, /SHA-256/);
  for (const [args, message] of [
    [['--spec', 'dsh-qqbot-buddy@next'], /仅支持本地/],
    [['--spec', spec, '--skip-boot'], /不能合用/],
    [['--sha256', meta.sha256], /需要 --spec/],
    [['--spec', spec, '--sha256', 'bad'], /64 位/],
    [['--spec', 'missing.tgz'], /找不到本地/],
    [['--spec'], /需要提供安装源/],
  ]) {
    const rejected = run(...args);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, message);
  }
  console.log('Local archive OK: relative path, pinned digest, mismatch stops, six invalid argument sets rejected');
} finally {
  rmSync(home, { recursive: true, force: true });
}

// 用法：node test/verify-agent-loop.mjs /path/to/dsh-0.3/node_modules [QQ SDK 的 node_modules] [--permissions-only|--crash-only|--parallel-only|--compact-only|--reconnect-only|--tools-only|--leases-only|--schedule-only|--budget-only|--maintenance-only|--models-only|--care-only|--pressure-only|--policy-only|--custom-pressure-only|--member-text-only|--avatar-only|--imagegen-only]
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkHost, hosts03, rcHosts } from './host-versions.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
if (!process.argv[2]) throw new Error('请指定 DSH 0.3 的 node_modules');
const modules = resolve(process.argv[2]);
// --imagegen-only --quoted-gif 使用 QQ 103 正文中的双签名 GIF，包含拼版检查。
const quotedGif = process.argv.includes('--quoted-gif');
const sheet = quotedGif || process.argv.includes('--sheet');
const sdkModules = resolve(process.argv.slice(3).find(arg => !arg.startsWith('--')) || join(root, 'node_modules'));
const sdkVersion = JSON.parse(readFileSync(join(sdkModules, '@tencent-connect/qqbot-nodejs/package.json'), 'utf8')).version;
// 0.2 仅运行新增的旁路用量对照，保留完整 Agent Loop 的 0.3 版本约束。
const maintenanceOnly = process.argv.includes('--maintenance-only');
const allowed = maintenanceOnly ? ['0.2.2-rc.5', ...rcHosts] : hosts03;
console.log('DSH', checkHost(modules, allowed, { cli: true }), 'QQ SDK', sdkVersion);
const dir = mkdtempSync(join(tmpdir(), 'buddy-loop-'));
try {
  const home = join(dir, '.dsh');
  const profile = join(home, 'profiles/web');
  const deps = join(profile, 'node_modules');
  const plugin = join(deps, 'dsh-qqbot-buddy');
  mkdirSync(plugin, { recursive: true });
  for (const file of ['package.json', 'cordis.patch.yml', 'lib']) {
    cpSync(join(root, file), join(plugin, file), { recursive: true });
  }
  symlinkSync(join(modules, '@deepseek-ai'), join(deps, '@deepseek-ai'), 'junction');
  if (sheet) symlinkSync(join(root, 'node_modules/sharp'), join(deps, 'sharp'), 'junction');
  for (const dep of ['@tencent-connect', 'ws', 'qrcode']) {
    symlinkSync(join(dep === '@tencent-connect' ? sdkModules : join(root, 'node_modules'), dep), join(deps, dep), 'junction');
  }
  const fixture = join(profile, 'probe.mjs');
  cpSync(join(root, 'test/agent-loop.fixture.mjs'), fixture);
  cpSync(join(root, 'test/conversation-permissions.fixture.mjs'), join(profile, 'permissions.mjs'));
  cpSync(join(root, 'test/session-care.fixture.mjs'), join(profile, 'care.mjs'));
  cpSync(join(root, 'test/parallel.fixture.mjs'), join(profile, 'parallel.mjs'));
  cpSync(join(root, 'test/crash.fixture.mjs'), join(profile, 'crash.mjs'));
  cpSync(join(root, 'test/reconnect.fixture.mjs'), join(profile, 'reconnect.mjs'));
  cpSync(join(root, 'test/session-owner.fixture.mjs'), join(profile, 'owner.mjs'));
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-qqbot-buddy'];
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dsh: { profile: { bundles } },
  }));
  writeFileSync(join(profile, 'cordis.yml'), '[]\n');
  const backup = join(dir, 'second-session.backup');
  const invalid = Buffer.from('fixture: corrupt session header\n');
  let damagedLog;
  // 同一份临时 profile 和数据依次交给不同 CLI 进程，不共享 Agent 或进程内缓存。
  const crash = ['crash-before', 'crash-after', 'crash-recover'];
  const phases = maintenanceOnly ? ['maintenance']
    : process.argv.includes('--permissions-only') ? ['permissions']
    : process.argv.includes('--imagegen-only') ? ['imagegen']
    : process.argv.includes('--avatar-only') ? ['avatar']
    : process.argv.includes('--member-text-only') ? ['member-text']
    : process.argv.includes('--policy-only') ? ['care-policy', 'care-policy-resume']
    : process.argv.includes('--custom-pressure-only') ? ['care-custom']
    : process.argv.includes('--pressure-only') ? ['care-pressure']
    : process.argv.includes('--care-only') ? ['care-seed', 'care-repair', 'care-reopen', 'care-verify', 'care-rollback']
    : process.argv.includes('--models-only') ? ['models', 'models-resume']
    : process.argv.includes('--budget-only') ? ['budget']
    : process.argv.includes('--schedule-only') ? ['schedule']
    : process.argv.includes('--leases-only') ? ['leases']
    : process.argv.includes('--tools-only') ? ['tools']
    : process.argv.includes('--reconnect-only') ? ['reconnect']
    : process.argv.includes('--compact-only') ? ['compact']
    : process.argv.includes('--parallel-only') ? ['parallel']
    : process.argv.includes('--crash-only') ? crash
    : ['main', 'resume', 'no-model', 'gateway', 'reconnect', 'replay', ...crash, 'parallel'];
  for (const phase of phases) {
    if (phase === 'care-seed' || phase === 'care-repair') {
      // 仅在临时 profile 重现旧工具截断代理对的实现。
      const file = 'lib/tools/history-tools.js';
      const fixed = readFileSync(join(root, file), 'utf8');
      writeFileSync(join(plugin, file), phase === 'care-seed'
        ? fixed.replace("import { promptText } from '../core/text/prompt.js';", 'const promptText = (text, limit) => String(text).slice(0, limit);') : fixed);
    }
    if (phase === 'care-rollback') {
      // 在前一个进程彻底退出后还原此临时会话，绝不从外部传入路径。
      const { sessionId, backup: folder } = JSON.parse(readFileSync(join(profile, 'care.json')));
      assert.match(folder, /^qqbot-[a-f0-9]{16}-[a-zA-Z0-9]+$/);
      const root = join(home, 'sessions');
      const file = readdirSync(root, { recursive: true }).find(f => basename(dirname(f)) === sessionId && f.endsWith('.jsonl.zstd'));
      const source = join(dir, 'data/backups/sessions', folder, basename(file));
      renameSync(join(root, file), join(dir, 'after-care.zstd'));
      cpSync(source, join(root, file));
    }
    writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
      { id: 'session-title-llm', disabled: true },
      phase === 'no-model' ? { id: 'agent-default-model', disabled: true } : { id: 'agent-default-model', config: { provider: 'buddy-fixture', model: 'local' } },
      { id: 'qqbot-buddy', config: {
        autoStart: false, console: { enabled: false }, workspaceRoot: join(dir, 'work'), dataDir: join(dir, 'data'),
      } },
      { insert: [{ id: 'buddy-loop-probe', name: fixture }] },
    ]));
    // 只传入临时目录和运行时 PATH。临时宿主日志可能包含本机登录 URL，禁止直接打印。
    const run = spawnSync(process.execPath, [
      join(modules, '@deepseek-ai/dsh/lib/bin.js'), '--profile', 'web', '--port', '0', '--no-open',
    ], {
      cwd: dir, env: { BUDDY_QUOTED_GIF: quotedGif ? '1' : '0', BUDDY_LOOP_PHASE: phase, BUDDY_SHEET: sheet ? '1' : '0',
        HOME: dir, DSH_HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin' },
      encoding: 'utf8', timeout: 30000,
    });
    if (run.error) throw run.error;
    const result = run.stdout.split('\n').find(line => line.startsWith('BUDDY_LOOP_OK ' + phase + ' '));
    const interrupted = phase === 'crash-before' || phase === 'crash-after';
    if ((interrupted ? run.signal !== 'SIGKILL' : run.status !== 0) || !result) {
      const errors = (run.stderr + run.stdout).split('\n')
        .filter(line => /error|failed|invalid|BUDDY_LOOP_FAIL|warning/i.test(line) && !/https?:|token/i.test(line));
      throw new Error('Agent Loop 探针失败 ' + phase + ' ' + errors.slice(-8).join('\n'));
    }
    console.log(result);
    if (phase === 'member-text') {
      const request = readFileSync(join(dir, 'member-request.json'), 'utf8');
      // JSON.parse 接受孤立代理项，模型端的严格解析器可能拒绝。正常的代理对直接写成 UTF-8。
      const messages = JSON.parse(request, (key, value) => {
        assert.ok(key.isWellFormed() && (typeof value !== 'string' || value.isWellFormed()));
        return value;
      });
      assert.ok(Array.isArray(messages));
      if (process.env.BUDDY_STRICT_JSON) {
        const check = spawnSync(process.env.BUDDY_STRICT_JSON, { input: request, encoding: 'utf8' });
        assert.equal(check.status, 0);
        assert.equal(check.stdout.trim(), 'OK');
      }
    }
    if (phase === 'main') {
      // 只操作这次临时 HOME 内的第二个测试会话，两个宿主进程均已停止。
      const { damaged } = JSON.parse(readFileSync(join(profile, 'checkpoint.json'), 'utf8'));
      const sessions = join(home, 'sessions');
      const files = readdirSync(sessions, { recursive: true }).filter(file =>
        basename(dirname(file)) === damaged.sessionId && /\.jsonl(?:\.zstd)?$/.test(file));
      assert.equal(files.length, 1);
      damagedLog = join(sessions, files[0]);
      renameSync(damagedLog, backup);
      writeFileSync(damagedLog, invalid, { flag: 'wx' });
    } else if (phase === 'resume') {
      assert.deepEqual(readFileSync(damagedLog), invalid, '恢复失败不得重写原文件');
      renameSync(backup, damagedLog);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

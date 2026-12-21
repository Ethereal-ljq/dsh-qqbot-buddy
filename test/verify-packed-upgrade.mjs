// node test/verify-packed-upgrade.mjs <0.3.x 自 rc.1 起的 node_modules> <可信的本地预检或新装报告>
// 隔离 Web profile 复用已装依赖，只从报告锁定的 tarball 加载 Buddy。仅创建合成旧数据。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkHost, rcHosts } from './host-versions.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const modules = resolve(process.argv[2]);
const host = checkHost(modules, rcHosts, { cli: true });
const { meta, failed } = JSON.parse(readFileSync(process.argv[3], 'utf8'));
assert.equal(failed, 0);
assert.ok(!meta.interrupted && !meta.skippedBoot, '升级验证需要完整预检或新装成功报告');
if (!meta.packOnly) {
  assert.ok(!meta.skippedInstall && meta.profile && meta.sdk, '报告缺少已安装的 profile 或 SDK');
  assert.equal(meta.dsh, host, '新装和升级必须使用同一宿主版本');
}
assert.match(meta.sha256, /^[0-9a-f]{64}$/);
const packageBytes = readFileSync(meta.tarball);
assert.equal(createHash('sha256').update(packageBytes).digest('hex'), meta.sha256);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const tag = 'v1.0.0-rc.2';
assert.equal(git('rev-parse', tag + '^{commit}').trim(), '1a0f2174e8b2d9e6ff5154625727b4ec6679e702');
const dir = mkdtempSync(join(tmpdir(), 'buddy-packed-upgrade-'));
const home = join(dir, '.dsh');
const profile = join(home, 'profiles/web');
const deps = join(profile, 'node_modules');
const plugin = join(deps, 'dsh-qqbot-buddy');
const workspaceRoot = join(dir, 'workspace');
const dataDir = join(dir, 'data');
const dbFile = join(dataDir, 'buddy.db');
const backup = join(dir, 'v14.sqlite');
const bot = 'demo';
const peer = 'group:reading';
const marker = join(workspaceRoot, 'bots', bot, 'persona.md');
const fixture = { botId: bot, peer, day: '2026-12-12' };

function verifyDb(file, version) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, version);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('SELECT session_id FROM sessions WHERE bot_id=? AND peer=?').get(bot, peer).session_id, 'prior-session');
    assert.equal(db.prepare('SELECT delivered FROM daily_reports').get().delivered, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bots WHERE enabled<>0').get().n, 0);
    assert.equal(readFileSync(marker, 'utf8'), 'reading-room');
  } finally { db.close(); }
}

let migrationBatch;
async function boot(attempt) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(done => server.close(done));
  const base = 'http://127.0.0.1:' + port;
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'session-title-llm', disabled: true },
    { id: 'qqbot-buddy', config: { dataDir, workspaceRoot, autoStart: false, console: { enabled: true, host: '127.0.0.1', port } } },
  ]));
  const child = spawn(process.execPath, [join(modules, '@deepseek-ai/dsh/lib/bin.js'), '--profile', 'web', '--port', '0', '--no-open'], {
    cwd: dir, env: { HOME: dir, DSH_HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin' }, stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  try {
    let ready = false;
    for (let n = 0; n < 200 && child.exitCode === null && !child.signalCode; n++) {
      const res = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (res?.ok) { ready = true; break; }
      await delay(100);
    }
    assert.ok(ready, '隔离控制台未就绪');
    const token = readFileSync(join(dataDir, 'console-token.txt'), 'utf8').trim();
    const auth = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }), redirect: 'error' });
    assert.equal(auth.status, 200);
    const cookie = auth.headers.get('set-cookie').split(';')[0];
    const get = async path => {
      const reply = await fetch(base + '/api/' + path, { headers: { cookie }, redirect: 'error', signal: AbortSignal.timeout(5000) });
      assert.equal(reply.status, 200, path);
      return reply.json();
    };
    const [state, plans, docs, memories, reports] = await Promise.all([
      'state', 'reports/plans?bot=demo', 'kb/docs?bot=demo', 'memories?bot=demo', 'reports?bot=demo',
    ].map(get));
    assert.equal(state.version, meta.version);
    const refPath = 'bots/demo/references';
    const refs = await get(refPath);
    if (!refs.portrait) {
      assert.equal(attempt, 'upgrade');
      const upload = await fetch(base + '/api/' + refPath + '/portrait', {
        method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'X-QQBot-CSRF':'1' },
        body: JSON.stringify({ appId:'73001', expected:'', data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }),
      });
      assert.equal(upload.status, 200, await upload.text());
    }
    assert.ok((await get(refPath)).portrait);
    assert.deepEqual(state.bots.map(b => [b.id, b.enabled]), [[bot, false]]);
    assert.equal(state.activeProfiles[bot], 'default');
    assert.deepEqual(state.bindings.map(b => [b.scope, b.profileId]), [['qq:group:reading', 'reading']]);
    const conversations = await get('conversations?bot=demo');
    assert.equal(conversations.total, 1);
    const preview = await get('conversations/' + conversations.items[0].id + '?bot=demo');
    assert.equal(preview.row.issue, null);
    assert.deepEqual([preview.row.profile.id, preview.row.profile.level, preview.row.access.loaded], ['reading', 4, null]);
    assert.equal(preview.rules.find(r => r.name === '/reset').saved.code, 'bot_disabled');
    let migration = await get('permissions/migration?bot=demo');
    if (attempt === 'upgrade') {
      assert.equal(migration.stage, 'legacy');
      const response = await fetch(base + '/api/permissions/migration/compare', {
        method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'X-QQBot-CSRF': '1' },
        body: JSON.stringify({ bot, source: migration.source, batch: null }),
      });
      assert.equal(response.status, 200);
      migration = await response.json();
      migrationBatch = migration.batch;
    }
    assert.equal(migration.stage, 'shadow');
    assert.equal(migration.mode, 'legacy');
    assert.equal(migration.batch, migrationBatch);
    assert.equal(migration.report.counts.expanded, 0);
    assert.equal(migration.report.routes.find(r => r.level === 4).profileId, 'reading');
    assert.equal(plans.botEnabled, false);
    const plan = plans.items.find(item => item.profileId === 'reading');
    assert.deepEqual([plan.enabled, plan.time, plan.nextAt], [true, '21:30', null]);
    assert.deepEqual(docs.map(d => d.title), ['读书会规则']);
    assert.deepEqual(memories.map(m => m.text), ['周六共读']);
    assert.deepEqual(reports.items.map(r => [r.day, r.delivered]), [[fixture.day, true]]);
    console.log(host, 'HTTP OK', attempt, 'disabled bot, profiles, binding, preview, plan, knowledge, memory, delivery');
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    const [code, signal] = await exited;
    clearTimeout(timer);
    assert.ok(code === 0 || signal === 'SIGTERM', '宿主未正常退出');
  }
  verifyDb(dbFile, 28);
  // 列表有绑定行不代表运行时命中。用包里的解析器复核生效档和未绑定群。
  const { createConfigStore } = await import(pathToFileURL(join(plugin, 'lib/core/config/store.js')));
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const store = createConfigStore({ db, workspaceRoot });
    assert.equal(store.resolveProfile(bot, peer).profile.id, 'reading');
    assert.equal(store.getEffectiveSettings(bot, peer).daily.time, '21:30');
    assert.equal(store.resolveProfile(bot, 'group:future').profile.id, 'default');
    assert.equal(store.getEffectiveSettings(bot, 'group:future').daily.enabled, false);
    // 旧库未配置的档案应采用新默认值。显式选择在升级、生成迁移候选和重启后仍然保留。
    assert.equal(store.getEffectiveSettings(bot, 'group:future').imagegen.postComment, 'off');
    assert.equal(store.getEffectiveSettings(bot, peer).imagegen.postComment, 'random');
    assert.deepEqual(store.getEffectiveSettings(bot, peer).tools.capabilities,
      { workspace_read: true, workspace_write: false });
    assert.equal(store.getSettingsForProfile('painting').imagegen.postComment, 'always');
    assert.equal(store.getSettingsForProfile('painting').vision.recentScope, 'self');
    console.log('P6 profile modes OK', attempt, 'default off, bound random, explicit always, self scope');
  } finally { db.close(); }
}

try {
  for (const path of [plugin, dataDir, dirname(marker), join(dir, 'old')]) mkdirSync(path, { recursive: true });
  execFileSync('tar', ['-xzf', '-', '-C', plugin, '--strip-components=1'], { input: packageBytes });
  const pkg = JSON.parse(readFileSync(join(plugin, 'package.json')));
  assert.equal(pkg.name, 'dsh-qqbot-buddy');
  assert.equal(pkg.version, meta.version);
  symlinkSync(join(modules, '@deepseek-ai'), join(deps, '@deepseek-ai'), 'junction');
  const runtimeDeps = meta.packOnly ? join(root, 'node_modules') : join(meta.root, 'home/.dsh/profiles', meta.profile, 'node_modules');
  for (const name of ['@tencent-connect', 'ws', 'qrcode']) symlinkSync(join(runtimeDeps, name), join(deps, name), 'junction');
  const sdk = JSON.parse(readFileSync(join(deps, '@tencent-connect/qqbot-nodejs/package.json'))).version;
  if (meta.sdk) assert.equal(sdk, meta.sdk);
  console.log('Node', process.version, 'DSH', host, 'SDK', sdk, 'SHA-256', meta.sha256);
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', pkg.name];
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-web', private: true, dsh: { profile: { bundles } } }));
  writeFileSync(join(profile, 'cordis.yml'), '[]\n');
  writeFileSync(marker, 'reading-room');
  writeFileSync(join(dir, 'old/package.json'), '{"type":"module"}');
  for (const name of ['db.js', 'migrations.js']) writeFileSync(join(dir, 'old', name), git('show', tag + ':lib/core/' + name));
  const legacy = await import(pathToFileURL(join(dir, 'old/db.js')));
  const old = legacy.openDb(backup);
  try {
    old.prepare("INSERT INTO bots(id,name,app_id,enabled,cwd,created_at,updated_at) VALUES ('demo','demo','73001',0,?,1,1)").run(dirname(marker));
    old.exec(`
      INSERT INTO profiles(id,bot_id,name,data,is_default,created_at,updated_at) VALUES
        ('default','demo','默认','{}',1,1,1),
        ('reading','demo','共读','{"daily":{"enabled":true,"time":"21:30"},"imagegen":{"postComment":"random"},"tools":{"capabilities":{"workspace":null,"workspace_read":true,"workspace_write":false}}}',0,1,1),
        ('painting','demo','绘图','{"imagegen":{"postComment":"always"},"vision":{"recentScope":"self"}}',0,1,1);
      INSERT INTO bindings(bot_id,scope,profile_id,created_at) VALUES ('demo','qq:group:reading','reading',1);
      INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES ('demo','group:reading','prior-session',1,1);
      INSERT INTO memories(bot_id,peer,text,source,created_at,updated_at) VALUES ('demo','group:reading','周六共读','manual',1,1);
      INSERT INTO kb_docs(bot_id,source,title,hash,created_at,updated_at) VALUES ('demo','rules.md','读书会规则','fixture',1,1);
      INSERT INTO kb_chunks(doc_id,ord,text) VALUES (1,0,'读书会规则');
    `);
    old.prepare("INSERT INTO daily_reports(bot_id,peer,day,status,payload_json,text,delivered,created_at,updated_at) VALUES (?,?,?,'ok','{}','共读',1,1,1)")
      .run(bot, peer, fixture.day);
  } finally { old.close(); }
  verifyDb(backup, 14);
  copyFileSync(backup, dbFile);
  await boot('upgrade');
  await boot('restart');
  const restored = join(dir, 'restored.sqlite');
  copyFileSync(backup, restored);
  legacy.openDb(restored).close();
  verifyDb(restored, 14);
  console.log('Packed upgrade OK: synthetic v14 -> v28 -> restart -> separate v14 backup');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

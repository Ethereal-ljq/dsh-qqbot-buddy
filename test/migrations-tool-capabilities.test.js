/**
 * migrations-tool-capabilities —— v14 行为等价迁移测试：
 *  - 绝不改写任何 *.enabled 业务开关；
 *  - tools.capabilities.{voice,stickers,memory,messages}=false 在原业务开启且未显式 allow 时落进 tools.deny；
 *  - 覆盖 profiles 表与 settings(defaults) 默认配置模板，新建机器人不再带回旧键；
 *  - 重复迁移幂等。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { MIGRATIONS, migrateLegacyToolCapabilitiesDoc } from '../lib/core/migrations.js';
import { migrate, schemaVersion } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';

function openDbAtVersion(file, targetVersion) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  const steps = MIGRATIONS.filter((m) => m.version <= targetVersion).sort((a, b) => a.version - b.version);
  for (const step of steps) {
    db.exec('BEGIN');
    if (typeof step.sql === 'string' && step.sql.trim() !== '') db.exec(step.sql);
    if (typeof step.run === 'function') step.run(db);
    db.exec('PRAGMA user_version = ' + Number(step.version));
    db.exec('COMMIT');
  }
  return db;
}

test('migrateLegacyToolCapabilitiesDoc：保留原有业务开关，绝不意外开启付费 TTS 或停掉消息落库', () => {
  // 1) capabilities.voice=true + voice.enabled=false（缺省）→ voice.enabled 绝不能被改成 true
  const voiceDoc = {
    voice: { enabled: false },
    tools: { capabilities: { voice: true, web: true } },
  };
  const r1 = migrateLegacyToolCapabilitiesDoc(voiceDoc);
  assert.equal(r1.changed, true);
  assert.equal(r1.doc.voice.enabled, false, '不能因旧 capabilities.voice=true 意外打开付费语音');
  assert.equal('voice' in r1.doc.tools.capabilities, false);
  assert.equal(r1.doc.tools.capabilities.web, true, '宿主能力键保留');
  assert.equal(r1.doc.tools.deny, undefined);

  // 2) capabilities.messages=false + messages.enabled=true（默认）→ 保留消息记录，仅将检索工具并入 deny
  const msgDoc = {
    messages: { enabled: true },
    tools: { capabilities: { messages: false, workspace: true } },
  };
  const r2 = migrateLegacyToolCapabilitiesDoc(msgDoc);
  assert.equal(r2.changed, true);
  assert.equal(r2.doc.messages.enabled, true, '不能停掉消息流水记录与群日报');
  assert.equal('messages' in r2.doc.tools.capabilities, false);
  assert.deepEqual(r2.doc.tools.deny.slice().sort(), ['chat_history_recent', 'chat_history_search']);

  // 3) capabilities.memory=false + 非空 allow 显式放行 memory_search → 仅 deny 其余 memory_*
  const memDoc = {
    tools: {
      mode: 'allow',
      allow: ['memory_search'],
      capabilities: { memory: false },
    },
  };
  const r3 = migrateLegacyToolCapabilitiesDoc(memDoc);
  assert.equal(r3.changed, true);
  assert.equal('memory' in r3.doc.tools.capabilities, false);
  assert.ok(!r3.doc.tools.deny.includes('memory_search'), '原白名单显式放行的工具不应被加入 deny');
  assert.ok(r3.doc.tools.deny.includes('memory_save'));
  assert.ok(r3.doc.tools.deny.includes('memory_update'));

  // 4) capabilities.stickers=false → 仅 deny 表情包工具，不 deny qqbot_send_file；不改 stickers.enabled
  const stickerDoc = {
    tools: { capabilities: { stickers: false } },
  };
  const r4 = migrateLegacyToolCapabilitiesDoc(stickerDoc);
  assert.equal(r4.changed, true);
  assert.equal(r4.doc.stickers, undefined);
  assert.deepEqual(r4.doc.tools.deny.slice().sort(), ['qqbot_send_sticker', 'qqbot_sticker_save']);
  assert.ok(!r4.doc.tools.deny.includes('qqbot_send_file'));

  // 5) 隐式旧语音关闭：voice.enabled=true 但缺省 tools.capabilities.voice（旧默认 false）→ 保留原禁用，写入 deny
  const implicitVoiceOff = { voice: { enabled: true } };
  const r5 = migrateLegacyToolCapabilitiesDoc(implicitVoiceOff);
  assert.equal(r5.changed, true);
  assert.equal(r5.doc.voice.enabled, true, '必须保持 voice.enabled 原值不变');
  assert.deepEqual(r5.doc.tools.deny, ['qqbot_speak'], '旧版缺省 voice 能力默认关，升级后不能意外打开语音合成');
  assert.equal(migrateLegacyToolCapabilitiesDoc(r5.doc).changed, false, '隐式关闭落进 deny 后幂等');

  // 6) voice.enabled=true + 空 allow 白名单 + 无 capabilities.voice → 同样保留原禁用
  const implicitVoiceEmptyAllow = { voice: { enabled: true }, tools: { mode: 'allow', allow: [] } };
  const r6 = migrateLegacyToolCapabilitiesDoc(implicitVoiceEmptyAllow);
  assert.equal(r6.changed, true);
  assert.equal(r6.doc.voice.enabled, true);
  assert.deepEqual(r6.doc.tools.deny, ['qqbot_speak']);

  // 7) voice.enabled=true + 显式 allow（正名或别名）放行 → 旧版原本放行，不加入 deny
  const voiceAllowedByName = { voice: { enabled: true }, tools: { mode: 'allow', allow: ['qqbot_speak'] } };
  assert.equal(migrateLegacyToolCapabilitiesDoc(voiceAllowedByName).changed, false);
  const voiceAllowedByAlias = { voice: { enabled: true }, tools: { mode: 'allow', allow: ['qqbot_send_voice'] } };
  assert.equal(migrateLegacyToolCapabilitiesDoc(voiceAllowedByAlias).changed, false);

  // 8) voice.enabled=true + capabilities.voice=true → 旧版原本放行，仅删除旧键，不加入 deny
  const voiceExplicitOn = { voice: { enabled: true }, tools: { capabilities: { voice: true, web: true } } };
  const r8 = migrateLegacyToolCapabilitiesDoc(voiceExplicitOn);
  assert.equal(r8.changed, true);
  assert.equal(r8.doc.voice.enabled, true);
  assert.equal('voice' in r8.doc.tools.capabilities, false);
  assert.equal(r8.doc.tools.deny, undefined);

  // 9) 干净的默认配置无需改动
  assert.equal(migrateLegacyToolCapabilitiesDoc({}).changed, false);
  assert.equal(migrateLegacyToolCapabilitiesDoc({ voice: { enabled: false } }).changed, false);

  // 10) 幂等：迁移后再跑一次无变更
  const again = migrateLegacyToolCapabilitiesDoc(r2.doc);
  assert.equal(again.changed, false);
});

test('SQLite v13 → v14 迁移：同时清洗 profiles 与 settings(defaults)，新建机器人不带回旧键', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mig-v14-'));
  try {
    const dbFile = path.join(tmp, 'buddy.db');
    const db = openDbAtVersion(dbFile, 13);
    const now = Date.now();
    db.prepare('INSERT INTO bots(id, name, app_id, app_secret, enabled, cwd, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('bot_1', '旧号', 'app1', 'sec1', 1, tmp, now, now);
    db.prepare('INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
      .run('prf_1', 'bot_1', '默认配置', JSON.stringify({
        voice: { enabled: false },
        messages: { enabled: true },
        tools: { capabilities: { voice: true, messages: false, stickers: true, web: true } },
      }), 1, now, now);
    // 另一份配置档：voice.enabled=true 但未配 tools.capabilities.voice（旧版隐式拒绝 qqbot_speak）
    db.prepare('INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
      .run('prf_2', 'bot_1', '仅开业务语音', JSON.stringify({
        voice: { enabled: true },
        tools: { mode: 'allow', allow: [] },
      }), 0, now, now);
    // 另一份配置档：voice.enabled=true 且显式 tools.capabilities.voice=true（升级到 v15 后必须保持放行）
    db.prepare('INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
      .run('prf_3', 'bot_1', '双开语音', JSON.stringify({
        voice: { enabled: true },
        tools: { capabilities: { voice: true, web: true } },
      }), 0, now, now);
    // 默认配置模板也带有旧 capabilities 键
    db.prepare("INSERT INTO settings(bot_id, key, value) VALUES('', 'defaults', ?)")
      .run(JSON.stringify({
        tools: { capabilities: { voice: true, memory: false, web: true } },
      }));

    assert.equal(schemaVersion(db), 13);
    migrate(db);
    assert.ok(schemaVersion(db) >= 14);

    // 校验已迁移的 profile
    const prf = JSON.parse(db.prepare('SELECT data FROM profiles WHERE id = ?').get('prf_1').data);
    assert.equal(prf.voice.enabled, false, 'voice.enabled 保持原值 false');
    assert.equal(prf.messages.enabled, true, 'messages.enabled 保持原值 true');
    assert.deepEqual(Object.keys(prf.tools.capabilities), ['web']);
    assert.deepEqual(prf.tools.deny.slice().sort(), ['chat_history_recent', 'chat_history_search']);

    const prf2 = JSON.parse(db.prepare('SELECT data FROM profiles WHERE id = ?').get('prf_2').data);
    assert.equal(prf2.voice.enabled, true, 'voice.enabled 保持原值 true');
    assert.deepEqual(prf2.tools.deny, ['qqbot_speak'], '旧版隐式关闭的 qqbot_speak 必须落进 tools.deny');

    // 从 v13 升级且显式开过 capabilities.voice=true 的配置档：升级到 v14 后保持放行
    const prf3 = JSON.parse(db.prepare('SELECT data FROM profiles WHERE id = ?').get('prf_3').data);
    assert.equal(prf3.voice.enabled, true);
    assert.equal('voice' in prf3.tools.capabilities, false);
    assert.equal(prf3.tools.deny, undefined, '原显式开启 capabilities.voice=true 必须保持放行');

    // 校验已迁移的 defaults 模板
    const defaultsRaw = JSON.parse(db.prepare("SELECT value FROM settings WHERE bot_id = '' AND key = 'defaults'").get().value);
    assert.deepEqual(Object.keys(defaultsRaw.tools.capabilities), ['web']);
    assert.ok(defaultsRaw.tools.deny.includes('memory_save'));

    // 新建机器人从 defaults 模板播种，不应再带回任何废弃能力键
    const store = createConfigStore({ db, workspaceRoot: tmp });
    const bot2 = store.createBot({ name: '新号' });
    const bot2Profile = store.listProfiles(bot2.id)[0];
    assert.equal('voice' in (bot2Profile.data.tools?.capabilities || {}), false);
    assert.equal('memory' in (bot2Profile.data.tools?.capabilities || {}), false);
    assert.ok((bot2Profile.data.tools?.deny || []).includes('memory_save'));

    // 再次执行 migrate 幂等
    migrate(db);
    assert.ok(schemaVersion(db) >= 14);
    assert.equal(JSON.parse(db.prepare('SELECT data FROM profiles WHERE id = ?').get('prf_3').data).tools.deny, undefined);

    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

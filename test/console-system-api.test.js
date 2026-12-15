import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, getRuntime } from '../lib/index.js';

function cookieFrom(response) {
  const raw = response.headers.get('set-cookie') || '';
  const first = raw.split(';')[0];
  return first && first.includes('=') ? first : '';
}

test('系统设置：读取 → 改工作区 → 建 bot 落点 → 访问确认 → 清理 / token 重置', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-system-'));
  const ctx = { get: () => undefined, effect: () => () => {} };
  await apply(ctx, {
    dataDir: tmp,
    workspaceRoot: tmp,
    autoStart: false,
    access: { groupAllow: ['startup-group'] },
    console: { enabled: true, host: '127.0.0.1', port: 0, token: 'system-test-token' },
  });
  const rt = getRuntime();
  try {
    const base = 'http://127.0.0.1:' + rt.console.address().port;
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'system-test-token' }),
    });
    assert.equal(login.status, 200);
    const cookie = cookieFrom(login);
    assert.ok(cookie);
    const headers = { cookie, 'content-type': 'application/json', 'X-QQBot-CSRF': '1' };

    // 1) 整机快照
    const info = await (await fetch(base + '/api/system', { headers })).json();
    assert.equal(info.paths.workspaceRoot, tmp);
    assert.ok(info.version);
    assert.ok(info.db.tables && typeof info.db.tables.settings === 'number');
    assert.equal(info.access.c2cMode, 'allowlist');

    // 2) 设置项 + 来源 + 生效方式
    const settings = await (await fetch(base + '/api/system/settings', { headers })).json();
    assert.equal(settings.items.length, 24);
    assert.equal(settings.sources.workspaceRoot, 'startup');
    assert.equal(settings.items.find((item) => item.key === 'access.c2cMode').apply, 'bot-restart');
    assert.equal(settings.items.find((item) => item.key === 'debug').apply, 'hot');

    // 3) 改工作区 + 消息上限 + 白名单（自动 trim/去重）
    const ws2 = path.join(tmp, 'ws2');
    const save = await fetch(base + '/api/system/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ values: { workspaceRoot: ws2, textChunkLimit: 3000, 'access.c2cAllow': ['u1', ' u1 ', 'u2'] } }),
    });
    assert.equal(save.status, 200);
    const saved = await save.json();
    assert.ok(saved.applied.includes('workspaceRoot'));
    assert.deepEqual(saved.values['access.c2cAllow'], ['u1', 'u2']);
    assert.equal(saved.sources.workspaceRoot, 'console');
    assert.equal(saved.workspaceChanged, true);
    assert.equal(rt.paths.workspaceRoot, ws2, 'runtime 工作区应热更');

    // 3.5) 单字段恢复为启动配置
    const resetOne = await (await fetch(base + '/api/system/settings/reset', {
      method: 'POST', headers, body: JSON.stringify({ keys: ['textChunkLimit'] }),
    })).json();
    assert.deepEqual(resetOne.reset, ['textChunkLimit']);
    assert.equal(resetOne.values.textChunkLimit, 4500, '恢复后应回到启动配置');
    assert.equal(resetOne.sources.textChunkLimit, 'startup');

    // 4) 新 bot 落点跟随新工作区
    const botResp = await fetch(base + '/api/bots', {
      method: 'POST', headers,
      body: JSON.stringify({ name: '系统测试号', appId: '1', appSecret: 'x' }),
    });
    assert.equal(botResp.status, 200);
    const bot = await botResp.json();
    assert.ok(String(bot.cwd).startsWith(ws2), '新 bot cwd 应在 ws2 下: ' + bot.cwd);

    // 5) open 模式必须二次确认
    const noConfirm = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { 'access.groupMode': 'open' } }),
    });
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).error.code, 'confirm_required');
    const withConfirm = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { 'access.groupMode': 'open' }, confirm: 'OPEN' }),
    });
    assert.equal(withConfirm.status, 200);
    assert.equal((await withConfirm.json()).values['access.groupMode'], 'open');

    // 6) 非法工作区（文件系统根）拒绝且不落库
    const badWs = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { workspaceRoot: '/' } }),
    });
    assert.equal(badWs.status, 400);
    assert.equal((await badWs.json()).error.code, 'invalid_workspace');
    const afterBad = await (await fetch(base + '/api/system/settings', { headers })).json();
    assert.equal(afterBad.values.workspaceRoot, ws2, '失败的保存不能改值');

    // 7) 清理审计 / 清理媒体 / 目录浏览
    const clean = await (await fetch(base + '/api/actions/system-clean-audit', {
      method: 'POST', headers, body: JSON.stringify({}),
    })).json();
    assert.equal(typeof clean.removed, 'number');
    const media = await (await fetch(base + '/api/actions/system-clean-media', {
      method: 'POST', headers, body: JSON.stringify({}),
    })).json();
    assert.equal(typeof media.removed, 'number');
    const dirs = await (await fetch(base + '/api/system/fs/dirs?path=' + encodeURIComponent(ws2), { headers })).json();
    assert.equal(dirs.path, ws2);
    assert.ok(Array.isArray(dirs.roots) && dirs.roots.length > 0);

    // 8) 人数上限：改成 1 后创建第二个 bot 应 409 max_bots
    const limitSave = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers, body: JSON.stringify({ values: { maxBots: 1 } }),
    });
    assert.equal(limitSave.status, 200);
    const second = await fetch(base + '/api/bots', {
      method: 'POST', headers,
      body: JSON.stringify({ name: '第二个号', appId: '2', appSecret: 'y' }),
    });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error.code, 'max_bots');

    // 8.5) 通用 /api/settings 不允许夹带系统项（必须走系统设置，带校验与二次确认）
    const viaGeneric = await fetch(base + '/api/settings', {
      method: 'PUT', headers,
      body: JSON.stringify({ access: { groupAllow: ['g1'] } }),
    });
    assert.equal(viaGeneric.status, 400);
    assert.equal((await viaGeneric.json()).error.code, 'use_system_settings');

    // 8.6) 被拦 openid：列表 → 一键加白
    rt.accessLog.push({ botId: bot.id, kind: 'group', openid: 'group-openid-1', reason: 'not in allowlist' });
    const info2 = await (await fetch(base + '/api/system', { headers })).json();
    assert.equal(info2.accessDenied[0].openid, 'group-openid-1');
    const allowed = await (await fetch(base + '/api/actions/access-allow', {
      method: 'POST', headers,
      body: JSON.stringify({ botId: bot.id, kind: 'group', openid: 'group-openid-1' }),
    })).json();
    assert.equal(allowed.ok, true);
    assert.equal(allowed.count, 2);
    assert.deepEqual(rt.config.getSettings('').access.groupAllow, ['startup-group', 'group-openid-1']);
    const info3 = await (await fetch(base + '/api/system', { headers })).json();
    assert.equal(info3.accessDenied.length, 0, '加白后应从最近拦截列表移除');
    assert.equal(info3.deploy.autoStart, false, '加白不应改变启动配置里的自动启动开关');
    assert.equal(info3.workspace.root, ws2);
    assert.deepEqual(info3.access.c2cAllow, ['u1', 'u2']);
    assert.equal(Object.hasOwn(rt.config.getGlobalRaw(), 'autoStart'), false);
    assert.equal(Object.hasOwn(rt.config.getGlobalRaw(), 'console'), false);
    assert.equal(Object.hasOwn(rt.config.getGlobalRaw(), 'textChunkLimit'), false);

    // 8.65) 日志级别：保存后热更 logger
    const logSave = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers, body: JSON.stringify({ values: { 'log.level': 'warn' } }),
    });
    assert.equal(logSave.status, 200);
    assert.equal(rt.logger.getLevel(), 'warn');
    await fetch(base + '/api/system/settings', {
      method: 'PUT', headers, body: JSON.stringify({ values: { 'log.level': 'info' } }),
    });

    // 8.7) 控制台会话有效期：保存后热更 auth
    const ttlSave = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers, body: JSON.stringify({ values: { 'console.sessionTtlHours': 24 } }),
    });
    assert.equal(ttlSave.status, 200);
    assert.equal(rt.consoleAuth.sessionTtlMs, 24 * 60 * 60 * 1000);

    // 8.8) 备份 / 列表 / VACUUM / 导出快照
    const backup = await (await fetch(base + '/api/system/backup', {
      method: 'POST', headers, body: JSON.stringify({}),
    })).json();
    assert.equal(backup.ok, true);
    assert.ok(backup.file.endsWith('.db'));
    assert.ok(backup.bytes > 0);
    assert.ok(fs.existsSync(backup.file));
    const backups = await (await fetch(base + '/api/system/backups', { headers })).json();
    assert.ok(backups.items.some((item) => item.path === backup.file));
    const vacuumed = await (await fetch(base + '/api/system/vacuum', {
      method: 'POST', headers, body: JSON.stringify({}),
    })).json();
    assert.equal(vacuumed.ok, true);
    // 快照只含显式覆盖。先给 3.5 中已重置的项设置一个非默认值。
    const beforeExport = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers, body: JSON.stringify({ values: { textChunkLimit: 4200 } }),
    });
    assert.equal(beforeExport.status, 200);
    const exported = await (await fetch(base + '/api/system/export', {
      method: 'POST', headers, body: JSON.stringify({}),
    })).json();
    assert.equal(exported.format, 'qqbot-buddy-export');
    assert.ok(Array.isArray(exported.bots) && exported.bots.length === 1);
    assert.equal(Object.prototype.hasOwnProperty.call(exported.bots[0], 'appSecret'), false);

    // 8.9) 导入配置快照：恢复被改过的全局设置
    const changed = await fetch(base + '/api/system/settings', {
      method: 'PUT', headers, body: JSON.stringify({ values: { textChunkLimit: 5000 } }),
    });
    assert.equal(changed.status, 200);
    const imported = await (await fetch(base + '/api/system/import', {
      method: 'POST', headers, body: JSON.stringify({ snapshot: exported }),
    })).json();
    assert.equal(imported.ok, true);
    assert.ok(imported.globalCount > 0);
    const afterImport = await (await fetch(base + '/api/system/settings', { headers })).json();
    assert.equal(afterImport.values.textChunkLimit, 4200, '导入后应恢复快照里的值');

    // 9) 读取 token（已登录可读，写审计）
    const tokenInfo = await (await fetch(base + '/api/system/token', { headers })).json();
    assert.equal(tokenInfo.token, 'system-test-token');

    // 删除账号后，其他 Bot 的拦截记录不受影响。旧浏览器标签页也不能继续放行。
    const denied = { botId: bot.id, kind: 'group', openid: 'deleted-bot-group' };
    rt.accessLog.push(denied);
    rt.accessLog.push({ ...denied, botId: 'other' });
    const removed = await fetch(base + '/api/bots/' + bot.id, { method: 'DELETE', headers });
    assert.equal(removed.status, 200);
    assert.deepEqual(rt.accessLog.list().map(row => row.botId), ['other']);
    const obsolete = await fetch(base + '/api/actions/access-allow', {
      method: 'POST', headers, body: JSON.stringify(denied),
    });
    assert.equal((await obsolete.json()).error.code, 'bot_not_found');
    assert.ok(!rt.config.getSettings('').access.groupAllow.includes(denied.openid));

    // 10) 重置 token：返回新 token，旧会话立即 401
    const rotate = await (await fetch(base + '/api/actions/console-rotate-token', {
      method: 'POST', headers, body: JSON.stringify({}),
    })).json();
    assert.ok(typeof rotate.token === 'string' && rotate.token.length > 10);
    const stale = await fetch(base + '/api/system', { headers });
    assert.equal(stale.status, 401, '重置 token 后旧会话必须失效');
  } finally {
    try { await rt.console?.stop?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

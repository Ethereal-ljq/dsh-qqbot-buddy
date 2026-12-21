import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../lib/core/db.js';
import { createReplyRoutes } from '../lib/core/reply-routes.js';
import { createMemberAvatars } from '../lib/core/members/avatars.js';
import { createToolFactory } from '../lib/tools/index.js';
import { matchGroups, addActivation } from '../lib/tools/activation.js';
import { requestsAvatarView, requestsAvatarForDrawing, resolveGroupAvatar } from '../lib/qq/avatar-access.js';

const peer = 'group:one';
const target = { scope: 'group', targetId: 'one', msgId: 'first' };
const claim = id => ({ id, source: { kind: 'user' } });
const name = 'qqbot_view_avatar';

test('同群后到的消息不替换已认领的头像，混合回合与结束后不可读', () => {
  const routes = createReplyRoutes();
  const first = { openid: 'first' };
  const second = { openid: 'second' };
  routes.register('a', target, first);
  routes.start(1);
  routes.claim(claim('a'));
  routes.register('b', { ...target, msgId: 'second' }, second);
  assert.equal(routes.avatar(), first);
  assert.deepEqual(routes.target(), target);
  routes.end(1);
  assert.equal(routes.avatar(), null);
  routes.start(2);
  routes.inboxClaimed(2, claim('b'));
  assert.equal(routes.avatar(), null);
  routes.claim(claim('b'));
  assert.equal(routes.avatar(), second);
  routes.claim(claim('from-web'));
  assert.equal(routes.avatar(), null);
  routes.start(3);
  routes.register('c', target, first);
  routes.register('d', target, second);
  routes.claim(claim('c'));
  routes.claim(claim('d'));
  assert.equal(routes.avatar(), null);
});

test('同群后到消息的 turnRecall 不覆盖已认领回合的发言人画像与记忆', () => {
  const routes = createReplyRoutes();
  routes.register('m1', target, null, { turnRecall: { memberText: '【群友】\n- 群友 朝咱：就是当前发言人' } });
  routes.start(1);
  routes.claim(claim('m1'));
  // 回合 1 尚未结束时，群友 B 紧接着发言入队
  routes.register('m2', { ...target, msgId: 'second' }, null, { turnRecall: { memberText: '【群友】\n- 群友 你会说大象话吗：就是当前发言人' } });
  assert.equal(routes.hasTurnRecall(), true);
  assert.match(routes.recall('memberText'), /群友 朝咱/);
  routes.end(1);
  assert.equal(routes.hasTurnRecall(), false);
  routes.start(2);
  routes.claim(claim('m2'));
  assert.equal(routes.hasTurnRecall(), true);
  assert.match(routes.recall('memberText'), /群友 你会说大象话吗/);
});

function rig() {
  const state = { now: 0, appId: 'app', settings: { vision: { provider: 'fixture', model: 'local' } },
    reads: 0, saved: [], calls: [] };
  const avatars = createMemberAvatars({ now: () => state.now, fetchImage: async () => {
    state.reads++;
    await state.onRead?.();
    return new Response(Buffer.from('89504e470d0a1a0a00000000', 'hex'), { headers: { 'content-type': 'image/png' } });
  } });
  const agent = {};
  const routes = createReplyRoutes();
  const member = { botId: 'bot', id: 1, openid: 'self' };
  const token = avatars.remember(member, 'app', 'https://q.qlogo.cn/private-source');
  const avatar = { ...member, token, appId: 'app', peer };
  const record = { agent, peer, replyRoutes: routes, turn: { current: { senderId: 'wrong' } } };
  const botRuntime = { id: 'bot', sessions: new Map([[peer, record]]), readSettingsFor: () => state.settings };
  const runtime = {
    members: { avatars }, config: { getBot: () => ({ appId: state.appId }) },
    oneShot: { async generate(args) {
      state.calls.push(args);
      return state.result ?? { ok: true, text: '一只猫' };
    } },
  };
  const ctx = { get(key) {
    if (key === 'attachments') return { saveImage: async value => {
      state.saved.push(value);
      return { attachmentId: 'fixture' };
    } };
  } };
  const factory = createToolFactory({ runtime, ctx, logger: { warn() {}, info() {} } });
  const groups = matchGroups('看看我的头像，描述一下画面', state.settings);
  addActivation(botRuntime, peer, { groups });
  async function load(scope = peer) {
    const defs = new Map();
    const agentCtx = { tools: { register(def, options) { defs.set(def.name, { ...def, when: options.when }); } } };
    await factory({ agent, runtime: botRuntime, peer: scope, agentCtx, settings: state.settings });
    return defs.get(name);
  }
  function begin(value = avatar) {
    routes.register('m', target, value);
    routes.start(1);
    routes.claim(claim('m'));
  }
  return { state, begin, load, agent, avatar, routes, avatars };
}

test('本人头像仅在群聊按需读取，沿用视觉配置，模型只收到附件引用，输出只有描述', async () => {
  const { state, begin, load, agent } = rig();
  assert.equal(await load('c2c:self'), undefined);
  const tool = await load();
  assert.ok(tool?.when());
  begin();
  assert.equal(state.reads, 0);
  assert.deepEqual(await tool.execute({}, { agent }), { text: '一只猫' });
  assert.equal(state.saved[0].mediaType, 'image/png');
  assert.equal(state.calls[0].provider, 'fixture');
  assert.equal(state.calls[0].model, 'local');
  assert.equal(state.calls[0].botId, 'bot');
  assert.equal(state.calls[0].plugin, 'dsh-qqbot-buddy:vision');
  assert.deepEqual(state.calls[0].images, [{ attachmentId: 'fixture' }]);
  assert.doesNotMatch(JSON.stringify(state.calls), /private-source|openid|qlogo|base64/);
});

test('无来源、错群、错机器人、伪造参数、失效令牌、换绑与过期均不读取', async () => {
  const { state, begin, load, agent, avatar } = rig();
  const tool = await load();
  assert.ok(tool);
  const run = (args = {}, caller = agent) => tool.execute(args, { agent: caller });
  for (const patch of [null, { peer: 'group:two' }, { botId: 'other' }, { openid: 'other' }, { token: 'stale' }]) {
    begin(patch && { ...avatar, ...patch });
    assert.match((await run()).text, /无法|看不到/);
  }
  begin();
  for (const args of [{ openid: 'other' }, { image: '/tmp/x' }, { url: 'https://q.qlogo.cn/x' }]) {
    assert.match((await run(args)).text, /无法|看不到/);
  }
  await run({}, {});
  state.appId = 'rebound';
  await run();
  state.appId = 'app';
  state.now = 86400001;
  await run();
  assert.equal(state.reads, 0);
  assert.equal(state.calls.length, 0);
});

test('关闭识图或下载期间撤权不送模型，模型失败不透传异常详情', async () => {
  for (const change of ['vision', 'deny', 'turn', 'rebind', 'failure']) {
    const { begin, load, agent, state, routes } = rig();
    const tool = await load();
    assert.ok(tool);
    begin();
    if (change === 'vision') state.settings = { tools: { capabilities: { vision: false } } };
    state.onRead = () => {
      if (change === 'deny') state.settings = { tools: { deny: [name] } };
      if (change === 'turn') routes.end(1);
      if (change === 'rebind') state.appId = 'new';
    };
    state.result = { ok: false, error: 'private-source: token private-token' };
    const result = await tool.execute({}, { agent });
    assert.doesNotMatch(result.text, /private/);
    assert.equal(state.calls.length, change === 'failure' ? 1 : 0);
    if (change === 'vision') assert.equal(state.reads, 0);
  }
});

test('头像查看口语判定放宽且不误杀「别人/特别」，明确拒绝仍拦截', () => {
  for (const text of ['我的头像是谁', '我头像帅吗', '看看头像', '别人说我头像像杰洛特，你看像吗', '特别喜欢我的新头像']) {
    assert.equal(requestsAvatarView(text, { scope: 'self' }), true, text);
  }
  for (const text of ['别看我的头像', '不要看头像', '不许分析我的头像']) {
    assert.equal(requestsAvatarView(text, { scope: 'self' }), false, text);
    assert.equal(requestsAvatarView(text, { scope: 'group' }), false, text);
  }
  assert.equal(requestsAvatarView('看看他的头像', { scope: 'self' }), false);
  assert.equal(requestsAvatarView('看看他的头像', { scope: 'group' }), true);
  assert.equal(requestsAvatarForDrawing('用我的头像画一张Q版'), true);
  assert.equal(requestsAvatarForDrawing('用他的头像画一张Q版'), false);
});

test('同群成员头像支持引用/@/昵称并复用本地缓存，严格跨群隔离且 ai_edit 仅限本人', async () => {
  const db = openDb(':memory:');
  try {
    const state = {
      now: 1000,
      appId: 'app',
      settings: { vision: { provider: 'fixture', model: 'local', avatarScope: 'self' } },
      reads: 0,
      calls: [],
    };
    const avatars = createMemberAvatars({
      db,
      now: () => state.now,
      fetchImage: async () => {
        state.reads++;
        return new Response(Buffer.from('89504e470d0a1a0a00000000', 'hex'), { headers: { 'content-type': 'image/png' } });
      },
    });
    const map = new Map([
      ['self', { botId: 'bot', id: 1, openid: 'self', nickname: '老昆' }],
      ['alice', { botId: 'bot', id: 2, openid: 'alice', nickname: '白狼迷' }],
      ['bob', { botId: 'bot', id: 3, openid: 'bob', nickname: '别群路人' }],
    ]);
    db.prepare('INSERT INTO bots (id, name, app_id, app_secret, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, 1)').run('bot', '测试号', 'app', 'secret');
    db.prepare('INSERT INTO members (id, bot_id, openid, nickname, updated_at) VALUES (1, ?, ?, ?, 1)').run('bot', 'self', '老昆');
    db.prepare('INSERT INTO members (id, bot_id, openid, nickname, updated_at) VALUES (2, ?, ?, ?, 1)').run('bot', 'alice', '白狼迷');
    db.prepare('INSERT INTO members (id, bot_id, openid, nickname, updated_at) VALUES (3, ?, ?, ?, 1)').run('bot', 'bob', '别群路人');
    // alice 在 group:one 发过言；bob 只在 group:other 发过言
    db.prepare('INSERT INTO flow_messages (bot_id, peer, message_id, sender_id, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('bot', 'group:one', 'm1', 'alice', '白狼迷', 'hi', 10);
    db.prepare('INSERT INTO flow_messages (bot_id, peer, message_id, sender_id, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('bot', 'group:other', 'm2', 'bob', '别群路人', 'hi', 10);

    const selfToken = avatars.remember(map.get('self'), 'app', 'https://q.qlogo.cn/self');
    const aliceToken = avatars.remember(map.get('alice'), 'app', 'https://q.qlogo.cn/alice');
    avatars.remember(map.get('bob'), 'app', 'https://q.qlogo.cn/bob');
    // 预热 alice 的 SQLite 缓存，再模拟超过 24h 内存过期但 SQLite 30 天内仍有效
    await avatars.read(map.get('alice'), 'app', aliceToken);
    assert.equal(state.reads, 1);
    state.now += 86400001;
    // 刷新内存里的 self 令牌，而 alice 依赖 SQLite 缓存的头像令牌
    const freshSelfToken = avatars.remember(map.get('self'), 'app', 'https://q.qlogo.cn/self');
    assert.ok(freshSelfToken && selfToken);

    const members = { avatars, getByOpenid: (_botId, openid) => map.get(openid) || null };
    const agent = {};
    const routes = createReplyRoutes();
    const record = { agent, peer, replyRoutes: routes };
    const botRuntime = { id: 'bot', sessions: new Map([[peer, record]]), readSettingsFor: () => state.settings };
    const runtime = {
      db,
      members,
      config: { getBot: () => ({ appId: state.appId }) },
      oneShot: {
        async generate(args) {
          state.calls.push(args);
          return { ok: true, text: '看起来像《巫师》的杰洛特' };
        },
      },
    };
    const ctx = { get: (key) => key === 'attachments' ? { saveImage: async () => ({ attachmentId: 'att-1' }) } : undefined };
    const factory = createToolFactory({ runtime, ctx, logger: { warn() {}, info() {} } });
    addActivation(botRuntime, peer, { groups: matchGroups('我的头像是谁', state.settings) });
    const defs = new Map();
    await factory({
      agent,
      runtime: botRuntime,
      peer,
      agentCtx: { tools: { register(def, options) { defs.set(def.name, { ...def, when: options.when }); } } },
      settings: state.settings,
    });
    const tool = defs.get(name);
    routes.register('m', target, {
      ...map.get('self'),
      token: freshSelfToken,
      appId: 'app',
      peer,
      quoteAuthorId: 'alice',
      mentionedOpenids: ['alice'],
    });
    routes.start(1);
    routes.claim(claim('m'));

    // 1) 默认 avatarScope=self：不允许看他人头像
    const denied = await tool.execute({ target: 'quoted' }, { agent });
    assert.match(denied.text, /仅允许查看发言人本人头像/);
    assert.equal(state.calls.length, 0);

    // 2) 开启 avatarScope=group：支持引用、昵称，且命中 SQLite 缓存不新增外网抓取
    state.settings.vision.avatarScope = 'group';
    const byQuote = await tool.execute({ target: 'quoted' }, { agent });
    assert.equal(byQuote.text, '看起来像《巫师》的杰洛特');
    assert.equal(state.reads, 1, '应直接命中 SQLite 30 天本地缓存，不触发新的网络抓取');
    const byName = await tool.execute({ target: '白狼迷' }, { agent });
    assert.equal(byName.text, '看起来像《巫师》的杰洛特');
    assert.equal(state.reads, 1);

    // 3) 跨群严格隔离：bob 只在 group:other 发过言，无论昵称还是 openid 都不可见
    const crossByName = await tool.execute({ target: '别群路人' }, { agent });
    assert.match(crossByName.text, /未在本群发言/);
    const crossById = await tool.execute({ target: 'bob' }, { agent });
    assert.match(crossById.text, /未在本群发言/);

    // 4) 分级授权：ai_edit 即使开启 group 也禁止他人头像；local_toy 允许同群
    const aiEditOther = resolveGroupAvatar({
      db, members, botId: 'bot', appId: 'app', peer, senderId: 'self',
      quoteAuthorId: 'alice', settings: state.settings, target: 'quoted', purpose: 'ai_edit',
    });
    assert.equal(aiEditOther.ok, false);
    assert.equal(aiEditOther.code, 'scope_self_only');

    const localToyOther = resolveGroupAvatar({
      db, members, botId: 'bot', appId: 'app', peer, senderId: 'self',
      quoteAuthorId: 'alice', settings: state.settings, target: 'quoted', purpose: 'local_toy',
    });
    assert.equal(localToyOther.ok, true);
    assert.equal(localToyOther.avatar.openid, 'alice');
  } finally {
    db.close();
  }
});

test('视觉模型留空时 qqbot_view_avatar 优先回落到当前会话或配置档对话模型，不支持图片输入时明确拒答', async () => {
  const { state, begin, load, agent } = rig();
  state.settings = {
    model: { provider: 'magpie-wb', model: 'workbuddy/deepseek-v4.1-flash', reasoningEffort: 'high' },
    vision: { mode: 'llm', provider: '', model: '', reasoningEffort: '' },
  };
  const tool = await load();
  begin();
  assert.deepEqual(await tool.execute({}, { agent }), { text: '一只猫' });
  assert.equal(state.calls[0].provider, 'magpie-wb');
  assert.equal(state.calls[0].model, 'workbuddy/deepseek-v4.1-flash');
  assert.equal(state.calls[0].reasoningEffort, undefined, '回落对话模型时不强行透传主对话的 reasoningEffort');

  // 若会话已切换活跃模型，则优先沿用会话当前模型
  agent.model = { current: () => ({ provider: 'google', model: 'gemini-4-hydrogen' }) };
  assert.deepEqual(await tool.execute({}, { agent }), { text: '一只猫' });
  assert.equal(state.calls[1].provider, 'google');
  assert.equal(state.calls[1].model, 'gemini-4-hydrogen');

  // 目标模型不支持图片输入时返回明确提示，不胡乱猜测
  state.result = { ok: false, text: '', error: '模型不支持图片输入', unsupportedModality: 'image' };
  const unsupported = await tool.execute({}, { agent });
  assert.match(unsupported.text, /不支持图片输入/);
  assert.match(unsupported.text, /不要猜测/);
});

test('主对话模型支持图片输入且非独立视觉模式时，qqbot_view_avatar 直接返回头像图片块给主模型', async () => {
  const { state, begin, load, agent } = rig();
  // 注入支持 image 模态的宿主 llm 与完整 attachment 元数据
  const origSave = state.saved;
  const fullRef = { attachmentId: 'att-avatar-1', mediaType: 'image/png', bytes: 12, width: 64, height: 64 };
  const avatars = createMemberAvatars({ now: () => state.now, fetchImage: async () => (
    new Response(Buffer.from('89504e470d0a1a0a00000000', 'hex'), { headers: { 'content-type': 'image/png' } })
  ) });
  const routes = createReplyRoutes();
  const member = { botId: 'bot', id: 1, openid: 'self' };
  const token = avatars.remember(member, 'app', 'https://q.qlogo.cn/direct-img');
  const avatar = { ...member, token, appId: 'app', peer };
  const liveAgent = { model: { current: () => ({ provider: 'google', model: 'gemini-vision' }) } };
  const record = { agent: liveAgent, peer, replyRoutes: routes };
  const liveSettings = { features: { vision: true }, vision: { mode: 'llm', inlineImages: true } };
  const botRuntime = { id: 'bot', sessions: new Map([[peer, record]]), readSettingsFor: () => liveSettings };
  let oneShotCalls = 0;
  const runtime = {
    members: { avatars },
    config: { getBot: () => ({ appId: 'app' }) },
    oneShot: { async generate() { oneShotCalls++; return { ok: true, text: '不应该走旁路' }; } },
  };
  const ctx = {
    get(key) {
      if (key === 'attachments') return { saveImage: async () => fullRef, imageLimits: { mediaTypes: ['image/png', 'image/jpeg'] } };
      if (key === 'llm') return { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) };
    },
  };
  const factory = createToolFactory({ runtime, ctx, logger: { warn() {}, info() {} } });
  addActivation(botRuntime, peer, { groups: matchGroups('看看我的头像', liveSettings) });
  const defs = new Map();
  await factory({ agent: liveAgent, runtime: botRuntime, peer, agentCtx: { tools: { register(def, opts) { defs.set(def.name, { ...def, when: opts.when }); } } }, settings: liveSettings });
  const tool = defs.get(name);
  routes.register('m', target, avatar);
  routes.start(1);
  routes.claim(claim('m'));

  const out = await tool.execute({}, { agent: liveAgent });
  assert.equal(oneShotCalls, 0, '支持直看图片时不应额外调用旁路 oneShot 视觉模型');
  assert.deepEqual(out.attachment, fullRef);
  const rendered = tool.output.render({}, out);
  assert.equal(rendered.length, 2);
  assert.equal(rendered[0].type, 'text');
  assert.deepEqual(rendered[1], { type: 'image', attachment: fullRef });

  // 切换到独立视觉模式时自动回退到旁路描述
  liveSettings.vision.mode = 'dedicated';
  const fallbackOut = await tool.execute({}, { agent: liveAgent });
  assert.equal(oneShotCalls, 1);
  assert.equal(fallbackOut.attachment, undefined);
  assert.equal(fallbackOut.text, '不应该走旁路');
  assert.ok(origSave);
});

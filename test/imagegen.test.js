import { openDb } from '../lib/core/db.js';
import { createHash } from 'node:crypto';
import { referenceTokens, writeReference } from '../lib/core/bot-references.js';
import { createImageRequests } from '../lib/qq/image-requests.js';
import { createSentTracker } from '../lib/qq/outbound.js';
import { createReplyProbe } from '../lib/qq/middleware.js';
import { createAttachmentPreparer } from '../lib/qq/attachment.js';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { original } from './qq-inbound.fixture.mjs';
import { createSender } from '../lib/qq/sender.js';
import { createCommandMiddleware } from '../lib/qq/commands.js';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolFactory } from '../lib/tools/index.js';
import { addActivation, matchGroups } from '../lib/tools/activation.js';
import { createReplyRoutes } from '../lib/core/reply-routes.js';
import { isToolAllowed } from '../lib/tools/catalog.js';
import { defaults, maskSecretDoc, sanitizeCredentialMerge } from '../lib/core/config/schema.js';

const cfg = { source: 'native', baseUrl: 'https://example.org/v1', model: 'fixture', apiKey: 'private-key', maxImages: 2 };
const native = 'qqbot_generate_image';
const edit = 'qqbot_edit_image';
const ideas = 'qqbot_find_inspiration';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const response = () => Response.json({ data: [{ b64_json: png.toString('base64') }], usage: { total_tokens: 50 } });

test('生图凭据跨地址不继承，配置档读回仅含掩码', () => {
  assert.equal(defaults().imagegen.source, 'external');
  assert.equal(maskSecretDoc({ imagegen: cfg }).imagegen.apiKey, '********');
  const patch = imagegen => sanitizeCredentialMerge({ imagegen: cfg }, { imagegen }).imagegen;
  assert.equal(patch({ baseUrl: 'https://new.example/v1', apiKey: '********' }).apiKey, '');
  assert.equal(patch({ baseUrl: cfg.baseUrl, apiKey: '********' }).apiKey, undefined);
  assert.equal(patch({ baseUrl: 'https://new.example/v1', apiKey: 'next-key' }).apiKey, 'next-key');
});

test('Buddy 原生生图开关与完整配置校验，外部工具不再硬编码放行', () => {
  const settings = { tools: { capabilities: { imagegen: true, image_edit: true } } };
  const names = [native, edit, ideas, 'generate_image', 'generate_images', 'edit_image', 'find_inspiration'];
  const visible = () => names.filter(name => isToolAllowed({ name, settings }));
  // 未开启 Buddy 原生生图时，原生工具不可用；外部工具也不再硬编码归入 imagegen 能力，默认拒绝
  assert.deepEqual(visible(), []);
  settings.imagegen = cfg;
  assert.deepEqual(visible(), names.slice(0, 3));
  for (const baseUrl of ['http://remote.example', 'https://a:b@example.org', 'https://example.org/?key=secret', '']) {
    settings.imagegen = { ...cfg, baseUrl };
    assert.ok(!visible().includes(native));
  }
  settings.imagegen = cfg;
  settings.tools.deny = ['qqbot_send_file'];
  assert.deepEqual(visible(), [ideas]);
  settings.tools.deny = [];
  settings.tools.allow = [native, edit, ideas, 'qqbot_send_file'];
  assert.deepEqual(visible(), names.slice(0, 3));
  settings.tools.capabilities = { imagegen: false, image_edit: false };
  assert.deepEqual(visible(), []);
});

async function rig(t, authority, options = {}) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'buddy-images-'));
  t.after(() => rmSync(mediaDir, { recursive: true, force: true }));
  const peer = 'group:room';
  const target = { scope: 'group', targetId: 'room', msgId: 'original' };
  const agent = {};
  const routes = createReplyRoutes();
  const settings = { imagegen: { ...cfg }, tools: { capabilities: { imagegen: true, image_edit: true } } };
  const record = { agent, replyRoutes: routes };
  const instance = { id: 'bot', sessions: new Map([[peer, record]]), readSettingsFor: () => settings, cwd: join(mediaDir, '..') };
  const files = ['本条第1张','引用第1张'].map((label, i) => {
    const path = join(mediaDir, i + '.png');
    writeFileSync(path, Buffer.concat([png, Buffer.from([i])]));
    return { source: i ? '引用' : '本条', label, path, url: 'https://q.qpic.cn/preview-' + i };
  });
  routes.register('msg', target, null, { senderId: 'me', referenceFiles: files }, authority?.issue());
  routes.start(1);
  routes.claim({ id: 'msg', source: { kind: 'user' } });
  const state = { time: 0, bot: { appId: 'app' }, profile: { id: 'profile' }, requests: [], sent: [], usage: [], files };
  const runtime = { config: { getBot: () => state.bot, resolveProfile: () => ({ profile: state.profile }) },
    oneShot: { recordImage: (...args) => state.usage.push(args) } };
  const attachments = {
    saveImage: async ({ data, mediaType }) => ({ data, mediaType, width: 512, height: 512, ...state.dimensions }),
    readImage: async ref => ({ data: ref.data }),
  };
  const sentTracker = createSentTracker();
  const images = createImageRequests({ botRuntime: instance, runtime, mediaDir, appId: 'app', attachments, authority, sentTracker, ...options,
    downloadReplacement: async opts => state.download(opts),
    fetchImage: async (url, opts) => { state.requests.push({ url, opts }); return state.fetch ? state.fetch() : response(); },
    sendImage: async (target, source) => {
      state.sent.push({ target, source });
      return state.send ? state.send() : { message: { id: 'receipt' } };
    }, now: () => state.time });
  instance.transport = { imageRequests: null };
  t.after(() => images.stop());
  const defs = new Map();
  const factory = createToolFactory({ runtime, ctx: { get: () => attachments }, logger: { warn() {}, info() {} } });
  await factory({ agentCtx: { tools: { register: (def, opts) => defs.set(def.name, { ...def, when: opts.when }) } },
    botId: 'bot', peer, agent, runtime: instance, settings });
  instance.transport.imageRequests = images;
  addActivation(instance, peer, { groups: matchGroups('绘图灵感 画一只猫 参考图', settings) });
  const run = (name, args) => defs.get(name).execute(args, { agent });
  const offer = () => images.offer(routes.target());
  const decide = (panel, extra = {}) => images.decide({ peer, senderId: 'me', target: { ...target, msgId: 'confirm' },
    code: panel.text.match(/确认生图 (\d+)/)[1], ...extra });
  return { state, settings, defs, run, offer, decide, images, routes, runtime, instance, mediaDir, sentTracker };
}

test('P3 撤权再恢复后未重新签发的旧确认码不得扣费，生成途中撤权停止回传', async t => {
  let revision = 1;
  const authority = { stamp: () => revision, issue() {
    const version = revision;
    return { version, current: () => version === revision };
  } };
  for (const before of [true, false]) {
    const r = await rig(t, authority);
    await r.run(native, { prompts: ['红猫', '蓝猫'] });
    const panel = r.offer();
    assert.ok(panel);
    if (before) revision += 2;
    else r.state.fetch = () => { revision++; return response(); };
    await r.decide(panel);
    await r.decide(panel);
    assert.equal(r.state.requests.length, before ? 0 : 1);
    assert.equal(r.state.sent.length, 0);
  }
});

test('灵感不计费，文生图待确认，重入、跨群、他人、错误码均无效，批量逐张交付', async t => {
  const r = await rig(t);
  assert.match((await r.run(ideas, { query: '风景' })).text, /山谷/);
  assert.equal(r.offer(), null);
  assert.match((await r.run(native, { prompts: ['1','2','3'] })).text, /上限/);
  assert.ok(r.defs.get(native).when());
  await r.run(native, { prompts: ['红猫','蓝猫'] });
  const panel = r.offer();
  assert.deepEqual(panel.keyboard.content.rows[0].buttons.map(b => b.render_data.label), ['确认生成','修改需求','取消']);
  assert.match(panel.markdown, /红猫/);
  assert.match(panel.markdown, /## 请确认生图 · 2 张\nfixture · 默认尺寸 · 草稿 \d{6}\n## 将提交的提示词\n> 第1张 · 红猫\n> 第2张 · 蓝猫\n\n限本人 · 5 分钟有效 · 可能计费$/);
  assert.doesNotMatch(JSON.stringify(panel), /private-key|example.org/);
  for (const extra of [{ peer: 'group:another' }, { senderId: 'someone' }, { code: '000000' }]) {
    assert.match(await r.decide(panel, extra), /没有匹配/);
  }
  assert.equal(r.state.requests.length, 0);
  const [success, repeated] = await Promise.all([r.decide(panel), r.decide(panel)]);
  assert.equal(success, '');
  assert.match(repeated, /没有匹配/);
  assert.equal(r.state.sent.length, 2);
  assert.deepEqual(r.state.requests.map(({ url, opts }) => {
    assert.equal(url, cfg.baseUrl + '/images/generations');
    assert.equal(opts.headers.Authorization, 'Bearer private-key');
    assert.equal(opts.redirect, 'error');
    return JSON.parse(opts.body);
  }), ['红猫','蓝猫'].map(prompt => ({ model: 'fixture', prompt, n: 1 })));
  assert.equal(r.state.sent[0].target.msgId, 'confirm');
  assert.deepEqual(r.state.sent[0].source.buffer, png);
  assert.equal(r.state.usage[0][3].totalTokens, 50);
});

// 两帧，先红后蓝。模拟 QQ 附件名和真实格式不一致的表情包。
const gif = Buffer.from('R0lGODlhAQABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFDAAAACwAAAAAAQABAAACAkwBACH5BAUMAAAALAAAAAABAAEAgExpcQAA/wICTAEAOw==', 'base64');

test('引用 GIF 表情包按文件内容提取首帧，面板明示，确认后只上传静态原图和角色图', async t => {
  const r = await rig(t);
  writeFileSync(r.state.files[1].path, gif);
  const result = await r.run(edit, { prompt: '合成', references: [2,1] });
  const sharp = await import('sharp').then(m=>m.default, () => null);
  if (!sharp) {
    assert.match(result.text, /GIF.*静态/);
    assert.equal(r.offer(), null);
    return;
  }
  assert.match(result.text, /已准备绘图/);
  const panel = r.offer();
  assert.match(panel.markdown, /图1 · 引用第1张.*GIF 首帧/);
  assert.doesNotMatch(panel.markdown, /preview-1/);
  assert.equal(r.state.requests.length, 0);
  assert.equal(await r.decide(panel), '');
  const images = r.state.requests[0].opts.body.getAll('image[]');
  assert.equal(images.length, 2);
  assert.equal(images[0].type, 'image/png');
  assert.deepEqual([...await sharp(await images[0].bytes()).removeAlpha().raw().toBuffer()], [255,0,0]);
  assert.equal((await images[1].bytes()).at(-1),0);
});

test('损坏的 GIF 不生成草稿，不调用绘图端', async t => {
  const r = await rig(t);
  writeFileSync(r.state.files[1].path, gif.subarray(0,12));
  const result = await r.run(edit, { prompt:'合成', references:[2] });
  assert.match(result.text,/GIF.*静态/);
  assert.equal(r.offer(),null);
  assert.equal(r.state.requests.length,0);
});

test('多图引用按指定顺序送 edits，确认前不出站，原文件被替换也不更改附件', async t => {
  const r = await rig(t);
  assert.match((await r.run(edit, { prompt: '红色', references: [3] })).text, /没有找到/);
  await r.run(edit, { prompt: '合成', references: [2, 1] });
  const panel = r.offer();
  assert.match(panel.markdown, /图1 · 引用第1张.*preview-1.*图2 · 本条第1张.*preview-0/s);
  assert.match(panel.text, /图1 · 引用第1张\n图2 · 本条第1张/);
  assert.doesNotMatch(panel.text, /qpic|preview-/);
  assert.equal(r.state.requests.length, 0);
  writeFileSync(r.state.files[1].path, 'other');
  assert.equal(await r.decide(panel), '');
  const [{ url, opts }] = r.state.requests;
  assert.equal(url, cfg.baseUrl + '/images/edits');
  assert.equal(opts.body.get('prompt'), '合成');
  assert.deepEqual(await Promise.all(opts.body.getAll('image[]').map(async b => (await b.bytes()).at(-1))), [1, 0]);
  assert.equal(r.state.sent.length, 1);
});

test('多张候选图未指明编号时不默认选择第一张，模型必须明确选择或追问', async t => {
  const r = await rig(t);
  const answer = await r.run(edit, { prompt: '背景换成雪景' });
  assert.match(answer.text, /追问/);
  assert.match(answer.text, /1=本条第1张.*2=引用第1张/);
  assert.doesNotMatch(answer.text, /qpic|preview-|\.png/);
  assert.equal(r.offer(), null);
  assert.equal(r.state.requests.length, 0);
  await r.run(edit, { prompt: '背景换成雪景', references: [2] });
  const panel = r.offer();
  assert.match(panel.markdown, /preview-1/);
  assert.doesNotMatch(panel.markdown, /preview-0/);
});

test('取消、过期、撤权、换绑、切换配置档和停机均使请求失效', async t => {
  for (const action of ['cancel', 'expired', 'denied', 'rebind', 'profile', 'stop', 'source', 'secret']) {
    const r = await rig(t);
    await r.run(native, { prompts: ['cat'] });
    const panel = r.offer();
    r.routes.end(1);
    if (action === 'expired') r.state.time += 300000;
    if (action === 'denied') r.settings.tools.deny = [native];
    if (action === 'rebind') r.state.bot.appId = 'another';
    if (action === 'profile') r.state.profile.id = 'another';
    if (action === 'source') r.settings.imagegen.source = 'external';
    if (action === 'secret') r.settings.imagegen.apiKey = 'new';
    if (action === 'stop') r.images.stop();
    assert.ok(await r.decide(panel, { cancel: action === 'cancel' }));
    assert.match(await r.decide(panel), /没有匹配/);
    assert.equal(r.state.requests.length, 0);
  }
});

test('不跟随响应中的 URL，异常和未知送达不泄漏、不重试，批量中途撤权停止发送', async t => {
  for (const action of ['url','invalid','limit','timeout','unknown','send','revoke','badImage','oversize']) {
    const r = await rig(t);
    r.state.fetch = async () => {
      if (action === 'revoke') r.settings.tools.deny = ['qqbot_send_file'];
      if (action === 'limit') return new Response('private-key', { status: 429 });
      if (action === 'url') return Response.json({ data: [{ url: 'https://example.org/private-key' }] });
      if (action === 'invalid') return new Response('private-key');
      if (action === 'oversize') return new Response('x', { headers: { 'Content-Length': '20000000' } });
      if (action === 'badImage') return Response.json({ data: [{ b64_json: 'YWJj' }] });
      if (action === 'timeout') throw new DOMException('private-key', 'TimeoutError');
      return response();
    };
    if (action === 'unknown') r.state.send = () => ({ upload: { file_info: 'a' } });
    if (action === 'send') r.state.send = () => { throw new Error('private-key'); };
    await r.run(native, { prompts: ['1','2'] });
    const result = await r.decide(r.offer());
    assert.ok(result);
    assert.doesNotMatch(result, /private-key/);
    assert.equal(r.state.requests.length, 1);
    assert.equal(r.state.sent.length, ['unknown', 'send'].includes(action) ? 1 : 0);
  }
});

test('参考图不接受符号链接，非 QQ 来源不进消息面板', async t => {
  const r = await rig(t);
  const first = r.state.files[0];
  symlinkSync(first.path, first.path + '-link');
  first.path += '-link';
  assert.match((await r.run(edit, { prompt: '黑白', references: [1] })).text, /无法读取/);
  r.state.files[1].url = 'https://other.example/a.png';
  await r.run(edit, { prompt: '![x](https://example.org)', references: [2] });
  const panel = r.offer();
  assert.doesNotMatch(panel.markdown, /other.example|!\[/);
  assert.equal(await r.decide(panel), '');
  assert.ok(r.state.requests[0].opts.body.get('image'));
});

test('确认面板与附件下载一样将 QQ 的双斜线地址补全为 HTTPS', async t => {
  const r = await rig(t);
  r.state.files[0].url = '//multimedia.nt.qq.com.cn/download?fileid=fixture&spec=0';
  await r.run(edit, { prompt: '黑白', references: [1] });
  const panel = r.offer();
  assert.ok(panel.markdown.includes('(https:' + r.state.files[0].url + ')'));
  assert.doesNotMatch(panel.text, /fileid/);
  assert.doesNotMatch(panel.withoutPreview, /fileid/);
});

test('按钮权限和 Markdown 格式分别降级，保留可手工确认的文字，未知送达不重发', async t => {
  const r = await rig(t);
  await r.run(edit, { prompt: '红色', references: [1] });
  const panel = r.offer();
  for (const unknown of [false, true]) {
    const calls = [];
    const sender = createSender({ getBot: () => ({ send: async opts => {
      calls.push(opts);
      if (unknown) throw new Error('ETIMEDOUT');
      if (opts.markdown) throw Object.assign(new Error('format'), { code: 22006 });
      return { id: 'ok' };
    } }), logger: { warn() {}, info() {}, debug() {} } });
    await sender.sendMarkdown({ scope: 'group', targetId: 'room', msgId: 'one' }, panel.text, { panel });
    assert.equal(calls.length, unknown ? 1 : 3);
    assert.ok(calls[0].keyboard);
    if (!unknown) {
      assert.equal(calls[1].keyboard, undefined);
      assert.match(calls[2].content, /确认生图/);
      assert.doesNotMatch(calls[2].content, /preview-0/);
    }
  }
});

test('新确认消息替换旧消息，旧回执迟到不撤销新请求，未送达时撤销本次请求', async t => {
  const r = await rig(t);
  const offer = async () => {
    await r.run(native, { prompts: ['cat'] });
    return r.offer();
  };
  const old = await offer();
  const current = await offer();
  old.revoke();
  assert.match(await r.decide(old), /没有匹配/);
  assert.equal(await r.decide(current), '');
  const failed = await offer();
  failed.revoke();
  assert.match(await r.decide(failed), /没有匹配/);
  assert.equal(r.state.requests.length, 1);
});

test('QQ 拒绝链接时保留按钮，拒绝按钮时保留预览，禁言时不重发，错误不暴露链接', async t => {
  const r = await rig(t);
  await r.run(edit, { prompt: '红色', references: [1] });
  const panel = r.offer();
  for (const code of [40054010, 304037, 40054002]) {
    const calls = [], logs = [];
    const sender = createSender({ getBot: () => ({ send: async opts => {
      calls.push(opts);
      if (calls.length === 1) throw Object.assign(new Error('https://q.qpic.cn/preview-0'), { code });
      return { id: 'ok' };
    } }), logger: { warn: message => logs.push(message), info() {}, debug() {} } });
    const result = await sender.sendMarkdown({ scope: 'group', targetId: 'room', msgId: 'one' }, panel.text, { panel });
    assert.doesNotMatch(JSON.stringify([logs, result]), /preview-0/);
    if (code === 40054002) {
      assert.equal(calls.length, 1);
      assert.equal(result.ok, false);
    } else {
      assert.equal(calls.length, 2);
      assert.equal(Boolean(calls[1].keyboard), code === 40054010);
      assert.equal(calls[1].markdown.content.includes('preview-0'), code === 304037);
      if (code === 304037) assert.match(calls[1].markdown.content, /确认生图.*取消生图/);
    }
  }
});

function revisionCommand(r) {
  let sent = 0;
  return async (text, { senderId = 'me', groupOpenid = 'room', ok = true, attachments, quote, msgIdx, quoteOtherAuthor, mentioned = false } = {}) => {
    const replies = [];
    const commands = createCommandMiddleware({ imageRequests: r.images, logger: { warn() {} },
      getSender: () => ({ sendMarkdown: async (target, body, opts) => {
        replies.push({ target, body, panel: opts?.panel });
        return { ok, result: { ext_info: { ref_idx: 'sent-' + ++sent } } };
      } }) });
    let stopped = false;
    await commands({ message: { content: '<@123> ' + text, kind: 'group', groupOpenid, senderId, attachments, msgIdx, quoteOtherAuthor }, state: { quote, mention: { wasMentioned: mentioned } },
      replyTarget: { scope: 'group', targetId: groupOpenid, msgId: 'update' }, stop() { stopped = true; } },
      () => assert.fail('修改命令不能进入对话模型'));
    assert.ok(stopped);
    assert.equal(replies.length, 1);
    return replies[0];
  };
}

test('修改需求仅预填指令，修改后保留原始附件，旧码和重复修改失效，最终请求与预览一致', async t => {
  const r = await rig(t);
  r.state.files.splice(0, 1);
  await r.run(edit, { prompt: '冬天的山谷' });
  const panel = r.offer();
  const action = panel.keyboard.content.rows[0].buttons[1].action;
  assert.equal(action.enter, false);
  assert.match(action.data, /^修改需求 [0-9]{6} /);
  for (const body of [panel.text, panel.markdown, panel.withoutPreview, panel.withoutKeyboard, panel.withoutBoth]) {
    if (body === panel.text) assert.match(body, /将提交的提示词\n冬天的山谷\n\n限本人 · 5 分钟有效 · 可能计费/);
    else assert.match(body, /## 将提交的提示词\n> 冬天的山谷\n\n限本人 · 5 分钟有效 · 可能计费/);
    assert.match(body, /请确认改图 · 1 张\nfixture · 默认尺寸/);
    if (body === panel.markdown || body === panel.withoutPreview) {
      assert.ok(!body.includes(action.data.trim()));
      assert.match(body, /可能计费$/);
    }
    else assert.ok(body.includes(action.data.trim()));
  }
  const revise = revisionCommand(r);
  for (const other of [{ senderId: 'other' }, { groupOpenid: 'else' }]) {
    assert.match((await revise(action.data + '其他图', other)).body, /没有匹配/);
  }
  assert.match((await revise(action.data)).body, /没收到修改文字或新图/);
  assert.match((await revise(action.data + 'x'.repeat(1501))).body, /1500/);
  writeFileSync(r.state.files[0].path, 'replaced');
  const answer = await revise(action.data + '重写 春日的山谷，保留落日');
  assert.equal(answer.target.msgId, 'update');
  assert.match(answer.panel.markdown, /\n> 春日的山谷，保留落日\n\n限本人 · 5 分钟有效 · 可能计费/);
  assert.match(answer.panel.markdown, /preview-1/);
  assert.doesNotMatch(answer.body, /冬天|qpic/);
  assert.match((await revise(action.data + '重复')).body, /没有匹配/);
  assert.match(await r.decide(panel), /没有匹配/);
  assert.equal(r.state.requests.length, 0);
  assert.equal(await r.decide(answer.panel), '');
  const body = r.state.requests[0].opts.body;
  assert.equal(body.get('prompt'), '春日的山谷，保留落日');
  assert.equal((await body.get('image').bytes()).at(-1), 1);
});

test('批量修改需指定序号，支持补充，过期、撤权和修改面板发送失败时不能生成', async t => {
  for (const mode of ['expired','deny','failed','success']) {
    const r = await rig(t);
    await r.run(native, { prompts: ['森林','湖泊'] });
    const panel = r.offer();
    const prefix = panel.keyboard.content.rows[0].buttons[1].action.data;
    const revise = revisionCommand(r);
    assert.match((await revise(prefix + '补充 雪景')).body, /第几张/);
    if (mode === 'expired') r.state.time += 300000;
    if (mode === 'deny') r.settings.tools.deny = [native];
    const answer = await revise(prefix + '第2张 补充 黄昏', { ok: mode !== 'failed' });
    if (mode === 'success') {
      assert.equal(await r.decide(answer.panel), '');
      assert.deepEqual(r.state.requests.map(x => JSON.parse(x.opts.body).prompt), ['森林','湖泊，黄昏']);
    } else {
      if (mode === 'failed') assert.match(await r.decide(answer.panel), /没有匹配/);
      else assert.equal(answer.panel, undefined);
      assert.ok(await r.decide(panel));
      assert.equal(r.state.requests.length, 0);
    }
  }
});

async function identityRig(t) {
  const r = await rig(t);
  const db = r.runtime.db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,app_id,created_at,updated_at) VALUES('bot','Bot','app',1,1)");
  const bot = { id: 'bot', appId: 'app' };
  for (const [slot, n] of [['portrait', 2], ['fullBody', 3]]) {
    writeReference(db, bot, slot, '', { type: 'image/png', bytes: Buffer.concat([png, Buffer.from([n])]) });
  }
  r.state.files.splice(1);
  r.start = async (opts = { botReference: 'portrait' }) => {
    const args = { prompt: '保留笑容', ...opts };
    if (args.botReference === undefined) delete args.botReference;
    assert.match((await r.run(edit, args)).text, /已准备/);
    return r.offer();
  };
  return r;
}

const inputOrder = async r => Promise.all(r.state.requests.at(-1).opts.body.getAll('image[]').map(async b => (await b.bytes()).at(-1)));
const revisePrefix = panel => panel.keyboard.content.rows[0].buttons[1].action.data;

test('修改需求在图号和预设形象之间不输入空格也能切换，不覆盖提示词', async t => {
  const r = await identityRig(t);
  const revise = revisionCommand(r);
  const first = await r.start();
  const full = await revise(revisePrefix(first) + '替换图2全身形象');
  assert.match(full.body, /图2 · Bot 全身形象/);
  assert.match(full.body, /保留笑容/);
  const back = await revise(revisePrefix(full.panel) + '替换图2标准形象');
  assert.match(back.body, /图2 · Bot 标准形象/);
  assert.equal(r.state.requests.length, 0);
});

test('指定 botReference 追加当前机器人形象，图号与实际顺序一致，单次切全身形象不改默认', async t => {
  const r = await identityRig(t);
  assert.ok(matchGroups('把图片改成你', r.settings).includes('image_edit'));
  const old = await r.start();
  assert.match(old.text, /图1 · 本条第1张.*图2 · Bot 标准形象.*以图2为角色形象参考/s);
  const { panel } = await revisionCommand(r)(revisePrefix(old) + '替换图2 全身形象');
  assert.match(panel.text, /图2 · Bot 全身形象/);
  assert.match(await r.decide(old), /没有匹配/);
  assert.equal(r.state.requests.length, 0);
  assert.equal(await r.decide(panel), '');
  assert.deepEqual(await inputOrder(r), [0, 3]);
  assert.ok(panel.text.includes(r.state.requests[0].opts.body.get('prompt')));
  assert.equal(await r.decide(await r.start()), '');
  assert.deepEqual(await inputOrder(r), [0, 2]);
});

test('临时替换只取本人明确给出的单张图，越权和错误图号不下载，换图期间不能确认', async t => {
  const r = await identityRig(t);
  const panel = await r.start();
  const command = revisePrefix(panel) + '替换图2';
  const revise = revisionCommand(r);
  const quote = { attachments: [{ contentType: 'image', url: 'https://q.qpic.cn/replacement' }] };
  let downloads = 0;
  const gate = Promise.withResolvers();
  r.state.download = async ({ attachments }) => {
    downloads++;
    assert.equal(attachments[0].url, quote.attachments[0].url);
    await gate.promise;
    const localPath = join(r.mediaDir,'new.png');
    writeFileSync(localPath,Buffer.concat([png, Buffer.from([4])]));
    return [{ localPath }];
  };
  assert.match((await revise(command, { senderId: 'other', quote })).body, /没有匹配/);
  assert.match((await revise(revisePrefix(panel) + '替换图3', { quote })).body, /图号/);
  assert.match((await revise(command)).body, /一张/);
  assert.equal(downloads, 0);
  const revision = revise(command, { quote });
  assert.match(await r.decide(panel), /正在修改/);
  gate.resolve();
  const updated = (await revision).panel;
  assert.match(updated.markdown, /图2 · 引用替换图.*replacement/s);
  assert.equal(await r.decide(updated), '');
  assert.deepEqual(await inputOrder(r), [0, 4]);
  assert.equal(downloads, 1);
});

test('移除默认形象后旧请求失效，普通修图不追加角色', async t => {
  const r = await identityRig(t);
  const panel = await r.start();
  const db = r.runtime.db;
  writeReference(db, { id:'bot', appId:'app' }, 'portrait', referenceTokens(db, 'bot').portrait, null);
  assert.match(await r.decide(panel), /变化/);
  assert.match((await r.run(edit, { prompt:'修图', botReference:'portrait' })).text, /未设置/);
  assert.equal(r.state.requests.length, 0);
  assert.doesNotMatch((await r.start({ botReference: undefined })).text, /Bot 标准形象|图2/);
});

test('获取本人头像仅限当前请求，不能传入他人标识，取图和确认之间撤权失效', async t => {
  for (const revoke of [false, true]) {
    const r = await rig(t);
    let reads = 0;
    r.runtime.members = { avatars: { token: () => 'current', read: async () => { reads++; return { bytes: png }; } } };
    const name = 'qqbot_get_avatar';
    addActivation(r.instance, 'group:room', { groups: ['avatar'] });
    assert.match((await r.run(name, {})).text, /无法/);
    const avatar = { token:'current', botId:'bot', appId:'app', openid:'me', peer:'group:room', id:1 };
    r.routes.register('avatar', r.routes.target(), avatar, { senderId: 'me' });
    r.routes.start(2);
    r.routes.claim({ id:'avatar', source:{kind:'user'} });
    assert.match((await r.run(name, {})).text, /无法/);
    avatar.forDrawing = true;
    assert.match((await r.run(name, { openid: 'other' })).text, /无法/);
    assert.equal(reads, 0);
    assert.match((await r.run(name, {})).text, /已取得/);
    assert.equal(reads, 1);
    await r.run(edit, { prompt:'水彩', useAvatar:true });
    const panel = r.offer();
    assert.match(panel.text, /图1 · 发言人本人头像/);
    assert.doesNotMatch(JSON.stringify(panel), /current|openid|qlogo/);
    if (revoke) r.settings.tools.deny = [name];
    await r.decide(panel);
    assert.equal(r.state.requests.length, revoke ? 0 : 1);
  }
});

test('自然语言同时改角色和画面，只给当前会话模型草稿文本，确认前不绘图', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  const revise = revisionCommand(r);
  const calls = [];
  r.instance.sessions.get('group:room').agent.model = { current: () => ({ provider: 'chat', model: 'current' }) };
  r.runtime.oneShot.generate = async args => {
    calls.push(args);
    return { ok: true, text: JSON.stringify({ prompts: ['保留笑容，背景改成黄昏'], replace: { number: 2, source: 'fullBody' } }) };
  };
  const request = revisePrefix(first) + '换成你的全身形象，背景改成黄昏';
  assert.match((await revise(request, { senderId: 'other' })).body, /没有匹配/);
  assert.equal(calls.length, 0);
  const { panel } = await revise(request);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.plugin, 'dsh-qqbot-buddy:image-revision');
  assert.equal(call.botId, 'bot');
  assert.equal(call.provider, 'chat');
  assert.equal(call.model, 'current');
  assert.equal(call.images, undefined);
  assert.doesNotMatch(call.prompt, /qpic|private-key|example.org|group:room|\.png|修改需求/);
  assert.deepEqual(JSON.parse(call.prompt).prompts, ['保留笑容']);
  assert.match(panel.markdown, /已更换图2并更新提示词.*原图.*全身形象（角色参考）.*保留笑容，背景改成黄昏/s);
  assert.match(await r.decide(first), /没有匹配/);
  assert.equal(r.state.requests.length, 0);
  assert.equal(await r.decide(panel), '');
  assert.deepEqual(await inputOrder(r), [0, 3]);
  assert.ok(panel.text.includes(r.state.requests[0].opts.body.get('prompt')));
});

test('澄清、异常结果、越界或下载失败不改草稿，直接指令仍可使用', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  const revise = revisionCommand(r);
  const prefix = revisePrefix(first);
  r.runtime.oneShot.generate = async () => ({ ok:false });
  assert.match((await revise(prefix + '再改成水彩')).body, /模型暂时没有返回结果，原草稿已保留/);
  for (const plan of [{ clarify: true }, { prompts: ['a','b'] }, { confirm: true, prompts: ['test'] },
    { replace: { number: 3, source: 'fullBody' } }, { replace: { number: 2, source: 'attachment' } },
    { replace: { number: 2, source: 'https://example.org' } }, 'malformed']) {
    r.runtime.oneShot.generate = async () => ({ ok: true, text: typeof plan === 'string' ? plan : JSON.stringify(plan) });
    assert.match((await revise(prefix + '换成那个')).body, /原草稿已保留/);
  }
  r.runtime.oneShot.generate = async () => ({ ok: true, text: JSON.stringify({ prompts:['不应生效'],replace:{ number:2,source:'attachment' } }) });
  r.state.download = async () => [];
  assert.match((await revise(prefix + '换成这张，改成蓝色', { quote: { attachments: [{contentType:'image',url:'https://q.qpic.cn/new'}] } })).body, /无法读取/);
  const back = await revise(prefix + '修改图2全身形象');
  assert.match(back.body, /Bot 全身形象.*保留笑容/s);
  assert.doesNotMatch(back.body, /不应生效/);
  assert.equal(r.state.requests.length, 0);
});

test('修改期间允许取消，迟到的对话模型结果不能重新打开草稿', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  const gate = Promise.withResolvers();
  r.runtime.oneShot.generate = () => gate.promise;
  const pending = revisionCommand(r)(revisePrefix(first) + '只改背景');
  assert.match(await r.decide(first), /正在修改/);
  assert.match(await r.decide(first, { cancel: true }), /已取消/);
  gate.resolve({ ok: true, text: '{"prompts":["新背景"]}' });
  assert.match((await pending).body, /没有匹配/);
  assert.equal(r.state.requests.length, 0);
});

test('一次修改可以引用新图并调整画风，不把引用地址提供给对话模型', async t => {
  const r = await identityRig(t);
  const panel = await r.start();
  const url = 'https://q.qpic.cn/replacement';
  const quote = { attachments: [{ contentType: 'image/jpeg', url }] };
  let draft;
  r.runtime.oneShot.generate = async args => {
    draft = JSON.parse(args.prompt);
    return { ok:true, text: JSON.stringify({ prompts:['水彩画风，保留笑容'], replace:{number:2, source:'attachment'} }) };
  };
  r.state.download = async ({ attachments }) => {
    assert.equal(attachments[0].url, url);
    const localPath = join(r.mediaDir, 'new.png');
    writeFileSync(localPath, Buffer.concat([png, Buffer.from([8])]));
    return [{ localPath }];
  };
  const updated = (await revisionCommand(r)(revisePrefix(panel) + '图2用我引用的这张，风格改成水彩', { quote })).panel;
  assert.ok(draft.available.includes('attachment'));
  assert.ok(!JSON.stringify(draft).includes(url));
  assert.match(updated.markdown, /图2 · 引用替换图（角色参考）.*水彩画风，保留笑容/s);
  assert.match(updated.withoutBoth, /确认生图.*取消生图/);
  assert.doesNotMatch(updated.withoutBoth, /qpic/);
  assert.equal(r.state.requests.length,0);
  assert.equal(await r.decide(updated), '');
  assert.deepEqual(await inputOrder(r), [0,8]);
});

test('自然语言可只改画面，连续修改基于最新草稿，批量张数不变', async t => {
  const r = await rig(t);
  await r.run(native, { prompts:['远山','湖面'] });
  const initial = r.offer();
  const drafts = [];
  r.runtime.oneShot.generate = async args => {
    const draft = JSON.parse(args.prompt);
    drafts.push(draft);
    return { ok:true, text:JSON.stringify({ prompts: [draft.prompts[0], draft.prompts[1] + (drafts.length === 1 ? '晚霞' : '水彩')] }) };
  };
  const revise = revisionCommand(r);
  const { panel } = await revise(revisePrefix(initial) + '第二张加上晚霞');
  const updated = await revise(revisePrefix(panel) + '再把第二张画成水彩');
  assert.deepEqual(drafts[1].prompts, ['远山','湖面晚霞']);
  assert.deepEqual(drafts[1].available, []);
  assert.match(updated.body, /已更新提示词.*第1张 · 远山.*第2张 · 湖面晚霞水彩/s);
  assert.equal(r.state.requests.length, 0);
});

test('长图按比例限制预览高度，多图合计不超过 280px，原图不缩放提交', async t => {
  const r = await rig(t);
  r.state.dimensions = { width: 1080, height: 2373 };
  r.state.files.splice(1);
  await r.run(edit, { prompt: '保留构图' });
  const panel = r.offer();
  assert.match(panel.markdown, /!\[#109px #240px\]/);
  assert.doesNotMatch(panel.markdown, /确认生图 \d|修改需求 \d|取消生图 \d/);
  assert.match(panel.withoutKeyboard, /修改需求 \d{6}.*确认生图 \d{6}.*取消生图 \d{6}/s);
  assert.equal(await r.decide(panel), '');
  assert.deepEqual(Buffer.from(await r.state.requests[0].opts.body.get('image').bytes()), Buffer.concat([png, Buffer.from([0])]));
  const multi = await rig(t);
  await multi.run(edit, {prompt:'合成',references:[1,2]});
  assert.match(multi.offer().markdown, /!\[#140px #140px\]/);
});

test('拼版限定本轮目标，只有回执明确才移除内嵌图，不会占用确认面板的最后一个回复名额', async t => {
  for (const mode of ['off', 'success', 'timeout', 'uploadOnly', 'noCodec', 'last', 'revoked', 'wrongGroup']) {
    const r = await identityRig(t);
    r.settings.imagegen.referenceSheet = mode !== 'off';
    const panel = await r.start();
    const target = { scope: 'group', targetId: mode === 'wrongGroup' ? 'other' : 'room', msgId: 'original' };
    const calls = [];
    const bot = {
      async sendImage(dest, source) {
        calls.push({ dest, source });
        if (mode === 'timeout') throw Error('timeout');
        if (mode === 'uploadOnly') return { upload: { file_info: 'upload' } };
        return { message: { id: 'preview' } };
      },
      async send(opts) { calls.push(opts); return { id: 'confirmation' }; },
    };
    if (mode === 'off') assert.equal(panel.renderSheet, undefined);
    else panel.renderSheet = async () => {
      if (mode === 'revoked') panel.revoke();
      if (mode === 'noCodec') throw Error('optional codec missing');
      return Buffer.from('sheet');
    };
    const sender = createSender({ getBot: () => bot, logger:{ warn(){} }, limits:{ group:{limit:mode === 'last' ? 1 : 5} } });
    const res = await sender.sendMarkdown(target, panel.text, { panel });
    if (mode === 'wrongGroup' || mode === 'revoked') {
      assert.equal(res.ok, false);
      assert.equal(calls.length, 0);
      continue;
    }
    assert.equal(res.ok, true);
    assert.equal(calls.length, ['success','timeout','uploadOnly'].includes(mode) ? 2 : 1);
    if (calls.length > 1) assert.deepEqual(calls[0].dest, target);
    assert.equal(calls.at(-1).markdown.content.includes('preview-0'), mode !== 'success');
    assert.match(calls.at(-1).markdown.content, /## 将提交的提示词\n> 以图2为角色形象参考，.*保留笑容\n\n限本人 · 5 分钟有效 · 可能计费/);
    assert.ok(calls.at(-1).keyboard);
    assert.equal(r.state.requests.length, 0);
    if (mode === 'success') {
      const revised = await revisionCommand(r)(revisePrefix(panel) + '补充 保持构图');
      assert.equal(revised.panel.renderSheet, undefined);
      assert.equal(await r.decide(revised.panel), '');
      assert.deepEqual(await inputOrder(r), [0,2]);
    }
  }
});

test('模型在提示词中写入预设名后再换图，当前图号始终代表最新角色来源', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  const revise = revisionCommand(r);
  r.runtime.oneShot.generate = async () => ({ ok: true, text: JSON.stringify({
    prompts: ['将主角换成 Bot 全身形象，黄昏背景，水彩画风。'], replace: {number: 2, source: 'fullBody'},
  }) });
  const full = (await revise(revisePrefix(first) + '换成你的全身形象，加上黄昏和水彩')).panel;
  assert.match(full.text, /图2 · Bot 全身形象/);
  r.state.download = async () => {
    const localPath = join(r.mediaDir, 'replacement.png');
    writeFileSync(localPath, Buffer.concat([png, Buffer.from([8])]));
    return [{ localPath }];
  };
  const attachments = [{content_type: 'image/png', url:'https://q.qpic.cn/replacement'}];
  const next = (await revise(revisePrefix(full) + '替换图2', {attachments})).panel;
  assert.match(next.text, /图2 · 本条替换图（角色参考）/);
  assert.doesNotMatch(next.markdown, /Bot 全身形象/);
  assert.equal(await r.decide(next), '');
  const prompt = r.state.requests[0].opts.body.get('prompt');
  assert.ok(next.text.includes(prompt));
  assert.match(prompt, /图2.*黄昏.*水彩/);
  assert.doesNotMatch(prompt, /Bot 全身形象/);
  assert.deepEqual(await inputOrder(r), [0,8]);
});

const newPhoto = { content_type: 'image/png', url: 'https://q.qpic.cn/current-test' };
test('自然语言引用 GIF 换角色后，暂存附件可按索引恢复且保留首帧说明', async t => {
  const sharp = await import('sharp').then(m=>m.default, () => null);
  const r = await identityRig(t);
  const first = await r.start();
  const file = join(r.mediaDir,'replacement.gif');
  r.state.download = async () => {
    writeFileSync(file,gif);
    return [{localPath:file,sha256:createHash('sha256').update(gif).digest('hex')}];
  };
  r.runtime.oneShot.generate = async () => ({ok:true,text:JSON.stringify({replace:{role:'character',source:'attachment'}})});
  const revise = revisionCommand(r);
  const quote = {refKey:'gif-picture',attachments:[newPhoto]};
  const updated = await revise(revisePrefix(first)+'这张当主角',{quote});
  if (!sharp) {
    assert.match(updated.body,/GIF.*静态/);
    return;
  }
  assert.match(updated.body,/图2 · 引用替换图（角色参考） · GIF 首帧/);
  r.state.download = async () => {throw Error('缓存命中时不应下载')};
  const restored = await revise(revisePrefix(updated.panel)+'替换图1',{quote:{refKey:'gif-picture'}});
  assert.match(restored.body,/图1 · 引用第1张（近期恢复）（原图） · GIF 首帧/);
  assert.equal(r.state.requests.length,0);
  assert.equal(await r.decide(restored.panel),'');
  for(const image of r.state.requests[0].opts.body.getAll('image[]')) {
    assert.deepEqual([...await sharp(await image.bytes()).removeAlpha().raw().toBuffer()],[255,0,0]);
  }
});

function acceptPhoto(r) {
  r.state.download = async () => {
    const localPath = join(r.mediaDir, 'incoming.png');
    writeFileSync(localPath, Buffer.concat([png, Buffer.from([7])]));
    return [{ localPath }];
  };
}

test('自然语言用这张当角色，模型按用途选图，不需要输入图号', async t => {
  const r = await identityRig(t);
  const panel = await r.start();
  acceptPhoto(r);
  let draft;
  r.runtime.oneShot.generate = async args => {
    draft = JSON.parse(args.prompt);
    return {ok:true, text:JSON.stringify({prompts:['保留笑容，水彩画风'],replace:{role:'character',source:'attachment'}})};
  };
  const revised = await revisionCommand(r)(revisePrefix(panel) + '用这张当你的形象，画成水彩', {attachments:[newPhoto]});
  assert.deepEqual(draft.references.map(x=>x.role), ['original','character']);
  assert.match(revised.body, /图2 · 本条替换图.*水彩/s);
  assert.equal(r.state.requests.length, 0);
  assert.equal(await r.decide(revised.panel), '');
  assert.deepEqual(await inputOrder(r), [0,7]);
});

test('附图问清用途后保留新图，回复澄清即可继续，无需重传或手输编号', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  acceptPhoto(r);
  const drafts = [];
  r.runtime.oneShot.generate = async args => {
    drafts.push(JSON.parse(args.prompt));
    return {ok:true, text:JSON.stringify(drafts.length === 1 ? {clarify:true} : {replace:{role:'original',source:'attachment'}})};
  };
  const revise = revisionCommand(r);
  assert.match((await revise(revisePrefix(first)+'换一下', {attachments:[newPhoto]})).body, /原图.*角色/);
  r.state.download = async () => { throw Error('签名已失效'); };
  const next = await revise('换掉原来的表情包，角色不动', {quote:{refKey:'sent-1'}});
  assert.equal(drafts[1].attachment, '上次待确认的新图');
  assert.doesNotMatch(JSON.stringify(drafts), /qpic|current-test/);
  assert.match(next.body, /图1 · 本条替换图/);
  assert.equal(await r.decide(next.panel), '');
  assert.deepEqual(await inputOrder(r), [7,2]);
});

test('同一人可用上一张，缺失的引用只能按原消息索引补图，会话和权限变更后失效', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const record = r.instance.sessions.get(peer);
  const input = { peer, senderId:'me', agent:record.agent, message:{msgIdx:'image-a'}, files:[r.state.files[0]] };
  const recent = () => r.images.candidates({...input, message:{}, files:[], text:'把刚才那张图改成水彩'});
  r.images.candidates(input);
  assert.equal(recent()[0].path, r.state.files[0].path);
  // 去正则后普通文字也以 implicit 暴露近期图元数据给主模型直判，但不允许引用未知索引
  const casual = r.images.candidates({...input, message:{}, files:[], text:'你好'});
  assert.equal(casual.length, 1);
  assert.equal(casual[0].implicit, true);
  assert.deepEqual(r.images.candidates({...input, message:{refMsgIdx:'unknown'}, files:[], text:'把刚才那张图改成你'}), []);
  const query = { ...input, message:{refMsgIdx:'image-a'}, files:[], text:'把这个改成你' };
  assert.match(r.images.candidates(query)[0].label, /引用/);
  assert.deepEqual(r.images.candidates({...query, senderId:'other'}), []);
  assert.deepEqual(r.images.candidates({...query, peer:'group:else'}), []);
  r.state.profile.id = 'new';
  assert.deepEqual(r.images.candidates(query), []);
  r.images.candidates(input);
  r.state.time += 300001;
  assert.deepEqual(recent(), []);
  r.images.candidates(input);
  record.agent = {};
  assert.deepEqual(r.images.candidates({...query,agent:record.agent}), []);
});

test('草稿改稿可选择之前发的图，引用面板不能冒用，原始地址不交给模型', async t => {
  const r = await identityRig(t);
  const peer = 'group:room';
  const agent = r.instance.sessions.get(peer).agent;
  r.images.candidates({peer,senderId:'me',agent,message:{msgIdx:'photo'},files:r.state.files});
  const panel = await r.start();
  const bot = { send:async () => ({ id:'qq', ext_info:{ref_idx:'panel-id'} }) };
  await createSender({getBot:()=>bot}).sendMarkdown({scope:'group',targetId:'room',msgId:'original'},panel.text,{panel});
  assert.equal(r.images.quotedCode(peer, 'other', 'panel-id'), undefined);
  assert.equal(r.images.quotedCode('group:other', 'me', 'panel-id'), undefined);
  let prompt;
  r.runtime.oneShot.generate = async args => {
    prompt = args.prompt;
    return {ok:true,text:JSON.stringify({replace:{role:'character',source:'recent1'}})};
  };
  const updated = (await revisionCommand(r)('角色用我之前发的那张图', {quote:{refKey:'panel-id'}})).panel;
  assert.doesNotMatch(prompt,/qpic|preview-0|\.png/);
  assert.match(updated.text,/图2 · 最近/);
  assert.equal(r.images.quotedCode(peer,'me','panel-id'), undefined);
  assert.equal(r.state.requests.length,0);
});

test('同一张图再次被引用但 QQ 漏传附件时按引用索引恢复，不混入本人近期直附图', async t => {
  const r = await identityRig(t);
  const peer = 'group:room';
  const source = { peer, senderId:'me', agent:r.instance.sessions.get(peer).agent };
  const quoted = { ...r.state.files[0], source:'引用', label:'引用第1张' };
  r.images.candidates({...source, message:{refMsgIdx:'photo'}, files:[quoted]});
  assert.deepEqual(r.images.candidates({...source,message:{},text:'刚才那张图'}), []);
  assert.deepEqual(r.images.candidates({...source,senderId:'other',message:{refMsgIdx:'photo'},text:'换掉原图'}), []);
  const first = await r.start();
  r.runtime.oneShot.generate = async args => {
    const draft = JSON.parse(args.prompt);
    return {ok:true,text:JSON.stringify(draft.attachment ? {replace:{role:'character',source:'attachment'}} : {clarify:true})};
  };
  const revise = revisionCommand(r);
  const next = await revise(revisePrefix(first)+'把主角换成这个', {quote:{refKey:'photo'}});
  assert.match(next.body,/已更换图2.*近期恢复/s);
  assert.equal(r.state.requests.length,0);
});

test('改稿候选由模型理解口语指代，引用缺失绝不沿用上次待澄清的新图', async t => {
  const r = await identityRig(t);
  const peer = 'group:room';
  const agent = r.instance.sessions.get(peer).agent;
  r.images.candidates({peer, senderId:'me', agent, message:{msgIdx:'photo'}, files:r.state.files});
  const first = await r.start();
  const revise = revisionCommand(r);
  acceptPhoto(r);
  let calls = 0;
  r.runtime.oneShot.generate = async args => {
    calls++;
    const {attachment, recent} = JSON.parse(args.prompt);
    return {ok:true,text:JSON.stringify(calls === 1 ? {clarify:true}
      : {replace:{role:'character',source:attachment ? 'attachment' : recent[0].source}})};
  };
  const prefix = revisePrefix(first);
  await revise(prefix+'换一下',{attachments:[newPhoto]});
  const missing = await revise(prefix+'把角色换成这张', {quote:{refKey:'no-such-image'}});
  assert.match(missing.body, /没有.*引用/);
  assert.equal(calls,1);
  const another = await r.start();
  const next = await revise(revisePrefix(another)+'就用我给你发的那幅做主角吧');
  assert.match(next.body, /图2 · 最近/);
});

test('跨消息引用前校验下载时的图片摘要，文件内容变更不能转交绘图端', async t => {
  const r = await identityRig(t);
  const peer = 'group:room';
  const first = await r.start();
  const file = {...r.state.files[0], sha256:createHash('sha256').update(Buffer.concat([png,Buffer.from([0])])).digest('hex')};
  r.images.candidates({peer,senderId:'me',agent:r.instance.sessions.get(peer).agent,message:{msgIdx:'photo'},files:[file]});
  writeFileSync(file.path, Buffer.concat([png,Buffer.from([9])]));
  let draft;
  r.runtime.oneShot.generate = async args => {
    draft = JSON.parse(args.prompt);
    return {ok:true,text:JSON.stringify({replace:{role:'character',source:'recent1'}})};
  };
  const next = await revisionCommand(r)(revisePrefix(first)+'用上一张做主角');
  assert.ok(!draft.available.includes('recent1'));
  assert.equal(!!next.panel,false);
  assert.match(next.body,/图片已不可用.*重新附图.*原草稿已保留/);
  assert.equal(r.state.requests.length,0);
});

test('回复面板只改画风时忽略 QQ 一并带回的面板缩略图', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  first.onSent({ext_info:{ref_idx:'panel'}});
  let draft;
  r.runtime.oneShot.generate = async args => {
    draft = JSON.parse(args.prompt);
    return {ok:true,text:JSON.stringify({prompts:['保留笑容，水彩画风']})};
  };
  const next = await revisionCommand(r)('再画得像水彩一点', {quote:{refKey:'panel', attachments:[newPhoto]}});
  assert.equal(draft.attachment,undefined);
  assert.match(next.body,/已更新提示词.*水彩/s);
  assert.equal(r.state.requests.length,0);
});

test('QQ 手机引用回传另一种标识时，按已送达的本人当前草稿和引用正文改稿', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  const peer='group:room';
  const code=revisePrefix(first).trim().slice(-6);
  const rawContent=JSON.stringify({content:first.markdown});
  const refKey='abc_00000000-0000-0000-0000-000000000000';
  const match = (body, sender='me') => r.images.quotedCode(peer,sender,refKey,body);
  assert.equal(match(rawContent),undefined);
  first.onSent({id:'message',ext_info:{ref_idx:'REFIDX_'+ 'x'.repeat(128)}});
  assert.equal(match(rawContent),code);
  assert.equal(match(rawContent,'other'),undefined);
  assert.equal(match('草稿 '+code),undefined);
  assert.equal(match(rawContent.replace('保留笑容','篡改要求')),undefined);
  assert.equal(match(rawContent.replace(code,'000000')),undefined);
  r.runtime.oneShot.generate=async args=>{
    const draft=JSON.parse(args.prompt);
    assert.equal(draft.attachment,undefined);
    assert.equal(draft.request,'改成水彩');
    return {ok:true,text:JSON.stringify({prompts:['保留笑容，水彩']})};
  };
  const result=await revisionCommand(r)('改成水彩',{quote:{refKey,rawContent,attachments:[newPhoto]}});
  assert.match(result.body,/已更新提示词.*水彩/s);
  assert.equal(match(rawContent),undefined);
  assert.equal(r.state.requests.length,0);
});

test('QQ 回复澄清问题时用当前草稿号匹配，直接说换角色无需附图', async t => {
  const r=await identityRig(t);
  const first=await r.start();
  acceptPhoto(r);
  const revise=revisionCommand(r);
  const question=await revise(revisePrefix(first),{attachments:[newPhoto]});
  assert.match(question.body,/原图.*角色/);
  r.runtime.oneShot.generate=async () => ({ok:true,text:JSON.stringify({replace:{role:'character',source:'attachment'}})});
  const result=await revise('换你的形象',{quote:{refKey:'new-idx',rawContent:question.body}});
  assert.match(result.body,/已更换图2/);
});

test('修改时新附的角色图可按原消息恢复，也能在下一轮用「刚才那张」找回', async t => {
  const r = await identityRig(t);
  const peer = 'group:room';
  const first = await r.start();
  acceptPhoto(r);
  const next = await revisionCommand(r)(revisePrefix(first)+'替换图2',{attachments:[newPhoto],msgIdx:'portrait-photo'});
  assert.match(next.body,/已更换图2/);
  const input = {peer, senderId:'me',agent:r.instance.sessions.get(peer).agent,text:'用刚才那张图做主角',message:{}};
  const recent = r.images.candidates(input);
  assert.equal(recent.length,1);
  assert.deepEqual(r.images.candidates({...input,senderId:'other'}),[]);
  assert.deepEqual(r.images.candidates({...input,message:{refMsgIdx:'unknown'}}),[]);
  assert.match(r.images.candidates({...input,message:{refMsgIdx:'portrait-photo'}})[0].label,/近期恢复/);
  r.state.download = async () => { throw Error('不应重取网络'); };
  const full = (await revisionCommand(r)(revisePrefix(next.panel)+'替换图2 全身形象')).panel;
  r.runtime.oneShot.generate = async args => {
    const draft=JSON.parse(args.prompt);
    assert.equal(draft.recent.length,1);
    assert.doesNotMatch(args.prompt,/qpic|current-test|portrait-photo/);
    return {ok:true,text:JSON.stringify({replace:{role:'character',source:'recent1'}})};
  };
  const restored = (await revisionCommand(r)(revisePrefix(full)+'换回刚才我发的那张角色图')).panel;
  assert.match(restored.text,/图2 · 最近/);
  assert.equal(await r.decide(restored),'');
  assert.deepEqual(await inputOrder(r),[0,7]);
  r.state.time += 300001;
  assert.deepEqual(r.images.candidates(input),[]);
});

test('引用换图明确是他人图片时可用当次附件，后续无作者索引不恢复', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  acceptPhoto(r);
  const updated = await revisionCommand(r)(revisePrefix(first) + '替换图2', {
    quote: { refKey: 'other-photo', attachments: [newPhoto] }, quoteOtherAuthor: true,
  });
  assert.match(updated.body, /已更换图2/);
  assert.equal(r.images.hasCachedQuote('group:room', 'me', 'other-photo'), false);
  assert.equal(r.state.requests.length, 0);
});

test('引用换图不混入直附图，在原引用漏附件时复用本人已保存的图片', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  const peer='group:room';
  acceptPhoto(r);
  const input={peer,senderId:'me',agent:r.instance.sessions.get(peer).agent,message:{},text:'把刚才那张改成你'};
  const revise=revisionCommand(r);
  const question=await revise(revisePrefix(first), {quote:{refKey:'ref-new',attachments:[newPhoto]}});
  assert.match(question.body,/无需重发/);
  const exact = () => r.images.candidates({...input,message:{refMsgIdx:'ref-new'}});
  assert.deepEqual(exact(),[]);
  r.runtime.oneShot.generate = async () => ({ok:true,text:JSON.stringify({replace:{role:'character',source:'attachment'}})});
  r.state.download=async()=>{throw Error('图片过期')};
  const next=await revise('这是新主角',{quote:{refKey:'sent-1'}});
  assert.match(next.body,/已更换图2/);
  assert.deepEqual(r.images.candidates(input),[]);
  assert.equal(exact().length,1);
  const rejected = await revise(revisePrefix(next.panel) + '替换图1', {
    quote: { refKey: 'ref-new' }, quoteOtherAuthor: true,
  });
  assert.equal(rejected.panel, undefined);
  assert.equal(r.state.requests.length, 0);
  const again=await revise(revisePrefix(next.panel)+'替换图1',{quote:{refKey:'ref-new'}});
  assert.match(again.body,/近期恢复/);
  assert.equal(await r.decide(again.panel),'');
  assert.deepEqual(await inputOrder(r),[7,7]);
});

test('手机引用面板只送来预填指令时说明缺图，直接回复提示附图并描述用途即可换图', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  first.onSent({id:'panel'});
  acceptPhoto(r);
  const revise = revisionCommand(r);
  let calls = 0;
  r.runtime.oneShot.generate = async args => {
    calls++;
    const d=JSON.parse(args.prompt);
    assert.equal(d.attachment,'本条新图');
    assert.equal(d.previousRequest,undefined);
    return {ok:true,text:JSON.stringify({replace:{role:'character',source:'attachment'}})};
  };
  const tip = await revise(revisePrefix(first), {quote:{refKey:'different',rawContent:first.markdown}});
  assert.match(tip.body,/没收到.*新图/);
  assert.match(tip.body,/回复.*草稿 \d{6}/s);
  assert.equal(calls,0);
  assert.equal(r.images.quotedCode('group:room','other','different',tip.body),undefined);
  const next = await revise('新图用作你的角色形象，原来的表情包不动',{
    quote:{refKey:'different-again',rawContent:JSON.stringify({content:tip.body})},attachments:[newPhoto],
  });
  assert.equal(calls,1);
  assert.match(next.body,/图2 · 本条替换图/);
  assert.equal(r.images.quotedCode('group:room','me','different-again',tip.body),undefined);
  assert.equal(r.state.requests.length,0);
});

test('等待澄清期间另发的图片仍排在前面，答复不延长旧图的五分钟期限', async t => {
  const r = await identityRig(t);
  const peer='group:room';
  const first=await r.start();
  acceptPhoto(r);
  const revise=revisionCommand(r);
  const question=await revise(revisePrefix(first),{attachments:[newPhoto],msgIdx:'earlier'});
  r.state.time+=60000;
  const query={peer, senderId:'me', agent:r.instance.sessions.get(peer).agent,text:'用刚才那张图', message:{}};
  r.images.candidates({...query,files:r.state.files,message:{msgIdx:'later'}});
  r.runtime.oneShot.generate = async () => ({ok:true,text:JSON.stringify({replace:{role:'character',source:'attachment'}})});
  await revise('我说的是角色',{quote:{refKey:'mobile-answer',rawContent:question.body}});
  const recent=r.images.candidates(query);
  assert.equal(recent.length,2);
  assert.equal(recent[0].path,r.state.files[0].path);
  r.state.time+=240001;
  assert.equal(r.images.candidates(query).length,1);
  assert.deepEqual(r.images.candidates({...query,message:{refMsgIdx:'earlier'}}),[]);
});

test('手机分两条消息换图，点修改后引用原消息并说用途，仅本人被点名时生效', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  acceptPhoto(r);
  const revise = revisionCommand(r);
  const notice = await revise(revisePrefix(first));
  assert.match(notice.body, /引用.*原图|引用.*图片/);
  let draft;
  r.runtime.oneShot.generate = async args => {
    draft = JSON.parse(args.prompt);
    return {ok:true,text:JSON.stringify({replace:{role:'character',source:'attachment'}})};
  };
  const quote = {refKey:'mobile-image',attachments:[newPhoto]};
  const check = async (user,mentioned,group='room') => {
    let passed = false;
    await createCommandMiddleware({imageRequests:r.images})({
      message:{kind:'group',groupOpenid:group,senderId:user,content:'新图用来换主角'},state:{quote,mention:{wasMentioned:mentioned}},
    },()=>{passed=true});
    assert.equal(passed,true);
  };
  await check('other',true);
  await check('me',false);
  await check('me',true,'else');
  assert.equal(draft,undefined);
  const update = await revise('新图用来换主角',{quote,mentioned:true});
  assert.match(update.body,/图2 · 引用替换图/);
  assert.equal(draft.attachment,'引用新图');
  assert.equal(r.state.requests.length,0);
  await check('me',true);
  await revise(revisePrefix(update.panel));
  r.state.time+=120001;
  await check('me',true);
});

test('手机等待换图时 QQ 仅传引用标识，提示缺图并保留原稿', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  const revise = revisionCommand(r);
  await revise(revisePrefix(first));
  const missing = await revise('这张当主角',{quote:{refKey:'photo',source:'none',text:''},mentioned:true});
  assert.match(missing.body,/没有收到这次引用的图片.*草稿.*已保留/);
  assert.equal(r.state.requests.length,0);
});

test('手机等待换图期间普通文字引用仍走正常会话', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  await revisionCommand(r)(revisePrefix(first));
  let passed = false;
  await createCommandMiddleware({imageRequests:r.images})({
    message:{kind:'group',groupOpenid:'room',senderId:'me',content:'这句话什么意思？'},
    state:{quote:{refKey:'chat',rawContent:'今天下雨',attachments:[]},mention:{wasMentioned:true}},
    stop(){assert.fail('不能拦截普通引用')},
  },()=>{passed=true});
  assert.equal(passed,true);
});

const card = 'qqbot_send_image_card';
function cardTurn(r, { sender = 'me', photos = [], draft, id = 'next' } = {}) {
  const target = {scope:'group',targetId:'room',msgId:id};
  r.routes.register(id, target, null, { senderId:sender, referenceFiles:photos, imageDraft:draft });
  r.routes.start(id);
  r.routes.claim({id,source:{kind:'user'}});
}

test('对话模型直接发改图卡片、换角色并连续改画风，保留原图，只在本人确认后绘图', async t => {
  const r = await identityRig(t);
  const peer = 'group:room';
  const draft = () => r.images.draftForTurn(peer,'me');
  assert.ok(r.defs.get(card)?.when());
  r.runtime.oneShot.generate = () => assert.fail('卡片工具不调用旁路模型');
  await r.run(card,{action:'create',prompts:['保留动作和文字'],references:[1],botReference:'portrait'});
  const first = r.offer();
  first.onSent({id:'panel'});
  assert.match(first.markdown,/Bot 标准形象/);
  assert.equal(r.images.draftForTurn(peer,'other'),undefined);
  assert.equal(r.images.draftForTurn('group:else','me'),undefined);
  assert.doesNotMatch(JSON.stringify(draft()),/qpic|.png|private|确认生图|[0-9]{6}/);
  const one = draft();
  cardTurn(r,{draft:one,photos:[{...r.state.files[0],source:'引用',label:'引用第1张'}]});
  await r.run(card,{action:'update',prompts:['保留动作和文字，黄昏'],replace:{number:2,image:1}});
  const second = r.offer();
  assert.match(second.markdown,/图2 · 引用替换图（角色参考）.*黄昏/s);
  assert.match(await r.decide(first),/没有匹配/);
  cardTurn(r,{draft:draft()});
  await r.run(card,{action:'update',prompts:['黄昏，水彩，保留动作和文字']});
  const third=r.offer();
  assert.match(third.markdown,/图1 · 本条第1张.*图2 · 引用替换图.*黄昏，水彩/s);
  assert.doesNotMatch(third.markdown,/除下文要求/);
  assert.equal(r.state.requests.length,0);
  assert.match(await r.decide(second),/没有匹配/);
  assert.equal(await r.decide(third),'');
  assert.deepEqual(await inputOrder(r),[0,0]);
  assert.equal(r.state.requests[0].opts.body.get('prompt'),'黄昏，水彩，保留动作和文字');
  assert.match(await r.decide(third),/没有匹配/);
  assert.equal(r.state.requests.length,1);
});

test('绘图卡片拒绝串人、过期和迟到更新，不能越权或直接确认', async t=>{
  const r=await identityRig(t);
  const first=await r.start();
  const draft=r.images.draftForTurn('group:room','me');
  const args={action:'update',prompts:['水彩']};
  cardTurn(r,{draft,sender:'someone'});
  await r.run(card,args);
  assert.equal(r.offer(),null);
  cardTurn(r,{draft});
  for (const invalid of [{action:'confirm'}, {...args,confirm:true}, {...args,replace:{number:1,image:3}},
    {...args,replace:{number:2,url:'https://example.org'}}]) {
    await r.run(card,invalid);
    assert.equal(r.offer(),null);
  }
  await r.run(card,args);
  assert.match(await r.decide(first,{cancel:true}),/已取消/);
  assert.ok(!r.offer()?.keyboard);
  assert.equal(r.state.requests.length,0);
  r.settings.tools.deny=[edit,native];
  assert.equal(r.defs.get(card).when(),false);
});

test('卡片参数错误后只能修正更新，不能退回新建或旧工具覆盖原图',async t=>{
  const r=await identityRig(t);
  await r.start();
  const draft=r.images.draftForTurn('group:room','me');
  cardTurn(r,{draft});
  assert.match((await r.run(card,{action:'update',botReference:'portrait',replace:{number:2,image:1}})).text,/去掉顶层/);
  for(const [name,args] of [[card,{action:'create',prompts:['新建']}],[edit,{prompt:'重建'}]]) {
    assert.match((await r.run(name,args)).text,/不能新建/);
    assert.equal(r.offer(),null);
  }
  await r.run(card,{action:'update',prompts:['水彩']});
  assert.match(r.offer().markdown,/Bot 标准形象.*水彩/s);
  cardTurn(r,{draft:r.images.draftForTurn('group:room','me')});
  r.state.time+=300001;
  await r.run(card,{action:'update',prompts:['过期']});
  assert.equal(r.offer(),null);
});

test('旧草稿已确认或已过期时，update 失败不得锁定本轮，下一步改用 create 必须一次成功', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  // 模拟旧草稿已被确认消费（pending 为空）
  assert.equal(await r.decide(first), '');
  // 新一轮用户带图追改，模型第 1 步误调 update，第 2 步改用 create
  cardTurn(r, { photos: [r.state.files[0]] });
  const failUpdate = await r.run(card, { action: 'update', prompts: ['把左上角改成气鼓鼓'] });
  assert.match(failUpdate.text, /action="create"/);
  assert.equal(r.offer(), null);

  const retryCreate = await r.run(card, { action: 'create', references: [1], prompts: ['把左上角改成气鼓鼓'] });
  assert.match(retryCreate.text, /已准备绘图确认卡片/);
  const panel = r.offer();
  assert.ok(panel && panel.markdown.includes('把左上角改成气鼓鼓'));
});

test('主会话回复拼版或文字面板、直接说要求、点修改均能接续，文字更新沿用拼版，换图后解绑',async t=>{
  const r=await identityRig(t);
  r.settings.imagegen.referenceSheet=true;
  const first=await r.start();
  first.onSheetSent({id:'sheet',ext_info:{ref_idx:'sheet-ref'}});
  first.onSent({id:'panel'});
  const commands=createCommandMiddleware({imageRequests:r.images,getImageDraft:r.images.draftForTurn});
  const version=r.images.draftForTurn('group:room','me').version;
  for(const id of ['sheet','sheet-ref','panel',null,'button']) {
    const content=(id==='button'?revisePrefix(first):'')+'保留角色，来点水彩';
    const ctx={message:{kind:'group',groupOpenid:'room',senderId:'me',content},state:{quote:id&&id!=='button'?{refKey:id,attachments:[newPhoto]}:undefined}};
    let routed=false;
    await commands(ctx,()=>{routed=true});
    assert.ok(routed);
    assert.equal(ctx.state.imageDraft.version,version);
    assert.equal(ctx.message.content,'保留角色，来点水彩');
    assert.equal(ctx.state.quote,undefined);
  }
  cardTurn(r,{draft:{version}});
  await r.run(card,{action:'update',prompts:['水彩']});
  const second=r.offer();
  assert.equal(r.images.quotedCode('group:room','me','sheet'),revisePrefix(second).trim().slice(-6));
  assert.equal(r.images.quotedCode('group:room','me','panel'),undefined);
  cardTurn(r,{draft:r.images.draftForTurn('group:room','me')});
  await r.run(card,{action:'update',replace:{number:2,botReference:'fullBody'}});
  assert.ok(r.offer().keyboard);
  assert.equal(r.images.quotedCode('group:room','me','sheet'),undefined);
});

test('卡片接续暂存的澄清图，别的引用缺图时不可冒用', async t=>{
  const r=await identityRig(t);
  const first=await r.start();
  acceptPhoto(r);
  const tip=await revisionCommand(r)(revisePrefix(first),{attachments:[newPhoto]});
  assert.match(tip.body,/无需重发/);
  const peer='group:room';
  const draft=r.images.draftForTurn(peer,'me');
  const candidates=refMsgIdx=>r.images.candidates({peer,senderId:'me',agent:r.instance.sessions.get(peer).agent,
    message:{refMsgIdx},files:[],text:'换成你的形象',imageDraft:draft});
  assert.equal(candidates('wrong').length,0);
  const photos=candidates('sent-1');
  assert.equal(photos.length,1);
  cardTurn(r,{draft,photos});
  await r.run(card,{action:'update',replace:{number:2,image:1}});
  assert.equal(await r.decide(r.offer()),'');
  assert.deepEqual(await inputOrder(r),[0,7]);
});

test('近期图片观察到撤权、换绑或会话丢失后，恢复设置不复活旧授权', async t => {
  for (const change of ['deny', 'binding', 'session', 'profile', 'disabled']) {
    const r = await rig(t);
    const peer = 'group:room';
    const record = r.instance.sessions.get(peer);
    const source = { peer, agent: record.agent, senderId: 'me' };
    const cached = () => r.images.hasCachedQuote(peer, 'me', 'photo');
    const recent = () => r.images.candidates({ ...source, message: {}, text: '上一张图' });
    r.images.candidates({ ...source, message: { msgIdx: 'photo' }, files: [r.state.files[0]] });
    assert.ok(cached());
    if (change === 'deny') r.settings.tools.deny = ['qqbot_edit_image'];
    if (change === 'binding') r.state.bot.appId = 'another';
    if (change === 'session') r.instance.sessions.delete(peer);
    if (change === 'profile') r.state.profile.id = '';
    if (change === 'disabled') r.settings.reply = { enabled: false };
    if (change === 'deny' || change === 'profile') assert.deepEqual(recent(), []);
    else assert.equal(cached(), false);
    r.settings.tools.deny = [];
    r.state.bot.appId = 'app';
    r.instance.sessions.set(peer, record);
    r.state.profile.id = 'profile';
    r.settings.reply = { enabled: true };
    assert.equal(cached(), false, change);
    assert.deepEqual(recent(), [], change);
    assert.equal(r.state.requests.length, 0);
  }
});

test('近期图片本地文件消失时保留缺图序号，路径复建不能恢复旧候选', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const source = { peer, agent: r.instance.sessions.get(peer).agent, senderId: 'me' };
  const files = r.state.files.map(f => ({ ...f, source: '本条' }));
  r.images.candidates({ ...source, message: { msgIdx: 'photo' }, files });
  const query = () => r.images.candidates({ ...source, message: { refMsgIdx: 'photo' }, text: '引用图片' });
  const cached = () => r.images.hasCachedQuote(peer, 'me', 'photo');
  rmSync(files[0].path);
  assert.equal(cached(), true);
  assert.deepEqual(query().map(f => !!f.path), [false, true]);
  assert.equal(query()[0].url, undefined);
  writeFileSync(files[0].path, png);
  rmSync(files[1].path);
  assert.equal(cached(), false);
  assert.deepEqual(query().map(f => !!f.path), [false, false]);
  assert.equal(r.state.requests.length, 0);
});

test('近期图片换档后同群其他成员也不能复用旧档图片，别群仍独立', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const other = 'group:other';
  r.instance.sessions.set(other, { agent: {} });
  const remember = (room, senderId) => r.images.candidates({
    peer: room, senderId, agent: r.instance.sessions.get(room).agent,
    message: { msgIdx: 'photo' }, files: [r.state.files[0]],
  });
  for (const sender of ['me', 'member']) remember(peer, sender);
  remember(other, 'member');
  r.state.profile.id = 'new';
  assert.equal(r.images.hasCachedQuote(peer, 'me', 'photo'), false);
  r.state.profile.id = 'profile';
  assert.equal(r.images.hasCachedQuote(other, 'member', 'photo'), true);
  assert.equal(r.images.hasCachedQuote(peer, 'member', 'photo'), false);
});

test('近期图片到期后时钟回拨也不可用，符号链接不能占用原图位置', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const source = { peer, agent: r.instance.sessions.get(peer).agent, senderId: 'me' };
  const remember = () => r.images.candidates({ ...source, message: { msgIdx: 'photo' }, files: [r.state.files[0]] });
  const cached = () => r.images.hasCachedQuote(peer, 'me', 'photo');
  remember();
  r.state.time = 299999;
  assert.ok(cached());
  r.state.time++;
  assert.equal(cached(), false);
  r.state.time--;
  assert.equal(cached(), false);
  remember();
  assert.ok(cached());
  rmSync(r.state.files[0].path);
  symlinkSync(r.state.files[1].path, r.state.files[0].path);
  assert.equal(cached(), false);
});

test('R3.3 本人近期图进入回合后仍按原五分钟到期，识图和改图均停止', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const { agent } = r.instance.sessions.get(peer);
  r.instance.readEpoch = () => 0;
  const file = r.state.files[0];
  file.sha256 = createHash('sha256').update(png).update(Buffer.from([0])).digest('hex');
  const owner = { peer, senderId: 'me', agent };
  r.images.candidates({ ...owner, message: { msgIdx: 'first' }, files: [file] });
  r.state.time = 299999;
  const files = r.images.candidates({ ...owner, message: {}, text: '上一张图' });
  assert.ok(files[0].recent);
  r.images.bindImageInput({ ...owner, msgId: 'original', files });
  r.routes.imageInput().referenceFiles = files;
  const input = r.images.visionInput(peer, agent);
  assert.equal((await input.read(0, 1000)).at(-1), 0);
  r.state.time++;
  assert.equal(input.valid(0), false);
  await assert.rejects(input.read(0, 1000));
  const result = await r.run(edit, { prompt: '原图改成水彩', references: [1] });
  assert.match(result.text, /无法读取参考图/);
  assert.equal(r.state.requests.length, 0);
});

test('R3.3 认领后换档或会话轮换，旧图号不能用于新档改图', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const { agent } = r.instance.sessions.get(peer);
  let epoch = 0;
  r.instance.readEpoch = () => epoch;
  r.images.bindImageInput({ peer, senderId: 'me', agent, msgId: 'original', files: r.state.files });
  const attempt = async () => {
    const result = await r.run(edit, { prompt: '原图改成水彩', references: [1] });
    assert.match(result.text, /无法读取参考图|已变化/);
    assert.equal(r.state.requests.length, 0);
  };
  r.state.profile.id = 'new';
  await attempt();
  r.state.profile.id = 'profile';
  epoch++;
  await attempt();
  const files = [...r.state.files];
  r.images.bindImageInput({ peer, senderId: 'me', agent, msgId: 'original', files });
  r.routes.imageInput().referenceFiles = files;
  const fresh = await r.run(edit, { prompt: '原图改成水彩', references: [1] });
  assert.match(fresh.text, /已准备绘图/);
  assert.equal(r.state.requests.length, 0);
});

test('R4.1 只读图不能在开启改图后变成素材，撤销识图后也不复活', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const { agent } = r.instance.sessions.get(peer);
  r.instance.readEpoch = () => 0;
  const file = r.state.files[0];
  file.sha256 = createHash('sha256').update(png).update(Buffer.from([0])).digest('hex');
  const owner = { peer, senderId: 'me', agent };
  r.settings.tools.capabilities.image_edit = false;
  r.images.candidates({ ...owner, message: { msgIdx: 'first' }, files: [file] });
  r.settings.tools.capabilities.image_edit = true;
  const recent = () => r.images.candidates({ ...owner, message: {}, text: '上一张图' });
  const files = recent();
  assert.equal(files[0].viewOnly, true);
  assert.equal(r.images.hasCachedQuote(peer, 'me', 'first'), false);
  r.images.bindImageInput({ ...owner, msgId: 'original', files });
  r.routes.imageInput().referenceFiles = files;
  const input = r.images.visionInput(peer, agent);
  assert.equal((await input.read(0, 1000)).at(-1), 0);
  const result = await r.run(edit, { prompt: '原图改成水彩', references: [1] });
  assert.match(result.text, /无法读取参考图/);
  r.settings.tools.capabilities.vision = false;
  assert.equal(input.valid(0), false);
  r.settings.tools.capabilities.vision = true;
  assert.equal(input.valid(0), false);
  assert.deepEqual(recent(), []);
  assert.equal(r.state.requests.length, 0);
});

// 使用实际工具、回合绑定和引用文件，下载、附件服务及计费端均为本地替身。
async function boundEditCard(t) {
  const r = await rig(t);
  const peer = 'group:room';
  r.state.epoch = 0;
  r.instance.readEpoch = () => r.state.epoch;
  const { agent } = r.instance.sessions.get(peer);
  const files = r.state.files;
  for (const [i, file] of files.entries()) {
    file.sha256 = createHash('sha256').update(png).update(Buffer.from([i])).digest('hex');
  }
  r.images.bindImageInput({ peer, senderId: 'me', agent, msgId: 'original', files });
  const result = await r.run(card, { action: 'create', prompts: ['把引用图和本条图合成'], references: [2, 1] });
  assert.match(result.text, /已准备/);
  const panel = r.offer();
  assert.match(panel.text, /图1 · 引用第1张.*图2 · 本条第1张/s);
  assert.equal(r.state.requests.length, 0);
  return { ...r, panel, peer };
}

for (const change of ['profile', 'epoch', 'edit', 'card', 'app']) {
  test('R4.2 改图卡片观察到授权变化后，恢复设置也不能用旧码 · ' + change, async t => {
    const r = await boundEditCard(t);
    const [object, key, value] = {
      profile: [r.state.profile, 'id', 'else'],
      epoch: [r.state, 'epoch', 1],
      edit: [r.settings.tools.capabilities, 'image_edit', false],
      card: [r.settings.tools, 'deny', [card]],
      app: [r.state.bot, 'appId', 'another'],
    }[change];
    const previous = object[key];
    object[key] = value;
    assert.equal(r.images.draftForTurn(r.peer, 'me'), undefined);
    object[key] = previous;
    assert.match(await r.decide(r.panel), /没有匹配|已变化/);
    assert.deepEqual([r.state.requests.length, r.state.usage.length, r.state.sent.length], [0, 0, 0]);
  });
}

test('R4.2 引用改图卡片换稿、跨人、并发确认只提交一份最终素材', async t => {
  const r = await boundEditCard(t);
  cardTurn(r, { draft: r.images.draftForTurn(r.peer, 'me') });
  await r.run(card, { action: 'update', prompts: ['第二稿，保留动作'] });
  const latest = r.offer();
  assert.match(await r.decide(r.panel), /没有匹配/);
  assert.match(await r.decide(latest, { senderId: 'someone' }), /没有匹配/);
  assert.equal(r.state.requests.length, 0);
  const replies = await Promise.all([r.decide(latest), r.decide(latest)]);
  assert.equal(replies[0], '');
  assert.match(replies[1], /没有匹配/);
  assert.deepEqual(await inputOrder(r), [1, 0]);
  assert.equal(r.state.requests[0].opts.body.get('prompt'), '第二稿，保留动作');
  assert.deepEqual([r.state.requests.length, r.state.usage.length, r.state.sent.length], [1, 1, 1]);
});

test('R4.2 同群其他成员观察到会话轮换时清除旧草稿，不影响别群', async t => {
  const r = await boundEditCard(t);
  r.state.epoch++;
  r.images.quoteImageScope('group:other');
  r.state.epoch--;
  assert.ok(r.images.draftForTurn(r.peer, 'me'));
  r.state.epoch++;
  r.images.candidates({ peer: r.peer, agent: r.instance.sessions.get(r.peer).agent,
    senderId: 'someone', message: {}, text: '刚才那张' });
  r.state.epoch--;
  assert.match(await r.decide(r.panel), /没有匹配/);
  assert.equal(r.state.requests.length, 0);
});

test('任务模型只替换兼容改稿的文字模型，不改变绘图接口或提前计费', async t => {
  const r = await identityRig(t);
  const first = await r.start();
  r.instance.sessions.get('group:room').agent.model = { current: () => ({ provider: 'chat', model: 'main' }) };
  r.settings.taskModels = { imageRevision: { provider: 'writer', model: 'fast' } };
  const calls = [];
  r.runtime.oneShot.generate = async ({ provider, model }) => {
    calls.push([provider, model]);
    return { ok: true, text: JSON.stringify({ prompts: ['改成黄昏'] }) };
  };
  const { panel } = await revisionCommand(r)(revisePrefix(first) + '背景换成傍晚');
  assert.deepEqual(calls, [['writer','fast']]);
  assert.equal(r.state.requests.length, 0);
  assert.equal(await r.decide(panel), '');
  assert.equal(r.state.requests[0].opts.body.get('model'), 'fixture');
});

test('无预设形象边界：单图草稿通过 update.add 补充原图或追加参考图，保留已有图不覆盖且限制 4 张上限', async t => {
  const r = await rig(t);
  const peer = 'group:room';
  const draft = () => r.images.draftForTurn(peer, 'me');

  // 1) 机器人无预设形象时，先拒绝 botReference=portrait
  const missingRef = await r.run(card, { action: 'create', prompts: ['把这个换成你'], references: [1], botReference: 'portrait' });
  assert.match(missingRef.text, /未设置所需形象/);
  assert.equal(r.offer(), null);

  // 2) 用户单独发了角色图（files[1]）先生成单图草稿
  await r.run(card, { action: 'create', prompts: ['把原图换成这个角色'], references: [2] });
  const first = r.offer();
  assert.ok(first);
  first.onSent({ id: 'panel-1' });
  assert.equal(draft().references.length, 1);

  // 3) 用户补发原图（files[0]）要求「加上这个原图参考」：同时传 add 与 replace 被拒绝
  cardTurn(r, { draft: draft(), photos: [{ ...r.state.files[0], source: '引用', label: '引用第1张' }], id: 'turn-2' });
  const conflict = await r.run(card, {
    action: 'update',
    replace: { number: 1, image: 1 },
    add: { image: 1, position: 'first' },
  });
  assert.match(conflict.text, /不要同时传入/);
  assert.equal(r.offer(), null);

  // 4) 使用 add(position=first) 把原图插到图1，同时保留原有的角色图变为图2
  await r.run(card, {
    action: 'update',
    prompts: ['以图2为角色参考，保留图1的构图和表情'],
    add: { image: 1, position: 'first' },
  });
  const second = r.offer();
  assert.ok(second);
  assert.match(second.markdown, /已补充图1并更新提示词/);
  assert.match(second.markdown, /图1 · 引用参考图/);
  assert.match(second.markdown, /图2 · 引用第1张/);
  assert.equal(draft().references.length, 2);

  // 5) 继续追加至 4 张后，第 5 张被拒绝且保留原草稿
  for (let n = 3; n <= 4; n++) {
    cardTurn(r, { draft: draft(), photos: [{ ...r.state.files[0], source: '本条', label: '本条第1张' }], id: 'turn-' + n });
    await r.run(card, { action: 'update', add: { image: 1 } });
    const panel = r.offer();
    assert.ok(panel);
    assert.match(panel.markdown, new RegExp('已追加图' + n));
    assert.equal(draft().references.length, n);
  }
  cardTurn(r, { draft: draft(), photos: [{ ...r.state.files[0], source: '本条', label: '本条第1张' }], id: 'turn-5' });
  const overflow = await r.run(card, { action: 'update', add: { image: 1 } });
  assert.match(overflow.text, /最多 4 张/);
  assert.equal(r.offer(), null);

  // 6) 确认后实际提交 4 张参考图，且前两张顺序为 [原图(files[0]), 原有角色图(files[1])]
  const latestCode = /确认生图 ([0-9]{6})/.exec(draft() ? '确认生图 ' : '') || null;
  void latestCode;
  // 重新用干净两图场景核对最终提交顺序
  const r2 = await rig(t);
  await r2.run(card, { action: 'create', prompts: ['先建单图草稿'], references: [2] });
  r2.offer().onSent({ id: 'p1' });
  cardTurn(r2, { draft: r2.images.draftForTurn(peer, 'me'), photos: [{ ...r2.state.files[0], source: '引用', label: '引用第1张' }], id: 't2' });
  await r2.run(card, { action: 'update', prompts: ['图1为原图，图2为角色'], add: { image: 1, position: 'first' } });
  const twoRefPanel = r2.offer();
  assert.equal(await r2.decide(twoRefPanel), '');
  assert.deepEqual(await inputOrder(r2), [0, 1]);
  assert.equal(r2.state.requests[0].opts.body.get('prompt'), '图1为原图，图2为角色');
});

test('无预设形象边界：兼容改稿链路（planRevision）支持 add 追加原图不覆盖已有图', async t => {
  const r = await rig(t);
  await r.run(edit, { prompt: '把原图换成这个角色', references: [2] });
  const first = r.offer();
  assert.ok(first);
  first.onSent({ id: 'panel-rev' });
  r.runtime.oneShot = {
    generate: async () => ({
      ok: true,
      text: JSON.stringify({
        add: { source: 'attachment', position: 'first' },
        prompts: ['以图2为角色参考，保留图1构图'],
      }),
    }),
  };
  const updated = await r.images.decide({
    peer: 'group:room',
    senderId: 'me',
    code: revisePrefix(first).trim().slice(-6),
    revision: '加上这个原图参考',
    files: [{ source: '引用', url: r.state.files[0].url, size: 100, recovered: { ...r.state.files[0], label: '引用参考图' } }],
    target: { scope: 'group', targetId: 'room', msgId: 'rev-msg' },
  });
  assert.ok(updated?.keyboard);
  assert.match(updated.markdown, /已补充图1并更新提示词/);
  assert.match(updated.markdown, /图1 · 引用参考图/);
  assert.match(updated.markdown, /图2 · 引用第1张/);
  assert.equal(await r.decide(updated), '');
  assert.equal(r.state.requests.length, 1);
  assert.equal(r.state.requests[0].opts.body.getAll('image[]').length, 2);
});

test('无预设形象回退引导：未配置参考图时提示省略 botReference 并按人格卡外貌描述直画', async t => {
  const r = await rig(t);
  const res = await r.run(card, { action: 'create', prompts: ['画一张你喝奶茶的图'], references: [1], botReference: 'portrait' });
  assert.match(res.text, /未设置所需形象/);
  assert.match(res.text, /省略 botReference/);
  assert.match(res.text, /人格卡/);
  assert.equal(r.offer(), null);
});

test('P6.5 只向确认目标续答一次，按模式采样，插话、撤权、繁忙和预算不足均跳过', async t => {
  const peer = 'group:room';
  const calls = [], sent = [], saved = [];
  let rand = 0.2, budget = true, live = true, hook;
  const sender = {
    canSendPassive: (target, reserved) => budget && reserved === 1 && target.msgId === 'confirm',
    async sendPassiveOnce(target, text) {
      sent.push({target,text});
      return {ok:true,result:{id:'comment-receipt'}};
    },
  };
  const r = await rig(t, undefined, {sender,random:()=>rand});
  const record = r.instance.sessions.get(peer);
  Object.assign(record.agent,{status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{surface:{nodes:[{}]}}});
  r.state.dimensions = {attachmentId:'ref',bytes:png.length};
  r.settings.vision = {recentScope:'peer'};
  r.settings.tools.capabilities.vision = true;
  r.instance.readEpoch = () => 1;
  r.runtime.messages = {save: row => saved.push(row)};
  const origin = {peer,botId:'bot',sender:'me',id:'confirm',current:()=>live};
  r.instance.continueImage = async (key,options) => {
    calls.push({key,...options});
    hook?.();
    return '这把大剑配白狼还挺帅。';
  };
  const run = async (mode='always') => {
    r.settings.imagegen.postComment = mode;
    r.images.observeInbound(peer,origin);
    await r.run(native,{prompts:['白狼拿大剑']});
    const panel = r.offer();
    assert.equal(await r.decide(panel,{origin}),'');
    return panel;
  };
  const panel = await run();
  assert.deepEqual(sent,[{target:{scope:'group',targetId:'room',msgId:'confirm'},text:'这把大剑配白狼还挺帅。'}]);
  assert.equal(calls[0].key,peer);
  assert.deepEqual(calls[0].attachment,{attachmentId:'ref',mediaType:'image/png',bytes:png.length,width:512,height:512});
  assert.equal(saved[0].content,sent[0].text);
  assert.equal(r.images.candidates({peer,senderId:'me',agent:record.agent,message:{},text:'把刚才那张图改成水彩'}).length,1);
  await r.decide(panel,{origin});
  await run('off');
  rand = 0.8;
  await run('random');
  budget = false;
  await run();
  budget = true;
  record.busy = true;
  await run();
  record.busy = false;
  // 默认群聊（recentScope=self）且同群他人闲聊时，不再无故吞掉出图后锐评
  r.settings.vision.recentScope = 'self';
  r.state.fetch = () => { r.images.observeInbound(peer, { id: 'bystander', sender: 'other-user' }); return response(); };
  await run();
  r.state.fetch = undefined;
  assert.equal(calls.length, 2);
  assert.equal(sent.length, 2);
  // 同发言人发起新消息时仍中止旧续答，避免重复刷屏
  const interruptSameSender = () => r.images.observeInbound(peer, { id: 'other', sender: 'me' });
  r.state.fetch = () => { interruptSameSender(); return response(); };
  await run();
  r.state.fetch = undefined;
  assert.equal(calls.length, 2);
  rand = 0.1;
  hook = interruptSameSender;
  await run('random');
  assert.ok(calls.at(-1).signal.aborted);
  hook = () => { live = false; };
  await run();
  live = true;
  hook = () => { throw Error('adapter unavailable'); };
  await run();
  assert.equal(calls.length, 5);
  assert.equal(sent.length, 2);
  assert.equal(saved.length, 2);
  assert.equal(r.state.sent.length, 10);
  assert.equal(r.state.requests.length, 10);
});

test('P6.1 两张成品分别按 QQ 回执恢复，同群引用不下载，确认二改读取选中的原成品', async t => {
  const sdk = await import('@tencent-connect/qqbot-nodejs');
  const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
  const r = await rig(t);
  const peer = 'group:room';
  const agent = r.instance.sessions.get(peer).agent;
  r.instance.readEpoch = () => 1;
  r.settings.vision = { recentScope: 'peer', recentWindowMinutes: 10 };
  const outputs = [1,2].map(i => Buffer.concat([png,Buffer.from([i])]));
  r.state.fetch = () => Response.json({data:[{b64_json:outputs[r.state.sent.length].toString('base64')}]});
  r.state.send = () => ({message:{id:'id-'+r.state.sent.length,ext_info:{ref_idx:r.state.sent.length===1?'A':'B'}}});
  await r.run(native,{prompts:['红猫','蓝猫']});
  assert.equal(await r.decide(r.offer()),'');
  const {sentTracker}=r;
  assert.equal(sentTracker.hasId('A',peer),true);
  assert.equal(sentTracker.hasId('id-2',peer),true);
  assert.equal(sentTracker.hasId('A','group:other'),false);
  const event = {...structuredClone(original[0].event), group_openid:'room',content:'把第一张改成水彩'};
  const ctx = {message:dispatchEvent('GROUP_AT_MESSAGE_CREATE',event,'app').msg,state:{},log:{}};
  let downloads = 0;
  const prepare = createAttachmentPreparer({mediaDir:r.mediaDir,downloadAttachments:async()=>{downloads++;return [];}});
  await createQuoteResolver(sdk,null,null,{restoreGeneratedQuote:r.images.restoreGeneratedQuote})(ctx,()=>prepare(ctx));
  assert.equal(createReplyProbe({sentTracker})(ctx),true);
  assert.equal(ctx.state.quote.imageSource,'generated');
  assert.equal(downloads,0);
  const senderId = ctx.message.senderId;
  const lookup=(message,files=[])=>r.images.candidates({peer,senderId,agent,message,files,text:'把刚画的改一下'});
  const photos = lookup(ctx.message);
  assert.equal(photos.length,1);
  assert.deepEqual(Buffer.from(photos[0].ref.data),outputs[0]);
  assert.deepEqual(Buffer.from(lookup({refMsgIdx:'id-2'})[0].ref.data),outputs[1]);
  assert.equal(lookup({}).length,2);
  assert.deepEqual(lookup({refMsgIdx:'missing'}),[]);
  const missing={source:'引用',label:'引用第1张'};
  const direct={source:'本条',label:'本条第1张',ref:{id:'direct'}};
  const restored=lookup({refMsgIdx:'id-1'},[direct,missing]);
  assert.equal(restored.length,2);
  assert.equal(restored[0],direct);
  assert.equal(restored[1].ref,photos[0].ref);
  assert.deepEqual(lookup({refMsgIdx:'id-1',quoteConflict:true},[missing]),[missing]);
  assert.deepEqual(lookup({refMsgIdx:'id-1'},[missing,missing]),[missing,missing]);
  cardTurn(r,{sender:senderId,photos});
  r.images.bindImageInput({peer,senderId,agent,msgId:'next',files:photos});
  await r.run(edit,{prompt:'改成水彩',references:[1]});
  const panel=r.offer();
  assert.ok(panel);
  r.state.fetch=undefined;
  await r.decide(panel,{senderId});
  const editRequest=r.state.requests[2];
  assert.match(editRequest.url,/images\/edits$/);
  assert.deepEqual(Buffer.from(await editRequest.opts.body.get('image').arrayBuffer()),outputs[0]);
});

test('P6.1 后一张送达未知不丢首张，默认本人回看，换人、窗口到期均不复用', async t=>{
  const r=await rig(t);
  const peer='group:room';
  const agent=r.instance.sessions.get(peer).agent;
  r.instance.readEpoch=()=>1;
  r.state.send=()=>r.state.sent.length===1 ? {message:{id:'first'}} : {deliveryUnknown:true};
  await r.run(native,{prompts:['第一张','第二张']});
  assert.match(await r.decide(r.offer()),/未知/);
  const recall=(text,senderId='me',message={})=>r.images.candidates({peer,senderId,agent,message,text});
  const [photo]=recall('把刚画的改一下');
  assert.ok(photo?.ref);
  assert.equal(photo.implicit, true);
  assert.equal(recall('刚生成的成品').length,1);
  // 去正则后任意口语均以 implicit 暴露给主模型直判，仍严格隔离他人和转发消息
  assert.equal(recall('再生成一张猫')[0].implicit, true);
  assert.equal(recall('刚画的','other',{refMsgIdx:'first'}).length,0);
  assert.equal(recall('刚画的','me',{raw:{message_type:102}}).length,0);
  r.state.time=299999;
  assert.equal(recall('','me',{refMsgIdx:'first'})[0].ref,photo.ref);
  r.state.time++;
  assert.deepEqual(recall('刚画的','me',{refMsgIdx:'first'}),[]);
  assert.equal(photo.available('edit'),false);
});

test('P6.2 说明只保留自然短句，拒绝复述参数、确认码和虚假完成',async t=>{
  const r=await rig(t);
  const result=await r.run(native,{prompts:['蓝色围巾和针织外套']});
  assert.match(result.text,/尚未生成或扣费/);
  const panel=r.offer();
  assert.equal(panel.intro('这次试试蓝白搭配？\n[[msg]] 好看！'),'这次试试蓝白搭配？ 好看！');
  for(const text of ['已画好了','衣服给你换成蓝白秋装了','画了一张，等确认吧','蓝色围巾和针织外套','确认生图 333333','字'.repeat(500),panel.markdown])
    assert.equal(panel.intro(text),'');
});

test('P6.3 任务跟随改稿，查询仅限本人当前会话，明确引用不串单，旧确认码无法再次提交',async t=>{
  const r = await rig(t);
  const peer = 'group:room', agent = r.instance.sessions.get(peer).agent;
  const origin = {peer,sender:'me',botId:'bot',current:()=>true};
  const query = (overrides={}) => r.images.resultForTurn({peer,senderId:'me',agent,authority:origin,text:'画好了吗',...overrides});
  r.instance.readEpoch = () => 1;
  await r.run(native,{prompts:['保密提示词']});
  const old = r.offer();
  assert.match(query(),/第1版，等待确认/);
  const panel = await r.decide(old,{revision:'补充 水彩'});
  panel.onSent({id:'ticket'});
  assert.match(query(),/第2版，等待确认/);
  await r.decide(old);
  assert.equal(r.state.requests.length,0);
  const gate = Promise.withResolvers();
  r.state.fetch = () => gate.promise;
  const work = r.decide(panel);
  assert.match(query(),/正在处理.*已提交/);
  await r.decide(panel);
  gate.resolve(response());
  assert.equal(await work,'');
  assert.equal(r.state.requests.length,1);
  assert.match(query(),/全部生成并送达/);
  assert.doesNotMatch(query(),/保密|水彩|ticket|room|[0-9]{6}/);
  // 去正则后任意口语均返回短期状态元数据，仍严格隔离会话/权限/他人/冲突引用
  assert.match(query({text:'再画一张新的'}),/全部生成并送达/);
  for (const overrides of [{agent:{}},{authority:{...origin,mixed:true}},
    {authority:{...origin,current:()=>false}},{authority:{...origin,sender:'other'},senderId:'other'},
    {message:{refMsgIdx:'unknown'}},{message:{quoteConflict:true}}]) assert.equal(query(overrides),'');
  await r.run(native,{prompts:['海边']});
  await r.decide(r.offer(),{cancel:true});
  assert.match(query(),/已取消/);
  // 即使近期图池里有更早成功的成品（implicit），最新任务状态仍准确汇报“已取消”
  const status = '刚才那张图画好了没';
  const implicitFiles = r.images.candidates({peer,senderId:'me',agent,message:{},text:status});
  assert.match(query({text:status, files:implicitFiles}),/已取消/);
  assert.match(query({message:{refMsgIdx:'ticket'}}),/第2版，全部生成并送达/);
  r.state.time=299999;
  assert.match(query(),/已取消/);
  r.state.time++;
  assert.equal(query(),'');
  await r.run(native,{prompts:['城堡']});
  r.offer();
  r.state.time+=300000;
  assert.match(query(),/确认已失效/);
  r.images.stop();
  assert.equal(query(),'');
});

test('P6.3 逐张区分拒绝、未知和已送达，失败的回传不会改变结算或重新生成',async t=>{
  for (const [failure,status] of [
    ['timeout',/结果未知.*第1张已生成、已送达.*第2张生成结果未知、未发送/],
    ['reject',/部分送达.*第2张生成失败、未发送/],
    ['delivery',/部分送达.*第2张已生成、发送失败/],
    ['unknown',/结果未知.*第2张已生成、送达未知/],
  ]) {
    const r = await rig(t);
    const peer='group:room',agent=r.instance.sessions.get(peer).agent;
    r.instance.readEpoch = () => 1;
    const authority = {peer,sender:'me',botId:'bot',current:()=>true};
    r.state.fetch = () => {
      if (r.state.requests.length===2) {
        if (failure==='timeout') throw Error('HTTP 400');
        if (failure==='reject') return new Response('',{status:400});
      }
      return response();
    };
    r.state.send = () => r.state.sent.length===1 ? {message:{id:'A'}} :
      failure==='delivery' ? {ok:false} : {deliveryUnknown:true};
    await r.run(native,{prompts:['海边','火山']});
    await r.decide(r.offer());
    const query = args => r.images.resultForTurn({peer,senderId:'me',agent,authority,text:'刚才画好了吗',...args});
    assert.match(query(),status,failure);
    const files = r.images.candidates({peer,senderId:'me',agent,message:{refMsgIdx:'A'}});
    assert.match(query({files}),/编号1为已送达的第1张/);
    assert.equal(query({files:[{...files[0],available(){throw Error('expired');}}]}),'');
    assert.equal(r.state.requests.length,2);
    assert.equal(r.state.usage.length,2);
  }
});

test('无用户附图时可直接仅用机器人自身参考形象 botReference 创作（由主模型决策，不依赖正则拦截）', async t => {
  const r = await identityRig(t);
  // 清空用户附图，仅使用机器人预设参考形象
  r.routes.imageInput().referenceFiles = [];

  // 1) 仅传 botReference='portrait'（不传 references）成功准备确认卡片，确认后上传自身参考形象走 /images/edits
  const ok = await r.run(card, { action: 'create', prompts: ['坐在餐桌前开心吃热腾腾的饺子'], botReference: 'portrait' });
  assert.match(ok.text, /已准备绘图确认卡片/);
  const panel = r.offer();
  assert.ok(panel);
  assert.match(panel.markdown, /## 请确认生图 · 1 张/);
  assert.match(panel.markdown, /图1 · .*标准形象（角色参考）/);
  assert.match(panel.markdown, /确认后上传 1 张参考图/);

  assert.equal(await r.decide(panel), '');
  assert.equal(r.state.requests.length, 1);
  assert.match(r.state.requests[0].url, /\/images\/edits$/);
  assert.ok(r.state.requests[0].opts.body instanceof FormData);
  assert.equal(r.state.requests[0].opts.body.getAll('image').length, 1);

  // 2) qqbot_edit_image 同样支持无用户附图单传 botReference
  const okEdit = await r.run(edit, { prompt: '穿冬季羽绒服堆雪人', botReference: 'portrait' });
  assert.match(okEdit.text, /已准备绘图确认卡片/);
  const panel2 = r.offer();
  assert.ok(panel2);
  assert.match(panel2.text, /以图1为角色形象参考，保持角色外观特征一致，按以下要求创作：穿冬季羽绒服堆雪人/);
});

test('多机器人同群隔离：A 机器人收到 @B 确认生图/取消生图/修改需求或 /命令 时静默忽略，绝不跨 Bot 抢答', async () => {
  const { createCommandMiddleware } = await import('../lib/qq/commands.js');
  const decided = [];
  const sentReplies = [];
  const mw = createCommandMiddleware({
    imageRequests: {
      knowsCode: (code) => code === '111111',
      decide: async (args) => { decided.push(args); return '没有匹配的待确认请求'; },
    },
    getSender: () => ({
      sendMarkdown: async (_target, text) => { sentReplies.push(text); return { ok: true }; },
    }),
    logger: { info() {}, warn() {}, debug() {}, error() {} },
  });

  const runMsg = async (content, wasMentioned) => {
    let stopped = '';
    let nextCalled = false;
    const ctx = {
      message: { kind: 'group', groupOpenid: 'G1', senderId: 'U1', messageId: 'M1', content },
      replyTarget: { scope: 'group', targetId: 'G1', msgId: 'M1' },
      state: { mention: { wasMentioned } },
      stop(reason) { stopped = reason; },
    };
    await mw(ctx, async () => { nextCalled = true; });
    return { stopped, nextCalled };
  };

  // 1) @另一个机器人 确认生图 241341 → 本机器人 wasMentioned=false，静默停掉，绝不回复错误提示
  const r1 = await runMsg('<@BOT_B_OPENID> 确认生图 241341', false);
  assert.equal(r1.stopped, 'image-decision:other-bot');
  assert.equal(r1.nextCalled, false);
  assert.equal(decided.length, 0);
  assert.equal(sentReplies.length, 0);

  // 2) 未 @ 本机器人且非本机器人草稿码 → 同样静默忽略
  const r2 = await runMsg('确认生图 241341', false);
  assert.equal(r2.stopped, 'image-decision:other-bot');
  assert.equal(decided.length, 0);
  assert.equal(sentReplies.length, 0);

  // 3) @另一个机器人 /new → 静默忽略，绝不误重置本机器人会话
  const r3 = await runMsg('<@BOT_B_OPENID> /new', false);
  assert.equal(r3.stopped, 'command:other-bot');
  assert.equal(r3.nextCalled, false);

  // 4) 真正 @ 本机器人（wasMentioned=true）→ 正常进入 decide 处理
  const r4 = await runMsg('<@BOT_A_OPENID> 确认生图 111111', true);
  assert.equal(r4.stopped, 'image-decision');
  assert.equal(decided.length, 1);
  assert.equal(decided[0].code, '111111');
});

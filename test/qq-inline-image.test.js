/**
 * 图片内联测试：v0.22「图片直接进上下文」。
 *
 * 覆盖：
 *   - 策略解析（settings / 部署配置开关、上限）
 *   - 路由能力门控（文本模型不内联）
 *   - 张数 / 总字节上限、坏文件与非图片跳过、单张失败不影响其它
 *   - inbound 投递时把 image block 拼进同一条 UserMessage
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createViewBudget, inlineGenerated,
  DEFAULT_MAX_IMAGES,
  buildInlineImageBlocks,
  followupWithImageFallback,
  resolveInlinePolicy,
} from '../lib/qq/inline-image.js';
import { bindInlineSources, prepareUserInput } from '../lib/core/user-input.js';
import { createInboundHandler } from '../lib/qq/inbound.js';

// ── 测试素材 ────────────────────────────────────────────────
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38]);

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/** 假附件服务：记录 saveImage 调用，支持指定第几次失败。 */
function fakeAttachments({ mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], failOn = -1, noLimits = false } = {}) {
  const saved = [];
  let calls = 0;
  return {
    imageLimits: noLimits ? undefined : { mediaTypes },
    saved,
    saveImage: async (input) => {
      const index = calls++;
      if (index === failOn) throw new Error('save failed');
      saved.push(input);
      return {
        attachmentId: 'sha256:' + String(index).padStart(4, '0'),
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 1,
        height: 1,
        name: input.name,
      };
    },
  };
}

/** 假 llm：返回固定输入模态。 */
function fakeLlm(inputModalities = ['text', 'image']) {
  return { resolveModelInfo: async () => ({ provider: 'p', id: 'm', name: 'm', inputModalities }) };
}

/** 假 SessionManager：ctx 暴露附件/模型服务，路由可解析。 */
function fakeManager({ attachments, llm, route = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } = {}) {
  return {
    ctx: {
      get: (name) => (name === 'attachments' ? attachments : name === 'llm' ? llm : undefined),
    },
    resolveModelRoute: () => ({ route, source: route ? 'settings' : 'none' }),
  };
}

/** 在临时目录写图片文件，返回 {dir, file()}。 */
async function makeMediaDir() {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-inline-'));
  let seq = 0;
  return {
    dir,
    async file(name, bytes = PNG) {
      const path = join(dir, String(seq++) + '-' + name);
      await writeFile(path, bytes);
      return { filename: name, contentType: 'image', localPath: path, size: bytes.length, url: 'https://example.invalid/' + name };
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

const BASE_SETTINGS = {
  features: { workspace: true, web: true, stickers: true, vision: true, memory: true },
  vision: { inlineImages: true, inlineMaxImages: 4, inlineMaxBytes: 20971520 },
};

function fakeSettings(snapshot = BASE_SETTINGS) {
  return { get: () => snapshot };
}

// ── 策略解析 ────────────────────────────────────────────────

test('策略：默认开启，上限来自 settings.vision', () => {
  const policy = resolveInlinePolicy({ settings: fakeSettings(), config: {} });
  assert.equal(policy.enabled, true);
  assert.equal(policy.maxImages, 4);
  assert.equal(policy.maxTotalBytes, 20971520);
});

test('策略：settings.features.vision=false 时不内联', () => {
  const policy = resolveInlinePolicy({
    settings: fakeSettings({ ...BASE_SETTINGS, features: { ...BASE_SETTINGS.features, vision: false } }),
    config: {},
  });
  assert.equal(policy.enabled, false);
});

test('策略：settings.vision.inlineImages=false / 部署配置关闭时不内联', () => {
  const offBySettings = resolveInlinePolicy({
    settings: fakeSettings({ ...BASE_SETTINGS, vision: { ...BASE_SETTINGS.vision, inlineImages: false } }),
    config: {},
  });
  assert.equal(offBySettings.enabled, false);
  const offByConfig = resolveInlinePolicy({ settings: fakeSettings(), config: { vision: { inlineImages: false } } });
  assert.equal(offByConfig.enabled, false);
  const offByDeploy = resolveInlinePolicy({ settings: fakeSettings(), config: { vision: { enabled: false } } });
  assert.equal(offByDeploy.enabled, false);
});

test('策略：部署配置覆盖上限，越界被夹紧', () => {
  const policy = resolveInlinePolicy({
    settings: fakeSettings(),
    config: { vision: { inlineMaxImages: 99, inlineMaxBytes: 1 } },
  });
  assert.equal(policy.maxImages, 10, '张数硬上限 10');
  assert.equal(policy.maxTotalBytes, 1024 * 1024, '字节下限 1MB');
});

// ── 内联构建 ────────────────────────────────────────────────

test('内联：路由支持图片时每张图生成一个 image block', async (t) => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const a = await media.file('a.png', PNG);
  const b = await media.file('b.jpg', JPEG);
  const blocks = await buildInlineImageBlocks({
    downloaded: [a, b],
    manager: fakeManager({ attachments, llm: fakeLlm() }),
    settings: fakeSettings(),
    config: {},
    logger: silentLogger,
  });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'image');
  assert.ok(blocks[0].attachment && blocks[0].attachment.attachmentId);
  assert.equal(attachments.saved[0].mediaType, 'image/png');
  assert.equal(attachments.saved[1].mediaType, 'image/jpeg');
  assert.equal(attachments.saved[0].name, 'a.png');
});

test('内联：文件被同名同大小的另一张图替换后，跳过摘要不符的位置', async t => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const a = await media.file('a.png');
  const b = await media.file('b.png');
  a.sha256 = b.sha256 = createHash('sha256').update(PNG).digest('hex');
  await writeFile(a.localPath, JPEG);
  const blocks = await buildInlineImageBlocks({
    downloaded: [a, b], manager: fakeManager({ attachments, llm: fakeLlm() }), logger: silentLogger,
  });
  assert.equal(blocks.length, 1);
  assert.equal(attachments.saved[0].name, 'b.png');
});

test('内联：模型不支持图片（text-only）时不内联，也不写附件', async (t) => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const a = await media.file('a.png');
  const blocks = await buildInlineImageBlocks({
    downloaded: [a],
    manager: fakeManager({ attachments, llm: fakeLlm(['text']) }),
    settings: fakeSettings(),
    config: {},
    logger: silentLogger,
  });
  assert.deepEqual(blocks, []);
  assert.equal(attachments.saved.length, 0);
});

test('内联：看图开关关闭时不内联', async (t) => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const a = await media.file('a.png');
  const blocks = await buildInlineImageBlocks({
    downloaded: [a],
    manager: fakeManager({ attachments, llm: fakeLlm() }),
    settings: fakeSettings({ ...BASE_SETTINGS, features: { ...BASE_SETTINGS.features, vision: false } }),
    config: {},
    logger: silentLogger,
  });
  assert.deepEqual(blocks, []);
  assert.equal(attachments.saved.length, 0);
});

test('内联：超过张数上限只取前几张', async (t) => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const files = [];
  for (let i = 0; i < 5; i += 1) files.push(await media.file('p' + i + '.png'));
  const blocks = await buildInlineImageBlocks({
    downloaded: files,
    manager: fakeManager({ attachments, llm: fakeLlm() }),
    settings: fakeSettings(),
    config: { vision: { inlineMaxImages: 2 } },
    logger: silentLogger,
  });
  assert.equal(blocks.length, 2);
  assert.equal(attachments.saved.length, 2);
});

test('内联：单张保存失败不影响其它图', async (t) => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments({ failOn: 0 });
  const a = await media.file('a.png');
  const b = await media.file('b.png');
  const blocks = await buildInlineImageBlocks({
    downloaded: [a, b],
    manager: fakeManager({ attachments, llm: fakeLlm() }),
    settings: fakeSettings(),
    config: {},
    logger: silentLogger,
  });
  assert.equal(blocks.length, 1);
});

test('内联：坏文件 / 非图片 / 文件不存在会被跳过', async (t) => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const good = await media.file('good.png');
  const bad = await media.file('bad.bin', Uint8Array.from(new Array(16).fill(0x00)));
  const missing = { filename: 'gone.png', contentType: 'image', localPath: join(media.dir, 'nope.png') };
  const notImage = { filename: 'x.mp4', contentType: 'video', localPath: good.localPath };
  const blocks = await buildInlineImageBlocks({
    downloaded: [bad, missing, notImage, good],
    manager: fakeManager({ attachments, llm: fakeLlm() }),
    settings: fakeSettings(),
    config: {},
    logger: silentLogger,
  });
  assert.equal(blocks.length, 1);
});

test('内联：manager 缺 ctx / 附件服务不可用时不抛错', async () => {
  const empty = await buildInlineImageBlocks({
    downloaded: [{ contentType: 'image', localPath: '/tmp/x.png' }],
    manager: {},
    settings: fakeSettings(),
    config: {},
    logger: silentLogger,
  });
  assert.deepEqual(empty, []);
});

test('内联：路由无法解析时不内联（避免对未知模型塞图）', async (t) => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const a = await media.file('a.png');
  const blocks = await buildInlineImageBlocks({
    downloaded: [a],
    manager: fakeManager({ attachments, llm: fakeLlm(), route: null }),
    settings: fakeSettings(),
    config: {},
    logger: silentLogger,
  });
  assert.deepEqual(blocks, []);
});

test('内联：默认张数 = ' + DEFAULT_MAX_IMAGES, () => {
  assert.equal(DEFAULT_MAX_IMAGES, 4);
});

// ── 带图投递的纯文本兜底 ───────────────────────────────────

/** 记录 followup 调用；第 failFirst 次抛错。 */
function fakeAgent({ failFirst = 0 } = {}) {
  const calls = [];
  return {
    calls,
    followup: async (message) => {
      calls.push(message);
      if (calls.length <= failFirst) throw new Error('followup rejected');
    },
  };
}

test('投递：带图首次成功，不降级', async () => {
  const agent = fakeAgent();
  const result = await followupWithImageFallback({
    agent: agent,
    body: '文字',
    imageBlocks: [{ type: 'image', attachment: { attachmentId: 'sha256:1' } }],
    logger: silentLogger,
  });
  assert.deepEqual(result, { delivered: true, degraded: false });
  assert.equal(agent.calls.length, 1);
  assert.deepEqual(agent.calls[0].content.map((b) => b.type), ['text', 'image']);
});

test('投递：带图消息构造失败时，只提交一次纯文本', async () => {
  const agent = fakeAgent();
  const result = await followupWithImageFallback({
    agent: agent,
    body: '文字\nImage: /tmp/a.png',
    imageBlocks: [{ type: 'image', attachment: { attachmentId: 'sha256:1' } }],
    makeUserMessage(input) {
      if (input.content.length > 1) throw new Error('invalid attachment');
      return input;
    },
    logger: silentLogger,
  });
  assert.deepEqual(result, { delivered: true, degraded: true });
  assert.equal(agent.calls.length, 1);
  assert.equal(agent.calls[0].content.length, 1);
  assert.equal(agent.calls[0].content[0].type, 'text');
  assert.ok(agent.calls[0].content[0].text.includes('Image: /tmp/a.png'));
});

test('投递：纯文本失败直接抛错（没有图就不重试）', async () => {
  const agent = fakeAgent({ failFirst: 1 });
  await assert.rejects(
    () => followupWithImageFallback({ agent: agent, body: '文字', imageBlocks: [], logger: silentLogger }),
    /followup rejected/,
  );
  assert.equal(agent.calls.length, 1);
});

test('投递：带图消息入箱结果不明，抛出原错误且不重投', async () => {
  const agent = fakeAgent({ failFirst: 1 });
  await assert.rejects(
    () => followupWithImageFallback({
      agent: agent,
      body: '文字',
      imageBlocks: [{ type: 'image', attachment: { attachmentId: 'sha256:1' } }],
      logger: silentLogger,
    }),
    /followup rejected/,
  );
  assert.equal(agent.calls.length, 1);
});

// ── inbound 投递装配 ────────────────────────────────────────

test('inbound：图片作为 image block 与文本一起投递', async () => {
  const captured = [];
  const record = {
    agent: {
      followup: (message) => captured.push(message),
      whenIdle: async () => {},
    },
    turn: { current: null },
    quoteNext: false,
    lastActivity: 0,
  };
  const handler = createInboundHandler({
    config: { appId: 'app' },
    logger: silentLogger,
    manager: { getOrCreate: async () => record },
    settings: { get: () => BASE_SETTINGS },
    stats: {},
    buildImageBlocks: async () => [{ type: 'image', attachment: { attachmentId: 'sha256:dead' } }],
  });
  await handler({
    message: { kind: 'c2c', senderId: 'u1', senderName: 'Alice', content: '看看这个', messageId: 'm1' },
    state: {},
    replyTarget: { scope: 'c2c', targetId: 'u1' },
  });
  assert.equal(captured.length, 1);
  const content = captured[0].content;
  assert.equal(content[0].type, 'text');
  assert.ok(content[0].text.includes('看看这个'));
  assert.equal(content[1].type, 'image');
});

test('inbound：内联器抛错时降级为纯文本，不阻断投递', async () => {
  const captured = [];
  const record = {
    agent: { followup: (m) => captured.push(m), whenIdle: async () => {} },
    turn: { current: null },
    quoteNext: false,
    lastActivity: 0,
  };
  const handler = createInboundHandler({
    config: { appId: 'app' },
    logger: silentLogger,
    manager: { getOrCreate: async () => record },
    settings: { get: () => BASE_SETTINGS },
    stats: {},
    buildImageBlocks: async () => { throw new Error('boom'); },
  });
  await handler({
    message: { kind: 'c2c', senderId: 'u1', content: '文字', messageId: 'm1' },
    state: {},
    replyTarget: { scope: 'c2c', targetId: 'u1' },
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].content.length, 1);
  assert.equal(captured[0].content[0].type, 'text');
});

test('inbound：带图消息提交后抛错时不再提交第二条', async () => {
  const calls = [];
  const record = {
    agent: {
      followup: (message) => {
        calls.push(message);
        if (calls.length === 1) throw new Error('reject image');
      },
      whenIdle: async () => {},
    },
    turn: { current: null },
    quoteNext: false,
    lastActivity: 0,
  };
  const handler = createInboundHandler({
    config: { appId: 'app' },
    logger: silentLogger,
    manager: { getOrCreate: async () => record },
    settings: { get: () => BASE_SETTINGS },
    stats: {},
    buildImageBlocks: async () => [{ type: 'image', attachment: { attachmentId: 'sha256:dead' } }],
  });
  await handler({
    message: { kind: 'c2c', senderId: 'u1', content: '看图', messageId: 'm1' },
    state: {},
    replyTarget: { scope: 'c2c', targetId: 'u1' },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].content.map((b) => b.type), ['text', 'image']);
});

test('内联使用首轮和切换后的实际选择，清空选择时不沿用旧的视觉能力', async t => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const queries = [];
  const llm = {
    async resolveModelInfo(provider, model) {
      queries.push([provider, model]);
      return { inputModalities: model === 'vision' ? ['text', 'image'] : ['text'] };
    },
  };
  const vision = { provider: 'host', model: 'vision' };
  let selected = vision;
  let header;
  const record = { agent: { model: { current: () => selected }, session: { requestHeader: () => header } } };
  const args = {
    record, downloaded: [await media.file('a.png')], settings: fakeSettings(),
    manager: fakeManager({ attachments, llm, route: vision }), logger: silentLogger,
  };
  assert.equal((await buildInlineImageBlocks(args)).length, 1);
  header = { config: vision };
  selected = { provider: 'new', model: 'text' };
  assert.deepEqual(await buildInlineImageBlocks(args), []);
  selected = undefined;
  assert.deepEqual(await buildInlineImageBlocks(args), []);
  assert.deepEqual(queries, [['host', 'vision'], ['new', 'text']]);
  assert.equal(attachments.saved.length, 1);
});

test('内联：同一本地文件只占一个图片额度，不挤掉下一张独立图片', async t => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const attachments = fakeAttachments();
  const first = await media.file('a.png', PNG);
  const second = await media.file('b.jpg', JPEG);
  const blocks = await buildInlineImageBlocks({
    downloaded: [first, { ...first, filename: 'same.png' }, second],
    manager: fakeManager({ attachments, llm: fakeLlm() }),
    settings: fakeSettings(), maxImages: 2, logger: silentLogger,
  });
  assert.equal(blocks.length, 2);
  assert.deepEqual(attachments.saved.map(s => s.name), ['a.png', 'b.jpg']);
});

test('R3.3 首图保存失败与张数裁剪按成功内联顺序说明，纯文本降级不保留说明', async t => {
  const { prepareUserInput } = await import('../lib/core/user-input.js');
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const downloaded = [await media.file('a'), await media.file('b'), await media.file('c')];
  const files = downloaded.map(f => ({ path: f.localPath }));
  const manager = fakeManager({ attachments: fakeAttachments({ failOn: 0 }), llm: fakeLlm() });
  const blocks = await buildInlineImageBlocks({ downloaded, manager, maxImages: 1, logger: silentLogger });
  const build = fn => prepareUserInput(fn, '原文', blocks, files).message.content[0].text;
  assert.equal(build(input => input), '原文\n[本轮内联图片] 第1张对应编号2');
  assert.equal(build(input => {
    if (input.content.length > 1) throw new Error('failed');
    return input;
  }), '原文');
});

test('R3.3 零张、模型未声明视觉、保存时热切独立模式均不内联', async t => {
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const downloaded = [await media.file('a')];
  const vision = { inlineMaxImages: 0 };
  const settings = { get: () => ({ vision }) };
  let saved = 0;
  const attachments = { saveImage() { saved++; vision.mode = 'dedicated'; return {}; } };
  const build = llm => buildInlineImageBlocks({ downloaded, manager: fakeManager({ attachments, llm }), settings, logger: silentLogger });
  assert.deepEqual(await build(fakeLlm()), []);
  vision.inlineMaxImages = 2;
  assert.deepEqual(await build({ resolveModelInfo: async () => ({}) }), []);
  assert.equal(saved, 0);
  assert.deepEqual(await build(fakeLlm()), []);
  assert.equal(saved, 1);
});

test('R3.3 宿主准备期间切为独立模式，入箱前去除已保存的图片和内联说明', async t => {
  const { prepareUserInput } = await import('../lib/core/user-input.js');
  const media = await makeMediaDir();
  t.after(() => media.cleanup());
  const file = await media.file('a');
  const vision = { mode: 'llm' };
  const blocks = await buildInlineImageBlocks({ downloaded: [file], settings: { get: () => ({ vision }) },
    manager: fakeManager({ attachments: fakeAttachments(), llm: fakeLlm() }), logger: silentLogger });
  assert.equal(blocks.length, 1);
  vision.mode = 'dedicated';
  const { message } = prepareUserInput(input => input, '原文', blocks, [{ path: file.localPath }]);
  assert.deepEqual(message.content, [{ type: 'text', text: '原文' }]);
});

test('R4.1 回看并发共享剩余字节预算，失败释放，热切模型后失效', async () => {
  const { createViewBudget } = await import('../lib/qq/inline-image.js');
  const route = { provider: 'fixture', model: 'a' };
  const manager = { ctx: { get: () => ({ resolveModelInfo: async () => ({ inputModalities: ['image'] }) }) } };
  const reserve = createViewBudget({ manager, record: { agent: { model: { current: () => route } } },
    settings: { get: () => ({ vision: { inlineMaxBytes: 1024 * 1024 } }) },
    blocks: [{ attachment: { bytes: 1024 * 1024 - 10 } }] });
  const slots = (await Promise.all([reserve(8, 'image/png'), reserve(8, 'image/png')])).filter(Boolean);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].valid(), true);
  slots[0].release();
  const slot = await reserve(10, 'image/png');
  assert.equal(slot.valid(), true);
  route.model = 'b';
  assert.equal(slot.valid(), false);
});

test('P6.4 直接附件与成品共用预算，编号按对象绑定，失效、纯文本和独立视觉不注入', async () => {
  const photo = id => ({recent:true,taskId:'private-task',available:purpose=>purpose==='view',
    ref:{attachmentId:id,mediaType:'image/png',width:12,height:12,bytes:80,data:'secret',path:'/secret'}});
  const files = [photo('missing'),{path:'original'},photo('output'),photo('extra')];
  files[0].available = () => false;
  const blocks = bindInlineSources([{type:'image',attachment:{bytes:50}}],['original'],()=>true);
  let live = true;
  const budget = (vision={},modalities) => createViewBudget({
    blocks,manager:fakeManager({llm:fakeLlm(modalities)}),
    settings:{get:()=>({vision:{inlineMaxImages:2,...vision}})},
  });
  const reserve = budget();
  const result = await inlineGenerated(blocks,files,reserve,()=>live);
  const input = () => prepareUserInput(x=>x,'追问',result,files);
  const {message} = input();
  assert.equal(message.content.length,3);
  assert.match(message.content[0].text,/第1张对应编号2、第2张对应编号3/);
  assert.equal(message.content[2].attachment.attachmentId,'output');
  assert.doesNotMatch(JSON.stringify(message),/secret|private-task|extra/);
  assert.equal(await reserve(1,'image/png'),undefined);
  live = false;
  assert.equal(input().degraded,true);
  assert.equal(input().message.content.length,1);
  for (const disabled of [budget({},['text']),budget({mode:'dedicated'}),budget({inlineMaxImages:1})])
    assert.equal(await inlineGenerated(blocks,files,disabled,()=>true),blocks);
  const large = photo('large');
  large.ref.bytes = 1024*1024;
  assert.equal(await inlineGenerated(blocks,[large],budget({inlineMaxBytes:1024*1024}),()=>true),blocks);
  // 未明确引用的隐式近期成品图（implicit）仅暴露编号给主模型，不自动内联字节
  const implicitPhoto = { ...photo('implicit-output'), implicit: true };
  assert.equal(await inlineGenerated(blocks, [implicitPhoto], budget(), () => true), blocks);
});

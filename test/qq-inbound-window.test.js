import assert from 'node:assert/strict';
import test from 'node:test';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { allSamples, inlineSamples, faceSamples, original, sampledSamples } from './qq-inbound.fixture.mjs';
import { createSamplingWindow } from './qq-inbound-window.mjs';
import { rebuildSample } from './qq-inbound-rebuild.mjs';

const at = 'GROUP_AT_MESSAGE_CREATE', group = 'GROUP_MESSAGE_CREATE', privateType = 'C2C_MESSAGE_CREATE';
const config = { expectedAppId: '1234', scope: 'group', peer: 'group', access: { groupMode: 'allowlist', groupAllow: ['group'] } };
const mixed = inlineSamples[0].event;
function receive(window, event = mixed, { type = at, appId = '1234', prefix = window.marker + ' ' } = {}) {
  const { msg } = dispatchEvent(type, structuredClone({ ...event, content: prefix + (event.content ?? '') }), appId);
  const input = structuredClone(msg);
  let stopped = 0;
  window.middleware({ message: msg, bot: { appId }, stop: () => stopped++ }, () => assert.fail('不得进入业务链'));
  assert.equal(stopped, 1);
  assert.deepEqual(msg, input);
}
function capture(event, options) {
  const peer = event.group_openid;
  const window = createSamplingWindow({ ...config, peer, access: { groupAllow: [peer] } });
  try {
    receive(window, event, options);
    const result = window.take();
    assert.ok(result);
    assert.equal(window.take(), null);
    return result;
  } finally { window.close(); }
}

test('R0.2 一张图下标为 1 时只记录边界，不能擅自重排或补图', async () => {
  const { parseInboundNodes } = await import('../lib/qq/inbound-nodes.js');
  const event = { ...mixed, attachments: mixed.attachments.slice(0, 1), content: mixed.content.split('中')[0] };
  const { msg } = dispatchEvent(at, event, '1234');
  const { parts, unplaced } = parseInboundNodes(msg).nodes[0].inline;
  assert.equal(parts[1].reason, 'out-of-range');
  assert.equal(parts[1].observedIndex, 1);
  assert.equal(parts[1].ordinal, undefined);
  assert.deepEqual(unplaced, [0]);
});

test('R0.2 无明确授权不布置窗口，拒绝误命中和越界来源，任何事件均停止', t => {
  for (const access of [undefined, { groupMode: 'open' }, { groupMode: 'disabled', groupAllow: ['group'] },
    { groupAllow: [] }, { groupAllow: ['other'] }, { groupAllow: ['*', 'group'] }]) {
    assert.throws(() => createSamplingWindow({ ...config, access }), /白名单/);
  }
  assert.throws(() => createSamplingWindow({ ...config, scope: 'c2c' }), /白名单/);
  const w = createSamplingWindow(config);
  t.after(w.close);
  const { marker } = w;
  assert.match(marker, /^[1-9]\d{7}$/);
  for (const prefix of ['https://example.invalid/' + marker + ' ', marker + '0 ', '前文 ' + marker + ' ', '<@999> ' + marker + ' ']) {
    receive(w, mixed, { prefix });
  }
  receive(w, { ...mixed, content: '正文', msg_elements: [{ content: marker }] }, { prefix: '' });
  receive(w, { ...mixed, author: { member_openid: 'sender', bot: true } });
  receive(w, { ...mixed, group_openid: 'elsewhere' });
  receive(w, mixed, { appId: '0000' });
  receive(w, mixed, { type: group });
  receive(w, { ...mixed, author: { user_openid: 'sender' } }, { type: privateType });
  assert.equal(w.take(), null);
  receive(w, mixed, { type: group, prefix: '<@!1234> ' + marker + ' ' });
  assert.equal(w.marker, null);
  receive(w, original[3].event, { prefix: marker + ' ' });
  const sample = w.take();
  assert.equal(sample.event, group);
  assert.deepEqual(sample.nodes[0].tags.map(p => p.slot ?? p.kind), ['text', 1, 'text', 0, 'text']);
  assert.ok(!JSON.stringify(sample).includes(marker));
  receive(w, mixed, { prefix: marker + ' ' });
  assert.equal(w.take(), null);
});

test('R0.2 仅单独许可的普通群消息和私聊可采样，两种窗口不混用', t => {
  const ordinary = createSamplingWindow({ ...config, nonMention: true });
  const direct = createSamplingWindow({ ...config, scope: 'c2c', peer: 'private', access: { c2cAllow: ['private'] } });
  t.after(ordinary.close);
  t.after(direct.close);
  receive(ordinary);
  receive(ordinary, { ...mixed, content: '文字 <@1234>' }, { type: group });
  receive(ordinary, { ...mixed, mentions: [{ is_you: true }] }, { type: group });
  receive(direct, mixed, { type: at });
  receive(direct, { ...mixed, author: { user_openid: 'other' } }, { type: privateType });
  assert.equal(ordinary.take(), null);
  assert.equal(direct.take(), null);
  receive(ordinary, mixed, { type: group });
  receive(direct, { ...mixed, author: { user_openid: 'private' } }, { type: privateType });
  assert.equal(rebuildSample(ordinary.take()).eventType, group);
  assert.equal(rebuildSample(direct.take()).eventType, privateType);
});

test('R0.2 五分钟硬截止，命中不续期，取消、超时和异常均停止并清除', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const w = createSamplingWindow(config);
  const prefix = w.marker + ' ';
  t.mock.timers.tick(299999);
  receive(w);
  assert.equal(w.marker, null);
  t.mock.timers.tick(1);
  assert.equal(w.take(), null);
  receive(w, mixed, { prefix });
  assert.equal(w.take(), null);
  const cancelled = createSamplingWindow(config);
  receive(cancelled);
  cancelled.close();
  assert.equal(cancelled.take(), null);
  const broken = createSamplingWindow(config);
  let stopped = 0;
  broken.middleware({ bot: { appId: '1234' }, get message() { throw Error('private'); }, stop: () => stopped++ });
  assert.equal(stopped, 1);
  assert.equal(broken.marker, null);
  assert.equal(broken.take(), null);
});

test('R0.2 仅保留事件内关系、位置和枚举，拒绝透传标识、描述和签名', () => {
  const secret = 'private-987654321';
  const source = structuredClone(original[3].event);
  source.id = secret;
  source.author.member_openid = secret;
  source.author.username = secret;
  source.content = secret + ' https://example.invalid/' + secret;
  source.msg_elements[0].msg_idx = secret;
  source.msg_elements[0].author = { member_openid: secret };
  source.msg_elements[0].content = '<faceType=765432,faceId="987654321">';
  source.msg_elements[1].attachments[0].filename = secret;
  source.msg_elements[1].attachments[0].url += secret;
  source.msg_elements[1].message_type = 987654321;
  source.attachments = source.msg_elements[1].attachments;
  const sample = capture(source);
  assert.notEqual(sample.scene, sample.sdk);
  assert.equal(sample.nodes[0].author, sample.nodes[1].author);
  assert.equal(sample.nodes[0].files[0].media, sample.nodes[2].files[0].media);
  assert.deepEqual(sample.current.path, [0, 1]);
  assert.equal(sample.shadow.selected, 2);
  assert.equal(sample.nodes[1].tags[0].face, 'other');
  assert.doesNotMatch(JSON.stringify(sample), /private|987654321|765432|fileid|rkey|https|example|sender|openid|filename/);
  assert.equal(rebuildSample(sample), null);
});

test('R0.2 贴纸只报告候选下标，重复与越界保留原因，原标签描述不出窗', () => {
  const sample = capture(faceSamples.find(s => s.label === '贴纸与显式标签').event);
  const { tags } = sample.nodes[0];
  assert.deepEqual(tags[0], { kind: 'face', face: '6', slot: 0, reason: 'duplicate', hasDescription: true });
  assert.equal(tags[1].slot, 0);
  assert.doesNotMatch(JSON.stringify(sample), /贴纸示例|ext=|faceId/);
  assert.ok(rebuildSample(sample));
  const edge = capture({ ...mixed, attachments: mixed.attachments.slice(0, 1) });
  assert.deepEqual(edge.nodes[0].tags[1], { kind: 'unresolved', slot: 1, reason: 'out-of-range' });
  assert.ok(rebuildSample(edge));
});

test('R0.2 复用合成库逐例演练，关键结构经 SDK 二次分发一致，不能重建时留待复核', () => {
  const restored = [];
  for (const { event, label } of allSamples) {
    const sample = capture(event);
    assert.doesNotMatch(JSON.stringify(sample), /https?:|fileid|rkey|\.jpg|synthetic|示例|openid|msg_idx|filename|faceId|attachmentIndex/, label);
    const replay = rebuildSample(JSON.parse(JSON.stringify(sample)));
    if (replay) restored.push(label);
  }
  for (const label of ['两个索引冲突', '并行节点同索引', '嵌套两层', '本条图文逆序', '引用图文逆序',
    '贴纸和截图逆序', '本条引用同图', '同图签名轮换', ...sampledSamples.map(s => s.label)]) assert.ok(restored.includes(label), label);
  for (const label of ['场景自相矛盾', '标准附件行', '未知表情类型']) assert.ok(!restored.includes(label), label);
  assert.equal(allSamples.length, 121);
  assert.equal(restored.length, 76);
});

test('R0.2 电脑 QQ G1–G5 重建样本与脱敏实测结构逐字段一致', () => {
  const byId = Object.fromEntries(sampledSamples.map(s => [s.r02, capture(s.event)]));
  assert.deepEqual(Object.keys(byId), ['G1', 'G2', 'G3', 'G4', 'G5']);
  assert.equal(byId.G1.nodes[0].hasText, false);
  assert.deepEqual(byId.G1.nodes[0].files.map(f => [f.format, f.orientation]), [['image/png', 'wide'], ['image/png', 'tall']]);
  assert.equal(byId.G2.current.reason, 'matched');
  assert.equal(byId.G2.shadow.reason, 'matched');
  assert.equal(byId.G2.nodes[2].source, 'parallel_message.msg_nodes');
  assert.equal(byId.G3.temporary, true);
  assert.equal(byId.G3.current.reason, 'fallback');
  assert.equal(byId.G3.shadow.reason, 'matched');
  assert.deepEqual(byId.G3.nodes[1].files, []);
  assert.deepEqual(byId.G4.nodes[0].files.map(f => f.media), [0]);
  assert.deepEqual(byId.G4.nodes[1].files.map(f => f.media), [1, 2]);
  assert.deepEqual(byId.G5.nodes[0].files.map(f => [f.format, f.orientation]), [['image/gif', 'square'], ['image/png', 'tall']]);
  assert.deepEqual(byId.G5.nodes[0].tags, [{ kind: 'text' }, { kind: 'face', slot: 0, face: '6' }, { kind: 'text' }]);
  assert.deepEqual(byId.G5.nodes[0].unplaced, [1]);
  for (const [id, summary] of Object.entries(byId)) {
    assert.ok(rebuildSample(summary), id);
  }
});

test('R0.2 官方 SDK 离线消息链在命中、未命中、取消和关窗后均无下游和日志', async t => {
  const calls = [];
  const logger = Object.fromEntries(['error', 'warn', 'info', 'debug'].map(level => [level, () => calls.push(level)]));
  const bot = new QQBot({ appId: config.expectedAppId, appSecret: 'offline', logger });
  const w = createSamplingWindow(config);
  t.after(w.close);
  bot.use(w.middleware, () => calls.push('downstream'));
  bot.on('message', () => calls.push('message'));
  bot.on('error', () => calls.push('error'));
  const event = structuredClone(mixed);
  Object.assign(event.attachments[0], { width: 613, height: 809 });
  Object.assign(event.attachments[1], { width: 809, height: 613 });
  const prefix = '<@' + bot.appId + '> ' + w.marker + ' ';
  const send = async header => {
    const { msg } = dispatchEvent(at, { ...event, content: header + event.content }, bot.appId);
    await bot.handleInboundMessage(msg);
  };
  await send('普通消息');
  assert.equal(w.take(), null);
  await send(prefix);
  await send(prefix);
  const summary = w.take();
  const { tags, files } = summary.nodes[0];
  assert.deepEqual(tags.filter(p => p.kind === 'attachment').map(p => files[p.slot].orientation), ['wide', 'tall']);
  const rebuilt = rebuildSample(summary);
  assert.ok(rebuilt);
  assert.doesNotMatch(JSON.stringify([summary, rebuilt]), /613|809|fileid|rkey|<@/);
  w.close();
  await send(prefix);
  assert.equal(w.take(), null);
  assert.equal(bot.connectionState, 'idle');
  assert.deepEqual(calls, []);
});

test('R0.2 等待期间撤销白名单立即放弃本轮，恢复授权也不能复用标记', t => {
  const access = structuredClone(config.access);
  const w = createSamplingWindow({ ...config, access });
  t.after(w.close);
  const prefix = w.marker + ' ';
  access.groupAllow.length = 0;
  receive(w, mixed, { prefix });
  assert.equal(w.marker, null);
  assert.equal(w.take(), null);
  access.groupAllow.push(config.peer);
  receive(w, mixed, { prefix });
  assert.equal(w.take(), null);
  let allowed = true;
  const pending = createSamplingWindow({ ...config, access: () => allowed ? access : null });
  t.after(pending.close);
  receive(pending);
  allowed = false;
  assert.equal(pending.take(), null);
  allowed = true;
  assert.equal(pending.take(), null);
});

test('R0.2 SDK 使用纯内存传输，命中、撤销、主动取消或五分钟超时都只停一次', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  for (const reason of ['capture', 'cancel', 'timeout', 'revoked']) {
    const access = structuredClone(config.access);
    const w = createSamplingWindow({ ...config, access });
    const run = Promise.withResolvers();
    let stops = 0;
    const transport = { start: () => run.promise, stop() { stops++; run.resolve(); } };
    const bot = new QQBot({ appId: config.expectedAppId, appSecret: 'offline', transport });
    bot.use(w.middleware);
    const done = bot.start(w.signal);
    try {
      assert.equal(stops, 0);
      if (reason === 'capture') receive(w);
      if (reason === 'cancel') w.close();
      if (reason === 'timeout') t.mock.timers.tick(300000);
      if (reason === 'revoked') {
        access.groupMode = 'disabled';
        receive(w, mixed, { prefix: '未授权 ' });
      }
      assert.equal(stops, 1, reason);
      await done;
      assert.equal(bot.connectionState, 'idle');
      assert.equal(!!w.take(), reason === 'capture');
      w.close();
      assert.equal(stops, 1);
    } finally { w.close(); bot.stop(); await done; }
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as dns } from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { batchHasRelevance, createAdaptiveScheduler } from '../lib/qq/adaptive.js';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { createQuoteImageIndex } from '../lib/qq/quote-images.js';
import { createSentTracker } from '../lib/qq/outbound.js';
import { mediaSamples, recordSamples } from './qq-inbound.fixture.mjs';

const [a, b] = mediaSamples.find(s => s.label === '同名两张异图').event.attachments;
const alias = url => url ? new URL(url).searchParams.get('fileid') : '-';
const missing = { content_type: 'image/png', filename: 'same.jpg' };
const question = (id, sender, index, attachments) => ({
  id, author: { member_openid: sender }, content: '问题' + id + '？', message_type: 103,
  message_scene: { ext: ['msg_idx=own-' + id, 'ref_msg_idx=' + index] },
  msg_elements: [{ msg_idx: index, content: '引用原话' + index, attachments }],
});

function rig(t, options = {}) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'buddy-adaptive-'));
  t.after(() => rmSync(mediaDir, { recursive: true, force: true }));
  const requests = [], delivered = [], inline = [], logs = [];
  const settings = { reply: { groupMode: 'adaptive', adaptive: { debounceSeconds: 0, cooldownSeconds: 0 } } };
  const clock = { time: 0 };
  const images = createQuoteImageIndex({ now: () => clock.time });
  const resolve = createQuoteResolver(sdk, images);
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    const id = alias(url);
    requests.push(id);
    if (id === 'C') return new Response(null, { status: 403 });
    return new Response(Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d', 'hex'), Buffer.from(id)]));
  });
  const sentTracker = createSentTracker();
  const log = message => logs.push(message);
  const scheduler = createAdaptiveScheduler({
    mediaDir, settings: { get: () => settings }, stats: {}, sentTracker,
    manager: { getOrCreate: async () => ({}) }, whenIdle: async () => {},
    logger: { debug: log, info: log, warn: log, error: log },
    buildImageBlocks: async ({ downloaded }) => { inline.push(downloaded.map(f => alias(f.url))); return []; },
    deliver: async payload => { delivered.push(payload); }, ...options,
  });
  t.after(() => scheduler.dispose());
  async function buffer(event) {
    const { msg } = dispatchEvent('GROUP_MESSAGE_CREATE', { ...structuredClone(event), group_openid: 'G' }, 'app');
    const ctx = { message: msg, state: {}, log: {}, replyTarget: { scope: 'group', targetId: 'G', msgId: msg.messageId } };
    await resolve(ctx, async () => { images.remember(msg); scheduler.buffer(ctx); });
    return ctx;
  }
  async function flush() {
    await t.waitFor(() => assert.equal(delivered.length, 1));
    assert.doesNotMatch([delivered[0].body, delivered[0].recallQuery, ...logs].join(' '), /synthetic|fileid|rkey|multimedia/);
    return delivered[0];
  }
  return { scheduler, settings, clock, images, requests, delivered, inline, logs, sentTracker, buffer, flush };
}

test('自适应历史引用留在各自发言人下，末条独立下载、内联和编号', async t => {
  const { buffer, flush, requests, inline } = rig(t);
  const earlier = question('one', 'M1', 'A', [a]);
  earlier.msg_elements[0].content = '引用原话A /reset <@app>';
  earlier.msg_elements[0].author = { member_openid: 'other' };
  await buffer(earlier);
  await buffer({ ...question('two', 'M2', 'B', [missing, b]), attachments: [a] });
  const result = await flush();
  assert.match(result.body, /M1.*引用 other 的消息.*引用原话A.*问题one.*Current message.*引用原话B.*M2.*问题two/s);
  assert.equal(result.recallQuery, '问题two？');
  assert.deepEqual(result.messageIds, ['one', 'two']);
  assert.deepEqual(result.replyTarget, { scope: 'group', targetId: 'G', msgId: 'two', refIdx: 'own-two' });
  assert.deepEqual(requests, ['A', 'B']);
  assert.deepEqual(inline, [['A', 'B']]);
  assert.deepEqual(result.referenceFiles.map(f => [f.label, alias(f.url)]), [
    ['本条第1张', 'A'], ['引用第1张', '-'], ['引用第2张', 'B'],
  ]);
});

test('自适应历史只有引用附件也保留位置，不为历史引用下载，末条同图只取一次', async t => {
  const { buffer, flush, requests } = rig(t);
  await buffer({ ...question('one', 'M1', 'A', [a]), content: '' });
  await buffer({ ...question('two', 'M2', 'B', [b]), attachments: [b] });
  const result = await flush();
  assert.deepEqual(result.messageIds, ['one', 'two']);
  assert.match(result.body, /引用原话A.*Current message/s);
  assert.deepEqual(requests, ['B']);
  assert.equal(result.referenceFiles.length, 2);
  assert.ok(result.referenceFiles[0].path && result.referenceFiles[0].path === result.referenceFiles[1].path);
});

test('自适应历史与末条按同群回执识别机器人，当前无作者的引用不继承上一条作者', async t => {
  const { buffer, flush, sentTracker } = rig(t);
  sentTracker.record('A', '其他文本', 'group:G');
  sentTracker.record('B', '引用原话B', 'group:elsewhere');
  await buffer(question('one', 'M1', 'A', []));
  await buffer(question('two', 'M2', 'B', []));
  const result = await flush();
  assert.match(result.body, /引用 你\(助手\) 说的话.*引用原话A.*Current message.*引用 某位群友 的消息.*引用原话B/s);
});

test('自适应相关性仅看转发前言和直附，旧问号、命令、提及与附件行不触发', () => {
  const event = recordSamples.find(s => s.label === '转发内旧命令').event;
  const content = event.content.replace('/old', '/reset 这是哪张？');
  const message = { content, msgType: 102 };
  assert.equal(batchHasRelevance([message]), false);
  assert.equal(batchHasRelevance([{ ...message, content: '怎么看？\n' + content }]), true);
  assert.equal(batchHasRelevance([{ ...message, attachments: [a] }]), true);
  assert.equal(batchHasRelevance([{ message: { content: '看图' }, state: { quote: { text: '什么？', attachments: [a] } } }]), false);
});

test('自适应写权交接后按剩余末条选择附件与目标，不下载已处理的消息', async t => {
  const { buffer, flush, requests } = rig(t, { filterBatch: async (_, batch) => batch.slice(0, -1) });
  await buffer(question('one', 'M1', 'A', [a]));
  await buffer({ ...question('two', 'M2', 'B', [b]), attachments: [b] });
  const result = await flush();
  assert.deepEqual(requests, ['A']);
  assert.deepEqual(result.messageIds, ['one']);
  assert.equal(result.replyTarget.refIdx, 'own-one');
  assert.equal(result.message.senderId, 'M1');
  assert.doesNotMatch(result.body, /M2|原话B/);
});

test('自适应转发末条只将前言交给召回，正文保留完整记录', async t => {
  const { buffer, flush, requests } = rig(t);
  const event = recordSamples.find(s => s.label === '转发内旧命令').event;
  await buffer({ ...event, content: '怎么看？\n' + event.content });
  const result = await flush();
  assert.equal(result.recallQuery, '怎么看？');
  assert.match(result.body, /转发者=.*记录作者.*\/old/s);
  assert.deepEqual(requests, []);
});

for (const stage of ['创建会话', '图片内联']) {
  test('自适应末条在' + stage + '时原图授权过期，保留本条直附并撤回缓存图', async t => {
    const { clock, buffer, flush, images } = rig(t, {
      manager: { getOrCreate: async () => {
        if (stage === '创建会话') clock.time = 300000;
        return {};
      } },
      buildImageBlocks: async ({ downloaded }) => {
        if (stage === '图片内联') clock.time = 300000;
        return downloaded.map(f => alias(f.url));
      },
    });
    images.remember({ kind: 'group', groupOpenid: 'G', senderId: 'M2', msgIdx: 'B', attachments: [b] });
    const msg = await buffer({ ...question('two', 'M2', 'B', []), attachments: [a] });
    assert.equal(msg.state.quote.imageSource, 'original-message');
    const result = await flush();
    assert.doesNotMatch(result.body, /引用附件|quoted-/);
    assert.deepEqual(result.imageBlocks, ['A']);
    assert.deepEqual(result.referenceFiles.map(f => f.source), ['本条']);
  });
}

for (const change of ['关群回复', '切走模式', '立即触发', '清空缓冲']) {
  test('自适应批次等待写权时' + change + '，停止下载和入箱', async t => {
    const ready = Promise.withResolvers();
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    const { scheduler, settings, requests, delivered, buffer } = rig(t, {
      filterBatch: async (_, entries) => { ready.resolve(); await gate.promise; return entries; },
      downloadAttachments: async () => { requests.push('download'); return []; },
    });
    await buffer({ ...question('last', 'M', 'A', [a]), attachments: [b] });
    await t.waitFor(() => assert.equal(scheduler.pendingSnapshot().length, 0));
    await ready.promise;
    if (change === '关群回复') settings.reply.groupEnabled = false;
    if (change === '切走模式') settings.reply.groupMode = 'count';
    if (change === '立即触发') scheduler.noteForcedTrigger('group:G');
    if (change === '清空缓冲') scheduler.clear('group:G');
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 0);
    assert.equal(delivered.length, 0);
  });
}

test('自适应媒体准备途中关闭回复，不再请求后续引用，当前批次不入箱', async t => {
  const { settings, requests, delivered, logs, buffer } = rig(t, {
    downloadAttachments: async () => { requests.push('download'); settings.reply.enabled = false; return []; },
  });
  await buffer({ ...question('last', 'M', 'A', [a]), attachments: [b] });
  await t.waitFor(() => assert.ok(requests.length));
  assert.equal(requests.length, 1);
  assert.equal(delivered.length, 0);
  assert.ok(!logs.some(line => line.includes('触发失败')));
});

for (const { label, event, media } of mediaSamples) {
  test('自适应末条与即时入口对照 · ' + label, async t => {
    const { requests, buffer, flush, inline } = rig(t);
    await buffer({ ...event, content: '看图？' });
    const result = await flush();
    assert.equal(requests.join(''), media.requests);
    assert.equal(result.referenceFiles.map(f => alias(f.url)).join(''), media.positions);
    const paths = [...result.body.matchAll(/^(?:  - )?Image: (.+)$/gm)].map(m => m[1].startsWith(tmpdir() + '/') ? m[1] : undefined);
    assert.deepEqual(paths, result.referenceFiles.map(f => f.path));
    assert.equal(inline[0].join(''), media.positions.replaceAll('-', ''));
    assert.equal(result.recallQuery, '看图？');
  });
}

test('自适应首次强制触发后的冷却不能被同作用域首条普通消息清空', async t => {
  const timers = new Map();
  const { scheduler, settings, delivered } = rig(t, {
    now: () => 10000, groupScope: () => 'same',
    timers: { setTimeout(fn, delay) { timers.set(fn, delay); return fn; }, clearTimeout(fn) { timers.delete(fn); } },
  });
  settings.reply.adaptive.cooldownSeconds = 5;
  scheduler.noteForcedTrigger('group:G');
  scheduler.buffer({ message: { kind: 'group', groupOpenid: 'G', senderId: 'M1', messageId: 'm', content: '新问题？' },
    state: { groupScope: 'same' } });
  const [debounce] = [...timers].find(([, ms]) => ms === 0);
  debounce();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered.length, 0);
  assert.ok([...timers.values()].includes(5000));
});

test('自适应历史的引用正文即使含转发记录，也不能吞掉该条发言人的原话', async t => {
  const { buffer, flush } = rig(t);
  const old = question('one', 'M1', 'A', []);
  old.msg_elements[0].content = recordSamples[3].event.content;
  await buffer(old);
  await buffer(question('two', 'M2', 'B', []));
  const { body } = await flush();
  assert.match(body, /M1.*问题one.*Current message.*问题two/s);
});

test('自适应群历史换档和清空后不接受迟到的旧写入，不影响另一群', async () => {
  const { createHistoryStore } = await import('../lib/qq/middleware.js');
  const store = createHistoryStore(sdk);
  const old = store.forGroup('group:G', 'old');
  const other = store.forGroup('group:H', 'old');
  const item = { messageId: 'first', content: '旧话' };
  old.append('group:G', item, 20);
  other.append('group:H', item, 20);
  const current = store.forGroup('group:G', 'new');
  old.append('group:G', { messageId: 'late', content: '迟到' }, 20);
  assert.deepEqual(current.list('group:G', 20), []);
  current.append('group:G', { messageId: 'now', content: a.url }, 20);
  assert.deepEqual(old.list('group:G', 20), []);
  assert.equal(current.list('group:G', 20)[0].content, '[已隐藏]');
  store.clear('group:G');
  current.append('group:G', item, 20);
  assert.deepEqual(store.list('group:G', 20), []);
  assert.deepEqual(other.list('group:H', 20), [item]);
});

test('自适应引用图片在 DNS 等待时关闭回复，无网络请求且不入箱', async t => {
  const { buffer, settings, requests, delivered } = rig(t);
  t.mock.method(dns, 'resolve4', async () => {
    settings.reply.enabled = false;
    return ['93.184.216.34'];
  });
  await buffer(question('one', 'M1', 'A', [a]));
  await t.waitFor(() => assert.equal(settings.reply.enabled, false));
  assert.deepEqual(requests, []);
  assert.equal(delivered.length, 0);
});

test('自适应回复等待中另一条到达，不能清掉新一轮历史或将其重复入箱', async t => {
  const gate = Promise.withResolvers();
  const clears = [];
  const { buffer, flush, delivered } = rig(t, {
    whenIdle: () => gate.promise,
    clearHistory: (_, group) => clears.push(group),
  });
  t.after(() => gate.resolve());
  await buffer(question('one', 'M1', 'A', []));
  await flush();
  await buffer(question('two', 'M2', 'B', []));
  gate.resolve();
  await t.waitFor(() => assert.equal(delivered.length, 2));
  assert.deepEqual(clears, ['G']);
  assert.deepEqual(delivered.map(d => d.messageIds), [['one'], ['two']]);
  assert.doesNotMatch(delivered[1].body, /原话A|问题one/);
});

test('自适应被过滤后只剩转发内旧问句和命令，不再触发下载或投递', async t => {
  const { buffer, requests, delivered, scheduler } = rig(t, { filterBatch: async (_, batch) => batch.slice(0, 1) });
  const event = recordSamples.find(s => s.label === '转发内旧命令').event;
  await buffer({ ...event, content: event.content.replace('/old', '/reset 哪张？') });
  await buffer(question('two', 'M2', 'B', [b]));
  await t.waitFor(() => assert.deepEqual(scheduler.pendingSnapshot(), []));
  assert.equal(delivered.length, 0);
  assert.deepEqual(requests, []);
});

test('自适应批次收到的回复目标与末条群号或 ID 矛盾时不下载、不投递', async t => {
  const { buffer, scheduler, requests, delivered } = rig(t);
  const last = await buffer(question('one', 'M1', 'A', [a]));
  last.replyTarget.targetId = 'other';
  last.replyTarget.msgId = 'unrelated';
  await t.waitFor(() => assert.deepEqual(scheduler.pendingSnapshot(), []));
  assert.equal(delivered.length, 0);
  assert.deepEqual(requests, []);
});

test('自适应历史和末条均保留卡片文字与独立附件，不取引用卡片预览', async t => {
  const { boundarySamples } = await import('./qq-inbound.fixture.mjs');
  const event = boundarySamples.find(s => s.label === '引用卡片与直附图').event;
  const { requests, buffer, flush, inline } = rig(t);
  await buffer({ ...event, id: 'one', content: '第一张卡片' });
  await buffer({ ...event, id: 'two', content: '第二张卡片' });
  const result = await flush();
  assert.equal(result.body.match(/卡片文字/g)?.length, 2);
  assert.deepEqual(requests, ['B']);
  assert.deepEqual(inline, [['B']]);
  assert.deepEqual(result.referenceFiles.map(f => f.label), ['本条第1张']);
});

test('自适应末条下载失败保留图号，引用地址仍可独立处理，日志不暴露错误中的签名', async t => {
  const { buffer, flush } = rig(t, { downloadAttachments: async ({ attachments }) => {
    if (attachments[0].url === a.url) throw new Error(a.url);
    return [{ attachmentIndex: 0, contentType: 'image', localPath: 'mock.png', url: b.url }];
  } });
  await buffer({ ...question('two', 'M2', 'B', [b]), attachments: [a] });
  const result = await flush();
  assert.deepEqual(result.referenceFiles.map(f => f.path), [undefined, 'mock.png']);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { selectQuote } from '../lib/qq/quote-selection.js';
import { createCommandMiddleware } from '../lib/qq/commands.js';
import { createReplyProbe } from '../lib/qq/middleware.js';
import { resolveQuoteAuthor } from '../lib/qq/quote-render.js';
import { createRecentImages } from '../lib/qq/recent-images.js';
import { original } from './qq-inbound.fixture.mjs';

const dispatch = (event, type = 'GROUP_AT_MESSAGE_CREATE') =>
  ({ message: dispatchEvent(type, event, 'test').msg, state: {}, log: {} });
const noop = async () => {};

test('明确作者与机器人历史文本重复时，正文和门控不按文本冒认机器人', async () => {
  const sentTracker = { hasId: () => false, hasText: () => true };
  const probe = createReplyProbe({ sentTracker });
  const resolve = createQuoteResolver(sdk);
  const event = structuredClone(original[0].event);
  event.msg_elements = [{ msg_idx: 'A', author: { member_openid: 'author1234', username: '助手' }, content: '相同文字' }];
  const ctx = dispatch(event);
  await resolve(ctx, noop);
  assert.equal(probe(ctx), false);
  assert.deepEqual(resolveQuoteAuthor(ctx.state.quote, { sentTracker }), { label: 'author12', isSelf: false });
  assert.equal(ctx.message.quoteOtherAuthor, true);
  assert.equal(ctx.state.quote.entry, undefined);
  const known = dispatch({ ...event, id: 'prior', author: { member_openid: 'author1234' },
    message_scene: { ext: ['msg_idx=A'] }, msg_elements: [] });
  await resolve(known, noop);
  const fromStore = dispatch({ ...event, msg_elements: [] });
  await resolve(fromStore, noop);
  assert.equal(probe(fromStore), false);
  assert.equal(fromStore.message.quoteOtherAuthor, true);
  assert.equal(probe({ state: { quote: { rawContent: '相同文字' } } }), true);
});

test('场景、SDK、元素路径各自保留，冲突修正同时影响正文、作者和引用键，不影响自身索引', async () => {
  const resolve = createQuoteResolver(sdk);
  const event = structuredClone(original[3].event);
  for (const key of ['A', 'B']) {
    await resolve(dispatch({ ...event, id: key, message_type: 0, message_scene: { ext: ['msg_idx=' + key] },
      msg_elements: [], author: { member_openid: key } }), noop);
  }
  event.message_scene.ext.push('msg_idx=current');
  event.msg_elements[0].content = '旁支';
  event.msg_elements[1].content = '引用';
  const ctx = dispatch(event);
  const before = JSON.stringify(event);
  const evidence = selectQuote(ctx.message);
  assert.deepEqual([evidence.scene, evidence.sdk, evidence.path], ['A', 'B', [0, 1]]);
  let calls = 0;
  await resolve(ctx, async () => { calls++; });
  assert.equal(calls, 1);
  assert.equal(ctx.message.msgIdx, 'current');
  assert.equal(ctx.message.refMsgIdx, 'A');
  assert.equal(ctx.state.quote.refKey, 'A');
  assert.equal(ctx.state.quote.entry.senderId, 'A');
  assert.equal(ctx.state.quote.rawContent, '引用');
  assert.ok(before === JSON.stringify(event));
});

test('私聊、群和并发同索引分别回填，换连接不复用', async () => {
  const resolve = createQuoteResolver(sdk);
  const contexts = ['A', 'B'].flatMap(key => ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'].map(type => {
    const input = { author: { member_openid: key, user_openid: key }, group_openid: key, id: 'prior',
      content: type + key, message_scene: { ext: ['msg_idx=same'] } };
    return { type, input, reply: () => dispatch({ ...input, content: '本条', id: 'new',
      message_scene: { ext: ['ref_msg_idx=same'] } }, type) };
  }));
  await Promise.all(contexts.map(({ type, input }) => resolve(dispatch(input, type), noop)));
  for (const { input, reply } of contexts) {
    const ctx = reply();
    await resolve(ctx, noop);
    assert.equal(ctx.state.quote.text, input.content);
    const fresh = reply();
    await createQuoteResolver(sdk)(fresh, noop);
    assert.equal(fresh.state.quote.source, 'none');
  }
});

test('索引冲突时不按近期图片或旧面板补回素材', async () => {
  const ctx = dispatch({ ...original[3].event, msg_elements: [original[3].event.msg_elements[0]], content: '修改上一张图' });
  await createQuoteResolver(sdk)(ctx, noop);
  assert.equal(ctx.message.quoteConflict, true);
  const recent = createRecentImages();
  const agent = {};
  recent.candidates('owner', agent, 'profile', { msgIdx: 'A' }, [{ source: '本条', path: 'fixture' }], '');
  assert.equal(recent.candidates('owner', agent, 'profile', ctx.message, [], ctx.message.content).length, 0);
  const handle = createCommandMiddleware({ imageRequests: {}, getImageDraft: () => ({ version: 1 }) });
  await handle(ctx, noop);
  assert.equal(ctx.state.imageDraft, undefined);
});

test('异常元素和超限输入局部降级，不能吞掉当前消息', async () => {
  for (const msg_elements of [[{ msg_idx: 'A', content: {}, attachments: {} }], Array(33).fill({ msg_idx: 'A' })]) {
    const ctx = dispatch({ ...original[0].event, msg_elements });
    let called = 0;
    await createQuoteResolver(sdk)(ctx, async () => { called++; });
    assert.equal(called, 1);
    assert.equal(ctx.state.quote?.attachments?.length || 0, 0);
  }
});

test('影子只报告统计，关闭、开启或统计异常均只交付一次原结果', async () => {
  const seen = [];
  for (const observe of [undefined, stats => seen.push(stats), () => { throw Error('test'); }]) {
    for (const sample of [original[9], original[14]]) {
      const ctx = dispatch(structuredClone(sample.event));
      let deliveries = 0;
      await createQuoteResolver(sdk, undefined, observe)(ctx, async () => { deliveries++; });
      assert.equal(deliveries, 1);
      assert.equal(ctx.state.quote.attachments.length, sample.shadow ? 0 : 1);
    }
  }
  assert.deepEqual(seen.map(r => [r.current, r.shadow, r.same]), [[1, 1, true], [0, 1, false]]);
  assert.ok(seen.every(row => Object.values(row).every(v => ['boolean', 'number'].includes(typeof v))));
});

test('影子拒绝重复字段、序号跳跃、嵌套异图、无效地址和超限，不由文件名授权', async () => {
  const { shadowReportImages } = await import('../lib/qq/quote-images.js');
  const content = original[14].event.msg_elements[0].content;
  const line = content.split('\n').at(-1);
  for (const malformed of [
    content.replace('类型:图片', '类型:图片 类型:视频'),
    content.replace('类型:图片', '类型:图片 类型:图片'),
    content.replace('文件名:a.jpg', '文件名:'),
    content.replace('尺寸:240x240', '尺寸:0x0'),
    content.replace('URL=', 'URL=x URL='),
    content.replace('fileid=A', 'fileid=A&fileid=B'),
    content.replace('multimedia.nt.qq.com.cn', 'example.invalid'),
    content.replace('[附件1]', '[附件2]'),
    content + '\n[关联消息]\n    ' + line.replace('fileid=A', 'fileid=B'),
    content + '\n'.repeat(97) + '结尾',
    content + 'x'.repeat(16384),
  ]) assert.equal(shadowReportImages(malformed).length, 0);
});

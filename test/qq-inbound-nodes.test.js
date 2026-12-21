import test from 'node:test';
import assert from 'node:assert/strict';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { parseInboundNodes, beginNodeComparison } from '../lib/qq/inbound-nodes.js';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { original, samples, nodeSamples } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

const dispatch = (event, type = 'GROUP_AT_MESSAGE_CREATE') => dispatchEvent(type, structuredClone(event), 'app').msg;
const parse = event => parseInboundNodes(dispatch(event), { botId: 'bot', appId: 'app' });
const base = original[0].event;
const first = base.msg_elements[0];
const other = original[3].event.msg_elements[0];
const noop = async () => {};

for (const sample of nodeSamples) {
  test('有序节点 · ' + sample.label, async () => {
    const result = await replay(sample);
    const { nodes, quote } = parse(sample.event);
    assert.equal(quote.reason, sample.nodeReason);
    assert.equal(result.nodeComparison.reason, sample.nodeReason);
    assert.equal(result.nodeComparison.shadow, sample.target === '-' ? 0 : 1);
    if (sample.target === 'A') {
      const selected = nodes[quote.selected];
      assert.equal(selected.path, '$.msg_elements[0]');
      assert.equal(selected.files[0].status, 'available');
    } else if (sample.target === '缺址') {
      assert.equal(nodes[quote.selected].files[0].media, null);
    } else assert.equal(quote.selected, null);
    assert.deepEqual(result.leaks, []);
  });
}

test('现有 35 例回放覆盖场景冲突、缺图、嵌套和独立附件行对照', async () => {
  for (const sample of samples) {
    const { nodeComparison: stats, comparison } = await replay(sample);
    if (sample.shadow) assert.equal(stats.shadow, comparison.shadow);
    else if (sample.prior) {
      assert.equal(stats.author, sample.prior.group_openid === sample.event.group_openid ? 'cache-only' : 'unknown');
      assert.equal(stats.shadow, 0);
    } else assert.equal(stats.sameOrder, true, sample.label);
  }
  assert.equal(parse(original[6].event).quote.reason, 'nested-only');
  assert.equal(parse(original[7].event).quote.reason, 'placeholder');
  assert.equal(parse(original[18].event).quote.reason, 'missing-url');
  assert.equal(parse(original[19].event).quote.reason, 'no-index');
});

test('根节点、关联、转发、并行保持父链和各自顺序，旧指令不进入本条内容', () => {
  const event = { ...base, message_scene: { ext: ['msg_idx=own', 'ref_msg_idx=A'] },
    msg_elements: [{ ...first, content: '/old', msg_nodes: [
      { message_type: 102, author: { member_openid: 'other' }, msg_elements: [other] },
      { content: '记录', author: { username: '同名' } },
    ] }], parallel_message: { msg_nodes: [{ content: '[图片]', msg_idx: 'A' }] } };
  const { nodes, messageId, botId, appId, scope, peer, quote } = parse(event);
  assert.deepEqual([messageId, botId, appId, scope, peer], ['event', 'bot', 'app', 'group', 'group']);
  assert.deepEqual(nodes.map(n => [n.parent, n.role, n.ordinal]), [
    [null, 'current', 0], [0, 'quote', 0], [1, 'associated', 0], [2, 'forward', 0],
    [1, 'associated', 1], [0, 'parallel', 0],
  ]);
  assert.equal(nodes[3].path, '$.msg_elements[0].msg_nodes[0].msg_elements[0]');
  assert.deepEqual(nodes.map(n => n.author.id ?? ''), ['sender', '', 'other', '', '', '']);
  assert.deepEqual([nodes[0].index, nodes[0].text, nodes[1].text], ['own', '示例', '/old']);
  assert.deepEqual(quote.matches, [1, 5]);
  assert.equal(quote.selected, 1);
});

test('群与私聊作者字段不混用，缺证据保留未知，SDK 与原始发言人冲突拒绝绑定', () => {
  const author = { user_openid: 'private', member_openid: 'group' };
  const event = { ...base, author, msg_elements: [{ ...first, author }] };
  const msg = dispatch(event, 'C2C_MESSAGE_CREATE');
  assert.deepEqual(parseInboundNodes(msg).nodes.map(n => n.author.id), ['private', 'private']);
  assert.deepEqual(parse(event).nodes.map(n => n.author.id), ['group', 'group']);
  msg.author.id = 'different';
  assert.equal(parseInboundNodes(msg).quote.reason, 'author-conflict');
  assert.equal(parse(base).quote.author.source, 'unknown');
});

test('文件名和签名不出现在节点里，同图保留多个位置，附件换序不判重', () => {
  const { nodes } = parse(original[17].event);
  assert.equal(nodes[0].files[0].media, nodes[1].files[0].media);
  assert.notEqual(nodes[0].files[0], nodes[1].files[0]);
  assert.ok(!/synthetic|rkey|fileid|\.jpg/.test(JSON.stringify(nodes)));
  const files = [...first.attachments, ...other.attachments];
  const mixed = parse({ ...base, msg_elements: [{ ...first, attachments: files }, { ...first, attachments: files.toReversed() }] });
  assert.equal(mixed.quote.reason, 'conflict');
  assert.deepEqual(mixed.nodes[1].files.map(f => [f.ordinal, f.media]), [[0, 0], [1, 1]]);
});

test('异常节点保留原位置，深度、节点、文本与附件预算分别降级', () => {
  const deep = { content: 'associated' };
  deep.msg_nodes = [deep];
  const event = { ...base, msg_elements: [{ ...first, msg_nodes: [deep] }, { custom: '未知' }] };
  const result = parse(event);
  assert.equal(result.quote.reason, 'matched');
  assert.deepEqual(result.issues.map(i => i.reason), ['depth-limit', 'unknown-node']);
  assert.equal(result.nodes.at(-1).ordinal, 1);
  for (const [elements, reason] of [
    [Array(1000).fill(first), 'node-limit'],
    [[{ ...first, attachments: Array(500).fill(first.attachments[0]) }], 'attachment-limit'],
    [[{ ...first, content: 'x'.repeat(17000) }], 'text-limit'],
    [[null, first], 'malformed-node'],
  ]) {
    const parsed = parse({ ...base, msg_elements: elements });
    assert.equal(parsed.issues[0].reason, reason);
    assert.equal(parsed.quote.selected, null);
    assert.ok(parsed.nodes.length <= 96 && parsed.nodes.every(n => n.files.length <= 96));
    assert.equal(parsed.nodes[0].text, '示例');
  }
});

test('只读快照脱离原事件，比较仅输出统计，SDK 派生索引在修正前捕获', async () => {
  const event = structuredClone(original[3].event);
  event.msg_elements[1].author = { member_openid: 'private-sender' };
  event.msg_elements[1].content = 'private-text';
  const msg = dispatch(event);
  const snapshot = parseInboundNodes(msg);
  const reports = [];
  const resolve = createQuoteResolver(sdk, undefined, undefined, { onNodeComparison: r => reports.push(r) });
  await resolve({ message: msg, state: {}, log: {} }, noop);
  msg.msgElements[1].author.member_openid = 'changed';
  msg.msgElements[1].content = 'changed';
  assert.deepEqual([snapshot.evidence.scene, snapshot.evidence.sdk, msg.refMsgIdx], ['A', 'B', 'A']);
  assert.equal(snapshot.nodes[2].author.id, 'private-sender');
  assert.equal(snapshot.nodes[2].text, 'private-text');
  assert.equal(reports.length, 1);
  assert.ok(reports[0].sdkDisagrees && reports[0].sameOrder);
  assert.ok(!/private|synthetic|fileid|rkey|\.jpg|sender|event|group/.test(JSON.stringify(reports)));
});

test('节点影子默认关闭，解析、回调或异步统计失败不影响结果和投递次数', async () => {
  const broken = { get raw() { throw Error('test'); } };
  assert.equal(beginNodeComparison(broken, {}), undefined);
  assert.equal(beginNodeComparison(broken, { onNodeComparison: noop }), undefined);
  for (const onNodeComparison of [undefined, () => { throw Error('test'); }, async () => { throw Error('test'); }]) {
    let calls = 0;
    const ctx = { message: dispatch(base), state: {}, log: {} };
    await createQuoteResolver(sdk, undefined, undefined, { onNodeComparison })(ctx, async () => { calls++; });
    assert.equal(calls, 1);
    assert.equal(ctx.state.quote.attachments.length, 1);
  }
});

test('脱敏后相同的正文不能当作重复证据，部分缺址和异图冲突不能选取', () => {
  const result = parse({ ...base, msg_elements: ['one', 'two'].map(id =>
    ({ ...first, content: 'https://q.qpic.cn/' + id })) });
  assert.equal(result.nodes[1].text, result.nodes[2].text);
  assert.equal(result.quote.reason, 'conflict');
  const partial = { ...first, attachments: [...first.attachments, { content_type: 'image/jpeg' }] };
  const mixed = parse({ ...base, msg_elements: [partial, { ...other, msg_idx: 'A' }] });
  assert.equal(mixed.quote.selected, null);
  assert.deepEqual(mixed.nodes[1].files.map(f => f.status), ['available', 'missing-url']);
});

test('当前节点和缓存的作者分别比较，缓存补图单列，临时索引不覆盖场景', async () => {
  const old = samples.find(s => s.label === '同群同索引');
  assert.equal((await replay(old)).nodeComparison.fromCache, true);
  for (const id of ['sender', 'different']) {
    const sample = { ...old, event: { ...old.event, msg_elements: [{ ...first, author: { member_openid: id } }] } };
    const { nodeComparison: stats } = await replay(sample);
    assert.equal(stats.author, id === 'sender' ? 'same' : 'conflict');
    assert.equal(stats.fromCache, false);
  }
  const tmp = { ...first, msg_idx: 'TMP_test' };
  const only = parse({ ...base, message_scene: { ext: [] }, msg_elements: [tmp] });
  assert.ok(only.quote.temporary);
  const stable = parse({ ...base, msg_elements: [tmp, first] });
  assert.deepEqual([stable.quote.temporary, stable.quote.index, stable.quote.selected], [false, 'A', 2]);
});

test('R4.2 合成库切换前后仅明确的引用图文改变展示，统计失败不改变归属与素材', async () => {
  const { allSamples } = await import('./qq-inbound.fixture.mjs');
  const { renderQuoteBlock } = await import('../lib/qq/quote-render.js');
  const { messageSnapshot } = await import('../lib/qq/inbound.js');
  const changed = [];
  for (const sample of allSamples) {
    const read = async enabled => {
      const message = dispatch({ ...sample.event, timestamp: '2026-12-19T00:00:00Z' });
      const state = {};
      const context = enabled ? { nodeQuoteEntries: new Set(['GROUP_AT_MESSAGE_CREATE']),
        onNodeComparison() { throw new Error('fixture'); } } : {};
      await createQuoteResolver(sdk, undefined, undefined, context)({ message, state, log: {} }, noop);
      const { nodeDisplayText, ...quote } = state.quote ?? {};
      const block = renderQuoteBlock(state.quote);
      const snapshot = messageSnapshot({ message, state });
      return { block, snapshot, input: { quote, message } };
    };
    const baseline = await read(false);
    const active = await read(true);
    assert.deepEqual(active.input, baseline.input, sample.label);
    if (active.block !== baseline.block || active.snapshot !== baseline.snapshot) {
      changed.push(sample.label);
      for (const text of [active.block, active.snapshot]) {
        assert.match(text, /前\[引用第2张\]中\[引用第1张\]后/);
        assert.doesNotMatch(text, /attachmentIndex|fileid|rkey/);
      }
    }
  }
  assert.deepEqual(changed, ['引用图文逆序']);
});

test('R4.2 本条展示对照完整合成库，SDK 清洗过的贴纸不参与切换', async () => {
  const { allSamples } = await import('./qq-inbound.fixture.mjs');
  const { bindCurrentDisplay } = await import('../lib/qq/inbound-nodes.js');
  const { messageSnapshot, extractRecallText } = await import('../lib/qq/inbound.js');
  const entries = new Set(['GROUP_AT_MESSAGE_CREATE']);
  const changed = [];
  for (const { event, label } of allSamples) {
    const message = dispatch(event);
    await sdk.contentSanitizer({ parseFaceTags: true })({ message, bot: { appId: 'app' } }, noop);
    const input = structuredClone(message);
    const read = () => [messageSnapshot({ message }), extractRecallText(message)];
    const before = read();
    bindCurrentDisplay(message, entries);
    assert.deepEqual(message, input, label);
    const after = read();
    if (after.some((text, i) => text !== before[i])) changed.push(label);
    if (label === '本条图文逆序') {
      assert.match(after[0], /前\[本条第2张\]中\[本条第1张\]后/);
      assert.doesNotMatch(after[0], /attachmentIndex|fileid|rkey/);
      assert.equal(after[1], '前 中 后');
      message.content = '改稿后的正文';
      assert.doesNotMatch(read()[0], /本条第/);
      assert.equal(read()[1], '改稿后的正文');
    }
  }
  assert.deepEqual(changed, ['本条图文逆序']);
});

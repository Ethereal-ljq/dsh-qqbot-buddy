import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { parseInboundNodes } from '../lib/qq/inbound-nodes.js';
import { inlineSamples, original } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

function parse(event) {
  const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(event), 'app');
  return parseInboundNodes(msg);
}

for (const sample of inlineSamples) {
  test('内联附件 · ' + sample.label, async () => {
    const { expected, quoted } = sample.inline;
    const node = parse(sample.event).nodes[Number(quoted)];
    const actual = node.inline.parts.filter(p => p.kind !== 'text').map(p => p.ordinal ?? p.reason);
    assert.deepEqual(actual, expected);
    assert.deepEqual(node.inline.unplaced, [0, 1].filter(i => !expected.includes(i)));
    assert.deepEqual(node.files.map(f => f.ordinal), [0, 1]);
    const result = await replay(sample);
    assert.equal(result.slots, 2);
    assert.equal(result.buddy, sample.target);
    assert.deepEqual(result.leaks, []);
    const stats = result.nodeComparison;
    assert.equal(stats.positioned, expected.filter(Number.isInteger).length);
    assert.equal(stats.unresolved, expected.length - stats.positioned);
    assert.equal(stats.unplaced, 2 - stats.positioned);
    assert.ok(stats.sameOrder);
    if (expected[0] === 1 && expected[1] === 0) {
      assert.equal(stats.reversed, 1);
      assert.deepEqual(node.inline.parts.map(p => p.text ?? p.ordinal), ['前', 1, '中', 0, '后']);
    }
  });
}

test('内联位置只指向所在节点的附件，不向本条、旁支或链接借图', () => {
  const base = original[0].event;
  const { attachments, content } = inlineSamples[0].event;
  const result = parse({ ...base, content, attachments,
    msg_elements: [{ content, msg_idx: 'A', msg_nodes: [{ attachments }] }] });
  const [current, quoted, nested] = result.nodes;
  assert.deepEqual(current.inline.parts.filter(p => p.kind === 'attachment').map(p => p.ordinal), [1, 0]);
  assert.deepEqual(quoted.inline.parts.filter(p => p.reason).map(p => p.reason), ['out-of-range', 'out-of-range']);
  assert.equal(quoted.files.length, 0);
  assert.equal(nested.files.length, 2);
  assert.equal(nested.inline, undefined);
  assert.equal(result.quote.selected, 1);
});

test('附件缺地址保留对应位置，错误标签不消耗有效索引', () => {
  const bad = inlineSamples.find(s => s.label === '类型不符').event.content;
  const good = inlineSamples.find(s => s.label === '同下标重复').event.content.split('>')[0] + '>';
  const mixed = parse({ ...inlineSamples[0].event, content: bad + good,
    attachments: [{ content_type: 'image/jpeg' }] });
  const { files, inline } = mixed.nodes[0];
  assert.equal(files[0].status, 'missing-url');
  assert.deepEqual(inline.parts.map(p => p.ordinal ?? p.reason), ['type-mismatch', 0]);
});

test('描述仅作脱敏元数据，损坏或过长不覆盖正文，绝不凭描述建立媒体', () => {
  const event = inlineSamples.at(-1).event;
  const content = event.content;
  assert.equal(parse(event).nodes[0].inline.parts[0].description, 'demo');
  for (const description of ['!!', Buffer.from(JSON.stringify({ text: 'x'.repeat(513) })).toString('base64'),
    Buffer.from(JSON.stringify({ text: '/old https://q.qpic.cn/hidden?rkey=private' })).toString('base64')]) {
    const node = parse({ ...event, content: content.replace(/description="[^"]+"/, 'description="' + description + '"') }).nodes[0];
    assert.equal(node.text, '[附件]后');
    assert.equal(node.inline.parts[0].ordinal, 0);
    assert.ok(!/private|rkey|hidden|description=/.test(JSON.stringify(node)));
    assert.equal(node.files.length, 2);
  }
});

test('异常或超限标签局部降级，未处理的附件仍有原始位置', () => {
  const base = inlineSamples[0].event;
  for (const [content, reason] of [
    ['前<attachmentType="image/jpeg",attachmentIndex=1', 'malformed-tag'],
    ['<attachmentType="image/jpeg",attachmentIndex=1,url="ignored">', 'malformed-tag'],
    ['<attachmentType=' + 'x'.repeat(2100) + '>', 'inline-limit'],
    ['<attachmentType=x>'.repeat(200), 'inline-limit'],
  ]) {
    const result = parse({ ...base, content });
    const { parts, unplaced } = result.nodes[0].inline;
    assert.equal(parts.at(-1).reason, reason);
    assert.deepEqual(unplaced, [0, 1]);
    assert.ok(parts.length <= 97);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { parseInboundNodes } from '../lib/qq/inbound-nodes.js';
import { faceSamples, original } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

const parse = event => parseInboundNodes(dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(event), 'test').msg);

for (const sample of faceSamples) {
  test('表情与图片位置 · ' + sample.label, async () => {
    const { expected, quoted } = sample.face;
    const node = parse(sample.event).nodes[Number(quoted)];
    const { parts, unplaced } = node.inline;
    const faces = parts.filter(part => part.kind === 'face');
    assert.deepEqual(faces.map(p => p.ordinal ?? p.reason ?? (p.faceType === 'legacy' ? 'legacy' : 'face')), expected);
    const placed = parts.filter(p => p.ordinal != null).map(p => p.ordinal);
    assert.deepEqual([...placed, ...unplaced].sort((a, b) => a - b), node.files.map(f => f.ordinal));
    assert.ok(!/faceType=|face,id=|ext=/.test(node.text));
    const result = await replay(sample);
    assert.deepEqual(result.leaks, []);
    assert.equal(result.buddy, sample.target);
    assert.equal(result.slots, node.files.filter(f => f.kind === 'image').length);
    const stats = result.nodeComparison;
    assert.equal(stats.faces, expected.length);
    assert.equal(stats.stickers, faces.filter(p => p.faceType === '6').length);
    assert.equal(stats.linkedStickers, expected.filter(Number.isInteger).length);
    assert.equal(stats.positioned, placed.length);
    assert.equal(stats.unplaced, unplaced.length);
    assert.equal(stats.occurrences, node.files.length);
    assert.ok(stats.sameOrder);
    if (sample.label === '贴纸和截图逆序') assert.equal(stats.reversed, 1);
  });
}

test('保留原始文字位置和表情名称，旧式 ID 不猜名称，独立 Unicode 不生成附件', () => {
  const [modern, old, named] = faceSamples.map(sample => parse(sample.event).nodes[0]);
  assert.deepEqual(modern.inline.parts.map(p => p.name ?? p.text), ['前', '大哭', '后🙂']);
  assert.deepEqual(old.inline.parts[1], { kind: 'face', faceType: 'legacy', id: '5' });
  assert.equal(named.inline.parts[0].name, '示例名称');
  const emoji = parse({ ...faceSamples[0].event, content: '🙂👩🏽‍💻' }).nodes[0];
  assert.equal(emoji.text, '🙂👩🏽‍💻');
  assert.equal(emoji.inline, undefined);
});

test('缺图贴纸不借用本条、内层或并行图片，缺地址仍保留原槽位', () => {
  const picture = original[0].event.msg_elements[0];
  const content = faceSamples.find(s => s.label === '贴纸无附件').event.content;
  const event = { ...original[0].event, attachments: picture.attachments,
    msg_elements: [{ msg_idx: 'A', content, msg_nodes: [picture] }],
    parallel_message: { msg_nodes: [{ ...picture, msg_idx: 'B' }] } };
  const { nodes } = parse(event);
  assert.equal(nodes[1].inline.parts[0].reason, 'out-of-range');
  assert.deepEqual(nodes[1].files, []);
  event.msg_elements[0].attachments = [{ content_type: 'image/jpeg' }];
  const node = parse(event).nodes[1];
  assert.equal(node.inline.parts[0].ordinal, 0);
  assert.equal(node.files[0].status, 'missing-url');
});

test('扩展字段只读取有限长度的脱敏名称，不解析内嵌标签或链接，不推导素材', async () => {
  const sample = faceSamples[0];
  const ext = Buffer.from(JSON.stringify({
    text: '示例 https://q.qpic.cn/hidden?rkey=private <attachmentType="image/jpeg",attachmentIndex=0>',
    url: 'https://q.qpic.cn/private',
  })).toString('base64');
  const event = { ...sample.event, content: '<faceType=4, faceId="", ext="' + ext + '">' };
  const node = parse(event).nodes[0];
  assert.equal(node.inline.parts.length, 1);
  assert.ok(node.inline.parts[0].name.includes('[已隐藏]'));
  assert.ok(!/hidden|private|rkey|qpic/.test(JSON.stringify(node)));
  const { nodeComparison } = await replay({ ...sample, event });
  assert.equal(nodeComparison.positioned, 0);
  assert.ok(!/示例|private|attachmentType|rkey/.test(JSON.stringify(nodeComparison)));
});

test('表情和内联标签共享预算，异常扩展与标签不吞掉其余有效图', () => {
  const event = faceSamples.find(s => s.label === '贴纸附动图').event;
  const content = '<faceType=6,faceId="-1"><faceType=6,faceId="0",ext="!">';
  const node = parse({ ...event, content }).nodes[0];
  assert.equal(node.inline.parts[0].reason, 'malformed-face');
  assert.equal(node.inline.parts[1].ordinal, 0);
  assert.equal(node.inline.parts[1].name, undefined);
  const mixed = ('[<face,id=1/>]<attachmentType="image/gif",attachmentIndex=0>').repeat(100);
  const limit = parse({ ...event, content: mixed }).nodes[0];
  assert.equal(limit.inline.parts.length, 97);
  assert.equal(limit.inline.parts.at(-1).reason, 'inline-limit');
});

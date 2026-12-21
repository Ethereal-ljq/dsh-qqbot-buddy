import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { parseInboundNodes } from '../lib/qq/inbound-nodes.js';
import { forwardTriggerText } from '../lib/qq/forward-render.js';
import { original, recordSamples } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

const parse = event => parseInboundNodes(dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(event), 'app').msg);

for (const sample of recordSamples) {
  test('转发记录 · ' + sample.label, async () => {
    const { nodes } = parse(sample.event);
    const records = nodes.filter(n => n.source === 'record');
    assert.equal(records.length, sample.record.records);
    assert.equal(records.flatMap(n => n.files).length, sample.record.recordFiles);
    for (const node of records) {
      assert.equal(node.role, 'forward');
      assert.equal(node.author.id, undefined);
      assert.ok(node.files.every(file => file.status === 'record-only' && file.media === null));
      assert.ok(!node.inline?.parts.some(p => p.ordinal != null));
    }
    assert.ok(!/fileid|synthetic|rkey|\.jpg|multimedia/.test(JSON.stringify(nodes)));
    const result = await replay(sample);
    const stats = result.nodeComparison;
    assert.equal(stats.records, records.length);
    assert.equal(stats.recordFiles, sample.record.recordFiles);
    assert.equal(stats.positioned, sample.label === '转发前正文有图' ? 1 : 0);
    assert.equal(result.slots, sample.event.attachments?.length ?? 0);
    assert.ok(!JSON.stringify(stats).includes('记录作者'));
    assert.deepEqual(result.leaks, []);
  });
}

test('嵌套记录保留父级、顺序和显示名，缺失作者不继承外层身份', () => {
  const { nodes } = parse(recordSamples.find(s => s.label === '转发嵌套与同名作者').event);
  assert.deepEqual(nodes.map(n => n.parent), [null, 0, 1, 2, 1, 0]);
  assert.deepEqual(nodes.map(n => n.author.source), ['sdk', 'display', 'display', 'unknown', 'unknown', 'display']);
  assert.equal(nodes[3].path, '$.record[0].record[0].record[0]');
  assert.equal(nodes[3].files[0].kind, 'image');
  assert.equal(nodes[4].inline.parts[0].reason, 'out-of-range');
  assert.equal(nodes[5].text, '结尾');
});

test('相同记录签名轮换只标记重复，不删除任何位置，不按同名异图合并', () => {
  for (const sample of recordSamples.filter(s => s.record.records === 4)) {
    const { nodes } = parse(sample.event);
    const repeated = sample.label === '转发双份签名轮换';
    assert.deepEqual(nodes.slice(1).map(n => n.repeatOf ?? null), repeated ? [null, null, 0, 1] : [null, null, null, null]);
    assert.equal(nodes[1].files.length, 1);
    assert.equal(nodes[3].files.length, 1);
  }
});

test('记录和原生节点可并存，引用记录内的旧命令与提及不归给本条', () => {
  const mixed = parse(recordSamples.find(s => s.label === '转发与原生节点共存').event);
  assert.deepEqual(mixed.nodes.map(n => n.source), ['message', 'msg_nodes', 'record']);
  assert.equal(mixed.nodes[1].files[0].status, 'available');
  assert.equal(mixed.nodes[2].files[0].status, 'record-only');
  const old = recordSamples.find(s => s.label === '转发内旧命令').event.content;
  const quoted = parse({ ...original[0].event, msg_elements: [{ content: old, msg_idx: 'A' }] });
  assert.equal(quoted.quote.reason, 'forward');
  assert.equal(quoted.quote.selected, null);
  assert.equal(quoted.nodes[0].text, '示例');
  assert.equal(quoted.nodes[1].text, '');
  assert.match(quoted.nodes[2].text, /\/old <@app>/);
});

test('无有效正文分隔时保留原文，完整记录的标题和旧内容不用于强制触发', () => {
  const text = '[群聊的聊天记录]\n=== 消息 1 ===\n[消息内容] <@app> 触发词';
  assert.equal(forwardTriggerText({ content: text }), '');
  assert.equal(forwardTriggerText({ content: '前言\n' + text }), '前言');
  assert.equal(forwardTriggerText({ content: text.slice(text.indexOf('===')), msgType: 102 }), '');
  for (const content of ['仅提及[群聊的聊天记录] <@app>', '示例\n=== 消息 1 ===\n<@app>', '[群聊的聊天记录]\n不完整']) {
    assert.equal(forwardTriggerText({ content }), content);
  }
});

test('超长记录只保留可判定前言，超过预算的记录标签不回退绑定外层图', () => {
  const sample = recordSamples[0].event;
  const event = { ...sample, content: '前言\n' + sample.content + '\n内容'.repeat(100) };
  const { nodes, issues } = parse(event);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].text, '前言');
  assert.equal(nodes[0].inline, undefined);
  assert.equal(nodes[0].files.length, 1);
  assert.ok(issues.some(i => i.reason === 'record-limit'));
});

import assert from 'node:assert/strict';
import test from 'node:test';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { cardArtwork, cardDetails, renderMessageCard } from '../lib/qq/card-render.js';
import { assembleAgentBody } from '../lib/qq/inbound.js';
import { parseInboundNodes } from '../lib/qq/inbound-nodes.js';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { cardSamples } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

const dispatch = event => dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(event), 'app').msg;
const find = label => cardSamples.find(s => s.label === label).event;

for (const sample of cardSamples) {
  test('卡片节点 · ' + sample.label, async () => {
    const { event, card } = sample;
    const message = dispatch(event);
    const { nodes } = parseInboundNodes(message);
    const [node] = nodes.filter(n => n.kind === 'card');
    assert.equal(node.card.link, card.link || '');
    assert.ok(!/synthetic|rkey|fileid|multimedia|assets\.invalid/.test(JSON.stringify(nodes)));
    const restricted = node.files.filter(f => f.status === 'preview-only');
    assert.equal(restricted.length, card.restricted);
    assert.ok(restricted.every(f => f.media === null));
    const r = await replay(sample);
    assert.deepEqual(r.leaks, []);
    assert.equal(r.slots, card.direct.length);
    assert.equal(r.buddy, sample.target);
    const stats = r.nodeComparison;
    assert.equal(stats.cards, 1);
    assert.equal(stats.links, Number(!!card.link));
    assert.equal(stats.restricted, card.restricted);
    assert.equal(stats.untitled, Number(!node.card.title));
    assert.equal(stats.previews, Number(node.card.hasPreview));
    assert.ok(!/示例|synthetic|example\.invalid/.test(JSON.stringify(stats)));
  });
}

test('无标题卡片继承模板、来源和提示摘要，快照不保留原字段对象', () => {
  const message = dispatch(find('无标题有摘要'));
  const { nodes } = parseInboundNodes(message);
  message.raw.ark_data.fields.tag = '已修改';
  assert.deepEqual(nodes[0].card, { template: 'type=37', title: '', source: '示例来源', desc: '示例摘要',
    hasPreview: true, hasLogo: true, link: '' });
  assert.deepEqual(renderMessageCard(dispatch(find('空卡片占位'))), ['[卡片]']);
});

test('封面与同名直附保留原序号，内联位置不会顺移，业务过滤不改 raw', async () => {
  const message = dispatch(find('封面和直附图同名'));
  const before = structuredClone(message.raw);
  const [node] = parseInboundNodes(message).nodes;
  assert.deepEqual(node.files.map(f => [f.ordinal, f.media]), [[0, null], [1, 0]]);
  assert.deepEqual(node.inline.parts.map(p => p.reason ?? p.ordinal), ['preview-only', 1]);
  assert.deepEqual(node.inline.unplaced, []);
  await createQuoteResolver(sdk)({ message, state: {}, log: {} }, async () => {});
  assert.deepEqual(message.raw, before);
  assert.deepEqual(message.attachments, [before.attachments[1]]);
});

test('引用卡片只保留展示，直附图与记录节点按各自来源解析', async () => {
  const message = dispatch(find('本条直附图与引用分享'));
  const { nodes, quote } = parseInboundNodes(message);
  assert.equal(quote.reason, 'preview');
  assert.equal(quote.selected, null);
  assert.deepEqual(nodes.map(n => [n.role, n.files[0].status]), [['current', 'available'], ['quote', 'preview-only']]);
  const state = {};
  await createQuoteResolver(sdk)({ message, state, log: {} }, async () => {});
  assert.deepEqual(Object.keys(state.quote).sort(), ['source', 'text']);
  assert.match(state.quote.text, /示例标题/);
  const mixed = parseInboundNodes(dispatch(find('原生分享与文字记录共存')));
  assert.deepEqual(mixed.nodes.slice(1).map(n => [n.path, n.role, n.files[0].status]), [
    ['$.msg_nodes[0]', 'forward', 'preview-only'], ['$.record[0]', 'forward', 'record-only'],
  ]);
});

test('只匹配确定的封面，地址参数冲突、缺少签名和未声明附件保持独立', () => {
  const preview = find('有标题和跳转').ark_data.fields.preview;
  const artwork = cardArtwork({ fields: { preview } });
  assert.ok(artwork.matches(preview.replace('https:', '') + '2'));
  for (const candidate of [undefined, preview.split('&')[0], preview + '&size=2', preview + '&rkey=2',
    preview.replace('fileid=A', 'fileid=B')]) assert.equal(artwork.matches(candidate), false);
});

test('卡片字段超限按字段丢弃，保留同级节点，异常结构附原因', () => {
  const message = dispatch(find('原生分享与文字记录共存'));
  message.raw.msg_nodes[0].ark_data.fields.title = '超'.repeat(16385);
  message.raw.msg_nodes.push({ message_type: 3, ark_data: { fields: [] } }, { content: '同级' });
  const { nodes, issues } = parseInboundNodes(message);
  assert.equal(nodes[1].card.title, '');
  assert.equal(nodes[1].card.source, '示例来源');
  assert.equal(nodes[3].text, '同级');
  assert.deepEqual(issues.slice(0, 2).map(i => i.reason), ['text-limit', 'malformed-card']);
});

test('非链接字段和嵌套跳转参数不能带出地址或签名', () => {
  const unsafe = 'https://assets.invalid/secret?token=synthetic';
  const fields = { title: '标题 ' + unsafe, desc: unsafe, source: unsafe, preview: unsafe,
    jump_url: 'https://example.invalid/?next=' + encodeURIComponent(unsafe) };
  const ark = { fields, ark_name: unsafe };
  assert.equal(cardDetails(ark).link, '');
  assert.ok(!/synthetic|assets\.invalid/.test(JSON.stringify(cardDetails(ark))));
  assert.ok(!/synthetic|assets\.invalid/.test(renderMessageCard({ ark_data: ark }).join('')));
});

test('群历史回填只保留卡片展示行，拒绝的跳转不进入缓存', () => {
  const message = dispatch(find('跳转含凭据'));
  const scope = { scope: 'group', botId: 'test-card', appId: 'app' };
  assembleAgentBody({ ...scope, message, state: {} });
  const history = [{ messageId: message.messageId, senderId: message.senderId, content: '' }];
  const body = assembleAgentBody({ ...scope, message: { ...message, raw: {}, msgType: 0, messageId: 'next', content: '后文' },
    state: { history } });
  assert.match(body, /\[卡片\]/);
  assert.ok(!/synthetic|example\.invalid/.test(body));
});

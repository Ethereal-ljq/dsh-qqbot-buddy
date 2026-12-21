import assert from 'node:assert/strict';
import test from 'node:test';
import { createInboundProbe } from '../lib/qq/inbound-probe.js';

test('采样统计引用附件报告中的可恢复图片数量，不保留文件名和签名', () => {
  const probe = createInboundProbe();
  probe.arm('owner', { scope: 'group', marker: 'private-marker' });
  const content = ['=== 消息 1 ===', '[消息类型] 引用消息',
    '[附件1] 类型:动图 文件名:private.gif 尺寸:240x240 大小:2.0MB URL:https://multimedia.nt.qq.com.cn/download?fileid=private&rkey=private'].join(String.fromCharCode(10));
  const raw = { content: 'private-marker', message_type: 103, msg_elements: [{ content }] };
  probe.observe({ kind: 'group', content: raw.content, raw })('', { imageSource: 'quoted-report' });
  const { sample } = probe.status('owner');
  assert.equal(sample.upstream.elements.items[0].content.reportImages, 1);
  assert.equal(sample.upstream.elements.items[0].content.imageLines, 1);
  assert.equal(sample.quote.imageSource, 'quoted-report');
  assert.doesNotMatch(JSON.stringify(sample), /private|fileid|rkey|multimedia|gif/);
  probe.clear();
});

test('采样区分 QQ 独立图片链接和正文链接，仅记录类型和恢复来源', () => {
  const probe = createInboundProbe();
  probe.arm('owner', { scope:'group', marker:'private-marker' });
  const url = 'https://q.qpic.cn/picture?rkey=private';
  const raw = { content:'private-marker ' + url, message_type:103, msg_elements:[{content:url}] };
  probe.observe({kind:'group', content:raw.content, raw})('', {imageSource:'quoted-link', attachments:[{contentType:'image',url}]});
  const {sample} = probe.status('owner');
  assert.equal(sample.upstream.content.containsLink,true);
  assert.equal(sample.upstream.content.qqImageLink,false);
  assert.equal(sample.upstream.elements.items[0].content.qqImageLink,true);
  assert.equal(sample.quote.imageSource,'quoted-link');
  assert.doesNotMatch(JSON.stringify(sample), /qpic|private|rkey/);
  probe.clear();
});

test('引用图采样单独记录并行消息占位、引用索引匹配和附件结构，不暴露正文或地址', () => {
  const probe = createInboundProbe();
  for (const attachments of [undefined, [], [{content_type:'image/jpeg',url:'https://private-link'}]]) {
    probe.arm('owner', { scope: 'group', marker: 'private-marker' });
    const el = { msg_idx:'private-index', content:'', ...(attachments && {attachments}) };
    const raw = {content:'private-marker', message_type:103, msg_elements:[el],
      parallel_message:{msg_nodes:[{content:'[图片]',message_type:7}]}};
    probe.observe({kind:'group',content:raw.content,raw,msgElements:[el],refMsgIdx:el.msg_idx})('', {});
    const {upstream} = probe.status('owner').sample;
    assert.equal(upstream.parallelNodes.items[0].messageType,7);
    assert.equal(upstream.elements.items[0].matchesQuote,true);
    assert.equal(upstream.elements.items[0].attachments?.count,attachments?.length);
    assert.equal(upstream.attachments,null);
    assert.doesNotMatch(JSON.stringify(upstream), /private|图片/);
    probe.clear();
  }
});

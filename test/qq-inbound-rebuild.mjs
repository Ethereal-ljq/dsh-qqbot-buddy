// 只用 R0.2 内存摘要离线重建。新事件只交给 SDK 分发函数，不投递网关或下载附件。
import { isDeepStrictEqual } from 'node:util';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { samplingStructure } from './qq-inbound-window.mjs';

const slot = n => Number.isInteger(n) && n >= 0 && n <= 96;
const dimensions = new Map([['wide', { width: 2, height: 1 }], ['tall', { width: 1, height: 2 }],
  ['square', { width: 1, height: 1 }]]);
function content(node) {
  if (!node.tags.length) return node.kind === 'placeholder' ? '[图片]' : node.hasText ? '示例' : '';
  return node.tags.map(part => {
    if (part.kind === 'text') return '示例';
    const detail = part.hasDescription ? Buffer.from('{"text":"示例"}').toString('base64') : '';
    if (part.kind === 'face') {
      if (part.face === 'legacy') return '[<face,id=5/>]';
      if (!['1', '4', '6'].includes(part.face)) return '';
      const id = slot(part.slot) ? part.slot : part.reason === 'missing-index' ? '' : 100;
      return '<faceType=' + part.face + ',faceId="' + id + '"' + (detail ? ',ext="' + detail + '"' : '') + '>';
    }
    if (!slot(part.slot)) return '';
    const format = node.files[part.slot]?.format ?? 'image/jpeg';
    return '<attachmentType="' + format + '",attachmentIndex=' + part.slot +
      (detail ? ',description="' + detail + '"' : '') + '>';
  }).join('');
}

export function rebuildSample(sample) {
  if (sample.conflict || !sample.nodes.length || sample.nodes.length > 96) return null;
  const group = sample.event !== 'C2C_MESSAGE_CREATE';
  const ref = sample.scene ?? sample.sdk;
  const key = id => (sample.temporary && id === ref ? 'TMP_' : 'node-') + id;
  const nodes = [];
  for (const n of sample.nodes) {
    if (n.type === 'other' || ['card', 'forward'].includes(n.kind) || n.files.some(f =>
      f.origin !== 'attachments' || !f.format || !['available', 'missing-url'].includes(f.status))) return null;
    const node = { content: content(n) };
    if (n.type != null) node.message_type = n.type;
    if (slot(n.author)) node.author = { [group ? 'member_openid' : 'user_openid']: 'actor-' + n.author };
    if (n.nativeCount != null) node.attachments = n.files.map(f => ({ content_type: f.format, ...dimensions.get(f.orientation),
      ...(slot(f.media) ? { url: 'https://fixture.qpic.cn/synthetic/' + f.media } : {}) }));
    if (n.parent == null) {
      const ext = [];
      if (slot(n.index)) ext.push('msg_idx=' + key(n.index));
      if (slot(sample.scene)) ext.push('ref_msg_idx=' + key(sample.scene));
      node.id = 'fixture';
      if (group) node.group_openid = 'group';
      node.message_scene = { ext };
    } else {
      if (slot(n.index)) node.msg_idx = key(n.index);
      const parent = nodes[n.parent];
      if (!parent) return null;
      if (n.source === 'parallel_message.msg_nodes') (parent.parallel_message ??= { msg_nodes: [] }).msg_nodes.push(node);
      else if (['msg_elements', 'msg_nodes'].includes(n.source)) (parent[n.source] ??= []).push(node);
      else return null;
    }
    nodes.push(node);
  }
  // 不能复现的结构留待复核，不能把猜出的合成输入标作实测。
  const { msg } = dispatchEvent(sample.event, nodes[0], 'fixture');
  if (!msg || !isDeepStrictEqual(samplingStructure(msg), sample)) return null;
  return { event: nodes[0], eventType: sample.event, evidence: '结构重建' };
}

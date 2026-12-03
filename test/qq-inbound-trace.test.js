/**
 * test/qq-inbound-trace —— 网关入站源报文 + 处理后文本追踪单测与 SSE 回放。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createInboundTracer } from '../lib/qq/inbound-trace.js';
import { createSseHub } from '../lib/console/sse.js';

function fakeRes() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writeHead = () => {};
  res.flushHeaders = () => {};
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true; };
  res.end = () => { res.emit('close'); };
  return res;
}

test('inbound-trace：非 debug 级别静默，debug 级别保留未篡改的网关原始报文与送达文本', () => {
  let isDebug = false;
  const records = [];
  const tracer = createInboundTracer({
    botId: 'bot_1',
    debugEnabled: () => isDebug,
    emit: (record) => records.push(record),
  });

  const rawPayload = {
    id: 'msg-001',
    message_type: 0,
    content: '<@1234> 你好世界',
    group_openid: 'G_001',
    author: { member_openid: 'U_001', username: '小明' },
    attachments: [{ content_type: 'image/png', filename: 'a.png', url: 'https://example.invalid/a.png' }],
  };
  const ctx = {
    message: {
      rawEventType: 'GROUP_AT_MESSAGE_CREATE',
      kind: 'group',
      messageId: 'msg-001',
      msgType: 0,
      senderId: 'U_001',
      senderName: '小明',
      groupOpenid: 'G_001',
      content: rawPayload.content,
      raw: rawPayload,
    },
    state: {},
  };

  assert.equal(tracer.begin(ctx), null, '非 debug 模式不应开始追踪');
  assert.equal(records.length, 0);

  isDebug = true;
  const handle = tracer.begin(ctx);
  assert.ok(handle);
  // 模拟下游修改原对象与清洗 content
  rawPayload.content = '被下游篡改后的值';
  ctx.message.content = '你好世界';
  handle.recordSanitized('你好世界');
  handle.markDownstream();
  ctx.state.triggerReason = 'mention';
  handle.finishDelivered('[小明 (U_001)] 你好世界 (@you)');
  handle.finalizeMiddleware();

  assert.equal(records.length, 1);
  assert.equal(records[0].eventType, 'GROUP_AT_MESSAGE_CREATE');
  assert.equal(records[0].messageType, 0);
  assert.equal(records[0].raw.content, '<@1234> 你好世界', 'raw 快照应为进入中间件前的真实网关报文');
  assert.equal(records[0].rawContent, '<@1234> 你好世界');
  assert.equal(records[0].sanitizedContent, '你好世界');
  assert.equal(records[0].processedText, '[小明 (U_001)] 你好世界 (@you)');
  assert.equal(records[0].outcome, 'delivered');
  assert.equal(records[0].outcomeReason, 'mention');
});

test('inbound-trace：被频率门控缓冲或访问控制拦截的消息也会记录状态与预览文本', () => {
  const records = [];
  const tracer = createInboundTracer({
    botId: 'bot_1',
    debugEnabled: () => true,
    emit: (record) => records.push(record),
    renderPreview: (ctx) => '[预览] ' + ctx.message.content,
  });

  // 1. 频率缓冲（经过了 contentSanitizer，能生成预览文本）
  const bufferedCtx = {
    message: {
      rawEventType: 'GROUP_MESSAGE_CREATE',
      kind: 'group',
      messageId: 'm-buf',
      content: '群友随便聊聊',
      raw: { id: 'm-buf', message_type: 0, content: '群友随便聊聊' },
    },
    state: {},
    stopped: true,
    stopReason: 'frequency:adaptive',
  };
  const h1 = tracer.begin(bufferedCtx);
  h1.recordSanitized('群友随便聊聊');
  h1.finalizeMiddleware();

  // 2. 访问控制拦截（未到 contentSanitizer）
  const blockedCtx = {
    message: {
      rawEventType: 'C2C_MESSAGE_CREATE',
      kind: 'c2c',
      messageId: 'm-blk',
      content: '陌生人私聊',
      raw: { id: 'm-blk', message_type: 0, content: '陌生人私聊' },
    },
    state: {},
    stopped: true,
    stopReason: 'access:allowlist',
  };
  const h2 = tracer.begin(blockedCtx);
  h2.finalizeMiddleware();

  assert.equal(records.length, 2);
  assert.equal(records[0].outcome, 'buffered');
  assert.equal(records[0].processedText, '[预览] 群友随便聊聊');
  assert.equal(records[1].outcome, 'blocked');
  assert.equal(records[1].raw.content, '陌生人私聊');
  assert.equal(records[1].processedText, '');
});

test('SSE hub 缓冲并回放最近 50 条 qq/inbound 追踪', (t) => {
  const events = new EventEmitter();
  const hub = createSseHub({ events });
  t.after(() => hub.closeAll());

  for (let i = 1; i <= 52; i += 1) {
    events.emit('qq/inbound', { id: 't-' + i, botId: 'b1', raw: { index: i }, processedText: 'p-' + i });
  }
  const res = fakeRes();
  hub.handle({}, res);
  const full = res.chunks.join('');
  const match = full.match(/event: qq\/inbound-trace-history\ndata: (.*)/);
  assert.ok(match, '连接后应下发 qq/inbound-trace-history');
  const history = JSON.parse(match[1]);
  assert.equal(history.length, 50);
  assert.equal(history[0].id, 't-3');
  assert.equal(history.at(-1).id, 't-52');
});

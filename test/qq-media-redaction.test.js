import assert from 'node:assert/strict';
import test from 'node:test';
import { redactMediaText } from '../lib/qq/media-redaction.js';
import { createInboundTracer } from '../lib/qq/inbound-trace.js';
import { renderQuoteBlock } from '../lib/qq/quote-render.js';
import { assembleAgentBody } from '../lib/qq/inbound.js';

test('异常、超长、无索引和缓存回填均脱敏，普通网页和同一消息的正文保留', () => {
  const web = 'https://example.invalid/doc?x=1';
  for (const content of [
    '[附件9] URL ： //other.invalid/hidden',
    '[附件] URL= https://other.invalid/hidden',
    '混合 ![图](//q.qpic.cn/hidden?key=hidden)',
    'x'.repeat(17_000) + ' HTTPS://MULTIMEDIA.NT.QQ.COM.CN/download?fileid=hidden',
    'https://cdn.invalid/image?x=0&RKEY=hidden',
  ]) {
    const text = content + '\n正文 ' + web;
    for (const q of [{ text }, { rawContent: text }, { entry: { content: text } }]) {
      const out = renderQuoteBlock(q);
      assert.ok(!out.includes('hidden') && out.includes('正文 ' + web));
      assert.equal(redactMediaText(out), out);
    }
  }
});

test('私聊和群聊未下载的图片、视频、语音和文件不暴露远端地址', () => {
  const url = 'https://other.invalid/hidden';
  const attachments = ['image', 'voice', 'video', 'file'].map(content_type => ({ content_type, url }));
  const quote = { attachments: attachments.map(a => ({ contentType: a.content_type, url })) };
  for (const scope of ['group', 'c2c']) {
    const body = assembleAgentBody({ message: { attachments }, state: { quote }, scope });
    assert.ok(body.includes('[引用附件]') && !body.includes('hidden'));
  }
});

test('调试追踪对原始嵌套附件、清洗文本、异常和被拦截预览一致脱敏', () => {
  const url = '//q.qpic.cn/hidden?rkey=hidden';
  const message = { content: url, raw: { content: url, attachments: [{ url, voice_wav_url: url }] } };
  for (const fail of [true, false]) {
    let captured;
    const trace = createInboundTracer({ debugEnabled: () => true, emit: r => { captured = r; },
      renderPreview: () => url }).begin({ message, state: {} });
    trace.recordSanitized(url);
    if (fail) trace.finishError(Error(url));
    else trace.finalizeMiddleware();
    assert.ok(captured && !JSON.stringify(captured).includes('hidden'));
    assert.equal(message.raw.attachments[0].url, url);
  }
});

test('无文件名附件超限或下载失败时日志不含签名和异常中的地址', async t => {
  const { promises: dns } = await import('node:dns');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { downloadMediaAttachments } = await import('../lib/qq/attachment.js');
  const mediaDir = mkdtempSync(join(tmpdir(), 'buddy-download-test-'));
  t.after(() => rmSync(mediaDir, { recursive: true, force: true }));
  const url = 'https://q.qpic.cn/hidden?rkey=hidden';
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error(url); });
  const log = [];
  await downloadMediaAttachments({ mediaDir, maxBytes: 10,
    attachments: [11, 1].map(size => ({ size, url, content_type: 'image/jpeg' })),
    logger: { warn: s => log.push(s), debug: s => log.push(s) } });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(log.length, 2);
  assert.ok(!/rkey|hidden|qpic/.test(log.join(' ')));
});

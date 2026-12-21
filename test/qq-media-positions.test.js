import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as dns } from 'node:dns';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { createAttachmentMiddleware } from '../lib/qq/attachment.js';
import { assembleAgentBody, referenceCandidates } from '../lib/qq/inbound.js';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { mediaSamples } from './qq-inbound.fixture.mjs';

const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
const fileId = url => new URL(url).searchParams.get('fileid');
const content = path => path ? readFileSync(path).subarray(-1).toString() : '-';
function setup(t) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'buddy-positions-'));
  t.after(() => rmSync(mediaDir, { recursive: true, force: true }));
  const requests = [];
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    const id = fileId(url);
    requests.push(id);
    if (id === 'C') return new Response(null, { status: 403 });
    return new Response(Buffer.concat([png, Buffer.from(id)]));
  });
  return { mediaDir, requests, download: createAttachmentMiddleware({ mediaDir }) };
}

for (const sample of mediaSamples) {
  test('单事件媒体 · ' + sample.label, async t => {
    const { requests, download, mediaDir } = setup(t);
    const message = dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(sample.event), 'app').msg;
    const state = {};
    const ctx = { message, state, log: {} };
    let delivered = 0;
    await createQuoteResolver(sdk)(ctx, () => download(ctx, async () => { delivered++; }));
    assert.equal(delivered, 1);
    const body = assembleAgentBody({ message, state, scope: 'group' });
    const paths = [...body.matchAll(/^(?:  - )?Image: (.+)$/gm)].map(m => m[1].startsWith(mediaDir + '/') ? m[1] : undefined);
    const files = [...referenceCandidates(message.attachments, state.downloadedFiles, '本条'),
      ...referenceCandidates(state.quote?.attachments, state.downloadedQuoteFiles ?? [], '引用')];
    const actual = { requests: requests.join(''), body: paths.map(content).join(''), refs: files.map(f => content(f.path)).join('') };
    const { positions, requests: expected } = sample.media;
    assert.deepEqual(actual, { requests: expected, body: positions, refs: positions });
    assert.deepEqual(paths, files.map(f => f.path));
    assert.equal(readdirSync(mediaDir).length, expected.replaceAll('C', '').length);
    assert.ok(!/synthetic|fileid|rkey|multimedia/.test(body));
    for (const [source, raw, saved] of [
      ['本条', message.attachments, state.downloadedFiles], ['引用', state.quote?.attachments, state.downloadedQuoteFiles],
    ]) {
      const side = files.filter(f => f.source === source);
      for (const [i, f] of side.entries()) {
        assert.equal(f.label, source + '第' + (i + 1) + '张');
        if (!f.path) continue;
        assert.ok(f.url === raw[i].url);
        assert.equal(f.sha256, createHash('sha256').update(readFileSync(f.path)).digest('hex'));
        assert.equal(saved.find(item => item.attachmentIndex === i)?.localPath, f.path);
      }
    }
  });
}

const firstImage = () => structuredClone(mediaSamples[0].event.attachments[0]);

test('跨事件并发不借文件，私聊合并时也不在不同消息间复用', async t => {
  const { download, requests } = setup(t);
  const contexts = [
    { message: { attachments: [firstImage()] }, state: {} },
    { message: { attachments: [firstImage()] }, state: {} },
    { message: { kind: 'c2c', attachments: [firstImage(), firstImage()] }, state: { mergedMessageIds: ['one', 'two'] } },
  ];
  await Promise.all(contexts.map(ctx => download(ctx, async () => {})));
  assert.equal(requests.length, 4);
  assert.equal(new Set(contexts.flatMap(ctx => ctx.state.downloadedFiles.map(f => f.localPath))).size, 4);
});

test('语音与文件不挤占图片原下标，伪造 attachmentIndex 被忽略', async t => {
  const { download, requests } = setup(t);
  const image = firstImage();
  const ctx = { message: { attachments: [
    { ...image, content_type: 'audio/silk' }, { ...image, content_type: 'application/pdf' },
    { ...image, attachmentIndex: 0 }, { ...image, attachmentIndex: 0, size: 1e9 },
  ] }, state: {} };
  await download(ctx, async () => {});
  assert.equal(requests.length, 2);
  const files = ctx.state.downloadedFiles;
  assert.deepEqual(files.map(f => f.attachmentIndex), [1, 2]);
  assert.notEqual(files[0].localPath, files[1].localPath);
  const refs = referenceCandidates(ctx.message.attachments, files, '本条');
  assert.deepEqual(refs.map(r => r.path), [files[1].localPath, undefined]);
});

test('失败的旧签名不阻断后续轮换地址，不回填先前失败位置', async t => {
  const { download } = setup(t);
  const image = firstImage();
  const newer = { ...image, url: image.url + '2' };
  const mock = t.mock.method(globalThis, 'fetch', async url =>
    url === image.url ? new Response(null, { status: 403 }) : new Response(png));
  const ctx = { message: { attachments: [image, newer] }, state: {} };
  await download(ctx, async () => {});
  assert.equal(mock.mock.callCount(), 2);
  assert.deepEqual(ctx.state.downloadedFiles.map(f => f.attachmentIndex), [1]);
});

test('同图引用链接仍校验文件头与实际字节数，不能从原生直附旁路', async t => {
  const { download } = setup(t);
  const { IMAGE_LIMIT } = await import('../lib/core/imagegen.js');
  const image = firstImage();
  const bodies = [Buffer.alloc(15), Buffer.concat([png, Buffer.alloc(IMAGE_LIMIT)]), png];
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(bodies.shift()));
  for (const allowed of [false, false, true]) {
    const quote = { attachments: [{ contentType: 'image', fromLink: true, url: image.url }] };
    const ctx = { message: { attachments: [image] }, state: { quote } };
    await download(ctx, async () => {});
    assert.equal(ctx.state.downloadedFiles.length, 1);
    assert.equal(ctx.state.downloadedQuoteFiles.length, Number(allowed));
  }
  assert.equal(mock.mock.callCount(), 3);
});

test('自适应历史与末条各自按原附件位置渲染，不跨条复用', async t => {
  const { createAdaptiveScheduler } = await import('../lib/qq/adaptive.js');
  const { requests, mediaDir } = setup(t);
  const deliveries = [];
  const scheduler = createAdaptiveScheduler({
    mediaDir, settings: { get: () => ({ reply: { groupMode: 'adaptive', adaptive: { debounceSeconds: 0 } } }) },
    manager: { getOrCreate: async () => ({}) }, stats: {}, buildImageBlocks: async () => [],
    deliver: async input => { deliveries.push(input); }, whenIdle: async () => {},
    logger: { debug() {}, info() {}, warn() {} },
  });
  t.after(() => scheduler.dispose());
  for (const label of ['同名两张异图', '同名首图缺址']) {
    const event = mediaSamples.find(s => s.label === label).event;
    scheduler.buffer({ message: dispatchEvent('GROUP_AT_MESSAGE_CREATE', { ...structuredClone(event), id: label }, 'app').msg });
  }
  await t.waitFor(() => assert.equal(deliveries.length, 1));
  const paths = [...deliveries[0].body.matchAll(/^Image: (.+)$/gm)].map(m => m[1].startsWith(mediaDir + '/') ? m[1] : undefined);
  const [history] = deliveries[0].body.split('[Chat history ends]');
  assert.match(history, /\[图片\]\[图片\]/);
  assert.doesNotMatch(history, /Image:|media\//);
  assert.equal(paths.map(content).join(''), '-B');
  assert.deepEqual(readdirSync(mediaDir).map(name => content(join(mediaDir, name))).sort(), ['B']);
  assert.equal(requests.join(''), 'B');
});

test('旧结果缺下标且原消息同址多处出现时，不能按地址把一个结果绑定两次', () => {
  const raw = mediaSamples.find(s => s.label === '同址第二张声明超限').event.attachments;
  const saved = [{ contentType: 'image', localPath: 'legacy', url: raw[0].url }];
  assert.deepEqual(referenceCandidates(raw, saved, '本条').map(f => f.path), [undefined, undefined]);
  assert.equal(referenceCandidates(raw.slice(0, 1), saved, '本条')[0].path, 'legacy');
});

test('附件名误填签名地址时，本地路径、模型正文与内联文件名不带下载参数', async t => {
  const { download } = setup(t);
  const image = firstImage();
  image.filename = image.url;
  const ctx = { message: { attachments: [image] }, state: {} };
  await download(ctx, async () => {});
  const [file] = ctx.state.downloadedFiles;
  assert.equal(content(file.localPath), 'A');
  assert.ok(!/fileid|rkey|synthetic/.test(file.localPath + file.filename + assembleAgentBody(ctx)));
});

test('R3.4 历史、对话流水与日报复用 12 组媒体位置，不携带下载地址和本地文件', async () => {
  const { messageSnapshot } = await import('../lib/qq/inbound.js');
  const { messageSummary } = await import('../lib/core/messages/summary.js');
  const { buildTranscript } = await import('../lib/reports/daily.js');
  let count = 0;
  for (const { event, media, label } of mediaSamples) {
    const message = dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(event), 'app').msg;
    const state = {};
    await createQuoteResolver(sdk)({ message, state, log: {} }, async () => {});
    const content = messageSnapshot({ message, state });
    const row = { content, senderId: message.senderId };
    const direct = event.attachments.length;
    const expected = Array.from(media.positions, (_, i) => i < direct ? '[图片]' : '[引用图片]');
    count += expected.length;
    for (const text of [content, messageSummary(row, 200), buildTranscript([row])]) {
      assert.deepEqual(text.match(/\[(?:引用)?图片\]/g) ?? [], expected, label);
      assert.doesNotMatch(text, /fileid|rkey|synthetic|multimedia|same\.jpg|Image:/);
    }
  }
  assert.equal(count, 27);
});

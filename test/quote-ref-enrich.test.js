/**
 * ref-store / 引用作者补全 / 引用图内联。
 *
 * 真实案例（2026-11-11 20:26）：有人引用一张表情包说「把这个换成猪头」，
 * 引用作者渲染成「某位群友」，紧接着上一句是「院：那我要一群男娘」，
 * 模型就把图里的角色认成了院长。两个根因：
 *   1. quoteRef 走 msg_elements 路径时丢掉了作者（本文件前半部分覆盖）；
 *   2. 被引用的图片没有内联给模型，只能看到路径（后半部分覆盖）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createInboundHandler } from '../lib/qq/inbound.js';
import { createQuoteEnricher, createRefStore } from '../lib/qq/ref-store.js';
import { resolveQuoteAuthor, renderQuoteBlock } from '../lib/qq/quote-render.js';

test('createRefStore：get/set 与 LRU 淘汰', () => {
  const store = createRefStore({ maxSize: 2 });
  store.set('a', { senderName: '甲' });
  store.set('b', { senderName: '乙' });
  assert.equal(store.get('a').senderName, '甲');
  assert.equal(store.size(), 2);
  store.set('c', { senderName: '丙' });
  assert.equal(store.size(), 2, '超上限应淘汰最旧');
  assert.equal(store.get('a'), undefined);
  assert.equal(store.get('c').senderName, '丙');
});

test('createRefStore：重复 set 同 key 不会撑爆容量', () => {
  const store = createRefStore({ maxSize: 2 });
  store.set('a', { v: 1 });
  store.set('a', { v: 2 });
  assert.equal(store.size(), 1);
  assert.equal(store.get('a').v, 2);
});

test('quoteEnricher：msg_elements 路径下把作者补回来', async () => {
  const refStore = createRefStore();
  refStore.set('idx-1', { senderName: '院', senderId: '66C13BA866464A969A81769F7003F40B', isBot: false });
  const mw = createQuoteEnricher(refStore);
  // 模拟 SDK 走 msg_elements：只有内容，没有 entry
  const ctx = {
    state: { quote: { refKey: 'idx-1', source: 'msg_elements', text: '[image: 88D2.jpg]', attachments: [] } },
    log: { debug() {} },
  };
  await mw(ctx, async () => {});
  assert.ok(ctx.state.quote.entry, '应补出 entry');
  assert.equal(ctx.state.quote.entry.senderName, '院');
  // 补全后作者解析应命中院，而不是「某位群友」
  assert.equal(resolveQuoteAuthor(ctx.state.quote).label, '院');
});

test('quoteEnricher：已有 entry 时不覆盖 SDK 的结果', async () => {
  const refStore = createRefStore();
  refStore.set('idx-2', { senderName: '别人' });
  const mw = createQuoteEnricher(refStore);
  const ctx = { state: { quote: { refKey: 'idx-2', entry: { senderName: '院' } } }, log: { debug() {} } };
  await mw(ctx, async () => {});
  assert.equal(ctx.state.quote.entry.senderName, '院', '不应被 store 里的旧值覆盖');
});

test('quoteEnricher：refKey 未命中 / 无 quote / store 缺失时都不抛', async () => {
  const mw = createQuoteEnricher(createRefStore());
  await mw({ state: { quote: { refKey: 'nope', text: 'x' } }, log: { debug() {} } }, async () => {});
  await mw({ state: {}, log: { debug() {} } }, async () => {});
  await mw({}, async () => {});
  await createQuoteEnricher(null)({ state: { quote: { refKey: 'a' } }, log: { debug() {} } }, async () => {});
});

test('补全后引用块显示真实作者，不再是「某位群友」', async () => {
  const refStore = createRefStore();
  refStore.set('idx-3', { senderName: '院', senderId: '66C13B', isBot: false });
  const quote = { refKey: 'idx-3', source: 'msg_elements', text: '[image: 88D2.jpg]' };
  const ctx = { state: { quote }, log: { debug() {} } };
  await createQuoteEnricher(refStore)(ctx, async () => {});
  const block = renderQuoteBlock(ctx.state.quote);
  assert.match(block, /\[引用 院 的消息\]/);
  assert.doesNotMatch(block, /某位群友/);
});

/* ------------------------------ 引用图片内联 ------------------------------ */

function makeInboundRig({ captured, deliver }) {
  const record = {
    peer: 'group:G1',
    agent: { followup: async () => {}, whenIdle: async () => {} },
    turn: { current: null },
  };
  const handler = createInboundHandler({
    config: { appId: 'app1' },
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    manager: { getOrCreate: async () => record },
    settings: {},
    stats: {},
    historyStore: null,
    botId: 'bot-a',
    messages: null,
    deliver,
    buildImageBlocks: async (args) => { captured.push(args); return []; },
  });
  return handler;
}

test('第一张没下载成功时保留候选位置，避免把第二张交给要求第一张的改图请求', async () => {
  let input;
  const handler = makeInboundRig({ captured: [], deliver: value => { input = value; } });
  const photos = [1, 2].map(n => ({ content_type: 'image/png', filename: n + '.png', url: 'https://q.qpic.cn/' + n }));
  await handler({
    message: { kind: 'group', groupOpenid: 'G1', senderId: 'S1', content: '用第一张当背景', messageId: 'm3', attachments: photos },
    state: {
      downloadedFiles: [{ contentType: 'image', url: photos[1].url, localPath: '/tmp/2.png' }],
      downloadedQuoteFiles: [{ contentType: 'image', url: 'https://q.qpic.cn/3', localPath: '/tmp/3.png' }],
    },
    replyTarget: { scope: 'group', targetId: 'G1', msgId: 'm3' },
  });
  assert.deepEqual(input.referenceFiles.map(f => f.label), ['本条第1张', '本条第2张', '引用第1张']);
  assert.equal(input.referenceFiles[0].path, undefined);
  assert.equal(input.referenceFiles[1].path, '/tmp/2.png');
});

test('引用消息里的图片也传给 buildImageBlocks（否则模型看不到图）', async () => {
  const captured = [];
  const handler = makeInboundRig({ captured });
  await handler({
    message: { kind: 'group', groupOpenid: 'G1', senderId: 'S1', senderName: '你', content: '把这个换成猪头', messageId: 'm1', msgType: 0 },
    state: {
      downloadedFiles: [{ filename: 'cur.jpg', contentType: 'image', localPath: '/tmp/cur.jpg' }],
      downloadedQuoteFiles: [{ filename: 'quo.jpg', contentType: 'image', localPath: '/tmp/quo.jpg' }],
    },
    replyTarget: { scope: 'group', targetId: 'G1', msgId: 'm1' },
    bot: { sendMarkdown: async () => {} },
  });
  assert.equal(captured.length, 1);
  const paths = captured[0].downloaded.map((f) => f.localPath);
  assert.deepEqual(paths, ['/tmp/cur.jpg', '/tmp/quo.jpg'], '当前消息图 + 引用图都要内联');
});

test('没有引用附件时行为不变（只传当前消息的图）', async () => {
  const captured = [];
  const handler = makeInboundRig({ captured });
  await handler({
    message: { kind: 'group', groupOpenid: 'G1', senderId: 'S1', senderName: '你', content: '看图', messageId: 'm2', msgType: 0 },
    state: { downloadedFiles: [{ filename: 'cur.jpg', contentType: 'image', localPath: '/tmp/cur.jpg' }] },
    replyTarget: { scope: 'group', targetId: 'G1', msgId: 'm2' },
    bot: { sendMarkdown: async () => {} },
  });
  assert.deepEqual(captured[0].downloaded.map((f) => f.localPath), ['/tmp/cur.jpg']);
});

async function mobileQuote(elements, extra = {}) {
  const { quoteRef } = await import('@tencent-connect/qqbot-nodejs');
  const { replacementFiles } = await import('../lib/qq/image-references.js');
  const ctx = { log:{}, state: {}, message: {
    kind:'group', groupOpenid:'G', senderId:'S', messageId:'m', refMsgIdx:'idx',
    msgElements:elements, raw:{msg_elements:elements, ...extra},
  }};
  const store = createRefStore();
  await quoteRef({store})(ctx, () => createQuoteEnricher(store)(ctx, async () => {}));
  return { quote:ctx.state.quote, files:replacementFiles(ctx) };
}

test('手机引用按同一 msg_idx 补取后续元素里的图片，不拿其他消息的图', async () => {
  const url='https://q.qpic.cn/fixture.png';
  const { files }=await mobileQuote([
    {msg_idx:'idx',content:'[图片]'},
    {msg_idx:'other',attachments:[{content_type:'image/png',url:'https://q.qpic.cn/not-this.png'}]},
    {msg_idx:'idx',attachments:[{content_type:'image/png',url}]},
  ]);
  assert.deepEqual(files.map(f=>f.url),[url]);
});

test('首个元素索引冲突时丢弃它的图片和正文，只采用精确匹配的元素', async () => {
  const first = {msg_idx:'other',content:'无关信息',attachments:[{content_type:'image/png',url:'https://q.qpic.cn/wrong.png'}]};
  const url = 'https://q.qpic.cn/right.png';
  const {files,quote} = await mobileQuote([first,{msg_idx:'idx',attachments:[{content_type:'image/png',url}]}]);
  assert.deepEqual(files.map(f=>f.url),[url]);
  assert.doesNotMatch(renderQuoteBlock(quote),/无关信息/);
  assert.deepEqual((await mobileQuote([first])).files,[]);
});

test('引用附件与独立签名链接同时返回时优先附件，引用正文不泄露链接', async () => {
  const url = 'https://q.qpic.cn/right.png';
  const {files,quote} = await mobileQuote([{msg_idx:'idx',content:'https://q.qpic.cn/preview?rkey=private',
    attachments:[{content_type:'image/png',url}]}]);
  assert.deepEqual(files.map(f=>f.url),[url]);
  assert.doesNotMatch(renderQuoteBlock(quote),/private|qpic/);
});

test('手机引用仅有 QQ 图片直链或单张 Markdown 图时支持首稿和修改，不向模型透传签名',async()=>{
  const url='https://multimedia.nt.qq.com.cn/download?fileid=test&rkey=secret';
  for(const content of [url,'![图]('+url+')','//q.qpic.cn/test.png?key=secret']){
    const { quote, files }=await mobileQuote([{msg_idx:'idx',content}]);
    assert.equal(files.length,1);
    assert.equal(files[0].source,'引用');
    assert.equal(quote.attachments[0].contentType,'image');
    assert.doesNotMatch(renderQuoteBlock(quote),/secret|https/);
    let input;
    const handler=makeInboundRig({captured:[],deliver:v=>{input=v}});
    await handler({message:{kind:'group',groupOpenid:'G1',senderId:'S',messageId:'m1',content:'把这张图改成你'},
      state:{quote,downloadedQuoteFiles:[]},replyTarget:{scope:'group',targetId:'G1',msgId:'m1'}});
    assert.doesNotMatch(input.body,/secret|qpic|fileid/);
  }
});

const reportLink = (file='first',key='private') => 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid='+file+'&rkey='+key+'&spec=0';
const quoteReport = (url=reportLink(),nested=reportLink('first','second')) => [
  '=== 消息 1 ===', '[消息类型] 引用消息',
  '[附件1] 类型:动图 文件名:fixture.gif 尺寸:240x240 大小:2.0MB URL:'+url,
  '', '=== 消息 2 ===', '[消息内容] 把这个改成你', '[关联消息]', '--- 第1条 ---',
  '    [发送者] 示例', '    [消息类型] 引用消息',
  '    [附件1] 类型:动图 文件名:fixture.gif 尺寸:240x240 大小:2.0MB URL:'+nested,
].join(String.fromCharCode(10));

test('QQ 103 引用正文附件行中的动图链接，重复引用签名只下载一张，不传给模型', async () => {
  const {files,quote}=await mobileQuote([{content:quoteReport()}]);
  assert.deepEqual(files.map(f=>f.url),[reportLink()]);
  assert.equal(files[0].fromLink,true);
  assert.equal(quote.imageSource,'quoted-report');
  assert.doesNotMatch(renderQuoteBlock(quote),/private|second|https|appid|示例/);
  let input;
  await makeInboundRig({captured:[],deliver:v=>{input=v}})({
    message:{kind:'group',groupOpenid:'G1',senderId:'S',messageId:'m',content:'把这个改成你'},
    state:{quote,downloadedQuoteFiles:[]},replyTarget:{scope:'group',targetId:'G1',msgId:'m'},
  });
  assert.doesNotMatch(input.body,/private|second|https|appid/);
});

test('手机引用含 11 段上下文时只取明确标为引用的动图，忽略第 10 段的两张图', async () => {
  const sections = ['=== 消息 1 ===', '[消息内容] 示例', '[消息类型] 引用消息',
    '[附件1] 类型:动图 文件名:motion.jpg 尺寸:240x240 大小:2.0MB URL:' + reportLink()];
  for (let i = 2; i <= 11; i++) {
    sections.push('', '=== 消息 ' + i + ' ===', '[消息内容] 无关上下文');
    if (i === 10) sections.push(
      '[附件1] 类型:图片 文件名:b.jpg 尺寸:1030x1799 大小:452.3KB URL:' + reportLink('other-b'),
      '[附件2] 类型:图片 文件名:c.jpg 尺寸:864x1920 大小:342.8KB URL:' + reportLink('other-c'));
  }
  const content = sections.join('\n');
  const { quote, files } = await mobileQuote([{ content }]);
  assert.deepEqual(files.map(f => f.url), [reportLink()]);
  assert.equal(quote.imageSource, 'quoted-report');
  assert.doesNotMatch(renderQuoteBlock(quote), /签名|无关上下文|https|private|other-/);
  // 不把别段的图补到缺图的引用，也不自动选择两个明确引用中的一个。
  for (const ambiguous of [sections.filter(l => !l.includes('motion.jpg')).join('\n'),
    content.replace('=== 消息 10 ===', '=== 消息 10 ===\n[消息类型] 引用消息')]) {
    assert.deepEqual((await mobileQuote([{ content: ambiguous }])).files, []);
  }
});

test('拒绝混杂图片时，引用中的 QQ 下载签名也不进入模型正文', async () => {
  const { quote, files } = await mobileQuote([{content:quoteReport(reportLink(),reportLink('different'))}]);
  assert.deepEqual(files, []);
  assert.doesNotMatch(renderQuoteBlock(quote), /fileid|rkey|multimedia|private/);
});

test('引用正文报告只取外层图片，异图嵌套、合并转发或无效地址不猜图', async () => {
  for(const content of [
    quoteReport(reportLink(),reportLink('different')),
    quoteReport().replace('[消息类型] 引用消息','[消息类型] 合并转发消息'),
    quoteReport().replace('[附件1] 类型:动图','[附件1] 类型:视频'),
    quoteReport('https://example.org/media', 'https://example.org/media'),
    quoteReport().split(String.fromCharCode(10)).filter(l=>!l.startsWith('[附件1]')).join(String.fromCharCode(10)),
    '正文提到的记录 '+quoteReport(),
    quoteReport().replace('=== 消息 1 ===','=== 消息 3 ==='),
    quoteReport().replace('fileid=first','fileid=first&fileid=other'),
    quoteReport().replace('[消息类型] 引用消息','[消息类型] 引用消息'+String.fromCharCode(10)+'[消息类型] 合并转发消息'),
  ]) assert.deepEqual((await mobileQuote([{content}])).files,[]);
});

test('不把无索引并行节点、普通外链、非图片网页、面板预览和占位误认成引用图',async()=>{
  const url='https://q.qpic.cn/test.png';
  for(const content of ['[图片]','https://example.org/photo.jpg','https://q.qpic.cn.evil.invalid/test.png',
      'https://q.qpic.cn/','http://q.qpic.cn/test.png','https://docs.qq.com/test.png',
      'https://multimedia.nt.qq.com.cn/download','## 请确认改图\n![预览]('+url+')','这是链接 '+url]){
    const {files} = await mobileQuote([{msg_idx:'idx',content}],{parallel_message:{msg_nodes:[
      {attachments:[{content_type:'image/png',url}]},
    ]}});
    assert.deepEqual(files,[]);
  }
  const {files}=await mobileQuote([{msg_idx:'idx',content:url,attachments:[{content_type:'image/jpeg',url:'https://q.qpic.cn/real.jpg'}]}]);
  assert.deepEqual(files.map(f=>f.url),['https://q.qpic.cn/real.jpg']);
});

test('引用链接仅接受真实图片，下载失败不在日志或模型正文中泄露签名', async t => {
  const {promises:dns}=await import('node:dns');
  const {mkdtempSync,rmSync,readdirSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {createAttachmentMiddleware}=await import('../lib/qq/attachment.js');
  const mediaDir=mkdtempSync(join(tmpdir(),'buddy-quoted-link-'));
  t.after(()=>rmSync(mediaDir,{recursive:true,force:true}));
  t.mock.method(dns,'resolve4',async()=>['93.184.216.34']);
  t.mock.method(dns,'resolve6',async()=>[]);
  const link='https://q.qpic.cn/test.png?rkey=private-test';
  const png=Buffer.from('89504e470d0a1a0a0000000d','hex');
  const responses=[new Response('<html>invalid</html>'),new Response(png,{headers:{'content-length':String(11*1024*1024)}}),new Response(png)];
  const urls=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{urls.push(url);assert.equal(opts.redirect,'error');return responses.shift()});
  const logs=[];
  const download=createAttachmentMiddleware({mediaDir,logger:{warn:s=>logs.push(s)}});
  const {quote}=await mobileQuote([{msg_idx:'idx',content:link}]);
  for(const count of [0,0,1]){
    const ctx={message:{},state:{quote}};
    await download(ctx,async()=>{});
    assert.equal(ctx.state.downloadedQuoteFiles.length,count);
    assert.equal(readdirSync(mediaDir).length,count);
  }
  assert.deepEqual(urls,[link,link,link]);
  assert.doesNotMatch(JSON.stringify(logs),/private-test|qpic/);
});

test('原图已到达但没触发回复，后续引用无附件也能按本人和群找回，五分钟后失效',async()=>{
  const {quoteRef}=await import('@tencent-connect/qqbot-nodejs');
  let time=0;
  const store=createRefStore();
  const {createQuoteImageIndex}=await import('../lib/qq/quote-images.js');
  const index=createQuoteImageIndex({now:()=>time});
  const enrich=createQuoteEnricher(store,index);
  const run=async fields=>{
    const ctx={log:{},state:{},message:{kind:'group',groupOpenid:'G',senderId:'S',messageId:'m'+time++, ...fields}};
    await quoteRef({store})(ctx,()=>enrich(ctx,async()=>{}));
    return ctx.state.quote;
  };
  const url='https://q.qpic.cn/fixture.png?token=private';
  index.remember({kind:'group',groupOpenid:'G',senderId:'S',msgIdx:'photo',attachments:[{content_type:'image/png',url}]});
  const reply={refMsgIdx:'photo',msgElements:[{msg_idx:'photo',content:'[图片]'}]};
  assert.equal((await run({...reply,senderId:'someone'})).attachments?.length||0,0);
  assert.equal((await run({...reply,groupOpenid:'else'})).attachments?.length||0,0);
  assert.equal((await run({...reply,refMsgIdx:'unknown'})).attachments?.length||0,0);
  assert.equal((await run(reply)).attachments[0]?.url,url);
  assert.equal((await run({refMsgIdx:'photo'})).attachments[0]?.url,url);
  assert.equal(store.get('photo'), undefined);
  time+=300001;
  assert.equal((await run(reply)).attachments?.length||0,0);
});

test('引用地址缓存到期后读时清理，时钟回拨不会重新命中', async () => {
  const { createQuoteImageIndex } = await import('../lib/qq/quote-images.js');
  let time = 0;
  const cache = createQuoteImageIndex({ now: () => time });
  const message = { kind: 'group', groupOpenid: 'room', senderId: 'me', refMsgIdx: 'photo' };
  cache.remember({ ...message, msgIdx: 'photo', attachments: [{ content_type: 'image', url: 'https://q.qpic.cn/photo' }] });
  const hit = () => {
    const quote = { refKey: 'photo' };
    cache.restore(message, quote);
    return !!quote.attachments?.length;
  };
  time = 299999;
  assert.ok(hit());
  time++;
  assert.equal(hit(), false);
  time--;
  assert.equal(hit(), false);
});

test('未触发群图超过五分钟后普通消息也释放地址，后续不再读取缓存作用域', async () => {
  const { createQuoteImageIndex } = await import('../lib/qq/quote-images.js');
  let time = 0, reads = 0;
  const cache = createQuoteImageIndex({ now: () => time, scopeFor() { reads++; return 'room'; } });
  const message = { kind: 'group', groupOpenid: 'room', senderId: 'me' };
  cache.remember({ ...message, msgIdx: 'photo', attachments: [{ content_type: 'image', url: 'https://q.qpic.cn/photo' }] });
  time = 300000;
  cache.restore(message);
  cache.restore(message);
  assert.equal(reads, 1);
});

test('内联时原引用到期，正文、追踪、候选和内联都只保留本条直附', async () => {
  const { createQuoteImageIndex } = await import('../lib/qq/quote-images.js');
  let time = 0, delivered, trace;
  const index = createQuoteImageIndex({ now: () => time });
  const direct = { content_type: 'image', url: 'https://q.qpic.cn/direct' };
  const original = { content_type: 'image', url: 'https://q.qpic.cn/original' };
  const message = { kind: 'group', groupOpenid: 'room', senderId: 'me', refMsgIdx: 'photo',
    messageId: 'current', content: '看这两张', attachments: [direct] };
  index.remember({ ...message, msgIdx: 'photo', attachments: [original] });
  const quote = { refKey: 'photo' };
  index.restore(message, quote);
  const handler = createInboundHandler({
    manager: { getOrCreate: async () => ({ agent: {} }) },
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    async buildImageBlocks({ downloaded }) {
      time = 300000;
      return downloaded.map(f => f.localPath);
    },
    deliver: input => { delivered = input; },
  });
  await handler({ message, state: {
    quote, __inboundTrace: { finishDelivered: body => { trace = body; } },
    downloadedFiles: [{ contentType: 'image', localPath: '/tmp/direct.png', url: direct.url }],
    downloadedQuoteFiles: [{ contentType: 'image', localPath: '/tmp/original.png', url: original.url }],
  } });
  assert.deepEqual(delivered.imageBlocks, ['/tmp/direct.png']);
  assert.deepEqual(delivered.referenceFiles.map(f => f.label), ['本条第1张']);
  assert.match(delivered.body, /direct.png/);
  assert.doesNotMatch(delivered.body, /original.png|引用附件/);
  assert.equal(trace, delivered.body);
});

test('改稿使用未触发原图时核对下载前后期限，到期不保存且清理临时文件', async t => {
  const [{ createQuoteImageIndex }, { replacementFiles, replacementReference }, fs, { tmpdir }, { join }] = await Promise.all([
    import('../lib/qq/quote-images.js'), import('../lib/qq/image-references.js'), import('node:fs/promises'),
    import('node:os'), import('node:path'),
  ]);
  const dir = await fs.mkdtemp(join(tmpdir(), 'buddy-quote-revision-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let time = 0, downloads = 0, saves = 0;
  const index = createQuoteImageIndex({ now: () => time });
  const message = { kind: 'group', groupOpenid: 'room', senderId: 'me', refMsgIdx: 'photo' };
  index.remember({ ...message, msgIdx: 'photo', attachments: [{ content_type: 'image', url: 'https://q.qpic.cn/photo' }] });
  const quote = { refKey: 'photo' };
  index.restore(message, quote);
  const [file] = replacementFiles({ message, state: { quote } });
  const download = async () => {
    downloads++;
    const localPath = join(dir, 'image.png');
    await fs.writeFile(localPath, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
    time = 300000;
    return [{ localPath }];
  };
  const attachments = { saveImage: async () => { saves++; return {}; } };
  assert.equal(await replacementReference(file, dir, attachments, download), null);
  assert.equal(await replacementReference(file, dir, attachments, download), null);
  assert.deepEqual([downloads, saves], [1, 0]);
  assert.deepEqual(await fs.readdir(dir), []);
});

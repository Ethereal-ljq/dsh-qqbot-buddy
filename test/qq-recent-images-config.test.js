import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecentImages } from '../lib/qq/recent-images.js';
import { createQuoteImageIndex } from '../lib/qq/quote-images.js';
import { toProtocolSettings } from '../lib/qq/settings.js';

const img = (id) => ({ source: '本条', ref: { id } });
const qImg = (id) => ({ source: '引用', ref: { id } });

test('权限变更后同一会话、档和发起人也不能重新取回旧图', () => {
  const recent = createRecentImages(() => 1000, () => 'group:g');
  const agent = {};
  const scope = { epoch: 1, edit: true, view: true, revision: 3 };
  recent.candidates('u', agent, 'p', {msgIdx:'a'}, [img('old')], '看图', scope);
  const recall = () => recent.candidates('u', agent, 'p', {msgIdx:'b'}, [], '精读一下刚才那张图', scope);
  assert.equal(recall().length, 1);
  recent.invalidate('group:g', agent, 'p', {...scope, revision:4});
  assert.equal(recall().length, 0);
});

test('toProtocolSettings 透传并约束 vision.recentScope 与 recentWindowMinutes', () => {
  const def = toProtocolSettings({});
  assert.equal(def.vision.recentScope, 'self');
  assert.equal(def.vision.recentWindowMinutes, 5);

  const peer = toProtocolSettings({ vision: { recentScope: 'peer', recentWindowMinutes: 15 } });
  assert.equal(peer.vision.recentScope, 'peer');
  assert.equal(peer.vision.recentWindowMinutes, 15);

  const clamped = toProtocolSettings({ vision: { recentScope: 'invalid', recentWindowMinutes: 999 } });
  assert.equal(clamped.vision.recentScope, 'self');
  assert.equal(clamped.vision.recentWindowMinutes, 60);

  const off = toProtocolSettings({ vision: { recentScope: 'peer', recentWindowMinutes: 0 } });
  assert.equal(off.vision.recentWindowMinutes, 0);
});

test('vision.recentScope=peer 支持同会话所有人回看与回复助手文字追问刚才那张图，并按可配置分钟过期', () => {
  let time = 1_000;
  const recent = createRecentImages(() => time, k => JSON.parse(k)[0]);
  const agent = {};
  const peerKey = JSON.stringify(['group:g1', '*']);
  const otherPeerKey = JSON.stringify(['group:g2', '*']);
  const scope = { profile: 'p1', epoch: 1, edit: true, view: true, recentScope: 'peer', recentWindowMs: 10 * 60_000 };

  // 第 1 轮：群友引用一条无作者旧图（如 G5）
  recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm1', refMsgIdx: 'old-g5', quoteOtherAuthor: true }, [qImg('g5-1'), qImg('g5-2')], '这图里有什么？', scope);

  // 第 2 轮（3 分钟后）：另一个群友直接回复助手纯文字消息，说“精读一下刚才那张图”
  time += 3 * 60_000;
  const turn2 = recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm2', refMsgIdx: 'bot-text-reply' }, [], '用独立视觉精读一下刚才那张图', scope);
  assert.equal(turn2.length, 2);
  assert.deepEqual(turn2.map(f => f.ref.id), ['g5-1', 'g5-2']);
  assert.match(turn2[0].label, /近期引用图片/);

  // 跨群严格隔离
  const crossGroup = recent.candidates(otherPeerKey, agent, 'p1', { msgIdx: 'm3' }, [], '看看刚才那张图', scope);
  assert.equal(crossGroup.length, 0);

  // 冲突引用、卡片、转发绝不借用近期图
  assert.equal(recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm4', refMsgIdx: 'x', quoteConflict: true }, [], '刚才那张图', scope).length, 0);
  assert.equal(recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm5', message_type: 102, raw: { message_type: 102 } }, [], '刚才那张图', scope).length, 0);
  assert.equal(recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm6', message_type: 3, raw: { message_type: 3 } }, [], '刚才那张图', scope).length, 0);

  // 满 10 分钟后过期（不随回看续期）
  time = 1_000 + 10 * 60_000;
  const expired = recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm7' }, [], '刚才那张图', scope);
  assert.equal(expired.length, 0);
});

test('收窄 recentScope、缩短时限或置 0 均立即失效已有共享记录', () => {
  let time = 1_000;
  const recent = createRecentImages(() => time, k => JSON.parse(k)[0]);
  const agent = {};
  const peerKey = JSON.stringify(['group:g1', '*']);
  const peerScope = { profile: 'p1', epoch: 1, edit: true, view: true, recentScope: 'peer', recentWindowMs: 10 * 60_000 };

  recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm1' }, [img('a1')], '发图', peerScope);
  time += 3 * 60_000;
  // 缩短到 2 分钟 -> 已过 3 分钟立即失效
  recent.invalidate('group:g1', agent, 'p1', { ...peerScope, recentWindowMs: 2 * 60_000 });
  assert.equal(recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm2' }, [], '刚才那张图', { ...peerScope, recentWindowMs: 2 * 60_000 }).length, 0);

  // 重新写入后切回 self -> 立即清空共享记录
  recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm3' }, [img('a2')], '发图', peerScope);
  recent.invalidate('group:g1', agent, 'p1', { ...peerScope, recentScope: 'self' });
  assert.equal(recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm4' }, [], '刚才那张图', peerScope).length, 0);

  // recentWindowMs = 0 -> 不记录也不回看
  const offScope = { ...peerScope, recentWindowMs: 0 };
  recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm5' }, [img('a3')], '发图', offScope);
  assert.equal(recent.candidates(peerKey, agent, 'p1', { msgIdx: 'm6' }, [], '刚才那张图', peerScope).length, 0);
});

test('未触发群图索引按 recentScope 与 recentWindowMinutes 控制他人引用恢复与失效', () => {
  let time = 1_000;
  let currentScope = { profile: 'p1', epoch: 1, edit: true, view: true, recentScope: 'peer', recentWindowMs: 10 * 60_000 };
  const idx = createQuoteImageIndex({ now: () => time, scopeFor: () => currentScope });
  const url = 'https://multimedia.nt.qq.com.cn/download?fileid=A&rkey=synthetic';

  idx.remember({
    kind: 'group', groupOpenid: 'g1', senderId: 'alice', msgIdx: 'm1',
    attachments: [{ content_type: 'image/png', url }],
  });

  // 同群另一人引用恢复成功（8 分钟内）
  time += 8 * 60_000;
  const quote = { refKey: 'm1', attachments: [] };
  idx.restore({ kind: 'group', groupOpenid: 'g1', senderId: 'bob', refMsgIdx: 'm1', quoteOtherAuthor: true }, quote);
  assert.equal(quote.attachments.length, 1);
  assert.equal(quote.imageSource, 'original-message');

  // 切回 self 模式后旧地址立即清空，不可恢复
  currentScope = { ...currentScope, recentScope: 'self' };
  const quoteAfterNarrow = { refKey: 'm1', attachments: [] };
  idx.restore({ kind: 'group', groupOpenid: 'g1', senderId: 'alice', refMsgIdx: 'm1' }, quoteAfterNarrow);
  assert.equal(quoteAfterNarrow.attachments.length, 0);

  // 时限置 0 时不缓存
  currentScope = { ...currentScope, recentScope: 'peer', recentWindowMs: 0 };
  idx.remember({
    kind: 'group', groupOpenid: 'g1', senderId: 'alice', msgIdx: 'm2',
    attachments: [{ content_type: 'image/png', url }],
  });
  const quoteOff = { refKey: 'm2', attachments: [] };
  idx.restore({ kind: 'group', groupOpenid: 'g1', senderId: 'bob', refMsgIdx: 'm2' }, quoteOff);
  assert.equal(quoteOff.attachments.length, 0);
});

test('P6.1 冲突的成品引用索引不能猜图，唯一消息 ID 仍可用，排队后按原作用域复核', () => {
  const recent = createRecentImages(() => 1000, () => 'group:g');
  const job = { agent:{}, profileId:'p', epoch:1, prompts:['甲','乙'] };
  const scope = { epoch:1, revision:3, edit:true, view:true, recentScope:'peer' };
  const put = (id,ordinal) => recent.rememberGenerated('k',job,{id},scope,{id,ext_info:{ref_idx:'same'}},ordinal);
  const lookup = message => recent.candidates('k',job.agent,'p',message,[],'刚才那张图',scope);
  const match = (msg,quote={}) => recent.matchGenerated('k',job.agent,'p',msg,{refKey:msg.refMsgIdx,...quote});
  put('a',1);
  const queued={refMsgIdx:'same'};
  assert.ok(match(queued));
  put('b',2);
  assert.deepEqual(lookup(queued),[]);
  assert.deepEqual(lookup({refMsgIdx:'same'}),[]);
  assert.equal(lookup({refMsgIdx:'a'})[0].ref.id,'a');
  assert.equal(lookup({refMsgIdx:'b'})[0].ref.id,'b');
  const collision={refMsgIdx:'b'};
  assert.equal(match(collision,{entry:{senderId:'someone'}}),false);
  assert.deepEqual(lookup(collision),[]);
  const live={refMsgIdx:'a'};
  assert.ok(match(live));
  const [file]=lookup(live);
  recent.invalidate('group:g',job.agent,'p',{...scope,edit:false});
  assert.equal(file.available('edit'),false);
  assert.equal(file.available('view'),true);
  recent.invalidate('group:g',job.agent,'p',{...scope,revision:4});
  assert.equal(file.available('view'),false);
  assert.deepEqual(lookup(live),[]);
  put('a',1);
  assert.deepEqual(lookup(live),[]);
  recent.invalidate('group:g',job.agent,'p',{...scope,epoch:2});
  assert.deepEqual(lookup({refMsgIdx:'a'}),[]);
  put('a',1);
  recent.invalidate('group:g',job.agent,'p2',scope);
  assert.deepEqual(lookup({refMsgIdx:'a'}),[]);
});

test('刚出图后不再依赖口语正则筛选，未过期成品图以 implicit 暴露给主模型直判，过期后自动清空', () => {
  let time = 1000;
  const recent = createRecentImages(() => time, () => 'group:g');
  const job = { agent: {}, profileId: 'p', epoch: 1, prompts: ['原图'] };
  const scope = { epoch: 1, revision: 1, edit: true, view: true, recentScope: 'self' };
  recent.rememberGenerated('k', job, { id: 'gen-1' }, scope, { id: 'msg-1', ext_info: { ref_idx: 'ref-1' } }, 1);

  const editHit = recent.candidates('k', job.agent, 'p', {}, [], '左上换成棉花娃娃版本的你', scope);
  assert.equal(editHit.length, 1);
  assert.equal(editHit[0].ref.id, 'gen-1');
  assert.equal(editHit[0].label, '刚生成的图');
  assert.equal(editHit[0].implicit, true);

  // 普通闲聊同样只暴露 implicit 元数据（不触发字节内联），由主模型判断忽略
  const chatHit = recent.candidates('k', job.agent, 'p', {}, [], '今天第一次艾特要叫我什么', scope);
  assert.equal(chatHit.length, 1);
  assert.equal(chatHit[0].implicit, true);

  // 明确引用成品回执时不是 implicit（允许按策略自动内联看图）
  const quotedHit = recent.candidates('k', job.agent, 'p', { refMsgIdx: 'ref-1' }, [], '看看细节', scope);
  assert.equal(quotedHit.length, 1);
  assert.equal(quotedHit[0].implicit, undefined);

  // 窗口到期后自动清空
  time += 5 * 60_000;
  assert.deepEqual(recent.candidates('k', job.agent, 'p', {}, [], '再改改', scope), []);
});

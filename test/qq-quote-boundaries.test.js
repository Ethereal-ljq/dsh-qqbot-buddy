import assert from 'node:assert/strict';
import test from 'node:test';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { createRecentImages } from '../lib/qq/recent-images.js';
import { replacementFiles } from '../lib/qq/image-references.js';
import { renderQuoteBlock } from '../lib/qq/quote-render.js';
import { boundarySamples, nodeSamples } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

const denied = nodeSamples.filter(s => ['author-conflict', 'preview', 'forward'].includes(s.nodeReason));
const dispatch = event => ({ message: dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(event), 'app').msg,
  state: {}, log: {} });
const noop = async () => {};

for (const sample of [...denied, ...boundarySamples]) {
  test('引用素材边界 · ' + sample.label, async () => {
    const result = await replay(sample);
    assert.equal(result.buddy, sample.target);
    assert.equal(result.slots, Number(sample.target !== '-') + (sample.event.attachments?.length ?? 0));
    assert.deepEqual(result.leaks, []);
    if (sample.target !== '-') return;
    const resolve = createQuoteResolver(sdk);
    if (sample.prior) await resolve(dispatch(sample.prior), noop);
    const ctx = dispatch(sample.event);
    await resolve(ctx, noop);
    assert.equal(ctx.message.refMsgIdx, undefined);
    assert.equal(ctx.message.quoteConflict, true);
    assert.equal(ctx.state.quote?.entry, undefined);
    const files = replacementFiles(ctx);
    assert.ok(files.every(f => f.source === '本条' && f.url === sample.event.attachments[0].url));
    const recent = createRecentImages();
    const agent = {};
    recent.candidates('owner', agent, 'profile', { msgIdx: 'A' }, [{ source: '本条', path: 'fixture' }], '');
    assert.equal(recent.candidates('owner', agent, 'profile', ctx.message, [], '上一张图').length, 0);
    if (sample.label === '引用卡片与直附图' || sample.label === '缓存的原卡片') {
      assert.match(renderQuoteBlock(ctx.state.quote), /卡片文字/);
    }
  });
}

test('引用库条目淘汰后，卡片、记录和与本人缓存矛盾的作者仍不能复用图片', async () => {
  const { createQuoteImageIndex } = await import('../lib/qq/quote-images.js');
  for (const sample of boundarySamples.filter(s => s.prior && s.target === '-' && s.label !== '卡片引用占位与缓存')) {
    const images = createQuoteImageIndex();
    const prior = dispatch(sample.prior).message;
    // 只保留附件缓存，模拟引用库先淘汰原消息。
    images.remember(prior);
    const ctx = dispatch(sample.event);
    await createQuoteResolver(sdk, images)(ctx, noop);
    assert.equal(ctx.state.quote?.attachments?.length || 0, 0, sample.label);
    const recent = createRecentImages();
    const agent = {};
    recent.candidates('owner', agent, 'profile', prior, [{ source: '本条', path: 'fixture' }], '');
    assert.equal(recent.candidates('owner', agent, 'profile', ctx.message, [], '上一张图').length, 0, sample.label);
  }
});

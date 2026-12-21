import assert from 'node:assert/strict';
import test from 'node:test';
import { original, samples, allSamples } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

test('原 20 例和扩展样本可重复分发，不改写输入', async () => {
  assert.equal(original.length, 20);
  assert.equal(new Set(allSamples.map(s => s.label)).size, allSamples.length);
  for (const sample of allSamples) {
    const before = JSON.stringify(sample);
    const result = await replay(sample);
    assert.deepEqual(await replay(sample), result, sample.label);
    assert.ok(before === JSON.stringify(sample), sample.label);
  }
});

for (const sample of samples) {
  test('入站归属与槽位 · ' + sample.label, async () => {
    const r = await replay(sample);
    if (sample.shadow) {
      assert.equal(r.trial, sample.target);
      assert.deepEqual(r.comparison, { current: 0, shadow: 1, same: false });
    } else if (r.comparison) {
      assert.equal(r.comparison.same, true);
      assert.equal(r.trial, sample.target);
    }
    const active = sample.shadow ? '-' : sample.target;
    assert.equal(r.buddy, active);
    assert.equal(r.slots, (sample.event.attachments?.length || 0) + Number(active !== '-'));
    assert.equal(r.sideText, false);
    if (sample.prior) assert.equal(r.prior, sample.prior.group_openid === sample.event.group_openid);
    if (sample.draft) assert.equal(r.expired, false);
  });
}

test('签名与下载地址不进入引用、模型、召回、历史、群流水、入站流水、采样与追踪', async () => {
  const failures = [];
  for (const sample of allSamples) {
    const { leaks } = await replay(sample);
    if (leaks.length) failures.push([sample.label, ...leaks]);
  }
  assert.deepEqual(failures, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAccessLog } from '../lib/qq/access-log.js';

test('accessLog：同一 openid+bot+kind 聚合次数，按时间倒序', () => {
  const log = createAccessLog({ limit: 3 });
  log.push({ botId: 'b1', kind: 'c2c', openid: 'u1', at: 1000, reason: 'not in allowlist' });
  log.push({ botId: 'b1', kind: 'c2c', openid: 'u1', at: 2000, reason: 'again' });
  log.push({ botId: 'b1', kind: 'group', openid: 'g1', at: 3000 });
  const list = log.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].openid, 'g1');
  const u1 = list.find((item) => item.openid === 'u1');
  assert.equal(u1.count, 2);
  assert.equal(u1.at, 2000);
});

test('accessLog：limit 生效，drop 精确删除，空 openid 忽略', () => {
  const log = createAccessLog({ limit: 2 });
  log.push({ openid: '' });
  log.push({ openid: 'a', at: 1 });
  log.push({ openid: 'b', at: 2 });
  log.push({ openid: 'c', at: 3 });
  assert.deepEqual(log.list().map((item) => item.openid), ['c', 'b']);
  log.drop({ openid: 'b' });
  assert.deepEqual(log.list().map((item) => item.openid), ['c']);
  log.clear();
  assert.deepEqual(log.list(), []);
});

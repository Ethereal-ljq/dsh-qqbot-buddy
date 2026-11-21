import test from 'node:test';
import assert from 'node:assert/strict';

import { createLogger } from '../lib/logger.js';

function sink() {
  const calls = [];
  const record = (level) => (...args) => calls.push([level, ...args]);
  return { calls, info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
}

test('logger：按级别过滤，child 跟随 setLevel', () => {
  const base = sink();
  const log = createLogger(base, 't', { level: 'warn' });
  log.debug('d');
  log.info('i');
  log.warn('w');
  log.error('e');
  assert.deepEqual(base.calls.map((item) => item[0]), ['warn', 'error']);

  const child = log.child('c');
  log.setLevel('debug');
  child.info('child-info');
  assert.equal(base.calls.at(-1)[0], 'info');
  assert.match(String(base.calls.at(-1)[1]), /\[t:c\]/);

  log.setLevel('error');
  const beforeWarn = base.calls.length;
  child.warn('hidden');
  assert.equal(base.calls.length, beforeWarn, 'warn 应被 error 级别过滤');
});

test('logger：debug 开关覆盖级别，非法级别忽略', () => {
  const base = sink();
  const log = createLogger(base, 't', { level: 'error' });
  log.setDebug(true);
  log.debug('on');
  assert.equal(base.calls.at(-1)[0], 'debug');
  log.setDebug(false);
  const beforeOff = base.calls.length;
  log.debug('off');
  assert.equal(base.calls.length, beforeOff, '关闭后不应再有新调用');

  assert.equal(log.setLevel('nope'), 'error');
  assert.equal(log.getLevel(), 'error');
});

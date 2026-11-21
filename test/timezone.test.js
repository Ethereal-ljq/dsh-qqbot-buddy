import test from 'node:test';
import assert from 'node:assert/strict';

import {
  setTimezone, localDay, dayBounds, scheduledAt, formatHM, hourOf,
} from '../lib/reports/timezone.js';

test('timezone：Asia/Shanghai 的日期边界、HH:MM 与调度点', () => {
  setTimezone('Asia/Shanghai');
  try {
    assert.equal(localDay(new Date('2026-11-22T16:30:00Z')), '2026-11-23');
    const bounds = dayBounds('2026-11-22');
    assert.equal(bounds.start, Date.parse('2026-11-22T00:00:00+08:00'));
    assert.equal(bounds.end, Date.parse('2026-11-23T00:00:00+08:00'));
    assert.equal(scheduledAt('2026-11-22', '23:30'), Date.parse('2026-11-22T23:30:00+08:00'));
    assert.equal(formatHM(new Date('2026-11-22T15:05:00Z')), '23:05');
    assert.equal(hourOf(new Date('2026-11-22T15:05:00Z')), 23);
  } finally {
    setTimezone('');
  }
});

test('timezone：UTC 与 DST 日（23 小时）', () => {
  setTimezone('UTC');
  try {
    assert.equal(dayBounds('2026-11-22').start, Date.UTC(2026, 10, 22));
    assert.equal(dayBounds('2026-11-22').end, Date.UTC(2026, 10, 23));
  } finally {
    setTimezone('');
  }

  setTimezone('America/New_York');
  try {
    const bounds = dayBounds('2026-03-08');
    assert.equal(bounds.start, Date.parse('2026-03-08T05:00:00Z'));
    assert.equal(bounds.end, Date.parse('2026-03-09T04:00:00Z'));
    assert.equal(bounds.end - bounds.start, 23 * 60 * 60 * 1000);
  } finally {
    setTimezone('');
  }
});

test('timezone：非法时区名抛错，空串回到本地', () => {
  assert.throws(() => setTimezone('Mars/Base'));
  setTimezone('');
  assert.equal(localDay(new Date(2026, 10, 22, 12, 0, 0)), '2026-11-22');
});

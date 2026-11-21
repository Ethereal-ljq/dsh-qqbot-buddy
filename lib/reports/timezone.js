/**
 * reports/timezone —— 报表/调度用的时区换算（无第三方依赖）。
 *
 * 全局只有一个时区（系统设置 timezone），所以用模块级 currentZone：
 * index.js 启动与保存系统设置时调用 setTimezone()，daily/service/relation/sample 都用这里的
 * localDay / dayBounds / epochOf / formatHM / hourOf，避免把 tz 一路透传。
 *
 * 空字符串 = 跟随进程本地时区（与改造前行为一致）。
 */

let currentZone = '';

const formatterCache = new Map();

/** 设置当前时区；重复设置同一值无开销。非法值抛 RangeError（保存时已校验）。 */
export function setTimezone(zone) {
  const next = typeof zone === 'string' ? zone.trim() : '';
  if (next !== '') {
    // 提前校验，避免运行期每条消息都抛
    new Intl.DateTimeFormat('en-CA', { timeZone: next });
  }
  currentZone = next;
  return currentZone;
}

export function getTimezone() {
  return currentZone;
}

function formatterFor(zone) {
  let formatter = formatterCache.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(zone, formatter);
  }
  return formatter;
}

/** date → 时区内的日历分量。无时区时直接用本地 getter（零成本）。 */
export function partsOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (currentZone === '') {
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
    };
  }
  const parts = formatterFor(currentZone).formatToParts(d);
  const pick = (type) => Number((parts.find((item) => item.type === type) || {}).value || 0);
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second'),
  };
}

function pad(value) {
  return String(value).padStart(2, '0');
}

/** 时区内的 YYYY-MM-DD。 */
export function localDay(date = new Date()) {
  const p = partsOf(date);
  return p.year + '-' + pad(p.month) + '-' + pad(p.day);
}

/** 某 UTC 瞬间在该时区的偏移（毫秒，东八区 = +8h）。 */
function offsetMs(instant, zone) {
  const parts = formatterFor(zone).formatToParts(new Date(instant));
  const pick = (type) => Number((parts.find((item) => item.type === type) || {}).value || 0);
  const asUtc = Date.UTC(pick('year'), pick('month') - 1, pick('day'), pick('hour'), pick('minute'), pick('second'));
  return asUtc - instant;
}

/**
 * 时区内的年月日时分 → UTC 毫秒。
 * 迭代两次收敛（处理 DST 切换附近的偏移变化）。
 */
export function epochOf(year, month, day, hour = 0, minute = 0) {
  if (currentZone === '') return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = wall;
  for (let i = 0; i < 3; i += 1) {
    const next = wall - offsetMs(guess, currentZone);
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

/** 某天的 [start, end) 毫秒区间（按时区算）；day 非法时回退今天。 */
export function dayBounds(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  let year;
  let month;
  let date;
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    date = Number(match[3]);
  } else {
    const p = partsOf(new Date());
    year = p.year;
    month = p.month;
    date = p.day;
  }
  const start = epochOf(year, month, date, 0, 0);
  const next = new Date(Date.UTC(year, month - 1, date + 1));
  const end = epochOf(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0);
  return { start, end, day: localDay(new Date(start)) };
}

/** HH:MM（时区内）。 */
export function formatHM(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return '';
  const p = partsOf(d);
  return pad(p.hour) + ':' + pad(p.minute);
}

/** 0–23（时区内的小时）。 */
export function hourOf(date) {
  return partsOf(date).hour;
}

/** 某天 HH:MM 在该时区的 UTC 毫秒；非法返回 null。 */
export function scheduledAt(day, time = '23:30') {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  const tm = /^(\d{1,2}):(\d{2})$/.exec(String(time || ''));
  if (!dm || !tm) return null;
  const hour = Number(tm[1]);
  const minute = Number(tm[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return epochOf(Number(dm[1]), Number(dm[2]), Number(dm[3]), hour, minute);
}

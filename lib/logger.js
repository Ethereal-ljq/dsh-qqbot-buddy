/** 统一日志适配：把 host logger 包成带前缀、带级别过滤的小对象。 */
export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
const RANK = { debug: 10, info: 20, warn: 30, error: 40 };

export function isLogLevel(value) {
  return typeof value === 'string' && LOG_LEVELS.includes(value);
}

export function createLogger(base, tag, options = {}) {
  // 级别与 debug 是共享状态：根 logger 调 setLevel()/setDebug() 后，所有 child() 立即跟随。
  const state = options && typeof options.state === 'object' && options.state !== null
    ? options.state
    : {
      debug: options.debug === true,
      level: isLogLevel(options.level) ? options.level : 'info',
    };
  if (!isLogLevel(state.level)) state.level = 'info';

  const threshold = () => (state.debug === true ? 'debug' : state.level);
  const enabled = (level) => RANK[level] >= RANK[threshold()];

  const emit = (level, args) => {
    if (!enabled(level)) return;
    const sink = base && typeof base[level] === 'function' ? base : console;
    try { sink[level]('[' + tag + ']', ...args); } catch { /* logger 失败不能打挂业务 */ }
  };
  return {
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
    debug: (...args) => emit('debug', args),
    child: (suffix) => createLogger(base, tag + ':' + suffix, { state }),
    /** 热切换 debug（兼容旧开关）：开启时等价于 level=debug；返回切换后的值。 */
    setDebug: (on) => { state.debug = on === true; return state.debug; },
    /** 当前 debug 状态。 */
    isDebug: () => state.debug === true,
    /** 热切换日志级别；非法值忽略并返回当前级别。 */
    setLevel: (next) => {
      if (isLogLevel(next)) state.level = next;
      return state.level;
    },
    /** 当前生效级别（debug 开关打开时显示 debug）。 */
    getLevel: () => threshold(),
  };
}

/** 统一日志适配：把 host logger 包成带前缀、带 debug 开关的小对象。 */
export function createLogger(base, tag, options = {}) {
  // debug 是共享状态：根 logger 调 setDebug() 后，所有 child() 立即跟随。
  const state = options && typeof options.state === 'object' && options.state !== null
    ? options.state
    : { debug: options.debug === true };
  const emit = (level, args) => {
    const sink = base && typeof base[level] === 'function' ? base : console;
    try { sink[level]('[' + tag + ']', ...args); } catch { /* logger 失败不能打挂业务 */ }
  };
  return {
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
    debug: (...args) => { if (state.debug) emit('debug', args); },
    child: (suffix) => createLogger(base, tag + ':' + suffix, { state }),
    /** 热切换 debug（系统设置 → 调试日志）；返回切换后的值。 */
    setDebug: (on) => { state.debug = on === true; return state.debug; },
    /** 当前 debug 状态。 */
    isDebug: () => state.debug === true,
  };
}

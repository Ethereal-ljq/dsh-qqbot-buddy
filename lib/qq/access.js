/** QQ 消息与互动回调共用的私聊、群聊访问策略。 */
export function createAccessPolicy(access) {
  function scopePolicy(mode, allow) {
    if (mode === 'open') return { mode, allow: ['*'] };
    return {
      mode: mode === 'disabled' ? 'disabled' : 'allowlist',
      allow: Array.isArray(allow) ? allow.filter((id) => typeof id === 'string' && id.trim() !== '') : [],
    };
  }
  return {
    c2c: scopePolicy(access?.c2cMode, access?.c2cAllow),
    group: scopePolicy(access?.groupMode, access?.groupAllow),
  };
}

/** 与 SDK 消息中间件一致：白名单匹配精确 ID 或通配符。 */
export function allowsAccess(policy, scope, peerId) {
  if (!peerId || (scope !== 'c2c' && scope !== 'group')) return false;
  const { mode, allow } = policy[scope];
  return mode === 'open' || (mode === 'allowlist' && (allow.includes(peerId) || allow.includes('*')));
}

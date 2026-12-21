// 系统准入是上限。独立名单只收紧当前 Bot 的入口，不代表批准会话或授予工具权限。
import { createAccessPolicy, allowsAccess } from './access.js';
import { withTx } from '../core/db.js';

export const channels = ['c2c', 'group'];
const key = 'qq-access';
const deny = () => ({ mode: 'disabled', allow: [] });
export const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

export function parseRestrictions(input) {
  const out = {};
  for (const kind of channels) {
    const rule = input?.[kind];
    if (!rule || !['inherit','disabled','allowlist'].includes(rule.mode) || !Array.isArray(rule.allow) ||
        rule.allow.length > 500 || !rule.allow.every(validId)) throw new Error('名单格式不正确，每个渠道最多 500 个 OpenID，不支持通配符');
    out[kind] = { mode: rule.mode, allow: [...new Set(rule.allow)] };
  }
  return out;
}

export function botAccess(db, botId, global) {
  const ceiling = createAccessPolicy(global);
  const row = db.prepare(
    'SELECT p.generation,p.revision,p.identity_review,s.value FROM bot_policy_state p LEFT JOIN settings s ON s.bot_id=p.bot_id AND s.key=? WHERE p.bot_id=?'
  ).get(key, botId);
  let rules, invalid = false;
  if (row?.value != null) {
    try {
      const doc = JSON.parse(row.value);
      if (doc.generation !== row.generation) throw new Error('app changed');
      rules = parseRestrictions(doc.rules);
    } catch { invalid = true; }
  }
  const access = {}, effective = {};
  for (const kind of channels) {
    const rule = rules?.[kind];
    let policy = ceiling[kind];
    if (!row || invalid || row.identity_review || rule?.mode === 'disabled') policy = deny();
    else if (rule?.mode === 'allowlist' && policy.mode !== 'disabled') {
      policy = { mode: 'allowlist', allow: rule.allow.filter(id => allowsAccess(ceiling, kind, id)) };
    }
    effective[kind] = policy;
    access[kind+'Mode'] = policy.mode;
    access[kind+'Allow'] = policy.allow;
  }
  return { row, rules, invalid, effective, ceiling, access };
}

// 与原权限修订同一写事务。换绑、旧窗口及在途回合均不能沿用旧名单。
export function saveRestrictions(db, botId, row, rules) {
  if (!row || row.identity_review) throw new Error('请先核对机器人应用身份');
  const value = JSON.stringify({ generation:row.generation, rules:parseRestrictions(rules) });
  const changed = db.prepare('UPDATE bot_policy_state SET revision=revision+1 WHERE bot_id=? AND generation=? AND revision=?')
    .run(botId,row.generation,row.revision);
  if (changed.changes !== 1) throw new Error('机器人设置已变化，请刷新');
  db.prepare('INSERT INTO settings(bot_id,key,value) VALUES(?,?,?) ON CONFLICT(bot_id,key) DO UPDATE SET value=excluded.value')
    .run(botId,key,value);
}

export function allowForBot(db, botId, global, kind, openid) {
  return withTx(db, () => {
    const { row,rules,invalid,ceiling } = botAccess(db,botId,global);
    if (!row || invalid || row.identity_review) throw new Error('请先核对机器人应用身份和名单');
    if (rules?.[kind]?.mode !== 'allowlist') throw new Error('请先在「安全与访问」为这台机器人设置独立白名单');
    if (!allowsAccess(ceiling,kind,openid)) throw new Error('系统上限尚未允许此 OpenID，请先在「安全与访问」核对系统上限');
    const list = rules[kind].allow;
    if (!list.includes(openid)) {
      list.push(openid);
      saveRestrictions(db,botId,row,rules);
    }
    return list.length;
  });
}

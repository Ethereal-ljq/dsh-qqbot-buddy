// 预览与迁移都先检查原始配置，避免把损坏字段回退成可放行的默认值。
import { clearLegacyWorkspaceMarker, normalize } from './schema.js';

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function legacyDocument(raw, scope) {
  try {
    const doc = JSON.parse(raw, (k, v) => {
      if (['__proto__', 'prototype', 'constructor'].includes(k)) throw new Error();
      return v;
    });
    if (!isPlainObject(doc)) return null;
    for (const name of ['access', 'admin', 'tools', 'reply', 'vision', 'workspace', 'daily', 'imagegen',
      'memory', 'members', 'messages', 'kb', 'voice', 'stickers', 'relation']) {
      if (Object.hasOwn(doc, name) && !isPlainObject(doc[name])) return null;
    }
    for (const list of [doc.admin?.openids, doc.access?.groupAllow, doc.access?.c2cAllow, doc.tools?.allow,
      doc.tools?.deny, doc.tools?.skills, doc.tools?.sessionTargets, doc.workspace?.allowedPaths, doc.daily?.peers]) {
      if (list !== undefined && (!Array.isArray(list) || !list.every(x => typeof x === 'string'))) return null;
    }
    const caps = doc.tools?.capabilities;
    if (scope === 'profile') clearLegacyWorkspaceMarker(caps);
    if (caps !== undefined && (!isPlainObject(caps) || !Object.values(caps).every(x => typeof x === 'boolean'))) return null;
    if (normalize(doc, { scopes: [scope] }).warnings.some(w => !w.startsWith('未知设置项'))) return null;
    return doc;
  } catch { return null; }
}

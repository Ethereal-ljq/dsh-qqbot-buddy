// 仅供已登录控制台。预览封签和事务提交复用 permissions.js，不能通过 QQ 调用。
import { all, get, run } from '../../core/db.js';
import { readPolicy } from '../../core/policy-store.js';
import { resolveHygieneSettings } from '../../core/kb/hygiene.js';
import { context } from './conversations.js';
import { badRequest, notFound, HttpError, isPlainObject } from './helpers.js';
import { assertDrained } from './permission-migration.js';

const conflict = () => new HttpError(409, 'data_changed', '资料、目录或会话已变化，请刷新后重新核对');
const eligible = "peer IS NULL AND (scope IS NULL OR scope='bot')";
const resources = {
  knowledge: { table:'kb_docs', shares:'knowledge_shares', key:'doc_id', filter:'1',
    fields:'id,source,title,hash,owner_peer,updated_at,pinned,stale_at,kind' },
  memory: { table:'memories', shares:'memory_shares', key:'memory_id', filter:eligible,
    fields:'id,text,updated_at,archived_at,expires_at,tags,kind' },
};

function destinations(c) {
  return new Map(c.entries().filter(e => e.sources.some(s=>s!=='blocked')).map(entry => {
    const {row} = c.resolve(entry);
    return [row.id, { peer:entry.peer, label:(row.kind==='group'?'群聊 ':'私聊 ')+row.label, kind:row.kind }];
  }));
}

function resource(c,kind,row) {
  const {shares,key} = resources[kind];
  const peers = all(c.db,`SELECT peer FROM ${shares} WHERE bot_id=? AND ${key}=? ORDER BY peer`,c.botId,row.id).map(r=>r.peer);
  const owner = row.owner_peer ? c.ref(row.owner_peer) : null;
  return { id:row.id, kind, owner, version:c.ref('resource',kind,row,peers),
    title:String(kind==='memory'?row.text:row.title||row.source).slice(0,100),
    mode:peers.includes('*')?'public':peers.length?'selected':owner?'private':'pending',
    targets:peers.filter(p=>p!=='*').map(p=>c.ref(p)), archived:!!(row.stale_at||row.archived_at) };
}

function summary(c,deps,snapshot) {
  const {db,botId} = c;
  const count = (table,where='1') => get(db,`SELECT count(*) n FROM ${table} WHERE bot_id=? AND ${where}`,botId).n;
  const settings = deps.config.getSettings(botId);
  const instance = deps.getHost?.()?.runtimeOf?.(botId);
  const perPeer = settings.workspace?.perPeer === true;
  const sessions = all(db,'SELECT peer,cwd FROM sessions WHERE bot_id=?',botId);
  return { mode:snapshot.dataMode, requirePeerCwd:snapshot.requirePeerCwd, perPeer,
    sessions:sessions.length, unverified:sessions.filter(s=>!instance?.peerDirOf || !s.cwd || s.cwd!==instance.peerDirOf(s.peer)).length,
    messages:count('messages'), episodes:count('memory_episodes'), reports:count('daily_reports'),
    unknown:count('daily_reports',"error='UNKNOWN_DELIVERY'"),
    legacyMembers:count('members',"owner_peer=''"), members:count('members',"owner_peer!=''"),
    pendingKnowledge:count('kb_docs',"owner_peer='' AND NOT EXISTS(SELECT 1 FROM knowledge_shares WHERE doc_id=kb_docs.id)"),
    pendingMemory:count('memories',eligible+' AND NOT EXISTS(SELECT 1 FROM memory_shares WHERE memory_id=memories.id)') };
}

function details(c,deps,peer) {
  const {db,botId} = c;
  const settings = deps.config.getEffectiveSettings(botId,peer);
  const messages = deps.config.getSettings(botId).messages;
  const instance = deps.getHost?.()?.runtimeOf?.(botId);
  const row = get(db,'SELECT epoch,cwd FROM sessions WHERE bot_id=? AND peer=?',botId,peer);
  const directory = instance?.peerDirOf?.(peer);
  const current = instance?.sessions?.get(peer)?.cwd ?? row?.cwd;
  const count = table => get(db,`SELECT count(*) n FROM ${table} WHERE bot_id=? AND peer=?`,botId,peer).n;
  const retention = raw => Number(raw)>0 ? Math.floor(Number(raw)) : 14;
  return { id:c.ref(peer), epoch:row?.epoch??null, messages:count('messages'), flow:count('flow_messages'),
    episodes:count('memory_episodes'), reports:count('daily_reports'),
    recording:settings.messages.enabled, extraction:settings.memory.enabled ? settings.memory.autoExtractEvery : 0,
    retainDays:retention(messages.retainDays), flowDays:retention(messages.flowRetainDays),
    scope:settings.workspace.scope, archiveDays:resolveHygieneSettings(settings).archiveTtlDays,
    directory:!current||!directory?'unknown':current===directory?'peer':current===instance.cwd?'shared':'other',
    knowledge:deps.kb?.count?.({botId,peerScope:peer}), members:deps.members?.count?.({botId,peerScope:peer}) };
}

export function dataView(ctx) {
  const bot = ctx.query.get('bot');
  const c = context(ctx.deps,bot);
  const snapshot = readPolicy(c.db,bot);
  if (!snapshot) throw badRequest('请先完成权限切换');
  const targets = destinations(c);
  const id = ctx.query.get('id');
  if (id && !targets.has(id)) throw notFound('找不到该会话');
  const kind = ctx.query.get('kind') || 'knowledge';
  const offset = Number(ctx.query.get('offset') || 0);
  if (!Object.hasOwn(resources,kind) || !Number.isSafeInteger(offset) || offset<0) throw badRequest('资料类型或页码无效');
  const {table,fields,filter} = resources[kind];
  if (ctx.query.has('resource')) {
    const resourceId=Number(ctx.query.get('resource'));
    if (!Number.isSafeInteger(resourceId) || resourceId<1 || id) throw badRequest('资料编号无效');
    const row=get(c.db,`SELECT ${fields} FROM ${table} WHERE bot_id=? AND id=? AND ${filter}`,bot,resourceId);
    if (!row || resource(c,kind,row).version!==ctx.query.get('version')) throw conflict();
    return {botId:bot,kind,id:resourceId,version:ctx.query.get('version'),
      blocks:kind==='memory'?[row.text]:all(c.db,'SELECT text FROM kb_chunks WHERE doc_id=? ORDER BY ord',row.id).map(r=>r.text)};
  }
  // 会话详情只提供自己的统计信息，不连带返回整台机器人的待审核正文。
  if (id) return {botId:bot,revision:snapshot.revision,...summary(c,ctx.deps,snapshot),
    conversation:details(c,ctx.deps,targets.get(id).peer),targets:[],items:[],more:false};
  const rows = all(c.db,`SELECT ${fields} FROM ${table} WHERE bot_id=? AND ${filter} ORDER BY id LIMIT 31 OFFSET ?`,bot,offset);
  return {botId:bot,revision:snapshot.revision, ...summary(c,ctx.deps,snapshot),
    conversation:null,
    targets:[...targets].map(([id,{label,kind}])=>({id,label,kind})),
    items:rows.slice(0,30).map(r=>resource(c,kind,r)),more:rows.length>30};
}

export function prepareData(c,deps,snapshot,change) {
  const {db,botId} = c;
  const {items,requirePeerCwd} = change;
  const switching = snapshot.dataMode==='shared';
  if (Object.keys(change).some(k=>!['type','items','requirePeerCwd'].includes(k)) ||
    typeof requirePeerCwd!=='boolean' || (snapshot.requirePeerCwd&&!requirePeerCwd) ||
    !Array.isArray(items) || items.length>100 || (!switching && !items.length && snapshot.requirePeerCwd===requirePeerCwd))
    throw badRequest('请选择资料分配操作');
  const before = summary(c,deps,snapshot);
  if (requirePeerCwd && !before.perPeer) throw badRequest('请先在系统设置启用每个会话独立工作区');
  const targets = destinations(c);
  const seen = new Set();
  const sources = new Set();
  const confirmations = ['data','history'];
  if (switching) confirmations.push('backup','switch','drained');
  if (switching || snapshot.requirePeerCwd!==requirePeerCwd) confirmations.push('directory');
  const operations = items.map(item=>{
    if (!isPlainObject(item) || Object.keys(item).some(k=>!['kind','id','version','mode','targets'].includes(k)) ||
        !Object.hasOwn(resources,item.kind) || !Number.isSafeInteger(item.id) || item.id<1 ||
        !Array.isArray(item.targets) || item.targets.length>100 || new Set(item.targets).size!==item.targets.length ||
        seen.has(item.kind+item.id)) throw badRequest('资料或目标重复、无效');
    const {kind,id,mode} = item;
    seen.add(kind+id);
    const {table,fields,filter,shares,key} = resources[kind];
    const row = get(db,`SELECT ${fields} FROM ${table} WHERE bot_id=? AND id=? AND ${filter}`,botId,id);
    if (!row) throw notFound('资料不属于该机器人或不能分配');
    const old = resource(c,kind,row);
    if (old.version!==item.version) throw conflict();
    const peers = item.targets.map(ref=>{
      const entry = targets.get(ref);
      if (entry?.kind!=='group' || ref===old.owner) throw badRequest('请指定其他已登记群聊');
      return entry.peer;
    });
    if (mode==='private') {
      if (kind!=='knowledge' || old.owner || peers.length!==1) throw badRequest('仅旧知识可归入单群');
      const source = JSON.stringify([peers[0],row.source]);
      if (sources.has(source) || get(db,'SELECT 1 FROM kb_docs WHERE bot_id=? AND owner_peer=? AND source=?',botId,peers[0],row.source))
        throw new HttpError(409,'source_exists','该群已有同一来源的知识，不会覆盖');
      sources.add(source);
    } else if (mode==='selected' ? !peers.length : !['public','pending'].includes(mode)||peers.length) {
      throw badRequest('共享范围和目标不匹配');
    }
    if (['selected','public'].includes(mode) && !confirmations.includes('publish')) confirmations.push('publish');
    return {old, mode, targets:item.targets, apply() {
      run(db,`DELETE FROM ${shares} WHERE bot_id=? AND ${key}=?`,botId,id);
      if (mode==='private') run(db,'UPDATE kb_docs SET owner_peer=? WHERE bot_id=? AND id=?',peers[0],botId,id);
      else for (const peer of mode==='public'?['*']:peers)
        run(db,`INSERT INTO ${shares}(bot_id,${key},peer) VALUES(?,?,?)`,botId,id,peer);
    }};
  });
  return { report:{before,requirePeerCwd,confirmations,operations:operations.map(({old,mode,targets})=>({old,mode,targets}))},
    commit(receipt) {
      assertDrained(deps,botId);
      for (const op of operations) op.apply();
      run(db,"UPDATE bot_policy_state SET data_mode='strict',require_peer_cwd=?,last_change=? WHERE bot_id=?",Number(requirePeerCwd),receipt,botId);
      deps.config.audit({botId,kind:'permissions.data',detail:JSON.stringify({actor:'console',revision:snapshot.revision,
        switching,requirePeerCwd,confirmations,operations:operations.map(({old,mode,targets})=>({kind:old.kind,id:old.id,from:old.mode,mode,targets}))})});
    }};
}

import { imageUsage, quotaReview, reconcileImage } from '../../core/image-quota.js';
import { localDay } from '../../reports/timezone.js';
import { dataView, prepareData } from './data-scope.js';
// 控制台写入只接受单一操作。预览和事务提交使用同一份解析、校验与影响计算。
import { createHmac, randomBytes } from 'node:crypto';
import { withTx, get, run } from '../../core/db.js';
import { receipts } from '../../core/policy-workers.js';
import { normalizeScope, pickBinding } from '../../core/peer.js';
import { actions, actionLabels, roleLabels, roles, roleCatalog, authorize, principal, initialActions, resolvePolicy,
  within, sharedActions, groupOnly, commandActions } from '../../core/permissions.js';
import { applyPolicy, emptyConversation, readPolicy, validatePolicy, validPeer, validId, writePolicy, check, policyFields } from '../../core/policy-store.js';
import { digest } from '../../qq/permission-migration.js';
import { allowsAccess } from '../../qq/access.js';
import { inspect } from './permission-migration.js';
import { context, members } from './conversations.js';
import { badRequest, notFound, HttpError, isPlainObject } from './helpers.js';

const conflict = () => new HttpError(409,'policy_conflict','版本或影响范围已变化，请刷新后重新预览');
const key = randomBytes(32);
const seal = value => createHmac('sha256',key).update(digest(value)).digest('hex');
const missing = () => notFound('找不到该机器人内的目标');
const allowedKeys = (value, keys) => isPlainObject(value) && Object.keys(value).every(k=>keys.includes(k));
const mask = id => id.length > 5 ? '•••' + id.slice(-4) : '•••';
const presetNames = { public:'公开群', friends:'好友群', internal:'内部群', private:'个人私聊' };

function locate(c, target) {
  if (target.id && target.peer) throw badRequest('只能指定一个会话');
  if (target.id) {
    const item = c.entries().find(x => c.ref(x.peer) === target.id);
    if (!item) throw missing();
    return item.peer;
  }
  if (target.peer && !validPeer(target.peer)) throw badRequest('请使用有效的群或私聊 OpenID');
  return target.peer;
}

function memberId(c, doc, peer, change) {
  if (change.member) {
    const found = members(c,peer).find(p => p.id === change.member)?.value ??
      doc.imageLimits?.find(l=>l.peer===peer && l.sender && c.ref(peer,l.sender)===change.member)?.sender ??
      doc.assignments.find(g => c.ref(peer,g.sender) === change.member && (g.scope === peer || peer.startsWith(g.scope.split(':')[0]+':') && g.scope.endsWith(':*')))?.sender;
    if (change.sender || !found) throw missing();
    return found;
  }
  return change.sender || (peer.startsWith('c2c:') ? peer.slice(4) : '');
}

function overview(ctx) {
  const bot = ctx.query.get('bot');
  const c = context(ctx.deps,bot);
  const row = get(c.db,'SELECT mode,revision FROM bot_policy_state WHERE bot_id=?',bot);
  const info = { botId: bot, mode: row.mode, revision: row.revision,
    workers:receipts(c.db,bot,row.revision,ctx.deps.getRuntime?.()?.policyWorker?.id),actions: actionLabels, roles, roleLabels,
    sharedActions, groupOnly, commands: commandActions, presets: presetNames, policyFields };
  if (row.mode === 'legacy') return info;
  const {doc,generation} = readPolicy(c.db,bot,{ suspended:true });
  const id = ctx.query.get('id');
  const peer = id ? locate(c,{id}) : undefined;
  const resolved = peer && resolvePolicy(doc,peer);
  const refs = new Map();
  const targets=[];
  for (const entry of c.entries()) {
    if (entry.sources.every(x=>x==='blocked')) continue;
    const scope = resolvePolicy(doc,entry.peer);
    if (!peer) targets.push({id:c.ref(entry.peer),kind:scope.kind,label:c.label(entry.peer),note:scope.conversation?.name??''});
    const counts = refs.get(scope.template.id) || {group:0,c2c:0};
    counts[scope.kind]++;
    refs.set(scope.template.id,counts);
  }
  const day=localDay();
  const customRoles=doc.customRoles??[];
  const limits=(doc.imageLimits??[]).filter(l=>l.peer==='*'||l.peer===peer).map(l=>({
    scope:l.sender?'member':l.peer==='*'?'bot':'group',limit:l.limit,
    used:imageUsage(c.db,bot,generation,day,l.peer,l.sender),
    ...(l.sender && {member:c.ref(l.peer,l.sender),label:mask(l.sender)+' #'+c.ref(l.peer,l.sender).slice(0,5)}),
  }));
  return { ...info, targets, customRoles, roles:roleCatalog(doc),
    roleLabels:{...roleLabels,...Object.fromEntries(customRoles.map(r=>[r.id,r.name]))},
    quota:{day,limits,pending:peer?[]:quotaReview(c.db,bot,generation)}, admission: doc.admission, deny: doc.deny, defaultId: doc.defaultId,
    admin: {enabled:doc.admin.enabled,count:doc.admin.openids.length},
    templates: doc.templates.map(t=>({ ...t, counts:refs.get(t.id) ?? {group:0,c2c:0},
      references:doc.bindings.filter(b=>b.policyId===t.id).length })),
    bindings: doc.bindings.filter(b=>b.scope.includes('*')),
    behaviorBindings:ctx.deps.config.listBindings(bot).filter(b=>b.scope.includes('*')).map(({scope,profileId})=>({scope,profileId})),
    ...(peer && { conversation: { ...resolved.conversation, peer:undefined, id, kind:resolved.kind,
      policyId:resolved.template.id, exact:resolved.scope==='qq:'+peer, admission:resolved.admission.code,
      assignments:doc.assignments.filter(g=>g.scope===peer || g.scope===resolved.kind+':*').map(g=>({
        ...g, sender:undefined, scope:g.scope===peer?'conversation':'bot', member:c.ref(peer,g.sender),
        label:mask(g.sender)+' #'+c.ref(peer,g.sender).slice(0,5) })) } }),
  };
}

function mergePatch(target, patch, remove) {
  if (patch === undefined) return;
  check(isPlainObject(patch));
  for (const [key,value] of Object.entries(patch)) {
    check(!Object.hasOwn(Object.prototype,key) && key !== 'prototype');
    if (remove && value === null) delete target[key];
    else target[key] = value;
  }
}

function setBinding(doc, scope, id) {
  const previous = doc.bindings.find(b=>b.scope===scope);
  if (id === null) doc.bindings=doc.bindings.filter(b=>b.scope!==scope);
  else {
    if (!doc.templates.some(t=>t.id===id)) throw missing();
    if (previous) previous.policyId=id;
    else doc.bindings.push({scope,policyId:id,priority:0,createdAt:0});
  }
}

function changes(c, snapshot, src, change) {
  const doc = structuredClone(snapshot.doc);
  const bindings = src.bindings.slice();
  const { type } = change;
  const permissions = new Set(['review']);
  let peer, sender, profile, templateId, batch, summary, settlement;
  const expanded=new Set();
  if (type === 'conversation' || type === 'grant') {
    peer = locate(c,change);
    check(validPeer(peer));
    const existing = doc.conversations.find(item=>item.peer===peer);
    const conv = existing || emptyConversation(peer);
    if (!existing) doc.conversations.push(conv);
    if (type === 'conversation') {
      check(allowedKeys(change,['type','id','peer','name','status','behavior','pauseDaily','actions','profileId','policyId']));
      for (const k of ['name','status','pauseDaily']) if (Object.hasOwn(change,k)) conv[k]=change[k];
      mergePatch(conv.actions,change.actions,true);
      mergePatch(conv.behavior,change.behavior,true);
      if (change.policyId !== undefined) setBinding(doc,'qq:'+peer,change.policyId);
      if (change.profileId !== undefined) {
        const scope='qq:'+peer;
        const i=bindings.findIndex(b=>b.scope===scope);
        if (i>=0) bindings.splice(i,1);
        profile=change.profileId;
        if (profile !== null) {
          if (!src.profiles.some(p=>p.id===profile)) throw missing();
          bindings.push({scope,profileId:profile,priority:0,createdAt:0});
        }
        permissions.add('behavior');
      }
    } else {
      check(allowedKeys(change,['type','id','peer','sender','member','scope','roles','deny','blocked','expires','remove']));
      check(['conversation','bot'].includes(change.scope),'请选择身份范围');
      sender=memberId(c,doc,peer,change);
      check(validId(sender) && (!peer.startsWith('c2c:') || peer === 'c2c:'+sender),'身份与场景不匹配');
      const scope=change.scope==='bot' ? peer.split(':')[0]+':*' : peer;
      if (change.scope==='bot') permissions.add('bot');
      const previous=doc.assignments.find(g=>g.scope===scope && g.sender===sender);
      doc.assignments=doc.assignments.filter(g=>g!==previous);
      if (change.remove===true) check(previous,'授权不存在');
      else {
        check(change.expires===0 || change.expires>Date.now(),'到期时间应晚于当前时间');
        doc.assignments.push({scope,sender,roles:change.roles,deny:change.deny,blocked:change.blocked,expires:change.expires});
      }
    }
  } else if (type==='role') {
    check(allowedKeys(change,['type','roleId','name','allow','deny','remove']));
    const list=doc.customRoles??=[];
    const old=list.find(r=>r.id===change.roleId);
    if (change.roleId!==undefined && !old) throw missing();
    const id=old?.id??'role_'+digest([snapshot.generation,snapshot.revision,change.name]).slice(0,24);
    const next=change.remove===true ? null : {id,name:change.name,allow:change.allow,deny:change.deny};
    const holders=doc.assignments.filter(g=>g.roles.includes(id));
    if (!next) check(old && !holders.length,'请先撤销使用该角色的成员授权');
    for (const t of [...doc.templates,...doc.conversations]) {
      for (const [a,rule] of Object.entries(t.actions)) if (Array.isArray(rule)&&rule.includes(id)) {
        check(Array.isArray(next?.allow)&&next.allow.includes(a),'请先移除引用该角色的动作规则 '+a);
      }
    }
    if (old) list.splice(list.indexOf(old),1);
    if (next) list.push(next);
    summary={type,id,before:old??null,after:next,holders:holders.length};
    for (const a of old?.deny??[]) if (!Array.isArray(next?.deny)||!next.deny.includes(a)) expanded.add(a);
    permissions.add('bot');
    permissions.add('role');
  } else if (type==='batch') {
    check(allowedKeys(change,['type','ids','status','actions','pauseDaily','policyId']) &&
      Array.isArray(change.ids) && change.ids.length>0 && change.ids.length<=100 &&
      new Set(change.ids).size===change.ids.length && (change.status!==undefined ||
      change.pauseDaily!==undefined || change.policyId!==undefined || Object.keys(change.actions??{}).length),
      '请选择 1 至 100 个不同会话以及需要调整的字段');
    if (change.actions!==undefined) check(allowedKeys(change.actions,actions),'批量动作无效');
    const targets=new Map(c.entries().filter(e=>e.sources.some(s=>s!=='blocked')).map(e=>[c.ref(e.peer),e.peer]));
    batch=change.ids.map(id=>{
      const target=targets.get(id);
      if (!target) throw missing();
      let item=doc.conversations.find(v=>v.peer===target);
      if (!item) { item=emptyConversation(target); doc.conversations.push(item); }
      if (change.status!==undefined) item.status=change.status;
      if (change.pauseDaily!==undefined) {
        check(target.startsWith('group:'),'暂停日报仅适用于群聊');
        item.pauseDaily=change.pauseDaily;
      }
      if (change.policyId!==undefined) setBinding(doc,'qq:'+target,change.policyId);
      mergePatch(item.actions,change.actions,true);
      return target;
    });
    summary={type,ids:change.ids,status:change.status,pauseDaily:change.pauseDaily,policyId:change.policyId};
    permissions.add('batch');
  } else if (type==='quota') {
    check(allowedKeys(change,['type','id','peer','sender','member','scope','limit']) &&
      ['bot','group','member'].includes(change.scope),'绘图额度范围无效');
    const global=change.scope==='bot';
    if (global) {
      check(!change.id&&!change.peer);
      permissions.add('bot');
    } else {
      peer=locate(c,change);
      check(validPeer(peer) && (change.scope==='member'||peer.startsWith('group:')));
    }
    const key=peer??'*';
    if (change.scope==='member') {
      sender=memberId(c,doc,peer,change);
      check(validId(sender));
    } else check(!change.member&&!change.sender);
    const limits=doc.imageLimits??=[];
    const old=limits.find(l=>l.peer===key&&l.sender===(sender??''));
    if (old) limits.splice(limits.indexOf(old),1);
    if (change.limit===null) check(old,'没有可移除的额度上限');
    else limits.push({peer:key,sender:sender??'',limit:change.limit});
    if (old && (change.limit===null || change.limit>old.limit)) permissions.add('expand');
    summary={type,scope:change.scope,before:old?.limit??null,after:change.limit,
      target:sender?mask(sender)+' #'+c.ref(peer,sender).slice(0,5):peer?c.ref(peer):'bot'};
    permissions.add('paid');
    permissions.add('quota');
  } else if (type==='settle') {
    check(allowedKeys(change,['type','operation','ordinal','result']) && ['charged','released'].includes(change.result));
    settlement=quotaReview(c.db,c.botId,snapshot.generation).find(r=>r.operation===change.operation&&r.ordinal===change.ordinal);
    check(settlement && (settlement.status!=='reserved'||change.result==='released'),'找不到可核对的记录');
    summary={type,...settlement,result:change.result};
    permissions.add('settle');
  } else if (type==='bot') {
    check(allowedKeys(change,['type','admission','deny','admin','defaultId']));
    if (change.admission!==undefined) {
      check(allowedKeys(change.admission,['group','c2c']));
      Object.assign(doc.admission,change.admission);
    }
    for (const k of ['deny','defaultId','admin']) if (Object.hasOwn(change,k)) doc[k]=change[k];
    permissions.add('bot');
  } else if (type==='binding') {
    check(allowedKeys(change,['type','scope','policyId','profileId']) && typeof change.scope==='string' && normalizeScope(change.scope)===change.scope &&
      change.scope.includes('*') && !change.scope.includes('channel'));
    if (change.policyId!==undefined) setBinding(doc,change.scope,change.policyId);
    if (change.profileId!==undefined) {
      profile=change.profileId;
      const i=bindings.findIndex(b=>b.scope===change.scope);
      if(i>=0) bindings.splice(i,1);
      if(profile!==null) {
        if (!src.profiles.some(p=>p.id===profile)) throw missing();
        bindings.push({scope:change.scope,profileId:profile,priority:0,createdAt:0});
      }
      permissions.add('behavior');
    }
    permissions.add('shared');
  } else if (type==='template') {
    check(allowedKeys(change,['type','templateId','copy','preset','name','actions','locked','values','remove','replacement','id','peer']));
    let target=doc.templates.find(t=>t.id===change.templateId);
    if (change.templateId && !target) throw missing();
    if (change.remove===true) {
      check(target && !change.copy && !change.preset);
      if (doc.defaultId===target.id || doc.bindings.some(b=>b.policyId===target.id)) {
        check(change.replacement && change.replacement!==target.id,'模板仍有引用，请指定替代模板');
        for (const b of doc.bindings) if (b.policyId===target.id) b.policyId=change.replacement;
        if (doc.defaultId===target.id) doc.defaultId=change.replacement;
      }
      doc.templates=doc.templates.filter(t=>t!==target);
    } else {
      if (change.preset || change.copy) {
        check(!change.templateId && !(change.preset && change.copy));
        const original=doc.templates.find(t=>t.id===change.copy);
        if (change.copy && !original) throw missing();
        if (!original) check(Object.hasOwn(presetNames,change.preset));
        target=original ? structuredClone(original) : { name:presetNames[change.preset],
          kind:change.preset==='private'?'c2c':'group', actions:initialActions(change.preset), locked:[], compatible:false,
          values:src.seedValues };
        target.id='pt_'+digest([c.botId,snapshot.revision,change]).slice(0,24);
        doc.templates.push(target);
        peer=locate(c,change);
        if (peer) setBinding(doc,'qq:'+peer,target.id);
      }
      check(target,'请选择模板');
      if (change.name!==undefined) target.name=change.name;
      if (change.locked!==undefined) target.locked=change.locked;
      mergePatch(target.actions,change.actions,false);
      mergePatch(target.values,change.values,false);
    }
    templateId=target.id;
    permissions.add('shared');
  } else throw badRequest('未登记的变更类型');
  validatePolicy(doc,c.botId,snapshot.generation);
  for (const target of batch??(peer && type==='conversation'?[peer]:[])) {
    const s=resolvePolicy(doc,target);
    if (batch && s.kind==='c2c') check(!Object.keys(change.actions??{}).some(a=>groupOnly.includes(a)),
      '所选私聊不支持群专用动作');
    const overrides=batch && change.policyId!==undefined ? s.conversation.actions : change.actions;
    for(const [k,v] of Object.entries(overrides??{})) if (v!==null && s.template.locked.includes(k))
      check(within(s.template.actions[k],v),'不能放宽锁定动作 '+k);
  }
  return { doc:Object.freeze(doc),bindings,permissions,peer,sender,profile,templateId,change,batch,summary,expanded,settlement };
}

function describe(doc,peer,sender) {
  const scope=resolvePolicy(doc,peer);
  const subject=principal(scope,sender);
  return Object.fromEntries(actions.map(action=>{
    const d=authorize(scope,action,sharedActions.includes(action)?{task:action}:{subject});
    return [action,{allowed:d.allowed,source:d.source,code:d.code,role:d.role}];
  }));
}

function impact(c,src,snapshot,draft) {
  const {doc,peer,sender,bindings,permissions,change}=draft;
  const known=new Set([...src.peers,...doc.conversations.map(c=>c.peer),...(peer?[peer]:[])]);
  const selected=draft.batch && new Set(draft.batch);
  const before=snapshot.doc;
  const diff={group:0,c2c:0,future:[],direct:0,inherited:0,overridden:0};
  const scopes=new Set(draft.expanded);
  const examples=[];
  const valuesChanged=new Map();
  const changedRules=new Map();
  const profileIndex=list=>{
    const map=new Map(list.map(b=>[b.scope,b]));
    return p=>['qq:'+p,'qq:'+p.split(':')[0]+':*','qq:*','*'].map(k=>map.get(k)).find(Boolean)?.profileId??src.defaultId;
  };
  const original=profileIndex(src.bindings),proposed=profileIndex(bindings);
  let ordinary='ordinary';
  const assigned=new Set([...before.assignments,...doc.assignments].map(g=>g.sender)
    .concat(before.admin.openids,doc.admin.openids));
  while(assigned.has(ordinary)) ordinary+='_';
  const samples=['group','c2c'].map(kind=>{
    let p=kind+':'+ordinary;
    while(known.has(p)) p+='_';
    return p;
  });
  const profiles=new Map(src.profiles.map(p=>[p.id,p]));
  function effects(scope, list) {
    const selected=pickBinding(list,scope.peer)?.binding.profileId ?? src.defaultId;
    const settings=applyPolicy(profiles.get(selected).settings,{doc:scope.doc},scope.peer);
    const {reply,daily,messages,imagegen,memory,kb,members,relation}=settings;
    return {profileId:selected,template:scope.template.name,admission:scope.admission.code,reply:reply.enabled?reply.mode:'paused',
      recording:messages.enabled,flow:messages.captureFlow,daily:daily.enabled,time:daily.time,delivery:daily.delivery,
      relation:relation.enabled,images:imagegen.source,memory:memory.enabled,kb:kb.enabled,members:members.enabled};
  }
  for (const p of [...known,...samples]) {
    if (selected && !selected.has(p)) continue;
    if (peer && !permissions.has('bot') && peer!==p) continue;
    const a=resolvePolicy(before,p),b=resolvePolicy(doc,p);
    const future=!known.has(p);
    if (sender && p.split(':')[0]!==peer.split(':')[0]) continue;
    const profileChanged=original(p)!==proposed(p);
    const different=!!selected || profileChanged || a.template.id!==b.template.id || a.admission.code!==b.admission.code ||
      draft.templateId===a.template.id || p===peer || permissions.has('bot') ||
      (a.scope!==b.scope);
    if (!different) continue;
    if (future) diff.future.push(b.kind);
    else {
      diff[b.kind]++;
      if (b.scope==='qq:'+p) diff.direct++; else diff.inherited++;
      if (Object.keys(b.conversation?.actions??{}).length) diff.overridden++;
    }
    if (selected || examples.length<8) examples.push({ id:future ? null : c.ref(p),kind:b.kind,future,
      system:allowsAccess(src.access,b.kind,p.split(':')[1]),before:effects(a,src.bindings),after:effects(b,bindings) });
    const pair=a.template.id+':'+b.template.id;
    if (!valuesChanged.has(pair)) valuesChanged.set(pair,digest(a.template.values)!==digest(b.template.values));
    for (const action of actions) {
      if (b.kind==='c2c' && groupOnly.includes(action)) continue;
      const old=a.conversation?.actions[action]??a.template.actions[action];
      const next=b.conversation?.actions[action]??b.template.actions[action];
      if (!within(old,next) || !within(next,old) || a.template.locked.includes(action)!==b.template.locked.includes(action)) {
        const key=JSON.stringify([action,old,next]);
        if (!changedRules.has(key)) changedRules.set(key,{action,before:old,after:next,locked:b.template.locked.includes(action)});
      }
      if (!within(old,next) || (a.template.locked.includes(action) && !b.template.locked.includes(action)) ||
          (!a.admission.allowed && b.admission.allowed) || (before.deny.includes(action) && !doc.deny.includes(action)) ||
          (change.admin && Array.isArray(next) && next.includes('legacy')) || profileChanged ||
          valuesChanged.get(pair)) scopes.add(action);
    }
  }
  if (sender) {
    const scope=resolvePolicy(doc,peer);
    const old=describe(before,peer,sender),next=describe(doc,peer,sender);
    for (const action of actions) if (!old[action].allowed && next[action].allowed) scopes.add(action);
    if (change.scope==='bot') {
      const previous=before.assignments.find(g=>g.scope===scope.kind+':*' && g.sender===sender);
      for(const r of change.roles??[]) for(const action of roleCatalog(doc)[r]) scopes.add(action);
      for(const action of previous?.deny??[]) scopes.add(action);
      for(const r of before.customRoles??[]) if (previous?.roles.includes(r.id))
        for(const action of r.deny) scopes.add(action);
      if(previous?.blocked||previous?.roles.includes('restricted')) for(const action of actions) scopes.add(action);
    }
  }
  if (scopes.size) permissions.add('expand');
  if ([...scopes].some(a=>['image.generate','image.edit','voice.send'].includes(a))) permissions.add('paid');
  if ([...scopes].some(a=>/^(file|workspace|shell)\./.test(a))) permissions.add('files');
  if (scopes.has('session.forward')) permissions.add('forward');
  if ([...scopes].some(a=>/^(member|knowledge|memory|history)\./.test(a))) permissions.add('data');
  const sample=peer??draft.batch?.[0]??[...known,...samples].find(p=>resolvePolicy(doc,p).template.id===draft.templateId)??samples[0];
  const people=[['ordinary',sample.startsWith('c2c:')?sample.slice(4):ordinary]];
  if (sender) people.unshift(['selected',sender]);
  if (before.admin.openids.length && sample.startsWith('group:')) people.push(['legacy',before.admin.openids[0]]);
  const differences=[];
  for (const [person,id] of people) {
    const old=describe(before,sample,id), next=describe(doc,sample,id);
    for (const action of actions) if (old[action].allowed!==next[action].allowed || old[action].role!==next[action].role)
      differences.push({person,action,before:old[action],after:next[action]});
  }
  return { diff,examples,differences,summary:draft.summary,rules:[...changedRules.values()].slice(0,80),
    confirmations:[...permissions],templateId:draft.templateId };
}

function processChange(ctx,apply) {
  const body=ctx.body;
  if (!allowedKeys(body,apply ? ['bot','revision','change','preview','confirmations'] : ['bot','revision','change']) ||
    !validId(body.bot) || !Number.isSafeInteger(body.revision) || !isPlainObject(body.change)) throw badRequest('需要机器人、修订号和操作');
  const {bot,change,revision}=body;
  const {db,config}=ctx.deps;
  const row=get(db,'SELECT mode,revision,last_change FROM bot_policy_state WHERE bot_id=?',bot);
  if (!row) throw missing();
  if (row.mode!=='active') throw new HttpError(409,'policy_inactive','需要先完成本机器人的权限切换');
  const receipt=apply && typeof body.preview==='string' && digest([bot,revision,change,body.preview,body.confirmations]);
  if (receipt && digest([receipt,row.revision])===row.last_change)
    return {botId:bot,revision:row.revision,applied:true,repeated:true};
  if (revision!==row.revision) throw conflict();
  const c=context(ctx.deps,bot);
  const snapshot=readPolicy(db,bot);
  const src=inspect(ctx.deps,bot);
  if (src.view.issues.length) throw conflict();
  const data=change.type==='dataScope' && prepareData(c,ctx.deps,snapshot,change);
  const draft=data ? null : changes(c,snapshot,src,change);
  const report=data ? data.report : impact(c,src,snapshot,draft);
  const preview=seal([bot,revision,src.source,change,report]);
  if (!apply) return {botId:bot,revision,preview,...report};
  if (preview!==body.preview) throw conflict();
  if (!Array.isArray(body.confirmations) || report.confirmations.length!==body.confirmations.length ||
      !report.confirmations.every(k=>body.confirmations.includes(k))) throw badRequest('需要逐项确认影响');
  if (data) {
    data.commit(digest([receipt,revision+1]));
    return {botId:bot,revision:readPolicy(db,bot).revision,applied:true};
  }
  if (draft.settlement) reconcileImage(db,bot,snapshot.generation,draft.settlement,change.result);
  if (draft.profile!==undefined) {
    const scope=change.type==='binding'?change.scope:'qq:'+draft.peer;
    if (draft.profile===null) run(db,'DELETE FROM bindings WHERE bot_id=? AND scope=?',bot,scope);
    else run(db,`INSERT INTO bindings(bot_id,scope,profile_id,priority,created_at) VALUES(?,?,?,0,?)
      ON CONFLICT(bot_id,scope) DO UPDATE SET profile_id=excluded.profile_id`,bot,scope,draft.profile,Date.now());
  }
  // 绑定也会递增修订号。只在最终快照未被其他操作更改时才可重放回执。
  const committedRevision=get(db,'SELECT revision FROM bot_policy_state WHERE bot_id=?',bot).revision+1;
  writePolicy(db,draft.doc,'active',digest([receipt,committedRevision]));
  const next=readPolicy(db,bot).revision;
  const target=draft.peer?c.ref(draft.peer):draft.templateId??draft.summary?.id;
  config.audit({botId:bot,kind:'permissions.change',detail:JSON.stringify({actor:'console',session:seal(ctx.sid??'').slice(0,12),
    revision,next,target,operation:change.type,outcome:'applied',scope:report.diff,confirmations:report.confirmations,
    ...(draft.sender&&{member:c.ref(draft.peer,draft.sender)}),
    ...(draft.batch&&{targets:change.ids.map(id=>id.slice(0,10))}),
    ...(draft.settlement&&{operationId:change.operation,ordinal:change.ordinal,day:draft.settlement.day,
      before:draft.settlement.status,result:change.result}),
    ...(change.type==='quota'&&{before:draft.summary.before,after:change.limit,level:change.scope}),
  })});
  return {botId:bot,revision:next,applied:true};
}

function handler(action) {
  return ctx=>{
    const db=ctx.deps.db;
    try {
      if (action==='apply') {
        const result=withTx(db,()=>processChange(ctx,true));
        if (!result.repeated) {
          try {
            const runtime=ctx.deps.getRuntime?.();
            if (runtime?.policyWorker) runtime.policyWorker.refresh();
            else {
              runtime?.invalidateSkills?.();
              ctx.deps.getHost?.()?.runtimeOf?.(result.botId)?.refreshSessionModels?.();
            }
          } catch { result.reloadPending=true; }
        }
        result.workers=receipts(db,result.botId,result.revision,ctx.deps.getRuntime?.()?.policyWorker?.id);
        if(result.workers.some(w=>w.status!=='loaded')) result.reloadPending=true;
        return result;
      }
      db.exec('SAVEPOINT permission_preview');
      try { return action==='data'?dataView(ctx):action==='overview'?overview(ctx):processChange(ctx,false); }
      finally { db.exec('RELEASE permission_preview'); }
    } catch(err) {
      if (err.code==='invalid_policy') throw badRequest(err.message);
      throw err;
    }
  };
}

export const routes = [
  {method:'GET',path:'/api/permissions/data',handler:handler('data')},
  ...['policies','roles'].map(name=>({method:'GET',path:'/api/permissions/'+name,handler:handler('overview')})),
  ...['preview','apply'].map(name=>({method:'POST',path:'/api/permissions/changes/'+name,handler:handler(name)})),
];

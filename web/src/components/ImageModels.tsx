import { useEffect, useState } from 'react';
import { api, toApiError } from '../api/client';
import type { Profile, SchemaItem } from '../api/types';
import { getPath } from '../lib/objects';
import { ProfileReferences } from './BotReferences';
import { ConfirmDialog } from './ConfirmDialog';
import { WidgetInput } from './SchemaForm';

const basic = ['baseUrl', 'apiKey', 'model'];
const advanced = ['size', 'quality', 'maxImages', 'responseFormat'];
const TOGGLE_NOTICE_KEY = 'qqbot.imagegen.toggleNoticeDismissed';
const NATIVE_IMAGE_TOOLS = [
  'qqbot_send_image_card',
  'qqbot_generate_image',
  'qqbot_edit_image',
  'qqbot_find_inspiration',
  'qqbot_get_avatar',
];

function isToggleNoticeDismissed(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(TOGGLE_NOTICE_KEY) === '1';
  } catch {
    return false;
  }
}

function dismissToggleNotice() {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(TOGGLE_NOTICE_KEY, '1');
  } catch { /* ignore */ }
}

export function ImageModels({ profile, botName, items, dirty, disabled, change, onToggleNative, onUnblockTools }: {
  profile: Profile; botName?: string; items: SchemaItem[]; dirty: Record<string, unknown>; disabled: boolean;
  change: (patch: Record<string, unknown>) => void;
  onToggleNative?: (enable: boolean, tools: string[]) => Promise<void> | void;
  onUnblockTools?: (tools: string[]) => Promise<void> | void;
}) {
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<{ models: string[]; recommended: string[] } | null>(null);
  const [discoverError, setDiscoverError] = useState('');
  const [unblocking, setUnblocking] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [pendingToggle, setPendingToggle] = useState<boolean | null>(null);
  const [dontAskAgain, setDontAskAgain] = useState(false);

  const read = (key: string, fallback?: unknown) => dirty[key] ?? getPath(profile.data, key, fallback);
  const baseUrlValue = String(read('imagegen.baseUrl', '') ?? '').trim();
  const apiKeyValue = String(read('imagegen.apiKey', '') ?? '');
  const modelValue = String(read('imagegen.model', '') ?? '');

  useEffect(() => {
    setDiscovered(null);
    setDiscoverError('');
  }, [profile.id, baseUrlValue]);

  const discover = async () => {
    setDiscovering(true);
    setDiscoverError('');
    try {
      const res = await api.discoverImageModels({
        profileId: profile.id,
        baseUrl: baseUrlValue,
        ...(apiKeyValue && apiKeyValue !== '********' ? { apiKey: apiKeyValue } : {}),
      });
      setDiscovered({ models: res.models ?? [], recommended: res.recommended ?? [] });
      if (!res.models?.length) setDiscoverError('接口返回了空模型列表，请手动填写模型 ID。');
    } catch (err) {
      setDiscovered(null);
      setDiscoverError(toApiError(err).message);
    } finally {
      setDiscovering(false);
    }
  };

  const native = read('imagegen.source', 'external') === 'native';
  const pendingEdits = native && !!onToggleNative && Object.keys(dirty).some(key =>
    key.startsWith('imagegen.') || key === 'tools.capabilities.imagegen' || key === 'tools.capabilities.image_edit');
  const sheet = read('imagegen.referenceSheet', false) === true;
  const size = String(read('imagegen.size', 'auto'));
  const quality = String(read('imagegen.quality', 'auto'));
  const details = [String(read('imagegen.model', '') || '所选模型').trim(),
    size === 'auto' ? '默认尺寸' : size.replace('x', ' × '), quality === 'auto' ? '' : quality].filter(Boolean).join(' · ');
  const canGenerate = Boolean(read('tools.capabilities.imagegen', false));
  const canEdit = Boolean(read('tools.capabilities.image_edit', getPath(profile.data, 'tools.capabilities.imagegen', false)));
  const setFlag = (key: string, enabled: boolean) => change({
    'tools.capabilities.imagegen': canGenerate, 'tools.capabilities.image_edit': canEdit,
    ['tools.capabilities.' + key]: enabled,
  });
  const input = (name: string) => {
    const key = 'imagegen.' + name;
    const item = items.find(field => field.key === key);
    if (!item) return null;
    const id = 'image-' + name;
    const value = read(key, item.default);
    const stored = value === '********';
    if (name === 'model') {
      const recommendedSet = new Set(discovered?.recommended ?? []);
      const otherModels = (discovered?.models ?? []).filter(m => !recommendedSet.has(m));
      const matched = discovered?.models.includes(modelValue) ? modelValue : '';
      return <div key={key} className="image-setting">
        <div><label htmlFor={id}>{item.label}</label><p>{item.help}</p></div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input className="input" type="text" id={id} value={modelValue} disabled={disabled}
              placeholder="例如 gpt-image-1，或点右侧获取模型" style={{ flex: 1, minWidth: 0 }}
              onChange={e => change({ [key]: e.target.value })} />
            <button type="button" className="btn btn-ghost btn-sm" disabled={disabled || discovering || !baseUrlValue}
              onClick={() => void discover()}>
              {discovering ? '获取中…' : '获取模型'}
            </button>
          </div>
          {discovered && discovered.models.length > 0 && (
            <select className="input" aria-label="从接口发现的生图模型中选择" value={matched} disabled={disabled}
              onChange={e => { if (e.target.value) change({ [key]: e.target.value }); }}>
              <option value="">从已发现的 {discovered.models.length} 个模型中选择…</option>
              {discovered.recommended.length > 0 && (
                <optgroup label="推荐生图模型">
                  {discovered.recommended.map(m => <option key={m} value={m}>{m}</option>)}
                </optgroup>
              )}
              {otherModels.length > 0 && (
                <optgroup label={discovered.recommended.length > 0 ? '其他可用模型' : '全部模型'}>
                  {otherModels.map(m => <option key={m} value={m}>{m}</option>)}
                </optgroup>
              )}
            </select>
          )}
          {discoverError && <p className="field-error" style={{ margin: 0 }}>{discoverError}</p>}
        </div>
      </div>;
    }
    return <div key={key} className="image-setting">
      <div><label htmlFor={id}>{item.label}</label><p>{item.help}</p></div>
      {name === 'apiKey' ?
        <input className="input" type="password" autoComplete="new-password" id={id} value={stored ? '' : String(value ?? '')}
          placeholder={stored ? '已保存，留空保持不变' : '输入 API 密钥'} disabled={disabled}
          onChange={e => change({ [key]: e.target.value })} /> :
        <WidgetInput id={id} item={item} widget={name === 'maxImages' ? 'number' : (advanced.includes(name) || name === 'postComment') ? 'select' : 'text'}
          value={value} disabled={disabled} onChange={v => change({ [key]: v })} />}
    </div>;
  };
  const allowed = (name: string) => {
    const allow = read('tools.allow') as string[] | undefined;
    const deny = read('tools.deny') as string[] | undefined;
    return !deny?.includes(name) && (read('tools.mode') === 'deny' || !allow?.length || allow.includes(name));
  };
  // 其他分区的草稿不会随绘图设置保存。这里只提示已保存的配置档限制，实时权限由网关复核。
  const continuationNotice = () => {
    if (read('imagegen.postComment', 'off') === 'off') return '';
    const setting = (key: string) => getPath(profile.data, key);
    if (setting('vision.recentWindowMinutes') === 0) return '近期图片回看已关闭，群聊和私聊都会跳过续答。';
    if (setting('vision.mode') === 'dedicated') return '当前使用独立视觉模型，群聊和私聊都会跳过续答。';
    if (setting('vision.inlineImages') === false || setting('vision.inlineMaxImages') === 0)
      return '当前配置档不允许图片直接进入上下文，群聊和私聊都会跳过续答。';
    const allow = setting('tools.allow');
    const explicit = setting('tools.mode') !== 'deny' && Array.isArray(allow) && allow.includes('qqbot_describe_image');
    if (!allowed('qqbot_describe_image') || (!explicit && setting('tools.capabilities.vision') === false))
      return '当前配置档未放行识图，群聊和私聊都会跳过续答。';
    if (setting('vision.recentScope') !== 'peer')
      return '当前仅允许本人回看，群聊会跳过续答。私聊仍可按条件续答。';
    return '';
  };
  const notice = continuationNotice();
  const requiredTools = (canGenerate || canEdit) ? [
    'qqbot_send_file',
    'qqbot_send_image_card',
    ...(canGenerate ? ['qqbot_generate_image', 'qqbot_find_inspiration'] : []),
    ...(canEdit ? ['qqbot_edit_image', 'qqbot_get_avatar'] : []),
  ] : [];
  const blockedTools = requiredTools.filter(name => !allowed(name));
  const unblock = async () => {
    if (!onUnblockTools || !blockedTools.length) return;
    setUnblocking(true);
    try { await onUnblockTools(blockedTools); } finally { setUnblocking(false); }
  };

  const toolsForToggle = (enable: boolean): string[] => {
    if (!enable) return [...NATIVE_IMAGE_TOOLS];
    const willGen = (!canGenerate && !canEdit) ? true : canGenerate;
    const willEdit = (!canGenerate && !canEdit) ? true : canEdit;
    return [
      'qqbot_send_file',
      'qqbot_send_image_card',
      ...(willGen ? ['qqbot_generate_image', 'qqbot_find_inspiration'] : []),
      ...(willEdit ? ['qqbot_edit_image', 'qqbot_get_avatar'] : []),
    ];
  };

  const executeToggle = async (enable: boolean) => {
    const affected = toolsForToggle(enable);
    if (!onToggleNative) {
      change({
        'imagegen.source': enable ? 'native' : 'external',
        ...(enable && !canGenerate && !canEdit ? { 'tools.capabilities.imagegen': true, 'tools.capabilities.image_edit': true } : {}),
        ...(!enable ? { 'tools.capabilities.imagegen': false, 'tools.capabilities.image_edit': false } : {}),
      });
      return;
    }
    setToggling(true);
    try {
      await onToggleNative(enable, affected);
    } finally {
      setToggling(false);
    }
  };

  const requestToggle = (nextEnable: boolean) => {
    if (disabled || toggling || nextEnable === native) return;
    if (!pendingEdits && isToggleNoticeDismissed()) {
      void executeToggle(nextEnable);
      return;
    }
    setDontAskAgain(false);
    setPendingToggle(nextEnable);
  };

  const confirmToggle = () => {
    if (pendingToggle === null) return;
    const nextEnable = pendingToggle;
    if (dontAskAgain) dismissToggleNotice();
    setPendingToggle(null);
    void executeToggle(nextEnable);
  };

  const modalTools = pendingToggle !== null ? toolsForToggle(pendingToggle) : [];

  return <>
    <header className="panel-head">
      <div>
        <h2 className="panel-title">图像生成</h2>
        <p className="panel-desc">仅对「{profile.name}」生效；开启或关闭 Buddy 原生开关会同步启停相关原生生图工具。</p>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
        <span className="muted" style={{ fontSize: 'var(--text-support)' }}>
          Buddy 原生 · {native ? '已开启' : '已关闭'}
        </span>
        <label className="cap-switch" title={native ? '关闭 Buddy 原生生图并停用相关工具' : '开启 Buddy 原生生图并放行相关工具'}>
          <input
            type="checkbox"
            checked={native}
            disabled={disabled || toggling}
            aria-label="Buddy 原生生图开关"
            onChange={e => requestToggle(e.target.checked)}
          />
          <span className="cap-switch-track" />
        </label>
      </div>
    </header>
    <div className="panel-body">
      {!native ? (
        <p className="panel-desc">
          Buddy 原生生图当前未开启。打开右上角开关即可启用原生文生图、改图与生成前确认卡片，并自动放行相关原生生图工具（已保存的接口配置会保留）。
        </p>
      ) : <>
        {basic.map(input)}
        <div className="image-setting">
          <div>允许使用<p>与「工具与技能 → Buddy 原生 · 生图」联动。每次生成前都需要本人确认。</p></div>
          <div className="image-flags">{([['imagegen', '生图与灵感', canGenerate], ['image_edit', '改图与参考图', canEdit]] as const)
            .map(([key, label, on]) => <label key={key}><input type="checkbox" checked={on} disabled={disabled}
              onChange={() => setFlag(key, !on)} />{label}</label>)}</div>
        </div>
        {blockedTools.length > 0 && (
          <div className="field-error" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>当前名单阻止了绘图或发图（缺少：{blockedTools.join('、')}）。请到「工具与技能 → Buddy 原生 · 生图」检查或直接放行。</span>
            {onUnblockTools && (
              <button type="button" className="btn btn-sm btn-primary" disabled={disabled || unblocking} onClick={() => void unblock()}>
                {unblocking ? '放行中…' : '一键放行所需工具'}
              </button>
            )}
          </div>
        )}
        <div className="image-setting">
          <div><label htmlFor="image-sheet">发送参考图拼版</label>
            <p>多图改图时，先发一张带编号的缩略图，再发确认面板。群成员也能看到机器人形象。含本人头像的请求不拼版。</p></div>
          <div className="image-flags"><label><input id="image-sheet" type="checkbox" checked={sheet} disabled={disabled}
            onChange={e => change({ 'imagegen.referenceSheet': e.target.checked })} />{sheet ? '已开启' : '已关闭'}</label></div>
        </div>
        {input('postComment')}
        {notice && <p role="status" className="image-continuation-notice">{notice}</p>}
        <ProfileReferences profile={profile} botName={botName} />
        <details><summary>尺寸、质量和批量上限</summary>{advanced.map(input)}</details>
        <details><summary>QQ 确认消息示例</summary>
          <div className="image-message-sample">
          {sheet && <div className="image-example-sheet" role="img" aria-label="参考图拼版，图1 暮色山谷，图2 机器人">
            <div className="image-example-art"><b>1</b></div><div className="image-example-art"><b>2</b></div>
          </div>}
          <div className="image-panel-example">
            <strong>请确认改图 · 1 张</strong>
            <span className="image-example-meta">{details} · 草稿 123456</span>
            <span className="image-example-meta">确认后上传 2 张参考图</span>
            <span>图1 · 本条第1张（原图）</span>
            {!sheet && <div className="image-example-art" role="img" aria-label="参考图示例，暮色山谷" />}
            <span>图2 · Bot 标准形象（角色参考）</span>
            <strong>将提交的提示词</strong>
            <blockquote>以图2为角色形象参考，除下文要求的改动外，保留图1的构图、动作、表情和文字。保留落日和远山的轮廓。</blockquote>
            <span className="image-example-meta">限本人 · 5 分钟有效 · 可能计费</span>
            <div><span>确认生成</span><span>修改需求</span><span>取消</span></div>
          </div>
          </div>
          <p className="panel-desc">仅供预览。可在机器人主页设置形象。点「修改需求」后可以一起调整角色、背景和画风。请核对新面板再确认。</p>
        </details>
      </>}
    </div>
    <ConfirmDialog
      open={pendingToggle !== null}
      title={pendingToggle ? '开启 Buddy 原生生图？' : '关闭 Buddy 原生生图？'}
      tone={pendingToggle ? 'primary' : 'danger'}
      confirmLabel={pendingToggle ? '确认开启并放行' : pendingEdits ? '放弃修改并关闭' : '确认关闭'}
      busy={toggling}
      onConfirm={confirmToggle}
      onCancel={() => setPendingToggle(null)}
      message={
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <p style={{ margin: 0 }}>
            {pendingToggle
              ? '开启后将启用本配置档的 Buddy 原生生图能力，并同步放行以下相关工具：'
              : '关闭后将停用本配置档的 Buddy 原生生图能力，并同步关闭以下原生生图工具（不影响普通发图工具 qqbot_send_file）：'}
          </p>
          <div className="mono" style={{ fontSize: 'var(--text-support)', padding: '8px 10px', borderRadius: '6px', background: 'var(--surface-2, rgba(128,128,128,0.08))', overflowWrap: 'anywhere' }}>
            {modalTools.join('、')}
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 'var(--text-support)' }}>
            {pendingToggle
              ? '如尚未填写接口地址、API 密钥和模型 ID，请在下方补齐后点击保存；放行对已有会话下轮即生效。'
              : '已保存的接口地址、API 密钥和模型配置会被保留，下次重新开启无需重填。'}
          </p>
          {pendingEdits ? <p style={{ margin: 0 }}>关闭后会丢弃本页未保存的修改，包括新填写的密钥和续答选项。要保留修改，请先取消并保存。</p> :
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: 'var(--text-support)' }}>
            <input
              type="checkbox"
              checked={dontAskAgain}
              onChange={e => setDontAskAgain(e.target.checked)}
            />
            <span>以后不再弹出此提示</span>
          </label>}
        </div>
      }
    />
  </>;
}

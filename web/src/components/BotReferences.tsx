import { useState } from 'react';
import { request, toApiError } from '../api/client';
import type { Bot, Profile } from '../api/types';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';
import { ConfirmDialog } from './ConfirmDialog';

const labels = { portrait: '标准形象', fullBody: '全身形象' };
type Slot = keyof typeof labels;
type Tokens = Record<Slot, string>;
interface ProfileReferencePayload {
  profileId: string;
  botId: string;
  appId: string;
  own: Tokens;
  inherited: Tokens;
  effective: Tokens;
}

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取所选图片'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

const EmptyThumb = () => (
  <span className="bot-ref-empty" aria-hidden="true">
    <svg width="28" height="28" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.5" fill="none">
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <circle cx="9" cy="9" r="2" />
      <path d="M4 18l5-5 3 3 4-5 5 6" />
    </svg>
  </span>
);

export function BotReferences({ bot }: { bot: Bot }) {
  const { notify } = useApp();
  const path = '/bots/' + encodeURIComponent(bot.id) + '/references';
  const { data, error, loading, reload } = useApi(signal => request<Tokens>(path, { signal }), [path]);
  const [busy, setBusy] = useState<Slot | null>(null);
  const [remove, setRemove] = useState<Slot | null>(null);
  async function save(slot: Slot, file?: File) {
    if (!data || busy || loading) return;
    if (file && (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > 10 * 1024 * 1024)) {
      notify('error', '请选择 10 MiB 内的 PNG、JPEG 或 WebP 图片。');
      return;
    }
    setBusy(slot);
    try {
      const body = { appId: bot.appId, expected: data[slot], ...(file ? { data: await encode(file) } : { remove: true }) };
      await request(path + '/' + slot, { method: 'POST', body });
      notify('ok', bot.name + ' · 默认' + labels[slot] + (file ? '已保存' : '已移除'));
      reload();
    } catch (e) {
      const err = toApiError(e);
      notify('error', err.message);
      if (err.status === 409) reload();
    } finally { setBusy(null); setRemove(null); }
  }
  return <section className="bot-refs detail-section">
    <div><h2 className="subsection-title">默认绘图参考形象</h2>
      <p className="field-help">「{bot.name}」的机器人默认形象：未单独设置形象的配置档自动继承；也可在「模型 → 图像生成」为指定配置档单独覆盖。确认后才会将选中的图片交给绘图服务。</p></div>
    {error && <div role="alert">{error.message} <button type="button" className="btn" onClick={reload}>重试</button></div>}
    {data && (['portrait', 'fullBody'] as const).map(slot => {
      const token = data[slot];
      const title = labels[slot];
      const src = '/api' + path + '/' + slot + '?v=' + encodeURIComponent(token);
      return <div key={slot} className="bot-ref-row">
        {token ? <a href={src} target="_blank" rel="noreferrer" aria-label={'查看' + title}>
          <img alt={title} src={src} /></a> : <EmptyThumb />}
        <div><h3>{title}<small>{slot === 'portrait' ? '默认' : '可选'}</small></h3>
          <p className="field-help">{slot === 'portrait' ? '说「把这张表情包改成你」时使用。建议选一张五官和造型清晰的图。' : '需要展示服装、配饰和身形时使用。也可在确认前指定替换。'}</p></div>
        <div className="row-actions">
          <input type="file" hidden id={'bot-ref-' + slot} aria-label={'上传' + title} accept="image/png,image/jpeg,image/webp" disabled={!!busy || loading}
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void save(slot, file); }} />
          <button type="button" className="btn" disabled={!!busy || loading} aria-label={(token ? '更换' : '添加') + title}
            onClick={() => document.getElementById('bot-ref-' + slot)?.click()}>{busy === slot ? '处理中…' : token ? '更换' : '添加'}</button>
          {token && <button type="button" className="btn btn-ghost" disabled={!!busy || loading} aria-label={'移除' + title} onClick={() => setRemove(slot)}>移除</button>}
        </div>
      </div>;
    })}
    <p className="field-help">PNG、JPEG 或 WebP，每张最多 10 MiB。上传后自动保存。群里可点「修改需求」按图号临时换图。</p>
    <ConfirmDialog open={!!remove} title={'移除默认' + (remove ? labels[remove] : '')} message={'「' + bot.name + '」下继承该默认形象的待确认请求将失效（已有单独覆盖的配置档不受影响）。'}
      confirmLabel="移除形象" busy={!!busy} onConfirm={() => { if (remove) void save(remove); }} onCancel={() => setRemove(null)} />
  </section>;
}

export function ProfileReferences({ profile, botName }: { profile: Profile; botName?: string }) {
  const { notify } = useApp();
  const path = '/profiles/' + encodeURIComponent(profile.id) + '/references';
  const { data, error, loading, reload } = useApi(signal => request<ProfileReferencePayload>(path, { signal }), [path]);
  const [busy, setBusy] = useState<Slot | null>(null);
  const [remove, setRemove] = useState<Slot | null>(null);

  async function save(slot: Slot, file?: File) {
    if (!data || busy || loading) return;
    if (file && (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > 10 * 1024 * 1024)) {
      notify('error', '请选择 10 MiB 内的 PNG、JPEG 或 WebP 图片。');
      return;
    }
    setBusy(slot);
    try {
      const body = { appId: data.appId, expected: data.own[slot], ...(file ? { data: await encode(file) } : { remove: true }) };
      await request(path + '/' + slot, { method: 'POST', body });
      notify('ok', profile.name + ' · ' + labels[slot] + (file ? '已覆盖保存' : (data.inherited[slot] ? '已恢复继承机器人默认' : '已移除')));
      reload();
    } catch (e) {
      const err = toApiError(e);
      notify('error', err.message);
      if (err.status === 409) reload();
    } finally { setBusy(null); setRemove(null); }
  }

  const removeHasFallback = Boolean(remove && data?.inherited[remove]);

  return <section className="bot-refs" style={{ borderTop: '1px solid var(--hairline)', paddingTop: '18px', marginTop: '6px' }}>
    <div style={{ marginBottom: '12px' }}>
      <h3 style={{ margin: '0 0 4px', fontSize: '16px' }}>本配置档绘图参考形象</h3>
      <p className="field-help" style={{ margin: 0 }}>
        优先使用「{profile.name}」单独上传的形象；未单独上传时自动继承{botName ? '「' + botName + '」' : '机器人'}在机器人主页设置的默认形象。
      </p>
    </div>
    {error && <div role="alert">{error.message} <button type="button" className="btn btn-sm" onClick={reload}>重试</button></div>}
    {data && (['portrait', 'fullBody'] as const).map(slot => {
      const ownToken = data.own[slot];
      const inheritedToken = data.inherited[slot];
      const title = labels[slot];
      const src = ownToken
        ? '/api' + path + '/' + slot + '?v=' + encodeURIComponent(ownToken)
        : inheritedToken
          ? '/api/bots/' + encodeURIComponent(data.botId) + '/references/' + slot + '?v=' + encodeURIComponent(inheritedToken)
          : '';
      const inputId = 'profile-ref-' + profile.id + '-' + slot;
      return <div key={slot} className="bot-ref-row">
        {src ? <a href={src} target="_blank" rel="noreferrer" aria-label={'查看' + title}>
          <img alt={title} src={src} /></a> : <EmptyThumb />}
        <div>
          <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span>{title}</span>
            {ownToken
              ? <span className="badge info">配置档覆盖</span>
              : inheritedToken
                ? <span className="badge idle">继承机器人默认</span>
                : <span className="badge idle">未设置</span>}
          </h3>
          <p className="field-help">
            {ownToken
              ? '当前配置档正使用此专属覆盖图，仅影响绑定「' + profile.name + '」的会话。'
              : inheritedToken
                ? '当前继承机器人默认形象；点击「单独覆盖」可为本配置档换用不同角色或造型。'
                : (slot === 'portrait' ? '说「把这张表情包改成你」时使用。建议选一张五官和造型清晰的图。' : '需要展示服装、配饰和身形时使用。也可在确认前指定替换。')}
          </p>
        </div>
        <div className="row-actions">
          <input type="file" hidden id={inputId} aria-label={'为配置档上传' + title} accept="image/png,image/jpeg,image/webp" disabled={!!busy || loading}
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void save(slot, file); }} />
          <button type="button" className="btn" disabled={!!busy || loading}
            aria-label={(ownToken ? '更换' : inheritedToken ? '单独覆盖' : '添加') + title}
            onClick={() => document.getElementById(inputId)?.click()}>
            {busy === slot ? '处理中…' : ownToken ? '更换' : inheritedToken ? '单独覆盖' : '添加'}
          </button>
          {ownToken && (
            <button type="button" className="btn btn-ghost" disabled={!!busy || loading}
              aria-label={(inheritedToken ? '恢复继承' : '移除') + title}
              onClick={() => setRemove(slot)}>
              {inheritedToken ? '恢复继承' : '移除'}
            </button>
          )}
        </div>
      </div>;
    })}
    <ConfirmDialog
      open={!!remove}
      title={(removeHasFallback ? '恢复继承默认' : '移除配置档') + (remove ? labels[remove] : '')}
      message={removeHasFallback
        ? '将移除「' + profile.name + '」的专属覆盖图并恢复继承机器人默认形象，正在使用该图的待确认请求将失效。'
        : '将移除「' + profile.name + '」的这张参考形象，正在使用该图的待确认请求将失效。'}
      confirmLabel={removeHasFallback ? '恢复继承' : '移除形象'}
      busy={!!busy}
      onConfirm={() => { if (remove) void save(remove); }}
      onCancel={() => setRemove(null)}
    />
  </section>;
}

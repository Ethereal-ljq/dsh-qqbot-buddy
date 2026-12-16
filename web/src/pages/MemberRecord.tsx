import { useState } from 'react';

import { api, toApiError } from '../api/client';
import type { Member } from '../api/types';
import { CopyButton } from '../components/CopyButton';
import { Field } from '../components/Field';
import { fmtTimeSmart, prettyJson } from '../lib/format';
import { useDraftGuard } from '../state/useDraftGuard';

const parts = [
  ['nicknames', '常用称呼'], ['personality', '性格印象'], ['deeds', '相关记录'], ['tags', '兴趣标签'],
] as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lines(value: unknown): string[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every(x => typeof x === 'string') ? value : null;
}

export function memberSummary(member: Member) {
  const data = member.profileJson;
  if (!record(data)) return '暂无画像';
  return ['tags', 'personality', 'nicknames', 'deeds'].map(key => lines(data[key])?.join('、'))
    .find(Boolean) || (Object.keys(data).length ? '查看详细资料' : '暂无画像');
}

export function MemberMark({ member }: { member: Member }) {
  const [failed, setFailed] = useState('');
  const src = member.botId && member.avatarToken
    ? '/api/members/' + member.id + '/avatar?' + new URLSearchParams({ bot: member.botId, v: member.avatarToken })
    : '';
  return <span className="member-mark" aria-hidden="true">
    {Array.from(member.nickname?.trim() || '友')[0]}
    {src && failed !== src && <img key={src} loading="lazy" decoding="async" alt="" src={src}
      onLoad={e => { e.currentTarget.style.opacity = '1'; }}
      onError={() => setFailed(src)} />}
  </span>;
}

interface Props {
  member: Member | null;
  botId: string;
  botName: string;
  editing: boolean;
  onBack: () => void;
  onSaved: (member: Member) => void;
}

export function MemberRecord({ member, botId, botName, editing, onBack, onSaved }: Props) {
  const data = record(member?.profileJson) ? member.profileJson : {};
  const affinity = record(data.affinity) ? data.affinity : {};
  const level = typeof affinity.level === 'number' ? affinity.level : NaN;
  const relation = ['警惕', '一般', '普通', '亲近', '很亲近'][level + 2];
  const [edit, setEdit] = useState(editing || !member);
  const [openid, setOpenid] = useState(member?.openid ?? '');
  const [nickname, setNickname] = useState(member?.nickname ?? '');
  const [note, setNote] = useState(member?.note ?? '');
  const [values, setValues] = useState<Record<string, string>>({});
  const [raw, setRaw] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const changed = parts.filter(([key]) => values[key] !== undefined && values[key] !== (lines(data[key]) ?? []).join('\n'));
  const dirty = nickname !== (member?.nickname ?? '') || note !== (member?.note ?? '') ||
    openid !== (member?.openid ?? '') || changed.length > 0 || raw.trim() !== '';
  useDraftGuard(dirty, '「' + botName + '」的群友资料');

  async function save() {
    if (!openid.trim()) return setError('请填写 OpenID。');
    const patch: Record<string, unknown> = Object.create(null);
    for (const [key] of changed) {
      patch[key] = values[key].split('\n').map(line => line.trim()).filter(Boolean);
    }
    let clear = false;
    if (raw.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return setError('请检查高级修改中的 JSON 格式。'); }
      if (parsed === null) {
        if (changed.length) return setError('清空整份画像与修改画像字段不能同时进行。');
        if (!window.confirm('确认清空全部画像，包括关系和自定义字段？')) return;
        clear = true;
      } else {
        if (!record(parsed)) return setError('高级修改只接受 JSON 对象或 null。');
        if (Object.keys(parsed).some(key => Object.hasOwn(patch, key))) return setError('同一字段请只在一个位置修改。');
        for (const [key, value] of Object.entries(parsed)) {
          if (JSON.stringify(value) !== JSON.stringify(data[key])) patch[key] = value;
        }
      }
    }
    const fields = {
      ...(nickname.trim() && nickname.trim() !== member?.nickname ? { nickname: nickname.trim() } : {}),
      ...(note.trim() && note.trim() !== member?.note ? { note: note.trim() } : {}),
      ...(clear || Object.keys(patch).length ? { profileJson: clear ? null : patch } : {}),
    };
    if (member && !Object.keys(fields).length) return setError('没有可保存的修改。昵称和备注留空会保留原值。');
    setSaving(true);
    setError('');
    try {
      const saved = member ? await api.updateMember(member.id, botId, fields)
        : await api.saveMember({ botId, openid: openid.trim(), ...fields });
      onSaved(saved);
    } catch (err) {
      setError(toApiError(err).message);
      setSaving(false);
    }
  }

  return (
    <div className="page member-record">
      <header className="record-head">
        <button className="btn btn-ghost" disabled={saving} onClick={onBack}>‹ 返回群友库</button>
        <span>{botName} · {botId}</span>
      </header>
      <section className="panel">
        <div className="record-identity">
          {member && <MemberMark member={member} />}
          <div>
            <h1 className="page-title">{member ? member.nickname || '未命名群友' : '登记群友'}</h1>
            <p className="page-desc">{member ? '更新于 ' + fmtTimeSmart(member.updatedAt) : '再次登记同一 OpenID 会合并资料'}</p>
          </div>
          {!edit && <button className="btn btn-primary" onClick={() => setEdit(true)}>编辑资料</button>}
        </div>
        <fieldset disabled={saving} className="record-fields">
          {!member && <Field label="OpenID" htmlFor="member-openid" required>
            <input className="input" id="member-openid" value={openid} onChange={e => setOpenid(e.target.value)} />
          </Field>}
          {edit ? <>
            <Field label="昵称" htmlFor="member-nickname">
              <input className="input" id="member-nickname" value={nickname} onChange={e => setNickname(e.target.value)} />
            </Field>
            <Field label="人工备注" htmlFor="member-note" help="昵称和备注留空会保留已有内容。">
              <input className="input" id="member-note" value={note} onChange={e => setNote(e.target.value)} />
            </Field>
          </> : <div className="record-line"><span>人工备注</span>{note || '暂无备注'}</div>}
          <h2>Buddy 的印象</h2>
          {edit && <p className="page-desc">每行一项。清空某一项的全部行后，该项将保存为空列表。</p>}
          {parts.map(([key, label]) => {
            const list = lines(data[key]);
            if (!edit || !list) return <div className="record-line" key={key}><span>{label}</span>
              {list ? list.join('、') || '暂无记录' : '自定义格式，请在更多资料中查看'}</div>;
            return <Field key={key} label={label} htmlFor={'member-' + key}>
              <textarea id={'member-' + key} className="textarea" rows={2} value={values[key] ?? list.join('\n')}
                onChange={e => setValues({ ...values, [key]: e.target.value })} />
            </Field>;
          })}
          <div className="record-line"><span>互动关系</span>
            <div>{relation || '暂无评估'}{typeof affinity.note === 'string' && <p className="page-desc">{affinity.note}</p>}</div>
          </div>
          <details>
            <summary>更多资料与原始数据</summary>
            {member && <CopyButton text={member.openid} label="复制 OpenID" />}
            <pre className="prompt-section-text">{prettyJson(data)}</pre>
            {edit && <Field label="高级修改（JSON）" htmlFor="member-profile" help="只填写要修改的顶层字段。输入 null 清空整份画像。">
              <textarea id="member-profile" className="textarea mono" rows={5} value={raw} onChange={e => setRaw(e.target.value)} />
            </Field>}
          </details>
        </fieldset>
      </section>
      {edit && <footer className="panel-foot save-bar">
        {error ? <span role="alert" className="field-error">{error}</span> : <span>{botName} · {dirty ? '有未保存的修改' : '尚未修改'}</span>}
        <div className="row-actions">
          <button className="btn" disabled={saving} onClick={onBack}>取消</button>
          <button className="btn btn-primary" disabled={saving || !dirty} onClick={() => void save()}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </footer>}
    </div>
  );
}

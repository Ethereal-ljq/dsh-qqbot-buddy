/**
 * components/MemberPicker —— 基于群友库的成员选择器（头像 + 昵称 + OpenID + 手动兜底）。
 *
 * 复用场景：
 *  - Bot 级管理员名单（BotsPage）
 *  - 本群额外管理员（ConversationsPage）
 *  - 本群拉黑成员（ConversationsPage）
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { api } from '../api/client';
import type { Member } from '../api/types';
import { MemberMark } from '../pages/MemberRecord';
import { useApi } from '../state/useApi';
import './member-picker.css';

interface MemberPickerProps {
  botId: string;
  /** 可选群聊 peer（group:...）：默认优先列出本群成员，可切换查看全机群友。 */
  peer?: string;
  /** 已选 OpenID 列表。 */
  value: string[];
  onChange: (next: string[]) => void;
  /** 只读锁定成员（例如 Bot 级管理员在群管理员选择器中的展示）。 */
  lockedIds?: string[];
  lockedLabel?: string;
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  label?: string;
}

function shortOpenid(id: string): string {
  if (!id) return '';
  if (id.length <= 12) return id;
  return id.slice(0, 6) + '…' + id.slice(-4);
}

const VALID_OPENID = /^[A-Za-z0-9_-]{3,128}$/;

export function MemberPicker({
  botId,
  peer,
  value,
  onChange,
  lockedIds = [],
  lockedLabel = '已继承',
  placeholder = '搜索群友昵称 / 备注，或直接输入 OpenID…',
  emptyText = '暂未选择任何成员',
  disabled = false,
  label,
}: MemberPickerProps) {
  const [scopeAll, setScopeAll] = useState(!peer);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [menuStyle, setMenuStyle] = useState<{
    left: number;
    width: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
    above: boolean;
  } | null>(null);

  const updateMenuPosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const gap = 6;
    const margin = 12;
    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
    const available = Math.max(120, Math.min(300, openAbove ? spaceAbove : spaceBelow));
    const width = Math.max(240, Math.min(rect.width, window.innerWidth - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    setMenuStyle(openAbove
      ? { left, width, bottom: window.innerHeight - rect.top + gap, maxHeight: available, above: true }
      : { left, width, top: rect.bottom + gap, maxHeight: available, above: false });
  }, []);

  const effectivePeer = peer && !scopeAll ? peer : undefined;
  const membersReq = useApi(
    (signal) => (botId ? api.listMembers(botId, { peer: effectivePeer, limit: 200 }, signal) : Promise.resolve([])),
    [botId, effectivePeer],
  );
  // 若按群过滤时仍有已选 ID 不在当前群列表里，拉一次全机群友做头像/昵称展示
  const allMembersReq = useApi(
    (signal) => (botId && effectivePeer ? api.listMembers(botId, { limit: 200 }, signal) : Promise.resolve([])),
    [botId, Boolean(effectivePeer)],
  );

  const memberByOpenid = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of allMembersReq.data ?? []) map.set(m.openid, m);
    for (const m of membersReq.data ?? []) map.set(m.openid, m);
    return map;
  }, [membersReq.data, allMembersReq.data]);

  const selectedSet = useMemo(() => new Set(value), [value]);
  const lockedSet = useMemo(() => new Set(lockedIds), [lockedIds]);

  const candidates = useMemo(() => {
    const list = membersReq.data ?? [];
    const q = query.trim().toLowerCase();
    return list
      .filter((m) => !selectedSet.has(m.openid) && !lockedSet.has(m.openid))
      .filter((m) => {
        if (!q) return true;
        const gNick = (effectivePeer ? (m.groupNickname || m.groupNicknames?.[effectivePeer] || '') : '').toLowerCase();
        return gNick.includes(q)
          || (m.nickname || '').toLowerCase().includes(q)
          || (m.note || '').toLowerCase().includes(q)
          || m.openid.toLowerCase().includes(q);
      })
      .slice(0, 30);
  }, [membersReq.data, query, selectedSet, lockedSet]);

  const trimmedQuery = query.trim();
  const canManualAdd = VALID_OPENID.test(trimmedQuery)
    && !selectedSet.has(trimmedQuery)
    && !lockedSet.has(trimmedQuery);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, updateMenuPosition, candidates.length, canManualAdd, query]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if (dropdownRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onReposition = () => updateMenuPosition();
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, updateMenuPosition]);

  function addOpenid(openid: string) {
    const clean = openid.trim();
    if (!clean || selectedSet.has(clean) || lockedSet.has(clean)) return;
    onChange([...value, clean]);
    setQuery('');
    setOpen(false);
  }

  function removeOpenid(openid: string) {
    onChange(value.filter((id) => id !== openid));
  }

  function renderChip(openid: string, locked: boolean) {
    const member = memberByOpenid.get(openid);
    const groupNick = peer ? (member?.groupNickname || member?.groupNicknames?.[peer] || '') : '';
    const displayName = groupNick || member?.nickname?.trim() || shortOpenid(openid);
    return (
      <span className={'mp-chip' + (locked ? ' mp-chip-locked' : '')} key={(locked ? 'L:' : 'S:') + openid} title={openid}>
        {member ? (
          <MemberMark member={member} />
        ) : (
          <span className="mp-fallback-avatar" aria-hidden="true">{displayName.slice(0, 1).toUpperCase()}</span>
        )}
        <span className="mp-chip-text">
          <span className="mp-chip-name">{displayName}</span>
          <span className="mp-chip-id mono">{shortOpenid(openid)}</span>
        </span>
        {locked ? (
          <span className="mp-chip-tag">{lockedLabel}</span>
        ) : (
          <button
            type="button"
            className="mp-chip-remove"
            disabled={disabled}
            aria-label={'移除 ' + displayName}
            onClick={() => removeOpenid(openid)}
          >
            ×
          </button>
        )}
      </span>
    );
  }

  const uniqueLocked = lockedIds.filter((id) => !selectedSet.has(id));

  return (
    <div className="mp-root" ref={wrapRef} aria-label={label}>
      <div className="mp-chips">
        {uniqueLocked.map((id) => renderChip(id, true))}
        {value.map((id) => renderChip(id, false))}
        {uniqueLocked.length === 0 && value.length === 0 ? (
          <span className="mp-empty">{emptyText}</span>
        ) : null}
      </div>

      {!disabled ? (
        <div className="mp-input-wrap" ref={anchorRef}>
          <div className="mp-input-row">
            <input
              type="text"
              className="input mp-search"
              value={query}
              placeholder={placeholder}
              onFocus={() => setOpen(true)}
              onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (candidates.length === 1) {
                    addOpenid(candidates[0].openid);
                  } else if (canManualAdd) {
                    addOpenid(trimmedQuery);
                  }
                } else if (event.key === 'Escape') {
                  setOpen(false);
                }
              }}
            />
            {peer ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost mp-scope-btn"
                onClick={() => setScopeAll((v) => !v)}
                title="切换只看本群成员或查看本机器人全部群友"
              >
                {scopeAll ? '全机群友' : '仅本群'}
              </button>
            ) : null}
            {canManualAdd ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => addOpenid(trimmedQuery)}
              >
                添加 OpenID
              </button>
            ) : null}
          </div>

          {open && menuStyle ? createPortal(
            <div
              ref={dropdownRef}
              className={'mp-dropdown mp-dropdown-portal' + (menuStyle.above ? ' mp-dropdown-above' : '')}
              role="listbox"
              style={{
                left: menuStyle.left,
                width: menuStyle.width,
                ...(menuStyle.top !== undefined ? { top: menuStyle.top } : {}),
                ...(menuStyle.bottom !== undefined ? { bottom: menuStyle.bottom } : {}),
                maxHeight: menuStyle.maxHeight,
              }}
            >
              {membersReq.loading && candidates.length === 0 ? (
                <div className="mp-dropdown-note">正在读取群友库…</div>
              ) : null}

              {canManualAdd ? (
                <button
                  type="button"
                  className="mp-option mp-option-manual"
                  onClick={() => addOpenid(trimmedQuery)}
                >
                  <span className="mp-fallback-avatar" aria-hidden="true">+</span>
                  <span className="mp-option-main">
                    <strong>按 OpenID 手动添加</strong>
                    <span className="mono mp-option-sub">{trimmedQuery}</span>
                  </span>
                </button>
              ) : null}

              {candidates.map((member) => {
                const gNick = peer ? (member.groupNickname || member.groupNicknames?.[peer] || '') : '';
                const labelName = gNick || member.nickname || '未命名群友';
                const qqSub = gNick && member.nickname && gNick !== member.nickname ? 'QQ: ' + member.nickname : '';
                return (
                  <button
                    type="button"
                    key={member.openid}
                    className="mp-option"
                    role="option"
                    onClick={() => addOpenid(member.openid)}
                  >
                    <MemberMark member={member} />
                    <span className="mp-option-main">
                      <span className="mp-option-title">
                        <strong>{labelName}</strong>
                        {qqSub ? <span className="mp-option-sub">{qqSub}</span> : null}
                        <span className="mono mp-option-id">{shortOpenid(member.openid)}</span>
                      </span>
                      {member.note ? <span className="mp-option-note">{member.note}</span> : null}
                    </span>
                  </button>
                );
              })}

              {!membersReq.loading && candidates.length === 0 && !canManualAdd ? (
                <div className="mp-dropdown-note">
                  {query.trim()
                    ? '未在群友库找到匹配成员；可输入完整 OpenID（仅字母/数字/-/_）直接添加。'
                    : (effectivePeer ? '本群暂无其他已记录成员，可点右侧切换「全机群友」或直接输入 OpenID。' : '群友库暂无更多可选成员，可直接输入 OpenID 添加。')}
                </div>
              ) : null}
            </div>,
            document.body,
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

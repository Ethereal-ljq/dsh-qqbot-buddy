import { useState, useSyncExternalStore } from 'react';
import { useApp } from '../state/AppContext';

import planet from '../assets/bots/planet.svg';
import cat from '../assets/bots/cat.svg';
import mountain from '../assets/bots/mountain.svg';
import whale from '../assets/bots/whale.svg';

const icons = [
  { id: 'planet', label: '星球', src: planet },
  { id: 'cat', label: '橘猫', src: cat },
  { id: 'mountain', label: '山谷', src: mountain },
  { id: 'whale', label: '鲸鱼', src: whale },
];

const changeEvent = 'buddy-avatar-change';
const preferenceKey = (botId: string) => 'qqbot.console.avatar.' + botId;
const session = new Map<string, string>();

function subscribe(update: () => void) {
  window.addEventListener(changeEvent, update);
  window.addEventListener('storage', update);
  return () => {
    window.removeEventListener(changeEvent, update);
    window.removeEventListener('storage', update);
  };
}

function useAvatar(botId: string) {
  const key = preferenceKey(botId);
  return useSyncExternalStore(subscribe, () => {
    if (session.has(key)) return session.get(key);
    try { return localStorage.getItem(key); } catch { return null; }
  });
}

function choose(botId: string, icon: string) {
  const key = preferenceKey(botId);
  try {
    if (icon) localStorage.setItem(key, icon);
    else localStorage.removeItem(key);
    session.delete(key);
  } catch {
    session.set(key, icon);
  }
  window.dispatchEvent(new Event(changeEvent));
}

// 排序、名称和运行状态变化时保持同一个默认图案。
function fallback(botId: string) {
  let hash = 0;
  for (const ch of botId) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  return icons[hash % icons.length];
}

export function BotAvatar({ botId }: { botId: string }) {
  const selected = useAvatar(botId);
  const { bots } = useApp();
  const [failed, setFailed] = useState('');
  const token = bots.find(bot => bot.id === botId)?.avatarToken;
  const custom = icons.find(item => item.id === selected);
  if (!custom && token && token !== failed) {
    return <img className="bot-avatar" data-avatar="qq" alt="" width={44} height={44}
      src={'/api/bots/' + encodeURIComponent(botId) + '/avatar?v=' + encodeURIComponent(token)}
      onError={() => setFailed(token)} />;
  }
  const icon = custom ?? fallback(botId);
  return <img className="bot-avatar" data-avatar={icon.id} src={icon.src} alt="" width={44} height={44} />;
}

export function BotAvatarPicker({ botId }: { botId: string }) {
  const selected = useAvatar(botId);
  return (
    <section className="bot-appearance">
      <div className="bot-identity">
        <BotAvatar botId={botId} />
        <div>
          <h3>控制台头像</h3>
          <p className="field-help">自动时优先显示 QQ 提供的头像。手选图案只在当前浏览器生效。</p>
        </div>
      </div>
      <div className="avatar-options" role="group" aria-label="选择控制台头像">
        {icons.map(icon => (
          <button key={icon.id} type="button" aria-label={icon.label} title={icon.label}
            data-initial-focus={selected === icon.id || undefined} aria-pressed={selected === icon.id} onClick={() => choose(botId, icon.id)}>
            <img src={icon.src} alt="" width={40} height={40} />
          </button>
        ))}
        <button type="button" className="btn btn-ghost" data-initial-focus={!selected || undefined} aria-pressed={!selected}
          onClick={() => choose(botId, '')}>自动</button>
      </div>
    </section>
  );
}

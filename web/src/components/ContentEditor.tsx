import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { BotAvatar } from './BotAvatar';

/** 列表在编辑期间保留挂载，返回时恢复原触发控件以及滚动位置。 */
export function ContentEditor({ title, back, targetBot, subtitle, onClose, children, footer, busy, opener }: {
  title: string;
  back: string;
  targetBot: { id: string; name?: string };
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  opener?: Element | null;
}) {
  const root = useRef<HTMLElement>(null);
  const origin = useRef({ top: window.scrollY, opener: opener ?? document.activeElement });
  useLayoutEffect(() => {
    const { top, opener } = origin.current;
    window.scrollTo(0, 0);
    const panel = root.current;
    const field = panel?.querySelector<HTMLElement>('input:not([readonly]), textarea');
    (field ?? panel)?.focus({ preventScroll: true });
    return () => {
      requestAnimationFrame(() => {
        if (opener instanceof HTMLElement && opener.isConnected && !opener.closest('[hidden]')) {
          window.scrollTo(0, top);
          opener.focus({ preventScroll: true });
        }
      });
    };
  }, []);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented && !busy) onClose();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onClose, busy]);

  return <section ref={root} className="page content-editor" tabIndex={-1} aria-label={title}>
    <header className="content-editor-head">
      <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>← 返回{back}</button>
      <span><BotAvatar botId={targetBot.id} />{targetBot.name} · {targetBot.id}</span>
    </header>
    <div className="panel content-sheet">
      <h1 className="page-title">{title}</h1>
      {subtitle && <p className="page-desc">{subtitle}</p>}
      <fieldset disabled={busy}>{children}</fieldset>
    </div>
    {footer && <footer className="save-bar content-save">{footer}</footer>}
  </section>;
}

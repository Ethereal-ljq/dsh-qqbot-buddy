/**
 * components/NiceSelect —— 统一的主题化下拉选择组件（Portal 弹出菜单）。
 *
 * 特点：
 *  - 自定义高颜值弹出菜单（圆角卡片、柔和选中态、勾选标记、旋转箭头、自动避让视口边界）；
 *  - 内部保留同步的透明原生 <select>（拦截 mousedown 阻止系统丑陋原生弹窗），
 *    从而同时兼顾无障碍标签、id 关联与全部 Playwright .selectOption(...) 自动化测试。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './nice-select.css';

export interface NiceSelectOption {
  value: string;
  label: string;
  badge?: string;
  description?: string;
  disabled?: boolean;
}

export interface NiceSelectProps {
  id?: string;
  ariaLabel?: string;
  value: string;
  options: NiceSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  variant?: 'default' | 'compact' | 'title' | 'ghost';
  className?: string;
  placeholder?: string;
  menuAlign?: 'left' | 'right';
  menuMinWidth?: number;
}

export function NiceSelect({
  id,
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  variant = 'default',
  className = '',
  placeholder = '请选择',
  menuAlign = 'left',
  menuMinWidth = 176,
}: NiceSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const [pos, setPos] = useState<{
    left: number;
    minWidth: number;
    maxWidth: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
    above: boolean;
  } | null>(null);

  const selected = options.find((o) => o.value === value) ?? null;

  const updatePosition = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const gap = 6;
    const margin = 12;
    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(320, openAbove ? spaceAbove : spaceBelow));
    const maxWidth = Math.min(380, window.innerWidth - margin * 2);
    const minWidth = Math.min(maxWidth, Math.max(rect.width, menuMinWidth));
    const rawLeft = menuAlign === 'right' ? rect.right - minWidth : rect.left;
    const left = Math.max(margin, Math.min(rawLeft, window.innerWidth - minWidth - margin));
    setPos(openAbove
      ? { left, minWidth, maxWidth, bottom: window.innerHeight - rect.top + gap, maxHeight, above: true }
      : { left, minWidth, maxWidth, top: rect.bottom + gap, maxHeight, above: false });
  }, [menuAlign, menuMinWidth]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const idx = options.findIndex((o) => o.value === value && !o.disabled);
    setActiveIdx(idx >= 0 ? idx : options.findIndex((o) => !o.disabled));
  }, [open, updatePosition, options, value]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onMove = () => updatePosition();
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open, updatePosition]);

  function choose(opt: NiceSelectOption) {
    if (opt.disabled) return;
    setOpen(false);
    if (opt.value !== value) onChange(opt.value);
    selectRef.current?.focus();
  }

  function moveActive(step: number) {
    if (!options.length) return;
    let next = activeIdx;
    for (let i = 0; i < options.length; i++) {
      next = (next + step + options.length) % options.length;
      if (!options[next].disabled) {
        setActiveIdx(next);
        return;
      }
    }
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (disabled) return;
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault();
        setOpen(false);
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (activeIdx >= 0 && options[activeIdx] && !options[activeIdx].disabled) {
        choose(options[activeIdx]);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) setOpen(true);
      else moveActive(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) setOpen(true);
      else moveActive(-1);
    }
  }

  return (
    <div
      ref={wrapRef}
      className={
        'ns-wrap ns-variant-' + variant
        + (open ? ' is-open' : '')
        + (disabled ? ' is-disabled' : '')
        + (className ? ' ' + className : '')
      }
    >
      <div className="ns-display" aria-hidden="true">
        <span className="ns-label">{selected ? selected.label : placeholder}</span>
        {selected?.badge && variant !== 'title' ? <span className="ns-badge">{selected.badge}</span> : null}
        <svg className="ns-chevron" width="16" height="16" viewBox="0 0 20 20" fill="none">
          <path d="M5.5 7.75 10 12.25l4.5-4.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </div>

      {/* 保留真实 <select> 承接焦点、无障碍标签与 Playwright selectOption；mousedown 拦截系统原生弹窗 */}
      <select
        ref={selectRef}
        id={id}
        aria-label={ariaLabel}
        aria-expanded={open}
        className="ns-native"
        value={value}
        disabled={disabled}
        onMouseDown={(event) => {
          event.preventDefault();
          if (disabled) return;
          selectRef.current?.focus();
          setOpen((prev) => !prev);
        }}
        onKeyDown={handleKeyDown}
        onChange={(event) => {
          setOpen(false);
          onChange(event.target.value);
        }}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} disabled={opt.disabled}>
            {opt.badge ? opt.label + ' · ' + opt.badge : opt.label}
          </option>
        ))}
      </select>

      {open && pos ? createPortal(
        <div
          ref={menuRef}
          className={'ns-menu' + (pos.above ? ' ns-menu-above' : '')}
          role="listbox"
          aria-label={ariaLabel || '选项列表'}
          style={{
            left: pos.left,
            minWidth: pos.minWidth,
            maxWidth: pos.maxWidth,
            ...(pos.top !== undefined ? { top: pos.top } : {}),
            ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
            maxHeight: pos.maxHeight,
          }}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isActive = idx === activeIdx;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={opt.disabled}
                className={
                  'ns-option'
                  + (isSelected ? ' is-selected' : '')
                  + (isActive ? ' is-active' : '')
                }
                onMouseEnter={() => { if (!opt.disabled) setActiveIdx(idx); }}
                onClick={() => choose(opt)}
              >
                <span className="ns-option-body">
                  <span className="ns-option-row">
                    <span className="ns-option-label">{opt.label}</span>
                    {opt.badge ? <span className="ns-option-badge">{opt.badge}</span> : null}
                  </span>
                  {opt.description ? <span className="ns-option-desc">{opt.description}</span> : null}
                </span>
                <span className="ns-check" aria-hidden="true">
                  {isSelected ? (
                    <svg width="15" height="15" viewBox="0 0 20 20" fill="none">
                      <path d="m4.5 10.5 3.6 3.6 7.4-7.8" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

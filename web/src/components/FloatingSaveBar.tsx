/**
 * components/FloatingSaveBar —— 全站统一的底部悬浮保存栏。
 *
 * 挂载至 document.body（position: fixed 底部居中悬浮），无论页面滚到哪里都不会遗漏保存；
 * 保留 `.save-bar` 与 `.btn-primary` 类名以兼容所有既有交互样式与测试选择器。
 */
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './floating-save-bar.css';

export interface FloatingSaveBarProps {
  /** 是否显示悬浮栏（通常在有未保存修改或保存中时为 true）。 */
  visible: boolean;
  /** 主状态文案，如「已修改 3 项设置」。 */
  summary: ReactNode;
  /** 可选附加内容（如错误提示或重启复选框）。 */
  extra?: ReactNode;
  /** 可选校验错误，有值时高亮提示并禁用保存。 */
  error?: ReactNode;
  /** 是否正在保存。 */
  saving?: boolean;
  /** 是否禁用保存按钮。 */
  saveDisabled?: boolean;
  /** 主按钮文案。 */
  saveLabel?: string;
  /** 放弃按钮文案。 */
  discardLabel?: string;
  /** 是否禁用放弃按钮。 */
  discardDisabled?: boolean;
  /** 附加自定义类名（如兼容 sys-savebar）。 */
  className?: string;
  onSave: () => void;
  onDiscard?: () => void;
}

export function FloatingSaveBar({
  visible,
  summary,
  extra,
  error,
  saving = false,
  saveDisabled = false,
  saveLabel = '保存修改',
  discardLabel = '放弃修改',
  discardDisabled = false,
  className = '',
  onSave,
  onDiscard,
}: FloatingSaveBarProps) {
  if (!visible) return null;

  return createPortal(
    <div className="fsb-host" role="region" aria-label="未保存修改操作栏">
      <footer className={'save-bar fsb-dock' + (error ? ' is-error' : '') + (className ? ' ' + className : '')}>
        <div className="fsb-info">
          <span className={'fsb-dot' + (saving ? ' is-saving' : error ? ' is-error' : '')} aria-hidden="true" />
          <div className="fsb-text">
            <span className="save-hint dirty fsb-summary">{summary}</span>
            {extra ? <div className="fsb-extra">{extra}</div> : null}
            {error ? <span className="field-error fsb-error" role="alert">{error}</span> : null}
          </div>
        </div>

        <div className="row-actions fsb-actions">
          {onDiscard ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={saving || discardDisabled}
              onClick={onDiscard}
            >
              {discardLabel}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-primary btn-sm fsb-save-btn"
            disabled={saving || saveDisabled || Boolean(error)}
            onClick={onSave}
          >
            {saving ? '保存中…' : saveLabel}
          </button>
        </div>
      </footer>
    </div>,
    document.body,
  );
}

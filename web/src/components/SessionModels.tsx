import { useState } from 'react';
import { api } from '../api/client';
import type { LlmCatalog, ModelSelection } from '../api/types';
import { useApi } from '../state/useApi';
import { ErrorNote } from './ErrorNote';

export function SessionModels({ profile, catalog }: { profile: string; catalog: LlmCatalog | null }) {
  const [open, setOpen] = useState(false);
  const sessions = useApi(signal => open && profile ? api.modelSessions(profile, signal) : Promise.resolve(null), [profile, open]);
  const rows = sessions.data?.profileId === profile ? sessions.data.items : [];
  function display(route: ModelSelection | null) {
    if (!route) return '暂无记录';
    const model = catalog?.models.find(item => item.provider === route.provider && item.id === route.model);
    const effort = route.reasoningEffort;
    const name = model?.reasoning?.efforts.find(level => level.id === (effort || model.reasoning?.defaultEffort))?.name;
    const label = effort ? (name || effort) : name ? '模型默认（' + name + '）' : '模型默认';
    return route.provider + ' / ' + route.model + ' · ' + label;
  }
  return <details className="session-models" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>查看会话实际使用的模型与推理强度</summary>
    <div className="session-models-tools">
      <p className="panel-desc">仅显示此配置档已加载的会话。DSH Web 手选的模型可能与配置档不同。</p>
      <button type="button" className="btn btn-sm btn-ghost" disabled={sessions.loading} onClick={sessions.reload}>刷新会话</button>
    </div>
    {sessions.error ? <ErrorNote error={sessions.error} onRetry={sessions.reload} compact />
      : sessions.loading ? <p className="panel-desc">正在读取…</p>
      : rows.length === 0 ? <p className="panel-desc">暂无已加载的会话。</p>
      : <div className="session-models-list">{rows.map(row => <div className="session-models-row" key={row.peer}>
        <strong>{row.peer}</strong>
        <span>下次请求　{display(row.selection)}</span>
        <span>最近请求　{display(row.last)}</span>
      </div>)}</div>}
  </details>;
}

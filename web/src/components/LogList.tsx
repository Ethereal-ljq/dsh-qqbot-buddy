import { useEffect, useState, type ReactNode } from 'react';

/** 同一列表只展开一条。筛选或者实时推送移除该条时，不保留旧的详情。 */
export function LogList<T>({ rows, rowKey, summary, detail, loading, empty }: {
  rows: T[];
  rowKey: (row: T) => number;
  summary: (row: T) => ReactNode;
  detail: (row: T) => ReactNode;
  loading?: boolean;
  empty?: ReactNode;
}) {
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    if (open !== null && !rows.some(row => rowKey(row) === open)) setOpen(null);
  }, [open, rows, rowKey]);

  if (loading) return <div className="panel-pad" role="status">正在读取记录…</div>;
  if (!rows.length) return <div className="panel-pad">{empty}</div>;
  return <ul className="log-list">
    {rows.map(row => {
      const id = rowKey(row);
      const expanded = open === id;
      return <li key={id} onKeyDown={event => {
        if (!expanded || event.key !== 'Escape' || event.defaultPrevented) return;
        event.stopPropagation();
        setOpen(null);
        event.currentTarget.querySelector<HTMLButtonElement>('.log-row')?.focus();
      }}>
        <button type="button" className="log-row" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : id)}>
          {summary(row)}
          <span className="log-chevron" aria-hidden="true">›</span>
        </button>
        {expanded && <div className="log-detail">{detail(row)}</div>}
      </li>;
    })}
  </ul>;
}

/**
 * pages/AuditPage —— 兼容保留壳（审计日志已并入「日志与诊断 → 变更审计」）。
 */
import { AuditPanel } from '../components/AuditPanel';
import { PageHeader } from '../components/PageHeader';

export function AuditPage() {
  return (
    <div className="page">
      <PageHeader
        title="变更审计"
        description="审计日志已整合到「日志与诊断 → 变更审计」，此处保留兼容视图。"
      />
      <AuditPanel />
    </div>
  );
}

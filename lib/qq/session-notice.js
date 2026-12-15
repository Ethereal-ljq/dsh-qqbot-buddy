// 只向聊天侧反馈已知状态，宿主原始异常可能包含本机路径和会话 ID。
export function sessionNotice(error) {
  if (error?.code === 'session_model_missing') return '⚠️ 当前会话没有可用模型，请联系管理员在 DSH 中选择模型后重试。';
  if (error?.code === 'session_archived') return '⚠️ 当前会话已归档，请联系管理员在 DSH 中恢复会话后重试。';
  if (error?.name === 'SessionAlreadyOwnedError') return '⚠️ 当前会话被其他实例占用，请联系管理员检查运行中的 DSH 实例。';
  return '';
}

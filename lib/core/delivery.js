/** 发送器返回结果和媒体通道抛出的异常都可能表示未拿到确认。 */
export function deliveryUnconfirmed(value) {
  return value?.deliveryUnknown === true || value?.code === 'UNKNOWN_DELIVERY';
}

/** QQ SDK 的 sendImage 返回 { upload, message }，仅上传成功无法确认群内投递。 */
export function imageDeliveryUnconfirmed(result) {
  if (deliveryUnconfirmed(result) || !result) return true;
  if (result.ok === false) return result.partsSent > 0;
  if (result.ok === true) return false;
  return typeof result.message?.id !== 'string' || !result.message.id.trim();
}

export function deliveryCounts() {
  return { receipts: 0, withoutReceipt: 0, failed: 0, unknown: 0 };
}

// 只合计最终片段。长度拒绝、格式降级等中间尝试仍由发送器全局计数。
export function countDelivery(counts, result) {
  if (!counts) return;
  if (result?.split && result.delivery) {
    for (const key of ['receipts', 'withoutReceipt', 'failed', 'unknown']) {
      const value = result.delivery[key];
      if (Number.isSafeInteger(value) && value > 0) counts[key] += value;
    }
  } else if (deliveryUnconfirmed(result)) {
    counts.unknown++;
  } else if (!result?.ok) {
    counts.failed++;
  } else {
    let id;
    try { id = typeof result.result === 'string' ? result.result : result.result?.id; } catch { /* 读取回执失败不能触发重发 */ }
    if (typeof id === 'string' && id.trim()) counts.receipts++;
    else counts.withoutReceipt++;
  }
}

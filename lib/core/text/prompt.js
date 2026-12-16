// 保持原 UTF-16 预算。跨界的字符整体舍弃，输入中已有的孤立代理项替换为 U+FFFD。
// 否则 JSON.stringify 会输出单独的代理项转义，严格的模型端解析器会拒绝整个历史。
export function promptText(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text.toWellFormed();
  const end = text.codePointAt(limit - 1) > 0xffff ? limit - 1 : limit;
  return text.slice(0, end).toWellFormed();
}

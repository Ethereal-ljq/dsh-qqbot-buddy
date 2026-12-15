// 仅构造消息时可以确认尚未入箱。followup 抛错时持久化可能已经完成。
export function prepareUserInput(makeMessage, text, imageBlocks) {
  const body = { type: 'text', text: String(text ?? '') };
  const images = Array.isArray(imageBlocks) ? imageBlocks : [];
  const build = content => makeMessage({ content, source: { kind: 'user' } });
  if (images.length) {
    try {
      return { message: build([body, ...images]), degraded: false };
    } catch {
      return { message: build([body]), degraded: true };
    }
  }
  return { message: build([body]), degraded: false };
}

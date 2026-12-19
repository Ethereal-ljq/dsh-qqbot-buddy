// 展示、缓存和诊断共用。独立于附件语法、类型和可下载性，不改写事件或下载器输入。
const HIDDEN = '[已隐藏]';
const mediaHost = /^(?:https?:)?\/\/(?:multimedia\.nt\.qq\.com\.cn|(?:[\w-]+\.)+(?:qpic|ugcimg)\.cn)(?:[:/?#]|$)/i;

export function redactMediaText(text) {
  if (typeof text !== 'string' || !text.includes('//')) return text;
  // 即使不是 QQ 域名，附件行的 URL 字段也不应进入文字出口。
  if (text.includes('[附件')) {
    text = text.replace(/^[^\r\n]*\[附件[^\r\n]*/gm, line =>
      line.replace(/(URL[ \t]*[:：=][ \t]*)(?:https?:)?\/\/\S+/gi, '$1' + HIDDEN));
  }
  return text.replace(/(?:https?:)?\/\/[^\s<>"'）)\]]+/gi, url =>
    mediaHost.test(url) || /[?&](?:rkey|fileid)=/i.test(url) ? HIDDEN : url);
}

// 从成功保存的块反查原位置。文件路径不写进宿主 ImageBlock，也不按压缩后的顺序猜编号。
const sources = new WeakMap();
export function bindInlineSources(images, paths, allowed) {
  sources.set(images, { paths, allowed });
  return images;
}

// 已有 DSH 附件按本轮候选对象绑定，两个无路径的成品不能相互冒用编号。
export function appendInlineReference(images, file, attachment, valid) {
  const prior = sources.get(images);
  const paths = prior?.paths.slice() ?? Array(images.length).fill(null);
  paths.push(file);
  return bindInlineSources([...images, { type:'image', attachment }], paths,
    () => (!prior || prior.allowed()) && valid());
}

export function inlineChoices(images, files) {
  const rows = [];
  const paths = sources.get(images)?.paths ?? [];
  for (const [index, path] of paths.entries()) {
    if (!path) continue;
    const numbers = files.flatMap((f, i) => f === path || (!f.recent && f.path === path) ? [i + 1] : []);
    if (numbers.length) rows.push('第' + (index + 1) + '张对应编号' + numbers.join('和'));
  }
  return rows.length ? '\n[本轮内联图片] ' + rows.join('、') : '';
}

// 仅构造消息时可以确认尚未入箱。followup 抛错时持久化可能已经完成。
export function prepareUserInput(makeMessage, text, imageBlocks, files = []) {
  const body = { type: 'text', text: String(text ?? '') };
  const images = Array.isArray(imageBlocks) ? imageBlocks : [];
  const build = content => makeMessage({ content, source: { kind: 'user' } });
  if (images.length) {
    try {
      // 准备工具和召回可能跨越配置切换或临时引用到期。
      const batch = sources.get(images);
      const expired = file => !file.recent && file.available && batch.paths.includes(file.path) && !file.available();
      if (!batch || (batch.allowed() && !files.some(expired) &&
          batch.paths.every(source => !source || typeof source === 'string' || files.includes(source)))) {
        const withImages = { ...body, text: body.text + inlineChoices(images, files) };
        return { message: build([withImages, ...images]), degraded: false };
      }
    } catch { /* 只在入箱前降级一次 */ }
    return { message: build([body]), degraded: true };
  }
  return { message: build([body]), degraded: false };
}

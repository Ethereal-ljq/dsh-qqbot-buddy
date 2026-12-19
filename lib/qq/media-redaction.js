export { redactMediaText } from '../core/text/media.js';

// 失败时仍可给出文件名或占位，不把远程地址交给模型重试。
export function mediaFallback(value, fallback) {
  return typeof value === 'string' && value && !value.includes('//') ? value : fallback;
}

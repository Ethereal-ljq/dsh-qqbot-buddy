/**
 * host/llm —— 旁路一次性 LLM 调用（记忆提炼 / 知识抽取 / 视觉兜底共用）。
 *
 * v1 有 4 份重复的 llm.stream + BlockAssembler 样板，v2 收口到这里。
 * 注意：这是"旁路生成"，不经过 agent 生命周期（无工具、无 cancel 之外的控制），
 * 只适合短文本抽取；需要工具/多轮的场景必须走 agent。
 */
import { createUserMessage, BlockAssembler } from '@deepseek-ai/dsh-llm';

import { getService, errText } from './services.js';

const DEFAULT_TIMEOUT_MS = 60 * 1000;
const DEFAULT_MAX_TOKENS = 1024;

function isUnsupportedReasoningEffortError(errOrFailure) {
  if (!errOrFailure) return false;
  const code = typeof errOrFailure === 'object' && typeof errOrFailure.code === 'string'
    ? errOrFailure.code
    : '';
  if (code === 'UNSUPPORTED_REASONING_EFFORT') return true;
  const msg = typeof errOrFailure === 'string'
    ? errOrFailure
    : (typeof errOrFailure === 'object' && typeof errOrFailure.message === 'string'
      ? errOrFailure.message
      : errText(errOrFailure));
  return /UNSUPPORTED_REASONING_EFFORT/i.test(msg);
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const out = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    const val = Number(usage[key]);
    if (Number.isFinite(val) && val >= 0) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function formatUsageBrief(usage) {
  if (!usage) return '';
  const parts = [];
  if (usage.inputTokens !== undefined) parts.push('in=' + usage.inputTokens);
  if (usage.outputTokens !== undefined) parts.push('out=' + usage.outputTokens);
  if (usage.reasoningTokens !== undefined) parts.push('reasoning=' + usage.reasoningTokens);
  return parts.join(',');
}

function stopReasonOf(finish, sawFinish) {
  if (!sawFinish && (!finish || finish.kind === 'stop')) return '';
  if (!finish || typeof finish !== 'object') return '';
  if (typeof finish.kind === 'string' && finish.kind !== '') return finish.kind;
  if (typeof finish.stopReason === 'string' && finish.stopReason !== '') return finish.stopReason;
  return '';
}

function classifyEmptyReason(stopReason, blockTypes) {
  const isMaxTokens = stopReason === 'max-tokens' || stopReason === 'max_tokens' || stopReason === 'length';
  const hasReasoning = blockTypes.includes('reasoning');
  const hasText = blockTypes.includes('text');
  if ((isMaxTokens && hasReasoning) || (hasReasoning && !hasText)) return 'reasoning-exhausted';
  if (isMaxTokens) return 'max-tokens';
  return 'empty';
}

/**
 * @param {{ctx: object, logger: object}} options
 */
export function createOneShot({ ctx, logger } = {}) {
  /**
   * 生成一段文本（可带图片，多模态）。
   * @param {{prompt: string, system?: string, images?: Array<object>, provider?: string, model?: string,
   *          maxTokens?: number, reasoningEffort?: string, timeoutMs?: number, signal?: AbortSignal, plugin?: string}} args
   *   images: attachments.saveImage() 等返回的附件引用数组（ImageBlock 的 attachment）
   * @returns {Promise<{ok: boolean, text: string, error?: string, finish?: object|null, stopReason?: string,
   *          blockTypes?: string[], usage?: object|null, emptyReason?: string, reasoningEffortFallback?: boolean}>}
   */
  async function generate(args = {}) {
    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
    if (prompt.trim() === '') return { ok: false, text: '', error: 'empty prompt' };
    const llm = getService(ctx, 'llm');
    if (!llm || typeof llm.stream !== 'function') return { ok: false, text: '', error: 'llm 服务不可用' };

    const text = args.system ? args.system + '\n\n' + prompt : prompt;
    const images = Array.isArray(args.images) ? args.images.filter((ref) => ref && typeof ref === 'object') : [];
    const content = [
      ...images.map((attachment) => ({ type: 'image', attachment })),
      { type: 'text', text },
    ];
    const message = createUserMessage({
      content,
      source: { kind: 'plugin', plugin: args.plugin || 'dsh-qqbot-buddy:one-shot' },
    });
    const baseOptions = {
      messages: [message],
      maxTokens: Number(args.maxTokens) > 0 ? Number(args.maxTokens) : DEFAULT_MAX_TOKENS,
    };
    if (typeof args.provider === 'string' && args.provider !== '') baseOptions.provider = args.provider;
    if (typeof args.model === 'string' && args.model !== '') baseOptions.model = args.model;
    const requestedEffort = typeof args.reasoningEffort === 'string' ? args.reasoningEffort.trim() : '';

    const controller = new AbortController();
    const timeoutMs = Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new Error('one-shot timeout')), timeoutMs);
    timer.unref?.();
    let detach;
    if (args.signal) {
      if (args.signal.aborted) controller.abort(args.signal.reason);
      else {
        detach = () => controller.abort(args.signal.reason);
        args.signal.addEventListener('abort', detach, { once: true });
      }
    }
    baseOptions.signal = controller.signal;

    async function runStream(effort) {
      const options = effort ? { ...baseOptions, reasoningEffort: effort } : { ...baseOptions };
      const assembler = new BlockAssembler();
      let sawFinish = false;
      for await (const chunk of llm.stream(options)) {
        if (chunk && chunk.type === 'finish') sawFinish = true;
        assembler.push(chunk);
      }
      const finish = assembler.finish || null;
      const stopReason = stopReasonOf(finish, sawFinish);
      const usage = summarizeUsage(assembler.usage);
      return { assembler, finish, sawFinish, stopReason, usage };
    }

    try {
      let reasoningEffortFallback = false;
      let runResult;
      let needEffortFallback = false;
      try {
        runResult = await runStream(requestedEffort);
        if (
          requestedEffort !== ''
          && runResult.finish
          && runResult.finish.kind === 'error'
          && isUnsupportedReasoningEffortError(runResult.finish.failure)
          && !controller.signal.aborted
        ) {
          needEffortFallback = true;
        }
      } catch (err) {
        if (requestedEffort !== '' && isUnsupportedReasoningEffortError(err) && !controller.signal.aborted) {
          needEffortFallback = true;
        } else {
          throw err;
        }
      }
      if (needEffortFallback) {
        reasoningEffortFallback = true;
        runResult = await runStream('');
      }

      const { assembler, finish, stopReason, usage } = runResult;
      if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
        const messageText = finish.failure && finish.failure.message ? finish.failure.message : '模型调用失败';
        return {
          ok: false,
          text: '',
          error: messageText,
          finish,
          stopReason,
          blockTypes: [],
          usage,
          reasoningEffortFallback,
        };
      }
      let blocks;
      try { blocks = assembler.blocks(); } catch (err) {
        return {
          ok: false,
          text: '',
          error: '模型响应不完整: ' + errText(err),
          finish,
          stopReason,
          blockTypes: [],
          usage,
          reasoningEffortFallback,
        };
      }
      const blockTypes = [...new Set(
        (Array.isArray(blocks) ? blocks : [])
          .filter((block) => block && typeof block.type === 'string' && block.type !== '')
          .map((block) => block.type),
      )];
      const output = blocks
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim();
      if (output === '') {
        const emptyReason = classifyEmptyReason(stopReason, blockTypes);
        const details = [];
        if (stopReason) details.push('stopReason=' + stopReason);
        if (blockTypes.length > 0) details.push('blocks=' + blockTypes.join(','));
        const usageText = formatUsageBrief(usage);
        if (usageText) details.push('usage=' + usageText);
        const suffix = details.length > 0 ? '（' + details.join('; ') + '）' : '';
        return {
          ok: false,
          text: '',
          error: '模型未返回文本' + suffix,
          finish,
          stopReason,
          blockTypes,
          usage,
          emptyReason,
          reasoningEffortFallback,
        };
      }
      return {
        ok: true,
        text: output,
        finish,
        stopReason,
        blockTypes,
        usage,
        reasoningEffortFallback,
      };
    } catch (err) {
      logger?.warn?.('one-shot 生成失败: ' + errText(err));
      return { ok: false, text: '', error: errText(err) };
    } finally {
      clearTimeout(timer);
      if (detach && args.signal) { try { args.signal.removeEventListener('abort', detach); } catch { /* ignore */ } }
    }
  }

  return { generate };
}

export default createOneShot;

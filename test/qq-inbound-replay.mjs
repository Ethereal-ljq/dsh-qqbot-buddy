import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import * as sdkApi from '@tencent-connect/qqbot-nodejs';
import { createHistoryStore } from '../lib/qq/middleware.js';
import { createQuoteResolver } from '../lib/qq/ref-store.js';
import { selectQuote } from '../lib/qq/quote-selection.js';
import { createQuoteImageIndex, shadowReportImages } from '../lib/qq/quote-images.js';
import { messageSummary } from '../lib/core/messages/summary.js';
import { assembleAgentBody, extractRecallText, messageSnapshot, referenceCandidates } from '../lib/qq/inbound.js';
import { renderQuoteBlock } from '../lib/qq/quote-render.js';
import { createInboundProbe } from '../lib/qq/inbound-probe.js';
import { createInboundTracer } from '../lib/qq/inbound-trace.js';
import { appendMessageRecord } from '../lib/qq/message-log.js';
import { createFlowRecorder } from '../lib/qq/flow-recorder.js';
import { createImageRequests } from '../lib/qq/image-requests.js';

const noop = async () => {};
const alias = value => !value ? '-' : ['A', 'B', 'C'].includes(value) ? value : '?';
function files(q) {
  return (q?.attachments ?? []).filter(a => a.contentType?.startsWith('image')).map(item => {
    if (!item.url) return '缺址';
    try { return alias(new URL(item.url).searchParams.get('fileid')); } catch { return '?'; }
  }).join(',') || '-';
}

// 先验证有效回执，再推进本地时钟。不创建文件、宿主或数据库，也不确认绘图。
async function checkExpiry(message) {
  let time = 0;
  const agent = {};
  const target = { scope: 'group', targetId: message.groupOpenid, msgId: 'initial' };
  const peer = 'group:' + target.targetId;
  const senderId = message.senderId;
  const replyRoutes = { target: () => target, imageInput: () => ({ senderId }) };
  const requests = createImageRequests({
    now: () => time, appId: 'app',
    botRuntime: { id: 'bot', sessions: new Map([[peer, { agent, replyRoutes }]]),
      readSettingsFor: () => ({ tools: { capabilities: { imagegen: true } },
        imagegen: { source: 'native', model: 'fixture', apiKey: 'synthetic', baseUrl: 'https://example.invalid/v1' } }) },
    runtime: { config: { getBot: () => ({ appId: 'app' }), resolveProfile: () => ({ profile: { id: 'profile' } }) } },
    attachments: { saveImage: noop, readImage: noop },
  });
  try {
    await requests.prepare({ peer, agent, name: 'qqbot_generate_image', args: { prompts: ['示例'] } });
    const panel = requests.offer(target);
    panel.onSent({ id: 'A' });
    const matched = () => !!requests.quotedCode(peer, senderId, message.refMsgIdx, panel.markdown);
    if (!matched()) throw Error('有效面板未命中');
    time += 300_001;
    return matched();
  } finally { requests.stop(); }
}

// 各观察点在内存里只留下是否命中的标志。若出口缺失则直接报错，避免漏测。
export async function replay(sample) {
  const images = createQuoteImageIndex();
  let comparison, nodeComparison;
  const resolve = createQuoteResolver(sdkApi, images, ({ current, shadow, same }) => {
    comparison = { current, shadow, same };
  }, {
    botId: 'fixture', appId: 'app',
    onNodeComparison({ elapsedMs, ...stats }) { nodeComparison = stats; },
  });
  const history = sdkApi.historyBuffer({ store: createHistoryStore(sdkApi) });
  const buffer = ctx => {
    const content = messageSummary({ content: messageSnapshot(ctx) }, 1000);
    return history({ ...ctx, message: { ...ctx.message, content } }, noop);
  };
  const dispatch = event => ({ message: dispatchEvent('GROUP_AT_MESSAGE_CREATE', structuredClone(event), 'test').msg,
    state: {}, bot: { appId: 'app' }, log: {} });
  if (sample.prior) {
    const prior = dispatch(sample.prior);
    await resolve(prior, noop);
    await sdkApi.contentSanitizer({ parseFaceTags: true })(prior, noop);
    await buffer(prior);
    images.remember(prior.message);
  }
  nodeComparison = undefined;
  const ctx = dispatch(sample.event);
  const { message, state } = ctx;
  const sdkIndex = alias(message.refMsgIdx);
  const decision = selectQuote(message);
  const trial = decision.index ? shadowReportImages(decision.node?.content) : [];
  const outputs = {};
  const trace = createInboundTracer({ debugEnabled: () => true, emit: record => { outputs.trace = record; } }).begin(ctx);
  const probe = createInboundProbe({ debugEnabled: () => true, logSample: s => { outputs.probe = s; } });
  // 原 SDK 在单独副本观察。新旧路径不共享消息、store 或 state。
  const control = dispatch(sample.event);
  const sdkOnly = sdkApi.quoteRef({ preferMsgElements: true });
  if (sample.prior) await sdkOnly(dispatch(sample.prior), noop);
  await sdkOnly(control, noop);
  const sdk = files(control.state.quote);
  await resolve(ctx, noop);
  probe.arm('test', { scope: message.kind, marker: message.content });
  const observe = probe.observe(message);
  await sdkApi.contentSanitizer({ parseFaceTags: true })(ctx, noop);
  await buffer(ctx);
  observe(message.content, state.quote);
  outputs.probe = probe.status('test').sample;
  probe.clear();
  trace.recordSanitized(message.content);
  const quote = state.quote;
  outputs.quote = renderQuoteBlock(quote);
  outputs.model = assembleAgentBody({ message, state, scope: message.kind });
  outputs.recall = extractRecallText(message, state);
  outputs.history = state.history;
  await createFlowRecorder({ botId: 'fixture', flow: { append: row => { outputs.flow = row.content; } } })(ctx, noop);
  appendMessageRecord({ botId: 'fixture', scope: message.kind, message, body: messageSnapshot(ctx),
    messages: { save: row => { outputs.log = row.content; return { created: true }; } } });
  trace.finishDelivered(outputs.model);
  if (!nodeComparison || !outputs.probe || Object.keys(outputs).length !== 8 || !outputs.model || !outputs.log || !outputs.flow) throw Error('回放出口缺失');
  const leaks = Object.entries(outputs).filter(([, value]) =>
    /synthetic|rkey=|fileid=|multimedia\.nt\.qq/i.test(JSON.stringify(value))).map(([key]) => key);
  const slots = referenceCandidates(message.attachments, [], '本条').length +
    referenceCandidates(quote?.attachments, [], '引用').length;
  return { sdkIndex, sdk, comparison, nodeComparison, trial: files({ attachments: trial }), reason: nodeComparison.currentReason,
    index: alias(message.refMsgIdx), buddy: files(quote), slots, leaks,
    prior: !!quote?.entry || outputs.quote.includes('旧正文'),
    sideText: outputs.model.includes('旁支'), expired: sample.draft && await checkExpiry(message) };
}

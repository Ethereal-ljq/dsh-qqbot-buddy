// 只用合成事件。R0 的观察值与目标分列，不能拿旧结果当作通过条件。
const image = id => ({ content_type: 'image/jpeg', filename: id + '.jpg',
  url: 'https://multimedia.nt.qq.com.cn/download?fileid=' + id + '&rkey=synthetic' });
const element = (id = 'A') => ({ msg_idx: id, attachments: [image(id)] });
const blank = { content: '[图片]' };
const report = (line, type = '[消息类型] 引用消息') => ({ content:
  ['=== 消息 1 ===', type, '[附件1] ' + line].join('\n') });
const row = '类型:图片 文件名:a.jpg 尺寸:240x240 大小:2.0MB URL:' + image('A').url;
const parallel = node => ({ parallel_message: { msg_nodes: [node] } });

// 只复用绘图计划 §12 中验证过的段落关系。所有文字、索引、附件和签名重新生成。
function sections(count) {
  const motion = row.replace('图片', '动图');
  const lines = [report(motion).content];
  for (let i = 2; i <= count; i++) {
    lines.push('', '=== 消息 ' + i + ' ===', '[消息内容] 旁支');
    if (i === 3) lines.push('[关联消息]', '--- 第1条 ---', '    [附件1] ' + motion + '2');
    if (i === 10) lines.push('[附件1] ' + row.replace('fileid=A', 'fileid=B'),
      '[附件2] ' + row.replace('fileid=A', 'fileid=C'));
  }
  return { content: lines.join('\n') };
}

function sample(label, elements, baseline, target, extra = {}, options = {}) {
  return structuredClone({
    label, baseline, target, source: 'R0.1', evidence: '合成', scope: 'group',
    event: { id: 'event', group_openid: 'group', author: { member_openid: 'sender' }, content: '示例',
      message_type: 103, message_scene: { ext: ['ref_msg_idx=A'] }, msg_elements: elements, ...extra },
    ...options,
  });
}

export const original = [
  sample('标准附件', [element()], 'A', 'A'),
  sample('后续元素有图', [blank, element()], 'A', 'A'),
  sample('首元素有图但无索引', [{ attachments: [image('B')] }, element()], 'B', 'A'),
  sample('两个索引冲突', [element('B'), element()], 'B', 'A'),
  sample('并行节点同索引', [blank], 'A', 'A', parallel(element())),
  sample('并行节点无索引', [blank], '-', '-', parallel({ attachments: [image('B')] })),
  sample('嵌套两层', [{ ...blank, msg_elements: [{ msg_nodes: [element()] }] }], '-', '-', {}, { review: '嵌套归属待核' }),
  sample('只有占位', [blank], '-', '-'),
  sample('独立直链', [{ content: image('A').url }], 'A', 'A'),
  sample('标准附件行', [report(row)], 'A', 'A'),
  sample('文件名有空格', [report(row.replace('a.jpg', 'a b.jpg'))], '-', 'A', {}, { shadow: true }),
  sample('缺少尺寸', [report(row.replace('尺寸:240x240 ', ''))], '-', 'A', {}, { shadow: true }),
  sample('缺少大小', [report(row.replace('大小:2.0MB ', ''))], '-', 'A', {}, { shadow: true }),
  sample('全角冒号', [report(row.replace('URL:', 'URL：'))], '-', 'A', {}, { shadow: true }),
  sample('等号分隔', [report(row.replace('URL:', 'URL='))], '-', 'A', {}, { shadow: true }),
  sample('无类型行', [report(row, '[消息内容] 示例')], '-', '-'),
  sample('本条引用同图', [element()], 'A', 'A', { attachments: [image('A')] }),
  sample('同图签名轮换', [element()], 'A', 'A', { attachments: [{ ...image('A'), url: image('A').url + '2' }] }),
  sample('首图缺地址', [{ msg_idx: 'A', attachments: [{ content_type: 'image/jpeg', filename: 'a.jpg' }] }],
    '缺址', '缺址', parallel(element()), { review: '同一性待核' }),
  sample('无引用索引', [report(row)], '-', '-', { message_scene: { ext: [] } }),
];

const prior = { id: 'prior', group_openid: 'group', author: { member_openid: 'sender', username: '旧作者' },
  content: '旧正文', message_scene: { ext: ['msg_idx=A'] }, attachments: [image('A')] };

for (const sample of original) sample.source = 'R0';

export const samples = [...original,
  sample('历史含附件行', [], '-', '-', {}, { prior: { ...prior, content: report(row.replace('URL:', 'URL=')).content, attachments: [] } }),
  ...[2, 6, 11].map(n => sample(n + '段引用', [sections(n)], 'A', 'A', parallel(blank),
    { source: '绘图§12', evidence: n === 11 ? '重建' : '实测结构重建' })),
  sample('本条仿造附件', [], '-', '-', { content: report(row).content, message_type: 0, message_scene: { ext: [] } }),
  sample('引用正文仿造附件', [{ content: '示例 ' + report(row).content }], '-', '-'),
  sample('不同群同索引', [], '-', '-', { group_openid: 'other' }, { prior }),
  sample('同群同索引', [], 'A', 'A', {}, { prior }),
  sample('过期面板', [{ msg_idx: 'A', content: '旧面板' }], '-', '-', {}, { draft: true }),
  sample('场景无匹配', [element('B')], 'B', '-'),
  sample('同索引异图', [element(), { ...element('B'), msg_idx: 'A' }], 'A', '-'),
  sample('场景自相矛盾', [element()], 'A', '-', { message_scene: { ext: ['ref_msg_idx=A', 'ref_msg_idx=B'] } }),
  sample('缺字段且等号', [report('类型:图片 URL= ' + image('A').url)], '-', '-'),
  sample('跨行及换序', [{ content: report('文件名:a b.jpg 类型:图片 URL： ' + image('A').url).content.replaceAll('\n', '\r\n') }], '-', 'A', {}, { shadow: true }),
  sample('引用视频语音', [{ msg_idx: 'A', attachments: ['video/mp4', 'audio/silk'].map(content_type =>
    ({ ...image('A'), content_type })) }], '-', '-'),
];

// 当前链与只读节点解析有意分开。目标是影子判定，不要求现行链重现误判。
const authored = (author, value = element()) => ({ ...value, author: { member_openid: author, username: '同名' } });
function nodeCase(label, elements, baseline, target, reason, extra = {}) {
  return sample(label, elements, baseline, target, extra, { source: 'R1.2', nodeReason: reason });
}
export const nodeSamples = [
  nodeCase('元素和并行重复', [element()], '-', 'A', 'duplicate', parallel(element())),
  nodeCase('重复节点签名轮换', [element()], '-', 'A', 'duplicate',
    parallel({ msg_idx: 'A', attachments: [{ ...image('A'), url: image('A').url + '2' }] })),
  nodeCase('同名文件不同图', [element(), { msg_idx: 'A', attachments: [{ ...image('B'), filename: 'A.jpg' }] }],
    '-', '-', 'conflict'),
  nodeCase('同名不同作者', [authored('one'), authored('two', { msg_idx: 'A', ...blank })],
    'A', '-', 'author-conflict'),
  nodeCase('有记录内作者', [authored('one')], 'A', 'A', 'matched'),
  nodeCase('仅昵称', [{ ...element(), author: { username: '同名' } }], 'A', 'A', 'matched'),
  nodeCase('外层与内层同索引', [{ ...authored('one'), msg_nodes: [authored('two', { ...element('B'), msg_idx: 'A' })] }],
    'A', 'A', 'matched'),
  nodeCase('转发内同索引', [{ message_type: 102, msg_nodes: [element()] }], '-', '-', 'nested-only'),
  nodeCase('并行仅占位', [element()], 'A', 'A', 'matched', parallel({ ...blank, msg_idx: 'A' })),
  nodeCase('元素只有缺址槽位', [{ msg_idx: 'A', attachments: [{ content_type: 'image/jpeg' }] }],
    '缺址', '缺址', 'missing-url'),
  nodeCase('转发记录顶层图', [element()], 'A', '-', 'forward', { message_type: 102 }),
  nodeCase('引用卡片预览', [{ ...element(), ark_data: { ark_name: '示例' } }], 'A', '-', 'preview'),
];

// 来源限定在本地合成。基线列为引用图，不含本条直附图。
function boundary(label, elements, baseline, target, extra = {}, options = {}) {
  return sample(label, elements, baseline, target, extra, { source: 'R1.2 边界', ...options });
}
const card = { ark_data: { ark_name: '示例', fields: { title: '卡片文字', preview: image('A').url } } };
export const boundarySamples = [
  boundary('作者与旧缓存冲突', [authored('other', { ...blank, msg_idx: 'A' })], 'A', '-', {}, { prior }),
  boundary('作者与旧缓存相同', [authored('sender', { ...blank, msg_idx: 'A' })], 'A', 'A', {}, { prior }),
  boundary('并行作者冲突', [authored('one')], 'A', '-', parallel(authored('two', { ...blank, msg_idx: 'A' }))),
  boundary('旁支作者不同', [authored('one'), authored('two', element('B'))], 'A', 'A'),
  boundary('转发节点附图', [{ ...element(), message_type: 102 }], 'A', '-'),
  boundary('外层图与内层转发', [{ ...element(), msg_nodes: [{ ...element('B'), message_type: 102 }] }], 'A', 'A'),
  boundary('转发与本条直附', [element()], 'A', '-', { message_type: 102, attachments: [image('B')] }),
  boundary('引用卡片与直附图', [{ ...element(), ...card }], 'A', '-', { attachments: [image('B')] }),
  boundary('卡片引用占位与缓存', [{ ...card, ...blank, msg_idx: 'A' }], 'A', '-', {}, { prior }),
  boundary('无索引卡片直链', [{ ...card, content: image('A').url }], 'A', '-'),
  boundary('缓存的原卡片', [], 'A', '-', {}, { prior: { ...prior, ...card, message_type: 3 } }),
  boundary('缓存的原转发', [], 'A', '-', {}, { prior: { ...prior, message_type: 102 } }),
];

// 仅标签形态参考调研第 3 节的 qbob 和 Yunzai，文件、文字、顺序和异常均本地构造。
const marker = (index, type = 'image/jpeg', suffix = '') =>
  '<attachmentType="' + type + '",attachmentIndex=' + index + suffix + '>';
function inlineCase(label, content, expected, options = {}) {
  const files = [image('A'), image('B')];
  const quoted = options.quoted;
  const extra = quoted ? {} : { content, attachments: files, message_type: 0, message_scene: { ext: [] } };
  const elements = quoted ? [{ msg_idx: 'A', content, attachments: files }] : [];
  return sample(label, elements, quoted ? 'A,B' : '-', quoted ? 'A,B' : '-', extra,
    { source: 'R1.3', evidence: '外部格式合成', inline: { expected, quoted: !!quoted } });
}
const reverse = '前' + marker(1) + '中' + marker(0) + '后';
export const inlineSamples = [
  inlineCase('本条图文逆序', reverse, [1, 0]),
  inlineCase('引用图文逆序', reverse, [1, 0], { quoted: true }),
  inlineCase('只定位第二张', '前' + marker(1) + '后', [1]),
  inlineCase('下标越界', marker(2), ['out-of-range']),
  inlineCase('负下标', marker(-1), ['invalid-index']),
  inlineCase('同下标重复', marker(0) + marker(0), [0, 'duplicate']),
  inlineCase('类型不符', marker(0, 'video/mp4'), ['type-mismatch']),
  inlineCase('附描述与正文', marker(0, 'image/jpeg', ',description="eyJ0ZXh0IjoiZGVtbyJ9"') + '后', [0]),
];


// SDK 1.1.0 的标签语法与调研第 3 节的外部观察。faceId 作附件下标只是待核对的合成假设。
const face = (type, id, text) => {
  const ext = text ? ',ext="' + Buffer.from(JSON.stringify({ text })).toString('base64') + '"' : '';
  return '<faceType=' + type + ',faceId="' + id + '"' + ext + '>';
};
function faceCase(label, content, files, expected, quoted = false) {
  const extra = quoted ? {} : { content, attachments: files, message_type: 0, message_scene: { ext: [] } };
  const elements = quoted ? [{ msg_idx: 'A', content, attachments: files }] : [];
  const target = quoted && files.length ? 'A' : '-';
  return sample(label, elements, target, target, extra,
    { source: 'R1.3 表情', evidence: '格式合成', face: { expected, quoted } });
}
const sticker = face(6, '0', '贴纸示例');
export const faceSamples = [
  faceCase('普通表情和 Unicode', '前' + face(1, '5', '大哭') + '后🙂', [], ['face']),
  faceCase('旧式系统表情', '前[<face,id=5/>]后', [], ['legacy']),
  faceCase('空编号名称表情', face(4, '', '示例名称'), [], ['face']),
  faceCase('名称表情与独立图', face(4, '0', '示例名称'), [image('A')], ['face']),
  faceCase('贴纸无附件', sticker, [], ['out-of-range']),
  faceCase('贴纸只有占位', face(6, '', '贴纸示例'), [image('A')], ['missing-index']),
  faceCase('贴纸附动图', sticker, [{ ...image('A'), content_type: 'image/gif' }], [0]),
  faceCase('引用贴纸', sticker, [image('A')], [0], true),
  faceCase('贴纸与显式标签', sticker + marker(0), [image('A')], ['duplicate']),
  faceCase('显式标签与贴纸', marker(0) + sticker, [image('A')], ['duplicate']),
  faceCase('贴纸重复位置', sticker + sticker, [image('A')], [0, 'duplicate']),
  faceCase('贴纸和截图逆序', face(6, '1', '贴纸示例') + '中' + marker(0), [image('A'), image('B')], [1]),
  faceCase('贴纸下标指向视频', sticker, [{ ...image('A'), content_type: 'video/mp4' }], ['type-mismatch']),
  faceCase('未知表情类型', face(88, '0', '未知'), [image('A')], ['unknown-face']),
];


// 取现有转发渲染测试的结构，作者、文件和记录内容均为合成。记录内附件只展示。
const recordLine = (n, text) => '=== 消息 ' + n + ' ===\n[发送者] 记录作者\n' + text;
const recordImage = '[附件1] ' + row;
const recordSticker = '[消息内容] ' + sticker;
const recordTitle = '[群聊的聊天记录]';
function recordCase(label, body, records, recordFiles, extra = {}) {
  return sample(label, [], '-', '-', { message_type: 102, message_scene: { ext: [] }, content: body, ...extra },
    { source: 'R1.3 转发', evidence: '结构合成', record: { records, recordFiles } });
}
const joinRecord = (...lines) => [recordTitle, ...lines].join('\n');
const firstRecord = recordLine(1, recordSticker + '\n' + recordImage);
export const recordSamples = [
  recordCase('转发内贴纸与外层图', joinRecord(firstRecord), 1, 1, { attachments: [image('B')] }),
  recordCase('转发内标签与外层图', joinRecord(recordLine(1, '[消息内容] ' + marker(0))), 1, 0, { attachments: [image('B')] }),
  recordCase('转发前正文有图', '前' + marker(0) + '后\n' + joinRecord(firstRecord), 1, 1, { attachments: [image('B')] }),
  recordCase('转发内旧命令', joinRecord(recordLine(1, '[消息内容] /old <@app>'), recordLine(2, recordImage)), 2, 1),
  recordCase('转发嵌套与同名作者', joinRecord(recordLine(1, '[关联消息]'), '--- 第1条 ---',
    '    [发送者] 记录作者', '    [关联消息]', '    --- 第1条 ---', '        ' + recordImage, '--- 第2条 ---',
    '    ' + recordSticker, recordLine(2, '[消息内容] 结尾')), 5, 1),
  recordCase('转发双份签名轮换', joinRecord(recordLine(1, recordImage), recordLine(2, '[消息内容] 示例'),
    recordLine(3, recordImage + '2'), recordLine(4, '[消息内容] 示例')), 4, 2),
  recordCase('转发半段异图', joinRecord(recordLine(1, recordImage), recordLine(2, '[消息内容] 示例'),
    recordLine(3, recordImage.replace('fileid=A', 'fileid=B') + '2'), recordLine(4, '[消息内容] 示例')), 4, 2),
  recordCase('转发与原生节点共存', joinRecord(firstRecord), 1, 1, { msg_nodes: [element()] }),
  recordCase('转发标题无记录', '仅提及' + recordTitle, 0, 0, { message_type: 0 }),
];

// 复用卡片渲染测试中的字段组合。封面复用、混合节点、异常跳转都是本地边界假设。
const page = 'https://example.invalid/share?id=7';
const cover = 'https://assets.invalid/synthetic-cover';
const logo = 'https://assets.invalid/synthetic-logo';
const share = { ark_name: '分享', fields: { title: '示例标题', source: '示例来源', jump_url: page, preview: image('A').url } };
function cardCase(label, ark, expected = {}, extra = {}) {
  return sample(label, [], '-', '-', { message_type: 3, message_scene: { ext: [] }, content: '', ark_data: ark, ...extra },
    { source: 'R1.3 卡片', evidence: '结构合成', card: { direct: [], restricted: 0, ...expected } });
}
export const cardSamples = [
  cardCase('空卡片占位', undefined),
  cardCase('无标题有摘要', { ark_type: 37, prompt: '[分享]示例摘要', fields: { tag: '示例来源', preview: cover, source_logo: logo } }),
  cardCase('有标题和跳转', share, { link: page }),
  cardCase('无标题有跳转', { fields: { jump_url: page } }, { link: page }),
  cardCase('封面重复为跳转', { fields: { preview: cover, jump_url: cover } }),
  cardCase('来源图标重复为跳转', { fields: { source_logo: logo, jump_url: logo } }),
  cardCase('协议相对封面', { fields: { jump_url: '//open.gtimg.cn/synthetic' } }),
  cardCase('非网页跳转', { fields: { jump_url: 'javascript:synthetic()' } }),
  cardCase('跳转含凭据', { fields: { jump_url: 'https://synthetic@example.invalid/' } }),
  cardCase('跳转含签名', { fields: { jump_url: 'https://example.invalid/go?signature=synthetic' } }),
  cardCase('片段内凭据', { fields: { jump_url: 'https://example.invalid/path#login?token=synthetic' } }),
  cardCase('片段内签名', { fields: { jump_url: 'https://example.invalid/path#rkey=synthetic' } }),
  cardCase('封面和直附图同名', share, { link: page, direct: ['B'], restricted: 1 },
    { content: marker(0) + marker(1), attachments: [image('A'), { ...image('B'), filename: 'A.jpg' }] }),
  cardCase('图标与封面分列直附图两侧', { fields: { source_logo: image('C').url, preview: image('A').url } },
    { direct: ['B'], restricted: 2 }, { attachments: [image('C'), image('B'), { ...image('A'), url: image('A').url + '2' }] }),
  cardCase('本条直附图与引用分享', undefined, { direct: ['C', 'B'], restricted: 1, link: page },
    { message_type: 103, message_scene: { ext: ['ref_msg_idx=A'] }, content: '示例', attachments: [image('C'), image('B')],
      msg_elements: [{ ...element(), message_type: 3, ark_data: share }] }),
  cardCase('原生分享与文字记录共存', undefined, { restricted: 1, link: page },
    { message_type: 102, content: joinRecord(firstRecord), msg_nodes: [{ ...element(), message_type: 3, ark_data: share }] }),
];
// R2 的下载结果用 A/B/C 表示模拟文件内容，- 表示该位置没有本地文件。
// 只比较同一事件。直接复用 R0 的同图与签名轮换，不重复计入样本总数。
const named = id => ({ ...image(id), filename: 'same.jpg' });
const noUrl = { content_type: 'image/jpeg', filename: 'same.jpg' };
const large = { ...named('A'), size: 300 * 1024 * 1024 };
function mediaCase(label, direct, quoted, expected, requests, positions, extra = {}) {
  return sample(label, quoted.length ? [{ msg_idx: 'A', attachments: quoted }] : [], expected, expected,
    { attachments: direct, ...(!quoted.length ? { message_type: 0, message_scene: { ext: [] } } : {}), ...extra },
    { source: 'R2.1', evidence: '结构合成', media: { requests, positions } });
}
const newMediaSamples = [
  mediaCase('同名两张异图', [named('A'), named('B')], [], '-', 'AB', 'AB'),
  mediaCase('同名首图缺址', [noUrl, named('B')], [], '-', 'B', '-B'),
  mediaCase('引用首图缺址后有图', [], [noUrl, named('B')], '缺址,B', 'B', '-B'),
  mediaCase('本条同图隔位重复', [image('A'), image('B'), named('A')], [], '-', 'AB', 'ABA'),
  mediaCase('无文件名直附图', [{ content_type: 'image/jpeg', url: image('A').url }], [], '-', 'A', 'A'),
  mediaCase('同址第二张声明超限', [named('A'), large], [], '-', 'A', 'A-'),
  mediaCase('同址引用声明超限', [image('A')], [large], 'A', 'A', 'A-'),
  mediaCase('同名首图下载失败', [named('C'), named('B')], [], '-', 'CB', '-B'),
  mediaCase('签名轮换但规格变化', [image('A')], [{ ...image('A'), url: image('A').url + '2&size=small' }],
    'A', 'AA', 'AA'),
  mediaCase('本条与引用各有多图', [image('A'), image('B')], [named('B'), noUrl, named('A')], 'B,缺址,A', 'AB', 'ABB-A'),
];
export const mediaSamples = [
  ...original.filter(s => ['本条引用同图', '同图签名轮换'].includes(s.label))
    .map(s => ({ ...s, media: { requests: 'A', positions: 'AA' } })),
  ...newMediaSamples,
];

// R0.2 电脑 QQ 实测结构重建（G1–G5）。不含真实标识、标记、原文、文件名、地址或原始载荷。
const sized = (id, content_type, ext, width, height) => ({
  content_type, filename: id + '.' + ext, width, height,
  url: 'https://multimedia.nt.qq.com.cn/download?fileid=' + id + '&rkey=synthetic',
});
const png = (id, width, height) => sized(id, 'image/png', 'png', width, height);
const gif = (id, width, height) => sized(id, 'image/gif', 'gif', width, height);
const parallelText = parallel({ message_type: 0, content: '示例' });
function sampledCase(label, elements, baseline, target, extra = {}, options = {}) {
  return sample(label, elements, baseline, target, extra, { source: 'R0.2 电脑 QQ', evidence: '实测结构重建', ...options });
}
export const sampledSamples = [
  sampledCase('电脑QQ双图直附', [], '-', '-', {
    message_type: 0, content: '', message_scene: { ext: ['msg_idx=M1'] },
    attachments: [png('A', 2, 1), png('B', 1, 2)],
  }, { r02: 'G1' }),
  sampledCase('电脑QQ回复双图', [{ message_type: 103, msg_idx: 'A', content: '示例',
    attachments: [png('A', 2, 1), png('B', 1, 2)] }], 'A,B', 'A,B', {
    message_scene: { ext: ['msg_idx=M2', 'ref_msg_idx=A'] }, ...parallelText,
  }, { r02: 'G2' }),
  sampledCase('电脑QQ二次引用', [{ content: '示例' }], '-', '-', {
    message_scene: { ext: ['msg_idx=M3', 'ref_msg_idx=TMP_A'] }, ...parallelText,
  }, { r02: 'G3' }),
  sampledCase('电脑QQ回复双图并重附A', [{ message_type: 103, msg_idx: 'A', content: '示例',
    attachments: [png('A', 2, 1), png('B', 1, 2)] }], 'A,B', 'A,B', {
    message_scene: { ext: ['msg_idx=M4', 'ref_msg_idx=A'] }, attachments: [png('C', 2, 1)], ...parallelText,
  }, { r02: 'G4' }),
  sampledCase('电脑QQ动图贴纸与普通图混排', [], '-', '-', {
    message_type: 0, content: '前' + face(6, '0') + '中后', message_scene: { ext: ['msg_idx=M5'] },
    attachments: [gif('A', 1, 1), png('B', 1, 2)],
  }, { r02: 'G5' }),
];

export const allSamples = [...samples, ...nodeSamples, ...boundarySamples, ...inlineSamples, ...faceSamples, ...recordSamples, ...cardSamples, ...newMediaSamples, ...sampledSamples];

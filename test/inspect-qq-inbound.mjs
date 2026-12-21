// node test/inspect-qq-inbound.mjs  仅离线合成事件，不打印原始值或异常正文。
import { allSamples } from './qq-inbound.fixture.mjs';
import { replay } from './qq-inbound-replay.mjs';

console.log('样例\t批次或来源/证据\t作用域\tSDK索引/图\t当前索引\t引用图(基线→当前→目标)\t影子附件行\t现行决定\t节点影子\t节点/附件位置\t引用附件数(现/影)\t作者证据\t内联(已定位/未标注/异常/逆序)\t表情(总数/贴纸/关联)\t记录(条目/附件/重复)\t卡片(总数/无标题/链接/封面/限用附件)\t槽位\t地址命中出口\t备注');
for (const sample of allSamples) {
  try {
    const r = await replay(sample);
    const n = r.nodeComparison;
    console.log([sample.label, sample.source + '/' + sample.evidence, sample.scope, r.sdkIndex + '/' + r.sdk, r.index,
      [sample.baseline, r.buddy, sample.target].join('→'), r.comparison ? r.trial : '未比较', r.reason, n.reason,
      n.nodes + '/' + n.occurrences, n.current + '/' + n.shadow, n.author, [n.positioned, n.unplaced, n.unresolved, n.reversed].join('/'),
      [n.faces, n.stickers, n.linkedStickers].join('/'), [n.records, n.recordFiles, n.repeated].join('/'),
      [n.cards, n.untitled, n.links, n.previews, n.restricted].join('/'), r.slots, r.leaks.join(',') || '-',
      [n.fromCache && '现行缓存补图', n.temporary && '临时索引', sample.review, r.prior && '命中旧条目', r.expired && '过期命中'].filter(Boolean).join(',') || '-'].join('\t'));
  } catch {
    console.error(sample.label + '\t回放失败');
    process.exitCode = 1;
  }
}

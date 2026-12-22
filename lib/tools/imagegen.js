/** 模型只能准备请求。确认码及真正的 API 调用在 QQ 传输层处理。 */
const styles = [
  ['风景', '暮色山谷，远处暖灯映在湖面，层叠山脊，蓝紫与杏色的柔和对比，宽银幕构图'],
  ['插画', '绘本插画，主角在前景偏左，水彩纸肌理，柔和侧光，留白讲故事'],
  ['头像', '方形头像，单一主体居中，简洁轮廓，柔光渐变背景，缩小后仍清晰'],
  ['摄影', '纪实摄影，35mm 视角，清晨逆光，自然颗粒，捕捉动作发生前的瞬间'],
  ['海报', '竖版海报，大色块与几何剪影，主视觉靠下，上方留出标题空间'],
  ['产品', '棚拍静物，磨砂桌面，柔光箱勾勒边缘，浅色背景与自然投影'],
];
const prompt = { type: 'string', minLength: 1, maxLength: 1500 };
const slot = { type: 'string', enum: ['portrait', 'fullBody'] };
const imageNumber = { type: 'integer', minimum: 1 };
const output = {
  schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  render: (_args, result) => [{ type: 'text', text: result.text }],
};
function tool(name, description, properties, required, execute) {
  return { name, description, parameters: { type: 'object', properties, required, additionalProperties: false }, output, execute };
}

export function createImageTools({ prepare, getAvatar }) {
  return [
    tool('qqbot_send_image_card', [
      '向当前 QQ 会话发送本人绘图确认卡片。普通聊天不要调用，不确定先追问。只有本人确认才绘图。',
      'create 新建。普通文生图提供 prompts；若要画机器人自己（如「画一张你吃饺子的图」「画你自己」），即使没有用户附图，也应直接传 botReference="portrait"（需要全身造型时选 fullBody）来复用本机器人预设参考形象，无需传 references。改图用 references 选择本轮素材，改成你时追加 botReference=portrait；若提示未设置预设形象，可省略 botReference 并在 prompts 中按当前人设/人格卡外貌描写继续创作。',
      'update 修改本人草稿，保留未改动的图片和提示词细节。只改画风只传 action、prompts。多图时在提示词里用图号说明各图用途，用户的构图要求优先。',
      '替换已有某张图用 replace（replace.number 是草稿图号，replace.image 是本轮新素材编号）。',
      '保留已有图并补充/新增参考图用 add（add.image 是本轮新素材编号，add.position="first" 可插为图1原图，默认 last 追加到末尾），不要用 replace 覆盖已有图。',
      '例如替换图2调用 {"action":"update","replace":{"number":2,"image":1}}；保留现有图并补一张原图到图1调用 {"action":"update","add":{"image":1,"position":"first"},"prompts":[...]}。',
    ].join(''), {
      action: { type: 'string', enum: ['create','update'] },
      prompts: { type: 'array', minItems: 1, maxItems: 4, items: prompt, description:'完整提示词数组。仅换图或补图可省略。' },
      references: { type: 'array', minItems: 1, maxItems: 4, items: imageNumber, description:'仅 create 使用。' },
      botReference: { ...slot, description:'仅 create 使用，加载本机器人预设形象（画自己时可不传 references 单独使用；改图时追加到参考图末尾）。用户提供新角色图时用 replace.image 或 add.image。' },
      replace: { type: 'object', additionalProperties: false, required: ['number'],
        description:'仅 update 使用，替换草稿中的某张已有图。新图片用 image，切换预设用 botReference，二选一；不能与 add 同传。',
        properties: { number: imageNumber, image: imageNumber, botReference: slot } },
      add: { type: 'object', additionalProperties: false,
        description:'仅 update 使用，保留现有参考图并追加一张新图（总数最多 4 张）。新图片用 image，预设形象用 botReference，二选一；position 可选 first（插为图1原图）或 last（默认追加到末尾）；不能与 replace 同传。',
        properties: { image: imageNumber, botReference: slot, position: { type: 'string', enum: ['first', 'last'] } } },
    }, ['action'], (args, exec) => prepare('qqbot_send_image_card', args, exec)),
    ...(getAvatar ? [tool('qqbot_get_avatar', '仅在本轮群聊发言人明确要求用本人头像绘图时获取。成功后调用 qqbot_edit_image 并设 useAvatar=true。只想看头像请用 qqbot_view_avatar。', {}, [], getAvatar)] : []),
    tool('qqbot_generate_image', '准备纯文生图（不带参考图）。若要画机器人自己且需要复用预设参考形象，请改用 qqbot_send_image_card 或 qqbot_edit_image 并传 botReference="portrait"（全身用 fullBody）。prompts 每项生成一张，默认只传一项，仅在用户明确要求多张时批量。用户确认后自动发图，不要自行发送。',
      { prompts: { type: 'array', minItems: 1, maxItems: 4, items: prompt } }, ['prompts'],
      (args, exec) => prepare('qqbot_generate_image', args, exec)),
    tool('qqbot_edit_image', '改图、重绘、合成，或使用本机器人预设参考形象创作。画机器人自己（如「画一张你吃饺子的图」，即使没有用户附图）可直接传 prompt 和 botReference=portrait（全身选 fullBody），省略 references。把表情包改成你时用原图和 botReference=portrait，保持构图、文字和表情；若提示未设置预设形象，可省略 botReference 并在 prompt 中结合人设/人格卡外貌描写。普通改图省略 botReference。根据自然语言从本轮改图编号中选图，按使用顺序填 references。最近第1条是本次之前最新的图片消息。只用本轮列出的编号，指代不清先追问，缺图请用户附图或引用。确认后自动发图。',
      { prompt, botReference: { type: 'string', enum: ['portrait','fullBody'], description: '追加本机器人标准形象或全身形象，不占用用户图片编号' },
        useAvatar: { type: 'boolean', description: '使用本轮 qqbot_get_avatar 已取得的本人头像。需同时用其他图片时显式提供 references。' },
        references: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'integer', minimum: 1 } } }, ['prompt'],
      (args, exec) => prepare('qqbot_edit_image', args, exec)),
    tool('qqbot_find_inspiration', '查找本地绘图提示词灵感，不生成图片。可选主题或风格关键词。',
      { query: { type: 'string' } }, [], args => {
        const query = String(args?.query ?? '').trim();
        const hits = styles.filter(([label, text]) => query.includes(label) || text.includes(query));
        return { text: (hits.length ? hits : styles).map(row => row.join(' · ')).join('\n') };
      }),
  ];
}

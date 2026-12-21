import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  SYSTEM_PROMPT,
  USER_PROMPT,
  ANNOTATE_PROMPT_VERSION,
  hintBlock,
  buildChatRequest,
  parseAnnotationContent,
  extractContent,
  classifyError,
  httpClass,
  configErrorText,
  isEndpointSupportedImage,
  AnnotationParseError,
} from '../../src/services/annotateFormat.js';

const CFG = { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' };
const sticker = (mimeType = 'image/png') => ({ mimeType });

test('请求形状：url/method/headers/temperature/prompt 双消息/无 response_format/中文', () => {
  const { url, init } = buildChatRequest(sticker(), 'QUJD', CFG, undefined);
  assert.equal(url, 'https://api.test/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers.authorization, 'Bearer sk-x');

  const body = JSON.parse(init.body);
  assert.equal(body.model, 'deepseek-flash');
  assert.equal(body.temperature, 0.2);
  assert.equal('response_format' in body, false, '不携带 response_format（D9）');
  assert.deepEqual(body.messages[0], { role: 'system', content: SYSTEM_PROMPT });
  assert.equal(body.messages[1].role, 'user');
  assert.deepEqual(body.messages[1].content[0], { type: 'text', text: USER_PROMPT });
  assert.equal(body.messages[1].content[1].type, 'image_url');
  assert.equal(init.signal, undefined, 'signal 透传（注入 AbortController）');

  // JSON 指令与三件套形状样例在 user 文本；prompt 全中文（REQ 3.2）
  for (const marker of ['JSON', 'tags', 'description', 'ocr']) assert.ok(USER_PROMPT.includes(marker), USER_PROMPT);
  assert.ok(/\p{Script=Han}/u.test(SYSTEM_PROMPT) && /\p{Script=Han}/u.test(USER_PROMPT), 'prompt 含中文');
});

/**
 * B72（评审 round 2 N2）：思考强度的 provider 门控必须有机验锚。
 *
 * 为什么需要：`buildChatRequest` 是共享请求构造器，用户可在设置页把 baseUrl/model
 * 改成任意 OpenAI 兼容端点。`reasoning_effort` 对不支持的端点是未定义字段（可能 400 ⇒
 * 标注全断），所以只对 DeepSeek 发。上面那条形状用例的 CFG 恰是 deepseek-flash ⇒
 * 门控被删/被反转都不会让它变红 —— 本条补上两侧锚。
 */
test('B72 门控：DeepSeek 携带 reasoning_effort=max，非 DeepSeek 端点不带', () => {
  // ① DeepSeek（model 命中）
  const ds = JSON.parse(buildChatRequest(sticker(), 'QUJD', CFG, undefined).init.body);
  assert.equal(ds.reasoning_effort, 'max', 'DeepSeek 必须显式 max（默认只有 high）');

  // ② 非 DeepSeek（baseUrl/model 都不命中）—— 不得携带
  const other = { baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', apiKey: 'tp-x', model: 'mimo-v2.6-pro' };
  const om = JSON.parse(buildChatRequest(sticker(), 'QUJD', other, undefined).init.body);
  assert.equal('reasoning_effort' in om, false, '非 DeepSeek 端点不得携带（400 风险）');

  // ③ baseUrl 命中但 model 不同 —— 仍算 DeepSeek（自建代理同理）
  const proxy = { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-x', model: 'deepseek-v4-pro' };
  const pm = JSON.parse(buildChatRequest(sticker(), 'QUJD', proxy, undefined).init.body);
  assert.equal(pm.reasoning_effort, 'max');
});


test('B23 定稿锚：新正文锚在位（画面+用途并列）、旧方向句灭失、保留约束逐条在位', () => {
  const newAnchors = ['你是表情包检索标注器', '画面词至少 1 项', '用途词至少 1 项', '第 1 句写画面', '两类顺序不限'];
  for (const m of newAnchors) assert.ok(SYSTEM_PROMPT.includes(m) || USER_PROMPT.includes(m), `缺锚: ${m}`);
  const keptAnchors = ['禁止画面风格词', '用上位词', '近义词只留一个', 'scratch', 'ocr：图上文字原样转录', '不要编造故事'];
  for (const m of keptAnchors) assert.ok(SYSTEM_PROMPT.includes(m) || USER_PROMPT.includes(m), `缺保留锚: ${m}`);
  assert.equal(SYSTEM_PROMPT.includes('目标不是描述画面'), false, '旧方向句（不描述画面）灭失');
  assert.equal(USER_PROMPT.includes('前 2~3 个必须是用法/语境词'), false, '旧顺序律（用途词前置）灭失');
  assert.equal(SYSTEM_PROMPT.includes('你是表情包标注助手'), false, '旧 SYSTEM 正文灭失');
  assert.equal(USER_PROMPT.includes('夜猫子'), false, 'B11 示例标签已换（画面/用途双类示例）');
  assert.equal(USER_PROMPT.includes('上班偷偷刷手机'), false, '旧 USER 示例灭失');
});

test('ANNOTATE_PROMPT_VERSION 导出钉死 b12（唯一权威常量）', () => {
  assert.equal(ANNOTATE_PROMPT_VERSION, 'b12');
});

test('版本-正文 golden 共变：正文或常量单改未同步 golden 即红（漏 bump 显性失败）', () => {
  const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
  assert.deepEqual(
    { version: ANNOTATE_PROMPT_VERSION, system: sha(SYSTEM_PROMPT), user: sha(USER_PROMPT) },
    {
      version: 'b12',
      system: 'ecf7888b6a486ccbdc5d86d40f893a716760547b6682a08082a9693be332fa81',
      user: '2b9504be765687084c4edda5f296811900ece1807f3954ab6a3f01d9fd024d20',
    },
    'golden 不匹配：prompt 正文或版本常量已改，须同提交更新 golden（B11 评审 #7 共变闸）',
  );
});

test('image_url data URL：按 mimeType 拼装（GIF 断言 data:image/gif 前缀）', () => {
  const b64 = 'AAAB';
  for (const [mime, prefix] of [
    ['image/png', 'data:image/png;base64,'],
    ['image/jpeg', 'data:image/jpeg;base64,'],
    ['image/gif', 'data:image/gif;base64,'],
  ]) {
    const { init } = buildChatRequest(sticker(mime), b64, CFG);
    const body = JSON.parse(init.body);
    assert.equal(body.messages[1].content[1].image_url.url, `${prefix}${b64}`, mime);
  }
});

test('解析容错容错①②：围栏剥离 + 首末大括号截取（前后杂散文字）', () => {
  const expect = { tags: ['摸鱼'], description: 'd', ocr: 'o' };
  const json = '{"tags":["摸鱼"],"description":"d","ocr":"o"}';
  assert.deepEqual(parseAnnotationContent(`\`\`\`json\n${json}\n\`\`\``), expect);
  assert.deepEqual(parseAnnotationContent(`\`\`\`\n${json}\n\`\`\``), expect);
  assert.deepEqual(parseAnnotationContent(`好的，以下是标注：${json} 希望有帮助`), expect);
});

test('解析容错③：tags 缺失/非数组/空数组/含空项后为空/非字符串项 → 解析类', () => {
  const cases = [
    '{"description":"d","ocr":"o"}',
    '{"tags":"摸鱼","description":"d"}',
    '{"tags":[]}',
    '{"tags":["  ",""]}',
    '{"tags":[1,2]}',
    '完全不是 JSON',
  ];
  for (const content of cases) {
    assert.throws(() => parseAnnotationContent(content), AnnotationParseError, content);
  }
});

test('解析容错：tags 去空白滤空项后规整为非空字符串数组', () => {
  const r = parseAnnotationContent('{"tags":["  摸鱼 ","","打工人"],"description":"d","ocr":"o"}');
  assert.deepEqual(r.tags, ['摸鱼', '打工人']);
});

test('缺省兜底：ocr/description 缺失或非字符串 → \'\'（S3 1/20 偶发缺 ocr）', () => {
  const r = parseAnnotationContent('{"tags":["摸鱼"]}');
  assert.equal(r.ocr, '');
  assert.equal(r.description, '');
  const r2 = parseAnnotationContent('{"tags":["摸鱼"],"description":42,"ocr":["x"]}');
  assert.equal(r2.ocr, '');
  assert.equal(r2.description, '');
});

test('extractContent：content 缺失/非字符串/空 → 解析类（边界裁决：空归 parse）', () => {
  for (const json of [{}, { choices: [] }, { choices: [{ message: {} }] }, { choices: [{ message: { content: 42 } }] }, { choices: [{ message: { content: '' } }] }]) {
    assert.throws(() => extractContent(json), AnnotationParseError, JSON.stringify(json));
    assert.equal(classifyError(new AnnotationParseError()), 'parse');
  }
  assert.equal(extractContent({ choices: [{ message: { content: '文本' } }] }), '文本');
});

test('classifyError：解析类/HTTP status/Abort/fetch reject 映射四类', () => {
  assert.equal(classifyError(new AnnotationParseError()), 'parse');
  const abort = new DOMException('超时', 'AbortError');
  assert.equal(classifyError(abort), 'network', '超时(Abort) 归网络类');
  assert.equal(classifyError(new TypeError('fetch failed')), 'network', 'fetch reject 归网络类');
  for (const [status, cls] of [[400, 'refusal'], [403, 'refusal'], [422, 'refusal'], [401, 'config'], [404, 'config'], [402, 'config'], [429, 'overload'], [500, 'network'], [502, 'network'], [503, 'overload'], [504, 'network']]) {
    const err = new Error(`HTTP ${status}`);
    err.status = status;
    assert.equal(classifyError(err), cls, `HTTP ${status}`);
  }
});

test('B49 #85 config 错误文案按状态给下一步（402 欠费 / 404 端点 / 401 原样 / 其余兜底）', () => {
  assert.equal(configErrorText(401), 'Key 无效或过期', '401 原字面零改');
  assert.equal(configErrorText(402), '账号余额不足或未开通（去服务商充值）', '402 = 欠费最常见，须给充值指引');
  assert.equal(configErrorText(404), '接口地址不对（检查设置页的 API 地址）', '404 = 端点写错，须指回设置页');
  assert.equal(configErrorText(405), 'HTTP 405', '无确定指引的状态保留裸码，不编造建议');
  assert.equal(configErrorText(undefined), 'HTTP ', '无状态码时仍是兜底形（与 B34 前一致）');
});

test('httpClass：B34 分级（过载 429/503 · 网络 其余 5xx · 内容拒 400/403/422 · 配置其余）', () => {
  assert.equal(httpClass(429), 'overload');
  assert.equal(httpClass(503), 'overload');
  assert.equal(httpClass(500), 'network');
  assert.equal(httpClass(502), 'network');
  assert.equal(httpClass(504), 'network');
  assert.equal(httpClass(599), 'network');
  assert.equal(httpClass(400), 'refusal');
  assert.equal(httpClass(403), 'refusal');
  assert.equal(httpClass(422), 'refusal');
  assert.equal(httpClass(401), 'config');
  assert.equal(httpClass(404), 'config');
  assert.equal(httpClass(405), 'config');
});

test('B76 备注块缺席：记录无 userHint 键 / 空串 / 纯空白 ⇒ user content 恰两块且逐字等于今日请求', () => {
  const expect = [
    { type: 'text', text: USER_PROMPT },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
  ];
  assert.deepEqual(JSON.parse(buildChatRequest(sticker(), 'QUJD', CFG, undefined).init.body).messages[1].content, expect, '缺键');
  for (const userHint of ['', '   \n ']) {
    const body = JSON.parse(buildChatRequest({ mimeType: 'image/png', userHint }, 'QUJD', CFG, undefined).init.body);
    assert.deepEqual(body.messages[1].content, expect, `userHint=${JSON.stringify(userHint)} 零行为变`);
  }
});

test('B76 备注块在场：备注非空 ⇒ 三块，第 2 块为备注块（含 trim 后原文）、图片仍末位', () => {
  const body = JSON.parse(buildChatRequest({ mimeType: 'image/png', userHint: '  猫在开会  ' }, 'QUJD', CFG, undefined).init.body);
  const content = body.messages[1].content;
  assert.equal(content.length, 3);
  assert.deepEqual(content[0], { type: 'text', text: USER_PROMPT }, '规则块仍首位且零改');
  assert.equal(content[1].type, 'text');
  assert.equal(content[1].text, hintBlock('猫在开会'), '定稿文本逐字（落库值与请求块同源 = trim 后）');
  assert.ok(content[1].text.includes('猫在开会'), '备注原文入请求');
  assert.equal(content[2].type, 'image_url', '图片保持末位');
  assert.equal(content[2].image_url.url, 'data:image/png;base64,QUJD');
});

const u8 = (...bytes) => new Uint8Array(bytes);
const ascii = (s) => new TextEncoder().encode(s);
/** HEIC/AVIF 容器头：4 字节盒长 + 'ftyp' + 品牌（ftyp 从偏移 4 起） */
const ftyp = (brand) => {
  const bytes = u8(0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, ...ascii(brand));
  return bytes;
};

test('isEndpointSupportedImage：端点四格式 magic → true（B8 1.2 白名单，D5 魔数为准）', () => {
  const cases = [
    [u8(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46), 'JPEG FF D8 FF'],
    [u8(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), 'PNG 89 50 4E 47'],
    [ascii('GIF89a\x00\x00\x00'), 'GIF GIF8'],
    [ascii('RIFF\x24\x00\x00\x00WEBPVP8 '), 'WEBP RIFF@0 + WEBP@8'],
  ];
  for (const [bytes, name] of cases) {
    assert.equal(isEndpointSupportedImage(bytes), true, name);
  }
});

test('isEndpointSupportedImage：白名单补集 → false（ftyp HEIC/AVIF/BMP/TIFF/短字节/损坏）', () => {
  const cases = [
    [ftyp('heic'), 'ftypheic（64 张实测拒收字节头）'],
    [ftyp('heix'), 'ftypheix（HEIC 家族变体）'],
    [ftyp('avif'), 'ftypavif（AVIF）'],
    [ascii('BM\x36\x00\x00\x00\x00\x00'), 'BMP'],
    [u8(0x49, 0x49, 0x2a, 0x00, 0x08, 0x00), 'TIFF 小端'],
    [u8(0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x08), 'TIFF 大端'],
    [new Uint8Array(0), '空字节'],
    [u8(0xff, 0xd8), 'JPEG 截断短字节'],
    [ascii('RIFF'), 'RIFF 仅 4 字节（WEBP@8 越界）'],
    [ascii('RIFF\x04\x00\x00\x00WAVEfmt '), 'RIFF 但 @8 非 WEBP'],
    [u8(0x00, 0x01, 0x02, 0x03, 0x04, 0x05), '损坏杂字节'],
  ];
  for (const [bytes, name] of cases) {
    assert.equal(isEndpointSupportedImage(bytes), false, name);
  }
  assert.equal(isEndpointSupportedImage([0xff, 0xd8, 0xff]), false, '非 Uint8Array → false');
});

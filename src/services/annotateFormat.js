/**
 * 标注格式层（纯函数，零 IO）：prompt 定稿 + 请求构造 + JSON 容错解析 + 错误分类。
 * 边界裁决（2026-10-01）：HTTP 200 + content 空/非字符串/非 JSON 一律解析类（重试 1 次、计 parse-storm）；
 * refusal 类只由 HTTP 4xx 明确拒答映射（400/403/422，不重试、直接 failed）。
 */
import { joinUrl } from './providerConfig.js';

/**
 * prompt 定稿（B23 §1.3 权威文本，逐字落地）：画面词与用途词并列的四键 JSON（scratch/tags/description/ocr），
 * 不携带 response_format（D9）。版本 bump 与 prompt 文本同提交（b12 = B72 批号；b11.2 = 上版）。
 */
export const ANNOTATE_PROMPT_VERSION = 'b12';

export const SYSTEM_PROMPT = '你是表情包检索标注器。目标是让这张图能被搜到——既写出图里的关键人物与要素（画面词），也写出它的用法与语境（用途词）。只输出一个 JSON 对象，不要输出解释、前缀或代码围栏。';

export const USER_PROMPT = [
  '为这张表情包生成检索标注。先输出一个 scratch 字段完成三步分析（这一段会被程序丢弃）：①识别画面里的关键人物与要素（谁/什么、在哪、在做什么）与图上文字；②判断这张图通常在什么语境下发、发的人想表达什么；③把①②转成用户会输入的搜索短词——画面词与用途词都要。',
  '',
  '输出 JSON 四个字段：',
  'scratch：按上述三步写出分析（1~3 句，中文）',
  'tags：3~6 个中文标签，每项 2~4 字，按重要性排序。两类都要有：画面词至少 1 项——角色/人物、物品、场景、表情动作（如：水獭、猫、火锅、翻白眼）；**图上文字/字幕里的关键内容也算画面词**（如：字幕、对话框、「好色哦」）；用途词至少 1 项——用法或语境（如：怼人、催他、尴尬、卖萌、求原谅、吃瓜、摸鱼）。两类顺序不限，用途词不必排在前面。',
  '  禁止画面风格词（黑白、彩色、截图、水印、表情包）；',
  // ── b12（B72）三条规则 ──
  // ① 旧版「认不准的角色/动物用上位词」导致配角/作品名专名全丢（实测 high 只到「罗斯」级，
  //    max 能抓到「贾志国」「爱宠大机密」「Hello Kitty」）—— 改为专名优先
  // ③ 旧版只把图上文字放进 ocr，导致「字幕」这类要素丢掉 —— 改为也算画面词
  // ② 简体归口 + 专名保留源语言（用户 2026-10-27 21:02 / 21:09 裁定）
  '  **能确认的角色/作品名必须写真名**（如：皮卡丘、空洞骑士、大黄蜂）——名称是最有价值的检索词；只有确实认不出时才用上位词（动物、卡通人物）。拿不准是不是这个名字，就用上位词，不要编；',
  '  **统一用简体中文**：图上或你想写的是繁体字，一律转简体（搜「鹦鹉」必须能命中「鸚鵡」的图）；',
  '  **但专有名词保留源语言，不翻译**：日文「ドラえもん」保留日文、英文「Pikachu」保留英文、韩文同理；**若该角色有中文译名且更常被搜（如「哆啦A梦」「皮卡丘」），译名也一并给出**（原名与译名各占一个名额）；',
  '  近义词只留一个（吐槽/无语 二选一）；标签之间不要重复表达同一含义。',
  'description：2~3 句中文。第 1 句写画面：图里是谁或什么、在做什么、在哪（如「深夜躺在床上刷手机的人」）；后面 1~2 句从「这张图拿来发什么」的角度写：表达什么情绪或意思、什么场景下发给人。看不出特殊梗就写准确的情绪/用途，不要编造故事。',
  'ocr：图上文字原样转录（保留换行、繁简原样、外语原样），没有文字则为空字符串。注：ocr 只做转录不改写，繁体保留原形——检索靠 tags 的简体版本兼顾，两面不矛盾。',
  '',
  '示例（学格式与思路，禁止照抄内容）：',
  '{"scratch":"①画面是深夜床上躺着刷手机的人；②语境是失眠/熬夜党自嘲；③可搜的画面词有 深夜、被窝、玩手机，用途词有 失眠、熬夜、破防","tags":["深夜","被窝","玩手机","失眠","熬夜","破防"],"description":"深夜窝在床上刷手机。失眠或熬夜时拿来自嘲、配文「又熬到这个点」。","ocr":""}',
].join('\n');

/** 解析类错误标记（classifyError 识别为 'parse'，1.8 表） */
export class AnnotationParseError extends Error {
  constructor() {
    super('标注返回解析失败');
    this.name = 'AnnotationParseError';
  }
}

/**
 * 请求实际携带的思考强度（`'max'` | `null` · B74 §1.2「单源」）：
 * 只对 DeepSeek 发 `reasoning_effort`（B72 评审 #4）—— 用户可在设置页把 baseUrl/model 改成任意 OpenAI
 * 兼容端点，对不支持该参数的端点无条件发送有 400 风险（导致标注全断），所以按端点/模型名判定。
 * `buildChatRequest` 与请求日志的 `effort` 字段同用这一处判定：判定抄两处，改一处就漂。
 */
export function reasoningEffortFor(cfg) {
  const isDeepseek = /deepseek/i.test(cfg?.baseUrl ?? '') || /deepseek/i.test(cfg?.model ?? '');
  return isDeepseek ? 'max' : null;
}

/**
 * 图片备注块文本（B76 §2.3 定稿）：备注作为独立 text 块紧跟规则块，图片块仍末位。
 * 规则块是「怎么标」的规则、备注是「这张图是什么」的线索 —— 语义不同，故并列不覆盖。
 * @param {string} hint 已 trim 的非空备注
 * @returns {string}
 */
export function hintBlock(hint) {
  return `这张图的备注（用户提供，标注时优先采信）：\n${hint}`;
}

/**
 * 构造 Chat Completions 请求（1.3 形状）
 * @param {{ mimeType: string, userHint?: string }} sticker 整条记录（备注字段 `userHint` 由此读）
 * @param {string} base64 图片字节的 base64
 * @param {{ baseUrl: string, apiKey?: string, model: string }} cfg vision 配置
 * @param {AbortSignal} [signal] 超时控制器（缺省 90s · B77 §2.4；可注入）
 * @returns {{ url: string, init: object }}
 */
export function buildChatRequest(sticker, base64, cfg, signal) {
  // B74：思考强度判定收到 `reasoningEffortFor` 单源（本批只抽判定，发送语义零改）
  const effort = reasoningEffortFor(cfg);
  const bodyFields = {
    model: cfg.model,
    temperature: 0.2,
  };
  if (effort) {
    // 依据（15 张 × 4 模型实测）：max 能抓到 high 抓不到的配角/作品名专名
    //（贾志国 / 我爱我家 / 爱宠大机密 / Hello Kitty / 剧团一人），成本约 2.2 倍 token。
    // 注：思考模式下 temperature 被服务端忽略，保留仅为兼容非思考模型。
    bodyFields.reasoning_effort = effort;
  }
  // B76：记录备注作为独立 text 块插在规则块之后、图片之前；空／缺键 ⇒ user content 为两块、逐字等于今日请求
  const hint = String(sticker?.userHint ?? '').trim();
  const content = [
    { type: 'text', text: USER_PROMPT },
    ...(hint === '' ? [] : [{ type: 'text', text: hintBlock(hint) }]),
    { type: 'image_url', image_url: { url: `data:${sticker.mimeType};base64,${base64}` } },
  ];
  return {
    url: joinUrl(cfg.baseUrl, 'chat/completions'),
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey ?? ''}`,
      },
      body: JSON.stringify({
        ...bodyFields,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content },
        ],
      }),
      signal,
    },
  };
}

/**
 * 响应面抽取：choices[0].message.content 缺失/非字符串/空 → 解析类（不猜不截）
 * @returns {string}
 */
export function extractContent(json) {
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content === '') throw new AnnotationParseError();
  return content;
}

/**
 * JSON 容错解析与字段规整（1.3 四步，顺序固定）：
 * ① 剥 ```json / ``` 代码围栏 ② 截取首个 { 至末个 } 再 JSON.parse ③ 字段规整 ④ 响应面（extractContent）
 * tags 必须为非空字符串数组（去空白、滤空项后 ≥1），否则解析类；description/ocr 缺失或非字符串兜底 ''。
 * @returns {{ tags: string[], description: string, ocr: string }}
 */
export function parseAnnotationContent(content) {
  if (typeof content !== 'string') throw new AnnotationParseError();
  let text = content.trim();
  text = text.replace(/^```(?:json)?[ \t]*\r?\n?/i, '').replace(/\r?\n?```[ \t]*$/i, '');

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new AnnotationParseError();
  let json;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new AnnotationParseError();
  }

  const raw = json && typeof json === 'object' ? json : {};
  if (!Array.isArray(raw.tags) || raw.tags.some((t) => typeof t !== 'string')) {
    throw new AnnotationParseError();
  }
  const tags = raw.tags.map((t) => t.trim()).filter((t) => t.length > 0);
  if (tags.length === 0) throw new AnnotationParseError();

  return {
    tags,
    description: typeof raw.description === 'string' ? raw.description : '',
    ocr: typeof raw.ocr === 'string' ? raw.ocr : '',
  };
}

/**
 * HTTP 状态 → 错误类（B34 分级：过载 429/503 · 网络 其余 5xx · 内容拒 400/403/422 · 配置 401/404 及其他）
 * 429/503 是明确的服务端过载语义（可携带 `Retry-After`），单列 `overload` 以免与「连接被拒/超时」合并处置（B34 §2.3）。
 * @returns {'network'|'overload'|'config'|'parse'|'refusal'}
 */
export function httpClass(status) {
  if (status === 429 || status === 503) return 'overload';
  if (status >= 500) return 'network';
  if (status === 400 || status === 403 || status === 422) return 'refusal';
  return 'config';
}

/**
 * config 类错误的可见文案（B49 · 台账 #85）。`httpClass` 把其余状态（401 / 402 / 404 / 405 / 4xx 其它）
 * 一股脑归 config，但当年只有 401 给了人话，其余的裸状态码直接拼进「已暂停：HTTP 402」——
 * 用户看不出该干什么。只给能确定下一步的两档，其余保留裸状态码兜底（信息不足时不编造建议）。
 * @param {number|undefined} status
 * @returns {string}
 */
export function configErrorText(status) {
  if (status === 401) return 'Key 无效或过期';
  if (status === 402) return '账号余额不足或未开通（去服务商充值）';
  if (status === 404) return '接口地址不对（检查设置页的 API 地址）';
  return `HTTP ${status ?? ''}`;
}

/**
 * 错误归类（1.8）：解析类标记 → parse；带 HTTP status → httpClass；
 * 其余（fetch reject · 超时 Abort）→ network。
 * @returns {'network'|'overload'|'config'|'parse'|'refusal'}
 */
export function classifyError(err) {
  if (err instanceof AnnotationParseError) return 'parse';
  const status = err?.status;
  if (typeof status === 'number') return httpClass(status);
  return 'network';
}

/**
 * 端点四格式 magic 白名单（B8 D5，设计 1.2）：JPEG FF D8 FF · PNG 89 50 4E 47 · GIF GIF8 ·
 * WEBP = RIFF@0 + WEBP@8。魔数为准——登记 mime 撒谎已实证 64/64，mime/扩展名一律不作判据。
 */
const MAGIC_JPEG = [0xff, 0xd8, 0xff];
const MAGIC_PNG = [0x89, 0x50, 0x4e, 0x47];
const MAGIC_GIF = [0x47, 0x49, 0x46, 0x38]; // 'GIF8'
const MAGIC_RIFF = [0x52, 0x49, 0x46, 0x46]; // 'RIFF' @0
const MAGIC_WEBP = [0x57, 0x45, 0x42, 0x50]; // 'WEBP' @8

/** magic 比对：bytes 从 offset 起逐字节等于 sig（长度不足 = false，不越界不抛错） */
function matchesAt(bytes, sig, offset = 0) {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

/**
 * 端点是否收该图片字节（B8 嗅探纯函数，设计 1.2，零 IO）：
 * 白名单命中 → true；余者一律 false——含 ftyp HEIC 家族、AVIF、BMP、TIFF、短字节、损坏字节。
 * 白名单补集天然覆盖一切未知格式（D5：否决枚举 ftyp 品牌——品牌表永远滞后）。
 * @param {Uint8Array} bytes 原图字节（转码前，与 hash 同一次 atob 派生）
 * @returns {boolean}
 */
export function isEndpointSupportedImage(bytes) {
  if (!(bytes instanceof Uint8Array)) return false;
  return matchesAt(bytes, MAGIC_JPEG)
    || matchesAt(bytes, MAGIC_PNG)
    || matchesAt(bytes, MAGIC_GIF)
    || (matchesAt(bytes, MAGIC_RIFF) && matchesAt(bytes, MAGIC_WEBP, 8));
}

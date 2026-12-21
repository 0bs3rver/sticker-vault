/**
 * 纯文本检索（B5 1.2/1.3 · B12 1.3，纯函数 + 查询编排）：文本路 tags/description/ocr 子串四档匹配
 * → 四键字典序（textScore 降 → coverage 降 → breadth 降 → id 字典序升）。检索面 = status='done'
 * 三件套字段，零 IO 零网络；比较器零 dateAdded（REQ 2.4「非最近保存优先」）。
 */
import { visibleStickers } from './albumOpen.js';

/** 文本四档（1.2 表）：tag 全等 / tag 子串 / ocr 子串 / description 子串 */
const TIER_TAG_EXACT = 1.00;
const TIER_TAG_SUB = 0.85;
const TIER_OCR_SUB = 0.80;
const TIER_DESC_SUB = 0.75;

/** 大小写归一（中文无大小写问题，ASCII 小写化归一——比较双侧同折叠） */
function fold(s) {
  return String(s ?? '').toLowerCase();
}

/**
 * 查询归一（1.3）：trim + 空白折叠 + ASCII 小写切 token；空串 → 空 token（不检索，不抛错）
 * @returns {{ raw: string, tokens: string[] }} raw = 归一化完整查询串
 */
export function normalizeQuery(q) {
  const raw = String(q ?? '').trim().replace(/\s+/g, ' ');
  const tokens = raw === '' ? [] : raw.split(' ').map(fold).filter((t) => t.length > 0);
  return { raw, tokens };
}

/**
 * 单 token 对单记录的字段命中面（档位判定与 breadth 的唯一事实源——两处消费、单点定义）：
 * tags = 任一 tag 含 token（全等必含子串 ⇒ tags ⊇ tagExact）· tagExact = 存在全等 tag
 */
function fieldHits(token, record) {
  const tags = Array.isArray(record.tags) ? record.tags : [];
  let tagsHit = false;
  let tagExact = false;
  for (const t of tags) {
    const f = fold(t);
    if (f === token) tagExact = true;
    if (f.includes(token)) tagsHit = true;
  }
  return {
    tags: tagsHit,
    tagExact,
    ocr: fold(record.ocr).includes(token),
    description: fold(record.description).includes(token),
  };
}

/** 命中面 → 单 token 最佳命中档（1.2 表，档位互斥：全等 > tag 子串 > ocr 子串 > 描述子串） */
function tierOf(hits) {
  if (hits.tagExact) return TIER_TAG_EXACT;
  if (hits.tags) return TIER_TAG_SUB;
  if (hits.ocr) return TIER_OCR_SUB;
  if (hits.description) return TIER_DESC_SUB;
  return 0;
}

/** 单 token 对单记录的最佳命中档（= tierOf(fieldHits) 薄封装，textScore 消费面不变） */
function tokenScore(token, record) {
  return tierOf(fieldHits(token, record));
}

/**
 * 文本得分（1.2）：每 token 对每记录取字段最佳命中，多 token OR 命中取 max
 * @param {string[]} tokens 已归一 token
 * @param {object} record
 * @returns {number} 0 = 未命中
 */
export function textScore(tokens, record) {
  let best = 0;
  for (const token of tokens) {
    if (!token) continue;
    const s = tokenScore(token, record);
    if (s > best) best = s;
  }
  return best;
}

/**
 * 次级信号（1.3）：同分块内区分的两个键
 * - coverage = 命中 token 数 / 查询 token 总数（token 命中 = 四档分 > 0）——多词覆盖完整度；
 * - breadth = 被任一 token 命中的内容字段数 ∈ {tags, ocr, description}（0-3）——多面佐证深度。
 * @param {string[]} tokens 已归一 token（非空 token 计入分母）
 * @param {object} record
 * @returns {{ textScore: number, coverage: number, breadth: number }}
 */
export function matchSignals(tokens, record) {
  const fields = { tags: false, ocr: false, description: false };
  let total = 0;
  let hit = 0;
  let best = 0;
  for (const token of tokens) {
    if (!token) continue;
    total += 1;
    const h = fieldHits(token, record); // 唯一事实源：档位与 breadth 同源于一次命中扫描
    const s = tierOf(h);
    if (s > 0) {
      hit += 1;
      if (s > best) best = s;
    }
    if (h.tags) fields.tags = true;
    if (h.ocr) fields.ocr = true;
    if (h.description) fields.description = true;
  }
  const coverage = total === 0 ? 0 : hit / total;
  const breadth = Number(fields.tags) + Number(fields.ocr) + Number(fields.description);
  return { textScore: best, coverage, breadth };
}

/**
 * 同步纯排序检索（1.2/1.3）
 * @param {string} query 查询串（内部归一）
 * @param {Array} records 记录集（内存水合集）
 * @returns {Array<{ sticker: object, textScore: number, coverage: number, breadth: number }>}
 */
export function searchStickers(query, records) {
  const { tokens } = normalizeQuery(query);
  if (tokens.length === 0) return [];

  const out = [];
  for (const r of records) {
    if (r.status !== 'done') continue; // 检索面 = done（D3；pending/failed 无内容字段不入结果）
    const sig = matchSignals(tokens, r);
    if (sig.textScore === 0) continue;
    out.push({ sticker: r, ...sig });
  }

  // 四键字典序（1.3）：textScore 降 → coverage 降 → breadth 降 → id 字典序升。
  // 次级键只在前键相等时比较 = 结构上不跨档翻越；比较器零 dateAdded（REQ 2.4 合规）。
  out.sort((a, b) => (b.textScore - a.textScore)
    || (b.coverage - a.coverage)
    || (b.breadth - a.breadth)
    || (a.sticker.id > b.sticker.id ? 1 : a.sticker.id < b.sticker.id ? -1 : 0));
  return out;
}

/**
 * 查询编排（1.2）：normalize → store 可见记录集（B18 闸③：visibleStickers 只留开放相册 · 未水合 [] 兜底）→ searchStickers；
 * 恒零网络、零 opts（保 async 形状，D5）；searchStickers 纯函数零改（入参已是过滤集，单测纯函数面零迁移）
 * @param {string} query
 * @param {{ getState: Function }} store
 * @returns {Promise<Array<{ sticker: object, textScore: number, coverage: number, breadth: number }>>}
 */
export async function runSearch(query, store) {
  const { tokens } = normalizeQuery(query);
  if (tokens.length === 0) return [];
  const records = visibleStickers(store.getState());
  return searchStickers(query, records);
}

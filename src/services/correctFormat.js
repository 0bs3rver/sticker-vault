/**
 * 编辑面纯函数（B4 1.3 / 1.5 / §2 契约）：tags 分隔解析归一 + 记录构造（rev+1 · 失效先行）+ 无改动判定。
 * 零 IO、零 DOM——切分/归一语义与 B3 1.3 解析侧对称（去空白、滤空项后 ≥1 才合法，空 tags 由保存序 ① 拦截）。
 * 往返前提：标签值不含切分集字符（B3 解析侧产出为单词短语，REQ 3.2 中文词汇）。
 */

/** 切分集（1.3）：「、，,;；/」与空白 */
const TAG_SEPARATORS = /[、，,;；/\s]+/;

/**
 * 切分 + 归一（1.3）：按切分集切开，trim + 滤空项。
 * @param {string} text 编辑框原始输入
 * @returns {string[]} 归一后标签数组（可能为空——空 tags 校验由保存序 ① 判定）
 */
export function splitTagsInput(text) {
  return String(text ?? '')
    .split(TAG_SEPARATORS)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 编辑框初值（1.2/1.3）：`tags.join('、')`——与 splitTagsInput 往返一致。
 * @param {string[]} tags
 * @returns {string}
 */
export function formatTagsForEdit(tags) {
  return (Array.isArray(tags) ? tags : []).join('、');
}

/**
 * 无改动判定（1.3 ②）：归一后 tags 逐项相等 且 description 相同 → true（保存短路，零写库零外呼）。
 * @param {object} record 最新已保存记录
 * @param {{ tags: string[], description: string }} edits 已归一编辑值
 * @returns {boolean}
 */
export function isSameEdit(record, edits) {
  const curTags = Array.isArray(record?.tags) ? record.tags : [];
  const nextTags = Array.isArray(edits?.tags) ? edits.tags : [];
  if (curTags.length !== nextTags.length) return false;
  if (curTags.some((t, i) => t !== nextTags[i])) return false;
  return String(record?.description ?? '') === String(edits?.description ?? '');
}

/**
 * 编辑记录构造（1.5，保存序 ③）：新内容 + annotationRev+1（?? 0 兜底）+ 失效先行（vector/embeddingVersion=null）
 * + updatedAt=now；hash / ref / dateAdded / status 等身份与状态字段不动（B3 1.2 代数：纠错只改内容代数）。
 * @param {object} record 最新已保存记录
 * @param {{ tags: string[], description: string }} edits 已归一（≥1 项）
 * @param {number} now 内容变更时间戳
 * @returns {object} 新记录
 */
export function buildEditedRecord(record, edits, now) {
  return {
    ...record,
    tags: edits.tags,
    description: edits.description,
    annotationRev: (record.annotationRev ?? 0) + 1,
    vector: null,
    embeddingVersion: null,
    updatedAt: now,
  };
}

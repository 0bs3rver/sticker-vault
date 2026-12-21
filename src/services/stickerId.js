/**
 * 记录身份形状判定单点（B50 · D5）：id 前缀是唯一形状依据。
 * f:<64 位小写 hex> = 导入记录（内容哈希，绑 filesDir/stickers 私有副本）；
 * m:<mediaId>      = 扫描记录（绑系统媒体库，旧链零改）。
 * 为什么按 id 前缀而不按 ref 有没有某个键判：ref 会演进（本批删掉了 albumId/mediaStoreId/relativePath），
 * 按 ref 判会让行为随 ref 形状静默改变——判定就会在未来某次 ref 改动上悄悄翻面。
 * 本模块不判魔数、不推断扩展名：mimeType 与后缀由原生随 importUris 返回（D16 单一真值源，JS 不复制那张表）。
 */

/** 导入记录 id 形状：f: + 64 位小写 hex */
const FILE_ID = /^f:[0-9a-f]{64}$/;

/** 内容哈希形状：64 位小写 hex（文件名的同一标识） */
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * 是否导入记录（f: 形状）
 * @param {unknown} id 记录主键
 * @returns {boolean}
 */
export function isFileId(id) {
  return typeof id === 'string' && FILE_ID.test(id);
}

/**
 * 内容哈希 → 记录主键（导入时构造 id 的唯一入口）
 * @param {string} hash 64 位小写 hex（原生 importUris 返回的 hash）
 * @returns {string} `f:<hash>`
 * @throws {TypeError} hash 不是 64 位小写 hex（形状不对必须当场暴露，不能生成一条猜不回来的 id）
 */
export function fileIdOf(hash) {
  if (typeof hash !== 'string' || !HEX64.test(hash)) {
    throw new TypeError('fileIdOf: hash 须为 64 位小写 hex');
  }
  return `f:${hash}`;
}

/**
 * 记录主键 → 内容哈希（`f:` 记录不必重算 sha256，D4）
 * @param {unknown} id 记录主键
 * @returns {string | null} 64 位小写 hex；非 f: 记录返回 null
 */
export function hashOfId(id) {
  return isFileId(id) ? id.slice(2) : null;
}

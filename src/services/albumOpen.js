/**
 * 相册开放态判定单点（B18 · D1；B50 扩双形状）：开放/可见判断的唯一事实源——标注取件（闸①）、标注出境复验（闸②）、
 * 检索与图库过滤（闸③）、陈旧重标集、进度计数、分享渲染各处共用同一谓词，散写 open 判断必漂移（D1 否决各处自拼）。
 * 纯函数、零 IO、零依赖；store 侧（同步 state）与 storage 侧（现读 getAlbums()）走同一判法。
 * 谓词钉死 row?.open === true（无行 = 关闭 · fail-closed · D4）——「只有勾中的相册」字面诚实边界：
 * 无行/缺行绕不过（缺省可传 = 承诺可被空行绕过，已否决）。测试装置由 seed/fresh 补相册行覆盖（D11）。
 * B50 两形共存：m: 记录照旧按所属相册判，f: 记录（导入来的图）恒判开放——导入是用户逐张点选的结果，
 * 粒度比「勾选整个相册」更细，且没有可关闭的相册对象存在（D5 否决造虚拟相册行）。
 * 判定只此两处：形状问 stickerId.js，开放问本文件；消费点不各自拼分支。
 */
import { isFileId } from './stickerId.js';

/**
 * 开放相册 id 集（闸①取件过滤、闸③可见集共用）
 * @param {Array<{albumId: string, open?: boolean}>} albumRows 相册行（storage.getAlbums() 或 store.albums）
 * @returns {Set<string>} 仅 row.open === true 的 albumId
 */
export function openAlbumIds(albumRows) {
  const open = new Set();
  for (const row of albumRows ?? []) {
    if (row?.open === true) open.add(row.albumId);
  }
  return open;
}

/**
 * 单相册开放判定（闸② fetch 前复验、详情页分享渲染）
 * @param {Array<{albumId: string, open?: boolean}>} albumRows 相册行
 * @param {string} albumId 目标相册
 * @returns {boolean} row?.open === true——无行（未登记/直种/损坏）= false
 */
export function isAlbumOpen(albumRows, albumId) {
  const row = (albumRows ?? []).find((r) => r?.albumId === albumId);
  return row?.open === true;
}

/**
 * 单条记录开放判定（闸①取件、闸②出境复验、陈旧重标集、详情/已移除渲染共用）
 * @param {Array<{albumId: string, open?: boolean}>} albumRows 相册行
 * @param {{ id?: string, ref?: { albumId?: string } } | null | undefined} record sticker 记录
 * @returns {boolean} f: 记录恒真（导入即授权）；其余按所属相册的 open 判（无行 = false）
 */
export function isRecordOpen(albumRows, record) {
  if (isFileId(record?.id)) return true;
  return isAlbumOpen(albumRows, record?.ref?.albumId);
}

/**
 * 记录集按开放态过滤（计数面与检索/图库共用）
 * @param {Array<{albumId: string, open?: boolean}>} albumRows 相册行
 * @param {object[]} rows sticker 记录集
 * @returns {object[]} 开放记录（f: 恒入；m: 按相册）
 */
export function openRecords(albumRows, rows) {
  return (rows ?? []).filter((r) => isRecordOpen(albumRows, r));
}

/**
 * 可见 sticker 过滤集（闸③：search / gallery 渲染快照单点）
 * @param {{ stickers?: object[], albums?: object[] }} state store.getState()（stickers/albums 同源水合）
 * @returns {object[]} 开放记录；stickers 未水合（undefined）→ []（不抛 · AC-5 锚）
 */
export function visibleStickers(state) {
  return openRecords(state?.albums, state?.stickers);
}

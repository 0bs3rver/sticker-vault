/**
 * 消费面派发单点（B50 §2.6 · D10）：按 id 形状把「取字节 / 取缩略图 / 发送参数」分流到私有副本或媒体库。
 * 为什么单点：标注取字节、缩略图渲染、发送三面各写一遍分支必然漂移；新增一种形状时只改这里。
 * 分流只问 isFileId(sticker.id)（D5 判定单点），不看 ref 有没有 mediaStoreId——
 * f: 记录本来就没有那个键，按它判会让 f: 记录静默落进媒体库分支。
 * source 方法形状：readStickerFile({ fileName }) · thumbStickerFile({ fileName }) ·
 * readMedia(mediaId) · getThumbnail(mediaId)（ImportNative / AlbumNative 各自的桥方法）。
 */
import { isFileId } from './stickerId.js';

/**
 * 取原图字节（标注取件面）：f: → 私有文件裸 base64；m: → 媒体库原图
 * @param {{ id: string, ref?: { fileName?: string, mediaStoreId?: number } }} sticker
 * @param {object} source 原生桥（readStickerFile / readMedia）
 * @returns {Promise<string>} base64（NO_WRAP）
 */
export function readBytesFor(sticker, source) {
  if (isFileId(sticker?.id)) return source.readStickerFile({ fileName: sticker.ref?.fileName });
  return source.readMedia(sticker?.ref?.mediaStoreId);
}

/**
 * 取缩略图（渲染面）：f: → 私有文件 data URL；m: → 系统缩略图 data URL
 * @param {{ id: string, ref?: { fileName?: string, mediaStoreId?: number } }} sticker
 * @param {object} source 原生桥（thumbStickerFile / getThumbnail）
 * @returns {Promise<string>} data URL
 */
export function thumbFor(sticker, source) {
  if (isFileId(sticker?.id)) return source.thumbStickerFile({ fileName: sticker.ref?.fileName });
  return source.getThumbnail(sticker?.ref?.mediaStoreId);
}

/**
 * 复制链载荷（ShareNative.copyToClipboard）：两形状恰一 —— file 或 mediaId
 * @param {{ id: string, ref?: { fileName?: string, displayName?: string, mediaStoreId?: number } }} sticker
 * @returns {{ file: string, name: string } | { mediaId: number, name: string }}
 */
export function copyArgsFor(sticker) {
  const name = sticker?.ref?.displayName ?? sticker?.id;
  return isFileId(sticker?.id)
    ? { file: sticker?.ref?.fileName, name }
    : { mediaId: sticker?.ref?.mediaStoreId, name };
}

/**
 * 分享链载荷（ShareNative.shareImage）：两形状恰一 —— file 或 mediaId
 * @param {{ id: string, ref?: { fileName?: string, mediaStoreId?: number } }} sticker
 * @returns {{ file: string } | { mediaId: number }}
 */
export function shareArgsFor(sticker) {
  return isFileId(sticker?.id)
    ? { file: sticker?.ref?.fileName }
    : { mediaId: sticker?.ref?.mediaStoreId };
}

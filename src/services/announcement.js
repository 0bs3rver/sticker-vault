/**
 * 远程公告关闭记忆（B54 设计 1.2 / 2）：内容指纹 + localStorage 去重判定。
 * 判定 = 正文非空 ∧ 指纹 ≠ 已关过的指纹；内容改一个字 ⇒ 指纹变 ⇒ 重新出现。
 * localStorage 缺席 / 读写抛错一律 fail-open（按「没关过」处理，带 console 痕迹）——去重降级不改业务结论。
 */
import { sha256Hex } from '../utils/sha256.js';

/** 已关闭公告的内容指纹（本机记忆，零服务端状态；换设备 / 重装会再出一次） */
export const ANNOUNCEMENT_DISMISSED_KEY = 'sv.announcementDismissed';

/**
 * 公告内容指纹（等值判定用，复用 NIST 向量单测钉死的 sha256Hex）
 * @param {string} text 公告正文
 * @returns {string} 64 位小写 hex
 */
export function announcementHash(text) {
  return sha256Hex(new TextEncoder().encode(text));
}

/**
 * 读已关过的内容指纹
 * @returns {string|null} 无记录 / 不可读 ⇒ null
 */
export function readDismissedHash() {
  try {
    return globalThis.localStorage?.getItem(ANNOUNCEMENT_DISMISSED_KEY) ?? null;
  } catch (err) {
    console.error('读取公告关闭状态失败:', err); // fail-open：公告重复出现（去重降级，不改其它结论）
    return null;
  }
}

/**
 * 记下这条内容「关过」；写失败仅 console.error，不抛
 * @param {string} text 公告正文
 * @returns {void}
 */
export function dismissAnnouncement(text) {
  try {
    globalThis.localStorage?.setItem(ANNOUNCEMENT_DISMISSED_KEY, announcementHash(text));
  } catch (err) {
    console.error('记录公告关闭状态失败:', err); // fail-open：下次打开同文案仍会出（去重降级）
  }
}

/**
 * 是否应显示该公告
 * @param {string} text 公告正文（parseManifest 已 trim）
 * @returns {boolean} 非空且 ≠ 已关过的指纹
 */
export function shouldShowAnnouncement(text) {
  if (!text) return false; // 字段删除 / 置空 ⇒ 公告消失（条目 ④）
  return announcementHash(text) !== readDismissedHash();
}

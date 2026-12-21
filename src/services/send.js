/**
 * 发送编排（B10 桥化改写，设计 1.1 / 1.6 / 1.7）：copySticker / shareSticker / showSendToast。
 * - 能力注入可测（D9/D8）：opts = { source?, copyToClipboard?, shareImage?, toast? }——能力解析 = opts.X ?? source.X，
 *   缺省 getAlbumSource() 对应能力 / showSendToast；能力缺失按 1.6 表落文案（复制缺失=copyFail 引导分享，分享缺失=shareUnsupported）；
 * - 两链零字节（1.1）：载荷 = 桥入参，由 stickerSource 派发（m: → { mediaId, name } / { mediaId }；f: → { file, name } / { file }），
 *   原文件 URI 直通系统侧，JS 不读不解不写位图；
 * - 零写库零 store 触碰（1.1）：只消费 StickerRecord（id 定形状 + ref 取值）；
 * - 失败判定面三分（1.6）：桥读取类错 error='read-media'（ENOENT/EACCESS）· 复制失败 error='clipboard'
 *   （能力缺失 / EBADARGS / ECLIP）· 分享面 'unsupported'（能力缺失 / ESHARE）/ 'share'（其余 reject）；
 *   GIF 文案分派以桥回传真 mime 为准（1.4），粘贴侧失败不可测 → 引导前置（G3）。
 */
import { getAlbumSource } from './albumSource.js';
import { copyArgsFor, shareArgsFor } from './stickerSource.js';

/** §9 文案定案（与 1.6 判定面同源）——运行时单一来源，终态七条即全集 */
const MSG = {
  copyOk: '已复制，回微信长按粘贴',
  copyGif: '已复制 GIF，回微信长按粘贴；若粘贴后不动，请用「分享」发原图',
  copyFail: '复制失败，请用「分享」发送',
  readFail: '图片读取失败，无法发送',
  shared: '已分享',
  shareFail: '分享失败，请用复制',
  shareUnsupported: '分享不可用，请用复制',
};

/**
 * 全局发送轻提示（D5 单一机制）：挂 body（hash 切页不清提示）、role="status"、错误态 .error、3s auto-dismiss。
 * 计时仅呈现层——断言在存续窗口内按文本/类，不依赖墙钟（1.6）。
 * @param {string} text
 * @param {{ error?: boolean }} [opts]
 */
export function showSendToast(text, opts = {}) {
  document.getElementById('send-toast')?.remove(); // 同刻仅一条（连点后者覆盖，无残留状态）
  const el = document.createElement('div');
  el.id = 'send-toast';
  el.setAttribute('role', 'status');
  el.textContent = text;
  if (opts.error) el.classList.add('error');
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

/** 桥 reject 的错误码分流取值（消费侧 err.code 分流面，D9 十码族） */
const codeOf = (err) => (typeof err?.code === 'string' ? err.code : '');

/**
 * 复制贴纸（REQ 2.4 点图默认复制）：source.copyToClipboard(copyArgsFor(sticker)) → 桥回传真 mime → 文案分派。
 * @param {{ id: string, mimeType?: string, ref?: { fileName?: string, displayName?: string, mediaStoreId?: number } }} sticker
 * @param {{ source?: object, copyToClipboard?: Function, toast?: Function }} [opts]
 * @returns {Promise<{ ok: true } | { ok: false, error: 'read-media' | 'clipboard' }>}
 */
export async function copySticker(sticker, opts = {}) {
  const source = opts.source ?? getAlbumSource();
  const copy = opts.copyToClipboard ?? source.copyToClipboard;
  const toast = opts.toast ?? showSendToast;
  if (typeof copy !== 'function') {
    toast(MSG.copyFail, { error: true }); // 能力缺失 → 引导「分享」（1.6；真机桥在位时不可达）
    return { ok: false, error: 'clipboard' };
  }
  let ret;
  try {
    ret = await copy(copyArgsFor(sticker));
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ENOENT' || code === 'EACCESS') {
      toast(MSG.readFail, { error: true }); // 原文件不存在/不可读（1.6）
      return { ok: false, error: 'read-media' };
    }
    toast(MSG.copyFail, { error: true }); // EBADARGS / ECLIP / 其他 → 引导「分享」
    return { ok: false, error: 'clipboard' };
  }
  toast(ret?.mime === 'image/gif' ? MSG.copyGif : MSG.copyOk); // 桥回传真 mime 分派（G3 引导前置）
  return { ok: true };
}

/**
 * 分享贴纸（REQ 2.2 路径 2）：source.shareImage(shareArgsFor(sticker)) → 原生 ACTION_SEND 系统选择器（含微信）。
 * resolve = 选择器已交付系统（REQ 2.2 达成点）；取消不可观测（1.5/D7），无取消文案面。
 * @param {{ id: string, mimeType?: string, ref?: { fileName?: string, displayName?: string, mediaStoreId?: number } }} sticker
 * @param {{ source?: object, shareImage?: Function, toast?: Function }} [opts]
 * @returns {Promise<{ ok: true } | { ok: false, error: 'read-media' | 'unsupported' | 'share' }>}
 */
export async function shareSticker(sticker, opts = {}) {
  const source = opts.source ?? getAlbumSource();
  const share = opts.shareImage ?? source.shareImage;
  const toast = opts.toast ?? showSendToast;
  if (typeof share !== 'function') {
    toast(MSG.shareUnsupported, { error: true }); // 能力缺失（1.6；fixture/浏览器面可达）
    return { ok: false, error: 'unsupported' };
  }
  try {
    await share(shareArgsFor(sticker));
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ESHARE') {
      toast(MSG.shareUnsupported, { error: true }); // 无应用可处理该 mime
      return { ok: false, error: 'unsupported' };
    }
    if (code === 'ENOENT' || code === 'EACCESS') {
      toast(MSG.readFail, { error: true }); // 原文件不存在/不可读
      return { ok: false, error: 'read-media' };
    }
    toast(MSG.shareFail, { error: true }); // EBADARGS / 其他
    return { ok: false, error: 'share' };
  }
  toast(MSG.shared);
  return { ok: true };
}

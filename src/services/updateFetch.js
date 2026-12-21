/**
 * 更新器网络/编码纯助手（B20 拆分 · 设计档 §3.3 · B3 D11 同款裁法）：downloadWithXhr / fetchManifest / toBase64。
 * 动因 = updater.js 改动后实测 307 行 > 300 拆分阈值；三者无状态、签名与行为零改，仅随迁此文件。
 * updater.js 导出面不变（compareVersions / parseManifest / getLatestInfo / checkForUpdate / VERSION_URL 照旧）——
 * 单测 import 面（updater.test.js:4）与 e2e 驱动面（window.__updateCheck）都不动。
 */

/** 缺省下载（XHR 进度，D1）：arraybuffer + onprogress；网络错/非 2xx reject，abort 单独事件（取消与失败由编排分流） */
export function downloadWithXhr(url, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onprogress = (e) => {
      if (e.total > 0) onProgress(e.loaded, e.total);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve(xhr.response)
        : reject(new Error(`下载 HTTP ${xhr.status}`));
    xhr.onerror = () => reject(new Error('下载网络错误'));
    xhr.onabort = () => reject(new Error('下载已取消'));
    if (signal) signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send();
  });
}

/** 拉取清单：缺省 fetch + AbortController 超时（timeoutMs 缺省 8000；失败/超时/非 200 → null 静默） */
export async function fetchManifest(url, timeoutMs, fetchImpl) {
  const doFetch = fetchImpl ?? ((u, init) => globalThis.fetch(u, init));
  const ctrl = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error('拉取超时'));
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([doFetch(url, { signal: ctrl.signal }), timeout]);
    if (!res || !res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** base64（分段拼接防 spread 栈溢出——4MB 块） */
export function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

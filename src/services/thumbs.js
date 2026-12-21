/**
 * 缩略图渲染期派生（D6）：不入库存 URL，渲染期按引用派生，引用失效即不残留 stale 地址。
 * - fixture / 浏览器（本批验收面）：placeholderThumb——由 id + displayName 确定性派生的
 *   SVG data: URL（底色 + 首字），零网络、离线可用（REQ 5.1）；
 * - 原生（Phase B 契约，本批只落 JS 侧）：缩略图经 stickerSource.thumbFor 派发（m: → getThumbnail(mediaId)；
 *   f: → thumbStickerFile({ fileName })）→ base64 转 data: URL；方法缺失 / 抛错 → 同一占位降级（不崩、不留空洞）；
 * - lazyThumbs（B9 视口懒加载，设计 1.3 · D11 共享助手）：渲染路径零取图 await，
 *   进视口才取图（gallery / search 同构复用，否决双份实现）。
 */
import { getAlbumSource } from './albumSource.js';
import { thumbFor } from './stickerSource.js';

/** 底色调色板（确定性取色用，顺序固定保证同 id 同 URL） */
const PALETTE = ['#4f8cff', '#7bd88f', '#f2a35c', '#e06c9f', '#9d7bff', '#56b6c2'];

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 同 sticker（id + displayName）→ 同 URL；纯函数，无网络、无存储 */
export function placeholderThumb(sticker) {
  // StickerRecord 的 displayName 在 ref 内（B1 17 字段形状，顶层无此字段）；顶层字段仅作容错回退
  const name = sticker.ref?.displayName ?? sticker.displayName ?? '';
  const seed = `${sticker.id}|${name}`;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const color = PALETTE[hash % PALETTE.length];
  const first = name.trim().charAt(0) || '?';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120">`
    + `<rect width="120" height="120" fill="${color}"/>`
    + `<text x="60" y="60" fill="#ffffff" font-size="48" font-family="sans-serif"`
    + ` text-anchor="middle" dominant-baseline="central">${escapeXml(first)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/**
 * 渲染期缩略图 URL：形状派生取图（m: → 媒体库原图缩略；f: → 私有副本）→ data: URL；否则占位降级。
 * 形状判断不在此处——一律交给 thumbFor（D10 派发单点）；能力缺失与取图抛错走同一条 catch，
 * 故不另设「source 有没有这个方法」的前置探测（探测等于在这里再判一次形状，形状一变就会静默错判）。
 * @param {{ id: string, displayName?: string, ref?: { fileName?: string, mediaStoreId?: number } }} sticker
 * @param {{ getThumbnail?: (mediaId: number) => Promise<string>, thumbStickerFile?: (args: { fileName: string }) => Promise<string> }} [source]
 */
export async function thumbUrl(sticker, source) {
  try {
    const value = await thumbFor(sticker, source);
    if (typeof value === 'string' && value.length > 0) {
      return value.startsWith('data:') ? value : `data:image/png;base64,${value}`;
    }
  } catch {
    // 能力缺失（方法不在）/ 抛错 → 回落占位（设计 §1.6：不崩、不留空洞）
  }
  return placeholderThumb(sticker);
}

/** 已认领 img（交给某个观察器 / 已进入加载流程）：分批追加对同一容器反复收集时不重复取图（每卡恰一次） */
const claimed = new WeakSet();

/**
 * 视口懒加载取图（B9 设计 1.3 · 接口契约 2）：收集 container 内 '.card[data-id] img:not([src])'，
 * 逐图 IntersectionObserver 进入视口（rootMargin 提前约一屏预取）才取 thumbUrl → img.src（每卡恰一次）；
 * 无 IntersectionObserver → 全部立即逐张加载（正确性优先，仅失懒加载优化）。
 * - 加载中态 = 无 src（样式给底色，非终态）；终态恒 img[src]（REQ 2.4 红线，失败走 thumbUrl 既有占位回落）；
 * - sticker 解析为空（并发移除）→ 跳过加载并 unobserve；
 * - 晚到 promise 只写已脱离文档的 img（isConnected 守卫），无副作用（设计 1.9）；
 * - dispose = 断开观察器 + 清单（释放认领）；调用方在 render 入口（搜索另在每次结果替换前）先调上次 dispose。
 *
 * @param {ParentNode} container 收集作用域
 * @param {(id: string) => (object | undefined)} getSticker 按卡 data-id 解析 sticker（空 = 并发移除）
 * @param {{ rootMargin?: string, source?: { getThumbnail?: Function, thumbStickerFile?: Function } }} [opts]
 *          rootMargin 缺省 '500px 0px'；source 缺省 getAlbumSource()（可注入供测）
 * @returns {() => void} dispose
 */
export function lazyThumbs(container, getSticker, opts = {}) {
  const rootMargin = opts.rootMargin ?? '500px 0px';
  const source = opts.source ?? getAlbumSource();
  const imgs = [...container.querySelectorAll('.card[data-id] img:not([src])')]
    .filter((img) => !claimed.has(img));
  for (const img of imgs) claimed.add(img);

  const load = (img) => {
    const card = img.closest('.card');
    const sticker = card ? getSticker(card.dataset.id) : null;
    if (!sticker) return; // 并发移除：跳过加载
    void thumbUrl(sticker, source).then((src) => {
      if (img.isConnected) img.src = src; // 晚到只写已脱离文档的 img（1.9）
    });
  };

  if (typeof IntersectionObserver === 'undefined') {
    // 无 IO 降级：全部立即逐张加载（thumbUrl 内既有占位回落，不崩不留空洞）
    for (const img of imgs) load(img);
    return () => {
      for (const img of imgs) claimed.delete(img);
      imgs.length = 0;
    };
  }

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target); // 每卡恰一次
      load(entry.target);
    }
  }, { root: null, rootMargin, threshold: 0 });
  for (const img of imgs) observer.observe(img);

  return () => {
    observer.disconnect();
    for (const img of imgs) claimed.delete(img);
    imgs.length = 0;
  };
}

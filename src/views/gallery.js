/**
 * 图库页（正式列表，替换 B1 占位渲染——旧 s.src/s.name 骨架字段不属 StickerRecord schema）
 * - 浏览：dateAdded 降序（REQ 2.4 雏形，同毫秒按 id 降序兜底保证确定性）；
 * - 首屏分页（B9 设计 1.2）：shell + 首批 40 卡同一任务同步首绘，IO 哨兵相交追加分批；
 *   切片源 = 渲染期快照，落 DOM 前按 store 当前值过滤已移除 id；闭包 shown 水位只进不退；
 * - 取图渲染解构（B9 设计 1.4）：卡 HTML 同步建（img 无 src = 加载中态），缩略图交 lazyThumbs
 *   视口 post-paint 取——渲染路径零取图 await（首绘不黑屏、导航不显旧帧，AC-3 机验面）；
 * - 移除：confirm 写明原图保留 + 不再自动导入与找回入口（D8 / B28 №1）→ removeSticker（归档快照 + 墓碑，
 *   重扫不重登记）→ 直接 DOM 移卡 + 置撤销提示块（B28 §2.3 · 单槽）；
 *   （不触发整页重渲，shown 水位不动，设计 1.2 不变量）；
 * - B28 撤销：提示块「撤销」→ restoreSticker → 记录在位则按排序位原位回插（水位不动）+ 提示块转结果行（№3）；
 *   非破坏动作 ⇒ 无二次确认；
 * - 丢失横幅（1.4，与导入页同名同款）+ 空态 + storageError 横幅（单源常量）+ B25 未配 Vision 横幅 `#vision-banner`；
 * - 发送入口（B6 1.2）：点图/卡体非按钮区=复制（REQ 2.4），.btn-share 分享 / .btn-detail → #/detail/:id；
 *   按钮排除守卫泛化为 button（.btn-remove 点击排除，移除交互零改）。
 * - B18 1.4 闸③：渲染快照源 = visibleStickers（开放相册过滤集）——其后 byId/appendBatch/水位/哨兵对过滤集自洽，单点改动零外溢。
 */
import { visibleStickers } from '../services/albumOpen.js';
import { getStorage } from '../services/storage.js';
import { lazyThumbs } from '../services/thumbs.js';
import { copySticker, shareSticker } from '../services/send.js';
import { visionStatus, visionCoreSentence, VISION_GALLERY_PREFIX, STORAGE_UNAVAILABLE } from '../services/userCopy.js';
import { takePendingRemoveNotice } from '../ui/removeNotice.js';

/** 首批与每批追加卡数（B9 设计 1.2 · D3：判据 2 字面首批 ≤40，实施不得自调） */
const BATCH_SIZE = 40;

/** 模块级护栏：上次 render 的观察器（哨兵 + 各批懒加载）先断开再重建（D10，对齐 annotate 退订护栏） */
let teardowns = [];

/** 模块级返回态快照（B13 设计 1.3/1.7）：.btn-detail 点击置 hash 前写入 {shown, y}，同视图下次 render 入口读取即置空（恰一次消费） */
let backSnapshot = null;

/** HTML 文本/属性最小转义（displayName 来自媒体库，可能含特殊字符） */
function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** dateAdded 降序；同毫秒按 id 降序兜底 */
function sortForBrowse(stickers) {
  return [...stickers].sort((a, b) => (b.dateAdded - a.dateAdded)
    || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
}

function noticeHtml(notice) {
  return `<div id="scan-notice" class="notice" role="status">
        发现 ${notice.count} 张图片已不在相册，已移除
        <button id="btn-dismiss-notice" type="button">知道了</button>
      </div>`;
}

/** 移除后提示块（B28 §2.4 №2 · 单槽：只承载最近一次移除，再次移除即替换） */
function removeNoticeHtml(sticker) {
  return `<div id="remove-notice" class="notice" role="status">
        已从 app 移除：${esc(sticker.ref?.displayName ?? sticker.id)}
        <button id="btn-undo-remove" type="button">撤销</button>
      </div>`;
}

/** 卡 HTML（img 无 src = 加载中态；终态 src 由 lazyThumbs 视口置入，REQ 2.4 红线） */
function cardHtml(s) {
  return `<div class="card" data-id="${esc(s.id)}">
      <img alt="" data-media-id="${esc(s.ref?.mediaStoreId ?? '')}" />
      <div class="card-actions">
        <button type="button" class="btn-share">分享</button>
        <button type="button" class="btn-detail">详情</button>
      </div>
    </div>`;
}

export async function render(container, store) {
  const snap = backSnapshot; // 返回态快照入口读取（恰一次消费：恢复或作废同路，空态读取即作废，B13 设计 1.4/1.9）
  backSnapshot = null;
  for (const dispose of teardowns) dispose(); // D10：render 入口先断开上次观察器
  teardowns = [];

  const storage = getStorage();
  const storageError = store.getState().storageError;
  // B25 A2 面 2：未配好/被拒时全局可感知（核心句单源产出，本面只加前缀）
  const vision = visionStatus(store.getState().settings ?? {}, store.getState().annotation);
  const notice = storage ? await storage.getMeta('missingNotice') : null;

  const snapshot = sortForBrowse(visibleStickers(store.getState())); // 渲染期可见快照（1.2 切片源 · B18 闸③：只渲开放相册）
  const total = snapshot.length;
  const byId = new Map(snapshot.map((s) => [s.id, s]));
  let shown = 0; // 已追加水位（视图局部闭包，只进不退，D1）

  container.innerHTML = `
    <section class="view">
      <h1>图库</h1>
      ${storageError ? `<p class="storage-error">${STORAGE_UNAVAILABLE}</p>` : ''}
      ${total > 0 && vision !== 'ok' ? `<p id="vision-banner" class="storage-error">${VISION_GALLERY_PREFIX}${visionCoreSentence(vision)} <a href="#/settings">去「设置」页</a></p>` : ''}
      <div id="remove-notice-host"></div>
      ${notice ? noticeHtml(notice) : ''}
      ${total === 0
        ? '<p class="empty">还没有表情包 —— 去「导入」页添加。</p>'
        : '<div class="grid"></div><div class="grid-sentinel" aria-hidden="true"></div>'}
    </section>`;

  container.querySelector('#btn-dismiss-notice')?.addEventListener('click', async () => {
    const st = getStorage();
    if (st) await st.putMeta('missingNotice', null); // 关闭 = 已阅，清键
    container.querySelector('#scan-notice')?.remove();
  });

  const grid = container.querySelector('.grid');
  if (!grid) return; // 空态：无 grid 无哨兵（既有用例面）

  /** 三组交互绑定因子化（B9 设计 2：= 旧 :74-98，行为与文案零改），追加批逐卡调用 */
  function wireCard(card) {
    const id = card.dataset.id;
    const sticker = byId.get(id);
    // B70：移除入口已搬到详情页（.btn-remove 不再渲染在卡上）—— 本卡只保留复制/详情/分享

    card.addEventListener('click', (ev) => {
      if (ev.target.closest('button')) return; // 按钮排除守卫（泛化为 button，B6 1.2）：.btn-share/.btn-detail 不触发复制（B70：.btn-remove 已移到详情页）
      void copySticker(sticker); // 点图/卡体非按钮区 = 复制（REQ 2.4 点图默认复制）
    });
    card.querySelector('.btn-detail')?.addEventListener('click', () => {
      backSnapshot = { shown, y: window.scrollY }; // 进详情前快照（B13 1.3：shown 取闭包实时值，置 hash 之前）
      location.hash = `#/detail/${encodeURIComponent(id)}`; // 详情入口按钮化（B6 1.2）
    });
    card.querySelector('.btn-share')?.addEventListener('click', () => {
      void shareSticker(sticker); // 次级动作=分享（REQ 2.2 路径 2）
    });
  }

  /** 当前 DOM 里的卡（按 data-id 比对，避开属性选择器转义面） */
  const cardOf = (target) => [...grid.querySelectorAll('.card[data-id]')].find((c) => c.dataset.id === target) ?? null;

  /** 结果行写入（B28 №3）：textContent 赋值同时让「撤销」钮退场（单行互斥） */
  function setRemoveNoticeText(text) {
    const el = container.querySelector('#remove-notice');
    if (el) el.textContent = text;
  }

  /** 移除后提示块（B28 §2.3 · 单槽）：置入 `#remove-notice-host`；撤销非破坏 ⇒ 无二次确认 */
  function showRemoveNotice(sticker) {
    const host = container.querySelector('#remove-notice-host');
    if (!host) return;
    host.innerHTML = removeNoticeHtml(sticker);
    host.querySelector('#btn-undo-remove')?.addEventListener('click', () => { void undoRemove(sticker); });
  }

  // B70：详情页移除后回图库 —— 取走待显示的撤销提示并渲染（恰一次消费）
  {
    const pend = takePendingRemoveNotice();
    if (pend) showRemoveNotice(pend);
  }


  /** 排序位回插（B28 §2.3 · D7）：按渲染期快照重排找后继卡，无后继则 beforeend；shown 水位不动 */
  function insertCard(record) {
    const order = sortForBrowse([...snapshot.filter((s) => s.id !== record.id), record]);
    const idx = order.findIndex((s) => s.id === record.id);
    let anchor = null;
    for (let i = idx + 1; i < order.length; i += 1) {
      const found = cardOf(order[i].id);
      if (found) { anchor = found; break; }
    }
    if (anchor) anchor.insertAdjacentHTML('beforebegin', cardHtml(record));
    else grid.insertAdjacentHTML('beforeend', cardHtml(record));
    const card = cardOf(record.id);
    if (!card) return;
    byId.set(record.id, record); // 回插卡的 sticker 解析面（wireCard / lazyThumbs 共用）
    const rows = store.getState().stickers;
    if (!rows.some((s) => s.id === record.id)) store.setState({ stickers: [...rows, record] });
    wireCard(card);
    teardowns.push(lazyThumbs(grid, (target) => byId.get(target))); // 新 img 交懒加载认领（每卡恰一次）
  }

  /** 撤销（B28 §2.3）：restoreSticker → 记录在位则原位回插；结果行按 mode 出文案（№3） */
  async function undoRemove(sticker) {
    const st = getStorage();
    if (!st) return;
    const res = await st.restoreSticker(sticker.id);
    if (!res?.ok) { setRemoveNoticeText('恢复失败：这张的移除记录已不在'); return; }
    if (res.record) insertCard(res.record);
    const name = res.record?.ref?.displayName ?? sticker.ref?.displayName ?? sticker.id;
    setRemoveNoticeText(res.mode === 'snapshot' ? `已恢复：${name}`
      : res.mode === 'reimport' ? '已恢复：下次扫描会重新登记并重新标注（按量计费）'
        : '已恢复：图库里已有这张');
  }

  /** 追加一批 40：快照切片 → 过滤已移除 id（防回归保险，正常 0 命中）→ 落 DOM → wireCard → 交懒加载 → 水位推进 */
  function appendBatch() {
    if (shown >= total) return; // 空转（哨兵相交但已到底）
    const slice = snapshot.slice(shown, shown + BATCH_SIZE);
    const liveIds = new Set(store.getState().stickers.map((s) => s.id));
    const fresh = slice.filter((s) => liveIds.has(s.id)); // 可移除卡仅限 [0, shown) → 本过滤恒 0 命中（1.2 不变量）
    if (fresh.length > 0) {
      const wired = grid.querySelectorAll('.card[data-id]').length;
      grid.insertAdjacentHTML('beforeend', fresh.map(cardHtml).join(''));
      for (const card of [...grid.querySelectorAll('.card[data-id]')].slice(wired)) {
        wireCard(card);
      }
      teardowns.push(lazyThumbs(grid, (id) => byId.get(id))); // 新 img 交懒加载（每卡恰一次）
    }
    shown += slice.length; // total = 快照长，水位只进不退
  }

  if (typeof IntersectionObserver === 'undefined') {
    // 无 IO 降级（1.9）：同一任务全量补卡（本 render 的职责），不挂哨兵观察器（元素保留惰性零观察）
    while (shown < total) appendBatch();
    if (snap) window.scrollTo(0, snap.y); // 降级分支同款 scroll 殿后（B13 1.9 恢复只余滚动一项）
    return;
  }

  // 水位快进（B13 1.3）：复用 appendBatch 生产路径；fresh 路径 min(40,total) 与既有首批行为等价
  const restoreTo = snap ? Math.min(snap.shown, total) : Math.min(BATCH_SIZE, total);
  while (shown < restoreTo) appendBatch();

  const sentinel = container.querySelector('.grid-sentinel');
  if (sentinel) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const before = shown;
        appendBatch(); // 相交且 shown < total → 追加下一批；已到底空转
        if (shown === before) continue; // 空转不重新武装（仍相交重臂会自旋）
        observer.unobserve(entry.target); // 追加后 unobserve + observe 重新武装（消除「仍相交不再回调」边角）
        observer.observe(entry.target);
      }
    }, { root: null, rootMargin: '800px 0px', threshold: 0 });
    observer.observe(sentinel);
    teardowns.push(() => observer.disconnect());
  }

  if (snap) window.scrollTo(0, snap.y); // 数据态 → DOM → scroll 恒为该 render 最后一个 DOM 副作用（B13 1.5）
}

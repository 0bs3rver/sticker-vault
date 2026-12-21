/**
 * 搜索页（B5 1.6）：输入（防抖 250ms + Enter 立即清抖）→ 检索结果（相关度降序）+ 空态/空查询态。
 * 选择器与文案按设计 §9 定案（e2e 契约）：#search-input / #search-count / #search-results / .empty / .hint。
 * B25：.hint / .empty 两句文案只由单源 searchGuide 产出（B9 × A2 合并唯一出口 · 设计 §3.3），
 * 动作入口 = #search-guide-action 节点（纯 textContent / 属性赋值）；两落点互斥：空查询 → .hint，有查询 → .empty。
 * 刷新模型：渲染按查询纯内存重算（读 store.getState().stickers 当前值），无 store 订阅；
 * 防抖 timer 模块级护栏（hashchange 重渲时清理），过期回调按需重查当前容器 + 判空（B3 §9 同款精神）。
 * 结果卡 = 缩略图 + 前 3 tag + 动作行（esc 转义）：点图/卡体非按钮区=复制（B6 1.2 入口分工裁决，REQ 2.4）
 * · .btn-detail 进详情 #/detail/:id · .btn-share 分享（按钮排除守卫泛化为 button）。
 */
import { runSearch, normalizeQuery } from '../services/search.js';
import { visibleStickers } from '../services/albumOpen.js';
import { searchGuide, visionStatus } from '../services/userCopy.js';
import { lazyThumbs } from '../services/thumbs.js';
import { copySticker, shareSticker } from '../services/send.js';

/** 模块级防抖护栏：上次 render 的 pending timer 先清理再挂新（路由反复进出不悬挂旧搜索） */
let pendingTimer = null;

/** 模块级懒加载护栏：上次结果的取图观察器，render 入口 / 每次结果替换前先断开（D10 · B9 设计 2） */
let disposeThumbs = null;

/** 模块级返回态快照（B13 设计 1.2/1.7）：.btn-detail 点击置 hash 前写入 {query, y}，同视图下次 render 入口读取即置空（恰一次消费） */
let backSnapshot = null;

function releaseThumbs() {
  if (disposeThumbs) {
    disposeThumbs();
    disposeThumbs = null;
  }
}

/** HTML 文本/属性最小转义（标签文案可能含特殊字符） */
function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function render(container, store) {
  const snap = backSnapshot; // 返回态快照入口读取（恰一次消费：恢复或作废同路，B13 设计 1.4）
  backSnapshot = null;
  releaseThumbs(); // D10：render 入口先断开上次观察器
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }

  container.innerHTML = `
    <section class="view">
      <h1>搜索</h1>
      <div class="search-bar">
        <input id="search-input" type="text" placeholder="搜标签、图上文字或描述" autocomplete="off" />
      </div>
      <p id="search-count" role="status" aria-live="polite"></p>
      <p class="hint"></p>
      <p class="empty" hidden></p>
      <p id="search-guide-action" hidden><a id="search-guide-link" href="#/settings">去「设置」页</a></p>
      <div id="search-results"></div>
    </section>`;

  const input = container.querySelector('#search-input');

  /** 提示链入参（B25 单源 searchGuide · 设计 §3.3）：status / stickerCount / doneCount 求值点当场现读，不做缓存 */
  const guideInput = (raw) => {
    const s = store.getState();
    const visible = visibleStickers(s);
    const done = visible.filter((x) => x.status === 'done').length;
    const denied = s.scan?.state === 'error' && s.scan?.reason === 'denied'; // B32：与导入页状态行同源判据（读既有 store.scan · 零新桥调用）
    return { status: visionStatus(s.settings ?? {}, s.annotation), stickerCount: visible.length, doneCount: done, raw, denied };
  };

  /** 动作节点随 action 有无切换（纯 textContent / 属性赋值，零 innerHTML 拼接）；无动作则整节点隐藏 */
  const setGuideAction = (action) => {
    const wrap = container.querySelector('#search-guide-action');
    if (wrap) wrap.hidden = !action;
    const link = container.querySelector('#search-guide-link');
    if (link && action) { link.textContent = action.text; link.setAttribute('href', action.hash); }
  };

  /** 空查询落点（.hint）：提示链 1/2/3/5 之一由 searchGuide 产出（B9 × A2 合并唯一出口） */
  const showHint = () => {
    const { text, action } = searchGuide(guideInput(''));
    const countEl = container.querySelector('#search-count');
    const hintEl = container.querySelector('.hint');
    const emptyEl = container.querySelector('.empty');
    const box = container.querySelector('#search-results');
    if (countEl) countEl.textContent = '';
    if (hintEl) { hintEl.textContent = text; hintEl.hidden = false; setGuideAction(action); }
    if (emptyEl) emptyEl.hidden = true;
    if (box) { releaseThumbs(); box.replaceChildren(); } // 结果区被清空前先断开上次观察器
  };

  /** 0 结果落点（.empty）：提示链 1/2/3/4 之一由同一 searchGuide 产出（与 .hint 互斥） */
  const showEmpty = (raw) => {
    const { text, action } = searchGuide(guideInput(raw));
    const countEl = container.querySelector('#search-count');
    const hintEl = container.querySelector('.hint');
    const emptyEl = container.querySelector('.empty');
    if (countEl) countEl.textContent = '';
    if (hintEl) hintEl.hidden = true;
    if (emptyEl) { emptyEl.textContent = text; emptyEl.hidden = false; setGuideAction(action); }
  };

  /** 结果/空结果态：相关度降序渲染，data-id 序列即排序断言面（不显分值）；卡同步落 DOM，取图交 lazyThumbs（B9 设计 2，零 await 取图） */
  const showResults = (results, raw) => {
    const countEl = container.querySelector('#search-count');
    const hintEl = container.querySelector('.hint');
    const emptyEl = container.querySelector('.empty');
    const box = container.querySelector('#search-results');
    if (!box) return; // 过期回调：已切走其他视图，零动作
    if (results.length === 0) {
      showEmpty(raw);
      releaseThumbs(); // 结果替换前先调上次 dispose
      box.replaceChildren();
      return;
    }
    if (hintEl) hintEl.hidden = true;
    if (emptyEl) emptyEl.hidden = true;
    setGuideAction(null); // 有结果 = 无提示也无动作入口（提示链不适用）
    if (countEl) countEl.textContent = `${results.length} 个结果`;

    const cards = [];
    const byId = new Map();
    for (const { sticker } of results) {
      byId.set(sticker.id, sticker);
      const tags = (Array.isArray(sticker.tags) ? sticker.tags : []).slice(0, 3);
      cards.push(`<div class="card" data-id="${esc(sticker.id)}">
        <img alt="" />
        <div class="tag-row">${tags.map((t) => esc(t)).join('、')}</div>
        <div class="card-actions">
          <button type="button" class="btn-share">分享</button>
          <button type="button" class="btn-detail">详情</button>
        </div>
      </div>`);
    }
    releaseThumbs(); // 每次结果替换前先调上次 dispose（B9 设计 2）
    box.innerHTML = `<div class="grid">${cards.join('')}</div>`;
    for (const card of box.querySelectorAll('.card[data-id]')) {
      const sticker = byId.get(card.dataset.id);
      card.addEventListener('click', (ev) => {
        if (ev.target.closest('button')) return; // 按钮排除守卫（泛化为 button，B6 1.2）
        void copySticker(sticker); // 点图/卡体非按钮区 = 复制（REQ 2.4 点图默认复制）
      });
      card.querySelector('.btn-detail')?.addEventListener('click', () => {
        backSnapshot = { query: input.value, y: window.scrollY }; // 进详情前快照（B13 1.2：置 hash 之前）
        location.hash = `#/detail/${encodeURIComponent(card.dataset.id)}`; // 详情入口按钮化（B6 1.2）
      });
      card.querySelector('.btn-share')?.addEventListener('click', () => {
        void shareSticker(sticker); // 次级动作=分享（REQ 2.2 路径 2）
      });
    }
    disposeThumbs = lazyThumbs(box, (id) => byId.get(id)); // 结果卡懒取图（渲染路径零 await，B9 1.4）
  };

  /** 单次检索（防抖与 Enter 收敛于此，一次出结果） */
  const doSearch = async () => {
    const query = input.value;
    const { raw } = normalizeQuery(query);
    const results = await runSearch(query, store); // 既有 await = 查询（非卡构建），结果卡同步落 DOM
    showResults(results, raw);
  };

  showHint(); // 首渲：空查询态提示链（B25 · 重算时机 = render 期求值，不新增订阅）

  input.addEventListener('input', () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    if (input.value.trim() === '') {
      showHint();
      return;
    }
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      void doSearch();
    }, 250);
  });

  input.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    if (input.value.trim() === '') {
      showHint();
      return;
    }
    void doSearch(); // Enter 立即执行（清 pending 防抖，不二次跑）
  });

  // 返回态恢复（B13 设计 1.2/1.5）：置词重放查询（当前 store 重算 → 死卡不复活）→ 同视图校验 → scroll 殿后
  if (snap && snap.query !== '') {
    input.value = snap.query; // 直赋不派发 input 事件 → 不进防抖（空查询快照 = hint 态，不重放）
    await doSearch();
  }
  if (snap && input.isConnected) window.scrollTo(0, snap.y); // await 期间已导航 → 跳过，不滚他视图文档
}

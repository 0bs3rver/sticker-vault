/**
 * 标注链页面可见性闸门（B40 笔① · 会话级单例）：把页面 hidden/visible 变成一个可等待的会话态。
 * 设计档 = docs/design/v1-annotate-visibility-design.md §2/§3（唯一权威）。
 * 停车不中止 run：不可见期间标注链在两个出境必经点 `await whenVisible()`（取件前 / 出境前），引擎态零改；
 * 兑现来自 `visibilitychange` **事件**（熄屏时页面定时器被 Chromium 挂起，事件照常送达）⇒ 回前台同一轮续跑。
 * node 安全：本模块经 annotatePool/annotateItem 进入既有单测 import 链 ⇒ 加载期不得触碰 `document`；
 * `isHidden()` 初值恒 `false`，真值由 `mountVisibilityPause` 以注入的 `doc`（缺省 `document`）读一次落定。
 */

/** 会话态：页面当前是否不可见（初值恒 false · 唯一写入面 = setHidden） */
let hidden = false;
/** 挂起中的 whenVisible 等待者（页面变可见时统一兑现） */
let waiters = [];
/** 可见性变更订阅者（run 借它触发 publish；装配借它同步 Wake Lock） */
const subscribers = new Set();

/** 页面当前是否不可见（node 安全形：初值恒 false，不读 `document`） */
export function isHidden() {
  return hidden;
}

/** 页面可见 ⇒ 立即兑现；不可见 ⇒ 返回挂起的 Promise（由 `visibilitychange` 事件兑现 · 不依赖定时器） */
export function whenVisible() {
  if (!hidden) return Promise.resolve();
  return new Promise((resolve) => { waiters.push(resolve); });
}

/** 订阅可见性变更（返回退订函数） */
export function subscribeVisibility(fn) {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}

/** 闸门输入（幂等）：安装器的 `visibilitychange` 处理器与自动化测试共用；业务代码不得直接调 */
export function setHidden(next) {
  const value = next === true;
  if (value === hidden) return; // 幂等：同值不重复通知
  hidden = value;
  if (!hidden) {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve();
  }
  for (const fn of [...subscribers]) fn(hidden);
}

/**
 * 发布态映射（纯函数 · 只影响呈现，不改 `ctx.phase`）：
 * `phase === 'running'` ∧ 页面不可见 ⇒ `{state:'paused', reason:'hidden', error:null}`；其余逐字透传。
 */
export function visibleAnnotation({ phase, reason, error }) {
  if (phase === 'running' && hidden) return { state: 'paused', reason: 'hidden', error: null };
  return { state: phase, reason, error };
}

/** 申请结果记录点（走查读数：CDP 只读探针可读控制台；D8 静默降级不打扰用户） */
function noteWakeLock(ok, detail) {
  console.info(`[annotateVisibility] wakeLock ${ok ? 'acquired' : 'unavailable'}${detail ? ` (${detail})` : ''}`);
}

/**
 * 装配（`main.js` 调用）：绑 `visibilitychange` → `setHidden`；订阅可见性/store → 跑批中且可见时持
 * Screen Wake Lock、其余释放。`doc` / `nav` 可注入（单测零 DOM）。API 缺失 / 被拒 ⇒ **静默降级**
 * （主保障是显式暂停，不是锁）。
 */
export function mountVisibilityPause({ store, doc, nav } = {}) {
  const d = doc ?? (typeof document !== 'undefined' ? document : null);
  const n = nav ?? (typeof navigator !== 'undefined' ? navigator : null);
  let sentinel = null; // 当前持有的 WakeLockSentinel（null = 未持）
  let pending = false; // 申请在途（防重复申请）
  let visEpoch = 0; // 可见性变迁计数：申请在途期间变过 ⇒ 该锁已被系统回收 ⇒ 兑现后弃用并重判

  const release = () => {
    const s = sentinel;
    sentinel = null;
    if (s && typeof s.release === 'function') { try { s.release(); } catch { /* 静默降级 */ } }
  };

  /** 「应当持锁」判据：可见 ∧ 跑批中 */
  const wanted = () => store?.getState?.().annotation?.state === 'running' && !isHidden();

  /** 锁同步：仅「可见 ∧ 跑批中」持有；hidden / run 结束 / 前置缺失 ⇒ 释放 */
  const sync = () => {
    if (!wanted()) { release(); return; }
    if (sentinel || pending) return;
    const wl = n?.wakeLock;
    if (!wl || typeof wl.request !== 'function') { noteWakeLock(false, 'unsupported'); return; } // API 缺失 ⇒ 静默降级（读数可分辨）
    pending = true;
    const atEpoch = visEpoch; // 申请发起时刻的可见性代
    let req;
    try {
      req = wl.request('screen');
    } catch (err) {
      pending = false;
      noteWakeLock(false, err?.name);
      return;
    }
    Promise.resolve(req)
      .then((s) => {
        sentinel = s ?? null;
        noteWakeLock(true);
        if (!wanted()) release(); // 兑现时已不 wanted（run 结束等）⇒ 立即释放
      })
      .catch((err) => { sentinel = null; noteWakeLock(false, err?.name); })
      .finally(() => {
        pending = false;
        // 申请期间可见性变过（如 hidden → 回可见）⇒ 该哨兵可能已被系统回收 ⇒ 弃用并重判（不留「已被系统回收的锁」）
        if (visEpoch !== atEpoch) { release(); sync(); }
      });
  };

  if (d && typeof d.addEventListener === 'function') {
    d.addEventListener('visibilitychange', () => setHidden(d.hidden === true));
    if (typeof d.hidden === 'boolean') setHidden(d.hidden); // 装配时读一次真值并经 setHidden 落定
  }
  subscribeVisibility(() => { visEpoch += 1; sync(); });
  if (store?.subscribe) store.subscribe(sync);
  sync();
}

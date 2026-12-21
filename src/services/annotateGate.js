/**
 * 标注链共享准入闸门（B34 抗抖动：§2.2 ⓪ / §2.3 ① / §2.4 ② / §2.5 ③ · 新小模块）：
 * ① 读图前一道许可（admitItem/releaseItem）：有效并发 limit（健康窗口 = ceiling = 64，B33 取值不回退）+ 冷却态，
 *    降档即刻反映为「同时读图的件数」减少（B33 §2.3.2 base64 驻留口径）；已持许可的件不硬杀（等自然排空）。
 * ② 每次出境前一道许可（admitEgress/settleEgress）：熔断冷却 + 半开只放 1 探测 + 重试预算（含重试出境）。
 * 会话级单例（getSessionGate · annotate.js 缺省使用）+ createGate() 工厂（now/delay/rand/cooling 可注入 ⇒ 单测确定性剧本）；
 * beginRun 清 run 计数与硬停、**保留**冷却与 limit ⇒ 六 kick 入口共用同一保护。
 * 闸门只做准入与节流，不碰取件/状态机/写库语义。
 * 每次外呼结算发一条 `ctx.timing({stage:'egress', ms})`（第七段只读打点 · 设计 §2.6；缺省 ctx.timing=undefined ⇒ 零行为变）。
 * B77（`v1-annotate-egress-resilience-design.md` §2.2/§2.6 · 本档对应语句的现行权威）：延迟样本池搬入
 * `annotateGateCooling.js`（只收成功样本 · 会话级 · `cooling` 可注入）；外呼预算拆双池——首呼 `pendingN`、
 * 重试 `max(8, ceil(0.2 × pendingN))`，总额与 B34 逐字同式（成本护栏零变化）；超时计数改读 `err.timedOut` 标记。
 */
import { createSamplePool } from './annotateGateCooling.js';

/** 有效并发上限（B33 实测拐点 · 不回退） */
const DEFAULT_CEILING = 64;
/** 连续网络类失败触发熔断（§2.8） */
const NET_TRIP = 5;
/** 失败率窗口长度（§2.8） */
const WIN = 20;
/** 窗口预热：外呼样本 < MIN_WIN 不判窗口规则（§2.5 · 防冷启动 1/1 = 100% 误熔断；早段由连败规则兜底） */
const MIN_WIN = 5;
/** 冷却时长硬上限（§2.8 · 与 RETRY_AFTER_CAP 同值） */
const COOL_CAP_MS = 120000;
/** 冷却档位顶格后连续探测失败轮数 ⇒ 边界口径可见暂停（§2.5） */
const MAX_PROBE_CYCLES = 3;
/** 缓升周期：每 RAMP_STREAK 次连续成功加一档（§2.4/§2.8） */
const RAMP_STREAK = 8;
/** 慢路径轮询步长（ms · 等并发名额） */
const POLL_MS = 25;

/** 缺省等待实现（真机 setTimeout；单测注入零耗时/假时钟） */
const defaultDelay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 造一个闸门实例（单测经 opts.gate 注入新实例 ⇒ 不跨用例污染）。
 * @param {{ceiling?: number, now?: () => number, delay?: (ms: number) => Promise<void>,
 *          rand?: () => number, cooling?: ReturnType<typeof createSamplePool>}} [opts] 闸门对象
 */
export function createGate({
  ceiling = DEFAULT_CEILING, now = Date.now, delay = defaultDelay, rand = Math.random,
  cooling = createSamplePool(),
} = {}) {
  let ceilingNow = ceiling;
  let limit = ceiling; // 有效并发（会话级 · beginRun 保留）
  let inflight = 0; // 持读图许可的件数
  let budgetFirst = 0; // 本轮首呼预算（= 待标张数 · §2.6）
  let budgetRetry = 0; // 本轮重试预算（= max(8, ceil(0.2 × pendingN)) · §2.6）
  let firstUsed = 0; // 本轮已扣的首呼额度
  let retryUsed = 0; // 本轮已扣的重试额度
  let egress = 0; // 本轮真实外呼数
  let retries = 0; // 本轮重试外呼数
  let timeouts = 0; // 本轮超时计数
  let overloads = 0; // 本轮 429/503 计数
  let successStreak = 0; // 连续成功（缓升计数）
  let failStreak = 0; // 连续网络类失败
  let windowHits = []; // 最近 WIN 次外呼：true = 网络类失败
  let level = 0; // 冷却档位（0 = 未熔断）
  let coolUntil = 0; // 冷却截止时间戳（0 = 未冷却）
  let probeInFlight = false; // 半开探测在途（同时最多 1 个）
  let halfOpen = false; // 冷却到期后待探测（半开态：只放 1 个出境许可 · §2.5）
  let probeDone = null; // 探测落定信号（其余件 await 它）
  let probeResolve = null;
  let probeFails = 0; // 顶格后连续探测失败轮数
  let stopReason = null; // 硬停原因（beginRun 清）
  let budgetHit = false; // 本轮外呼已达预算上限
  let ctxRef = null; // 本轮 run 上下文（硬停置位通道 · §3）

  const coolingNow = () => coolUntil !== 0 && now() < coolUntil;

  function pushWindow(hit) {
    windowHits.push(hit);
    if (windowHits.length > WIN) windowHits.shift();
  }

  /** 窗口规则：样本 ≥ MIN_WIN 且失败率 ≥ 50%（§2.5 预热口径） */
  function windowTrips() {
    if (windowHits.length < MIN_WIN) return false;
    let hits = 0;
    for (const h of windowHits) if (h) hits += 1;
    return hits * 2 >= windowHits.length;
  }

  function openCooling() {
    const mult = [1, 2, 4][Math.min(level, 2)];
    coolUntil = now() + Math.min(COOL_CAP_MS, cooling.coolBaseMs() * mult);
    halfOpen = true; // 冷却到期后只放 1 个探测（§2.5）
  }

  /** 半开探测落定：放行其余等待件（它们重判冷却/档位） */
  function releaseProbe() {
    probeInFlight = false;
    const resolve = probeResolve;
    probeResolve = null;
    probeDone = null;
    if (resolve) resolve();
  }

  /**
   * 熔断判定入闸（§2.5 按尝试判）：连败 ≥ NET_TRIP 或窗口失败率 ≥ 50% ⇒ 开冷却 + 降档（§2.4「失败降半」）。
   * 档位 `level` 由**半开探测失败**逐级抬升（首轮冷却 = ×1 ⇒ 三轮阶梯 base/2base/4base 后到顶，§2.5），本函数不抬级。
   * 计数已在开冷却的同一刻清空 ⇒ 重复调用幂等（网络类终态上报可安全再呼一次 · §3）。
   */
  function trip() {
    if (stopReason || coolingNow()) return;
    if (!(failStreak >= NET_TRIP || windowTrips())) return;
    limit = Math.max(1, Math.floor(limit / 2));
    successStreak = 0;
    failStreak = 0;
    windowHits = [];
    openCooling();
  }

  /** 硬停（§2.5 边界口径）：顶格后连续 MAX_PROBE_CYCLES 轮探测失败 ⇒ 唯一可见暂停通道；置 beginRun 绑定的本轮 ctx.paused。 */
  function stop({ reason = 'network' } = {}) {
    stopReason = reason ?? 'network';
    if (probeInFlight) releaseProbe();
    if (ctxRef && !ctxRef.paused) ctxRef.paused = { reason: stopReason, error: null };
  }

  /** 开轮：清 run 计数与硬停、算预算、绑定本轮 ctx；不清冷却与 limit（会话级 · §2.2） */
  function beginRun({ pendingN = 0, ceiling: c = null, ctx = null } = {}) {
    egress = 0;
    retries = 0;
    timeouts = 0;
    overloads = 0;
    successStreak = 0;
    failStreak = 0;
    windowHits = [];
    probeFails = 0;
    budgetHit = false;
    stopReason = null;
    releaseProbe();
    if (typeof c === 'number' && c > 0) ceilingNow = Math.max(1, Math.floor(c));
    limit = Math.max(1, Math.min(limit, ceilingNow));
    // B77 §2.6：首呼保底 + 重试额度；总额与 B34 同式 = pendingN + max(8, ceil(0.2 × pendingN))
    budgetFirst = pendingN;
    budgetRetry = Math.max(8, Math.ceil(0.2 * pendingN));
    firstUsed = 0;
    retryUsed = 0;
    ctxRef = ctx ?? null;
  }

  /** 读图前取许可：等（inflight < limit ∧ 非冷却）；硬停 ⇒ false（不等） */
  async function admitItem() {
    while (stopReason || coolingNow() || inflight >= limit) {
      if (stopReason) return false;
      await delay(coolingNow() ? Math.max(0, coolUntil - now()) : POLL_MS);
    }
    if (stopReason) return false;
    inflight += 1;
    return true;
  }

  function releaseItem() {
    inflight = Math.max(0, inflight - 1);
  }

  /** 出境前取许可：等冷却结束（半开只放 1 探测）；硬停 ∨ 两个额度皆尽 ⇒ false */
  async function admitEgress({ retry = false } = {}) {
    if (stopReason) return false;
    let isProbe = false;
    for (;;) {
      if (stopReason) return false;
      if (coolingNow()) {
        await delay(Math.max(0, coolUntil - now()));
        continue;
      }
      if (halfOpen) { // 半开：只放 1 个探测，其余件等它落定（探测在途期间 halfOpen 保持 ⇒ 后续件不得绕过）
        if (probeInFlight) {
          await probeDone;
          continue;
        }
        isProbe = true;
        probeInFlight = true;
        probeDone = new Promise((resolve) => { probeResolve = resolve; });
        break;
      }
      break;
    }
    // B77 §2.6：按 attempt 选池。首呼额度 = **保底**（重试永不占用它）；首呼额度已尽而重试额度仍有剩余时，
    // 多出来的首呼（典型 = 补跑轮重开的 attempt 0）从重试池支取——robustness §2.7「补跑轮的每次外呼同样扣预算」
    // 要求补跑轮还能发得出去，而总额仍是 pendingN + max(8, ceil(0.2 × pendingN))（成本护栏零变化）。
    let pool = retry ? 'retry' : 'first';
    if (pool === 'first' && firstUsed >= budgetFirst && retryUsed < budgetRetry) pool = 'retry';
    if (pool === 'retry' ? retryUsed >= budgetRetry : firstUsed >= budgetFirst) {
      budgetHit = true;
      if (isProbe) releaseProbe();
      halfOpen = false; // 预算耗尽 ⇒ 不再空放探测（该图回 pending）
      return false;
    }
    if (pool === 'retry') retryUsed += 1;
    else firstUsed += 1;
    return { probe: isProbe, pool }; // 许可票据（退还凭 `pool` 归还原池）
  }

  /** 每次外呼结算（§2.6）。`permit` = `admitEgress` 的许可票据（探测归属与退还池凭它，不靠全局在途标志）；`fetched: false`（闸② 未真出境）⇒ 退还预算。 */
  function settleEgress({ fetched = true, ok = false, cls = null, ms = 0, err = null, attempt = 0, permit = null } = {}) {
    const wasProbe = permit?.probe === true; // 冷却前发出的旧外呼落定 ⇒ permit.probe=false，不会被误判为探测结算
    if (!fetched) {
      // B77 §2.6：退还归属按票据回到原池（albumClosed 是一张未发出去的首呼 ⇒ 退回它扣的那一池，主路径即首呼池）
      if (permit?.pool === 'retry') retryUsed = Math.max(0, retryUsed - 1);
      else firstUsed = Math.max(0, firstUsed - 1);
      if (wasProbe) releaseProbe();
      return;
    }
    egress += 1;
    if (typeof ctxRef?.timing === 'function') ctxRef.timing({ stage: 'egress', ms }); // B34 §2.6：单请求延迟打点（七段）
    if (attempt > 0) retries += 1;
    if (ok && Number.isFinite(ms)) cooling.push(ms); // B77 §2.2：只收成功样本（`ms` 非有限数仍不入池）
    if (cls === 'overload') overloads += 1;
    if (err?.timedOut === true) timeouts += 1; // B77 §2.1：超时事实只认这枚标记，不判错误名（平台命名不可控）

    if (wasProbe) { // 半开探测结算（§2.5）
      releaseProbe();
      if (ok) {
        coolUntil = 0;
        halfOpen = false; // 关闸：回健康态（新一次熔断才再进半开）
        level = Math.max(0, level - 1);
        probeFails = 0;
        successStreak = 0;
        failStreak = 0;
        windowHits = []; // 关闸前重置 ⇒ 「冷却—半开成功」不得立即再熔断（防自愈自锁）
      } else {
        probeFails += 1;
        level = Math.min(3, level + 1);
        failStreak = 0;
        windowHits = [];
        openCooling();
        if (probeFails >= MAX_PROBE_CYCLES) stop({ reason: 'network' });
      }
      return;
    }

    if (ok) {
      successStreak += 1;
      failStreak = 0;
      pushWindow(false);
      if (successStreak % RAMP_STREAK === 0) { // 缓升：步长与差距挂钩（§2.4）
        limit = Math.min(ceilingNow, limit + Math.max(2, Math.ceil((ceilingNow - limit) / 4)));
      }
      return;
    }
    successStreak = 0; // 任一失败外呼 ⇒ 缓升计数复位（§2.4）
    if (cls === 'network' || cls === 'overload') { // parse/refusal/config 不进网络类连败与窗口（§2.7）
      failStreak += 1;
      pushWindow(true);
      trip();
    }
  }

  /** 退避时长（§2.3）：基数不变 + 抖动 ×(1 + rand()×0.5)；overload 带 Retry-After ⇒ max(ra, base) */
  function retryDelayMs(base, err) {
    const ra = err?.retryAfterMs;
    const overload = err?.status === 429 || err?.status === 503;
    if (overload && Number.isFinite(ra) && ra > 0) return Math.max(Math.round(ra), base);
    return Math.round(base * (1 + rand() * 0.5));
  }

  /** 只读读数（publish 载荷并入 · §2.6；`reqMedianMs` 取自会话级成功样本） */
  function snapshot() {
    const isCooling = coolingNow();
    return {
      egress,
      retries,
      timeouts,
      overloads,
      reqMedianMs: cooling.medianMs(),
      slow: isCooling || limit < ceilingNow,
      budgetHit,
      limit,
      cooling: isCooling,
      stopReason,
    };
  }

  return {
    beginRun, admitItem, releaseItem, admitEgress, settleEgress, trip, stop, retryDelayMs, snapshot,
  };
}

/** 模块级会话单例：六 kick 入口共用（§2.5）；beginRun 保留冷却与 limit ⇒ 「进页面就 kick」绕不过保护 */
let sessionGate = null;

export function getSessionGate() {
  if (!sessionGate) sessionGate = createGate();
  return sessionGate;
}

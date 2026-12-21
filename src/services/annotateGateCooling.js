/**
 * 外呼延迟样本池与冷却基数（B77 · `v1-annotate-egress-resilience-design.md` §2.2 自 `annotateGate.js` 搬出）：
 * 只收**成功**外呼的出境耗时（`head + body` 两段，§2.5；不含本地准备）——失败外呼的耗时不是延迟样本，
 * 是被超时上限截尾的等待时长；把它算进 p50 等于用超时窗定义「健康」。
 * 中位与 `clamp(2 × p50, 2s, 60s)` **逐字搬移**（零算法改动）；导出面按 §3 契约：`push` / `medianMs` / `coolBaseMs` / `size`。
 * 无成功样本（冷启动 / 失败轮）⇒ 基数取 `COOL_MIN_MS`，不单设中档常量：没有健康延迟证据时不假设 p50，
 * 增长交给阶梯 `[1,2,4]` 与 90s 探测自身（§2.2 · §5 D8）。
 * 生命周期（会话级）：池与冷却基数跨 run 保留，`beginRun` 不清——保护状态随手清，「进页面就 kick」即可绕过保护；
 * run 计数（`egress` / `retries` / `timeouts` / 窗口 / 连败）的生命周期仍在闸门（每轮清空）。
 * 搬出宿主模块的第二个理由：行数越阈（`annotateGate.js` 298 行 ⇒ 加预算双池必越 300）。
 */

/** p50 样本池长度（会话级 · 跨 run 保留） */
export const SAMPLE_POOL = 200;
/** 冷却基数下限 / 上限（ms）：基数是「健康延迟」的 2 倍，clamp 到 [2s, 60s] */
export const COOL_MIN_MS = 2000;
export const COOL_MAX_MS = 60000;

/**
 * 造一个样本池（`createGate({ cooling })` 可整体注入，与 `now` / `delay` / `rand` 同形）。
 * @returns {{push: (ms: number) => void, medianMs: () => (number|null), coolBaseMs: () => number, size: () => number}}
 */
export function createSamplePool() {
  const samples = []; // 最近 SAMPLE_POOL 次成功外呼 ms（会话级 · 跨 run 不清）

  function push(ms) {
    samples.push(ms);
    if (samples.length > SAMPLE_POOL) samples.shift();
  }

  /** 会话级最近样本中位（无样本 ⇒ null） */
  function medianMs() {
    if (samples.length === 0) return null;
    const sorted = samples.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }

  /** 冷却基数 = clamp(2 × p50, 2000, 60000)；无样本/非数 ⇒ 2000 下限档（`Number.isFinite` 守卫 · §2.2） */
  function coolBaseMs() {
    const p50 = medianMs();
    const doubled = p50 === null ? NaN : 2 * p50;
    if (!Number.isFinite(doubled)) return COOL_MIN_MS;
    return Math.min(COOL_MAX_MS, Math.max(COOL_MIN_MS, doubled));
  }

  return { push, medianMs, coolBaseMs, size: () => samples.length };
}

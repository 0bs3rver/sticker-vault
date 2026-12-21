/**
 * 写入协调守卫（B35 · 库级变更 × 在途标注 run 的统一契约）：
 * 会话级「库变更纪元（epoch）+ 变更锁（mutating）」——库级变更（清空 / 导入备份）在临界区内
 * `beginMutation()`（epoch + 1、锁深度 + 1），使此前所有 run 整轮失效；标注 run 在起跑同步段捕获
 * `epoch()`（`ctx.runEpoch`），此后其取件与快照条目回写都先复核纪元是否仍为本轮（失配 ⇒ 整轮失效）。
 * 纯内存（零落库 / 零 schema / 零依赖 · 会话级）；与 B34 准入闸门（annotateGate.js）正交：
 * 闸门管准入与节流，本守卫管回写有效性。设计档 = docs/design/v1-write-coordination-design.md §2/§3。
 */

/**
 * 造一个写回守卫实例（单测经 `opts.writeGuard` 注入 ⇒ 不跨用例污染；生产用 getWriteGuard 单例）。
 * @returns {{epoch: () => number, stale: (runEpoch?: number|null) => boolean,
 *            isMutating: () => boolean, beginMutation: () => void, endMutation: () => void}}
 */
export function createWriteGuard() {
  let epoch = 0; // 库变更纪元（会话级 · 只增）
  let depth = 0; // 变更临界区深度（支持嵌套）
  return {
    epoch: () => epoch,
    // fail-open（设计档 §3 容错口径）：无纪元（直驱 processOne/drainPool 的既有测试不设 runEpoch）⇒ 判「未失效」
    stale: (runEpoch) => runEpoch !== null && runEpoch !== undefined && runEpoch !== epoch,
    isMutating: () => depth > 0,
    beginMutation() { depth += 1; epoch += 1; },
    endMutation() { depth = Math.max(0, depth - 1); },
  };
}

/** 模块级会话单例（生产缺省 · 与 `getSessionGate()` 同形，六 kick 入口共用） */
let writeGuard = null;

/** @returns {ReturnType<typeof createWriteGuard>} 会话级写回守卫单例 */
export function getWriteGuard() {
  if (!writeGuard) writeGuard = createWriteGuard();
  return writeGuard;
}

/**
 * 库级变更编排（单一调用点 · 设计档 §3）：`beginMutation()` → `await fn()` → `finally endMutation()`。
 * `fn` 抛错照常上抛（`finally` 保证复锁）；返回 `fn` 的返回值。
 * @param {() => any} fn 临界区内动作（读库 → 写库 → store 回灌）
 * @param {{guard?: ReturnType<typeof createWriteGuard>}} [opts] guard 缺省 = 会话单例
 */
export async function runLibraryMutation(fn, { guard = getWriteGuard() } = {}) {
  guard.beginMutation();
  try {
    return await fn();
  } finally {
    guard.endMutation();
  }
}

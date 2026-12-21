/**
 * 单图失败处置段（B3 1.8 五类表 · B8 1.2/D10 · B18 拆分预案触发 · B75 起以 `writeTerminal` 统一写库 + 记录终态）：
 * 转码失败与请求侧处理终态的两个写库出口，自 annotateItem.js 抽出（B3 D11——annotateItem 实测 301 行 ≥300 阈值）。
 * 依赖 mayWrite（B35 起：⑦ 终态守卫 + 库变更纪元复核，自 annotateItem.js 引入）——与 annotateItem 对本模块的引入互为循环：
 * 双方仅函数声明、无顶层执行语句、只在运行期互调，原生 ESM 活绑定下求值安全。
 */
import { mayWrite } from './annotateItem.js';
import { configErrorText } from './annotateFormat.js';
import { appendEntry, terminalLogEntry } from './requestLog.js';

/**
 * 终态出口统一体（B75 §1.4 R5）：一次调用完成「写库 → `beforePublish` → publish → 记终态条目」。
 * 为什么合并：写库与记日志分两处写必然漂——写了一个出口、忘了记；七个出口各写一遍 `appendEntry` 同样是七处漂点。
 * 调用方职责（R9）：`mayWrite` 守卫留在**调用处**（收进来会让 `ctx.gate.trip` / `ctx.paused` 在守卫前触发 = 语义变更）；
 * `trip` / `paused` / `parseStreak` 这类「写库与 publish 之间」的置位经 `beforePublish` 插入，顺序与今日一致。
 * @param {object} ctx run 作用域上下文（`storage` / `now` / `publish`）
 * @param {{ item: object, hash?: string, outcome: 'done'|'failed'|'pending', stage: string,
 *           reason: string, attempts: number, lastError?: string|null,
 *           beforePublish?: () => void }} args
 *   `hash` / `lastError` 缺省 = 该键不覆写（`{...item}` 原值原样留着）；`lastError: null` = 清空。
 *   `outcome` 与写进库的 `status` 逐字相等（需求判据⑩②）；条目的 `at` 与写库的 `updatedAt` 同一时刻。
 */
export async function writeTerminal(ctx, {
  item, hash, outcome, stage, reason, attempts, lastError, beforePublish,
}) {
  const at = ctx.now(); // 一次取值：写库的 updatedAt 与条目 at 同一时刻（§2.2.1）
  const row = { ...item };
  if (hash !== undefined) row.hash = hash;
  if (lastError !== undefined) row.lastError = lastError;
  row.status = outcome;
  row.updatedAt = at;
  await ctx.storage.putSticker(row);
  if (typeof beforePublish === 'function') beforePublish();
  await ctx.publish();
  appendEntry(terminalLogEntry({ id: item.id, atMs: at, outcome, stage, reason, attempts }));
}

/**
 * 转码失败终态（B8 1.2/D10）：该图 failed 带 lastError + hash 回填（原图字节 → donor 自愈链不断），
 * 零请求零单图重试（同字节必同结果，补跑轮自然再试一次）。
 * ENOSDK（能力在位但系统 <28）→ fail-fast 文案；其余（ETOOLARGE/ETRANSCODE/桥错）→ 图片转码失败：<消息>。
 */
export async function transcodeFailure(ctx, item, hash, err) {
  if (!(await mayWrite(ctx, item.id))) return; // ⑦ 终态守卫（未失效 ∧ 仍在 running）
  ctx.parseStreak = 0; // 非解析类事件清零（F6）
  const enosdk = err?.code === 'ENOSDK';
  const lastError = enosdk
    ? '图片转码不可用：需 Android 9+（系统版本过低）'
    : `图片转码失败：${err?.message ?? ''}`;
  await writeTerminal(ctx, {
    item,
    hash,
    outcome: 'failed',
    stage: 'transcode',
    reason: enosdk ? 'transcode:ENOSDK' : 'transcode',
    attempts: 0, // 转码在重试循环之前 ⇒ 本图本轮零外呼（§1.2 单一口径）
    lastError,
  });
}

/**
 * 处理终态（1.8 五类表，字节读取类已由 1.5 ② catch 处置）：
 * 解析 → 重试耗尽 failed（连败 3 图 F6 熔断）；内容拒 → 直接 failed；
 * 网络/overload → 条目回 pending（不计失败、lastError 不写）+ 交闸门熔断（B34）；配置 → 条目回 pending + 队列暂停。
 * `attempt` = 重试循环变量（本次已真出境 ⇒ 终态 `attempts = attempt + 1` · §1.2）。
 */
export async function terminalFailure(ctx, item, hash, cls, err, attempt) {
  if (!(await mayWrite(ctx, item.id))) return; // ⑦ 终态守卫（未失效 ∧ 仍在 running）
  const attempts = attempt + 1; // 这一次已真出境（§1.2 单一口径 · 单一来源 = 循环变量 attempt）

  if (cls === 'parse') {
    const streak = ctx.parseStreak + 1; // 先定值：下面按累计连败决定分流
    ctx.parseStreak = streak;
    if (streak >= 3) {
      // F6 熔断：连败 3 图 → 第 3 条回 pending 不计失败 + paused('parse-storm')
      await writeTerminal(ctx, {
        item,
        hash,
        outcome: 'pending',
        stage: 'parse',
        reason: 'parse-storm',
        attempts,
        beforePublish: () => { if (!ctx.paused) ctx.paused = { reason: 'parse-storm', error: null }; },
      });
      return;
    }
    await writeTerminal(ctx, {
      item,
      hash,
      outcome: 'failed',
      stage: 'parse',
      reason: 'parse',
      attempts,
      lastError: '标注返回解析失败',
    });
    return;
  }

  ctx.parseStreak = 0; // 非解析类事件清零（F6）

  if (cls === 'refusal') {
    await writeTerminal(ctx, {
      item,
      hash,
      outcome: 'failed',
      stage: 'fetch',
      reason: 'refusal',
      attempts,
      lastError: `模型拒绝：HTTP ${err?.status ?? ''}`,
    });
    return;
  }

  // network / overload / config：条目回 pending（lastError 不写——非失败）；终态 reason 与 cls 同名
  await writeTerminal(ctx, {
    item,
    hash,
    outcome: 'pending',
    stage: 'fetch',
    reason: cls,
    attempts,
    beforePublish: () => {
      if (cls === 'network' || cls === 'overload') {
        // B34：网络类终态不再直接 paused（§2.7 语义收窄）——交闸门熔断统计（连败/窗口）；可见暂停只走边界口径（§2.5）
        ctx.gate?.trip({ cls });
      } else if (!ctx.paused) {
        // B49（台账 #85）：config 类里只有 401 有友好文案，402 欠费 / 404 端点错等只会显示裸状态码
        // ⇒ 用户不知道该去干什么。按最常撞的两档给「下一步」，其余保留兜底。
        ctx.paused = { reason: 'config', error: configErrorText(err?.status) };
      }
    },
  });
}

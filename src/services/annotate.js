/**
 * 标注流水线（调度与状态机，B3）：预检 → 取模块锁 → 归位 → 滑动窗工作池（annotatePool）→ processOne 全链。
 * 队列即库态（D2）：status='pending' 的记录集合即队列，queryByStatus 是取队列唯一入口，无第二份任务表。
 * 四态状态机 pending/running/done/failed（B1 §1.2 权威）；running 落库 + 启动归位 = 断点续跑；
 * failed 在本 run 内自动补跑一轮（B8 1.5：drain 跑完 → 回 pending 再取一次，autoRepaired 置位即止），
 * 手动「一键重试失败项」（retryFailed）idle 期可点、与补跑零双跑（running 单飞锁）；单图执行链见 annotateItem.js。
 * B18 1.3 闸①：三路取件（取件 / 补跑 / retryFailed）与计数同过 albumOpen 判定单点——openOnly 现读 albums，
 * 关闭相册条目不进批、状态零写入（留库不传 · D6）；重勾后下一既有 kick 放行恢复（D7 · kick 零新增）。
 * B11 1.3/1.4：取锁后起跑前 ensure 全局 meta 键 annotatePromptVersion ≡ 版本常量（缺键/不等 → putMeta，
 * 抛错走既有 storage 错误类 → kickAnnotation 兜底 state=error）；run opts.force 整体透传给 processOne 第三参。
 * 进度：每单图完成即四态索引计数回灌 store（D10，库是唯一事实源）；kick 幂等 6 触发点收敛于此。
 * B19 ②：publish 载荷同链回灌 stickers 全表（与 boot 水合同调用 · 仅内存 · 零反写）——
 * 标注完成即内存索引同步，标完免刷新直跳检索/详情读到新值。
 */
import { getStorage } from './storage.js';
import { getAlbumSource } from './albumSource.js';
import { openRecords } from './albumOpen.js';
import { drainPool, openOnly } from './annotatePool.js';
import { ANNOTATE_PROMPT_VERSION } from './annotateFormat.js';
import { getSessionGate } from './annotateGate.js';
import { getWriteGuard } from './annotateWriteGuard.js';
import { visibleAnnotation, subscribeVisibility } from './annotateVisibility.js';

/** 并发度缺省值（单点常量 · 唯一来源）：64（上界 = 官方端点实测拐点） */
const DEFAULT_CONCURRENCY = 64;

/**
 * 会话态基底（1.2 形状，不持久化）；后七项 = B34 ④ 可见性字段（只进内存态、不落库 · `gate.snapshot()` 供数）
 */
export function initialAnnotationState() {
  return {
    state: 'idle', // idle | running | paused | error（§9 状态行映射）
    total: 0, // 四态之和（进度分母）
    done: 0,
    failed: 0,
    queued: 0, // status='pending' 计数
    active: 0, // status='running' 计数
    reused: 0, // 本轮运行内 hash 复用次数（run 作用域）
    reason: null, // error: 'storage'|'vision-config'|'readMedia'；paused: 'network'|'config'|'parse-storm'|'hidden'（B40）
    error: null, // 暂停原因文案（如「Key 无效或过期」）
    egress: 0, // 本轮外呼数（B34）
    retries: 0, // 本轮重试外呼数
    timeouts: 0, // 本轮超时计数
    overloads: 0, // 本轮 429/503 计数
    reqMedianMs: null, // 单请求延迟中位（会话级最近样本 · 无样本 null）
    slow: false, // 冷却中 ∨ limit < ceiling（降速中）
    budgetHit: false, // 本轮外呼已达预算上限
  };
}

/** 模块级重入锁：同一时刻只允许一次标注 run 在途 */
let running = false;

/**
 * 预检（D12：已存 vision 配置 + 取字节能力 + 存储可用）：
 * 任一缺失 → { reason }（blocked，零请求零条目写入）；通过 → { reason: null, config }。
 */
export async function precheck({ storage, source }) {
  if (!storage) return { reason: 'storage' };
  const saved = await storage.getSettings();
  const vision = saved?.vision;
  const baseUrl = String(vision?.baseUrl ?? '').trim();
  const model = String(vision?.model ?? '').trim();
  if (!baseUrl || !model) return { reason: 'vision-config' };
  // B50 F3：能力闸认派发层能力，不认单一方法——f: 记录走 readStickerFile、m: 记录走 readMedia，任一在位即通过。
  // 只认 readMedia 时，只服务导入记录的源会过闸后按单图落 failed（把能力缺失伪装成单张读取失败）。
  const canRead = typeof source?.readMedia === 'function' || typeof source?.readStickerFile === 'function';
  if (!canRead) return { reason: 'readMedia' };
  return {
    reason: null,
    config: { baseUrl, apiKey: vision.apiKey ?? '', model },
  };
}

/**
 * 四态索引计数（1.2：四查询求和 = total）
 * B18 D5（计数同过滤）· B50 §2.6：四态查询后 ∩ 开放集（openRecords 单点 · f: 记录恒开放）——关相册条目不进
 * total/queued/failed/active，进度不会被隐藏相册吊死在「等待标注…」、queued 不谎报；开放集每 publish 现读（D3）。
 */
async function countRows(storage) {
  const [albums, pending, active, done, failed] = await Promise.all([
    storage.getAlbums(),
    storage.queryByStatus('pending'),
    storage.queryByStatus('running'),
    storage.queryByStatus('done'),
    storage.queryByStatus('failed'),
  ]);
  const p = openRecords(albums, pending);
  const a = openRecords(albums, active);
  const d = openRecords(albums, done);
  const f = openRecords(albums, failed);
  return {
    total: p.length + a.length + d.length + f.length,
    done: d.length,
    failed: f.length,
    queued: p.length,
    active: a.length,
  };
}

/**
 * 一轮标注运行（1.2/1.4）：预检 → 取锁 → 归位 → 滑动窗工作池（并发缺省 64，dateAdded 升序）→ 终态。
 * @returns {Promise<{ stopped: 'empty'|'paused'|'blocked', reason?: string, error?: string,
 *                     processed: number, reused: number } | null>}
 *   null = 重入（已有 run 在途）；blocked = 预检未过（含 storage 缺失，1.2/1.7/1.8）
 */
export async function runAnnotation(opts = {}) {
  const store = opts.store ?? null;
  const storage = opts.storage ?? getStorage();
  const source = opts.source ?? getAlbumSource();
  const fetchImpl = opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const now = opts.now ?? Date.now;
  const delay = opts.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const timeoutMs = opts.timeoutMs ?? 90000; // B77 §2.4：90s（观测最大成功 58.5s 的 1.5 倍 · 唯一缺省来源）
  const gate = opts.gate ?? getSessionGate(); // B34：缺省 = 模块级会话单例（六 kick 入口共用）
  const writeGuard = opts.writeGuard ?? getWriteGuard(); // B35：写回守卫（与 opts.gate 并列的注入点）

  const pre = await precheck({ storage, source });
  if (pre.reason) {
    if (store) {
      const counts = storage ? await countRows(storage) : initialAnnotationState();
      store.setState({
        annotation: {
          ...initialAnnotationState(),
          ...counts,
          state: 'error',
          reason: pre.reason,
          error: null,
        },
      });
    }
    return { stopped: 'blocked', reason: pre.reason, processed: 0, reused: 0 };
  }

  if (writeGuard.isMutating()) return null; // B35：库级变更临界区内不起新 run（等下一 kick）
  if (running) return null; // 重入：已有 run 在途 → 空转
  running = true;
  const runEpoch = writeGuard.epoch(); // B35：同步段捕获纪元（此后任何库级变更 ⇒ 本 run 整轮失效）
  let off = null; // B40：可见性订阅退订句柄（finally 释放）
  try {
    // 版本镜像 ensure（B11 1.3）：缺键（null）/值不等 → 拉齐到当前常量；抛错走既有 storage 错误类
    if ((await storage.getMeta('annotatePromptVersion')) !== ANNOTATE_PROMPT_VERSION) {
      await storage.putMeta('annotatePromptVersion', ANNOTATE_PROMPT_VERSION);
    }

    // 归位（F2：锁获取先于归位，归位在模块锁保护内）：残留 running → pending（断点续跑）
    const residuals = await storage.queryByStatus('running');
    const at = now();
    for (const r of residuals) await storage.putSticker({ ...r, status: 'pending', updatedAt: at });

    const ctx = {
      store,
      storage,
      source,
      fetchImpl,
      now,
      delay,
      concurrency,
      timeoutMs,
      config: pre.config,
      gate, // B34：共享准入闸门（池 / 单图 / 终态处置三处接入）
      writeGuard, // B35：库变更守卫（池 / 单图 / 终态处置三处复核）
      runEpoch, // B35：本 run 捕获的库变更纪元（stale 判定基准）
      force: opts.force === true, // B11 1.4：整体透传给 processOne 第三参（工作池取此值）
      timing: opts.timing, // B30 D6：只读六段打点透传（缺省 undefined → 零行为变）
      inflight: new Map(), // 同 hash 在途合并（run 作用域）
      attempted: new Set(), // run 内已取条目（① 落库异常等未分类失败不被当轮重取，防批循环空转）
      autoRepaired: false, // 本 run 是否已补跑一轮（B8 1.5，run 作用域——二轮跑完即止）
      reused: 0,
      processed: 0,
      parseStreak: 0, // 解析类连败计数（run 作用域，F6）：done/非解析类事件清零
      phase: 'running',
      reason: null,
      error: null,
      paused: null,
    };

    // publish 串行化：读库计数与 setState 不被并发交错（后读先写会灌回过期计数）；单次失败不废链
    // B19 ②：stickers 全表回灌在同一链体内读库——同链两读、不新增异步点，跨 publish 完成序不变；
    // 读库→setState 间隙的并发改动由下轮 publish / boot 水合自愈（DB 为事实源 · 设计档 D4 微窗口）
    let chain = Promise.resolve();
    ctx.publish = () => {
      chain = chain.catch(() => {}).then(async () => {
        if (!ctx.store) return;
        const counts = await countRows(ctx.storage);
        const snap = gate.snapshot(); // B34：可见性字段只进内存态（不落库 · 零 schema）
        // B40：发布态经 visibleAnnotation 映射——phase='running' ∧ 页面不可见 ⇒ paused('hidden')（ctx.phase 零改）
        const vis = visibleAnnotation({ phase: ctx.phase, reason: ctx.reason, error: ctx.error });
        ctx.store.setState({
          annotation: {
            state: vis.state,
            total: counts.total,
            done: counts.done,
            failed: counts.failed,
            queued: counts.queued,
            active: counts.active,
            reused: ctx.reused,
            reason: vis.reason,
            error: vis.error,
            egress: snap.egress,
            retries: snap.retries,
            timeouts: snap.timeouts,
            overloads: snap.overloads,
            reqMedianMs: snap.reqMedianMs,
            slow: snap.slow,
            budgetHit: snap.budgetHit,
          },
          stickers: await ctx.storage.getAllStickers(), // B19 ②：库→内存索引回灌（与 boot 水合同调用 · 仅内存 · 零反写）
        });
      });
      return chain;
    };

    // B40：可见性变更 ⇒ 重发布（状态行随可见性实时翻转）；run 落定时 finally 退订
    off = subscribeVisibility(() => { void ctx.publish(); });

    // B34：闸门开轮（预算分母 = 待标张数 pending ∩ openSet · 绑定本轮 ctx 供硬停置位；冷却/limit 会话级保留）
    const pendingOpen = await openOnly(storage, await storage.queryByStatus('pending'));
    await gate.beginRun({ pendingN: pendingOpen.length, ceiling: concurrency, ctx });

    await ctx.publish(); // 进入跑批：state=running

    // 滑动窗工作池（1.4/1.5）：drainPool 取件即走、完成即取下一件（队头阻塞消除）；
    // 返回后判 paused → 未暂停则补跑判定，有 failed∩open 才翻一轮继续，否则终态
    for (;;) {
      await drainPool(ctx, { concurrency });
      if (ctx.paused) break;
      if (writeGuard.stale(runEpoch)) break; // B35：本轮已因库级变更失效 ⇒ 不翻 failed、不再 drain
      // 队列级自动补跑一轮（B8 1.5）：drain 自然跑完 ∧ 未暂停 ∧ 未补跑 ∧ failed>0 → failed 全量回 pending
      // （lastError/hash 保留）+ attempted 清除 → 继续 drain；autoRepaired 每 run 至多一次 = 二轮即止
      // B18 闸① 三路之二（补跑）：仅 failed ∩ openSet 才翻回 pending——关闭相册者留 failed 不动
      //（零翻转零取件 · 关后重勾由下一 kick/retry 恢复），openSet 此处现读与取件刷新同源
      const failedRows = ctx.autoRepaired ? [] : await openOnly(storage, await storage.queryByStatus('failed'));
      if (failedRows.length === 0) break; // 不触发：已补跑过 / 开放域无 failed → 正常终态（恒死条目不空转）
      const at = now();
      for (const r of failedRows) {
        await storage.putSticker({ ...r, status: 'pending', updatedAt: at });
        ctx.attempted.delete(r.id); // 关键：不清除则被池取件的 attempted 去重拦截 → 翻回 pending 却永不重取 = 空转死循环
      }
      ctx.autoRepaired = true;
    }

    if (ctx.paused) {
      ctx.phase = 'paused';
      ctx.reason = ctx.paused.reason;
      ctx.error = ctx.paused.error;
      await ctx.publish();
      return {
        stopped: 'paused',
        reason: ctx.paused.reason,
        error: ctx.paused.error,
        processed: ctx.processed,
        reused: ctx.reused,
      };
    }

    ctx.phase = 'idle';
    ctx.reason = null;
    ctx.error = null;
    await ctx.publish();
    return { stopped: 'empty', processed: ctx.processed, reused: ctx.reused };
  } finally {
    if (off) off(); // B40：退订可见性监听
    running = false;
  }
}

/**
 * 幂等便捷包装（kick 触发点收敛于此）：预检 + runAnnotation + 异常兜底。
 * 异常兜底：流水线各步异常不外抛（fire-and-forget 安全）——实测抛点均为存储读写，
 * 状态按 'storage' 呈现（§9「本地存储不可用」），明细留 console。
 */
export async function kickAnnotation(opts = {}) {
  try {
    await runAnnotation(opts);
  } catch (err) {
    console.error('标注流水线异常:', err);
    const store = opts.store ?? null;
    if (store) {
      store.setState({ annotation: { ...initialAnnotationState(), state: 'error', reason: 'storage', error: null } });
    }
  }
}

/**
 * 一键重试（REQ 3.4 字面）：failed ∩ openSet → pending（lastError 保留作诊断）+ 立即 kick。
 * B18 闸① 三路之三（retry）：关闭相册 failed 零翻转零 fetch（留 failed 不动），开放域照常重试。
 * @returns {Promise<number>} 实翻 pending 条数（开放域——关闭者不计）
 */
export async function retryFailed(opts = {}) {
  const storage = opts.storage ?? getStorage();
  if (!storage) return 0;
  const rows = await openOnly(storage, await storage.queryByStatus('failed')); // 闸①现读过筛
  const at = (opts.now ?? Date.now)();
  for (const r of rows) await storage.putSticker({ ...r, status: 'pending', updatedAt: at });
  await kickAnnotation(opts);
  return rows.length;
}

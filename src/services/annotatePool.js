/**
 * 标注工作池（B30 §1.5/§2）：滑动窗工作池，取代 annotate.js 原「分轮批取 + Promise.allSettled(batch)」。
 * concurrency 个 worker 共享一个快照游标：取件即走、完成即取下一件——一件的 request 在飞时，
 * 其余 worker 并行取下一件的 read/转码/request，消除「每轮等最慢一件、快件槽位空转」的队头阻塞（B30 §1.1 根因 1）。
 * 取件 = 快照 pending ∩ openSet − attempted（dateAdded 升序）+ 快照耗尽再刷新（刷新后仍以 attempted 去重）；
 * 「扫游标 → attempted.add」同一次同步段（无 await 插入）⇒ 两 worker 不取中同一件（B30 §1.5 取件竞态）。
 * worker 异常吸收 = Promise.allSettled(workers)：单图写库/发布抛错不 reject drain，其余 worker 继续取件跑完；
 * 残留 running 由下次 kick 归位——同旧「批级 allSettled」语义（B30 §1.5 逐条不变）。
 * queueOrder / openOnly 自 annotate.js 机械移入（零语义 · B30 §1.5 / D7）。
 * B35：worker 循环顶过 `ctx.writeGuard` stale 早退（库级变更后停取件）。设计档 §2/§3。
 */
import { processOne } from './annotateItem.js';
import { openRecords } from './albumOpen.js';
import { getSessionGate } from './annotateGate.js';
import { isHidden, whenVisible } from './annotateVisibility.js';

/** 确定序：dateAdded 升序，同毫秒 id 升序（1.4） */
export function queueOrder(a, b) {
  return a.dateAdded - b.dateAdded || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * 闸① 取件过滤（B18 · 三路收敛 helper）：现读 albums 行过筛，只留所属相册开放的条目。
 * 每次取件刷新时现读而非 run 开始快照（D3）——批跑中途取消，下一次刷新即被滤除；
 * 关闭者只被滤除、零状态写入（留库不传 · D6），重勾后下一既有 kick 的闸①放行即恢复（D7）。
 * @param {object} storage 现读 getAlbums 的存储实例
 * @param {Array} rows 待过筛行（pending / failed 查询结果）
 * @returns {Promise<Array>} 开放域行（新数组，原行零改动）
 */
export async function openOnly(storage, rows) {
  // 谓词走 openRecords 单点（f: 记录恒开放）；无 ref 损坏行 → albumId undefined 不命中 → 滤除（fail-closed 同 D4）
  return openRecords(await storage.getAlbums(), rows);
}

/**
 * 滑动窗工作池（B30 §1.5/§2）：concurrency 个 worker 共享游标，取件即走、完成即取下一件。
 * 返回 void；ctx.paused 与队列空都在 worker 内判定 → 退出（补跑判定由外层 annotate.js 保留）。
 * @param {object} ctx run 作用域上下文（storage/attempted/paused/force/…）
 * @param {{ concurrency: number }} opts 并发度（>=1）
 */
export async function drainPool(ctx, { concurrency }) {
  const { storage } = ctx;
  ctx.gate = ctx.gate ?? getSessionGate(); // B34：闸门缺省回退会话单例（直驱 drainPool 的既有测试不 TypeError）
  const force = ctx.force === true; // B11 1.4：run opts.force 整体透传（真机双档对照依赖它）
  let snapshot = []; // 取件快照：pending ∩ openSet − attempted（dateAdded 升序）
  let cursor = 0; // 共享游标（worker 间共享 · 滑动窗位置）

  // 快照耗尽再刷新（非每件现读 · B30 §1.5 取件刷新粒度）；openOnly 每次刷新现读相册（闸①）
  async function refresh() {
    const rows = await openOnly(storage, await storage.queryByStatus('pending'));
    snapshot = rows.filter((r) => !ctx.attempted.has(r.id)).sort(queueOrder);
    cursor = 0;
  }

  // 取件：游标推进 + attempted.add 同一次同步段（无 await 插入）⇒ 两 worker 不取中同一件
  function take() {
    while (cursor < snapshot.length) {
      const item = snapshot[cursor];
      cursor += 1;
      if (ctx.attempted.has(item.id)) continue; // 刷新后仍以 attempted 去重（并发刷新安全）
      ctx.attempted.add(item.id);
      return item;
    }
    return null; // 快照耗尽
  }

  async function worker() {
    for (;;) {
      if (ctx.writeGuard?.stale(ctx.runEpoch)) return; // B35：库级变更后本 run 停取件（静默 · 不置 ctx.paused）
      if (ctx.paused) return; // 暂停置位 → 退出（在途件照常跑完）
      if (isHidden()) await whenVisible(); // B40 停车点①：页面不可见 ⇒ 停在取件前（不取消 run · 可见后续跑）
      let item = take();
      if (!item) {
        await refresh();
        if (ctx.paused) return; // 刷新期间暂停置位 → 不再发车（取件刷新粒度 · B30 §1.5）
        item = take();
        if (!item) return; // 队列空 → 退出
      }
      // B34：读图前取准入许可（有效并发 limit + 冷却态）；硬停时置 ctx.paused 后退出
      if (!(await ctx.gate.admitItem())) {
        const reason = ctx.gate.snapshot().stopReason;
        if (reason) ctx.paused = { reason, error: null };
        return;
      }
      try {
        await processOne(item, ctx, { force });
      } finally {
        ctx.gate.releaseItem();
      }
    }
  }

  const workers = [];
  for (let i = 0; i < concurrency; i += 1) workers.push(worker());
  await Promise.allSettled(workers); // 单图抛错不 reject drain，其余 worker 继续取件跑完
}

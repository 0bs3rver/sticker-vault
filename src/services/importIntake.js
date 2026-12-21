/**
 * 导入入口汇聚（B50 设计 §2.5）：分享导入（主路径）与 app 内选图（补图路径）都汇进 importPipeline。
 * 分享三层接收（D6）：事件（已在前台）+ 启动拉取（冷启动时监听还没挂上）+ 消费后 ack（清队列）——
 * 只挂事件会在冷启动丢一次导入，只靠拉取会在前台多耗一次往返。
 * F2 去重：事件与启动拉取会同时拿到同一批 URI，本模块按 URI 记账只交一次；
 * 已导入过的图由流水线按库内 id 计入「已存在」，不重复入库、不重复触发标注（不重复花钱）。
 * 重启前置（§2.4）：插件队列是内存态、分享 URI 授权不跨进程持久 ⇒ 杀进程后必须重新分享或重新选图，不会自动续跑。
 */
import { getAlbumSource } from './albumSource.js';
import { runImport, initialImportState } from './importPipeline.js';

/** 本进程内已交给流水线的 URI（事件 + 拉取 + 重复事件三重去重） */
const handled = new Set();

/** 单次 drain 在途锁（事件与启动拉取并发时只跑一次） */
let busy = false;

/** 在途期间又收到分享 → 跑完立刻补拉一次（否则那批就只能在下次冷启动才被消费） */
let rerun = false;

/** 跳导入页：导入进度与结果都在这一页看（设计 §2.5 时序） */
function goImportPage() {
  if (typeof location !== 'undefined') location.hash = '#/import';
}

/**
 * 拉一次分享队列并跑导入（无待消费项 → null，零副作用）
 * @param {{ source?: object, storage?: object, store?: object, navigate?: Function,
 *           now?: () => number, batchSize?: number, kick?: Function }} [opts]
 * @returns {Promise<object|null>} 流水线计数终值；无新项 / 失败 → null
 */
export async function drainShares(opts = {}) {
  if (busy) {
    rerun = true; // 不丢：跑完补拉（分享窗口期落在别人在途的几秒内很常见）
    return null;
  }
  busy = true;
  const source = opts.source ?? getAlbumSource();
  let consumed = [];
  let completed = false;
  try {
    const pending = await source.getPendingShares();
    consumed = pending.filter((u) => typeof u === 'string' && u.length > 0 && !handled.has(u));
    if (consumed.length === 0) return null;
    for (const uri of consumed) handled.add(uri); // 先记账再跑：并发 drain 不会把同一批交两次
    (opts.navigate ?? goImportPage)();
    const stats = await runImport({ ...opts, source, uris: consumed });
    completed = true; // 逐条失败已定案（D9 不自动重试），只有整批中断才退回重试
    return stats;
  } catch (err) {
    // 失败必须可见（D9「不吞」）：本入口已把用户跳到导入页，若只 log 不上屏，用户看到的就是一个什么都没发生的页
    const message = String(err?.message ?? err);
    console.error('分享导入失败:', err);
    for (const uri of consumed) handled.delete(uri); // 退回未消费：下一次 drain（事件 / 冷启动）还能重试
    opts.store?.setState?.({ import: { ...initialImportState(), state: 'error', error: message } });
    return null;
  } finally {
    // 消费即清：不 ack 会让下一次冷启动重放已消费的 URI；但**失败不 ack**，否则一批整体没进库就被永久丢掉
    try {
      if (completed && consumed.length > 0) await source.ackShares(consumed);
    } catch (err) {
      console.error('分享队列清理失败:', err);
    }
    busy = false;
    if (rerun) {
      rerun = false;
      void drainShares(opts); // 在途期间到达的那批（只补拉一次，不递归自激）
    }
  }
}

/**
 * 启动装配（main.js 调用一次）：挂 shareIn 事件 + 冷启动拉一次队列
 * @param {{ source?: object, storage?: object, store?: object, navigate?: Function }} [opts]
 * @returns {{ drain: () => Promise<object|null> }} 手动拉取口（测试与兜底用）
 */
export function initImportIntake(opts = {}) {
  const source = opts.source ?? getAlbumSource();
  void source.onShareIn?.(() => { void drainShares({ ...opts, source }); });
  void drainShares({ ...opts, source }); // 冷启动兜底：监听挂上之前收到的分享只在队列里
  return { drain: () => drainShares({ ...opts, source }) };
}

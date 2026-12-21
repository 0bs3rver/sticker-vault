/**
 * 导入流水线（B50 设计 §2.4 幂等五步）：URI → 原生落盘（不写库）→ JS 查重 / 查墓碑 → putSticker → publish。
 * 幂等来自三层同源键：文件名 ⊂ 记录主键（f:<sha256>）⊂ 内容哈希（D3），故中断后重跑同一批与一次跑完同结果。
 * 为什么先文件后记录（D2）：有文件没记录下次可补；有记录没文件是永久坏图。
 * 为什么收尾必须 publish（§2.4 收尾刷新）：图库与搜索读的是 store 快照，落库本身不会让界面变。
 * 失败逐条上报、不吞不自动重试（D9）：用户必须知道哪张没进来。
 */
import { getAlbumSource } from './albumSource.js';
import { getStorage, SCHEMA_VERSION } from './storage.js';
import { fileIdOf } from './stickerId.js';
import { kickAnnotation } from './annotate.js';

/** 每批条数（D8：给进度与中断粒度；203 张单次调用既无进度、被杀还整批白跑） */
export const IMPORT_BATCH_SIZE = 8;

/**
 * 导入进度状态初值（store.import 基底；running / done / error 三态由 runImport 落）
 * @returns {{ state: 'idle', total: number, done: number, added: number, existing: number,
 *            removed: number, error: string|null,
 *            failed: Array<{ uri: string, code: string|null, message: string }> }}
 */
export function initialImportState() {
  return { state: 'idle', total: 0, done: 0, added: 0, existing: 0, removed: 0, error: null, failed: [] };
}

/**
 * uri → 内容哈希 的持久索引（meta 键）：分享 URI 的读授权不跨进程持久（§2.4），
 * 而 id 必须由字节算出的 hash 才能得到 ⇒ 没有这张表，进程被杀后重入时 JS 只能把一整批不可读的 URI
 * 交给原生桥，换回「失败 203 张」（F2 要消除的正是这个症状）。表里命中且该 id 已在库 / 在墓碑 ⇒ 直接结账。
 */
const URI_INDEX_KEY = 'importUriIndex';

/** 索引条数上限（超了保留最近写入的部分）：防单个 meta 值无限长，代价是最旧的 URI 退回“无索引”行为 */
const URI_INDEX_CAP = 4000;

/** 串行链（先例 = storage.js 的 meta 写链同形）：面板发起与分享入口发起并发时排队，不交叉读写 known 集 */
let chain = Promise.resolve();

/**
 * 跑一次导入（同批可重复调用，结果收敛：第二次全部计入 existing）
 * @param {{ uris?: string[], source?: object, storage?: object, store?: object,
 *           now?: () => number, batchSize?: number, kick?: Function }} [opts]
 * @returns {Promise<ReturnType<typeof initialImportState>>} 计数终值（failed 逐条带 uri + code）
 */
export function runImport(opts = {}) {
  const job = chain.then(() => runOnce(opts));
  chain = job.catch(() => {}); // 单次失败不废链
  return job;
}

async function runOnce(opts) {
  const store = opts.store ?? null;
  const storage = opts.storage ?? getStorage();
  const source = opts.source ?? getAlbumSource();
  const now = opts.now ?? Date.now;
  const batchSize = opts.batchSize ?? IMPORT_BATCH_SIZE;
  const kick = opts.kick ?? kickAnnotation;
  // 存储不可用 = 业务闸未过：文件会落盘但记录无处安放（永久坏图，D2）⇒ 当场拒绝，不静默跳过
  if (!storage) throw new Error('导入失败：本地存储不可用');

  const uris = [...new Set((opts.uris ?? []).filter((u) => typeof u === 'string' && u.length > 0))];
  const stats = { ...initialImportState(), state: 'running', total: uris.length };
  // 库内 id 与墓碑各读一次快照：单写者（本模块串行链）+ 运行内新增即时入 known ⇒ 逐条 O(1) 判重
  const known = new Set((await storage.getAllStickers()).map((r) => r?.id));
  const tombstones = new Set(await storage.getRemovedIds());
  const index = { ...((await storage.getMeta(URI_INDEX_KEY)) ?? {}) };
  // F2：索引命中且该 id 已在库 / 在墓碑 ⇒ 直接结账，不交原生桥。重入时 URI 已不可读，
  // 交桥只会拿回一整批 ok:false（界面报「失败 N 张」），而这张图其实早就进来了。
  const pending = [];
  for (const uri of uris) {
    const hash = index[uri];
    const id = typeof hash === 'string' ? `f:${hash}` : null;
    if (id !== null && known.has(id)) {
      stats.done += 1;
      stats.existing += 1;
      continue;
    }
    if (id !== null && tombstones.has(id)) {
      stats.done += 1;
      stats.removed += 1;
      continue;
    }
    pending.push(uri);
  }
  await publish(store, stats, storage);

  // B51 实测：小米相册的云端图在批量拉取时会随机超时（一次 20 张 → 失败 2~49 张不稳定；
  // 一次 10 张 → 全成）。批次降到 8 并失败量逐条重试一次：能救回偶发的云端拉取，
  // 又不会把大批量彻底串行化（重试只针对失败项，成功的不会重读）。
  const RETRY_CODE = new Set(['ENOENT', 'EREAD', 'ETIMEOUT', 'EACCES']);
  const retryUris = [];
  try {
    for (let i = 0; i < pending.length; i += batchSize) {
      const rows = await source.importUris(pending.slice(i, i + batchSize));
      for (const row of rows) await settleRow(row, { storage, known, tombstones, index, stats, at: now() });
      for (const row of rows) {
        if (row.ok === false && RETRY_CODE.has(row.code)) retryUris.push(row.uri);
      }
      await saveIndex(storage, index);
      await publish(store, stats, storage); // 每批刷新：进度条与图库随批推进（AC-24 同点）
    }
    // 失败重试一次（同一 session 内 URI 授权仍有效）：救回云端拉取的偶发超时
    if (retryUris.length > 0) {
      // 先撤回首轮的失败结算（原地改数组，保住 stats.failed 的引用）：重试结果会重新计入
      const retrySet = new Set(retryUris);
      for (let k = stats.failed.length - 1; k >= 0; k -= 1) {
        if (retrySet.has(stats.failed[k].uri)) stats.failed.splice(k, 1);
      }
      stats.done -= retryUris.length;
      for (let i = 0; i < retryUris.length; i += batchSize) {
        const rows = await source.importUris(retryUris.slice(i, i + batchSize));
        for (const row of rows) await settleRow(row, { storage, known, tombstones, index, stats, at: now() });
        await saveIndex(storage, index);
        await publish(store, stats, storage);
      }
    }
  } catch (err) {
    stats.state = 'error';
    stats.error = String(err?.message ?? err);
    await saveIndex(storage, index).catch(() => {});
    await publish(store, stats, storage).catch(() => {});
    throw err;
  }

  stats.state = 'done';
  await publish(store, stats, storage);
  // 收尾 kick 不 await（与 main.js / views/import.js 的 `void kickAnnotation` 同款）：
  // 等整轮标注跑完才 resolve 会把导入串行链和分享入口的 busy 锁一起吊住（期间收到的分享会被丢弃）
  void Promise.resolve(kick({ store, storage, source })).catch((err) => console.error('导入后 kick 异常:', err));
  return stats;
}

/** 单条结算：ok:false → 失败行；已在库 → existing；在墓碑 → removed（不复活）；否则落库 → added */
async function settleRow(row, ctx) {
  const { stats } = ctx;
  stats.done += 1;
  if (!row?.ok) {
    stats.failed.push({ uri: row?.uri ?? '', code: row?.code ?? null, message: row?.message ?? '' });
    return;
  }
  const id = fileIdOf(row.hash); // 桥给坏 hash = 契约破坏：当场抛（不生成一条猜不回来的 id）
  if (ctx.known.has(id)) {
    ctx.index[row.uri] = row.hash; // 补齐索引（上次导入时索引可能还没记住这一条）
    stats.existing += 1;
    return;
  }
  if (ctx.tombstones.has(id)) {
    ctx.index[row.uri] = row.hash;
    stats.removed += 1; // 用户显式移除过的图不复活（AC-4 / T7）
    return;
  }
  await ctx.storage.putSticker(toImportedSticker(row, ctx.at));
  ctx.known.add(id);
  ctx.index[row.uri] = row.hash; // 记账：进程被杀后同一 URI 再交来，靠它认出「已导入过」（F2）
  stats.added += 1;
}

/** 索引落盘（每批一次）：超上限时只保留最近写入的部分（对象键序 = 插入序） */
async function saveIndex(storage, index) {
  const keys = Object.keys(index);
  if (keys.length > URI_INDEX_CAP) {
    for (const key of keys.slice(0, keys.length - URI_INDEX_CAP)) delete index[key];
  }
  await storage.putMeta(URI_INDEX_KEY, index);
}

/**
 * 桥结果行 → 记录（18 字段与 scan.js 的 toSticker 逐键相同，只换 id / ref / hash 三处取值，§2.1）
 * @param {{ hash: string, fileName: string, displayName?: string, mimeType: string, sizeBytes: number }} row
 * @param {number} at 导入时刻（dateAdded = 导入顺序 = 浏览顺序）
 * @returns {object} StickerRecord
 */
function toImportedSticker(row, at) {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: fileIdOf(row.hash),
    ref: { fileName: row.fileName, displayName: row.displayName || row.fileName, sizeBytes: row.sizeBytes },
    hash: row.hash,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    dateAdded: at,
    tags: [],
    description: '',
    ocr: '',
    userHint: '',
    vector: null,
    vectorDim: 1024,
    embeddingVersion: null,
    status: 'pending',
    lastError: null,
    annotationRev: 0,
    updatedAt: at,
  };
}

/** 进度 + 数据可见性的唯一出口：import 切片供面板，stickers 供图库 / 搜索（§2.4 收尾刷新） */
async function publish(store, stats, storage) {
  if (!store) return;
  const stickers = await storage.getAllStickers();
  store.setState({ import: { ...stats, failed: [...stats.failed] }, stickers });
}

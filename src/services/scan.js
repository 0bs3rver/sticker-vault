/**
 * 扫描流水线（D10：独立模块，source / storage / now 可注入）
 * 一次统一 diff（D1）产出三结果桶（full / incremental / missing 并入两桶）+ kind=noop 短路；
 * 读阶段 ①–⑥ 全内存、双短路零写入——任何读失败（requestAccess / listAlbums / listMedia / 存储读）
 * 发生在写阶段 ⑦ 之前即抛错、零写入；⑦ 一次性落库（顺序固定）；写阶段不动 removed 墓碑键。
 * B29：读阶段 ⑤′ 以源行 mediaId 逐条比对记录 ref.albumId（身份漂移检测 · 漂移行不属三桶），写阶段 ⑦-1b
 * 仅变更时单次 putStickers 刷新（重读 merge）；⑦-3 新桶行 open 取窄条件随迁（carryOpen）——记录跟随相册改名 / 跨相册移动。
 * B19 ①：partial 权限态下源只回授权子集，「不在结果里」= 系统隐藏、非消失——
 * 丢失/消失两桶停摆（missing/vanished 恒空 → ⑦ 删行/剪行/横幅/计数零消费）；full 态真丢失语义逐字保持。
 * 并发：模块级 running 锁，重入返回 null。
 */
import { getAlbumSource } from './albumSource.js';
import { getStorage, SCHEMA_VERSION } from './storage.js';

/** 扫描状态初值——store.scan 基底；scanning / done / error 三态由调用方落（§2） */
export function initialScanState() {
  return { state: 'idle', kind: null, added: 0, missing: 0, unchanged: 0, reason: null, error: null };
}

/** 模块级重入锁：同一时刻只允许一次扫描在途 */
let running = false;

/**
 * 执行一次扫描 @returns {Promise<ScanResult|null>} 重入 / 存储降级 → null
 * ScanResult = { ok, reason?, kind, added, missing, unchanged, listed, opened }（§2 契约）
 */
export async function runScan(opts = {}) {
  if (running) return null;
  running = true;
  try {
    return await scanOnce(opts);
  } finally {
    running = false;
  }
}

/** MediaRow（7 字段，源行形状）→ B1 StickerRecord（18 字段，登记时取值；hash=null 按 D5 标注批次消费时算） */
function toSticker(media, at) {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: `m:${media.mediaId}`,
    ref: {
      albumId: media.albumId,
      mediaStoreId: media.mediaId,
      relativePath: media.relativePath,
      displayName: media.displayName,
    },
    hash: null,
    mimeType: media.mimeType,
    sizeBytes: media.sizeBytes,
    dateAdded: media.dateAddedMs,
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

async function scanOnce({ source, storage, now }) {
  const st = storage ?? getStorage();
  // storageError 降级（D10 注入面）：存储降级位为真 → 跳过扫描，零写入、返回值不抛错
  if (!st) return null;
  const src = source ?? getAlbumSource();
  const time = now ?? Date.now;

  // ———— 读阶段 ①–⑥（全内存、零写入） ————

  const access = await src.requestAccess(); // ①
  if (access?.level === 'denied') return { ok: false, reason: 'denied' }; // 零写入、不抛错
  // B19 ①：partial（USER_SELECTED 授权子集）判据——严格等值，level 缺失/旧桥视同 full（原行为）
  const partial = access?.level === 'partial';

  const listedAlbums = await src.listAlbums(); // ② 相册源结果
  const albumRows = await st.getAlbums(); // ② albums 行快照
  const stickers = await st.getAllStickers(); // ② stickers 记录快照
  const removed = (await st.getMeta('removed')) ?? []; // ② meta removed 快照（⑥ 排除用）

  if (listedAlbums.length === 0) {
    // ③ 短路一：no-albums（零写入、不抛错；剪除不发生）
    return {
      ok: true, kind: 'noop', reason: 'no-albums',
      added: 0, missing: 0, unchanged: 0, listed: 0, opened: 0,
    };
  }

  // ③ scopedOpen = 剪除前快照 open 行 ∪ listAlbums 中尚无快照行的新相册（B17 §1.5：新相册缺省 open=false，首扫经后臂入范围）
  const snapshotIds = new Set(albumRows.map((row) => row.albumId));
  const scopedOpen = [...new Set([
    ...albumRows.filter((row) => row.open).map((row) => row.albumId),
    ...listedAlbums.filter((a) => !snapshotIds.has(a.albumId)).map((a) => a.albumId),
  ])];
  if (scopedOpen.length === 0) {
    // ③ 短路二：none-open（零写入、不抛错）
    return {
      ok: true, kind: 'noop', reason: 'none-open',
      added: 0, missing: 0, unchanged: 0, listed: 0, opened: 0,
    };
  }

  const scoped = new Set(scopedOpen);
  const listedIds = listedAlbums.filter((a) => scoped.has(a.albumId)).map((a) => a.albumId);
  const media = listedIds.length > 0 ? await src.listMedia(listedIds) : []; // 关闭相册永不查询（REQ 1.1）

  // ⑤′ 身份漂移（B29 · 读阶段 · 零写入）：以源行 mediaId 索引本轮列出的媒体，逐条比对快照记录——检测键 = ref.albumId
  // （源行是唯一可靠证据：改名 / 移动都不改 _ID）；漂移行不属任何既有桶（三桶 diff 契约零变）
  const srcById = new Map(media.map((m) => [m.mediaId, m]));
  const refOf = new Map(); // 记录 id → 新 albumId（漂移行）
  const carryCand = new Map(); // 新 albumId → Set<贡献该桶的旧 albumId>（供 D2 随迁判定）
  for (const s of stickers) {
    const m = srcById.get(s.ref?.mediaStoreId);
    if (!m || s.ref?.albumId === m.albumId) continue; // 未列出 / 身份一致 → 零动作（ref 缺失的损坏行同此跳过）
    refOf.set(s.id, m.albumId);
    if (!carryCand.has(m.albumId)) carryCand.set(m.albumId, new Set());
    carryCand.get(m.albumId).add(s.ref.albumId);
  }
  // 开放意图随迁（D2 窄条件）：新桶首次出现 ∧ 其吸收的漂移记录全部来自 open=true 旧行；已存在行的 open 永不改
  const carryOpen = new Set();
  for (const [newId, olds] of carryCand) {
    if (snapshotIds.has(newId)) continue; // 已有行 → 不迁（存量面由用户勾选恢复）
    if ([...olds].every((x) => albumRows.some((r) => r.albumId === x && r.open === true))) carryOpen.add(newId);
  }

  const mediaIdSet = new Set(media.map((m) => m.mediaId));
  // ⑤ 丢失桶：快照中 ref.albumId ∈ scopedOpen 且媒体已不在（union 只增不减——消失的开放相册照常计丢失）
  // B19 ①：partial 下媒体列表本就是授权子集，缺失 = 隐藏 → 桶停摆（⑦-2 删行 / ⑦-5 横幅 / 计数全零）
  const missing = partial ? [] : stickers.filter(
    (s) => scoped.has(s.ref?.albumId) && !mediaIdSet.has(s.ref?.mediaStoreId),
  );

  const stickerIds = new Set(stickers.map((s) => s.id));
  const removedIds = new Set(removed);
  const mediaIds = media.map((m) => `m:${m.mediaId}`);
  // ⑥ 新增桶：media 中 id ∉ stickers 快照全集 且 ∉ removed（用户显式移除不重登记）；幂等键 = 文件身份
  const added = media.filter((m) => !stickerIds.has(`m:${m.mediaId}`) && !removedIds.has(`m:${m.mediaId}`));
  const unchanged = mediaIds.filter((id) => stickerIds.has(id)).length;
  const listedSet = new Set(listedAlbums.map((a) => a.albumId));
  // 消失行（与开放态无关）：B19 ①——partial 下 listAlbums 缺失 = 隐藏 → 桶停摆（⑦-3 剪行零次，相册行与 open 保留）
  const vanished = partial ? [] : albumRows.filter((row) => !listedSet.has(row.albumId));
  const inScope = stickers.filter((s) => scoped.has(s.ref?.albumId));
  const kind = inScope.length === 0 && media.length > 0 ? 'full'
    : inScope.length > 0 ? 'incremental'
      : 'noop';

  // ———— 读写分界：②–⑥ 全为读取与内存计算，零写入；⑦ 起才落库 ————

  const at = time();
  if (added.length > 0) await st.putStickers(added.map((m) => toSticker(m, at))); // ⑦-1
  // ⑦-1b 身份刷新（B29 · 仅变更时写 · D1）：重读 merge——只以库内现行行 + 新 albumId 落库，防覆盖 ②–⑦ 之间
  // 的并发标注写（改名主场景 = 启动扫描，扫描期无在途标注写；失配记录下一轮按源行幂等重算）；稳态 K=0 ⇒ 记录写库为零、零额外读
  if (refOf.size > 0) {
    const fresh = new Map((await st.getAllStickers()).map((r) => [r.id, r]));
    const patch = [];
    for (const [id, albumId] of refOf) {
      const cur = fresh.get(id); // 期间被删（丢失 / 移除）→ 不复活
      if (cur) patch.push({ ...cur, ref: { ...cur.ref, albumId } });
    }
    if (patch.length > 0) await st.putStickers(patch); // 单次写、K 次 put（单 IDB 事务）
  }
  for (const s of missing) await st.delSticker(s.id); // ⑦-2（纯删除，不写墓碑）
  const upserts = listedAlbums.map((a) => { // ⑦-3 upsert（已有行 open 原样保留；新桶按 D2 窄条件随迁，同步 count/name/path）
    const row = albumRows.find((r) => r.albumId === a.albumId);
    return row
      ? { ...row, displayName: a.displayName, relativePath: a.relativePath, count: a.count }
      : {
        albumId: a.albumId,
        displayName: a.displayName,
        relativePath: a.relativePath,
        count: a.count,
        open: carryOpen.has(a.albumId),
        discoveredAt: at,
      };
  });
  if (upserts.length > 0) await st.putAlbums(upserts);
  for (const row of vanished) await st.delAlbum(row.albumId); // ⑦-3 剪除消失行
  await st.putMeta('lastScan', { at, kind, added: added.length, missing: missing.length }); // ⑦-4 审计留痕（本批无读方）
  if (missing.length > 0) await st.putMeta('missingNotice', { count: missing.length, at }); // ⑦-5 横幅（不清除）

  return {
    ok: true,
    kind,
    added: added.length,
    missing: missing.length,
    unchanged,
    listed: listedIds.length,
    opened: scopedOpen.length,
  };
}

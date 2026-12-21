/**
 * 标注备份：导出（组装 + 序列化）/ 导入（解析 + 五态判定 + 落库编排）。
 * 范围 = 标注层（12 键 `tags`/`description`/`ocr`/`userHint`/`annotationRev`/`hash`/…；12 键形状权威陈述见 docs/design/v1-single-relabel-design.md §2.6）+ 墓碑类 meta 键
 * （`meta.removed` + 归档快照 + 无快照标记）——不含原图 / 向量 / API Key / 相册开放态。
 * 纯函数 + 存储编排，零 DOM（落盘与确认对话框由 UI 层注入）。
 * 导入判定（设计 §1.5）：匹配键 `id` 优先 `hash` 次之；无匹配跳过；两 hash 非空且不等不恢复；
 * 否则按 `annotationRev` 取高（同代数保留本机 ⇒ 反复导入幂等）。
 */
import { SCHEMA_VERSION } from './storage.js';

/** 备份格式字面（识别 + 防误导入他文件） */
export const BACKUP_FORMAT = 'sticker-vault.annotation-backup';
/** 备份格式版本（未来加向量即 +1；旧 app 读到高版本 ⇒ 拒绝并提示升级） */
export const BACKUP_FORMAT_VERSION = 1;

/** 导出行键（12 键 · §1.4）；顺序即结构自描述 */
const ROW_KEYS = ['id', 'ref', 'hash', 'tags', 'description', 'ocr', 'status', 'lastError', 'annotationRev', 'updatedAt', 'promptVersion', 'userHint'];

/** 本机记录 → 导出行（缺键补 null ⇒ 12 键形状恒定；物理事实字段不导出，导入一律取本机行） */
function toRow(record) {
  const row = {};
  for (const key of ROW_KEYS) row[key] = record?.[key] ?? null;
  return row;
}

/** 归档快照 → 导出条目：`record.vector` 归零（`JSON.stringify(Float32Array)` 产出对象非数组，导回即破 18 字段形状 · §1.4） */
function toArchiveEntry(snapshot) {
  if (snapshot == null) return null;
  return {
    id: snapshot.id ?? null,
    removedAt: snapshot.removedAt ?? null,
    record: snapshot.record ? { ...snapshot.record, vector: null } : null,
  };
}

/** 时间 → 备份文件名（本地时区 `sticker-vault-backup-YYYYMMDD-HHmmss.json` · §1.4） */
export function backupFileName(now = Date.now) {
  const d = new Date(typeof now === 'function' ? now() : now);
  const p = (n) => String(n).padStart(2, '0');
  return `sticker-vault-backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
}

/** 组装备份文档（纯 · 结构见 §1.4） */
export function buildBackupDoc({ records = [], removed = [], archives = [], noSnapshots = [], appVersion = null, now = Date.now }) {
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    appVersion,
    exportedAt: typeof now === 'function' ? now() : now,
    counts: { stickers: records.length, removed: removed.length },
    stickers: records.map(toRow),
    removed: [...removed],
    removedArchive: archives.map(toArchiveEntry).filter(Boolean),
    removedNoSnapshot: noSnapshots.map((e) => ({ id: e?.id ?? null, reason: e?.reason ?? null, at: e?.at ?? null })),
  };
}

/** 文档 → 文本（纯 · 无缩进：备份是数据不是文档，体积优先 · §1.4） */
export function serializeBackup(doc) {
  return JSON.stringify(doc);
}

/**
 * 文本 → `{ ok:true, doc }` | `{ ok:false, reason }`（reason ∈ parse|format|format-version|shape|row-shape）。
 * 失败闭包（§2.2）：任一行缺 `id`（字符串）或 `tags`（数组）⇒ 整份拒绝，**不做部分导入**。
 */
export function parseBackup(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'parse' };
  }
  if (doc === null || typeof doc !== 'object' || doc.format !== BACKUP_FORMAT) return { ok: false, reason: 'format' };
  if (typeof doc.formatVersion !== 'number' || doc.formatVersion > BACKUP_FORMAT_VERSION) return { ok: false, reason: 'format-version' };
  if (!Array.isArray(doc.stickers)) return { ok: false, reason: 'shape' };
  for (const row of doc.stickers) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || !Array.isArray(row.tags)) return { ok: false, reason: 'row-shape' };
  }
  return { ok: true, doc };
}

/** 恢复行 = 本机行打补丁（物理事实字段取本机 · §1.5「恢复内容」）；`status='running'` 一律归 `pending`（导出瞬间的在途态无意义） */
function restoreRecord(local, row) {
  const status = row.status === 'running' ? 'pending' : (row.status ?? local.status);
  return {
    ...local,
    tags: row.tags,
    description: row.description ?? '',
    ocr: row.ocr ?? '',
    // 文件里有备注就用文件的；旧版文件无该键 ⇒ 保留本机备注（旧备份文件恢复不抹掉用户写的备注）
    userHint: typeof row.userHint === 'string' ? row.userHint : (local.userHint ?? ''),
    annotationRev: Number(row.annotationRev ?? 0) || 0,
    lastError: row.lastError ?? null,
    updatedAt: row.updatedAt ?? local.updatedAt,
    promptVersion: row.promptVersion ?? null,
    status,
    hash: local.hash == null ? (row.hash ?? null) : local.hash, // 本机空 ⇒ 回填文件值（让 hash 复用与陈旧判定立即生效）
    vector: null,
    embeddingVersion: null,
  };
}

/**
 * 导入判定（纯 · §1.5 五态 + 墓碑并集）。`local` = 本机全部 sticker 行；`localRemoved` = 本机 `meta.removed`。
 * @returns {{ writes: object[], removedUnion: string[], newRemovedIds: string[], stats: object }}
 *   stats = { total, restored, kept, same, skipped, stale, removedAdded, removedApplied }
 */
export function planImport({ local = [], localRemoved = [], doc }) {
  const localById = new Map(local.map((r) => [r.id, r]));
  const localByHash = new Map();
  for (const r of local) if (r.hash != null && !localByHash.has(r.hash)) localByHash.set(r.hash, r);

  const stats = { total: doc.stickers.length, restored: 0, kept: 0, same: 0, skipped: 0, stale: 0, removedAdded: 0, removedApplied: 0 };
  const writes = [];
  for (const row of doc.stickers) {
    const match = localById.get(row.id) ?? (row.hash != null ? localByHash.get(row.hash) : undefined) ?? null;
    if (!match) { stats.skipped += 1; continue; } // 行 1：无匹配 ⇒ 跳过（不插孤儿行）
    if (match.hash != null && row.hash != null && match.hash !== row.hash) { stats.stale += 1; continue; } // 行 2：内容已变 ⇒ 不恢复
    const fileRev = Number(row.annotationRev ?? 0) || 0;
    const localRev = Number(match.annotationRev ?? 0) || 0;
    if (fileRev > localRev) { writes.push(restoreRecord(match, row)); stats.restored += 1; } // 行 3：文件代数高 ⇒ 恢复
    else if (fileRev === localRev) stats.same += 1; // 行 4：同代数 ⇒ 保留本机（幂等）
    else stats.kept += 1; // 行 5：文件代数低 ⇒ 保留本机
  }

  const fileRemoved = Array.isArray(doc.removed) ? doc.removed : [];
  const known = new Set(localRemoved);
  const newRemovedIds = fileRemoved.filter((id) => !known.has(id)); // 并集只增不减（用户「我移除过它」的意图记录）
  stats.removedAdded = newRemovedIds.length;
  for (const id of newRemovedIds) if (localById.has(id)) stats.removedApplied += 1;
  return { writes, removedUnion: [...localRemoved, ...newRemovedIds], newRemovedIds, stats };
}

/** 导出编排（读库 → 组装文本 · §2.3）：零落盘——落盘由调用方注入 */
export async function exportBackup({ storage, appVersion = null, now = Date.now }) {
  const records = await storage.getAllStickers();
  const removed = await storage.getRemovedIds();
  const { archives, noSnapshots } = await storage.listRemovedMeta();
  const text = serializeBackup(buildBackupDoc({ records, removed, archives, noSnapshots, appVersion, now }));
  return { ok: true, name: backupFileName(now), text, count: records.length, removedCount: removed.length };
}

/**
 * 导入编排（parse → plan → 落库 · §2.3）。确认对话框由 UI 层完成，本函数只做数据面。
 * 落库次序：① 恢复行 → ② 归档键回写（先于删行守卫）→ ③ 删行守卫 → ④ 墓碑并集。
 */
export async function importBackup({ storage, text, now = Date.now }) {
  const parsed = parseBackup(text);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  const doc = parsed.doc;
  const at = typeof now === 'function' ? now() : now;
  const local = await storage.getAllStickers();
  const localRemoved = await storage.getRemovedIds();
  const { writes, removedUnion, newRemovedIds, stats } = planImport({ local, localRemoved, doc });
  const localById = new Map(local.map((r) => [r.id, r]));

  if (writes.length > 0) await storage.putStickers(writes); // ① 恢复行

  // ② 归档键回写（本机同 id 已有归档键则不覆盖 = 本机优先）；文件快照 vector 归零保持
  for (const entry of Array.isArray(doc.removedArchive) ? doc.removedArchive : []) {
    if (!entry || entry.id == null) continue;
    if ((await storage.getRemovedArchive(entry.id)) != null) continue;
    await storage.putRemovedArchive(entry.id, { id: entry.id, removedAt: entry.removedAt ?? at, record: entry.record ? { ...entry.record, vector: null } : null });
  }
  for (const entry of Array.isArray(doc.removedNoSnapshot) ? doc.removedNoSnapshot : []) {
    if (!entry || entry.id == null) continue;
    await storage.putRemovedNoSnapshot(entry.id, { reason: entry.reason ?? null, at: entry.at ?? at });
  }

  // ③ 删行守卫（每个新增墓碑 · §1.5）：同 id 已有归档键（含②由文件回写者）⇒ 跳过快照写，既有快照原样保留；
  //    无归档键 ⇒ 写「本机该行」快照 → 清旧无快照标记 → trimArchive（FIFO 淘汰）→ delSticker（②–⑤ 与 B28 移除写序逐句一致）
  for (const id of newRemovedIds) {
    const row = localById.get(id);
    if (!row) continue; // 本机无同名行 ⇒ 仅追加墓碑
    if ((await storage.getRemovedArchive(id)) == null) {
      await storage.putRemovedArchive(id, { id, removedAt: at, record: { ...row, vector: null } });
    }
    await storage.putRemovedNoSnapshot(id, null);
    await storage.trimArchive(at);
    await storage.delSticker(id);
  }

  await storage.putRemovedIds(removedUnion); // ④ 墓碑并集
  return { ok: true, stats };
}

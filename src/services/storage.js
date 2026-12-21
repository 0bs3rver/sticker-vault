/**
 * 仓储 API：stickers / settings / albums / meta 读写 + 启动水合
 * 职责切分（设计 §1.3）：store.js 只管内存态发布订阅（不改）；
 * 本层做后端读写与启动水合，写路径 = 视图 store.setState 后 storage.put*()（写穿）。
 * 打开/迁移失败 → openStorage/createStorage 抛错，由 main.js 捕获置 storageError。
 * B28 移除可恢复：移除时把整条记录快照写进 meta 仓 per-id 键（`removedArchive:<id>`），
 * 另加「已移除」清单 / 恢复 / 放弃恢复三方法与归档 FIFO 上限；墓碑 `removed` 仍为 string[]（扫描读侧零感知）。
 * 恢复路径只读写 stickers 与 meta ⇒ 不触碰标注队列（本模块不 import 标注链任何文件）。
 */
import { IdbBackend, MemoryBackend, SCHEMA_VERSION } from './backends.js';

export { SCHEMA_VERSION, MemoryBackend };

/** settings 仓库单行记录的 key（设计 §1.4：单行 providers） */
const SETTINGS_KEY = 'providers';

/** 归档快照键前缀：meta 仓按此前缀枚举全部可恢复副本（有快照 = 可恢复 · B28 §2.1） */
export const REMOVED_ARCHIVE_PREFIX = 'removedArchive:';
/** 无快照标记键前缀：记录「副本为什么不在」（淘汰 / 用户放弃），供行上如实说明（B28 §2.1） */
export const REMOVED_NO_SNAPSHOT_PREFIX = 'removedNoSnapshot:';
/** 归档 FIFO 上限——UI 披露「最近 N 张可找回」取此常量，禁止另写字面值（B28 §2.1） */
export const REMOVED_ARCHIVE_CAP = 50;

/** 单条归档键 / 单条无快照标记键（per-id：结构上无读-改-写 ⇒ 跨并发移除零丢失） */
export function removedArchiveKey(id) { return `${REMOVED_ARCHIVE_PREFIX}${id}`; }
export function removedNoSnapshotKey(id) { return `${REMOVED_NO_SNAPSHOT_PREFIX}${id}`; }

/** 墓碑类 meta 键判定（B26 清空/导出按此单点枚举，勿复制前缀字面量） */
export function isRemovedMetaKey(key) {
  return typeof key === 'string'
    && (key.startsWith(REMOVED_ARCHIVE_PREFIX) || key.startsWith(REMOVED_NO_SNAPSHOT_PREFIX));
}

/**
 * 模块级串行链（B28 §2.1 · 先例 = 标注批次的 publish 链同形）：墓碑数组的读-改-写与归档淘汰的
 * 唯一写序——两次并发移除不再交错覆盖（只换 per-id 归档键消不掉墓碑数组本身的读-改-写）。
 */
let metaWriteChain = Promise.resolve();
function serializeMetaWrite(fn) {
  const run = metaWriteChain.then(fn);
  metaWriteChain = run.catch(() => {}); // 单次失败不废链
  return run;
}

/** 向量统一 Float32Array|null 落库（读出同型）；plain array 入参在写入时转换 */
function normalizeVector(record) {
  const v = record.vector;
  if (v === null || v === undefined) return { ...record, vector: null };
  if (v instanceof Float32Array) return record;
  return { ...record, vector: new Float32Array(v) };
}

export class Storage {
  constructor(backend) {
    this.backend = backend;
  }

  /** @returns {Promise<Array>} 全部 sticker 记录（含 Float32Array 向量） */
  getAllStickers() {
    return this.backend.getAll('stickers');
  }

  async putSticker(s) {
    return this.backend.put('stickers', normalizeVector(s));
  }

  async putStickers(list) {
    return this.backend.bulkPut('stickers', list.map(normalizeVector));
  }

  /** settings 单行 providers 配置；无记录返回 null */
  async getSettings() {
    const row = await this.backend.get('settings', SETTINGS_KEY);
    return row ? row.value : null;
  }

  async saveSettings(cfg) {
    return this.backend.put('settings', { key: SETTINGS_KEY, value: cfg });
  }

  getAlbums() {
    return this.backend.getAll('albums');
  }

  putAlbums(list) {
    return this.backend.bulkPut('albums', list);
  }

  /** 按标注状态查（status 索引）——扫描/标注批次用 */
  queryByStatus(status) {
    return this.backend.byIndex('stickers', 'status', status);
  }

  /** 按内容 hash 查（hash 索引，B2 D5 契约消费）；hash=null 不命中任何行（与 IDB 索引不含 null 键同义） */
  queryByHash(hash) {
    if (hash === null || hash === undefined) return Promise.resolve([]);
    return this.backend.byIndex('stickers', 'hash', hash);
  }

  /** 条目移除（REQ 4.1，B1 占位转正）：只删 app 记录，相册原图不被触碰 */
  delSticker(id) {
    return this.backend.del('stickers', id);
  }

  /**
   * 组合移除（1.5 UI 移除专用 · B28 §2.1）= 写归档快照 + delSticker(id) + 追加 id 至 meta 键 `removed`。
   * 写序：① 读记录 → ② 有记录则写归档（`removedAt` 可注入）+ 清同 id 旧标记 + FIFO 淘汰
   *       → ③ delSticker → ④ 墓碑追加（includes 守卫保幂等）；② 失败时记录与墓碑零改动（移除未发生）。
   * 全程在串行链内 ⇒ 墓碑数组的读-改-写不再交错；归档键 per-id ⇒ 跨 id 并发零覆盖。
   * 语义分离（§2）：墓碑只记用户显式移除，扫描 ⑥ 据此不重登记；
   * delSticker 保持纯删除，供 1.3 ⑤ 丢失移除专用（防丢失移除污染墓碑数组）。
   */
  removeSticker(id, opts = {}) {
    const now = opts.now ?? Date.now;
    return serializeMetaWrite(async () => {
      const record = await this.backend.get('stickers', id);
      if (record) {
        const removedAt = now();
        await this.putMeta(removedArchiveKey(id), { id, removedAt, record });
        await this.putMeta(removedNoSnapshotKey(id), null); // 防御：重新移除不残留旧标记
        await this.trimArchive(removedAt);
      }
      await this.delSticker(id);
      const removed = (await this.getMeta('removed')) ?? [];
      if (!removed.includes(id)) await this.putMeta('removed', [...removed, id]);
    });
  }

  /**
   * FIFO 淘汰（B28 §2.1 · D3）：归档超上限 → 从最旧（`removedAt` 升序 · 同毫秒按 id 升序 · 确定性）
   * 只删快照 + 写 `{reason:'evicted'}` 标记；**墓碑永不动**（被淘汰的图不复活）。
   */
  async trimArchive(at) {
    const rows = (await this.backend.getAll('meta'))
      .filter((row) => typeof row?.key === 'string' && row.key.startsWith(REMOVED_ARCHIVE_PREFIX));
    if (rows.length <= REMOVED_ARCHIVE_CAP) return;
    rows.sort((a, b) => ((a.value?.removedAt ?? 0) - (b.value?.removedAt ?? 0))
      || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const row of rows.slice(0, rows.length - REMOVED_ARCHIVE_CAP)) {
      await this.putMeta(row.key, null);
      await this.putMeta(removedNoSnapshotKey(row.key.slice(REMOVED_ARCHIVE_PREFIX.length)), { reason: 'evicted', at });
    }
  }

  /**
   * 已移除清单（B28 §2.1 · 视图数据面）：**成员 = `meta.removed` 数组**、顺序 = 追加序倒序（最近在前）。
   * 逐条挂归档快照（有 → `snapshot`）与无快照标记（无快照时才读，有快照恒 `noCopy:null`——stale 标记不遮蔽可恢复行）。
   * 只读 meta 与归档，不查相册源、不取缩略图（D5）；一次 `getAll('meta')` 建键→值映射（同 `trimArchive` 读法）
   * ⇒ 读次数与墓碑条数无关（长清单不摊成逐行串行读）。
   * @returns {Promise<Array<{ id: string, removedAt: number|null, snapshot: object|null, noCopy: 'evicted'|'dropped'|null }>>}
   */
  async listRemoved() {
    const byKey = new Map((await this.backend.getAll('meta')).map((row) => [row.key, row.value]));
    const removed = byKey.get('removed') ?? [];
    const list = [];
    for (let i = removed.length - 1; i >= 0; i -= 1) {
      const id = removed[i];
      const snap = byKey.get(removedArchiveKey(id)) ?? null;
      if (snap) {
        list.push({ id, removedAt: snap.removedAt ?? null, snapshot: snap.record ?? null, noCopy: null });
        continue;
      }
      const mark = byKey.get(removedNoSnapshotKey(id)) ?? null;
      list.push({ id, removedAt: null, snapshot: null, noCopy: mark?.reason ?? null });
    }
    return list;
  }

  /** 墓碑 id 清单的具名读写（B26 A4/B7 统一走它；既有 `getMeta('removed')` 调用点本批零改） */
  async getRemovedIds() { return (await this.getMeta('removed')) ?? []; }
  putRemovedIds(ids) { return this.putMeta('removed', ids); }
  /** 归档快照键 / 无快照标记键的具名读写（键构造与判定单点在本模块——消费方勿复制前缀字面量） */
  getRemovedArchive(id) { return this.getMeta(removedArchiveKey(id)); }
  putRemovedArchive(id, value) { return this.putMeta(removedArchiveKey(id), value); }
  getRemovedNoSnapshot(id) { return this.getMeta(removedNoSnapshotKey(id)); }
  putRemovedNoSnapshot(id, value) { return this.putMeta(removedNoSnapshotKey(id), value); }

  /** 墓碑类 meta 键全量枚举（B26 A4 导出）：归档按 `removedAt` 升序（同毫秒按 id 升序 · 确定性）；无快照标记给 `{ id, reason, at }` */
  async listRemovedMeta() {
    const archives = [];
    const noSnapshots = [];
    for (const row of await this.backend.getAll('meta')) {
      if (row.key.startsWith(REMOVED_ARCHIVE_PREFIX)) archives.push(row.value);
      else if (row.key.startsWith(REMOVED_NO_SNAPSHOT_PREFIX)) noSnapshots.push({ id: row.key.slice(REMOVED_NO_SNAPSHOT_PREFIX.length), ...row.value });
    }
    archives.sort((a, b) => ((a?.removedAt ?? 0) - (b?.removedAt ?? 0)) || (a?.id < b?.id ? -1 : a?.id > b?.id ? 1 : 0));
    return { archives, noSnapshots };
  }

  /**
   * 清空本机标注数据（B26 B7 · §1.6）：`stickers` 全表 + 墓碑类 meta 键（`meta.removed` + 归档 / 无快照两族）；
   * `settings`（含 Vision Key）/ `albums` / 其余 meta（如 `annotatePromptVersion`）**保留**。串行链内执行（与在途移除的墓碑读-改-写不交错）。
   */
  clearAnnotationData() {
    return serializeMetaWrite(async () => {
      await this.backend.clear('stickers');
      for (const row of await this.backend.getAll('meta')) {
        if (row.key === 'removed' || isRemovedMetaKey(row.key)) await this.backend.del('meta', row.key);
      }
    });
  }

  /**
   * 恢复（B28 §2.2 三态）：id ∉ 墓碑 → `not-removed`（零写入）；本机已有同 id 记录 → `already-present`
   * （**零覆盖**，以本机行为准）；有快照 → `snapshot`（逐字段复原）；无快照 → `reimport`（清墓碑 + 清标记，
   * 由下次扫描重新登记为 `pending`）。三态均清墓碑与归档/标记键；不触碰标注队列。
   * @returns {Promise<{ ok: false, reason: 'not-removed' } | { ok: true, mode: 'snapshot'|'reimport'|'already-present', record?: object }>}
   */
  restoreSticker(id) {
    return serializeMetaWrite(async () => {
      const removed = (await this.getMeta('removed')) ?? [];
      if (!removed.includes(id)) return { ok: false, reason: 'not-removed' };
      const kept = removed.filter((x) => x !== id);
      const existing = await this.backend.get('stickers', id);
      if (existing) {
        await this.putMeta('removed', kept);
        await this.putMeta(removedArchiveKey(id), null);
        await this.putMeta(removedNoSnapshotKey(id), null);
        return { ok: true, mode: 'already-present', record: existing };
      }
      const snap = await this.getMeta(removedArchiveKey(id));
      if (snap?.record) {
        await this.putSticker(snap.record);
        await this.putMeta('removed', kept);
        await this.putMeta(removedArchiveKey(id), null);
        await this.putMeta(removedNoSnapshotKey(id), null);
        return { ok: true, mode: 'snapshot', record: snap.record };
      }
      await this.putMeta('removed', kept);
      await this.putMeta(removedArchiveKey(id), null); // 防御：归档键即便残存（record 为假值）也不留孤儿键
      await this.putMeta(removedNoSnapshotKey(id), null);
      return { ok: true, mode: 'reimport' };
    });
  }

  /**
   * 彻底放弃恢复（B28 §2.1 · D8）：删找回副本（归档键）+ 写 `{reason:'dropped'}` 标记；**墓碑保留**
   * （移除有效性不动 ⇒ 图不复活；名字不承诺行为没做的事）。
   * @returns {Promise<{ ok: false, reason: 'not-removed' } | { ok: true }>}
   */
  dropRestoreCopy(id) {
    return serializeMetaWrite(async () => {
      const removed = (await this.getMeta('removed')) ?? [];
      if (!removed.includes(id)) return { ok: false, reason: 'not-removed' };
      await this.putMeta(removedArchiveKey(id), null);
      await this.putMeta(removedNoSnapshotKey(id), { reason: 'dropped', at: Date.now() });
      return { ok: true };
    });
  }

  /** 相册行剪除（扫描 ⑦：系统中已消失的相册行） */
  delAlbum(albumId) {
    return this.backend.del('albums', albumId);
  }

  /** meta 单键读取（行形状 { key, value }）；缺键返回 null */
  async getMeta(key) {
    const row = await this.backend.get('meta', key);
    return row ? row.value : null;
  }

  /** meta 单键写入；value=null 即清键 */
  async putMeta(key, value) {
    if (value === null || value === undefined) {
      await this.backend.del('meta', key);
      return;
    }
    await this.backend.put('meta', { key, value });
  }
}

/** 用给定后端构造并打开仓储（测试入口：MemoryBackend；抛错 = 打开/迁移失败） */
export async function createStorage(backend) {
  await backend.open();
  return new Storage(backend);
}

/** 生产后端单例（IdbBackend）。失败抛错 → main.js 置 storageError */
let singleton = null;
export async function openStorage() {
  if (singleton) return singleton;
  singleton = await createStorage(new IdbBackend());
  return singleton;
}

/** 当前已打开的仓储；未打开/打开失败返回 null */
export function getStorage() {
  return singleton;
}

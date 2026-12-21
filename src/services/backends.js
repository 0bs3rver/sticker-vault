/**
 * 存储后端抽象：IdbBackend（生产）/ MemoryBackend（node --test）同契约
 * 契约：open() · get · put · bulkPut · getAll · byIndex · del · clear
 *      （+ 迁移期原语：createObjectStore（结构 DDL）· migrateRecords（记录级变换））
 *
 * SCHEMA_VERSION 是全项目唯一权威源（升版只改这里 + 追加 MIGRATIONS）。结构与记录级变换都随 IDB
 * version 同一次提交（无半迁移窗口）；两个后端的迁移原语都是**同步**的，故变换写成后端无关纯函数、可单测。
 */

/** 当前库版本（v2 = 记录新增备注字段 `userHint`）。单一权威源，勿在别处重复声明。 */
export const SCHEMA_VERSION = 2;

/**
 * v1 → v2 记录级变换：补 `userHint=''`、`schemaVersion` 对齐 2（字段名即「本行按哪版形状存」）。
 * `?? ''` 让同一行重复跑同一迁移得同一结果（幂等）；除这两键外每行逐字保留，行数不变（升级不丢记录）。
 * @param {object} row v1 记录
 * @returns {object} v2 记录
 */
export function toV2(row) {
  return { ...row, userHint: row.userHint ?? '', schemaVersion: 2 };
}

/**
 * 有序迁移数组：MIGRATIONS[i] 负责 i → i+1 版（升级时从 oldVersion 起逐个执行）。
 * 每项签名 ((backend) => void)，**同步**——两个后端的 open() 都直接 for 循环调用、从不 await。
 * 可用原语：`createObjectStore`（结构）· `migrateRecords`（记录级变换）。
 * @type {((b: { createObjectStore(name: string, opts: { keyPath: string, indexes?: string[] }): void,
 *                   migrateRecords(storeName: string, fn: (row: object) => object): void }) => void)[]}
 */
export const MIGRATIONS = [
  (backend) => {
    backend.createObjectStore('stickers', {
      keyPath: 'id',
      indexes: ['albumId', 'status', 'hash', 'dateAdded'],
    });
    backend.createObjectStore('albums', { keyPath: 'albumId' });
    backend.createObjectStore('settings', { keyPath: 'key' });
    backend.createObjectStore('meta', { keyPath: 'key' });
  },
  (backend) => backend.migrateRecords('stickers', toV2),
];

const DB_NAME = 'sticker-vault';

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error);
  });
}

/** 生产后端：Capacitor WebView 与浏览器同路径 */
export class IdbBackend {
  constructor() {
    /** @type {IDBDatabase|null} */
    this.db = null;
    /** @type {IDBTransaction|null} 迁移期（onupgradeneeded）持有的 versionchange 事务 */
    this._upgradeTx = null;
    this.migrationsRun = [];
  }

  /** 打开数据库并在 version 升级时按序执行迁移 */
  async open() {
    if (this.db) return;
    if (typeof indexedDB === 'undefined') {
      throw new Error('IndexedDB 不可用（非浏览器环境应使用 MemoryBackend）');
    }
    const req = indexedDB.open(DB_NAME, SCHEMA_VERSION);
    req.onupgradeneeded = (ev) => {
      const oldVersion = ev.oldVersion;
      this.db = req.result; // 升级期即可用（success 后赋同值）
      this._upgradeTx = req.transaction;
      try {
        for (let v = oldVersion; v < MIGRATIONS.length; v++) {
          MIGRATIONS[v](this);
          this.migrationsRun.push(v);
        }
      } finally {
        this._upgradeTx = null;
      }
    };
    this.db = await requestToPromise(req);
    this.db.onversionchange = () => this.db?.close();
  }

  /** 迁移期 DDL：仅在 onupgradeneeded 内被 MIGRATIONS 调用 */
  createObjectStore(name, opts) {
    if (!this._upgradeTx) throw new Error('createObjectStore 只能在版本升级事务中调用');
    const store = this.db.createObjectStore(name, { keyPath: opts.keyPath });
    for (const idx of opts.indexes ?? []) store.createIndex(idx, idx);
  }

  /**
   * 迁移期记录级变换：仅在 onupgradeneeded 内被 MIGRATIONS 调用，同步下达、不返回 promise（@see MIGRATIONS）。
   * `getAll()` 同步发在升级事务上 ⇒ 事务始终有挂起请求、不会被提前提交；回调里逐行 `put`、中途不 await
   * （await 会让 versionchange 事务失活）⇒ open() resolve 时迁移已随事务提交，无半迁移窗口。
   * `fn` 抛错 ⇒ 显式 `tx.abort()`（不靠事件回调抛裸错那条隐式中止）：随事务回滚，库仍是升级前版本。
   */
  migrateRecords(storeName, fn) {
    const tx = this._upgradeTx; // 事务引用在 onupgradeneeded 返回后被清空 ⇒ 闭包先抓住
    if (!tx) throw new Error('migrateRecords 只能在版本升级事务中调用');
    const os = tx.objectStore(storeName);
    const req = os.getAll();
    req.onsuccess = () => {
      try {
        for (const row of req.result) os.put(fn(row));
      } catch (err) {
        console.error('记录级迁移失败，已中止版本升级事务（库保持升级前版本）:', err);
        tx.abort();
      }
    };
  }

  _tx(names, mode) {
    if (!this.db) throw new Error('后端未 open()');
    return this.db.transaction(names, mode);
  }

  async get(store, key) {
    const tx = this._tx(store, 'readonly');
    const done = transactionDone(tx);
    try {
      const result = await requestToPromise(tx.objectStore(store).get(key));
      await done;
      return result ?? null;
    } catch (err) {
      await done.catch(() => {}); // 事务中止的失败在此收口，避免悬空未处理拒绝
      throw err;
    }
  }

  async put(store, record) {
    const tx = this._tx(store, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(store).put(record);
    await done;
    return record;
  }

  async bulkPut(store, records) {
    const tx = this._tx(store, 'readwrite');
    const done = transactionDone(tx);
    const os = tx.objectStore(store);
    for (const record of records) os.put(record);
    await done;
    return records.length;
  }

  async getAll(store) {
    const tx = this._tx(store, 'readonly');
    const done = transactionDone(tx);
    try {
      const result = await requestToPromise(tx.objectStore(store).getAll());
      await done;
      return result;
    } catch (err) {
      await done.catch(() => {});
      throw err;
    }
  }

  async byIndex(store, index, value) {
    const tx = this._tx(store, 'readonly');
    const done = transactionDone(tx);
    try {
      const result = await requestToPromise(tx.objectStore(store).index(index).getAll(value));
      await done;
      return result;
    } catch (err) {
      await done.catch(() => {});
      throw err;
    }
  }

  async del(store, key) {
    const tx = this._tx(store, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(store).delete(key);
    await done;
  }

  /** 清空整仓（B26 B7：一次事务完成，避免逐条删除）；**只删数据行，不动仓结构/索引** */
  async clear(store) {
    const tx = this._tx(store, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(store).clear();
    await done;
  }

  async close() {
    this.db?.close();
    this.db = null;
  }
}

/**
 * 测试后端：内存 Map 实现，与 IdbBackend 同契约
 * @param {{ fromVersion?: number, seed?: Record<string, object[]> }} [opts]
 *   fromVersion = 打开时模拟的起始版本（默认 0 = 全新库；N = 已处于 vN 的库）
 *   seed = 老库里的记录（仓名 → 行数组），在结构建好、迁移执行前写入（模拟「老库 + 老数据」）
 */
export class MemoryBackend {
  constructor(opts = {}) {
    this.fromVersion = opts.fromVersion ?? 0;
    /** @type {Record<string, object[]>|null} 升级前写入的老记录（见 @param） */
    this.seed = opts.seed ?? null;
    /** @type {Map<string, { records: Map<any, any>, keyPath: string, indexes: Set<string> }>} */
    this.stores = new Map();
    /** 实际执行过的迁移下标（按执行顺序，供「迁移按序执行」断言） */
    this.migrationsRun = [];
  }

  async open() {
    // fromVersion = N：先按 MIGRATIONS[0..N-1] 建出 vN 结构（不记入 migrationsRun），
    // 结构建好、迁移执行前写入老记录（模拟老库升级前的数据行），再跑 MIGRATIONS[N..]（记入）
    for (let v = 0; v < this.fromVersion; v++) MIGRATIONS[v](this);
    if (this.seed) {
      for (const [name, rows] of Object.entries(this.seed)) {
        const s = this._store(name);
        for (const row of rows) s.records.set(row[s.keyPath], structuredClone(row));
      }
    }
    for (let v = this.fromVersion; v < MIGRATIONS.length; v++) {
      MIGRATIONS[v](this);
      this.migrationsRun.push(v);
    }
  }

  createObjectStore(name, opts) {
    if (this.stores.has(name)) throw new Error(`object store 已存在: ${name}`);
    this.stores.set(name, {
      records: new Map(),
      keyPath: opts.keyPath,
      indexes: new Set(opts.indexes ?? []),
    });
  }

  /**
   * 迁移期记录级变换（与 IdbBackend 同契约）：同步遍历替换——不复用本类的 async get／put
   * （迁移在 open() 的同步循环里跑，返 promise 会让迁移落到 open() resolve 之后）。
   */
  migrateRecords(storeName, fn) {
    const s = this._store(storeName);
    for (const [key, row] of [...s.records]) s.records.set(key, structuredClone(fn(row)));
  }

  _store(name) {
    const store = this.stores.get(name);
    if (!store) throw new Error(`未知对象仓库: ${name}`);
    return store;
  }

  async get(store, key) {
    return this._store(store).records.get(key) ?? null;
  }

  async put(store, record) {
    const s = this._store(store);
    // 写入克隆：模拟 IndexedDB structured clone（读出不再是同一对象引用）
    s.records.set(record[s.keyPath], structuredClone(record));
    return record;
  }

  async bulkPut(store, records) {
    const s = this._store(store);
    for (const record of records) s.records.set(record[s.keyPath], structuredClone(record));
    return records.length;
  }

  async getAll(store) {
    return [...this._store(store).records.values()];
  }

  async byIndex(store, index, value) {
    const s = this._store(store);
    if (!s.indexes.has(index)) throw new Error(`未知索引: ${store}.${index}`);
    return [...s.records.values()].filter((r) => r[index] === value);
  }

  async del(store, key) {
    this._store(store).records.delete(key);
  }

  async clear(store) {
    this._store(store).records.clear();
  }
}

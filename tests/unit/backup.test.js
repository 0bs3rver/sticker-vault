import test from 'node:test';
import assert from 'node:assert/strict';
import { REMOVED_ARCHIVE_CAP, REMOVED_ARCHIVE_PREFIX } from '../../src/services/storage.js';
import { SCHEMA_VERSION, MIGRATIONS } from '../../src/services/backends.js';
import {
  BACKUP_FORMAT,
  buildBackupDoc,
  serializeBackup,
  parseBackup,
  planImport,
  exportBackup,
  importBackup,
} from '../../src/services/backup.js';
import { makeSticker, fresh } from './removedFixtures.js';

/** 固定 now（注入面：与 removedFixtures.fixedNow 同值） */
const NOW = 1_727_300_000_000;

/** 已标注完成行（含 B11 `promptVersion`） */
function doneSticker(over = {}) {
  return makeSticker({
    status: 'done',
    annotationRev: 1,
    hash: 'hash-1',
    tags: ['开心'],
    description: '描述',
    ocr: 'OCR',
    updatedAt: NOW,
    promptVersion: 3,
    ...over,
  });
}

/** 重登记（等价真机「卸载重装 → 启动扫描完成」）：同 id 的 `pending` 空壳行（`hash:null` / `annotationRev:0`） */
function reregister(id) {
  return makeSticker({ id, status: 'pending', annotationRev: 0, hash: null, tags: [], description: '', ocr: '', updatedAt: NOW });
}

/** 文档行（11 键 · §1.4） */
function docRow(over = {}) {
  return {
    id: 'm:1', ref: null, hash: null, tags: [], description: '', ocr: '', status: 'done',
    lastError: null, annotationRev: 1, updatedAt: NOW, promptVersion: 1, ...over,
  };
}

test('往返复原：导出 → 清空 → 重登记同 id pending 行 → 导入 ⇒ 逐字段相等且 skipped=0（AC-4）', async () => {
  const storage = await fresh();
  const seeds = [
    doneSticker({ id: 'm:1', hash: 'h1', tags: ['开心', '笑'], description: '第一条', ocr: '', annotationRev: 1 }),
    doneSticker({ id: 'm:2', hash: 'h2', tags: ['鼓掌'], description: '第二条中文描述', ocr: '图上文字', annotationRev: 1 }),
    doneSticker({ id: 'm:3', hash: 'h3', tags: ['无语'], description: '第三条', ocr: '', annotationRev: 2 }),
  ];
  await storage.putStickers(seeds);

  const exported = await exportBackup({ storage, appVersion: '0.10.5', now: () => NOW });
  assert.match(exported.name, /^sticker-vault-backup-\d{8}-\d{6}\.json$/);
  assert.equal(exported.count, 3);

  await storage.clearAnnotationData(); // 清空 = 卸载重装等价面
  assert.equal((await storage.getAllStickers()).length, 0);
  await storage.putStickers([reregister('m:1'), reregister('m:2'), reregister('m:3')]); // 重登记（启动扫描完成）

  const res = await importBackup({ storage, text: exported.text, now: () => NOW });
  assert.equal(res.ok, true);
  assert.equal(res.stats.skipped, 0);
  assert.equal(res.stats.restored, 3, '重登记后 id 全命中 ⇒ 全恢复');

  const after = new Map((await storage.getAllStickers()).map((r) => [r.id, r]));
  for (const seed of seeds) {
    const got = after.get(seed.id);
    for (const key of ['tags', 'description', 'ocr', 'annotationRev', 'hash', 'promptVersion']) {
      assert.deepEqual(got[key], seed[key], `${seed.id}.${key} 逐字段复原`);
    }
    assert.equal(got.status, 'done');
  }
});

test('planImport 五态：restored / same / kept / skipped / stale 各至少一例（AC-5）', () => {
  const local = [
    makeSticker({ id: 'm:1', annotationRev: 0, hash: null, status: 'pending' }),
    makeSticker({ id: 'm:2', annotationRev: 1, hash: 'h2', status: 'done' }),
    makeSticker({ id: 'm:3', annotationRev: 3, hash: 'h3', status: 'done' }),
    makeSticker({ id: 'm:4', annotationRev: 1, hash: 'h4', status: 'done' }),
  ];
  const doc = { removed: [], stickers: [
    docRow({ id: 'm:1', hash: 'h1', annotationRev: 1 }), // restored
    docRow({ id: 'm:2', hash: 'h2', annotationRev: 1 }), // same
    docRow({ id: 'm:3', hash: 'h3', annotationRev: 1 }), // kept（文件代数低）
    docRow({ id: 'm:4', hash: 'h4x', annotationRev: 2 }), // stale（内容已变：两 hash 非空且不等）
    docRow({ id: 'm:9', hash: 'h9', annotationRev: 1 }), // skipped（无匹配行）
  ] };
  const { writes, stats } = planImport({ local, localRemoved: [], doc });
  assert.equal(stats.total, 5);
  assert.equal(stats.restored, 1);
  assert.equal(stats.same, 1);
  assert.equal(stats.kept, 1);
  assert.equal(stats.stale, 1);
  assert.equal(stats.skipped, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, 'm:1');
  assert.equal(writes[0].hash, 'h1', '本机 hash=null ⇒ 回填文件值');
  assert.deepEqual(writes[0].tags, []);
});

test('匹配键 id 优先 hash 次之：id 未命中时按 hash 命中本机行（hash=null 的行不进索引）', () => {
  const local = [
    makeSticker({ id: 'm:100', hash: 'same', annotationRev: 0, status: 'pending' }),
    makeSticker({ id: 'm:200', hash: null, annotationRev: 0, status: 'pending' }),
  ];
  const doc = { removed: [], stickers: [docRow({ id: 'm:999', hash: 'same', annotationRev: 1, tags: ['走hash'] })] };
  const { writes, stats } = planImport({ local, localRemoved: [], doc });
  assert.equal(stats.restored, 1);
  assert.equal(writes[0].id, 'm:100', '按 hash 命中（本机 hash=null 行不参与）');
});

test('在途态归位：文件 status=running ⇒ 恢复后取 pending', () => {
  const local = [makeSticker({ id: 'm:1', annotationRev: 0, hash: null, status: 'pending' })];
  const doc = { removed: [], stickers: [docRow({ id: 'm:1', hash: 'h1', annotationRev: 1, status: 'running' })] };
  const { writes } = planImport({ local, localRemoved: [], doc });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'pending');
});

test('重复导入同一文本幂等：第二次 restored=0（同代数保留本机）', async () => {
  const storage = await fresh();
  const seed = doneSticker({ id: 'm:1', hash: 'h1', annotationRev: 1, tags: ['x'] });
  await storage.putStickers([seed]);
  const text = serializeBackup(buildBackupDoc({ records: [seed], removed: [], now: () => NOW }));
  const first = await importBackup({ storage, text });
  const second = await importBackup({ storage, text });
  assert.equal(first.stats.same, 1);
  assert.equal(second.stats.restored, 0);
  assert.equal(second.stats.same, 1);
});

test('墓碑合并 + 删行守卫：新增墓碑删本机行、副本进归档（AC-5）', async () => {
  const storage = await fresh();
  await storage.putStickers([makeSticker({ id: 'm:9', hash: 'h9', status: 'done', annotationRev: 2, tags: ['旧标注'] })]);
  assert.deepEqual(await storage.getRemovedIds(), []);

  const text = serializeBackup(buildBackupDoc({ records: [], removed: ['m:9'], now: () => NOW }));
  const res = await importBackup({ storage, text, now: () => NOW });
  assert.equal(res.stats.removedAdded, 1);
  assert.equal(res.stats.removedApplied, 1);
  assert.deepEqual(await storage.getRemovedIds(), ['m:9']);
  assert.equal((await storage.getAllStickers()).some((s) => s.id === 'm:9'), false, '被墓碑命中的本机行被删');
  const snap = await storage.getRemovedArchive('m:9');
  assert.ok(snap?.record, '本机行副本进归档');
  assert.equal(snap.record.annotationRev, 2);
  assert.equal(snap.record.vector, null);
});

test('同 id 归档键守卫（文件快照优先）：重登记空壳行 + 文件带标注快照 ⇒ 归档保留文件那份（AC-5）', async () => {
  const storage = await fresh();
  await storage.putStickers([reregister('m:9')]); // 空壳（annotationRev 0 / hash null）
  const fileRecord = doneSticker({ id: 'm:9', hash: 'h9', annotationRev: 5, tags: ['文件标注'] });
  const text = serializeBackup(buildBackupDoc({
    records: [],
    removed: ['m:9'],
    archives: [{ id: 'm:9', removedAt: NOW, record: fileRecord }],
    now: () => NOW,
  }));

  const res = await importBackup({ storage, text, now: () => NOW });
  assert.equal(res.stats.removedApplied, 1);
  assert.equal((await storage.getAllStickers()).some((s) => s.id === 'm:9'), false);
  const snap = await storage.getRemovedArchive('m:9');
  assert.equal(snap.record.annotationRev, 5, '既有（文件）快照不被本机空壳顶掉');
  assert.deepEqual(snap.record.tags, ['文件标注']);
  assert.equal(snap.record.vector, null);
});

test('导入触发归档淘汰：并集超上限 ⇒ 归档键 ≤ REMOVED_ARCHIVE_CAP 且被淘汰者带 evicted（AC-5）', async () => {
  const storage = await fresh();
  const oldIds = Array.from({ length: REMOVED_ARCHIVE_CAP }, (_, i) => `m:${i + 1}`);
  for (let i = 0; i < oldIds.length; i += 1) {
    await storage.putRemovedArchive(oldIds[i], { id: oldIds[i], removedAt: NOW + i, record: doneSticker({ id: oldIds[i], annotationRev: 2 }) });
  }
  await storage.putRemovedIds(oldIds);
  await storage.putStickers([reregister('m:900'), reregister('m:901')]); // 文件两条新墓碑在本机有重登记空壳行

  const text = serializeBackup(buildBackupDoc({
    records: [],
    removed: [...oldIds, 'm:900', 'm:901'],
    archives: [
      { id: 'm:900', removedAt: NOW + 1000, record: doneSticker({ id: 'm:900', annotationRev: 2 }) },
      { id: 'm:901', removedAt: NOW + 1001, record: doneSticker({ id: 'm:901', annotationRev: 2 }) },
    ],
    now: () => NOW,
  }));
  const res = await importBackup({ storage, text, now: () => NOW });

  const keys = (await storage.backend.getAll('meta')).map((r) => r.key).filter((k) => k.startsWith(REMOVED_ARCHIVE_PREFIX));
  assert.ok(keys.length <= REMOVED_ARCHIVE_CAP, `归档键 ${keys.length} ≤ ${REMOVED_ARCHIVE_CAP}`);
  const evicted = await storage.getRemovedNoSnapshot('m:1');
  assert.equal(evicted?.reason, 'evicted', '最旧快照被淘汰且留原因（非静默丢失）');
  assert.equal(res.stats.removedApplied, 2);
});

test('导出空库：counts={0,0}；再次导入全 0 无报错', async () => {
  const storage = await fresh();
  const exported = await exportBackup({ storage, now: () => NOW });
  assert.deepEqual(JSON.parse(exported.text).counts, { stickers: 0, removed: 0 });
  const res = await importBackup({ storage, text: exported.text });
  assert.equal(res.ok, true);
  assert.equal(res.stats.total, 0);
  assert.equal(res.stats.skipped, 0);
});

test('parseBackup 失败闭包：parse / format / format-version / shape / row-shape（§2.2）', () => {
  assert.equal(parseBackup('abc').reason, 'parse');
  assert.equal(parseBackup('{"format":"x"}').reason, 'format');
  assert.equal(parseBackup(JSON.stringify({ format: BACKUP_FORMAT, formatVersion: 2 })).reason, 'format-version');
  assert.equal(parseBackup(JSON.stringify({ format: BACKUP_FORMAT, formatVersion: 1 })).reason, 'shape');
  assert.equal(parseBackup(JSON.stringify({ format: BACKUP_FORMAT, formatVersion: 1, stickers: [{ id: 'm:1' }] })).reason, 'row-shape');
});

test('importBackup 拒绝坏文件：零写入', async () => {
  const storage = await fresh();
  await storage.putStickers([makeSticker({ id: 'm:1' })]);
  for (const [text, reason] of [['abc', 'parse'], ['{"format":"x"}', 'format']]) {
    const res = await importBackup({ storage, text });
    assert.equal(res.ok, false);
    assert.equal(res.reason, reason);
  }
  assert.equal((await storage.getAllStickers()).length, 1, '整份拒绝 ⇒ 零写入');
});

test('schema 零静默变更：SCHEMA_VERSION===2 且 MIGRATIONS.length===2（B76 升至 v2）', () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.equal(MIGRATIONS.length, 2);
});

test('6.11 备注随备份往返：导出带上 userHint、恢复后取文件值（两处白名单各一处）', async () => {
  const storage = await fresh();
  const seed = doneSticker({ id: 'm:1', hash: 'h1', annotationRev: 1, userHint: '梗图' });
  await storage.putStickers([seed]);

  const exported = await exportBackup({ storage, now: () => NOW });
  assert.equal(JSON.parse(exported.text).stickers[0].userHint, '梗图', '导出侧 ROW_KEYS 含 userHint');

  await storage.clearAnnotationData(); // 清空 = 卸载重装等价面
  await storage.putStickers([reregister('m:1')]); // 重登记空壳行（无备注）
  const res = await importBackup({ storage, text: exported.text, now: () => NOW });
  assert.equal(res.stats.restored, 1);
  assert.equal((await storage.getAllStickers())[0].userHint, '梗图', '恢复侧 restoreRecord 写入备注');
});

test('6.12 旧备份文件（行无 userHint 键）恢复不抹掉本机备注', () => {
  const local = [makeSticker({ id: 'm:1', annotationRev: 1, hash: 'h1', status: 'done', userHint: '本机备注' })];
  const doc = { removed: [], stickers: [docRow({ id: 'm:1', hash: 'h1', annotationRev: 2 })] }; // docRow 不带该键 = 旧版文件
  const { writes, stats } = planImport({ local, localRemoved: [], doc });
  assert.equal(stats.restored, 1);
  assert.equal(writes[0].userHint, '本机备注', '旧文件无该键 ⇒ 保留本机值（?? \'\' 会抹掉用户写的备注）');
});

test('体积：5000 条合成记录序列化 < 8 MB（AC-6）', () => {
  const tags = ['一二三', '四五六', '七八九', '十十一十', '十二十三十', '十四十五'];
  const records = Array.from({ length: 5000 }, (_, i) => makeSticker({
    id: `m:${i}`, hash: `hash-${i}`, tags, description: '三'.repeat(30), ocr: '', status: 'done', annotationRev: 1, promptVersion: 1,
  }));
  const bytes = new TextEncoder().encode(serializeBackup(buildBackupDoc({ records, removed: [], now: () => NOW }))).length;
  console.log(`    [体积] 5000 条 = ${bytes} B（${(bytes / 5000).toFixed(1)} B/条 · 每千条 ${(bytes / 5).toFixed(0)} B）`);
  assert.ok(bytes < 8_000_000, `序列化字节数 ${bytes} < 8 MB`);
});

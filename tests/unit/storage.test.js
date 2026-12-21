import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBackend, createStorage, SCHEMA_VERSION, isRemovedMetaKey } from '../../src/services/storage.js';
import { MIGRATIONS } from '../../src/services/backends.js';

/** 按设计 §1.2 StickerRecord（17 字段）构造记录 */
function makeSticker(over = {}) {
  return {
    schemaVersion: 1,
    id: 'm:1',
    ref: { albumId: '1001', mediaStoreId: 1, relativePath: 'Pictures/表情包/', displayName: '开心_001.png' },
    hash: 'hash-1',
    mimeType: 'image/png',
    sizeBytes: 50_000,
    dateAdded: 1_727_000_000_000,
    tags: [],
    description: '',
    ocr: '',
    vector: null,
    vectorDim: 1024,
    embeddingVersion: null,
    status: 'pending',
    lastError: null,
    annotationRev: 0,
    updatedAt: 1_727_000_000_000,
    ...over,
  };
}

async function openFresh() {
  return createStorage(new MemoryBackend());
}

test('空库水合：4 仓库建齐，读出全空', async () => {
  const storage = await openFresh();
  assert.deepEqual([...storage.backend.stores.keys()], ['stickers', 'albums', 'settings', 'meta']);
  assert.deepEqual(await storage.getAllStickers(), []);
  assert.equal(await storage.getSettings(), null);
  assert.deepEqual(await storage.getAlbums(), []);
});

test('CRUD：新增/覆盖更新/删除 + status 索引查询', async () => {
  const storage = await openFresh();
  await storage.putSticker(makeSticker());
  await storage.putSticker(makeSticker({ description: '改过的' }));
  let all = await storage.getAllStickers();
  assert.equal(all.length, 1, '同 id 覆盖不重复');
  assert.equal(all[0].description, '改过的');

  await storage.putStickers([
    makeSticker({ id: 'm:2', status: 'done' }),
    makeSticker({ id: 'm:3' }),
  ]);
  assert.equal((await storage.getAllStickers()).length, 3);

  await storage.delSticker('m:2');
  assert.deepEqual((await storage.getAllStickers()).map((s) => s.id).sort(), ['m:1', 'm:3']);

  const done = await storage.queryByStatus('done');
  assert.deepEqual(done.map((s) => s.id), [], 'm:2 已删除');
  const pending = await storage.queryByStatus('pending');
  assert.deepEqual(pending.map((s) => s.id).sort(), ['m:1', 'm:3']);
});

test('settings 往返：providers 单行读写一致', async () => {
  const storage = await openFresh();
  const cfg = {
    vision: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-a', model: 'deepseek-flash' },
    updatedAt: 1_727_000_000_000,
  };
  assert.equal(await storage.getSettings(), null);
  await storage.saveSettings(cfg);
  assert.deepEqual(await storage.getSettings(), cfg);
  await storage.saveSettings({ ...cfg, updatedAt: 1_728_000_000_000 });
  assert.equal((await storage.getSettings()).updatedAt, 1_728_000_000_000);
});

test('迁移：fromVersion=0 按序全跑；迁移数 = 版本数', async () => {
  const backend = new MemoryBackend({ fromVersion: 0 });
  await backend.open();
  assert.deepEqual(backend.migrationsRun, MIGRATIONS.map((_, i) => i), '按数组顺序逐个执行');
  assert.deepEqual([...backend.stores.keys()], ['stickers', 'albums', 'settings', 'meta']);
  assert.equal(MIGRATIONS.length, SCHEMA_VERSION, '迁移数与 SCHEMA_VERSION 同步变更');
});

test('500 条 × 1024 维写读：维度与数值无损（耗时仅 <10000ms smoke 上限）', async () => {
  const storage = await openFresh();
  const records = Array.from({ length: 500 }, (_, i) =>
    makeSticker({
      id: `m:${i}`,
      vector: Float32Array.from({ length: 1024 }, (_, k) => (i * 1024 + k) / 1e6),
    }));

  const t0 = performance.now();
  await storage.putStickers(records);
  const back = await storage.getAllStickers();
  const ms = performance.now() - t0;
  console.log(`    [smoke] 500×1024 写读耗时 = ${ms.toFixed(1)}ms（上限 10000ms）`);

  assert.equal(back.length, 500);
  for (const r of back) {
    assert.ok(r.vector instanceof Float32Array, `记录 ${id(r)} 向量应为 Float32Array`);
    assert.equal(r.vector.length, 1024, `记录 ${id(r)} 向量维度应为 1024`);
  }
  assert.deepEqual(Array.from(back[7].vector.slice(0, 16)), Array.from(records[7].vector.slice(0, 16)));
  assert.deepEqual(Array.from(back[499].vector.slice(-16)), Array.from(records[499].vector.slice(-16)));
  assert.ok(ms < 10000, `500×1024 写读应 <10000ms（smoke 宽界），实测 ${ms.toFixed(1)}ms`);
});

test('GIF 记录往返：mimeType/引用字段无损', async () => {
  const storage = await openFresh();
  await storage.putSticker(makeSticker({
    id: 'm:gif',
    mimeType: 'image/gif',
    sizeBytes: 999_999,
    ref: { albumId: '1002', mediaStoreId: 55, relativePath: 'Pictures/GIF精选/滚动_001.gif', displayName: '滚动_001.gif' },
  }));
  const back = (await storage.getAllStickers())[0];
  assert.equal(back.mimeType, 'image/gif');
  assert.equal(back.sizeBytes, 999_999);
  assert.equal(back.ref.displayName, '滚动_001.gif');
  assert.equal(back.ref.albumId, '1002');
});

test('同 hash 两条：各自成记录，hash 索引可查', async () => {
  const storage = await openFresh();
  await storage.putSticker(makeSticker({ id: 'm:10', hash: 'same-hash' }));
  await storage.putSticker(makeSticker({ id: 'm:11', hash: 'same-hash' }));
  assert.equal((await storage.getAllStickers()).length, 2);
  const byHash = await storage.backend.byIndex('stickers', 'hash', 'same-hash');
  assert.deepEqual(byHash.map((r) => r.id).sort(), ['m:10', 'm:11']);
});

test('queryByHash：返回全部同 hash 行；hash:null 不命中（含 queryByHash(null) 恒空）', async () => {
  const storage = await openFresh();
  await storage.putSticker(makeSticker({ id: 'm:10', hash: 'same-hash' }));
  await storage.putSticker(makeSticker({ id: 'm:11', hash: 'same-hash' }));
  await storage.putSticker(makeSticker({ id: 'm:12', hash: null }));
  await storage.putSticker(makeSticker({ id: 'm:13', hash: 'other-hash' }));

  const rows = await storage.queryByHash('same-hash');
  assert.deepEqual(rows.map((r) => r.id).sort(), ['m:10', 'm:11'], '返回全部同 hash 行');
  assert.ok(!rows.some((r) => r.hash === null), 'hash:null 不命中');
  assert.deepEqual((await storage.queryByHash('other-hash')).map((r) => r.id), ['m:13']);
  assert.deepEqual(await storage.queryByHash(null), [], 'null 查询恒空（与 IDB 索引不含 null 键同义）');
  assert.deepEqual(await storage.queryByHash('无此 hash'), []);
});

test('vector 读写转换：plain array 落库为 Float32Array，null 保持 null', async () => {
  const storage = await openFresh();
  await storage.putSticker(makeSticker({ vector: [0.1, 0.2, 0.3] }));
  await storage.putSticker(makeSticker({ id: 'm:2', vector: null }));

  const records = await storage.getAllStickers();
  const withVec = records.find((r) => r.id === 'm:1');
  assert.ok(withVec.vector instanceof Float32Array);
  assert.equal(withVec.vector.length, 3);
  assert.equal(records.find((r) => r.id === 'm:2').vector, null);
});

test('删除与 meta API：delSticker/delAlbum 删后集合不含；meta 单键往返、缺键 null、null 清键', async () => {
  const storage = await openFresh();
  await storage.putStickers([makeSticker({ id: 'm:1' }), makeSticker({ id: 'm:2' })]);
  await storage.putAlbums([
    { albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 2, open: true, discoveredAt: 1 },
    { albumId: '1002', displayName: 'GIF 精选', relativePath: 'Pictures/GIF精选/', count: 1, open: false, discoveredAt: 2 },
  ]);

  await storage.delSticker('m:1');
  assert.equal((await storage.getAllStickers()).some((s) => s.id === 'm:1'), false, 'delSticker 后不含该 id');
  assert.deepEqual((await storage.getAllStickers()).map((s) => s.id), ['m:2']);

  await storage.delAlbum('1002');
  assert.deepEqual((await storage.getAlbums()).map((a) => a.albumId), ['1001'], 'delAlbum 后不含该相册行');

  assert.equal(await storage.getMeta('missingNotice'), null, '缺键返回 null');
  await storage.putMeta('missingNotice', { count: 2, at: 1_727_000_000_000 });
  assert.deepEqual(await storage.getMeta('missingNotice'), { count: 2, at: 1_727_000_000_000 }, 'meta 单键往返');
  await storage.putMeta('lastScan', { at: 1, kind: 'full', added: 2, missing: 0 });
  assert.deepEqual(await storage.getMeta('lastScan'), { at: 1, kind: 'full', added: 2, missing: 0 }, '键间互不干扰');

  await storage.putMeta('missingNotice', null);
  assert.equal(await storage.getMeta('missingNotice'), null, 'value=null 即清键');
  assert.deepEqual(await storage.getMeta('lastScan'), { at: 1, kind: 'full', added: 2, missing: 0 }, '清键不殃及他键');
});

test('removeSticker 组合：条目删除 + removed 墓碑追加；delSticker 对照不写墓碑', async () => {
  const storage = await openFresh();
  await storage.putStickers([
    makeSticker({ id: 'm:1' }),
    makeSticker({ id: 'm:2' }),
    makeSticker({ id: 'm:3' }),
  ]);
  assert.equal(await storage.getMeta('removed'), null, '初始无墓碑');

  await storage.removeSticker('m:1');
  assert.equal((await storage.getAllStickers()).some((s) => s.id === 'm:1'), false, '组合第一步：条目删除');
  assert.deepEqual(await storage.getMeta('removed'), ['m:1'], '组合第二步：墓碑追加');

  await storage.delSticker('m:2');
  assert.equal((await storage.getAllStickers()).some((s) => s.id === 'm:2'), false, '纯删除照常删条目');
  assert.deepEqual(await storage.getMeta('removed'), ['m:1'], 'delSticker 对照：不写墓碑（丢失移除专用）');

  await storage.removeSticker('m:1');
  assert.deepEqual(await storage.getMeta('removed'), ['m:1'], '重复移除不追加重复 id（幂等）');
  assert.deepEqual((await storage.getAllStickers()).map((s) => s.id), ['m:3']);
});

function id(record) {
  return record.id;
}

test('clearAnnotationData（B7）：清 stickers 全表 + 墓碑类 meta 键（removed + 归档 / 无快照两族）；settings / albums / 无关 meta 保留', async () => {
  const storage = await openFresh();
  await storage.putStickers([
    makeSticker({ id: 'm:1', status: 'done', annotationRev: 2, tags: ['x'] }),
    makeSticker({ id: 'm:2' }),
  ]);
  const cfg = { vision: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-keep', model: 'deepseek-flash' } };
  await storage.saveSettings(cfg);
  await storage.putAlbums([{ albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 2, open: true, discoveredAt: 1 }]);
  await storage.removeSticker('m:1'); // 墓碑 + 归档快照
  await storage.putMeta('removed', ['m:2']); // 另一条墓碑（无快照）
  await storage.putMeta('annotatePromptVersion', { v: 3 }); // 无关 meta：应保留
  await storage.putMeta('removedNoSnapshot:m:7', { reason: 'dropped', at: 1 });

  await storage.clearAnnotationData();

  assert.deepEqual(await storage.getAllStickers(), [], 'stickers 全表清空');
  assert.equal(await storage.getMeta('removed'), null, 'meta.removed 清空');
  const metaKeys = (await storage.backend.getAll('meta')).map((r) => r.key);
  assert.deepEqual(metaKeys.filter((k) => isRemovedMetaKey(k)), [], '归档 / 无快照两族零残留');
  assert.ok(metaKeys.includes('annotatePromptVersion'), '无关 meta 保留');
  assert.deepEqual(await storage.getSettings(), cfg, 'settings（含 Key）保留');
  assert.equal((await storage.getAlbums()).length, 1, 'albums 保留');
});

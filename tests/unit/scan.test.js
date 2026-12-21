import test from 'node:test';
import assert from 'node:assert/strict';
import { runScan, initialScanState } from '../../src/services/scan.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { FIXTURE_ALBUMS, FIXTURE_MEDIA } from '../../src/services/fixtures.js';

/** 固定 now（注入面）：updatedAt / lastScan.at / missingNotice.at 可确定性断言 */
const fixedNow = () => 1_727_300_000_000;

/** fake 相册源：相册/媒体可裁剪、denied/抛错可注入；记录 requestAccess/listAlbums/listMedia 调用供断言 */
function fakeSource({ albums = FIXTURE_ALBUMS, media = FIXTURE_MEDIA, denied = false, listMediaError = null } = {}) {
  const calls = { requestAccess: 0, listAlbums: 0, listMedia: [] };
  return {
    calls,
    async requestAccess() {
      calls.requestAccess += 1;
      return denied ? { level: 'denied', sdkInt: 0 } : { level: 'full', sdkInt: 0 };
    },
    async listAlbums() {
      calls.listAlbums += 1;
      return albums.map((a) => ({ ...a }));
    },
    async listMedia(albumIds = []) {
      calls.listMedia.push([...albumIds]);
      if (listMediaError) throw listMediaError;
      const set = new Set(albumIds);
      return media.filter((m) => set.has(m.albumId)).map((m) => ({ ...m }));
    },
  };
}

async function fresh() {
  return createStorage(new MemoryBackend());
}

/** 全仓状态快照——「零写入」类断言用 */
async function snapshot(storage) {
  return JSON.stringify({
    stickers: await storage.getAllStickers(),
    albums: await storage.getAlbums(),
    removed: await storage.getMeta('removed'),
    lastScan: await storage.getMeta('lastScan'),
    notice: await storage.getMeta('missingNotice'),
  });
}

/** B17 缺省不勾后：多扫用例的次扫前提 = 首扫行显式开放（模拟用户勾选），否则次扫 none-open 短路 */
async function openAll(storage) {
  await storage.putAlbums((await storage.getAlbums()).map((r) => ({ ...r, open: true })));
}

test('initialScanState 形状：idle 基底七字段，无死字段', () => {
  assert.deepEqual(initialScanState(), {
    state: 'idle', kind: null, added: 0, missing: 0, unchanged: 0, reason: null, error: null,
  });
});

test('首启全量：12 登记、18 字段齐、hash null、status pending、dateAdded 对齐、新相册行 open=false', async () => {
  const storage = await fresh();
  const result = await runScan({ source: fakeSource(), storage, now: fixedNow });

  assert.equal(result.ok, true);
  assert.equal(result.kind, 'full');
  assert.equal(result.added, 12);
  assert.equal(result.missing, 0);
  assert.equal(result.unchanged, 0);
  assert.equal(result.listed, 2);
  assert.equal(result.opened, 2);

  const all = await storage.getAllStickers();
  assert.equal(all.length, 12, '空库首扫全量登记（短路一/二不拦路）');
  const one = all.find((s) => s.id === 'm:10001');
  assert.equal(Object.keys(one).length, 18, '18 字段齐（B76 登记即带 userHint=""）');
  assert.equal(one.userHint, '', '备注默认空串（不是缺失）');
  assert.equal(one.schemaVersion, 2, '登记行按当前库版本写形状标记');
  assert.equal(one.hash, null, 'D5：登记不算');
  assert.equal(one.status, 'pending');
  assert.equal(one.dateAdded, FIXTURE_MEDIA[0].dateAddedMs, 'dateAdded === dateAddedMs');
  assert.equal(one.updatedAt, fixedNow());
  assert.equal(one.ref.mediaStoreId, 10001);
  assert.equal(one.ref.albumId, '1001');

  const rows = await storage.getAlbums();
  assert.deepEqual(rows.map((r) => r.albumId).sort(), ['1001', '1002']);
  for (const row of rows) assert.equal(row.open, false, '新相册行 open=false（B17 条目⑥）');
  assert.equal(rows.find((r) => r.albumId === '1001').count, 10);

  assert.deepEqual(await storage.getMeta('lastScan'), {
    at: fixedNow(), kind: 'full', added: 12, missing: 0,
  }, 'lastScan 审计留痕（本批无读方）');
});

test('幂等重扫：第二次 added=0 missing=0 unchanged=12，记录数恒 12', async () => {
  const storage = await fresh();
  const source = fakeSource();
  await runScan({ source, storage, now: fixedNow });
  await openAll(storage); // 模拟用户勾选（B17 次扫前提）
  const second = await runScan({ source, storage, now: fixedNow });

  assert.equal(second.kind, 'incremental', '范围内已有记录 → incremental');
  assert.equal(second.added, 0);
  assert.equal(second.missing, 0);
  assert.equal(second.unchanged, 12);
  assert.equal((await storage.getAllStickers()).length, 12);
});

test('增量 +1：媒体集 +1 → kind=incremental、added=1、总数 13', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage); // 模拟用户勾选（B17 次扫前提）

  const extra = {
    mediaId: 10013, albumId: '1001', displayName: '新增_013.png',
    relativePath: 'Pictures/表情包/新增_013.png', mimeType: 'image/png',
    sizeBytes: 52_000, dateAddedMs: 1_727_200_000_000,
  };
  const result = await runScan({ source: fakeSource({ media: [...FIXTURE_MEDIA, extra] }), storage, now: fixedNow });

  assert.equal(result.kind, 'incremental');
  assert.equal(result.added, 1);
  assert.equal(result.missing, 0);
  assert.equal(result.unchanged, 12);
  assert.equal((await storage.getAllStickers()).length, 13);
});

test('丢失移除：记录删除 + missingNotice 写入；无丢失的后续扫描不清除该键', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage); // 模拟用户勾选（B17 次扫前提）

  const reduced = FIXTURE_MEDIA.filter((m) => m.mediaId !== 10001);
  const hit = await runScan({ source: fakeSource({ media: reduced }), storage, now: fixedNow });
  assert.equal(hit.missing, 1);
  assert.equal((await storage.getAllStickers()).some((s) => s.id === 'm:10001'), false, '丢失即移除');
  const notice = await storage.getMeta('missingNotice');
  assert.deepEqual(notice, { count: 1, at: fixedNow() });

  const again = await runScan({ source: fakeSource({ media: reduced }), storage, now: fixedNow });
  assert.equal(again.missing, 0, '后续扫描无丢失');
  assert.deepEqual(await storage.getMeta('missingNotice'), notice, '未读事件不因新扫描被清除');
});

test('#73 无 ref 记录不崩扫描：无 ref 行不判丢失、不删行、不抛错（可选链兜底）', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage);
  // 注入一条完全没有 ref 字段的记录（历史脏数据 / 迁移残留）
  await storage.putStickers([{ id: 'm:99999', hash: null, status: 'pending', tags: [], description: null, ocr: null }]);
  const before = (await storage.getAllStickers()).length;

  const result = await runScan({ source: fakeSource(), storage, now: fixedNow }); // 不抛错 = 本用例核心

  assert.equal(result.ok, true);
  assert.equal(result.missing, 0); // 无 ref ⇒ 不判丢失（宁可漏报「丢失」，绝不误删）
  const after = await storage.getAllStickers();
  assert.equal(after.length, before); // 该行未被删
  assert.ok(after.some((s) => s.id === 'm:99999'));
});


test('关闭相册不参与 diff：listMedia 实参不含关闭 id、条目不报丢失、既有行 open 保留', async () => {
  const storage = await fresh();
  const source = fakeSource();
  await runScan({ source, storage, now: fixedNow });

  const rows = await storage.getAlbums();
  await storage.putAlbums(rows.map((r) => (r.albumId === '1002' ? { ...r, open: false } : { ...r, open: true }))); // 1001 显式开放（B17 次扫前提）

  const result = await runScan({ source, storage, now: fixedNow });
  assert.deepEqual(source.calls.listMedia.at(-1), ['1001'], '关闭相册永不查询（实参断言）');
  assert.equal(result.missing, 0, '关闭相册条目不报丢失（D4）');
  assert.equal(result.added, 0);
  assert.equal((await storage.getAllStickers()).length, 12, '关闭相册资产保留不清除');
  const after = await storage.getAlbums();
  assert.equal(after.find((r) => r.albumId === '1001').open, true, '既有行 open 保留（开放方向）');
  assert.equal(after.find((r) => r.albumId === '1002').open, false, '既有行 open 保留');
});

test('全关闭 noop：kind=noop reason=none-open、不调 listMedia、零写入', async () => {
  const storage = await fresh();
  const source = fakeSource();
  await runScan({ source, storage, now: fixedNow });

  const rows = await storage.getAlbums();
  await storage.putAlbums(rows.map((r) => ({ ...r, open: false })));
  const before = await snapshot(storage);
  const listMediaCalls = source.calls.listMedia.length;

  const result = await runScan({ source, storage, now: fixedNow });
  assert.equal(result.kind, 'noop');
  assert.equal(result.reason, 'none-open');
  assert.equal(source.calls.listMedia.length, listMediaCalls, '不调 listMedia');
  assert.equal(await snapshot(storage), before, '零写入');
});

test('开放相册消失：其条目计入丢失 + 相册行剪除（union 只增不减）', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow }); // 2 行 12 条
  await openAll(storage); // 模拟用户勾选（B17 次扫前提）

  const shrunk = { albums: FIXTURE_ALBUMS.filter((a) => a.albumId === '1001'), media: FIXTURE_MEDIA.filter((m) => m.albumId === '1001') };
  const result = await runScan({ source: fakeSource(shrunk), storage, now: fixedNow });

  assert.equal(result.missing, 2, '1002 的 2 条计入丢失');
  const remaining = await storage.getAllStickers();
  assert.equal(remaining.length, 10);
  assert.ok(remaining.every((s) => s.ref.albumId === '1001'));
  assert.deepEqual((await storage.getAlbums()).map((r) => r.albumId), ['1001'], '1002 相册行剪除');
  assert.equal((await storage.getMeta('missingNotice')).count, 2);
});

test('denied：返回 {ok:false,reason:denied}、零写入、不抛错', async () => {
  const storage = await fresh();
  const before = await snapshot(storage);
  const result = await runScan({ source: fakeSource({ denied: true }), storage, now: fixedNow });

  assert.deepEqual(result, { ok: false, reason: 'denied' });
  assert.equal(await snapshot(storage), before, '零写入');
});

test('listMedia 抛错：runScan 抛错、存储零写入（读在前写在后）', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage); // 模拟用户勾选（B17 次扫前提）
  const before = await snapshot(storage);

  await assert.rejects(
    runScan({ source: fakeSource({ listMediaError: new Error('媒体查询失败') }), storage, now: fixedNow }),
    /媒体查询失败/,
  );
  assert.equal(await snapshot(storage), before, '读失败发生在 ⑦ 之前 → 零写入');
});

test('空相册清单：kind=noop reason=no-albums、零写入、不抛错（不误剪既有相册行）', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  const before = await snapshot(storage);

  const result = await runScan({ source: fakeSource({ albums: [] }), storage, now: fixedNow });
  assert.equal(result.kind, 'noop');
  assert.equal(result.reason, 'no-albums');
  assert.equal(await snapshot(storage), before, '零写入（含相册行不被剪除）');
  assert.equal((await storage.getAlbums()).length, 2);
});

test('storageError 注入：runScan 跳过、返回 null、不抛错、相册源零调用', async () => {
  const source = fakeSource();
  const result = await runScan({ source, storage: null, now: fixedNow });

  assert.equal(result, null, '返回值不抛错');
  assert.equal(source.calls.requestAccess, 0, '跳过扫描（连 requestAccess 都不发起）');
  assert.equal(source.calls.listAlbums, 0);
  assert.equal(source.calls.listMedia.length, 0);
});

test('移除后重扫：removeSticker 后再次 runScan → added=0、条目不重登记', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage); // 模拟用户勾选（B17 次扫前提）
  await storage.removeSticker('m:10012');
  assert.equal((await storage.getAllStickers()).length, 11);

  const result = await runScan({ source: fakeSource(), storage, now: fixedNow });
  assert.equal(result.kind, 'incremental', '真实重扫走 diff（非 none-open 空转）——B17 开放行入范围');
  assert.equal(result.added, 0, '媒体仍在盘但 id ∈ removed → 不重登记');
  assert.equal(result.missing, 0, '墓碑条目不计丢失');
  assert.equal((await storage.getAllStickers()).length, 11, '移除持久（e2e 刷新仍 11 的存储面）');
  assert.deepEqual(await storage.getMeta('removed'), ['m:10012'], '写阶段不动 removed 键');
});

test('重入：扫描在途时再 runScan → 第二次返回 null、无并发写', async () => {
  const storage = await fresh();
  const source = fakeSource();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const rawRequestAccess = source.requestAccess.bind(source);
  source.requestAccess = async () => { await gate; return rawRequestAccess(); };

  const first = runScan({ source, storage, now: fixedNow });
  const second = runScan({ source, storage, now: fixedNow });
  assert.equal(await second, null, '重入返回 null');
  release();

  const result = await first;
  assert.equal(result.kind, 'full');
  assert.equal((await storage.getAllStickers()).length, 12, '仅一轮落库');
});

test('合成 500 条首扫 smoke：added=500、<10000ms 宽界并打印实测值（墙钟不作硬断言）', async () => {
  const storage = await fresh();
  const albums = [{ albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 500 }];
  const media = Array.from({ length: 500 }, (_, i) => ({
    mediaId: 20_000 + i,
    albumId: '1001',
    displayName: `合成_${i}.png`,
    relativePath: `Pictures/表情包/合成_${i}.png`,
    mimeType: 'image/png',
    sizeBytes: 40_000 + i,
    dateAddedMs: 1_727_000_000_000 + i * 1000,
  }));
  const source = fakeSource({ albums, media });

  const t0 = performance.now();
  const result = await runScan({ source, storage, now: fixedNow });
  const ms = performance.now() - t0;
  console.log(`    [smoke] 500 条首扫 diff+写库耗时 = ${ms.toFixed(1)}ms（上限 10000ms）`);

  assert.equal(result.kind, 'full');
  assert.equal(result.added, 500);
  assert.equal((await storage.getAllStickers()).length, 500);
  assert.ok(ms < 10_000, `500 条首扫应 <10000ms（smoke 宽界），实测 ${ms.toFixed(1)}ms`);
});

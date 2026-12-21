/**
 * B29 相册身份变化单测（设计 docs/design/v1-album-identity-design.md §6 AC-1 / AC-2 / AC-5 + §7 用例表）
 * 注入面 = scanOnce({ source, storage, now }) 的 fake source（零产品码旁路钩）：改名 / 移动都靠换源行 albumId 自造。
 * 覆盖：改名不复发（可见 + 可搜）· 跨相册移动跟随 · 稳态零写探针 · K=500 smoke 读数 · 关闭行 / 关闭贡献方 /
 * 已有行 / 损坏行 / partial 五边界 · 写库抛错幂等。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runScan } from '../../src/services/scan.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { visibleStickers } from '../../src/services/albumOpen.js';
import { runSearch } from '../../src/services/search.js';

/** 固定 now（注入面）：updatedAt / lastScan.at / missingNotice.at 可确定性断言 */
const fixedNow = () => 1_727_300_000_000;

/** 合成数据：n 条同桶媒体 + 该桶相册行（形状同原生 7 字段媒体 / 5 字段相册）；换 albumId = 自造改名 / 移动 */
function makeData({ n = 10, albumId = '1001', name = '表情包' } = {}) {
  return {
    albums: [{ albumId, displayName: name, relativePath: `Pictures/${name}/`, count: n }],
    media: Array.from({ length: n }, (_, i) => ({
      mediaId: 10001 + i, albumId,
      displayName: `${name}_${i + 1}.png`, relativePath: `Pictures/${name}/${name}_${i + 1}.png`,
      mimeType: 'image/png', sizeBytes: 40_000 + i, dateAddedMs: 1_727_000_000_000 + i * 1_000,
    })),
  };
}

/** fake 相册源（同 scan.test.js 形态）：albums / media 可裁剪、partial 权限态可注入 */
function fakeSource({ albums = [], media = [], partial = false } = {}) {
  return {
    async requestAccess() {
      return partial ? { level: 'partial', sdkInt: 34 } : { level: 'full', sdkInt: 0 };
    },
    async listAlbums() {
      return albums.map((a) => ({ ...a }));
    },
    async listMedia(albumIds = []) {
      const set = new Set(albumIds);
      return media.filter((m) => set.has(m.albumId)).map((m) => ({ ...m }));
    },
  };
}

async function fresh() {
  return createStorage(new MemoryBackend());
}

/** 全部行显式开放（B17 缺省 false 后多扫用例的前提，同 scan.test.js） */
async function openAll(storage) {
  await storage.putAlbums((await storage.getAlbums()).map((r) => ({ ...r, open: true })));
}

/** putStickers 调用探针（AC-5① · 在测试内包装，零产品码改动） */
function probePutStickers(storage) {
  const probe = { calls: 0, rows: 0 };
  const orig = storage.putStickers.bind(storage);
  storage.putStickers = (list) => {
    probe.calls += 1;
    probe.rows += list.length;
    return orig(list);
  };
  return probe;
}

/** 直接种记录（损坏行 / 关闭桶贡献方等边界用）；ref.albumId 与 mediaStoreId 逐条给 */
async function seedRecords(storage, defs) {
  await storage.putStickers(defs.map(({ albumId, mediaStoreId }) => ({
    schemaVersion: 1, id: `m:${mediaStoreId}`,
    ref: { albumId, mediaStoreId, relativePath: `Pictures/x${mediaStoreId}.png`, displayName: `x${mediaStoreId}.png` },
    hash: null, mimeType: 'image/png', sizeBytes: 1, dateAdded: 0,
    tags: [], description: '', ocr: '', vector: null, vectorDim: 8, embeddingVersion: null,
    status: 'pending', lastError: null, annotationRev: 0, updatedAt: 0,
  })));
}

test('AC-1 相册改名：记录随换身份 + 新行随迁开放 + 旧行剪除 + 可见可搜（字段逐字不动）', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(makeData({ n: 10 })), storage, now: fixedNow }); // 首扫登记 10 条
  await openAll(storage); // 模拟用户勾选（B17 次扫前提）

  // 标注数据（改名前落库）：证「只动身份键」
  await storage.putStickers((await storage.getAllStickers()).map((s, i) => ({
    ...s, hash: `h${i}`, status: 'done', tags: ['开心'], description: `描述${i}`, ocr: `文字${i}`, annotationRev: 2,
  })));
  const before = new Map((await storage.getAllStickers()).map((s) => [s.id, s]));

  // 改名：同一批 mediaId 从 1001 换到 2001（旧行 1001 为开放行）
  const result = await runScan({
    source: fakeSource(makeData({ n: 10, albumId: '2001', name: '新相册' })), storage, now: fixedNow,
  });

  const all = await storage.getAllStickers();
  assert.equal(all.length, 10, '记录数恒 N');
  assert.equal(result.missing, 0, '改名不改 _ID ⇒ 不判丢失');
  assert.equal(result.added, 0, '记录已在 ⇒ 不重复登记');
  for (const s of all) {
    const b = before.get(s.id);
    assert.equal(s.ref.albumId, '2001', '身份键随换');
    assert.equal(s.ref.mediaStoreId, b.ref.mediaStoreId, '媒体身份不变');
    assert.equal(s.ref.relativePath, b.ref.relativePath, 'relativePath 不随（本批只治身份键）');
    const changedKeys = Object.keys(s).filter((k) => JSON.stringify(s[k]) !== JSON.stringify(b[k]));
    assert.deepEqual(changedKeys, ['ref'], '除 ref 外逐字段不变（标注数据逐字在位）');
  }

  const rows = await storage.getAlbums();
  assert.deepEqual(rows.map((r) => r.albumId), ['2001'], '旧行 1001 已剪除');
  assert.equal(rows[0].open, true, '开放意图随迁（新桶首次出现 ∧ 贡献方 1001 为开放行）');

  const state = { stickers: all, albums: rows };
  assert.equal(visibleStickers(state).length, 10, '可见机验（闸③ 谓词）');
  const hits = await runSearch('开心', { getState: () => state });
  assert.ok(hits.length >= 1, '可搜机验（标注在位）');
});

test('AC-2 跨相册移动（_ID 不变）：记录随换、不判丢失、其余记录不动', async () => {
  const storage = await fresh();
  const albums = [
    { albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 10 },
    { albumId: '1002', displayName: 'GIF 精选', relativePath: 'Pictures/GIF精选/', count: 0 },
  ];
  const media = makeData({ n: 10 }).media;
  await runScan({ source: fakeSource({ albums, media }), storage, now: fixedNow });
  await openAll(storage); // 两桶皆开放

  const moved = media.map((m) => (m.mediaId === 10005 ? { ...m, albumId: '1002' } : m));
  const result = await runScan({ source: fakeSource({ albums, media: moved }), storage, now: fixedNow });

  assert.equal(result.missing, 0, '移动不判丢失（_ID 未变）');
  const all = await storage.getAllStickers();
  assert.equal(all.length, 10, '记录数不变');
  assert.equal(all.find((s) => s.ref.mediaStoreId === 10005).ref.albumId, '1002', '移动条随换');
  const others = all.filter((s) => s.ref.mediaStoreId !== 10005);
  assert.ok(others.every((s) => s.ref.albumId === '1001'), '其余记录不动');
  assert.equal((await storage.getAlbums()).find((r) => r.albumId === '1002').open, true, '已有行 open 零改');
});

test('AC-5① 稳态重扫：putStickers 调用 0 次（记录写库为零）', async () => {
  const storage = await fresh();
  const data = makeData({ n: 12 });
  await runScan({ source: fakeSource(data), storage, now: fixedNow });
  await openAll(storage);

  const probe = probePutStickers(storage);
  const result = await runScan({ source: fakeSource(data), storage, now: fixedNow });

  assert.equal(result.added, 0);
  assert.equal(result.missing, 0);
  assert.equal(result.unchanged, 12);
  assert.equal(probe.calls, 0, '无漂移 ⇒ ⑦-1b 零次写库（相册行 / lastScan 另计）');
});

test('AC-5② 合成 500 条 + 全桶改名：K=500 刷新写 smoke 读数（宽界，墙钟不作硬断言）', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(makeData({ n: 500 })), storage, now: fixedNow });
  await openAll(storage);

  const renamed = makeData({ n: 500, albumId: '2001', name: '改名后' });
  const t0 = performance.now();
  const result = await runScan({ source: fakeSource(renamed), storage, now: fixedNow });
  const ms = performance.now() - t0;
  console.log(`    [smoke] K=500 刷新写 ${ms.toFixed(1)}ms（上限 10000ms）`);

  assert.equal(result.missing, 0);
  assert.equal((await storage.getAllStickers()).filter((s) => s.ref.albumId === '2001').length, 500);
  assert.ok(ms < 10_000, `K=500 刷新应 <10000ms（smoke 宽界），实测 ${ms.toFixed(1)}ms`);
});

test('边界：改名旧行关闭 ⇒ 记录随换仍不可见、新桶 open=false；勾选 + 扫描恢复可见', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(makeData({ n: 5 })), storage, now: fixedNow }); // 行 1001 缺省关闭

  const result = await runScan({
    source: fakeSource(makeData({ n: 5, albumId: '2001', name: '新相册' })), storage, now: fixedNow,
  });

  const all = await storage.getAllStickers();
  assert.equal(result.missing, 0);
  assert.ok(all.every((s) => s.ref.albumId === '2001'), '记录仍随换（与开放态无关）');
  const rows = await storage.getAlbums();
  assert.deepEqual(rows.map((r) => r.albumId), ['2001']);
  assert.equal(rows[0].open, false, '贡献方 1001 为关闭行 ⇒ 不随迁');
  assert.equal(visibleStickers({ stickers: all, albums: rows }).length, 0, '记录随换但不可见');

  // 用户勾选新桶 + 扫描 ⇒ 可见（既有动作，无专用入口）
  await storage.putAlbums(rows.map((r) => ({ ...r, open: true })));
  await runScan({ source: fakeSource(makeData({ n: 5, albumId: '2001', name: '新相册' })), storage, now: fixedNow });
  const after = await storage.getAllStickers();
  assert.equal(visibleStickers({ stickers: after, albums: await storage.getAlbums() }).length, 5, '勾选即恢复');
});

test('边界：新桶吸收的漂移媒体部分来自关闭相册 ⇒ 不随迁（不越权开放 · 原可见记录变不可见）', async () => {
  const storage = await fresh();
  await storage.putAlbums([
    { albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 5, open: true, discoveredAt: 0 },
    { albumId: '1002', displayName: '私藏', relativePath: 'Pictures/私藏/', count: 5, open: false, discoveredAt: 0 },
  ]);
  await seedRecords(storage, [
    ...Array.from({ length: 5 }, (_, i) => ({ albumId: '1001', mediaStoreId: 10001 + i })),
    ...Array.from({ length: 5 }, (_, i) => ({ albumId: '1002', mediaStoreId: 10006 + i })),
  ]);
  assert.equal(
    visibleStickers({ stickers: await storage.getAllStickers(), albums: await storage.getAlbums() }).length,
    5, '改名前：1001 的 5 条可见、1002 的 5 条不可见',
  );

  // 新桶 2001 吸收全部 10 条媒体：贡献方 = 1001（开放）+ 1002（关闭）⇒ 窄条件不成立
  const albums = [
    { albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 0 },
    { albumId: '2001', displayName: '合并桶', relativePath: 'Pictures/合并桶/', count: 10 },
  ];
  await runScan({ source: fakeSource({ albums, media: makeData({ n: 10, albumId: '2001' }).media }), storage, now: fixedNow });

  const rows = await storage.getAlbums();
  assert.equal(rows.find((r) => r.albumId === '2001').open, false, '贡献方含关闭行 ⇒ 不随迁');
  const all = await storage.getAllStickers();
  assert.ok(all.every((s) => s.ref.albumId === '2001'), '记录仍随换');
  assert.equal(visibleStickers({ stickers: all, albums: rows }).length, 0, '随迁被拒 ⇒ 原可见记录转不可见（勾选新桶恢复）');
});

test('边界：新桶已有行 ⇒ 行 open 零改（扫描不改用户既定勾选态 · D2）', async () => {
  const storage = await fresh();
  await storage.putAlbums([
    { albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 0, open: true, discoveredAt: 0 },
    { albumId: '2001', displayName: '老桶', relativePath: 'Pictures/老桶/', count: 5, open: true, discoveredAt: 0 },
  ]);
  await seedRecords(storage, Array.from({ length: 5 }, (_, i) => ({ albumId: '1001', mediaStoreId: 10001 + i })));

  await runScan({
    source: fakeSource({
      albums: [{ albumId: '2001', displayName: '老桶', relativePath: 'Pictures/老桶/', count: 5 }],
      media: makeData({ n: 5, albumId: '2001' }).media,
    }),
    storage, now: fixedNow,
  });

  const rows = await storage.getAlbums();
  assert.equal(rows.find((r) => r.albumId === '2001').open, true, '已有行的 open 原样保留');
  const all = await storage.getAllStickers();
  assert.ok(all.every((s) => s.ref.albumId === '2001'), '记录随换');
});

test('边界：损坏行（ref 取不到 mediaStoreId）⇒ 漂移检测跳过、不抛错、不误刷', async () => {
  const storage = await fresh();
  // ref 在但内容缺（设计 §7：「s.ref?.mediaStoreId 取不到 ⇒ 跳过（不抛错、不误刷）」）
  await storage.putStickers([{ schemaVersion: 1, id: 'broken', ref: {}, hash: null, status: 'pending', tags: [], updatedAt: 0 }]);
  const before = structuredClone((await storage.getAllStickers()).find((s) => s.id === 'broken'));

  const result = await runScan({ source: fakeSource(makeData({ n: 3 })), storage, now: fixedNow });

  assert.equal(result.ok, true, '不抛错（⑤′ 以 s.ref?.mediaStoreId 取值，取不到即跳过）');
  const broken = (await storage.getAllStickers()).find((s) => s.id === 'broken');
  assert.deepEqual(broken, before, '损坏行零改动（不误刷）');
  assert.equal((await storage.getAllStickers()).length, 4, '3 条新登记 + 1 条损坏行');
});

test('边界：partial 权限态 ⇒ 丢失链停摆照旧，漂移只在本轮列出媒体上发生', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(makeData({ n: 10 })), storage, now: fixedNow });
  await openAll(storage);

  // partial：授权子集只回 9 条（隐藏 1 条），且改名 1001 → 2001
  const renamed = makeData({ n: 10, albumId: '2001', name: '新相册' });
  const result = await runScan({
    source: fakeSource({ albums: renamed.albums, media: renamed.media.slice(0, 9), partial: true }),
    storage, now: fixedNow,
  });

  assert.equal(result.missing, 0, 'partial 丢失链停摆（隐藏 ≠ 丢失）');
  const all = await storage.getAllStickers();
  assert.equal(all.length, 10, '记录不因隐藏被删');
  assert.equal(all.filter((s) => s.ref.albumId === '2001').length, 9, '列出的 9 条随换；隐藏条保持旧值');
  assert.equal(all.filter((s) => s.ref.albumId === '1001').length, 1, '隐藏条未被观测 ⇒ 不刷');
});

test('错误：⑦-1b putStickers 抛错 ⇒ runScan 抛错、失败轮零刷新（下一轮幂等重算）', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(makeData({ n: 10 })), storage, now: fixedNow });
  await openAll(storage);

  const orig = storage.putStickers.bind(storage);
  storage.putStickers = async () => { throw new Error('写库失败'); };
  await assert.rejects(
    runScan({ source: fakeSource(makeData({ n: 10, albumId: '2001', name: '新相册' })), storage, now: fixedNow }),
    /写库失败/,
  );
  storage.putStickers = orig;

  const all = await storage.getAllStickers();
  assert.ok(all.every((s) => s.ref.albumId === '1001'), '失败轮记录零刷新（幂等：下一轮按源行重算）');
  const rows = await storage.getAlbums();
  assert.ok(rows.every((r) => r.albumId === '1001'), '写阶段中断 ⇒ 相册行亦未动');
});

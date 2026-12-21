import test from 'node:test';
import assert from 'node:assert/strict';
import { runScan } from '../../src/services/scan.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { FIXTURE_ALBUMS, FIXTURE_MEDIA } from '../../src/services/fixtures.js';

/**
 * B19 ① partial 权限态扫描防误删（设计档 docs/design/v1-scan-loss-guard-design.md §1.2 · AC-1）
 * fakeSource 仿 scan.test.js:11-30 注入面：相册/媒体可裁剪、权限 access 形状可注入
 * （D6：fixture 恒 full，partial 只由本单测注入面承接——不给产品码开权限测试钩）。
 */

/** 固定 now（注入面）：lastScan.at / missingNotice.at 可确定性断言（scan.test.js 同法） */
const fixedNow = () => 1_727_300_000_000;

/** 权限态三形状（B2 requestAccess 返回）：full 缺省 · partial = 授权子集 · 无 level 键 = 旧桥（视同 full） */
const FULL = { level: 'full', sdkInt: 0 };
const PARTIAL = { level: 'partial', sdkInt: 0 };
const NO_LEVEL = { sdkInt: 0 };

function fakeSource({ albums = FIXTURE_ALBUMS, media = FIXTURE_MEDIA, access = FULL } = {}) {
  const calls = { requestAccess: 0, listAlbums: 0, listMedia: [] };
  return {
    calls,
    async requestAccess() {
      calls.requestAccess += 1;
      return { ...access };
    },
    async listAlbums() {
      calls.listAlbums += 1;
      return albums.map((a) => ({ ...a }));
    },
    async listMedia(albumIds = []) {
      calls.listMedia.push([...albumIds]);
      const set = new Set(albumIds);
      return media.filter((m) => set.has(m.albumId)).map((m) => ({ ...m }));
    },
  };
}

async function fresh() {
  return createStorage(new MemoryBackend());
}

/** B17 缺省不勾后：次扫前提 = 首扫行显式开放（scan.test.js openAll 同法），否则 none-open 短路 */
async function openAll(storage) {
  await storage.putAlbums((await storage.getAlbums()).map((r) => ({ ...r, open: true })));
}

/** 首扫全量登记（12 条 · 2 相册行 · 全开放），供后续权限态对照扫描 */
async function seeded() {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage);
  return storage;
}

/** 事故形状输入：listAlbums 只回 1002、listMedia 只回 1002 媒体（1001 整册对源隐藏） */
const HIDDEN_1001 = {
  albums: FIXTURE_ALBUMS.filter((a) => a.albumId === '1002'),
  media: FIXTURE_MEDIA.filter((m) => m.albumId === '1002'),
};

test('partial 零删：listAlbums 只回 1002（1001 隐藏）→ missing=0、贴纸行与相册行全在、零横幅、lastScan.missing=0', async () => {
  const storage = await seeded();
  // 事故保护对象：隐藏相册上的已标注数据（tags/desc）随行存活
  const annotated = {
    ...(await storage.getAllStickers()).find((s) => s.id === 'm:10001'),
    tags: ['摸鱼'],
    description: '标注描述',
  };
  await storage.putSticker(annotated);

  const result = await runScan({
    source: fakeSource({ access: PARTIAL, ...HIDDEN_1001 }),
    storage,
    now: fixedNow,
  });

  assert.equal(result.ok, true);
  assert.equal(result.missing, 0, 'partial 下源结果缺失 = 系统隐藏，不判丢失');
  const all = await storage.getAllStickers();
  assert.equal(all.length, 12, '1001 的 10 行 + 1002 的 2 行全在（条数不变）');
  assert.equal(all.filter((s) => s.ref.albumId === '1001').length, 10, '隐藏相册贴纸行零删');
  const hit = all.find((s) => s.id === 'm:10001');
  assert.deepEqual(hit.tags, ['摸鱼'], 'tags 标注数据随行存活');
  assert.equal(hit.description, '标注描述', 'desc 标注数据随行存活');
  const rows = await storage.getAlbums();
  assert.deepEqual(rows.map((r) => r.albumId).sort(), ['1001', '1002'], '相册行零剪（⑦-3 delAlbum 零次）');
  assert.equal(await storage.getMeta('missingNotice'), null, '横幅不写（missing.length>0 既有门）');
  assert.equal((await storage.getMeta('lastScan')).missing, 0, '审计留痕如实');
  assert.equal(result.added, 0, '可见相册无新图');
  assert.equal(result.unchanged, 2, '1002 可见媒体照常参与 diff（其余桶零触）');
});

test('full 对照照删：开放相册整册真删 → 计丢失 + 删贴纸行 + 剪相册行 + 横幅（与今日逐字同）', async () => {
  const storage = await seeded();
  const gone = {
    albums: FIXTURE_ALBUMS.filter((a) => a.albumId === '1001'),
    media: FIXTURE_MEDIA.filter((m) => m.albumId === '1001'),
  };
  const result = await runScan({ source: fakeSource(gone), storage, now: fixedNow });

  assert.equal(result.missing, 2, '1002 的 2 条计入丢失');
  const all = await storage.getAllStickers();
  assert.equal(all.length, 10, '丢失即删行（⑦-2 照常）');
  assert.ok(all.every((s) => s.ref.albumId === '1001'));
  assert.deepEqual((await storage.getAlbums()).map((r) => r.albumId), ['1001'], '1002 相册行剪除（⑦-3 照常）');
  assert.equal((await storage.getMeta('missingNotice')).count, 2, '横幅照写（⑦-5 照常）');
  assert.equal((await storage.getMeta('lastScan')).missing, 2, '计数如实');
});

test('其余桶不改：partial 下 listed 相册新图照常 added、隐藏相册零触（仅丢失链停摆）', async () => {
  const storage = await seeded();
  const extra = {
    mediaId: 10013, albumId: '1002', displayName: '新增_013.gif',
    relativePath: 'Pictures/GIF精选/新增_013.gif', mimeType: 'image/gif',
    sizeBytes: 900_000, dateAddedMs: 1_727_200_000_000,
  };
  const source = fakeSource({ access: PARTIAL, albums: HIDDEN_1001.albums, media: [...HIDDEN_1001.media, extra] });
  const result = await runScan({ source, storage, now: fixedNow });

  assert.equal(result.added, 1, '可见相册新图照登（⑦-1 照常）');
  assert.equal(result.missing, 0, '丢失链仍停摆');
  assert.equal(result.unchanged, 2, '可见相册既有媒体照常');
  const all = await storage.getAllStickers();
  assert.equal(all.length, 13, '12 + 新图 1');
  const row = all.find((s) => s.id === 'm:10013');
  assert.equal(row.status, 'pending', '新图登记形状不因 partial 变');
  assert.deepEqual(row.ref.albumId, '1002');
  assert.equal(all.filter((s) => s.ref.albumId === '1001').length, 10, '隐藏相册零触');
});

test('level 缺失视同 full（严格 ===partial）：旧桥返回无 level 键 → 原行为照删', async () => {
  const storage = await seeded();
  const result = await runScan({
    source: fakeSource({ access: NO_LEVEL, ...HIDDEN_1001 }),
    storage,
    now: fixedNow,
  });

  assert.equal(result.missing, 10, '无 level 键 → 视同 full → 1001 缺失按真丢失照删（原行为）');
  assert.equal((await storage.getAllStickers()).length, 2, 'full 支 = 今日原表达式行为');
  assert.deepEqual((await storage.getAlbums()).map((r) => r.albumId), ['1002'], '1001 相册行照剪');
  assert.equal((await storage.getMeta('missingNotice')).count, 10, '横幅照写');
});

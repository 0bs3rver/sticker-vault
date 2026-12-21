/**
 * B76 schema v2 迁移（AC-5 · 用例 6.9-6.10）：版本常量 · 迁移按序 · 从 v1 老库升到 v2 不丢既有记录。
 * 可测性来自 MemoryBackend 的 `fromVersion`（模拟老库版本）+ `seed`（模拟老库里的数据行）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMA_VERSION, MIGRATIONS, toV2 } from '../../src/services/backends.js';
import { MemoryBackend, createStorage } from '../../src/services/storage.js';

/** v1 记录（17 字段 · 无 `userHint`，行级形状标记 = 1）：升级前形状 */
function v1Row(over = {}) {
  return {
    schemaVersion: 1,
    id: 'm:1',
    ref: { albumId: '1001', mediaStoreId: 1, relativePath: 'Pictures/表情包/开心.png', displayName: '开心.png' },
    hash: 'hash-1',
    mimeType: 'image/png',
    sizeBytes: 48_000,
    dateAdded: 1_727_000_000_000,
    tags: ['开心'],
    description: '一张开心的图',
    ocr: '图上字',
    vector: null,
    vectorDim: 1024,
    embeddingVersion: null,
    status: 'done',
    lastError: null,
    annotationRev: 1,
    promptVersion: 'b12',
    updatedAt: 1_727_000_000_000,
    ...over,
  };
}

test('版本常量：SCHEMA_VERSION === 2 且 MIGRATIONS 恰两项（迁移数 = 版本数）', () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.equal(MIGRATIONS.length, 2);
  assert.equal(MIGRATIONS.length, SCHEMA_VERSION, '追加一项迁移 = 升一版，两者同步');
});

test('6.9 老库升级：fromVersion=1 + seed 老行 ⇒ userHint=""、行级 schemaVersion=2、其余字段逐字保留、行数不变', async () => {
  const old = v1Row();
  const backend = new MemoryBackend({ fromVersion: 1, seed: { stickers: [old] } });
  const storage = await createStorage(backend);
  assert.deepEqual(backend.migrationsRun, [1], '只跑 v1 → v2 一项（v1 结构由建库步骤补齐，不记入 migrationsRun）');

  const rows = await storage.getAllStickers();
  assert.equal(rows.length, 1, '升级不丢既有记录');
  const row = rows[0];
  assert.equal(row.userHint, '', '老行补默认值（空字符串）');
  assert.equal(row.schemaVersion, 2, '行级形状标记对齐当前版本');

  // 「除 userHint 与 schemaVersion 外逐字保留」
  const rest = { ...row };
  delete rest.userHint;
  delete rest.schemaVersion;
  const expectRest = { ...old };
  delete expectRest.schemaVersion;
  assert.deepEqual(rest, expectRest);
});

test('升级后新写入照样走当前版本：老库升 v2 后 put 的新行保留自己的字段（迁移不污染后续写）', async () => {
  const backend = new MemoryBackend({ fromVersion: 1, seed: { stickers: [v1Row()] } });
  const storage = await createStorage(backend);
  await storage.putSticker({ ...v1Row(), id: 'm:2', userHint: '猫在开会', schemaVersion: 2 });
  const row = (await storage.getAllStickers()).find((r) => r.id === 'm:2');
  assert.equal(row.userHint, '猫在开会');
  assert.equal(row.schemaVersion, 2);
  assert.equal((await storage.getAllStickers()).length, 2);
});

test('6.10 变换保留臂：toV2 不覆盖已有备注、schemaVersion 归 2、重复跑幂等（纯函数）', () => {
  const kept = toV2({ userHint: '梗图', schemaVersion: 1, id: 'm:9' });
  assert.equal(kept.userHint, '梗图', '已有值不被覆盖');
  assert.equal(kept.schemaVersion, 2);
  assert.equal(kept.id, 'm:9', '其余字段逐字保留');
  assert.deepEqual(toV2(kept), kept, '幂等：同一行重复跑同一迁移得同一结果');
});

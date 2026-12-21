/**
 * B28 移除可恢复单测（设计档 docs/design/v1-remove-restore-design.md §5 AC-1…AC-9 + §6 错误/边界行）
 * 面：归档快照形状与逐字段保真 / 并发与重复移除不变量 / 移除后重扫 / 恢复三态与重扫幂等 /
 *     放弃恢复 / FIFO 淘汰与三来源标记 / 相册未勾选期间恢复 / 零覆盖 / not-removed / 披露常量。
 * 夹具（记录构造 / fake 相册源 / 新鲜库）在 `tests/unit/removedFixtures.js`——断言全数在本文件（AC 命令与断言同文件）。
 * 既有两条硬锚（`tests/unit/scan.test.js:236-249` · `tests/unit/storage.test.js:187-206`）逐字零改，不在本文件重复。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  REMOVED_ARCHIVE_CAP, removedArchiveKey, removedNoSnapshotKey, isRemovedMetaKey,
} from '../../src/services/storage.js';
import { runScan } from '../../src/services/scan.js';
import { visibleStickers } from '../../src/services/albumOpen.js';
import { FIXTURE_MEDIA } from '../../src/services/fixtures.js';
import { summaryText, dropConfirmText } from '../../src/views/removed.js';
import {
  fixedNow, fakeSource, makeSticker, fresh, archiveKeys, openAll, mediaBatch,
} from './removedFixtures.js';

test('AC-1 移除：归档快照逐字段保真（17 字段）· 墓碑仍是 string[] · 重复移除幂等', async () => {
  const storage = await fresh();
  const before = makeSticker({
    id: 'm:1', tags: ['猫'], description: '描述', ocr: 'OCR', annotationRev: 2, hash: 'h', status: 'done',
  });
  assert.equal(Object.keys(before).length, 17, '样例记录 = 17 字段');
  await storage.putSticker(before);

  await storage.removeSticker('m:1', { now: () => 1786 });

  assert.deepEqual((await storage.getAllStickers()).map((s) => s.id), [], '① 记录已删');
  assert.deepEqual(await storage.getMeta('removed'), ['m:1'], '② 墓碑仍是 id 字符串数组（形状不变）');
  const archive = await storage.getMeta(removedArchiveKey('m:1'));
  assert.deepEqual(archive, { id: 'm:1', removedAt: 1786, record: before }, '③ 归档 = 整条记录快照 + removedAt');
  assert.equal(Object.keys(archive.record).length, 17, '快照 17 字段全含');
  assert.equal(archive.record.annotationRev, 2, '花钱标注与手工纠错随快照保全');

  await storage.removeSticker('m:1', { now: () => 9999 }); // ⑤ 重复移除（记录已不在）
  assert.deepEqual(await storage.getMeta('removed'), ['m:1'], '墓碑恰一条');
  assert.equal((await archiveKeys(storage)).length, 1, '归档恰一个');
  assert.equal((await storage.getMeta(removedArchiveKey('m:1'))).removedAt, 1786, '重复移除不重写既有快照');
});

test('AC-1 竞态：Promise.all 并发移除三张 → 墓碑零丢失 · 归档恰三个；同 id 并发恰一份', async () => {
  const storage = await fresh();
  await storage.putStickers([
    makeSticker({ id: 'm:1' }), makeSticker({ id: 'm:2' }), makeSticker({ id: 'm:3' }),
  ]);
  await Promise.all([
    storage.removeSticker('m:1', { now: () => 1 }),
    storage.removeSticker('m:2', { now: () => 2 }),
    storage.removeSticker('m:3', { now: () => 3 }),
  ]);
  assert.deepEqual((await storage.getMeta('removed')).slice().sort(), ['m:1', 'm:2', 'm:3'], '串行链下墓碑零丢失');
  assert.equal((await archiveKeys(storage)).length, 3, '归档恰三个（per-id 键零覆盖）');

  const second = await fresh();
  await second.putSticker(makeSticker({ id: 'm:9' }));
  await Promise.all([second.removeSticker('m:9'), second.removeSticker('m:9')]);
  assert.deepEqual(await second.getMeta('removed'), ['m:9'], '同 id 并发墓碑恰一条');
  assert.equal((await archiveKeys(second)).length, 1, '同 id 并发归档恰一个');
});

test('AC-2 移除后重扫：added=0 · missing=0 · 可见集不含 · 墓碑类键判定单点', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage);
  await storage.removeSticker('m:10012');
  assert.equal((await storage.getAllStickers()).length, 11);

  const result = await runScan({ source: fakeSource(), storage, now: fixedNow });
  assert.equal(result.added, 0, '媒体仍在盘但 id ∈ 墓碑 → 不重登记');
  assert.equal(result.missing, 0);
  assert.equal((await storage.getAllStickers()).length, 11);
  assert.deepEqual(await storage.getMeta('removed'), ['m:10012'], '扫描写阶段不动墓碑');
  const visible = visibleStickers({ stickers: await storage.getAllStickers(), albums: await storage.getAlbums() });
  assert.equal(visible.some((s) => s.id === 'm:10012'), false, '图库可见面不含它');

  assert.equal(isRemovedMetaKey(removedArchiveKey('m:10012')), true);
  assert.equal(isRemovedMetaKey(removedNoSnapshotKey('m:10012')), true, '两个前缀均属墓碑类键');
  assert.equal(isRemovedMetaKey('removed'), false, '墓碑数组键不属归档类（扫描读侧零感知）');
});

test('AC-3 恢复：17 字段逐字段复原 · 归档与标记清 · 零待标注 · 恢复路径不含标注链调用', async () => {
  const storage = await fresh();
  const before = makeSticker({
    id: 'm:1', tags: ['猫'], description: 'x', ocr: 'y', annotationRev: 2, hash: 'h', status: 'done',
  });
  await storage.putSticker(before);
  await storage.removeSticker('m:1', { now: () => 10 });
  await storage.putMeta(removedNoSnapshotKey('m:1'), { reason: 'evicted', at: 1 }); // stale 标记

  const [row] = await storage.listRemoved();
  assert.deepEqual(row, { id: 'm:1', removedAt: 10, snapshot: before, noCopy: null }, '有快照恒压过 stale 标记');

  const res = await storage.restoreSticker('m:1');
  assert.deepEqual(res, { ok: true, mode: 'snapshot', record: before });
  assert.deepEqual((await storage.getAllStickers()).find((s) => s.id === 'm:1'), before, '17 字段逐字段复原');
  assert.deepEqual(await storage.getMeta('removed'), [], '墓碑已清');
  assert.equal(await storage.getMeta(removedArchiveKey('m:1')), null);
  assert.equal(await storage.getMeta(removedNoSnapshotKey('m:1')), null, 'stale 标记一并清');
  assert.equal((await storage.queryByStatus('pending')).length, 0, '恢复不制造待标注项');

  // 结构锚：恢复路径不可能发起标注调用——断导入面（注释/文案含同词不误伤）+ 调用名零命中；
  // 路径由 import.meta.url 解析（不依赖 cwd，非仓库根执行同样成立）
  for (const file of ['src/services/storage.js', 'src/views/removed.js']) {
    const src = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const imports = src.split('\n').filter((line) => /^\s*import\b/.test(line));
    assert.equal(imports.some((line) => /annotate/i.test(line)), false, `${file} 不导入标注链`);
    assert.equal(src.includes('kickAnnotation'), false, `${file} 不调用 kickAnnotation`);
  }
});

test('AC-4 恢复后重扫幂等：added=0 · unchanged=1（单媒体源）· 记录仍在', async () => {
  const storage = await fresh();
  const source = fakeSource({ media: FIXTURE_MEDIA.filter((m) => m.mediaId === 10012) });
  await runScan({ source, storage, now: fixedNow });
  await openAll(storage);
  await storage.removeSticker('m:10012');

  await storage.restoreSticker('m:10012');
  const result = await runScan({ source, storage, now: fixedNow });
  assert.equal(result.added, 0, '恢复后扫描不重登记');
  assert.equal(result.unchanged, 1, '该行计 unchanged');
  assert.equal((await storage.getAllStickers()).length, 1, '也不删行');
  assert.deepEqual(await storage.getMeta('removed'), []);
});

test('AC-5 彻底放弃恢复：删副本 + dropped 标记 · 墓碑保留 · 重扫不登记 · 行转无快照', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage);
  await storage.removeSticker('m:10012');

  assert.deepEqual(await storage.dropRestoreCopy('m:10012'), { ok: true });
  assert.equal(await storage.getMeta(removedArchiveKey('m:10012')), null, '找回副本已删');
  const mark = await storage.getMeta(removedNoSnapshotKey('m:10012'));
  assert.equal(mark.reason, 'dropped');
  assert.equal(typeof mark.at, 'number');
  assert.deepEqual(await storage.getMeta('removed'), ['m:10012'], '墓碑保留（移除有效性不动）');

  const result = await runScan({ source: fakeSource(), storage, now: fixedNow });
  assert.equal(result.added, 0, '重扫不登记（图不复活）');
  const [row] = await storage.listRemoved();
  assert.deepEqual(row, { id: 'm:10012', removedAt: null, snapshot: null, noCopy: 'dropped' }, '行仍在，转无快照态');
});

test('AC-6 取消勾选期间恢复：记录在库 · 零写入 · 不可见 · 关闭相册不进扫描 media', async () => {
  const storage = await fresh();
  await runScan({ source: fakeSource(), storage, now: fixedNow });
  await openAll(storage);
  const before = (await storage.getAllStickers()).find((s) => s.id === 'm:10012');
  await storage.removeSticker('m:10012');
  await storage.putAlbums((await storage.getAlbums()).map((r) => ({ ...r, open: r.albumId === '1001' })));

  assert.deepEqual(await storage.restoreSticker('m:10012'), { ok: true, mode: 'snapshot', record: before });
  const restored = (await storage.getAllStickers()).find((s) => s.id === 'm:10012');
  assert.deepEqual(restored, before, '记录逐字段复原（status/updatedAt 零写入）');

  const albums = await storage.getAlbums();
  assert.equal(
    visibleStickers({ stickers: await storage.getAllStickers(), albums }).some((s) => s.id === 'm:10012'),
    false,
    '相册未勾选 → 不可见',
  );
  const result = await runScan({ source: fakeSource(), storage, now: fixedNow });
  assert.equal(result.added, 0, '关闭相册不进 media（非 none-open 短路：1001 仍开放）');
  assert.equal(result.unchanged, 10, '只扫开放相册的 10 张');
});

test('AC-7 FIFO：连移 53 张 → 归档恰 50 · 清单 53 行 · 最旧 3 行 evicted · 墓碑不动 · 不复活', async () => {
  const storage = await fresh();
  const source = fakeSource({ media: mediaBatch(53) });
  await runScan({ source, storage, now: fixedNow });
  await openAll(storage);

  for (let i = 0; i < 53; i += 1) {
    await storage.removeSticker(`m:${20001 + i}`, { now: () => 1000 + i * 10 }); // 递增 removedAt
  }

  assert.equal((await archiveKeys(storage)).length, REMOVED_ARCHIVE_CAP, '归档恰 50');
  const rows = await storage.listRemoved();
  assert.equal(rows.length, 53, '清单成员 = 墓碑数（53）');
  assert.equal(rows.filter((r) => r.snapshot !== null && r.noCopy === null).length, 50);
  assert.deepEqual(
    rows.filter((r) => r.noCopy === 'evicted').map((r) => r.id).sort(),
    ['m:20001', 'm:20002', 'm:20003'],
    '最早 3 行被淘汰（removedAt 升序）',
  );
  assert.equal((await storage.getMeta('removed')).length, 53, '墓碑永不动');
  const result = await runScan({ source, storage, now: fixedNow });
  assert.equal(result.added, 0, '淘汰的图不复活');
});

test('AC-7/D3 同毫秒淘汰确定性：同一 removedAt 下按 id 升序淘汰（字符串序）', async () => {
  const storage = await fresh();
  const ids = Array.from({ length: 52 }, (_, i) => `m:${i + 1}`);
  await storage.putStickers(ids.map((id) => makeSticker({ id })));
  for (const id of ids) await storage.removeSticker(id, { now: () => 5000 });

  assert.equal((await archiveKeys(storage)).length, REMOVED_ARCHIVE_CAP);
  const evicted = (await storage.listRemoved()).filter((r) => r.noCopy === 'evicted').map((r) => r.id).sort();
  // id 升序 = 字符串序（与归档键同序）：m:1 < m:10 < m:11 < … < m:2
  assert.deepEqual(evicted, ['m:1', 'm:10'], '同毫秒按 id 升序确定性淘汰');
});

test('AC-7 披露锚：上限常量 = 50 且摘要文案由该常量拼装（§2.4 №4 逐字）', () => {
  assert.equal(REMOVED_ARCHIVE_CAP, 50);
  assert.equal(summaryText(3, 2), '共 3 张被移除 · 其中 2 张可找回（最多保留最近 50 张的快照）');
});

test('文案锚：放弃恢复 confirm 分两式（§2.4 №7 有快照行 / №7b 无快照行 · 逐字）', () => {
  assert.equal(
    dropConfirmText(true),
    '放弃这张的找回副本？这张图仍不会自动导入；只是不再保留可恢复的副本（含已标注的内容）。',
  );
  assert.equal(
    dropConfirmText(false),
    '此条没有可找回的原图（没有可放弃的副本）；放弃后这张图仍不会自动导入，本行保留为移除记录。',
  );
});

test('AC-8 无快照三来源可区分 · 旧数据降级 reimport 零抛 · 重新导入落地 pending', async () => {
  const storage = await fresh();
  // 三种库态：③ dropped / ② evicted / ① 旧数据（只写墓碑、无标记）
  await storage.putMeta('removed', ['m:10012', 'm:10011', 'm:10010']);
  await storage.putMeta(removedNoSnapshotKey('m:10011'), { reason: 'evicted', at: 5 });
  await storage.putMeta(removedNoSnapshotKey('m:10010'), { reason: 'dropped', at: 6 });

  assert.deepEqual(
    (await storage.listRemoved()).map((r) => [r.id, r.snapshot, r.noCopy]),
    [['m:10010', null, 'dropped'], ['m:10011', null, 'evicted'], ['m:10012', null, null]],
    '追加序倒序 + 三来源可区分',
  );

  const source = fakeSource();
  await runScan({ source, storage, now: fixedNow }); // 首扫：墓碑 id 不登记
  assert.equal((await storage.getAllStickers()).some((s) => s.id === 'm:10012'), false);

  assert.deepEqual(await storage.restoreSticker('m:10012'), { ok: true, mode: 'reimport' }, '旧数据降级零抛');
  assert.deepEqual(await storage.getMeta('removed'), ['m:10011', 'm:10010'], '墓碑已清该条');
  assert.equal(await storage.getMeta(removedNoSnapshotKey('m:10012')), null, '标记已清');

  await openAll(storage);
  const result = await runScan({ source, storage, now: fixedNow });
  assert.equal(result.added, 1, '下次扫描重新登记这一张');
  assert.equal((await storage.getAllStickers()).find((s) => s.id === 'm:10012').status, 'pending');
});

test('AC-9 恢复零覆盖：本机已有同 id 行 → already-present · 本机行未被覆盖 · 墓碑与副本均清', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker({ id: 'm:1', tags: ['旧'], status: 'done', annotationRev: 2 }));
  await storage.removeSticker('m:1', { now: () => 7 });
  const local = makeSticker({ id: 'm:1', tags: [], status: 'pending', annotationRev: 0 }); // 模拟 A4 导入只带回行
  await storage.putSticker(local);

  const res = await storage.restoreSticker('m:1');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'already-present');
  assert.deepEqual((await storage.getAllStickers()).find((s) => s.id === 'm:1'), local, '本机行零覆盖');
  assert.deepEqual(await storage.getMeta('removed'), []);
  assert.equal(await storage.getMeta(removedArchiveKey('m:1')), null);
  assert.equal(await storage.getMeta(removedNoSnapshotKey('m:1')), null);
});

test('错误：不在墓碑的 id → 恢复/放弃恢复均 not-removed 且零写入', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker({ id: 'm:1' }));
  assert.deepEqual(await storage.restoreSticker('m:1'), { ok: false, reason: 'not-removed' });
  assert.deepEqual(await storage.dropRestoreCopy('m:1'), { ok: false, reason: 'not-removed' });
  assert.equal((await storage.getAllStickers()).length, 1, '记录零改动');
  assert.equal(await storage.getMeta('removed'), null);
});

test('边界：放弃恢复后重新移除同一张 → 新归档写入 · 旧 dropped 标记被清 · 行回有快照态', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker({ id: 'm:1' }));
  await storage.removeSticker('m:1', { now: () => 1 });
  await storage.dropRestoreCopy('m:1');
  assert.equal((await storage.getMeta(removedNoSnapshotKey('m:1'))).reason, 'dropped');

  await storage.putSticker(makeSticker({ id: 'm:1' }));
  await storage.removeSticker('m:1', { now: () => 2 });
  assert.equal(await storage.getMeta(removedNoSnapshotKey('m:1')), null, '旧标记被清（removeSticker 防御）');
  const [row] = await storage.listRemoved();
  assert.deepEqual([row.id, row.noCopy, row.removedAt], ['m:1', null, 2], '行回到有快照态');
  assert.deepEqual(await storage.getMeta('removed'), ['m:1'], '墓碑不重复追加');
});

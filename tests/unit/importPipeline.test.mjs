/**
 * 导入流水线（B50 §2.4 幂等五步 · §5 AC-1/2/3/4/5/6/15/16/23/24 · F1/F2）
 * 判据全部可机验：id 形状 / 重复导入收敛 / 中断补齐 / 墓碑拦截 / 六族后缀透传 / 失败逐条 /
 * ref 三键 / hash 即 id / 收尾刷新 store / 分批 / 入参去重 / 存储不可用拒绝。
 * F1 一条单独成测：走真实 albumSource 透传层 + 假原生桥，断言返回类型是 string（原样透传 = 全库缩略图静默变占位）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';
import { runImport, initialImportState, IMPORT_BATCH_SIZE } from '../../src/services/importPipeline.js';
import { fileIdOf, hashOfId } from '../../src/services/stickerId.js';
import { readBytesFor, thumbFor, copyArgsFor, shareArgsFor } from '../../src/services/stickerSource.js';
import { sha256Hex } from '../../src/utils/sha256.js';
import { failureHint } from '../../src/ui/importPanel.js';

const FIXED_NOW = 1_727_500_000_000;
const enc = (text) => new TextEncoder().encode(text);
/** 内容哈希：同一 uri 恒同 hash（模拟「同一张图」），不同 uri 恒不同（模拟不同图） */
const contentHash = (uri) => sha256Hex(enc(`content:${uri}`));
const uriOf = (n) => `content://media/external/images/${n}`;

/** 假原生桥：逐条 resolve 成 ok 行；fail 表里的 uri 落 ok:false；ext 表改后缀（原生按魔数定，这里直给） */
function makeSource({ fail = {}, ext = {} } = {}) {
  const calls = [];
  return {
    calls,
    async importUris(uris) {
      calls.push([...uris]);
      return uris.map((uri) => {
        if (fail[uri]) return { uri, ok: false, code: fail[uri].code, message: fail[uri].message ?? '' };
        const hash = contentHash(uri);
        const suffix = ext[uri] ?? 'png';
        return {
          uri,
          ok: true,
          hash,
          fileName: `${hash}.${suffix}`,
          mimeType: `image/${suffix === 'jpg' ? 'jpeg' : suffix}`,
          sizeBytes: 2048,
          displayName: `${uri.split('/').pop()}.${suffix}`,
        };
      });
    },
  };
}

async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  const store = createStore({ stickers: [], import: initialImportState() });
  return { storage, store };
}

/** 跑一次（kick 恒注入空实现：本档只测流水线，不起标注链） */
function run(ctx, source, uris, over = {}) {
  return runImport({
    uris,
    source,
    storage: ctx.storage,
    store: ctx.store,
    now: () => FIXED_NOW,
    kick: async () => {},
    ...over,
  });
}

test('AC-1：入库 id 形如 f:<64hex>，status=pending，dateAdded=导入时刻', async () => {
  const ctx = await fresh();
  const source = makeSource();
  const stats = await run(ctx, source, [uriOf(1)]);
  assert.equal(stats.added, 1);
  const [rec] = await ctx.storage.getAllStickers();
  assert.match(rec.id, /^f:[0-9a-f]{64}$/);
  assert.equal(rec.id, fileIdOf(contentHash(uriOf(1))));
  assert.equal(rec.status, 'pending');
  assert.equal(rec.dateAdded, FIXED_NOW);
  assert.equal(rec.annotationRev, 0);
  assert.equal(rec.lastError, null);
});

test('AC-2 / F2：同一批 uri 连跑两次 → 第二次 added=0、existing=N，记录数与写入次数均不变', async () => {
  const ctx = await fresh();
  const source = makeSource();
  const uris = [uriOf(1), uriOf(2), uriOf(3)];
  const first = await run(ctx, source, uris);
  assert.equal(first.added, 3);
  assert.equal(first.existing, 0);

  let writes = 0;
  const realPut = ctx.storage.putSticker.bind(ctx.storage);
  ctx.storage.putSticker = async (rec) => { writes += 1; return realPut(rec); };
  let kicks = 0;
  const second = await run(ctx, source, uris, { kick: async () => { kicks += 1; } });

  assert.equal(second.added, 0, '不重复入库');
  assert.equal(second.existing, 3, '全部计入已存在');
  assert.equal(writes, 0, '第二跑零记录写入（不新建 pending ⇒ 不重复触发标注）');
  assert.equal((await ctx.storage.getAllStickers()).length, 3, '记录数不变');
  assert.equal(kicks, 1, 'kick 只发一次且是幂等入口（不起第二份计费工作）');
});

test('AC-3：文件已在、记录不在（清过库）→ 重跑补齐 added=1', async () => {
  const ctx = await fresh();
  const source = makeSource();
  const uri = uriOf(7);
  await run(ctx, source, [uri]);
  await ctx.storage.delSticker(fileIdOf(contentHash(uri))); // 只删记录，模拟「文件在盘、记录没了」
  assert.equal((await ctx.storage.getAllStickers()).length, 0);
  const again = await run(ctx, source, [uri]);
  assert.equal(again.added, 1);
  assert.equal(again.existing, 0);
  assert.equal((await ctx.storage.getAllStickers()).length, 1);
});

test('AC-4：墓碑拦截——用户移除过的图重导不复活，计 removed', async () => {
  const ctx = await fresh();
  const source = makeSource();
  const uri = uriOf(9);
  await ctx.storage.removeSticker(fileIdOf(contentHash(uri)));
  await ctx.storage.putMeta('removed', [fileIdOf(contentHash(uri))]);
  const stats = await run(ctx, source, [uri]);
  assert.equal(stats.removed, 1);
  assert.equal(stats.added, 0);
  assert.equal((await ctx.storage.getAllStickers()).length, 0, '记录数不变（不复活）');
});

test('AC-5：六族后缀逐项透传（JS 不判魔数，D16）——记录 ref.fileName 后缀 = 桥给的后缀', async () => {
  const ctx = await fresh();
  const families = ['jpg', 'png', 'gif', 'webp', 'heic', 'bin'];
  const uris = families.map((_, i) => uriOf(100 + i));
  const ext = Object.fromEntries(uris.map((uri, i) => [uri, families[i]]));
  await run(ctx, makeSource({ ext }), uris);
  const recs = await ctx.storage.getAllStickers();
  assert.equal(recs.length, 6);
  for (const rec of recs) {
    const suffix = rec.ref.fileName.split('.').pop();
    assert.ok(families.includes(suffix), `后缀须取自桥结果：${rec.ref.fileName}`);
    assert.equal(rec.ref.fileName, `${rec.hash}.${suffix}`, '文件名 = 内容哈希 + 后缀（不含原文件名）');
  }
  assert.deepEqual([...new Set(recs.map((r) => r.ref.fileName.split('.').pop()))].sort(), [...families].sort());
});

test('AC-6：失败逐条上报——一条 ok:false 不影响其余，失败行带 uri + code', async () => {
  const ctx = await fresh();
  const dead = uriOf(3);
  const source = makeSource({ fail: { [dead]: { code: 'ENOENT', message: 'URI 已失效' } } });
  const stats = await run(ctx, source, [uriOf(1), dead, uriOf(2)]);
  assert.equal(stats.added, 2);
  assert.equal(stats.failed.length, 1);
  assert.equal(stats.failed[0].uri, dead);
  assert.equal(stats.failed[0].code, 'ENOENT');
  assert.equal(stats.failed[0].message, 'URI 已失效');
  assert.equal(stats.done, 3, '分母含失败行（进度不卡在 2/3）');
});

test('AC-15 / AC-16：ref 恰三键；f: 记录的 hash = id 的 hex；形状标记对当前库版本', async () => {
  const ctx = await fresh();
  await run(ctx, makeSource(), [uriOf(5)]);
  const [rec] = await ctx.storage.getAllStickers();
  assert.deepEqual(Object.keys(rec.ref).sort(), ['displayName', 'fileName', 'sizeBytes']);
  assert.equal(hashOfId(rec.id), rec.hash, 'hash 即 id（D4：导入即写，不留 null 窗口）');
  assert.equal(rec.schemaVersion, 2, 'B76：导入登记也写当前版本');
  assert.equal(rec.userHint, '');
});

test('AC-24：收尾刷新 store——结束时 store.stickers 长度 = 库内条数', async () => {
  const ctx = await fresh();
  const stats = await run(ctx, makeSource(), [uriOf(1), uriOf(2)]);
  const library = await ctx.storage.getAllStickers();
  assert.equal(stats.state, 'done');
  assert.equal(ctx.store.getState().stickers.length, library.length);
  assert.equal(ctx.store.getState().stickers.length, 2);
  assert.equal(ctx.store.getState().import.state, 'done');
  assert.equal(ctx.store.getState().import.added, 2);
});

test('分批（D8）：45 张按 IMPORT_BATCH_SIZE 切批；每批一 publish（进度随批推进）', async () => {
  const ctx = await fresh();
  const source = makeSource();
  const uris = Array.from({ length: 45 }, (_, i) => uriOf(i));
  let publishes = 0;
  ctx.store.subscribe(() => { publishes += 1; });
  const stats = await run(ctx, source, uris);
  // 期望按常量动态算（改批次大小时本行不用再改）：45 → [8,8,8,8,8,5]
  const expectedBatches = [];
  for (let left = 45; left > 0; left -= IMPORT_BATCH_SIZE) expectedBatches.push(Math.min(left, IMPORT_BATCH_SIZE));
  assert.deepEqual(source.calls.map((c) => c.length), expectedBatches);
  assert.equal(stats.added, 45);
  assert.equal(stats.done, 45);
  assert.ok(publishes >= expectedBatches.length + 1, `每批 + 收尾各刷一次，实得 ${publishes}`);
});

test('入参去重 + 脏元素：同一 uri 只交一次、非字符串/空串不入批（原生队列同款）', async () => {
  const ctx = await fresh();
  const source = makeSource();
  const stats = await run(ctx, source, [uriOf(1), uriOf(1), '', null, uriOf(2)]);
  assert.deepEqual(source.calls, [[uriOf(1), uriOf(2)]]);
  assert.equal(stats.total, 2);
  assert.equal(stats.added, 2);
});

test('业务闸：存储不可用 → 当场拒绝（文件落盘但记录无处安放 = 永久坏图，不静默跳过）', async () => {
  await assert.rejects(
    () => runImport({ uris: [uriOf(1)], source: makeSource(), storage: null, kick: async () => {} }),
    /本地存储不可用/,
  );
});

test('AC-23：无 mediaStoreId 的 f: 记录走三面 file 分支且不抛（删原图后仍可读 / 可显 / 可复制）', async () => {
  const calls = [];
  const source = {
    readStickerFile: async (args) => { calls.push(['readStickerFile', args]); return 'BASE64'; },
    thumbStickerFile: async (args) => { calls.push(['thumbStickerFile', args]); return 'data:image/png;base64,T'; },
    readMedia: async () => { calls.push(['readMedia']); return 'x'; },
    getThumbnail: async () => { calls.push(['getThumbnail']); return 'x'; },
  };
  const rec = { id: `f:${'c'.repeat(64)}`, ref: { fileName: `${'c'.repeat(64)}.png` } };
  assert.equal(await readBytesFor(rec, source), 'BASE64');
  assert.equal(await thumbFor(rec, source), 'data:image/png;base64,T');
  assert.deepEqual(copyArgsFor(rec), { file: rec.ref.fileName, name: rec.ref.displayName ?? rec.id });
  assert.deepEqual(shareArgsFor(rec), { file: rec.ref.fileName });
  assert.deepEqual(calls, [
    ['readStickerFile', { fileName: rec.ref.fileName }],
    ['thumbStickerFile', { fileName: rec.ref.fileName }],
  ], '三面只调 file 分支，零 mediaStoreId 调用');
});

test('F1 解包（最关键）：真实 albumSource 透传把 {data}/{dataUrl} 解成裸字符串', async () => {
  const { getAlbumSource } = await import('../../src/services/albumSource.js');
  const cap = globalThis.Capacitor; // vendor 产物已挂在 globalThis（albumSource 内 cap 即此对象）
  const savedNative = cap.isNativePlatform;
  const savedRegister = cap.registerPlugin;
  const seen = [];
  cap.isNativePlatform = () => true; // 走原生分支（fixture 分支不经过这段透传）
  cap.registerPlugin = () => ({
    readStickerFile: async (args) => { seen.push(['readStickerFile', args]); return { data: 'BARE_BASE64' }; },
    thumbStickerFile: async (args) => { seen.push(['thumbStickerFile', args]); return { dataUrl: 'data:image/png;base64,THUMB' }; },
    importUris: async () => ({}), // 桥缺 results（契约破坏面，下一段断言用）
    getPendingShares: async () => ({}), // 桥缺 uris
  });
  try {
    const source = getAlbumSource();
    const fileName = `${'d'.repeat(64)}.png`;
    const bytes = await readBytesFor({ id: `f:${'d'.repeat(64)}`, ref: { fileName } }, source);
    const thumb = await thumbFor({ id: `f:${'d'.repeat(64)}`, ref: { fileName } }, source);

    // 这两条不过就等于全库缩略图静默变占位（typeof 对象 ⇒ thumbUrl 回落 placeholder，不报错）
    assert.equal(typeof bytes, 'string', 'readBytesFor 必须拿到裸 base64 字符串');
    assert.equal(bytes, 'BARE_BASE64');
    assert.equal(typeof thumb, 'string', 'thumbFor 必须拿到 data URL 字符串');
    assert.equal(thumb, 'data:image/png;base64,THUMB');
    assert.deepEqual(seen, [['readStickerFile', { fileName }], ['thumbStickerFile', { fileName }]]);

    // 数组字段同样缺键即抛：不回落空数组（空数组会被读成「一张都没有 / 无待消费分享」）
    await assert.rejects(() => source.importUris([uriOf(1)]), /缺 results/);
    await assert.rejects(() => source.getPendingShares(), /缺 uris/);
  } finally {
    cap.isNativePlatform = savedNative;
    cap.registerPlugin = savedRegister;
  }
});

test('边界：空 uris → 零桥调用、终态 done、store.import 全零（不报错不卡 running）', async () => {
  const ctx = await fresh();
  const source = makeSource();
  const stats = await run(ctx, source, []);
  assert.equal(source.calls.length, 0, '零桥调用');
  assert.equal(stats.state, 'done');
  assert.deepEqual(
    { total: stats.total, done: stats.done, added: stats.added, existing: stats.existing, removed: stats.removed, failed: stats.failed.length },
    { total: 0, done: 0, added: 0, existing: 0, removed: 0, failed: 0 },
  );
  assert.equal(ctx.store.getState().import.state, 'done');
  assert.equal(ctx.store.getState().stickers.length, 0);
});

test('部分失败：store.stickers 只含成功条数（失败行不进库、不冒充卡片）', async () => {
  const ctx = await fresh();
  const dead = uriOf(4);
  const source = makeSource({ fail: { [dead]: { code: 'ETOOLARGE', message: '超过 20MB' } } });
  await run(ctx, source, [uriOf(1), dead]);
  assert.equal((await ctx.storage.getAllStickers()).length, 1);
  assert.equal(ctx.store.getState().stickers.length, 1, 'AC-24：store 与库同数（失败那条不建记录）');
  const imp = ctx.store.getState().import;
  assert.equal(imp.failed.length, 1);
  assert.equal(imp.failed[0].code, 'ETOOLARGE');
  assert.equal(imp.total, 2, '分母含失败行');
});

test('分享入口汇聚（importIntake · F2）：同一队列重复 drain 只交一次、消费后 ack 清空', async () => {
  const ctx = await fresh();
  const { drainShares } = await import('../../src/services/importIntake.js');
  const shared = [uriOf(201), uriOf(202)];
  const acked = [];
  const source = {
    ...makeSource(),
    async getPendingShares() { return [...shared]; },
    async ackShares(uris) { acked.push([...uris]); return {}; },
  };
  const opts = { source, storage: ctx.storage, store: ctx.store, navigate: () => {}, now: () => FIXED_NOW, kick: async () => {} };
  const first = await drainShares(opts);
  assert.equal(first.added, 2, '冷启动拉队列并落库');
  assert.deepEqual(acked, [shared], '消费后 ack 一次（不清会重放）');
  const second = await drainShares(opts); // 事件与拉取同时到达的场景：同一批 uri 不得再跑
  assert.equal(second, null, '已交付过的 uri 不再跑（否则每次都重算一遍桥与计数）');
  assert.equal((await ctx.storage.getAllStickers()).length, 2);
});

test('分享入口失败可见（D9 不吞）：存储不可用 → store.import 落 error 带原因，而非一个什么都没发生的页', async () => {
  const ctx = await fresh();
  const { drainShares } = await import('../../src/services/importIntake.js');
  const source = {
    ...makeSource(),
    async getPendingShares() { return [uriOf(301)]; },
    async ackShares() { return {}; },
  };
  const stats = await drainShares({
    source, storage: null, store: ctx.store, navigate: () => {}, now: () => FIXED_NOW, kick: async () => {},
  });
  assert.equal(stats, null);
  assert.equal(ctx.store.getState().import.state, 'error');
  assert.match(ctx.store.getState().import.error, /本地存储不可用/);
});

test('F2（重入面）：进程被杀后同一批 URI 再交来 → 靠持久索引直接结账，不再交桥（否则报「失败 N 张」）', async () => {
  const ctx = await fresh();
  const uri = uriOf(777);
  const first = await run(ctx, makeSource(), [uri]);
  assert.equal(first.added, 1);

  // 模拟进程重启：新 source（等价于新的桥实例）+ 同一条 URI；记录与索引都在库里
  const reborn = makeSource({ fail: { [uri]: { code: 'ENOENT', message: '授权已失效' } } });
  const second = await run(ctx, reborn, [uri]);
  assert.equal(reborn.calls.length, 0, '索引命中 + 库内已在 ⇒ 完全不调桥（重入时 URI 本来就不可读）');
  assert.equal(second.existing, 1);
  assert.equal(second.failed.length, 0, '不产生任何失败行');
  assert.equal((await ctx.storage.getAllStickers()).length, 1);
});

test('F2（墓碑面）：索引命中但记录已被移除 → 计 removed，不交桥、不复活', async () => {
  const ctx = await fresh();
  const uri = uriOf(778);
  await run(ctx, makeSource(), [uri]);
  await ctx.storage.removeSticker(fileIdOf(contentHash(uri)));
  const reborn = makeSource({ fail: { [uri]: { code: 'ENOENT', message: '授权已失效' } } });
  const stats = await run(ctx, reborn, [uri]);
  assert.equal(reborn.calls.length, 0);
  assert.equal(stats.removed, 1);
  assert.equal(stats.added, 0);
});

test('收尾 kick 不再吊住导入链：kick 永不 resolve 时 runImport 仍能返回（否则分享入口 busy 锁会把后续分享丢掉）', async () => {
  const ctx = await fresh();
  let settled = false;
  const stats = await run(ctx, makeSource(), [uriOf(779)], {
    kick: () => new Promise(() => {}) /* 永不 resolve：模拟一圈长时间的标注 */,
  }).then((s) => { settled = true; return s; });
  assert.equal(settled, true);
  assert.equal(stats.state, 'done');
  assert.equal(stats.added, 1);
});

test('桥契约破坏：结果行 hash 不合形状 → 抛（不生成猜不回来的 id），零落库', async () => {
  const ctx = await fresh();
  await assert.rejects(
    () => run(ctx, { importUris: async (uris) => uris.map((uri) => ({ uri, ok: true, hash: 'NOT-HEX' })) }, [uriOf(1)]),
    /hash/,
  );
  assert.equal((await ctx.storage.getAllStickers()).length, 0);
});

test('B51 #107 失败码翻人话：五类各有中文 + 未知码保留原码', () => {
  assert.match(failureHint('ENOENT'), /文件不存在/);
  assert.match(failureHint('ENOENT'), /云端/, 'ENOENT 必须提示云端可能');
  assert.match(failureHint('EACCES'), /授权/);
  assert.match(failureHint('EREAD'), /读取失败/);
  assert.match(failureHint('ETOOLARGE'), /太大/);
  assert.match(failureHint('ETIMEOUT'), /超时/);
  assert.equal(failureHint('EWRITE'), '写入失败（手机存储可能已满）');
  assert.equal(failureHint(null), '未知错误');
  assert.match(failureHint('EWEIRD'), /未知错误（EWEIRD）/, '未知码保留原码便于诊断');
});

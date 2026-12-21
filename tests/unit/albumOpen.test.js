/**
 * B18 隐私边界单测锚（设计档 AC-4/AC-5/AC-6 字面 + §4.2「谓词/闸①/闸②TOCTOU/重勾/检索过滤全锚」）：
 * 谓词单点（D1/D4 fail-closed）· 闸①三路取件过滤与计数同过滤（D5）· 闸② fetch 前现读复验（TOCTOU）·
 * 取消零删行（D6）· 重勾恢复零重标（D7 kick 零新增）· visibleStickers 检索 join。
 * 前置：fresh() 真 Storage 补相册行（§4.2「mock 补 getAlbums」映射——getAlbums 方法在位，缺的是行数据）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openAlbumIds, isAlbumOpen, visibleStickers } from '../../src/services/albumOpen.js';
import { runAnnotation, retryFailed, initialAnnotationState } from '../../src/services/annotate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

const FIXED_NOW = 1_727_400_000_000;

/** 17 字段记录（B1 §1.2 形状）；id=m:<n> → mediaStoreId=n */
function makeSticker(id, over = {}) {
  const n = Number(id.slice(2)) || 1;
  return {
    schemaVersion: 1, id,
    ref: { albumId: '1001', mediaStoreId: n, relativePath: `p/${n}.png`, displayName: `${n}.png` },
    hash: null, mimeType: 'image/png', sizeBytes: 100,
    dateAdded: 1_727_000_000_000 + n,
    tags: [], description: '', ocr: '', vector: null, vectorDim: 1024, embeddingVersion: null,
    status: 'pending', lastError: null, annotationRev: 0, updatedAt: FIXED_NOW,
    ...over,
  };
}

const inAlbum = (albumId, over = {}) => ({ ref: { albumId, mediaStoreId: 1, relativePath: 'p/1.png', displayName: '1.png' }, ...over });

async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  // §4.2 前置：补相册行——1001 开（既有用例面）；关相册行按用例显式写入
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

/** 可编程 fetch：calls 记录每次请求体（零取件/零新增 fetch 断言面） */
function mockFetch(handler) {
  const calls = [];
  const fn = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return Promise.resolve(handler({ url, init, body, n: calls.length }));
  };
  fn.calls = calls;
  return fn;
}

function opts(storage, over = {}) {
  return {
    store: createStore({ annotation: initialAnnotationState() }),
    storage,
    source: { readMedia: async (id) => btoa(`bytes:${id}`) },
    fetchImpl: mockFetch(() => jsonRes(contentOf())),
    now: () => FIXED_NOW,
    delay: async () => {},
    ...over,
  };
}

const byId = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id);

// ── 谓词单点（D1 · D4）─────────────────────────────────────────────────

test('openAlbumIds：仅收 row.open === true（缺省/false/错值不入 · 谓词单点 D1）', () => {
  const rows = [
    { albumId: '1001', open: true },
    { albumId: '1002', open: false },
    { albumId: '1003' },
    { albumId: '1004', open: 'true' },
    { albumId: '1005', open: 1 },
  ];
  assert.deepEqual([...openAlbumIds(rows)], ['1001']);
});

test('isAlbumOpen：无行 = false（fail-closed D4）· open:true 恒真 · 其余恒假', () => {
  const rows = [{ albumId: '1001', open: true }, { albumId: '1002', open: false }, { albumId: '1003' }];
  assert.equal(isAlbumOpen(rows, '1001'), true, 'open:true → 真');
  assert.equal(isAlbumOpen(rows, '1002'), false, 'open:false → 假');
  assert.equal(isAlbumOpen(rows, '1003'), false, '无 open 键 → 假');
  assert.equal(isAlbumOpen(rows, '9999'), false, '无行 → 假（fail-closed：宁少传不多传）');
  assert.equal(isAlbumOpen(undefined, '1001'), false, '空行集同样 fail-closed');
});

// ── 闸① 取件过滤 + 计数同过滤（AC-4 · D5）─────────────────────────────

test('闸①：取消相册 pending 零取件留 pending（无行同判关闭 · AC-4 锚）', async () => {
  const storage = await fresh();
  await storage.putAlbums([{ albumId: '1002', open: false }]); // 显式取消
  await storage.putSticker(makeSticker('m:1', inAlbum('1002'))); // 关相册 pending
  await storage.putSticker(makeSticker('m:2', inAlbum('9999'))); // 无行 pending（fail-closed）
  await storage.putSticker(makeSticker('m:3')); // 开放域对照
  const o = opts(storage);

  const result = await runAnnotation(o);
  assert.equal(result.stopped, 'empty');
  assert.equal(o.fetchImpl.calls.length, 1, '仅开放域取件（关/无行零 fetch）');
  for (const id of ['m:1', 'm:2']) {
    const row = await byId(storage, id);
    assert.equal(row.status, 'pending', `${id} 留 pending 不取件`);
    assert.equal(row.lastError, null, `${id} 状态零写入（不计失败不留诊断）`);
  }
  assert.equal((await byId(storage, 'm:3')).status, 'done', '开放域照常标注');
});

test('闸①：补跑/retry 关相册 failed 零翻转（开放域照常 · AC-4 锚）', async () => {
  const storage = await fresh();
  await storage.putAlbums([{ albumId: '1002', open: false }]);
  await storage.putSticker(makeSticker('m:1', inAlbum('1002', { status: 'failed', lastError: '旧诊断' })));
  await storage.putSticker(makeSticker('m:2', inAlbum('1001', { status: 'failed', lastError: '旧诊断' })));
  const o = opts(storage);

  const result = await runAnnotation(o);
  assert.equal(result.stopped, 'empty');
  assert.equal(o.fetchImpl.calls.length, 1, '补跑轮仅翻开放域');
  assert.equal((await byId(storage, 'm:2')).status, 'done', '开放域 failed 经补跑恢复');
  const closed = await byId(storage, 'm:1');
  assert.equal(closed.status, 'failed', '关相册 failed 留 failed 不翻转');
  assert.equal(closed.lastError, '旧诊断', '零写入（诊断面不动）');

  assert.equal(await retryFailed(o), 0, 'retryFailed 返回实翻条数（开放域 0）');
  assert.equal((await byId(storage, 'm:1')).status, 'failed', 'retryFailed 关相册零翻转');
  assert.equal(o.fetchImpl.calls.length, 1, 'retry 后零新增 fetch');
});

test('计数同过滤：关相册条目不进 total/queued/done（D5 · 进度只数开放域）', async () => {
  const storage = await fresh();
  await storage.putAlbums([{ albumId: '1002', open: false }]);
  await storage.putSticker(makeSticker('m:1')); // 开放 pending → 本轮 done
  await storage.putSticker(makeSticker('m:2', inAlbum('1002'))); // 关 pending
  await storage.putSticker(makeSticker('m:3', inAlbum('1002', { status: 'done', annotationRev: 1 }))); // 关 done
  const o = opts(storage);

  await runAnnotation(o);
  const a = o.store.getState().annotation;
  assert.equal(a.total, 1, '分母只数开放域（关相册 pending/done 不进 total）');
  assert.equal(a.done, 1);
  assert.equal(a.queued, 0, '关相册 pending 不谎报 queued');
  assert.equal(a.failed, 0);
});

// ── 闸② fetch 前复验（AC-4 · TOCTOU）──────────────────────────────────

test('跑批中途取消 → 闸②写回 pending 零新增 fetch（TOCTOU）· AC-4 锚', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  // 取消落点：闸①取件（running 落库）之后、fetch 之前——readMedia 阶段写穿 open:false
  const source = {
    readMedia: async (id) => {
      await storage.putAlbums([{ albumId: '1001', open: false }]);
      return btoa(`bytes:${id}`);
    },
  };
  const o = opts(storage, { source });

  const result = await runAnnotation(o);
  assert.equal(result.stopped, 'empty', '不暂停不报错（album-closed 只拦本图）');
  assert.equal(o.fetchImpl.calls.length, 0, '闸②复验关闭 → 零新增 fetch');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'pending', 'album-closed 写回 pending（不 failed 不留 running）');
  assert.equal(row.lastError, null, 'lastError 不写');
  assert.equal(o.store.getState().annotation.failed, 0, '不计失败');
  assert.equal(o.store.getState().annotation.reason, null, '不置 paused');
});

// ── 取消三态 · 重勾恢复（AC-6 · D6 · D7）───────────────────────────────

test('取消零删行（行数/条目数不变）· AC-6 锚', async () => {
  const storage = await fresh();
  await storage.putAlbums([{ albumId: '1002', open: false }]);
  await storage.putSticker(makeSticker('m:1')); // 开放域（本轮会动）
  await storage.putSticker(makeSticker('m:2', inAlbum('1002'))); // 关 pending 留库
  await storage.putSticker(makeSticker('m:3', inAlbum('1002', { status: 'done', annotationRev: 1 }))); // 关 done 留库
  const idsBefore = (await storage.getAllStickers()).map((s) => s.id).sort();
  const albumIdsBefore = (await storage.getAlbums()).map((r) => r.albumId).sort();

  await runAnnotation(opts(storage));

  const rows = await storage.getAllStickers();
  assert.deepEqual(rows.map((s) => s.id).sort(), idsBefore, '条目数不变（零删除零复活）');
  assert.deepEqual((await storage.getAlbums()).map((r) => r.albumId).sort(), albumIdsBefore, '相册行数不变');
  assert.equal((await byId(storage, 'm:2')).status, 'pending', '关 pending 留库');
  assert.equal((await byId(storage, 'm:3')).status, 'done', '关 done 留库（检索隐藏面由 visibleStickers 收）');
  assert.equal((await byId(storage, 'm:1')).status, 'done', '开放域照常推进');
});

test('重勾后下一 run 恢复取件零重标（AC-6 锚 · kick 触发点零新增）', async () => {
  const storage = await fresh();
  await storage.putAlbums([{ albumId: '1001', open: false }]); // 取消
  await storage.putSticker(makeSticker('m:1')); // pending → 取消期间不传
  await storage.putSticker(makeSticker('m:2', { status: 'done', annotationRev: 1 })); // 已标 → 不重标

  const first = opts(storage);
  await runAnnotation(first);
  assert.equal(first.fetchImpl.calls.length, 0, '取消期间零 fetch');
  assert.equal((await byId(storage, 'm:1')).status, 'pending', '留库不传');

  await storage.putAlbums([{ albumId: '1001', open: true }]); // 重勾
  const second = opts(storage);
  await runAnnotation(second);
  assert.equal(second.fetchImpl.calls.length, 1, '重勾后下一 run 恢复取件（仅 pending）');
  assert.equal((await byId(storage, 'm:1')).status, 'done', '恢复排队跑完');
  const done = await byId(storage, 'm:2');
  assert.equal(done.annotationRev, 1, '已标条目零重标（未再入队）');
});

// ── 闸③ 检索 join 过滤（AC-5）──────────────────────────────────────────

const visState = () => ({
  albums: [{ albumId: '1001', open: true }, { albumId: '1002', open: false }],
  stickers: [
    makeSticker('m:1', { status: 'done', annotationRev: 1 }),
    makeSticker('m:2', inAlbum('1002', { status: 'done', annotationRev: 1 })),
    makeSticker('m:3', inAlbum('9999', { status: 'done', annotationRev: 1 })), // 无行
  ],
});

test('visibleStickers 关相册 done 不入结果（无行同判关闭）· AC-5 锚', () => {
  const out = visibleStickers(visState());
  assert.deepEqual(out.map((s) => s.id), ['m:1'], '关相册与无行 done 均被滤除');
  assert.ok(!out.some((s) => s.ref.albumId !== '1001'), '结果全属开放相册');
});

test('visibleStickers：计数与过滤集一致（AC-5 锚）', () => {
  const state = visState();
  const out = visibleStickers(state);
  const openSet = openAlbumIds(state.albums);
  const expected = state.stickers.filter((s) => openSet.has(s.ref.albumId));
  assert.equal(out.length, expected.length, '返回集长度 = 按 openAlbumIds 过滤的预期长度');
  assert.deepEqual(out.map((s) => s.id).sort(), expected.map((s) => s.id).sort(), '逐 id 与过滤集一致');
});

test('visibleStickers：state.stickers undefined 返回 [] 不抛（AC-5 锚 · 未水合兜底）', () => {
  assert.deepEqual(visibleStickers({ albums: [{ albumId: '1001', open: true }] }), []);
  assert.deepEqual(visibleStickers({}), [], '空 state 同样安全返回空集');
});

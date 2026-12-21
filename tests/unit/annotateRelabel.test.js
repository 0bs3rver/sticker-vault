/**
 * 旧版标注重标（B23 AC-5 五断言 / AC-2b 面）：选择器四条件 · 翻转计数与内容字段零改 ·
 * 预检短路 · 手改保护 · 关闭相册 · 重入不双跑 · 失败与既有重试面。
 * 队列/状态机/断点续跑测试在 annotateQueue / annotateResume（本轮零改，零回归面）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { staleLabelSplit, relabelStale } from '../../src/services/annotateRelabel.js';
import { ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
import { runAnnotation, retryFailed, initialAnnotationState } from '../../src/services/annotate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

const FIXED_NOW = 1_727_400_000_000;
/** 旧版标记录（b11.1）；陈旧判据 = promptVersion ∉ 当前常量 */
const OLD_VERSION = 'b11.1';

/** 17 字段记录（B1 §1.2 形状）；基底 = 陈旧 done 行（rev=1 首标落库） */
function makeSticker(id, over = {}) {
  const n = Number(String(id).slice(2)) || 1;
  return {
    schemaVersion: 1, id,
    ref: { albumId: '1001', mediaStoreId: n, relativePath: `p/${n}.png`, displayName: `${n}.png` },
    hash: `h-${id}`, mimeType: 'image/png', sizeBytes: 100,
    dateAdded: 1_727_000_000_000 + n,
    tags: ['旧标签'], description: '旧描述', ocr: '旧字', vector: null, vectorDim: 1024, embeddingVersion: null,
    status: 'done', lastError: null, annotationRev: 1, promptVersion: OLD_VERSION, updatedAt: FIXED_NOW,
    ...over,
  };
}

async function fresh(withVision = true) {
  const storage = await createStorage(new MemoryBackend());
  if (withVision) {
    await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  }
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['水獭', '怼人'], description: '画面：水獭。用来怼人。', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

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

function o(storage, over = {}) {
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

/** 请求体反查条目：image_url base64 = btoa(`bytes:<mediaStoreId>`) */
const mediaIdOf = (body) => Number(atob(body.messages[1].content[1].image_url.url.split(',')[1]).split(':')[1]);
const rowById = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id);

test('staleLabelSplit 四条件：open ∧ done ∧ 版本≠常量 ∧ rev<2 入选；逐条反例零入选', () => {
  const albums = [{ albumId: '1001', open: true }, { albumId: '1002', open: false }];
  const rows = [
    makeSticker('m:1'), // 入选
    makeSticker('m:2', { promptVersion: ANNOTATE_PROMPT_VERSION }), // 版本已是常量
    makeSticker('m:3', { status: 'pending' }), // 非 done
    makeSticker('m:4', { status: 'failed' }), // 非 done
    makeSticker('m:5', { annotationRev: 2 }), // 手改过 → kept
    makeSticker('m:6', { ref: { albumId: '1002', mediaStoreId: 6 } }), // 相册关闭
    makeSticker('m:7', { ref: null }), // 损坏行（无 albumId）
    makeSticker('m:8', { promptVersion: undefined }), // 老记录无键 ⇒ 陈旧（保守入选）
  ];
  const { relabel, kept } = staleLabelSplit(rows, albums);
  assert.deepEqual(relabel.map((r) => r.id), ['m:1', 'm:8']);
  assert.deepEqual(kept.map((r) => r.id), ['m:5']);
});

test('无陈旧行与空输入：relabel/kept 均空（按钮与提示行 hidden 的计数判据）', () => {
  const albums = [{ albumId: '1001', open: true }];
  const allNew = [makeSticker('m:1', { promptVersion: ANNOTATE_PROMPT_VERSION })];
  assert.deepEqual(staleLabelSplit(allNew, albums), { relabel: [], kept: [] });
  assert.deepEqual(staleLabelSplit(undefined, undefined), { relabel: [], kept: [] });
});

test('relabelStale：返回值 = 翻转条数；翻 pending 内容字段零改；重标后 done 行 promptVersion=b11.2', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2', { annotationRev: 0 })); // 扫描登记未手改
  await storage.putSticker(makeSticker('m:3'));
  await storage.putSticker(makeSticker('m:4', { promptVersion: ANNOTATE_PROMPT_VERSION })); // 新版不动
  const flips = [];
  const origPut = storage.putSticker.bind(storage);
  storage.putSticker = async (rec) => { if (rec.status === 'pending') flips.push(rec); return origPut(rec); };

  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  assert.equal(await relabelStale(o(storage, { fetchImpl })), 3, '返回值 = 提示行口径 = 翻转条数');
  assert.equal(fetchImpl.calls.length, 3, '无同版 donor ⇒ 每张真调一次（零复用）');
  assert.deepEqual(flips.map((f) => f.id), ['m:1', 'm:2', 'm:3'], '翻转恰 3 行');
  for (const f of flips) {
    assert.equal(f.status, 'pending');
    assert.equal(f.promptVersion, OLD_VERSION, '翻转零改版本键（重标落库才写新值）');
    assert.deepEqual(f.tags, ['旧标签']);
    assert.equal(f.description, '旧描述');
    assert.equal(f.ocr, '旧字');
    assert.equal(f.hash, `h-${f.id}`);
    assert.equal(f.lastError, null);
    assert.equal(f.updatedAt, FIXED_NOW);
  }
  for (const id of ['m:1', 'm:2', 'm:3']) {
    const r = await rowById(storage, id);
    assert.equal(r.status, 'done');
    assert.equal(r.promptVersion, ANNOTATE_PROMPT_VERSION, '记录侧版本可区分（AC-2b）');
    assert.equal(r.annotationRev, 1);
  }
  const untouched = await rowById(storage, 'm:4');
  assert.deepEqual(untouched.tags, ['旧标签'], '同版 done 行零触碰');
});

test('手改行不受影响（D5）：全为 rev≥2 → 返回 0 · 行状态与内容零写入 · 零请求；kept 供提示行披露', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { annotationRev: 2 }));
  const before = JSON.stringify(await storage.getAllStickers());
  const fetchImpl = mockFetch(() => { throw new Error('不应外呼'); });
  assert.equal(await relabelStale(o(storage, { fetchImpl })), 0);
  assert.equal(fetchImpl.calls.length, 0, '零请求');
  assert.equal(JSON.stringify(await storage.getAllStickers()), before, '零行写入（状态与内容均不动；kick 起跑只写 meta 版本镜像）');
  const { relabel, kept } = staleLabelSplit(await storage.queryByStatus('done'), await storage.getAlbums());
  assert.equal(relabel.length, 0);
  assert.equal(kept.length, 1);
});

test('关闭相册的陈旧行：不入选零写入；重勾后再次点击才入队重标', async () => {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  await storage.putAlbums([{ albumId: '1001', open: false }]);
  await storage.putSticker(makeSticker('m:1'));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  assert.equal(await relabelStale(o(storage, { fetchImpl })), 0, '零翻转');
  assert.equal(fetchImpl.calls.length, 0, '零请求');
  assert.equal((await rowById(storage, 'm:1')).status, 'done', '留库不传');

  await storage.putAlbums([{ albumId: '1001', open: true }]);
  assert.equal(await relabelStale(o(storage, { fetchImpl })), 1, '重勾后入队');
  const row = await rowById(storage, 'm:1');
  assert.equal(row.status, 'done');
  assert.equal(row.promptVersion, ANNOTATE_PROMPT_VERSION);
});

test('预检短路：无 storage / 缺 vision 配置 / 缺 readMedia → 0 · 零翻转 · 零请求', async () => {
  const noStorage = await fresh();
  await noStorage.putSticker(makeSticker('m:1'));
  const nf0 = mockFetch(() => { throw new Error('不应外呼'); });
  assert.equal(await relabelStale(o(noStorage, { storage: null, fetchImpl: nf0 })), 0, '无 storage');
  assert.equal((await noStorage.queryByStatus('done')).length, 1, '零翻转');
  assert.equal(nf0.calls.length, 0);

  const noVision = await fresh(false);
  await noVision.putSticker(makeSticker('m:1'));
  const nf1 = mockFetch(() => { throw new Error('不应外呼'); });
  assert.equal(await relabelStale(o(noVision, { fetchImpl: nf1 })), 0, '缺 vision');
  assert.equal((await rowById(noVision, 'm:1')).status, 'done', '零翻转');
  assert.equal(nf1.calls.length, 0);

  const noRead = await fresh();
  await noRead.putSticker(makeSticker('m:1'));
  const nf2 = mockFetch(() => { throw new Error('不应外呼'); });
  assert.equal(await relabelStale(o(noRead, { source: {}, fetchImpl: nf2 })), 0, '缺 readMedia');
  assert.equal((await rowById(noRead, 'm:1')).status, 'done', '零翻转');
  assert.equal(nf2.calls.length, 0);
});

test('重入：run 在途时 relabelStale → 行翻 pending、kick 不双跑，既有 drain 取走重标', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1')); // 陈旧 done：待按钮翻
  await storage.putSticker(makeSticker('m:2', { status: 'pending', promptVersion: null })); // 既有队列
  let release;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const fetchImpl = mockFetch(({ body }) => {
    if (mediaIdOf(body) === 2) {
      markStarted();
      return new Promise((res) => { release = () => res(jsonRes(contentOf())); });
    }
    return jsonRes(contentOf());
  });

  const run = runAnnotation(o(storage, { fetchImpl }));
  await started; // m:2 在途 ⇒ run 持锁在跑
  assert.equal(await relabelStale(o(storage, { fetchImpl })), 1, '在途时翻 1 行（kick 返回 null 不双跑）');
  release();
  assert.equal((await run).stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 2, 'm:2 一次 + 既有 drain 取走 m:1 一次');
  const flipped = await rowById(storage, 'm:1');
  assert.equal(flipped.status, 'done');
  assert.equal(flipped.promptVersion, ANNOTATE_PROMPT_VERSION);
});

test('单张失败：拒答 → failed（内容字段保留）+「一键重试失败项」恢复', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const fetchImpl = mockFetch(() => ({ ok: false, status: 400, json: async () => ({}) }));
  assert.equal(await relabelStale(o(storage, { fetchImpl })), 1);
  assert.equal(fetchImpl.calls.length, 2, '拒答 1 次 + 既有补跑轮 1 次（B8 1.5）');
  const failed = await rowById(storage, 'm:1');
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.tags, ['旧标签'], '失败不清内容字段');
  assert.equal(failed.description, '旧描述');

  assert.equal(await retryFailed(o(storage, { fetchImpl: mockFetch(() => jsonRes(contentOf())) })), 1);
  const recovered = await rowById(storage, 'm:1');
  assert.equal(recovered.status, 'done');
  assert.equal(recovered.lastError, null);
});

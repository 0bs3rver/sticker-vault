/**
 * 队列边界与契约杂项用例（§7 表：断点续跑 / 队列清空 / 500 条 smoke；F6 清零规则；fixture 字节钩）——
 * 与 annotateQueue.test.js 拆分（实测超 300 行拆分阈值，按设计档 §4 追加拆分）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { createGate } from '../../src/services/annotateGate.js';
import { ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { fixtureAlbumSource } from '../../src/services/fixtures.js';
import { createStore } from '../../src/store.js';
import { sha256Hex } from '../../src/utils/sha256.js';

const FIXED_NOW = 1_727_400_000_000;

/** B34：每个用例一个新区闸门（不跨用例污染）——假时钟 ⇒ 冷却零耗时；rand()=0 ⇒ 退避读数确定 */
function makeGate(over = {}) {
  let clock = FIXED_NOW;
  return createGate({
    now: () => clock,
    delay: async (ms) => { clock += ms; await new Promise((resolve) => { setTimeout(resolve, 0); }); },
    rand: () => 0,
    ...over,
  });
}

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

async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  // B18：补相册开行（1001 open:true）——闸①现读下无行 = fail-closed 全滤，既有用例会零取件
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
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

function opts(storage, over = {}) {
  return {
    store: createStore({ annotation: initialAnnotationState() }),
    storage,
    source: { readMedia: async (id) => btoa(`bytes:${id}`) },
    fetchImpl: mockFetch(() => jsonRes(contentOf())),
    now: () => FIXED_NOW,
    delay: async () => {},
    gate: makeGate(),
    ...over,
  };
}

test('断点续跑：6 done + 6 pending → 只处理 pending，总进度 12/12', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 12; i += 1) {
    await storage.putSticker(makeSticker(`m:${i}`, i <= 6 ? { status: 'done', annotationRev: 1 } : {}));
  }
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { fetchImpl }));
  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 6, '仅 6 条 pending 被处理');
  assert.equal((await storage.queryByStatus('done')).length, 12, '总进度 12/12');
});

test('队列清空：全部 done 后再 kick → stopped=empty、零请求', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { status: 'done', annotationRev: 1 }));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  for (let round = 0; round < 2; round += 1) {
    const result = await runAnnotation(opts(storage, { fetchImpl }));
    assert.equal(result.stopped, 'empty', `第 ${round + 1} 轮`);
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test('500 条 smoke：全部 done（墙钟宽界 <10000ms，实测打印不作硬断言）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 500; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const t0 = performance.now();
  const result = await runAnnotation(opts(storage, { fetchImpl }));
  const ms = performance.now() - t0;
  console.log(`    [smoke] 500 条标注调度耗时 = ${ms.toFixed(1)}ms（上限 10000ms）`);
  assert.equal(result.stopped, 'empty');
  assert.equal((await storage.queryByStatus('done')).length, 500);
  assert.ok(ms < 10000, `500 条调度应 <10000ms（smoke 宽界），实测 ${ms.toFixed(1)}ms`);
});

test('F6 清零规则：复用 done 落库 / 读取失败（非解析类）清零连败计数，不误熔断', async () => {
  const storage = await fresh();
  // m:99 为 m:3 的同 hash done donor（m:3 走复用）；m:6 读取失败——两个清零事件被解析败隔开，互不掩蔽
  await storage.putSticker(makeSticker('m:99', {
    status: 'done', hash: sha256Hex(new TextEncoder().encode('bytes:3')),
    promptVersion: ANNOTATE_PROMPT_VERSION,
    tags: ['借来的'], description: 'd', ocr: 'o', annotationRev: 1,
  }));
  for (let i = 1; i <= 9; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  // B77 双池：本剧本解析类共需 7 图 × 4 次 = 28 次外呼（7 首呼 + 21 重试）⇒ retry = max(8, ceil(0.2N)) ≥ 21 ⇒ 填充到 N=109（retry 22）
  for (let i = 10; i <= 110; i += 1) {
    if (i === 99) continue; // m:99 是上面那张 done donor，不得被填充行覆盖
    await storage.putSticker(makeSticker(`m:${i}`));
  }
  const source = {
    readMedia: async (id) => {
      if (id === 6) throw new Error('读取失败');
      return btoa(`bytes:${id}`);
    },
  };
  // m:1/m:2 解析连败(2) → m:3 复用清零 → m:4/m:5 解析连败(2) → m:6 读取失败清零 → m:7/m:8 解析连败(2) → m:9 第 3 败熔断
  const fetchImpl = mockFetch(() => jsonRes('不是 JSON'));
  const result = await runAnnotation(opts(storage, { source, fetchImpl, concurrency: 1 }));

  const rows = await storage.getAllStickers();
  const statusOf = (id) => rows.find((r) => r.id === id).status;
  assert.equal(statusOf('m:3'), 'done', 'm:3 走复用');
  assert.equal(statusOf('m:6'), 'failed', 'm:6 读取失败（图片读取失败）');
  assert.equal(statusOf('m:4'), 'failed', '复用清零后 m:4 为常规 failed（若未清零此处会熔断）');
  assert.equal(statusOf('m:7'), 'failed', '读取失败清零后 m:7 为常规 failed（若未清零此处会熔断）');
  assert.equal(statusOf('m:9'), 'pending', '真连败 3 图仍在第 3 条熔断');
  assert.equal(statusOf('m:8'), 'failed', '熔断前一条照常 failed');
  assert.equal(result.stopped, 'paused');
  assert.equal(result.reason, 'parse-storm');
});

test('批循环不悬挂：① 落库异常条目当轮不重取，下轮 kick 照常续跑', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2'));
  // m:1 的 running 写入抛错一次（模拟持久性写失败路径）；m:2 正常
  const origPut = storage.putSticker.bind(storage);
  let poisoned = false;
  storage.putSticker = async (rec) => {
    if (rec.id === 'm:1' && rec.status === 'running' && !poisoned) {
      poisoned = true;
      throw new Error('写入失败');
    }
    return origPut(rec);
  };

  const result = await runAnnotation(opts(storage));
  assert.equal(result.stopped, 'empty', '批循环终止不空转（不悬挂）');
  assert.equal((await storage.queryByStatus('pending')).length, 1, 'm:1 留 pending 待下轮');

  storage.putSticker = origPut;
  const second = await runAnnotation(opts(storage));
  assert.equal(second.stopped, 'empty');
  assert.equal((await storage.queryByStatus('done')).length, 2, '下轮 kick 续跑成功');
});

test('fixture readMedia：确定性假字节 + __FIXTURE_BYTE_MAP 调用时求值覆盖', async () => {
  const source = fixtureAlbumSource();
  const a1 = await source.readMedia(10001);
  const a2 = await source.readMedia(10001);
  assert.equal(a1, a2, '同 id 同字节（确定性）');
  assert.notEqual(await source.readMedia(10002), a1, '异 id 异字节（不误撞 hash）');

  globalThis.__FIXTURE_BYTE_MAP = { 10001: btoa('same-bytes'), 10002: btoa('same-bytes') };
  try {
    assert.equal(await source.readMedia(10001), btoa('same-bytes'), '钩子注入压过假字节（调用时求值）');
    assert.equal(await source.readMedia(10002), await source.readMedia(10001), '钩子可造同内容');
  } finally {
    delete globalThis.__FIXTURE_BYTE_MAP;
  }
  assert.equal(await source.readMedia(10001), a1, '钩子移除后回到确定性假字节');
});

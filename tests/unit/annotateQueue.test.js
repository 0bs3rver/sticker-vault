/**
 * 调度与断点续跑（AC-3 面）：并发/确定序/归位/failed 隔离/重试/重入/预检/进度回灌/网络暂停/删除竞态。
 * hash 去重消费在 sha256.test.js（AC-2 面）；§7 队列边界在 annotateResume.test.js（300 行拆分）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, retryFailed, initialAnnotationState } from '../../src/services/annotate.js';
import { createGate } from '../../src/services/annotateGate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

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

async function fresh(withVision = true) {
  const storage = await createStorage(new MemoryBackend());
  if (withVision) {
    await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  }
  // B18：补相册开行（1001 open:true）——闸①现读下无行 = fail-closed 全滤，既有用例会零取件
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

/** 可编程 fetch：handler({ body, n }) → 响应或 Promise；calls 记录请求 */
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

/** 请求体反查条目：image_url base64 = btoa(`bytes:${mediaStoreId}`) */
const mediaIdOf = (call) => Number(atob(call.body.messages[1].content[1].image_url.url.split(',')[1]).split(':')[1]);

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitUntil(cond, label = '条件') {
  for (let i = 0; i < 500; i += 1) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}

const byIdStatus = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id)?.status;

test('并发峰值 ≤2 且可达 2（deferred fetch 计数）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 4; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  let open = 0;
  let peak = 0;
  const held = [];
  const fetchImpl = () => new Promise((resolve) => {
    open += 1;
    peak = Math.max(peak, open);
    held.push(() => { open -= 1; resolve(jsonRes(contentOf())); });
  });
  // 缺省并发 64（B33）后，本用例显式传 2 保持「并发恰 2」断言口径
  const run = runAnnotation(opts(storage, { fetchImpl, concurrency: 2 }));
  await waitUntil(() => held.length === 2, '首轮两件在途');
  await tick();
  assert.equal(open, 2, '并发恰 2、不超');
  held.splice(0).forEach((release) => release());
  await waitUntil(() => held.length === 2, '次轮两件在途');
  await tick();
  held.splice(0).forEach((release) => release());
  assert.equal((await run).stopped, 'empty');
  assert.equal(peak, 2, '峰值可达 2');
  assert.equal((await storage.queryByStatus('done')).length, 4);
});

test('处理顺序 = dateAdded 升序（同毫秒 id 升序，请求体字节反查调用序）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { dateAdded: 100 }));
  await storage.putSticker(makeSticker('m:2', { dateAdded: 100 }));
  await storage.putSticker(makeSticker('m:3', { dateAdded: 200 }));
  await storage.putSticker(makeSticker('m:4', { dateAdded: 50 }));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  await runAnnotation(opts(storage, { fetchImpl }));
  assert.deepEqual(fetchImpl.calls.map(mediaIdOf), [4, 1, 2, 3]);
});

test('启动归位：running 残留 → 回 pending 后被标 done（无卡队）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { status: 'running' }));
  await storage.putSticker(makeSticker('m:2', { status: 'running' }));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { fetchImpl }));
  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 2, '残留两件都被处理');
  assert.equal((await storage.queryByStatus('done')).length, 2);
});

test('补跑触发：预置 failed 首轮不动、队列跑完自动翻一轮被标成功（B8 1.5）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { status: 'failed', lastError: '旧诊断' }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  await runAnnotation(opts(storage, { fetchImpl }));
  assert.equal(fetchImpl.calls.length, 2, '首轮 m:2 一次 + 补跑轮 m:1 一次');
  assert.deepEqual(fetchImpl.calls.map(mediaIdOf), [2, 1], '首轮只取 pending；补跑轮才翻预置 failed');
  const row = (await storage.getAllStickers()).find((s) => s.id === 'm:1');
  assert.equal(row.status, 'done', '预置 failed 经补跑轮自动重标成功（无需手动点重试）');
  assert.equal(row.lastError, null, '成功落库清 lastError');
});

test('补跑一轮即止（恒死不循环）：二轮再败回 failed 不三轮不空转；autoRepaired 是 run 作用域', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { status: 'failed', lastError: '旧诊断' }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => ({ ok: false, status: 400, json: async () => ({}) }));
  const result = await runAnnotation(opts(storage, { fetchImpl, concurrency: 1 }));

  assert.equal(result.stopped, 'empty');
  assert.deepEqual(fetchImpl.calls.map(mediaIdOf), [2, 1, 2], '首轮 m:2 → 补跑轮 m:1、m:2（恒死二轮即止）');
  const rows = await storage.getAllStickers();
  assert.equal(rows.find((r) => r.id === 'm:1').status, 'failed', '恒死条目二轮再败回 failed');
  assert.equal(rows.find((r) => r.id === 'm:2').status, 'failed');
  assert.equal((await storage.queryByStatus('pending')).length, 0, '不空转（无残留 pending）');

  const second = await runAnnotation(opts(storage, { fetchImpl, concurrency: 1 }));
  assert.equal(second.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 5, 'autoRepaired 每 run 至多一次：新一轮 run 各再补一轮（+2）');
});

test('暂停不触发补跑：paused 中断时 failed 保持不动（补跑只在 drain 自然跑完后）', async () => {
  const storage = await fresh();
  for (const id of ['m:1', 'm:2', 'm:3']) await storage.putSticker(makeSticker(id));
  // m:1 内容拒 → failed；m:2/m:3 网络类（B34：连败 5 次才熔断 ⇒ 两张图的全链推进到边界口径暂停）
  const fetchImpl = mockFetch(({ body }) => (mediaIdOf({ body }) === 1
    ? { ok: false, status: 400, json: async () => ({}) }
    : Promise.reject(new TypeError('断网'))));
  const result = await runAnnotation(opts(storage, { fetchImpl, concurrency: 1 }));

  assert.equal(result.stopped, 'paused', 'B34：网络类经「熔断—冷却—半开」顶格后走边界口径暂停');
  assert.equal(result.reason, 'network');
  assert.equal(fetchImpl.calls.length, 9, 'm:1 拒收 1 次 + m:2/m:3 各 4 次网络类尝试；failed 未被翻回补跑');
  assert.equal((await byIdStatus(storage, 'm:1')), 'failed', 'paused 不触发补跑，failed 保持');
  assert.equal((await byIdStatus(storage, 'm:2')), 'pending', '网络类回 pending 等 kick');
  assert.equal((await byIdStatus(storage, 'm:3')), 'pending', '网络类回 pending 等 kick');
});

test('retryFailed：全部 failed 转 pending 后被标成功，返回转 pending 条数', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 3; i += 1) {
    await storage.putSticker(makeSticker(`m:${i}`, { status: 'failed', lastError: 'x' }));
  }
  const o = opts(storage, { fetchImpl: mockFetch(() => jsonRes(contentOf())) });
  assert.equal(await retryFailed(o), 3);
  assert.equal((await storage.queryByStatus('done')).length, 3);
  for (const row of await storage.getAllStickers()) assert.equal(row.lastError, null, '成功落库清 lastError');
});

test('单图失败不阻塞批次（1 失败 + 11 成功跑到 empty）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 12; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const fetchImpl = mockFetch(({ body }) => (mediaIdOf({ body }) === 1 ? jsonRes('坏内容') : jsonRes(contentOf())));
  const result = await runAnnotation(opts(storage, { fetchImpl }));
  assert.equal(result.stopped, 'empty');
  assert.equal((await storage.queryByStatus('done')).length, 11);
  assert.equal((await storage.queryByStatus('failed')).length, 1);
});

test('重入返回 null（并发第二次调用空转）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  let release;
  const fetchImpl = () => new Promise((resolve) => { release = () => resolve(jsonRes(contentOf())); });
  const run = runAnnotation(opts(storage, { fetchImpl }));
  await waitUntil(() => release, '首件在途');
  assert.equal(await runAnnotation(opts(storage, { fetchImpl })), null, '已有 run 在途 → null');
  release();
  assert.equal((await run).stopped, 'empty');
});

test('预检三分支：无 storage / 缺 vision 配置 / 缺 readMedia → blocked 零 fetch 零 failed 写入', async () => {
  const cases = [
    ['无 storage', opts(null, { storage: null, fetchImpl: mockFetch(() => { throw new Error('不应外呼'); }) }), 'storage'],
    ['缺 vision 配置', opts(await fresh(false), { fetchImpl: mockFetch(() => { throw new Error('不应外呼'); }) }), 'vision-config'],
    ['缺 readMedia', opts(await fresh(), { source: {}, fetchImpl: mockFetch(() => { throw new Error('不应外呼'); }) }), 'readMedia'],
  ];
  for (const [name, o, reason] of cases) {
    await o.storage?.putSticker(makeSticker('m:1'));
    const result = await runAnnotation(o);
    assert.equal(result.stopped, 'blocked', name);
    assert.equal(result.reason, reason, name);
    assert.equal(result.processed, 0, name);
    assert.equal(o.fetchImpl.calls.length, 0, `${name} 零外呼`);
    assert.equal((await o.storage?.queryByStatus('failed') ?? []).length, 0, `${name} 零 failed 写入`);
    assert.equal(o.store.getState().annotation.state, 'error', name);
    assert.equal(o.store.getState().annotation.reason, reason, name);
  }
});

test('进度计数回灌：total/done/failed/queued/active 与库四态一致；state 迁移 running → idle', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 12; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const store = createStore({ annotation: initialAnnotationState() });
  const states = [];
  store.subscribe((s) => states.push(s.annotation.state));
  const fetchImpl = mockFetch(({ body }) => (mediaIdOf({ body }) === 1 ? jsonRes('坏内容') : jsonRes(contentOf())));
  await runAnnotation({ ...opts(storage, { fetchImpl }), store });

  const a = store.getState().annotation;
  const [pending, active, done, failed] = await Promise.all([
    storage.queryByStatus('pending'), storage.queryByStatus('running'),
    storage.queryByStatus('done'), storage.queryByStatus('failed'),
  ]);
  assert.equal(a.total, pending.length + active.length + done.length + failed.length);
  assert.equal(a.done, done.length);
  assert.equal(a.failed, failed.length);
  assert.equal(a.queued, pending.length);
  assert.equal(a.active, active.length);
  assert.ok(states.includes('running') && states[states.length - 1] === 'idle', `状态迁移 running → idle，实测 ${states}`);
});

test('网络暂停 → 再 kick 续跑至清空（不计失败 · B34 熔断冷却口径）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 4; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const store = createStore({ annotation: initialAnnotationState() });
  const states = [];
  store.subscribe((s) => states.push(s.annotation.state));

  // 并发 1 保序：m:1 四链耗尽（failStreak 4）→ m:2 第 1 次达 5 连败开冷却，其后 3 轮半开探测全败 ⇒ 边界口径暂停
  const paused = await runAnnotation({ ...opts(storage, { fetchImpl: mockFetch(() => Promise.reject(new TypeError('断网'))), concurrency: 1 }), store });
  assert.equal(paused.stopped, 'paused');
  assert.equal(paused.reason, 'network');
  assert.equal((await storage.queryByStatus('pending')).length, 4, '条目排队等网');
  assert.equal((await storage.queryByStatus('failed')).length, 0, '失败数不增加');
  assert.ok(states.includes('running') && states.includes('paused'), `running → paused，实测 ${states}`);

  const resumed = await runAnnotation({ ...opts(storage, { fetchImpl: mockFetch(() => jsonRes(contentOf())), concurrency: 1 }), store });
  assert.equal(resumed.stopped, 'empty');
  assert.equal((await storage.queryByStatus('done')).length, 4);
});

test('删除竞态（F3）：在途时 removeSticker → 终态落库放弃、记录保持删除不复活', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  let releaseBytes;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const source = {
    readMedia: () => {
      markStarted();
      return new Promise((resolve) => { releaseBytes = resolve; });
    },
  };
  const run = runAnnotation(opts(storage, { source }));
  await started;
  await storage.removeSticker('m:1');
  releaseBytes(btoa('bytes:1'));
  assert.equal((await run).stopped, 'empty');
  assert.equal((await storage.getAllStickers()).length, 0, '记录消失不复活');
});

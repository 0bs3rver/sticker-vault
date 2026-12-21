import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isHidden, whenVisible, subscribeVisibility, setHidden, visibleAnnotation, mountVisibilityPause,
} from '../../src/services/annotateVisibility.js';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { createGate } from '../../src/services/annotateGate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

/**
 * B40 笔① 可见性闸门单测（设计档 docs/design/v1-annotate-visibility-design.md §6 AC-I1/I2/I4/I5）。
 * 本模块是会话级单例（模块加载期零 `document` 触碰 ⇒ node 下安全），故每个用例先 `setHidden(false)` 归位，
 * 避免跨用例的会话态残留；`setHidden` 是唯一对外写入面（安装器事件处理器与自动化测试共用）。
 */
const FIXED_NOW = 1_727_400_000_000;
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** 条件轮询（零固定墙钟：谓词为真即返回） */
async function waitFor(fn, ms = 2000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor 超时');
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

/** 假时钟闸门（不跨用例污染 · 与 annotate.test.js 同形） */
function makeGate(over = {}) {
  let clock = FIXED_NOW;
  return createGate({
    now: () => clock,
    delay: async (ms) => { clock += ms; await tick(); },
    rand: () => 0,
    ...over,
  });
}

/** 17 字段记录（B1 §1.2 形状） */
function makeSticker(i, over = {}) {
  return {
    schemaVersion: 1,
    id: `m:${i}`,
    ref: { albumId: '1001', mediaStoreId: i, relativePath: `p/${i}.png`, displayName: `${i}.png` },
    hash: null,
    mimeType: 'image/png',
    sizeBytes: 100,
    dateAdded: 1_727_000_000_000 + i,
    tags: [],
    description: '',
    ocr: '',
    vector: null,
    vectorDim: 1024,
    embeddingVersion: null,
    status: 'pending',
    lastError: null,
    annotationRev: 0,
    updatedAt: FIXED_NOW,
    ...over,
  };
}

/** 开相册 + vision 配置的存储（闸①/闸②现读下无行 = fail-closed 全滤） */
async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

/** 可编程 fetch（记录每次请求体） */
function mockFetch(handler) {
  const calls = [];
  const fn = (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return Promise.resolve(handler({ url, init, n: calls.length }));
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

test('B40 AC-I1 闸门纯逻辑：挂起/放行/幂等 + visibleAnnotation 映射', async () => {
  setHidden(false);
  assert.equal(isHidden(), false, '初值/归位 = 可见');

  setHidden(true);
  assert.equal(isHidden(), true);
  let s1 = false;
  let s2 = false;
  const p1 = whenVisible().then(() => { s1 = true; });
  const p2 = whenVisible().then(() => { s2 = true; });
  await tick();
  assert.equal(s1, false, '隐藏期间第一个等待者未落定');
  assert.equal(s2, false, '隐藏期间第二个等待者未落定');

  const hits = [];
  const off = subscribeVisibility((h) => hits.push(h));
  setHidden(false);
  await Promise.all([p1, p2]);
  assert.equal(s1, true, '可见后第一个等待者兑现');
  assert.equal(s2, true, '可见后第二个等待者兑现');
  assert.equal(isHidden(), false);
  assert.deepEqual(hits, [false], '订阅收到一次可见通知');
  setHidden(false);
  assert.deepEqual(hits, [false], '幂等：重复 setHidden(false) 不重复通知');
  off();

  setHidden(true);
  assert.deepEqual(visibleAnnotation({ phase: 'running', reason: null, error: null }), { state: 'paused', reason: 'hidden', error: null }, 'hidden ∧ running ⇒ paused(hidden)');
  assert.deepEqual(visibleAnnotation({ phase: 'idle', reason: null, error: null }), { state: 'idle', reason: null, error: null }, '非 running 逐字透传');
  assert.deepEqual(visibleAnnotation({ phase: 'paused', reason: 'network', error: null }), { state: 'paused', reason: 'network', error: null }, 'paused(network) 不被 hidden 覆盖');
  assert.deepEqual(visibleAnnotation({ phase: 'error', reason: 'storage', error: null }), { state: 'error', reason: 'storage', error: null }, 'error 逐字透传');
  setHidden(false);
  assert.deepEqual(visibleAnnotation({ phase: 'running', reason: null, error: null }), { state: 'running', reason: null, error: null }, '可见下逐字透传');
});

test('B40 AC-I2 停车 = 不可见期间零外呼（受控条件）· 可见后同一 run 跑完', async () => {
  setHidden(false);
  const storage = await fresh();
  const N = 5;
  for (let i = 1; i <= N; i += 1) await storage.putSticker(makeSticker(i));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const o = opts(storage, { fetchImpl, concurrency: 1 });

  setHidden(true);
  let settled = false;
  const run = runAnnotation(o).then((r) => { settled = true; return r; });
  await tick();
  await tick();
  assert.equal(fetchImpl.calls.length, 0, '不可见期间零外呼');
  assert.equal(settled, false, 'run 停在取件前（未落定）');
  assert.equal((await storage.queryByStatus('pending')).length, N, '库内 pending 不变');

  setHidden(false);
  const result = await run;
  assert.equal(settled, true, '可见后 run 落定');
  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, N, '每张恰一次外呼');
  assert.equal((await storage.queryByStatus('done')).length, N, '续跑至全部 done');
});

test('B40 AC-I4 发布态与同一轮续跑：hidden ⇒ paused(hidden)；可见后同一 run 跑完（run 入口仅 1 次）', async () => {
  setHidden(false);
  const storage = await fresh();
  const N = 4;
  for (let i = 1; i <= N; i += 1) await storage.putSticker(makeSticker(i));
  let open;
  const hold = new Promise((resolve) => { open = resolve; });
  const fetchImpl = mockFetch(async () => { await hold; return jsonRes(contentOf()); });
  const gate = makeGate();
  let runs = 0;
  const beginRun = gate.beginRun;
  gate.beginRun = (...args) => { runs += 1; return beginRun(...args); };
  const o = opts(storage, { fetchImpl, gate, concurrency: 1 });
  const p = runAnnotation(o);

  await waitFor(() => o.store.getState().annotation.state === 'running' && fetchImpl.calls.length === 1);
  setHidden(true);
  await waitFor(() => o.store.getState().annotation.state === 'paused');
  const snap = o.store.getState().annotation;
  assert.equal(snap.state, 'paused', 'hidden ⇒ store 快照 paused');
  assert.equal(snap.reason, 'hidden', 'reason = hidden');
  assert.equal(snap.error, null);

  setHidden(false);
  await waitFor(() => o.store.getState().annotation.state === 'running');
  open();
  const result = await p;
  assert.equal(runs, 1, 'run 入口仅进入 1 次（无第二轮跑批 = 不重复计费）');
  assert.equal(result.processed, N, 'processed 覆盖全部条目');
  assert.equal((await storage.queryByStatus('done')).length, N, '同一 run 续跑至 done === N');
});

test('B40 AC-I5 Wake Lock 边界（注入假 nav）：仅「可见 ∧ 跑批中」持锁 · 缺失/被拒静默降级', async () => {
  setHidden(false);
  const requested = [];
  const released = [];
  const nav = { wakeLock: { request: async (type) => { requested.push(type); return { release: () => released.push(1) }; } } };
  const doc = { hidden: false, addEventListener: () => {} };
  const store = createStore({ annotation: { state: 'idle' } });

  mountVisibilityPause({ store, doc, nav });
  store.setState({ annotation: { state: 'running' } });
  await tick();
  assert.deepEqual(requested, ['screen'], '跑批中且可见 ⇒ 申请 1 次');
  store.setState({ annotation: { state: 'running' } });
  await tick();
  assert.equal(requested.length, 1, '重复置 running 不重复申请');

  setHidden(true);
  assert.equal(released.length, 1, 'hidden ⇒ release');

  setHidden(false);
  await tick();
  assert.equal(requested.length, 2, '回可见再跑批 ⇒ 重新申请（hidden 时锁被系统自动回收）');

  store.setState({ annotation: { state: 'idle' } });
  assert.equal(released.length, 2, 'run 结束 ⇒ release');

  let threw = false;
  try { // nav = {} ⇒ 无 wakeLock ⇒ 零抛错（静默降级）
    mountVisibilityPause({
      store: createStore({ annotation: { state: 'running' } }),
      doc: { hidden: false, addEventListener: () => {} },
      nav: {},
    });
  } catch { threw = true; }
  assert.equal(threw, false, 'API 缺失 ⇒ 静默降级');

  let threw2 = false;
  try { // request 被拒 ⇒ 静默降级（零抛错）
    mountVisibilityPause({
      store: createStore({ annotation: { state: 'running' } }),
      doc: { hidden: false, addEventListener: () => {} },
      nav: { wakeLock: { request: async () => { throw new DOMException('denied', 'NotAllowedError'); } } },
    });
    await tick();
  } catch { threw2 = true; }
  assert.equal(threw2, false, '被拒 ⇒ 静默降级');
});

test('B40 AC-I5 竞态：申请期间进入 hidden ⇒ 兑现即释放、回可见后重新申请（不留「已被系统回收的锁」）', async () => {
  setHidden(false);
  const requested = [];
  const released = [];
  let resolveReq;
  const nav = { wakeLock: { request: (type) => { requested.push(type); return new Promise((res) => { resolveReq = res; }); } } };
  const store = createStore({ annotation: { state: 'idle' } });
  mountVisibilityPause({ store, doc: { hidden: false, addEventListener: () => {} }, nav });

  store.setState({ annotation: { state: 'running' } }); // 申请在途（未兑现）
  assert.equal(requested.length, 1);
  setHidden(true); // 申请尚未兑现时进入 hidden
  assert.equal(released.length, 0, 'sentinel 未到手，暂无释放对象');

  resolveReq({ release: () => released.push(1) }); // 请求此刻才兑现（系统已因 hidden 回收该锁）
  await tick();
  assert.equal(released.length, 1, '兑现即释放（不留已回收的锁）');

  setHidden(false);
  assert.equal(requested.length, 2, '回可见后重新申请（保险不因该竞态失效）');
});

test('B40 AC-I5 竞态二：hidden → 回可见后请求才兑现 ⇒ 弃用旧哨兵并重新申请', async () => {
  setHidden(false);
  const requested = [];
  const released = [];
  let resolveReq;
  const nav = { wakeLock: { request: (type) => { requested.push(type); return new Promise((res) => { resolveReq = res; }); } } };
  const store = createStore({ annotation: { state: 'idle' } });
  mountVisibilityPause({ store, doc: { hidden: false, addEventListener: () => {} }, nav });

  store.setState({ annotation: { state: 'running' } }); // 申请在途（未兑现）
  assert.equal(requested.length, 1);
  setHidden(true);
  setHidden(false); // 申请兑现前已回到可见（该哨兵已被系统回收）
  resolveReq({ release: () => released.push(1) });
  await tick();
  assert.equal(released.length, 1, '旧哨兵被弃用释放');
  assert.equal(requested.length, 2, '回可见后重新申请（保险不因该竞态失效）');
});

/**
 * B30 工作池语义与 timing 六段（AC-2 面）：滑动窗并发峰值 / 队头阻塞消除 / 确定序 / 同 hash 在途合并 /
 * 补跑一轮 / 重入 / 预检 blocked / 进度回灌 / worker 异常吸收 / 取消相册取件行为 + opts.timing 只读六段打点。
 * 池实现 = src/services/annotatePool.js；调度入口 = runAnnotation（annotate.js 接 drainPool）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { queueOrder } from '../../src/services/annotatePool.js';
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
    hash: null, mimeType: 'image/png', sizeBytes: 100, dateAdded: 1_727_000_000_000 + n,
    tags: [], description: '', ocr: '', vector: null, vectorDim: 1024, embeddingVersion: null,
    status: 'pending', lastError: null, annotationRev: 0, updatedAt: FIXED_NOW, ...over,
  };
}

async function fresh(withVision = true) {
  const storage = await createStorage(new MemoryBackend());
  if (withVision) await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

/** 可编程 fetch：handler({url,init,body,n}) → 响应或 Promise；calls 记录请求体 */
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
const mediaIdOfInit = (init) => Number(atob(JSON.parse(init.body).messages[1].content[1].image_url.url.split(',')[1]).split(':')[1]);

function opts(storage, over = {}) {
  return {
    store: createStore({ annotation: initialAnnotationState() }), storage,
    source: { readMedia: async (id) => btoa(`bytes:${id}`) },
    fetchImpl: mockFetch(() => jsonRes(contentOf())), now: () => FIXED_NOW, delay: async () => {},
    gate: makeGate(),
    ...over,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitUntil(cond, label) {
  for (let i = 0; i < 500; i += 1) { if (cond()) return; await tick(); }
  throw new Error(`等待超时：${label}`);
}
const byIdStatus = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id)?.status;

// ── 池语义（方向 ④：滑动窗工作池）──────────────────────────────────────

test('queueOrder：dateAdded 升序、同毫秒 id 升序（池导出 helper）', () => {
  const rows = [{ id: 'b', dateAdded: 100 }, { id: 'a', dateAdded: 100 }, { id: 'z', dateAdded: 50 }, { id: 'c', dateAdded: 200 }];
  assert.deepEqual(rows.slice().sort(queueOrder).map((r) => r.id), ['z', 'a', 'b', 'c']);
});

test('并发峰值 = N 且可达 N（显式 concurrency: 3，deferred fetch 计数）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 7; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  let open = 0; let peak = 0; const held = [];
  const fetchImpl = () => new Promise((resolve) => {
    open += 1; peak = Math.max(peak, open);
    held.push(() => { open -= 1; resolve(jsonRes(contentOf())); });
  });
  let done = false;
  const run = runAnnotation(opts(storage, { fetchImpl, concurrency: 3 })).then((r) => { done = true; return r; });
  await waitUntil(() => held.length === 3, '前 3 件在途');
  assert.equal(open, 3, '并发恰 3、不超');
  await waitUntil(() => { held.splice(0).forEach((release) => release()); return done; }, '池 drain 完成（有界等待，死锁即失败）');
  assert.equal((await run).stopped, 'empty');
  assert.equal(peak, 3, '峰值可达 3');
  assert.equal(open, 0, '收尾全部释放（无悬挂在途）');
  assert.equal((await storage.queryByStatus('done')).length, 7);
});

test('队头阻塞消除：慢件挂起不释放时，第 3 件已进入在途（旧分轮批取不会）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 3; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const seen = [];
  let slowRelease;
  const fetchImpl = (url, init) => {
    const id = mediaIdOfInit(init);
    seen.push(id);
    if (id === 1) return new Promise((resolve) => { slowRelease = () => resolve(jsonRes(contentOf())); });
    return Promise.resolve(jsonRes(contentOf()));
  };
  const run = runAnnotation(opts(storage, { fetchImpl, concurrency: 2 }));
  await waitUntil(() => seen.length === 3, '慢件未释放时第 3 件已发车');
  assert.deepEqual(seen, [1, 2, 3], 'm:1 在途 → m:2 完成后立即取 m:3（快件槽位不空转）');
  slowRelease();
  assert.equal((await run).stopped, 'empty');
  assert.equal((await storage.queryByStatus('done')).length, 3);
});

test('确定序：取件序 = dateAdded 升序（同毫秒 id 升序，串行观测）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { dateAdded: 100 }));
  await storage.putSticker(makeSticker('m:2', { dateAdded: 100 }));
  await storage.putSticker(makeSticker('m:3', { dateAdded: 200 }));
  await storage.putSticker(makeSticker('m:4', { dateAdded: 50 }));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  await runAnnotation(opts(storage, { fetchImpl, concurrency: 1 }));
  assert.deepEqual(fetchImpl.calls.map(mediaIdOf), [4, 1, 2, 3]);
});

test('同 hash 在途合并：同字节两件 → fetch 恰 1 次（后到者等先到者 done 后复用）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2'));
  const source = { readMedia: async () => btoa('same-bytes') };
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { source, fetchImpl, concurrency: 2 }));
  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 1, '同 hash 在途合并 → 恰 1 次外呼');
  assert.equal(result.reused, 1, '后到者复用 donor（零付费）');
  assert.equal((await storage.queryByStatus('done')).length, 2);
});

test('补跑一轮语义不变：预置 failed 首轮不动、drain 跑完自动翻一轮成功', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { status: 'failed', lastError: '旧诊断' }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { fetchImpl, concurrency: 2 }));
  assert.equal(result.stopped, 'empty');
  assert.deepEqual(fetchImpl.calls.map(mediaIdOf), [2, 1], '首轮只取 pending；补跑轮才翻预置 failed');
  assert.equal(await byIdStatus(storage, 'm:1'), 'done');
});

test('重入返回 null（并发第二次调用空转）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  let release;
  const fetchImpl = () => new Promise((resolve) => { release = () => resolve(jsonRes(contentOf())); });
  const run = runAnnotation(opts(storage, { fetchImpl, concurrency: 2 }));
  await waitUntil(() => release, '首件在途');
  assert.equal(await runAnnotation(opts(storage, { fetchImpl, concurrency: 2 })), null, '已有 run 在途 → null');
  release();
  assert.equal((await run).stopped, 'empty');
});

test('预检未过（缺 vision 配置）→ blocked、零外呼零 failed 写入', async () => {
  const storage = await fresh(false);
  await storage.putSticker(makeSticker('m:1'));
  const fetchImpl = mockFetch(() => { throw new Error('不应外呼'); });
  const result = await runAnnotation(opts(storage, { fetchImpl }));
  assert.equal(result.stopped, 'blocked');
  assert.equal(result.reason, 'vision-config');
  assert.equal(fetchImpl.calls.length, 0, '零外呼');
  assert.equal((await storage.queryByStatus('failed')).length, 0, '零 failed 写入');
});

test('进度回灌：完成即四态计数与库一致（state running → idle）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 8; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const store = createStore({ annotation: initialAnnotationState() });
  const states = [];
  store.subscribe((s) => states.push(s.annotation.state));
  await runAnnotation({ ...opts(storage), store });
  const a = store.getState().annotation;
  const [pending, active, done, failed] = await Promise.all([
    storage.queryByStatus('pending'), storage.queryByStatus('running'), storage.queryByStatus('done'), storage.queryByStatus('failed'),
  ]);
  assert.equal(a.total, pending.length + active.length + done.length + failed.length);
  assert.equal(a.done, done.length);
  assert.equal(a.queued, pending.length);
  assert.equal(a.failed, failed.length);
  assert.ok(states.includes('running') && states[states.length - 1] === 'idle', `状态迁移 running → idle，实测 ${states}`);
});

test('worker 异常吸收：单图落库抛错 → run 走终态非 error、其余 done、该件残留 running（下次 kick 归位）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 3; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const origPut = storage.putSticker.bind(storage);
  let poisoned = false;
  storage.putSticker = async (rec) => {
    if (rec.id === 'm:1' && rec.status === 'done' && !poisoned) { poisoned = true; throw new Error('落库失败'); }
    return origPut(rec);
  };
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { fetchImpl, concurrency: 3 }));
  assert.equal(result.stopped, 'empty', 'drain 不 reject → 终态 empty（非 error）');
  assert.equal(await byIdStatus(storage, 'm:2'), 'done', '其余 worker 继续取件跑完');
  assert.equal(await byIdStatus(storage, 'm:3'), 'done');
  assert.equal(await byIdStatus(storage, 'm:1'), 'running', '抛错件残留 running（未落 done）');
  storage.putSticker = origPut; // 解除毒化 → 下次 kick 归位续跑
  assert.equal((await runAnnotation(opts(storage, { fetchImpl }))).stopped, 'empty');
  assert.equal(await byIdStatus(storage, 'm:1'), 'done', '下次 kick 归位 running→pending 后标完');
});

test('取消相册发生于 drain 中：闸②拦未发车图 → 写回 pending、零新增 fetch', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  // 取消落点：readMedia 阶段写穿 open:false（取件之后、fetch 之前）
  const source = { readMedia: async (id) => { await storage.putAlbums([{ albumId: '1001', open: false }]); return btoa(`bytes:${id}`); } };
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { source, fetchImpl }));
  assert.equal(result.stopped, 'empty', 'album-closed 只拦本图，不暂停不报错');
  assert.equal(fetchImpl.calls.length, 0, '闸②复验关闭 → 零新增 fetch');
  assert.equal(await byIdStatus(storage, 'm:1'), 'pending', '未发车图写回 pending（不 failed 不留 running）');
});

// ── timing 六段只读打点（方向 ②/③：D6）────────────────────────────────

test('timing：成功路径必出 read/hash/request/parse/write，transcode 命中另出，ms 整数', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const heic = btoa('\x00\x00\x00\x08ftypheicXXXX-payload'); // 非白名单 → 命中转码
  const source = { readMedia: async () => heic, transcodeImage: async () => btoa('\xff\xd8\xff\xe0jpeg') };
  const events = [];
  let clock = 0;
  const result = await runAnnotation(opts(storage, {
    source, fetchImpl: mockFetch(() => jsonRes(contentOf())), now: () => (clock += 5), timing: (e) => events.push(e),
  }));
  assert.equal(result.stopped, 'empty');
  const stages = events.map((e) => e.stage);
  for (const s of ['read', 'hash', 'transcode', 'request', 'parse', 'write']) assert.ok(stages.includes(s), `缺段 ${s}，实测 ${stages}`);
  assert.ok(events.every((e) => Number.isInteger(e.ms)), `ms 均为整数，实测 ${JSON.stringify(events)}`);
});

test('timing 累计：网络类重试成功 → request 恰一条、ms 跨尝试累计', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  let n = 0;
  const fetchImpl = () => ((n += 1) < 3 ? Promise.reject(new TypeError('断网')) : Promise.resolve(jsonRes(contentOf())));
  const events = [];
  let clock = 0;
  await runAnnotation(opts(storage, { fetchImpl, now: () => (clock += 5), timing: (e) => events.push(e) }));
  const req = events.filter((e) => e.stage === 'request');
  assert.equal(req.length, 1, 'request 恰一条（跨重试累计，非每尝试一条）');
  assert.ok(req[0].ms > 5, `累计 ms 大于单次往返，实测 ${req[0].ms}`);
});
test('timing 失败路径（读取抛错）：只出 read 段（补跑轮再读 → 仍是 read，无其余段）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const source = { readMedia: async () => { throw new Error('读取失败'); } };
  const events = [];
  await runAnnotation(opts(storage, { source, timing: (e) => events.push(e) }));
  assert.ok(events.length >= 1, '至少出一次 read');
  assert.deepEqual([...new Set(events.map((e) => e.stage))], ['read'], '读取抛错只出 read 段（无 hash/request/parse/write）');
});

test('timing 缺省关闭 + 缺省并发：不传 timing/concurrency → 不抛错、在途峰值 = 64', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 80; i += 1) await storage.putSticker(makeSticker(`m:${i}`)); // 语料 80 > 缺省 64 ⇒ 峰值断言同时钉住上下界
  let open = 0; let peak = 0; const held = [];
  const fetchImpl = () => new Promise((resolve) => { // 挂起 fetch：峰值不依赖 microtask/timer 次序
    open += 1; peak = Math.max(peak, open);
    held.push(() => { open -= 1; resolve(jsonRes(contentOf())); });
  });
  let done = false;
  const run = runAnnotation(opts(storage, { fetchImpl })).then((r) => { done = true; return r; }); // 不传 concurrency / timing
  await waitUntil(() => held.length === 64, '前 64 件在途');
  assert.equal(open, 64, '缺省并发常量 = 64 生效（在途恰 64、不超；语料 80 > 64 故为真上界）');
  await waitUntil(() => { held.splice(0).forEach((release) => release()); return done; }, '池 drain 完成（有界等待，死锁即失败）');
  assert.equal((await run).stopped, 'empty');
  assert.equal(peak, 64, '峰值可达 64');
  assert.equal(open, 0, '收尾全部释放（无悬挂在途）');
  assert.equal((await storage.queryByStatus('done')).length, 80);
});

test('慢件超时兜底：1 件 fetch 悬挂 + 注入短 timeoutMs → 该件回 pending、其余槽位全程不空转（B34 不直接 paused）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = (url, init) => {
    if (mediaIdOfInit(init) === 1) {
      return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError'))));
    }
    return Promise.resolve(jsonRes(contentOf()));
  };
  const result = await runAnnotation(opts(storage, { fetchImpl, timeoutMs: 50, concurrency: 2 }));
  assert.equal(result.stopped, 'empty', 'B34：单图网络类耗尽不再直接 paused（改由闸门边界口径 · §2.5）');
  assert.equal(await byIdStatus(storage, 'm:2'), 'done', '慢件在途时快件照常完成（不空转）');
  assert.equal(await byIdStatus(storage, 'm:1'), 'pending', '超时件回 pending 不计失败');
});

/**
 * B34 共享准入闸门用例（AC-I1~AC-I8 的确定性故障注入剧本）：闸门落点 / 主判据两档 / 分级与 Retry-After /
 * 连败即冷却 / 冷却自续 / 单图驻留上限 / 降档与健康窗口 / 半开 1 探测 + 会话级 + 自锁守卫。
 * 剧本全部经注入 `fetchImpl` / 假时钟（`now`+`delay`）/ `rand` 驱动 —— 零真实等待、读数确定。
 * 闸门实例口径（设计 §6 轮首）：除 AC-I8② 用 `getSessionGate()`，其余一律用新 `createGate()`（不跨用例污染）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { createGate, getSessionGate } from '../../src/services/annotateGate.js';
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
    status: 'pending', lastError: null, annotationRev: 0, updatedAt: FIXED_NOW, ...over,
  };
}

async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });
const httpRes = (status, headers = null) => ({ ok: false, status, headers, json: async () => ({}) });

/** 可编程 fetch：handler({ url, init, body, n }) → 响应或 Promise；calls 记录每次请求 */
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

/**
 * 确定性闸门：假时钟（`delay` 推进 `clock.t` ⇒ 冷却零耗时；每步让出一次宏任务防微任务饿死）+
 * `rand() = 0`（退避读数恰为基数）。
 */
function fakeGate(over = {}) {
  const clock = { t: FIXED_NOW };
  const gate = createGate({
    now: () => clock.t,
    delay: async (ms) => { clock.t += ms; await new Promise((resolve) => { setTimeout(resolve, 0); }); },
    rand: () => 0,
    ...over,
  });
  return { gate, clock };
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitUntil(cond, label) {
  for (let i = 0; i < 2000; i += 1) { if (cond()) return; await tick(); }
  throw new Error(`等待超时：${label}`);
}
const countBy = async (storage, status) => (await storage.queryByStatus(status)).length;

// ── AC-I1 闸门落点与「只改一处」──────────────────────────────────────────

test('AC-I1 闸门 API 与两处接入点在位（读渠前一道 + 出境前一道）', () => {
  const gate = readFileSync('src/services/annotateGate.js', 'utf8');
  for (const m of ['admitItem', 'admitEgress', 'settleEgress', 'beginRun', 'trip(']) {
    assert.ok(gate.includes(m), `闸门缺 ${m}`);
  }
  assert.match(readFileSync('src/services/annotatePool.js', 'utf8'), /ctx\.gate\.admitItem\(/, '池未接闸门（读图前）');
  assert.match(readFileSync('src/services/annotateItem.js', 'utf8'), /ctx\.gate\.admitEgress\(/, '出境未接闸门');
});

// ── AC-I2 主判据（两档）────────────────────────────────────────────────

test('AC-I2 档 A 健康/轻降级：首轮 9 次 429（奇数位 3…19）⇒ calls = 59 · 全 done · failed 0 · 非 paused', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 50; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  const failAt = new Set([3, 5, 7, 9, 11, 13, 15, 17, 19]); // 首轮奇数位 · 彼此不相邻
  const o = opts(storage, { gate, fetchImpl: mockFetch(({ n }) => (failAt.has(n) ? httpRes(429) : jsonRes(contentOf()))) });
  const result = await runAnnotation(o);
  const a = o.store.getState().annotation;

  assert.equal(result.stopped, 'empty', '队列终态非 paused');
  assert.equal(o.fetchImpl.calls.length, 59, '确定性读数：50 首试 + 9 次重试');
  assert.ok(o.fetchImpl.calls.length >= Math.ceil(0.9 * 50) && o.fetchImpl.calls.length <= Math.ceil(1.2 * 50), '双侧 [45, 60]');
  assert.equal(a.done, 50, '终态完成数 = 待标张数');
  assert.equal(a.queued, 0);
  assert.equal(a.failed, 0, '失败 0');
  assert.equal(a.egress, o.fetchImpl.calls.length, 'annotation.egress === 外呼数');
  assert.equal(gate.snapshot().overloads, 9, '429 计数可见');
  assert.equal(gate.snapshot().cooling, false, '轻降级不熔断（无 5 连败 · 窗口失败率恒 < 50%）');
});

test('AC-I2 档 B 重降级：每第 3 次外呼 429 ⇒ 预算先耗尽 · 放大有界 · 余项 pending 可见', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 50; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  const o = opts(storage, { gate, fetchImpl: mockFetch(({ n }) => (n % 3 === 0 ? httpRes(429) : jsonRes(contentOf()))) });
  const result = await runAnnotation(o);
  const a = o.store.getState().annotation;

  assert.equal(o.fetchImpl.calls.length, 60, '外呼 ≤ 预算（N + max(8, ceil(0.2N)) = 60 ⇒ 放大有界）');
  assert.equal(a.done + a.queued + a.failed, 50, '条目守恒（余项留 pending 可见）');
  assert.equal(a.failed, 0, '不静默丢件：余项 pending 不 failed');
  assert.ok(a.queued >= 1, '余项 = pending');
  assert.ok(a.budgetHit === true || a.slow === true, '状态可见（budgetHit / slow / snapshot 读数）');
  assert.ok(gate.snapshot().overloads >= 1, '429 计数非 0（值断言）');
  assert.equal(result.stopped, 'empty', '预算耗尽不置 paused（非硬停）');
});

// ── AC-I3 分级 + Retry-After + 计数可见 ───────────────────────────────

test('AC-I3 Retry-After 被尊重：429 带 retry-after: 3 ⇒ 该次退避 ≥ 3000；99999 被截到 ≤ 120000', async () => {
  const one = async (retryAfter) => {
    const storage = await fresh();
    await storage.putSticker(makeSticker('m:1'));
    const { gate } = fakeGate();
    const headers = { get: (k) => (k === 'retry-after' ? retryAfter : null) };
    let n = 0;
    const delays = [];
    const o = opts(storage, {
      gate,
      delay: async (ms) => { delays.push(ms); },
      fetchImpl: mockFetch(() => { n += 1; return n === 1 ? httpRes(429, headers) : jsonRes(contentOf()); }),
    });
    await runAnnotation(o);
    return delays;
  };
  assert.ok((await one('3'))[0] >= 3000, '秒数形式 → max(3000, 2000)');
  assert.ok((await one('99999'))[0] <= 120000, 'RETRY_AFTER_CAP 截断');
});

test('AC-I3 计数值断言：429 剧本 ⇒ overloads ≥ 1；超时剧本 ⇒ timeouts ≥ 1（形状断言不足）', async () => {
  const s1 = await fresh();
  await s1.putSticker(makeSticker('m:1'));
  const g1 = fakeGate();
  await runAnnotation(opts(s1, { gate: g1.gate, fetchImpl: mockFetch(() => httpRes(429)) }));
  assert.ok(g1.gate.snapshot().overloads >= 1, `overloads 实测 ${g1.gate.snapshot().overloads}`);

  const s2 = await fresh();
  await s2.putSticker(makeSticker('m:1'));
  const g2 = fakeGate();
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError')));
  });
  await runAnnotation(opts(s2, { gate: g2.gate, fetchImpl: hanging, timeoutMs: 50 }));
  assert.ok(g2.gate.snapshot().timeouts >= 1, `timeouts 实测 ${g2.gate.snapshot().timeouts}`);
});

// ── AC-I4 连败即进冷却 + 状态可见 ─────────────────────────────────────

test('AC-I4 第 5 次失败开闸 + 降档 + slow 可见 · 不因单图耗尽 paused', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 6; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  const snaps = [];
  const realSettle = gate.settleEgress;
  gate.settleEgress = (r) => { const out = realSettle(r); snaps.push(gate.snapshot()); return out; }; // 逐次外呼留痕
  const o = opts(storage, { gate, fetchImpl: mockFetch(({ n }) => (n <= 5 ? Promise.reject(new TypeError('断网')) : jsonRes(contentOf()))) });
  const slows = [];
  o.store.subscribe((s) => slows.push(s.annotation.slow));
  const result = await runAnnotation(o);

  assert.ok(snaps.length >= 5, `settle 留痕 ≥ 5，实测 ${snaps.length}`);
  assert.equal(snaps[3].cooling, false, '第 4 次失败后未熔断');
  assert.equal(snaps[4].cooling, true, '第 5 次失败（NET_TRIP = 5）⇒ 开冷却');
  assert.equal(snaps[4].egress, 5, '熔断发生在第 5 次外呼之后');
  assert.equal(snaps[4].stopReason, null, 'calls === 5 时不 paused（边界口径未达）');
  assert.equal(snaps[4].limit, 32, '熔断开闸 ⇒ limit = floor(64/2)');
  assert.ok(slows.includes(true), `cold 态经 annotation.slow 可见，实测 ${slows}`);
  assert.equal(result.stopped, 'empty', '不因单图 4 次尝试耗尽而 paused（区别于旧口径）');
  assert.equal(await countBy(storage, 'done'), 6, '恢复后全部标完');
  assert.equal(await countBy(storage, 'failed'), 0);
});

// ── AC-I5 冷却到期自续（同一 run · 零人工 kick）──────────────────────

test('AC-I5 前 5 次 429 后全成功：熔断 → 冷却 → 半开成功 → 关闸 ⇒ calls = 55 · done = 50', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 50; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  const o = opts(storage, { gate, fetchImpl: mockFetch(({ n }) => (n <= 5 ? httpRes(429) : jsonRes(contentOf()))) });
  const result = await runAnnotation(o); // 同一 run 内自续：无第二次 kick/run 调用

  assert.equal(result.stopped, 'empty');
  assert.equal(o.fetchImpl.calls.length, 55, '50 首试 + 5 张各重试一次（≤ 预算 60）');
  assert.equal(await countBy(storage, 'done'), 50);
  assert.equal(await countBy(storage, 'failed'), 0);
  assert.equal(gate.snapshot().cooling, false, '半开探测成功 ⇒ 关闸');
});

// ── AC-I6 单图驻留上限 ───────────────────────────────────────────────

test('AC-I6 单图驻留 ≤ 4 次尝试：恒定失败 ⇒ 该图回 pending 不计失败', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const { gate } = fakeGate();
  const o = opts(storage, { gate, fetchImpl: mockFetch(() => Promise.reject(new TypeError('断网'))) });
  const result = await runAnnotation(o);

  assert.equal(o.fetchImpl.calls.length, 4, '总尝试 4 = 首试 + 3 重试（循环上界逐字不变）');
  assert.equal(await countBy(storage, 'pending'), 1, '该图终态 pending');
  assert.equal(await countBy(storage, 'failed'), 0, '不计失败');
  assert.equal(result.stopped, 'empty', '4 次失败 < NET_TRIP = 5 ⇒ 未达边界口径');
});

// ── AC-I7 降档确实发生 + 健康窗口不降 ─────────────────────────────────

test('AC-I7① 失败剧本 ⇒ limit < 64（降档确实发生）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 6; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  await runAnnotation(opts(storage, { gate, fetchImpl: mockFetch(({ n }) => (n <= 5 ? Promise.reject(new TypeError('断网')) : jsonRes(contentOf()))) }));
  assert.equal(gate.snapshot().limit, 32, '一次熔断 ⇒ 64 → 32');
});

test('AC-I7② 健康窗口不降档：200 张全成功 ⇒ limit 恒 64 · 峰值在途 64', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 200; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  let open = 0; let peak = 0; const held = []; const seenLimits = new Set();
  let done = false;
  const fetchImpl = () => new Promise((resolve) => {
    open += 1; peak = Math.max(peak, open); seenLimits.add(gate.snapshot().limit);
    held.push(() => { open -= 1; resolve(jsonRes(contentOf())); });
  });
  const run = runAnnotation(opts(storage, { gate, fetchImpl })).then((r) => { done = true; return r; });
  await waitUntil(() => held.length === 64, '前 64 件在途');
  assert.equal(open, 64, '缺省并发 64 生效');
  await waitUntil(() => { held.splice(0).forEach((release) => release()); return done; }, '池 drain 完成');
  assert.equal((await run).stopped, 'empty');
  assert.equal(peak, 64, '峰值在途 = 64（B33 吞吐不回退）');
  assert.deepEqual([...seenLimits], [64], 'limit 全程恒 64（健康窗口一次也不降）');
  assert.equal(gate.snapshot().slow, false, '健康窗口 slow 恒 false');
});

// ── AC-I8 半开 1 探测 + 会话级共用 + 自锁守卫 ────────────────────────

test('AC-I8① 半开只放 1 探测：冷却到期后同时在途外呼 ≤ 1', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 6; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  let n = 0; let open = 0; let peakAfterTrip = 0; const held = [];
  let done = false;
  const fetchImpl = () => {
    n += 1;
    if (n <= 6) return Promise.reject(new TypeError('断网')); // 首轮全败 ⇒ 熔断
    return new Promise((resolve) => { // 半开探测及其后放行的件：挂住以观测在途数
      open += 1; peakAfterTrip = Math.max(peakAfterTrip, open);
      held.push(() => { open -= 1; resolve(jsonRes(contentOf())); });
    });
  };
  const run = runAnnotation(opts(storage, { gate, fetchImpl })).then((r) => { done = true; return r; });
  await waitUntil(() => held.length === 1, '冷却到期后先放 1 个探测');
  await tick();
  await tick();
  assert.equal(open, 1, '半开同时最多 1 次在途外呼');
  assert.equal(peakAfterTrip, 1, '冷却后峰值在途 = 1（不齐发）');
  await waitUntil(() => { held.splice(0).forEach((release) => release()); return done; }, '池 drain 完成');
  assert.equal((await run).stopped, 'empty');
  assert.equal(await countBy(storage, 'done'), 6, '自愈后全部标完');
});

test('AC-I8② 会话级共用：getSessionGate 恒同引用 · beginRun 保留冷却与 limit（跨 run）', () => {
  const gate = getSessionGate();
  assert.equal(gate, getSessionGate(), '模块级单例（六 kick 入口共用）');
  gate.beginRun({ pendingN: 1, ceiling: 64, ctx: {} });
  for (let i = 0; i < 5; i += 1) gate.settleEgress({ fetched: true, ok: false, cls: 'network', ms: 10, attempt: 0 });
  assert.equal(gate.snapshot().cooling, true, '5 连败 ⇒ 开冷却');
  assert.equal(gate.snapshot().limit, 32, '熔断降档');
  gate.beginRun({ pendingN: 1, ceiling: 64, ctx: {} }); // 新一轮（会话级保护不重置）
  assert.equal(gate.snapshot().cooling, true, '冷却跨 run 保留 ⇒ 下一轮首呼不立即齐发');
  assert.equal(gate.snapshot().limit, 32, 'limit 跨 run 保留');
  assert.equal(gate.snapshot().stopReason, null, 'beginRun 清上一轮硬停');
});

test('AC-I8③ 自锁守卫：半开探测成功后关闸 · 窗口已复位 ⇒ 同一批旧失败不再立即熔断', async () => {
  const { gate } = fakeGate();
  gate.beginRun({ pendingN: 10, ceiling: 64, ctx: {} });
  for (let i = 0; i < 5; i += 1) gate.settleEgress({ fetched: true, ok: false, cls: 'network', ms: 10, attempt: 0 });
  assert.equal(gate.snapshot().cooling, true, '5 连败 ⇒ 开冷却');
  // 冷却期间“仍在途的旧外呼”落定（5 次失败堆入窗口）——窗口若在关闸时不复位，半开成功后会立即再熔断
  for (let i = 0; i < 5; i += 1) gate.settleEgress({ fetched: true, ok: false, cls: 'network', ms: 10, attempt: 0 });
  assert.equal(gate.snapshot().cooling, true, '冷却中不重复开闸（幂等）');

  const first = await gate.admitEgress(); // 冷却到期后第一个取到出境许可（探测票据）
  assert.equal(first.probe, true, '第一个获得的是探测票据');
  const second = gate.admitEgress(); // 半开期间第二件：只能等探测落定
  let secondPermit;
  second.then((p) => { secondPermit = p; });
  await tick();
  assert.equal(gate.snapshot().cooling, false, '冷却已到期、正式半开中');
  // 冷却前发出、探测放行后才落定的旧外呼（无票据）：不得被当成探测结算（否则误关闸/误开冷却）
  gate.settleEgress({ fetched: true, ok: true, cls: null, ms: 10, attempt: 0 });
  await tick();
  await tick();
  assert.equal(secondPermit, undefined, '旧外呼落定 ≠ 探测落定（等待件仍在等）');

  gate.settleEgress({ fetched: true, ok: true, cls: null, ms: 10, attempt: 0, permit: first }); // 探测成功
  assert.equal(gate.snapshot().cooling, false, '探测成功 ⇒ 关闸');
  assert.equal(gate.snapshot().limit, 32, '关闸不再减半（窗口已清）');
  assert.equal((await second).probe, false, '等待件随后放行（普通票据）');
  gate.settleEgress({ fetched: true, ok: false, cls: 'network', ms: 10, attempt: 0 });
  assert.equal(gate.snapshot().cooling, false, '单次失败不足 NET_TRIP ⇒ 不被旧失败立即再熔断');
});

// ── B77 预算双池与样本池（egress 设计 §2.2 / §2.6 · AC-2 · AC-5）─────

test('B77 AC-2 失败样本不入池：settleEgress({ok:false, ms:60000}) 之后 reqMedianMs 不变', () => {
  const { gate } = fakeGate();
  gate.beginRun({ pendingN: 1, ceiling: 64, ctx: {} });
  gate.settleEgress({ fetched: true, ok: true, ms: 12000, attempt: 0 });
  assert.equal(gate.snapshot().reqMedianMs, 12000);
  gate.settleEgress({ fetched: true, ok: false, cls: 'parse', ms: 60000, attempt: 0 });
  assert.equal(gate.snapshot().reqMedianMs, 12000, '被超时窗截尾的失败样本不得抬高 p50');
});

test('B77 AC-5 剧本 a：pendingN=20 ⇒ 首呼 20 + 重试 8；第 9 次重试被拒（budgetHit）· 20 次首呼全放行', async () => {
  const { gate } = fakeGate();
  gate.beginRun({ pendingN: 20, ceiling: 64, ctx: {} });
  for (let i = 0; i < 8; i += 1) {
    const permit = await gate.admitEgress({ retry: true });
    assert.ok(permit && permit.pool === 'retry', `前 8 次重试放行且归重试池（第 ${i + 1} 次）`);
  }
  assert.equal(await gate.admitEgress({ retry: true }), false, '第 9 次重试被拒（旧实现在此全放行 ⇒ 该断言在旧实现上红）');
  assert.equal(gate.snapshot().budgetHit, true, '预算上限可见');
  for (let i = 0; i < 20; i += 1) {
    const permit = await gate.admitEgress();
    assert.ok(permit && permit.pool === 'first', `第 ${i + 1} 次首呼放行（重试没占首呼额度；旧实现第 20 次被拒）`);
  }
  assert.equal(await gate.admitEgress(), false, '首呼池同样只放 20 次');
});

test('B77 AC-5 剧本 b：settleEgress({fetched:false, permit}) 按 permit.pool 归还原池，另一池不动', async () => {
  const { gate } = fakeGate();
  gate.beginRun({ pendingN: 20, ceiling: 64, ctx: {} });
  const first = await gate.admitEgress();
  const retry = await gate.admitEgress({ retry: true });
  assert.equal(first.pool, 'first');
  assert.equal(retry.pool, 'retry');
  gate.settleEgress({ fetched: false, permit: retry }); // 只退重试池（首呼池那一次不还）
  for (let i = 0; i < 8; i += 1) {
    assert.ok(await gate.admitEgress({ retry: true }), `退还后重试池仍可放第 ${i + 1} 次`);
  }
  assert.equal(await gate.admitEgress({ retry: true }), false, '重试池回到 8 次即尽');
  for (let i = 0; i < 19; i += 1) {
    assert.ok(await gate.admitEgress(), `首呼池只被扣过 1 次 ⇒ 还剩 19 次（第 ${i + 1} 次）`);
  }
  assert.equal(await gate.admitEgress(), false, '首呼池 20 次用尽（退还没有误加到这里）');
});

test('B77 AC-5 剧本 c（借池）：pendingN=20 ⇒ 首呼 20 打满后再连发 9 次 attempt 0，前 8 次票据归重试池、第 9 次拒 ∧ budgetHit', async () => {
  const { gate } = fakeGate();
  gate.beginRun({ pendingN: 20, ceiling: 64, ctx: {} });
  for (let i = 0; i < 20; i += 1) assert.ok(await gate.admitEgress(), `首呼第 ${i + 1} 次放行（打满首呼池）`);
  for (let i = 0; i < 8; i += 1) {
    const permit = await gate.admitEgress(); // 首呼池已空 ⇒ 从重试池支取（补跑轮里 attempt 归零的那批）
    assert.ok(permit, `借池第 ${i + 1} 次放行`);
    assert.equal(permit.pool, 'retry', `借池票据归重试池（第 ${i + 1} 次）`);
  }
  assert.equal(await gate.admitEgress(), false, '第 9 次被拒（借池不加总额：全程放行恒 28 = 20 + 8）');
  assert.equal(gate.snapshot().budgetHit, true);
});

test('B77 补跑路径端到端：pass 1 用尽首呼额度 ⇒ pass 2 的 attempt 0 仍放行（借重试池），总外呼不越预算', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 10; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const { gate } = fakeGate();
  // 首波全拒（refusal 不单图重试）⇒ 10 张各用 1 次首呼 ⇒ 首呼额度 10 打满；补跑轮放行
  const fetchImpl = mockFetch(({ n }) => (n <= 10 ? httpRes(400) : jsonRes(contentOf())));
  const result = await runAnnotation(opts(storage, { gate, fetchImpl }));

  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 18, '总外呼 = pendingN + max(8, ceil(0.2×10)) = 18（成本护栏不破）');
  assert.ok(fetchImpl.calls.length > 10, '补跑轮确实发出外呼（首呼额度已尽仍放行 ⇒ 从重试池支取）');
  assert.equal(await countBy(storage, 'done'), 8, '补跑轮救回重试额度那么多张');
  assert.equal(await countBy(storage, 'pending'), 2, '余下 2 张回 pending（两额度皆尽）');
  assert.equal(gate.snapshot().budgetHit, true, '预算上限可见（非静默丢弃）');
});

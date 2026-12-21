import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { createGate } from '../../src/services/annotateGate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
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

/** 17 字段记录（B1 §1.2 形状） */
function makeSticker(over = {}) {
  return {
    schemaVersion: 1,
    id: 'm:1',
    ref: { albumId: '1001', mediaStoreId: 1, relativePath: 'p/1.png', displayName: '1.png' },
    hash: null,
    mimeType: 'image/png',
    sizeBytes: 100,
    dateAdded: 1_727_000_000_000,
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

async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({
    vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' },
  });
  // B18：补相册开行（1001 open:true）——闸①/闸②现读下无行 = fail-closed 全滤，既有用例会零取件
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = (over = {}) => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字', ...over });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });
const httpRes = (status) => ({ ok: false, status, json: async () => ({}) });

/** 可编程 fetch：handler({ body, n, init }) → 响应或 Promise；calls 记录每次请求体 */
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

const readMediaOf = (failIds = []) => async (id) => {
  if (failIds.includes(id)) throw new Error('readMedia 失败');
  return btoa(`bytes:${id}`);
};

function opts(storage, over = {}) {
  return {
    store: createStore({ annotation: initialAnnotationState() }),
    storage,
    source: { readMedia: readMediaOf() },
    fetchImpl: mockFetch(() => jsonRes(contentOf())),
    now: () => FIXED_NOW,
    delay: async () => {},
    gate: makeGate(),
    ...over,
  };
}

const byId = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id);

test('initialAnnotationState 形状：九字段基底 + B34 七字段（F7）', () => {
  assert.deepEqual(initialAnnotationState(), {
    state: 'idle', total: 0, done: 0, failed: 0, queued: 0, active: 0, reused: 0, reason: null, error: null,
    egress: 0, retries: 0, timeouts: 0, overloads: 0, reqMedianMs: null, slow: false, budgetHit: false,
  });
});

test('成功落库形状（围栏变体）：done · annotationRev=1 · lastError=null · hash 回填 · 三件套 · updatedAt=now()', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = mockFetch(() => jsonRes(`\`\`\`json\n${contentOf()}\n\`\`\``));
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(result.stopped, 'empty');
  assert.equal(result.processed, 1);
  assert.equal(result.reused, 0);
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'done');
  assert.equal(row.annotationRev, 1);
  assert.equal(row.lastError, null);
  assert.deepEqual(row.tags, ['摸鱼']);
  assert.equal(row.description, '梗描述');
  assert.equal(row.ocr, '图上字');
  assert.equal(row.updatedAt, FIXED_NOW);
  assert.equal(row.hash, sha256Hex(new TextEncoder().encode('bytes:1')));
});

test('ocr 缺省兜底（S3 1/20）：无 ocr 键 → ocr=\'\' 落库，状态 done', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = mockFetch(() => jsonRes(contentOf({ ocr: undefined })));
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(result.stopped, 'empty');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'done');
  assert.equal(row.ocr, '');
  assert.equal(row.description, '梗描述');
});

test('GIF 路径：请求体 image_url 拼 data:image/gif;base64,（无转码分支）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker({ mimeType: 'image/gif' }));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  await runAnnotation(opts(storage, { fetchImpl }));

  const url = fetchImpl.calls[0].body.messages[1].content[1].image_url.url;
  assert.equal(url, `data:image/gif;base64,${btoa('bytes:1')}`);
  assert.equal((await byId(storage, 'm:1')).status, 'done', 'GIF 与静态图同一代码路径');
});

test('超时：timeoutMs=50 + 悬挂 fetch → 总尝试 4 各带超时控制器、signal aborted、条目回 pending（B34 不直接 paused）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const signals = [];
  const hanging = (url, init) => new Promise((resolve, reject) => {
    signals.push(init.signal);
    init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError')));
  });
  const delays = [];
  const result = await runAnnotation(opts(storage, {
    fetchImpl: hanging,
    timeoutMs: 50,
    delay: async (ms) => { delays.push(ms); },
  }));

  assert.equal(result.stopped, 'empty', '单图网络类耗尽不再直接 paused（B34 改由闸门边界口径 · §2.5/§2.7）');
  assert.equal(signals.length, 4, '总尝试 4（首试 + 退避 3 重试）：四次尝试各带超时控制器');
  assert.ok(signals.every((s) => s.aborted), '超时后 signal aborted');
  assert.equal((await byId(storage, 'm:1')).status, 'pending', '网络类耗尽回 pending 不计失败');
  assert.equal(result.processed, 1);
});

test('解析连败 → 总尝试 4 单图重试、补跑轮再败即止：failed 且 lastError 命中解析文案、fetch 恰 8', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = mockFetch(() => jsonRes('完全不是 JSON'));
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(fetchImpl.calls.length, 8, '首轮 4 次尝试 + 补跑轮 4 次尝试，二轮即止');
  assert.equal(result.stopped, 'empty');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'failed');
  assert.equal(row.lastError, '标注返回解析失败');
  assert.notEqual(row.hash, null, '失败终态同样带 hash');
});

test('网络连败 → 总尝试 4 退避恰 [2000,4000,8000]、条目回 pending 不计失败（B34 不直接 paused）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = mockFetch(() => Promise.reject(new TypeError('fetch failed')));
  const delays = [];
  const result = await runAnnotation(opts(storage, {
    fetchImpl,
    delay: async (ms) => { delays.push(ms); },
  }));

  assert.equal(fetchImpl.calls.length, 4, '总尝试 4 = 首试 + 3 重试');
  assert.deepEqual(delays, [2000, 4000, 8000], '单图退避恰 [2000,4000,8000]（闸门 rand()=0 · 基数逐字不变）');
  assert.equal(result.stopped, 'empty', '单图 4 次网络类失败 < NET_TRIP=5 ⇒ 不熔断不暂停（B34）');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'pending');
  assert.equal(row.lastError, null, '暂停不写 lastError');
});

test('内容拒 HTTP 400：单图不重试（每轮恰 1 次）· 补跑轮再失败即止 · failed · lastError=模型拒绝：HTTP 400', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = mockFetch(() => httpRes(400));
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(fetchImpl.calls.length, 2, '首轮 1 次 + 补跑轮 1 次（refusal 不进单图重试、不进轮内循环）');
  assert.equal(result.stopped, 'empty', '内容拒队列继续至清空');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'failed');
  assert.equal(row.lastError, '模型拒绝：HTTP 400');
});

test('配置无效 HTTP 401：暂停、条目回 pending、annotation.error=Key 无效或过期', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = mockFetch(() => httpRes(401));
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(fetchImpl.calls.length, 1, '配置类不重试');
  assert.equal(result.stopped, 'paused');
  assert.equal(result.reason, 'config');
  assert.equal(result.error, 'Key 无效或过期');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'pending');
  assert.equal(row.lastError, null);
});

test('读取失败（F4）：readMedia 抛错 → 该图 failed「图片读取失败」不留 running、hash 不回填、批次继续', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  await storage.putSticker(makeSticker({
    id: 'm:2',
    ref: { albumId: '1001', mediaStoreId: 2, relativePath: 'p/2.png', displayName: '2.png' },
    dateAdded: 1_727_000_000_001,
  }));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, {
    source: { readMedia: readMediaOf([1]) },
    fetchImpl,
  }));

  assert.equal(result.stopped, 'empty');
  const bad = await byId(storage, 'm:1');
  assert.equal(bad.status, 'failed');
  assert.equal(bad.lastError, '图片读取失败');
  assert.equal(bad.hash, null, '字节不可得无从计算，hash 不回填');
  assert.equal(fetchImpl.calls.length, 1, '读取类不重试不发请求，只调好图那张');
  assert.equal((await storage.queryByStatus('running')).length, 0, '不留 running 残留');
  assert.equal((await byId(storage, 'm:2')).status, 'done', '批次继续');
});

test('解析熔断（F6）：连败 3 图 → 第 3 条回 pending 不计失败 + paused(parse-storm)；恢复再 kick 清空', async () => {
  const storage = await fresh();
  // B77 双池：3 张全解析失败需 3 首呼 + 9 重试 ⇒ retry = max(8, ceil(0.2N)) ≥ 9 ⇒ 取 45 张（首呼 45 · 重试 9）保证 F6 可及
  for (let i = 1; i <= 45; i += 1) {
    await storage.putSticker(makeSticker({
      id: `m:${i}`,
      ref: { albumId: '1001', mediaStoreId: i, relativePath: `p/${i}.png`, displayName: `${i}.png` },
      dateAdded: 1_727_000_000_000 + i,
    }));
  }
  const fetchImpl = mockFetch(() => jsonRes('不是 JSON'));
  const result = await runAnnotation(opts(storage, { fetchImpl, concurrency: 1 }));

  assert.equal(result.stopped, 'paused');
  assert.equal(result.reason, 'parse-storm');
  assert.equal((await byId(storage, 'm:1')).status, 'failed');
  assert.equal((await byId(storage, 'm:2')).status, 'failed');
  assert.equal((await byId(storage, 'm:3')).status, 'pending', '第 3 条回 pending 不计失败');
  assert.equal((await storage.queryByStatus('failed')).length, 2);

  const retry = await runAnnotation(opts(storage, {
    fetchImpl: mockFetch(() => jsonRes(contentOf())),
    concurrency: 1,
  }));
  assert.equal(retry.stopped, 'empty');
  assert.equal((await byId(storage, 'm:3')).status, 'done', '恢复后续跑至清空');
  assert.equal((await byId(storage, 'm:1')).status, 'done', 'failed 经补跑轮自动重标成功（B8 1.5 新语义）');
});

test('回灌点锚（B19 ②）：runAnnotation 后 store.stickers 含该行 done + tags/desc/ocr 三件套（库有店中有）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const o = opts(storage);
  const result = await runAnnotation(o);

  assert.equal(result.stopped, 'empty');
  const db = await byId(storage, 'm:1');
  assert.equal(db.status, 'done');
  const mem = (o.store.getState().stickers ?? []).find((s) => s.id === 'm:1');
  assert.ok(mem, '回灌发生：publish 后内存索引含该行');
  assert.equal(mem.status, 'done', '内存行 = 库行（done）');
  assert.deepEqual(mem.tags, ['摸鱼']);
  assert.equal(mem.description, '梗描述');
  assert.equal(mem.ocr, '图上字');
});

test('B34 AC-I11 可见性字段（内存态）：跑一轮后会话态七字段类型正确 ∧ 库行零新增键', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const o = opts(storage);
  const result = await runAnnotation(o);

  assert.equal(result.stopped, 'empty');
  const a = o.store.getState().annotation;
  assert.equal(typeof a.egress, 'number', 'egress = 本轮外呼数');
  assert.equal(typeof a.retries, 'number', 'retries = 本轮重试数');
  assert.equal(typeof a.timeouts, 'number', 'timeouts = 本轮超时计数');
  assert.equal(typeof a.overloads, 'number', 'overloads = 本轮 429/503 计数');
  assert.ok(a.reqMedianMs === null || typeof a.reqMedianMs === 'number', 'reqMedianMs = number|null（无样本 null）');
  assert.equal(typeof a.slow, 'boolean', 'slow = 冷却中 ∨ limit < ceiling');
  assert.equal(typeof a.budgetHit, 'boolean', 'budgetHit = 本轮外呼已达预算上限');
  assert.equal(a.egress, 1, '读数与真实外呼一致（1 张图 1 次）');

  // 可见性只进内存态：库行仍是 17 字段形状 + B11 既有 `promptVersion`（18 键），零新增键（SCHEMA_VERSION 恒 1）
  const row = await byId(storage, 'm:1');
  const SCHEMA_KEYS = ['schemaVersion', 'id', 'ref', 'hash', 'mimeType', 'sizeBytes', 'dateAdded',
    'tags', 'description', 'ocr', 'vector', 'vectorDim', 'embeddingVersion', 'status', 'lastError',
    'annotationRev', 'updatedAt', 'promptVersion'];
  assert.deepEqual(Object.keys(row).sort(), [...SCHEMA_KEYS].sort(), '库行零新增键');
  for (const key of ['egress', 'retries', 'timeouts', 'overloads', 'reqMedianMs', 'slow', 'budgetHit']) {
    assert.equal(key in row, false, `B34 可见性字段不得落库：${key}`);
  }
});

test('B34 AC-I12 每次外呼打点：{stage:egress} 条数 = 外呼次数 · 既有六段条数不变 · 不传 timing 零行为变', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  await storage.putSticker(makeSticker({
    id: 'm:2',
    ref: { albumId: '1001', mediaStoreId: 2, relativePath: 'p/2.png', displayName: '2.png' },
    dateAdded: 1_727_000_000_001,
  }));
  const stages = [];
  let tick = FIXED_NOW;
  // 递变时钟（每次 +7 ms）⇒ egress 打点的 ms 有真实值断言（常量时钟下 ms 恒 0，断言会成为空洞）
  const o = opts(storage, { now: () => (tick += 7), timing: (t) => stages.push(t) });
  const result = await runAnnotation(o);

  assert.equal(result.stopped, 'empty');
  const count = (s) => stages.filter((t) => t.stage === s).length;
  assert.equal(count('egress'), o.fetchImpl.calls.length, '第七段条数 = 真实外呼次数');
  assert.equal(count('egress'), 2);
  // 既有 B30 六段条数不变（本场景为 PNG 直送 ⇒ transcode 结构性缺席，计数 0）
  for (const [stage, n] of [['read', 2], ['hash', 2], ['transcode', 0], ['request', 2], ['parse', 2], ['write', 2]]) {
    assert.equal(count(stage), n, `既有 ${stage} 段条数不变`);
  }
  assert.ok(stages.every((t) => t.ms > 0), 'egress 打点带真实单请求延迟（>0）');

  // 缺省 ctx.timing === undefined ⇒ 零输出、零行为变（既有调用方不受影响）
  const storage2 = await fresh();
  await storage2.putSticker(makeSticker());
  const r2 = await runAnnotation(opts(storage2));
  assert.equal(r2.stopped, 'empty');
  assert.equal((await byId(storage2, 'm:1')).status, 'done', '不传 timing 照常标完');
});

test('B77 AC-4 超时档 90s：run ctx 的 timeoutMs === 90000（唯一缺省来源 = annotate.js:115）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const gate = makeGate();
  let ctxRef = null;
  const begin = gate.beginRun;
  gate.beginRun = (o = {}) => { ctxRef = o.ctx; return begin(o); };
  await runAnnotation(opts(storage, { gate }));
  assert.equal(ctxRef.timeoutMs, 90000, '缺省 90s（观测最大成功 58.5s 的 1.5 倍 · §2.4）');
});

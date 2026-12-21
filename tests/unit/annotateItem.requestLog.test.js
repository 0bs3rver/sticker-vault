/**
 * B74 建 · B75 扩：请求日志两类条目的接线单测（设计 `v1-request-log-design.md` §5 RL-AC-3 / RL-AC-4 / RL-AC-5）。
 * 直驱 `processOne`（假 source / 假 `fetchImpl` / 独立闸门 + 内存库），逐档验「尝试条目」与「单图终态条目」。
 * 口径：尝试 = 每次真出境一条（一张图重试 3 次即 4 条）；终态 = 每图每次写库一条（`kind:'terminal'`）。
 * 两类同数组 ⇒ 一切条数断言先按 `kind` 过滤（终态条目没有 `status` / `cls`，整数组跑字段断言必红）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { processOne } from '../../src/services/annotateItem.js';
import { callVision } from '../../src/services/annotateEgress.js';
import { createGate } from '../../src/services/annotateGate.js';
import { classifyError, ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { clearRequestLog, snapshotRequests } from '../../src/services/requestLog.js';
import { sha256Hex } from '../../src/utils/sha256.js';

const FIXED_NOW = 1_727_400_000_000;
/** 真 JPEG 字节（白名单直送 ⇒ 零转码分支，只测出境与记录点） */
const JPEG_B64 = btoa('\xff\xd8\xff\xe0request-log-fixture');
/** 非白名单字节（ftypheic 容器头 ⇒ 嗅探 false ⇒ 走转码分支） */
const HEIC_B64 = btoa('\x00\x00\x00\x08ftypheicXXXX-payload');

/** base64 → 字节（与 annotateItem.b64ToBytes 同式，测试面自带避免导出面扩张） */
function b64Bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** 每个用例一个新区闸门（不跨用例污染）：假时钟推进 + rand=0 ⇒ 冷却/退避读数确定，不会挂在冷却等待上 */
function makeGate() {
  let clock = FIXED_NOW;
  return createGate({
    now: () => clock,
    delay: async (ms) => { clock += ms; await new Promise((resolve) => { setTimeout(resolve, 0); }); },
    rand: () => 0,
  });
}

/** 17 字段记录（B1 §1.2 形状） */
function makeSticker(over = {}) {
  return {
    schemaVersion: 1,
    id: 'm:1',
    ref: { albumId: '1001', mediaStoreId: 1, relativePath: 'p/1.jpg', displayName: '1.jpg' },
    hash: null,
    mimeType: 'image/jpeg',
    sizeBytes: 100,
    dateAdded: 1_727_000_000_000,
    tags: [], description: '', ocr: '', vector: null, vectorDim: 1024, embeddingVersion: null,
    status: 'pending', lastError: null, annotationRev: 0, updatedAt: FIXED_NOW,
    ...over,
  };
}

/** 内存库；`open` 为假 ⇒ 不落相册行（闸② 现读判「未开放」） */
async function fresh({ open = true } = {}) {
  const storage = await createStorage(new MemoryBackend());
  if (open) await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

/** 行进时钟（每次调用 +7ms ⇒ `ms` 是真实测得的往返量，不是常量） */
function tickingClock() {
  let t = FIXED_NOW;
  return () => { t += 7; return t; };
}

function makeCtx(storage, over = {}) {
  const ctx = {
    storage,
    source: { readMedia: async () => JPEG_B64 },
    now: tickingClock(),
    fetchImpl: async () => jsonRes(contentOf()),
    delay: async () => {},
    gate: makeGate(),
    timeoutMs: 60000,
    config: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-x', model: 'deepseek-chat' },
    processed: 0,
    attempted: new Set(),
    inflight: new Map(),
    parseStreak: 0, // 与 `runAnnotation` 的 ctx 同形（终态分流要靠它）
    publish: async () => {},
    ...over,
  };
  // 与 `runAnnotation`（`src/services/annotate.js:220`）同形：外呼预算/计数由 beginRun 开轮，
  // 直驱 processOne 不先开轮 ⇒ `budget = 0` ⇒ 闸门拒发全部外呼（记零条是假绿）
  ctx.gate.beginRun({ pendingN: 1, ctx });
  return ctx;
}

/** 两类同数组 ⇒ 一律按 kind 取（§1.2） */
const attempts = () => snapshotRequests().filter((e) => e.kind === 'attempt');
const terminals = () => snapshotRequests().filter((e) => e.kind === 'terminal');
/** 终态四要素（逐档断言用；`id` / `at` 不在逐档范围内） */
const shape = (e) => ({ outcome: e.outcome, stage: e.stage, reason: e.reason, attempts: e.attempts });
const rowOf = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id);

test('成功：1 条尝试（200 / cls null / attempt 0 / effort max）+ 1 条终态（done/write/ok/1）', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const bodies = [];
  const fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return jsonRes(contentOf()); };

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  const att = attempts();
  assert.equal(att.length, 1, '一次外呼 = 一条尝试');
  assert.equal(att[0].id, 'm:1');
  assert.equal(att[0].attempt, 0);
  assert.equal(att[0].status, 200, '成功 ⇒ 归一 200');
  assert.equal(att[0].cls, null);
  assert.equal(att[0].effort, 'max', 'DeepSeek 端点 ⇒ reasoning_effort=max');
  assert.equal(bodies[0].reasoning_effort, 'max', '日志 effort 与实际请求体同源（抽函数不改发送语义）');
  assert.ok(att[0].ms > 0, 'ms = settled.ms（本次往返实测）');
  assert.equal(Number.isNaN(Date.parse(att[0].at)), false, 'at = ISO 时间戳');

  assert.equal(terminals().length, 1);
  assert.deepEqual(shape(terminals()[0]), { outcome: 'done', stage: 'write', reason: 'ok', attempts: 1 });
  assert.equal((await rowOf(storage, 'm:1')).status, 'done', '标注行为零改');
});

test('无响应（fetch 抛无状态错）：4 条尝试 status 0 · cls network + 终态 pending/fetch/network/4', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = async () => { throw new TypeError('fetch failed'); };

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  const att = attempts();
  assert.equal(att.length, 4, '首试 + 3 重试 = 4 次外呼 ⇒ 4 条（每外呼一条，不是每图一条）');
  att.forEach((entry, i) => { // 循环跑在过滤后的句柄上（终态条目没有 status / cls）
    assert.equal(entry.attempt, i, `第 ${i + 1} 条的 attempt`);
    assert.equal(entry.status, 0, '未收到响应 ⇒ 0');
    assert.equal(entry.cls, 'network');
  });
  const term = terminals();
  assert.equal(term.length, 1, '每图每次写库一条终态');
  assert.deepEqual(shape(term[0]), { outcome: 'pending', stage: 'fetch', reason: 'network', attempts: 4 });
  assert.equal((await rowOf(storage, 'm:1')).status, 'pending', '网络类回 pending（重试语义零改）');
});

test('429 后成功：2 条尝试（attempt0 overload 429 / attempt1 成功）+ 终态 attempts 2', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 429, json: async () => ({}) };
    return jsonRes(contentOf());
  };

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  const att = attempts();
  assert.equal(att.length, 2);
  assert.deepEqual(
    { attempt: att[0].attempt, status: att[0].status, cls: att[0].cls },
    { attempt: 0, status: 429, cls: 'overload' },
    '首次过载如实记录',
  );
  assert.deepEqual(
    { attempt: att[1].attempt, status: att[1].status, cls: att[1].cls },
    { attempt: 1, status: 200, cls: null },
    '重试成功',
  );
  assert.deepEqual(shape(terminals()[0]), { outcome: 'done', stage: 'write', reason: 'ok', attempts: 2 });
});

test('相册已关：未真出境 ⇒ 零尝试、零外呼 + 终态 pending/gate/albumClosed/0；hash 不回填', async () => {
  clearRequestLog();
  const storage = await fresh({ open: false }); // 无相册行 = 关闭（fail-closed）
  await storage.putSticker(makeSticker());
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jsonRes(contentOf()); };

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  assert.equal(fetched, 0, '闸② 拦下：请求没出去');
  assert.equal(attempts().length, 0, '记了就是假记录 ⇒ 零尝试条目');
  const term = terminals();
  assert.equal(term.length, 1);
  assert.deepEqual(shape(term[0]), { outcome: 'pending', stage: 'gate', reason: 'albumClosed', attempts: 0 });
  const row = await rowOf(storage, 'm:1');
  assert.equal(row.status, 'pending');
  assert.equal(row.hash, null, '该出口不写 hash（§2.2.1）');
});

test('RL-AC-3 解析失败不得记成成功：4 条尝试全 status 200 · cls parse，终态 failed/parse/parse/4', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  // 2xx + 合法 JSON 外层（extractContent 通过）、content 不可解析（parseAnnotationContent 抛）
  const fetchImpl = async () => jsonRes('这张图我也不知道怎么描述');

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  const att = attempts();
  assert.equal(att.length, 4, '不是 0、不是 8：首试 + 3 重试各一条');
  for (const entry of att) {
    assert.equal(entry.status, 200, '解析类必在 2xx 响应之后（不是 0）');
    assert.equal(entry.cls, 'parse', 'cls 必须反映解析结果（本轮 bug 的主因）');
    assert.equal(entry.errName, 'AnnotationParseError');
    assert.equal(entry.timedOut, false);
  }
  const term = terminals();
  assert.equal(term.length, 1);
  assert.deepEqual(shape(term[0]), { outcome: 'failed', stage: 'parse', reason: 'parse', attempts: 4 });
  assert.equal((await rowOf(storage, 'm:1')).lastError, '标注返回解析失败', '写库行为零改');
});

test('RL-AC-4 出口 1 读取失败：failed/read/read · 零尝试 · attempts 0', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const source = { readMedia: async () => { throw new Error('读取失败'); } };

  await processOne(makeSticker(), makeCtx(storage, { source }));

  assert.equal(attempts().length, 0, '未出境 ⇒ 无尝试条目');
  const term = terminals();
  assert.equal(term.length, 1);
  assert.deepEqual(shape(term[0]), { outcome: 'failed', stage: 'read', reason: 'read', attempts: 0 });
  const row = await rowOf(storage, 'm:1');
  assert.equal(row.status, 'failed');
  assert.equal(row.lastError, '图片读取失败');
  assert.equal(row.hash, null, '该出口不写 hash（§2.2.1 read 缺省）');
});

test('RL-AC-4 出口 3 转码失败：failed/transcode/transcode · 零尝试 · hash 回填', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const source = { readMedia: async () => HEIC_B64, transcodeImage: async () => { throw new Error('解码失败'); } };
  const fetchImpl = async () => { throw new Error('转码失败不应外呼'); };

  await processOne(makeSticker(), makeCtx(storage, { source, fetchImpl }));

  assert.equal(attempts().length, 0);
  const term = terminals();
  assert.equal(term.length, 1);
  assert.deepEqual(shape(term[0]), { outcome: 'failed', stage: 'transcode', reason: 'transcode', attempts: 0 });
  const row = await rowOf(storage, 'm:1');
  assert.equal(row.lastError, '图片转码失败：解码失败');
  assert.equal(row.hash, sha256Hex(b64Bytes(HEIC_B64)), 'hash 回填（原图字节 → donor 自愈链不断）');
});

test('RL-AC-4 出口 3 ENOSDK：reason 取 transcode:ENOSDK（fail-fast 文案）', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const err = new Error('图片转码需要 Android 9+');
  err.code = 'ENOSDK';
  const source = { readMedia: async () => HEIC_B64, transcodeImage: async () => { throw err; } };

  await processOne(makeSticker(), makeCtx(storage, { source }));

  assert.equal(terminals().length, 1, '每档只产生 1 条终态');
  assert.deepEqual(shape(terminals()[0]), { outcome: 'failed', stage: 'transcode', reason: 'transcode:ENOSDK', attempts: 0 });
});

test('RL-AC-4 出口 2 donor 复用：done/reuse/reused · 零尝试 · attempts 0', async () => {
  clearRequestLog();
  const storage = await fresh();
  const hash = sha256Hex(b64Bytes(JPEG_B64));
  await storage.putSticker(makeSticker({
    id: 'm:9', status: 'done', hash, promptVersion: ANNOTATE_PROMPT_VERSION, tags: ['借来的'], description: 'd', ocr: '', annotationRev: 1,
  }));
  await storage.putSticker(makeSticker());
  const fetchImpl = async () => { throw new Error('复用不应外呼'); };

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  assert.equal(attempts().length, 0, '零外呼 ⇒ 零尝试条目');
  const term = terminals();
  assert.equal(term.length, 1);
  assert.equal(term[0].id, 'm:1');
  assert.deepEqual(shape(term[0]), { outcome: 'done', stage: 'reuse', reason: 'reused', attempts: 0 });
});

test('RL-AC-4 出口 4 闸门首试即拒：pending/gate/budget · attempts 0', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const gate = makeGate();
  gate.admitEgress = async () => false; // 首试即拒（预算耗尽 / 硬停同一路径，判别只看 snapshot().stopReason）
  const fetchImpl = async () => { throw new Error('拒发不应外呼'); };

  await processOne(makeSticker(), makeCtx(storage, { gate, fetchImpl }));

  assert.equal(attempts().length, 0);
  const term = terminals();
  assert.equal(term.length, 1);
  assert.deepEqual(shape(term[0]), { outcome: 'pending', stage: 'gate', reason: 'budget', attempts: 0 });
});

test('RL-AC-4 出口 4 首试失败后第 2 次被拒：attempts = 1（已发出的次数）', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const gate = makeGate();
  const realAdmit = gate.admitEgress;
  let asked = 0;
  gate.admitEgress = async () => { asked += 1; return asked === 1 ? realAdmit() : false; };
  const fetchImpl = async () => { throw new TypeError('fetch failed'); }; // 首试网络类 ⇒ 进重试

  await processOne(makeSticker(), makeCtx(storage, { gate, fetchImpl }));

  assert.equal(attempts().length, 1, '只真出境一次');
  const term = terminals();
  assert.equal(term.length, 1);
  assert.deepEqual(shape(term[0]), { outcome: 'pending', stage: 'gate', reason: 'budget', attempts: 1 });
});

test('RL-AC-4 出口 4 硬停：pending/gate/stop · ctx.paused 由闸门置位', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const ctx = makeCtx(storage); // beginRun 已绑定本 ctx（stop 才有置位通道）
  ctx.gate.stop({ reason: 'network' }); // 预置硬停（= 探测连败顶格）

  await processOne(makeSticker(), ctx);

  assert.equal(attempts().length, 0, '硬停 ⇒ 零外呼零尝试');
  const term = terminals();
  assert.equal(term.length, 1);
  assert.deepEqual(shape(term[0]), { outcome: 'pending', stage: 'gate', reason: 'stop', attempts: 0 });
  assert.deepEqual(ctx.paused, { reason: 'network', error: null }, '硬停由闸门置位（日志记「闸门硬停」而非 paused.reason 的值）');
});

test('RL-AC-4 出口 6 内容拒答（400）：failed/fetch/refusal · 不重试 ⇒ attempts 1', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({}) });

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  const att = attempts();
  assert.equal(att.length, 1, 'refusal 不重试');
  assert.equal(att[0].status, 400);
  assert.equal(att[0].cls, 'refusal');
  assert.equal(terminals().length, 1, '每档只产生 1 条终态');
  assert.deepEqual(shape(terminals()[0]), { outcome: 'failed', stage: 'fetch', reason: 'refusal', attempts: 1 });
});

test('RL-AC-4 出口 6 配置类（401）：pending/fetch/config · 队列暂停 config', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({}) });
  const ctx = makeCtx(storage, { fetchImpl });

  await processOne(makeSticker(), ctx);

  const att = attempts();
  assert.equal(att.length, 1);
  assert.equal(att[0].status, 401);
  assert.equal(att[0].cls, 'config');
  assert.equal(terminals().length, 1, '每档只产生 1 条终态');
  assert.deepEqual(shape(terminals()[0]), { outcome: 'pending', stage: 'fetch', reason: 'config', attempts: 1 });
  assert.equal(ctx.paused.reason, 'config');
});

test('RL-AC-4 出口 6 解析连败熔断：第 3 张 pending/parse/parse-storm · attempts 4', async () => {
  clearRequestLog();
  const storage = await fresh();
  for (const id of ['m:1', 'm:2', 'm:3']) await storage.putSticker(makeSticker({ id }));
  const fetchImpl = async () => jsonRes('不认识的内容');
  const ctx = makeCtx(storage, { fetchImpl });
  ctx.gate.beginRun({ pendingN: 45, ctx }); // B77 双池：3 图×4 次外呼 = 3 首呼 + 9 重试 ⇒ retry = max(8, ceil(0.2×45)) = 9

  for (const id of ['m:1', 'm:2', 'm:3']) await processOne(makeSticker({ id }), ctx);

  const third = terminals().find((e) => e.id === 'm:3');
  assert.deepEqual(shape(third), { outcome: 'pending', stage: 'parse', reason: 'parse-storm', attempts: 4 }, '第 3 条回 pending');
  assert.equal(terminals().filter((e) => e.reason === 'parse').length, 2, '前两张 failed/parse');
  assert.equal(ctx.paused.reason, 'parse-storm');
});

test('RL-AC-4 库级变更失效：0 条终态（什么都没写，没有终局可记）', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const ctx = makeCtx(storage, { writeGuard: { stale: () => true } });

  await processOne(makeSticker(), ctx);

  assert.deepEqual(snapshotRequests(), [], '零尝试零终态');
});

test('RL-AC-5 错误指纹：真超时（挂到 signal abort 才拒）⇒ timedOut true · errName AbortError（4 条尝试同指纹）', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  // B77：超时只能由我方计时器发起（裸抛 name:'AbortError' 的假错误测不到标记，见下一条用例）
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError')));
  });

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl: hanging, timeoutMs: 20 }));

  const att = attempts();
  assert.equal(att.length, 4);
  for (const entry of att) {
    assert.deepEqual(
      { cls: entry.cls, status: entry.status, timedOut: entry.timedOut, errName: entry.errName },
      { cls: 'network', status: 0, timedOut: true, errName: 'AbortError' },
      'cls:network 里能分出超时',
    );
  }
  assert.equal(terminals().length, 1, '每档只产生 1 条终态');
  assert.deepEqual(shape(terminals()[0]), { outcome: 'pending', stage: 'fetch', reason: 'network', attempts: 4 });
});

test('RL-AC-5 非超时错误：普通 Error ⇒ timedOut false · errName 取真实 name；裸抛 AbortError 冒充不了超时', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = async () => { throw new RangeError('boom'); };

  await processOne(makeSticker(), makeCtx(storage, { fetchImpl }));

  const first = attempts()[0];
  assert.equal(first.timedOut, false, '不是超时就不许记成超时');
  assert.equal(first.errName, 'RangeError', '错误指纹逐字（不带 errMsg ⇒ 不泄 URL · R6）');

  // B77：中止由我方计时器发起——signal.aborted 为假即非我方中止，错误名再像也不算超时
  clearRequestLog();
  const storage2 = await fresh();
  await storage2.putSticker(makeSticker());
  const fake = async () => { const err = new Error('aborted'); err.name = 'AbortError'; throw err; };
  await processOne(makeSticker(), makeCtx(storage2, { fetchImpl: fake }));
  assert.equal(attempts()[0].timedOut, false, '裸抛 AbortError 不算超时（signal.aborted 为假）');
});

test('非 DeepSeek 端点：effort null，请求体不含 reasoning_effort（§6 边界）', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const bodies = [];
  const fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return jsonRes(contentOf()); };

  await processOne(makeSticker(), makeCtx(storage, {
    fetchImpl,
    config: { baseUrl: 'https://api.example.test/v1', apiKey: 'sk-x', model: 'gpt-x' },
  }));

  assert.equal(attempts()[0].effort, null);
  assert.equal('reasoning_effort' in bodies[0], false, '判定单源：日志与实际请求体同源同结论');
});

test('字段口径互通：日志 cls 与 classifyError 同源（§1.2）', async () => {
  assert.equal(classifyError(Object.assign(new Error('HTTP 503'), { status: 503 })), 'overload');
  assert.equal(classifyError(new TypeError('fetch failed')), 'network');
});

// ── B77 AC-7 相位（egress 设计 §2.5）──────────────────────────────────

test('B77 AC-7 成功尝试条目带 phases.head / phases.body（均有限数），ms = head + body', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());

  await processOne(makeSticker(), makeCtx(storage));

  const att = attempts();
  assert.equal(att.length, 1);
  assert.ok(Number.isFinite(att[0].phases.head), 'head 有限数');
  assert.ok(Number.isFinite(att[0].phases.body), 'body 有限数');
  assert.equal(att[0].ms, att[0].phases.head + att[0].phases.body, 'ms = head + body（不含 local）');
});

test('B77 AC-7 读体超时条目：phases 含 head + body，ms === head + body', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = async (url, init) => ({
    ok: true,
    status: 200,
    json: () => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError')));
    }),
  });
  const ctx = makeCtx(storage, { fetchImpl, timeoutMs: 20 });
  ctx.gate.beginRun({ pendingN: 45, ctx }); // 4 次尝试 = 1 首呼 + 3 重试（retry 额度 = max(8, ceil(0.2×45)) = 9）

  await processOne(makeSticker(), ctx);

  const att = attempts();
  assert.equal(att.length, 4);
  for (const entry of att) {
    assert.equal(entry.timedOut, true, '超时事实由出口标记承载');
    assert.deepEqual(Object.keys(entry.phases).sort(), ['body', 'head', 'local'], '读体超时：head 与 body 都走过');
    assert.equal(entry.ms, entry.phases.head + entry.phases.body, 'ms = head + body');
  }
});

test('B77 AC-7 首呼无响应条目：phases 只有 head（无 body 键），ms === phases.head', async () => {
  clearRequestLog();
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError')));
  });
  const ctx = makeCtx(storage, { fetchImpl, timeoutMs: 20 });
  ctx.gate.beginRun({ pendingN: 45, ctx });

  await processOne(makeSticker(), ctx);

  const att = attempts();
  assert.equal(att.length, 4);
  for (const entry of att) {
    assert.equal('body' in entry.phases, false, '未读体 ⇒ 不填 0');
    assert.equal(entry.ms, entry.phases.head, 'ms = 已走相位之和（仅 head）');
  }
});

test('B77 AC-7 albumClosed 出口：相位只有 local、无 head（未出境不填 0）· 零尝试条目', async () => {
  clearRequestLog();
  const storage = await fresh({ open: false });
  await storage.putSticker(makeSticker());
  const ctx = makeCtx(storage);

  let err;
  try { await callVision(ctx, makeSticker(), JPEG_B64); } catch (e) { err = e; }

  assert.equal(err.albumClosed, true);
  assert.ok(Number.isFinite(err.phases.local), 'local 已落值（复验返回即落）');
  assert.equal('head' in err.phases, false, '未出境 ⇒ 无 head');
  assert.equal('body' in err.phases, false);
  await processOne(makeSticker(), ctx);
  assert.equal(attempts().length, 0, '未真出境 ⇒ 零尝试条目（相位只随错对象走）');
});

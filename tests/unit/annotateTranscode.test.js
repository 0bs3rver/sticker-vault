/**
 * B8 转码链用例（设计 1.2/1.4 · AC-2 转码断言面）：嗅探按需转码 / 跨重试复用 / donor 零转码 /
 * 能力缺失直送 / ENOSDK 与转码抛错终态 / 白名单直送零转码。
 * 与 annotate.test.js 拆分（B3 D11 拆分条款，设计 :277-278 授权：测试文件拆双测试文件，B4/B6 同款）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { createGate } from '../../src/services/annotateGate.js';
import { ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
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

/** 17 字段记录（B1 §1.2 形状）；登记 mime=image/jpeg 撒谎形态（64/64 实测：HEIC 登记为 jpeg） */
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

async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  // B18：补相册开行（1001 open:true）——闸①现读下无行 = fail-closed 全滤，既有用例会零取件
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

/** 可编程 fetch：handler({ body, n }) → 响应或 Promise；calls 记录请求体 */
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

/** 原字节：ftypheic 容器头（非白名单 → 嗅探 false 触发转码）；转码产物：JPEG magic */
const HEIC_B64 = btoa('\x00\x00\x00\x08ftypheicXXXX-payload');
const JPEG_B64 = btoa('\xff\xd8\xff\xe0transcoded-jpeg-payload');
const heicHash = () => sha256Hex(b64Bytes(HEIC_B64));

/** base64 → 字节（与 annotateItem.b64ToBytes 同式，测试面自带避免导出面扩张） */
function b64Bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** 请求体 data URL 的 base64 载荷 */
const payloadOf = (call) => call.body.messages[1].content[1].image_url.url.split(',')[1];

function opts(storage, over = {}) {
  return {
    store: createStore({ annotation: initialAnnotationState() }),
    storage,
    source: { readMedia: async () => HEIC_B64 },
    fetchImpl: mockFetch(() => jsonRes(contentOf())),
    now: () => FIXED_NOW,
    delay: async () => {},
    gate: makeGate(),
    ...over,
  };
}

const byId = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id);

test('补跑轮同 hash 双 failed：在途合并未失效 → 补跑轮恰 1 次调用 1 次转码（零重复付费）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  await storage.putSticker(makeSticker({
    id: 'm:2',
    ref: { albumId: '1001', mediaStoreId: 2, relativePath: 'p/2.jpg', displayName: '2.jpg' },
    dateAdded: 1_727_000_000_001,
  }));
  const transcodes = [];
  const source = {
    readMedia: async () => HEIC_B64, // 同字节 → 同 hash
    transcodeImage: async (data) => { transcodes.push(data); return JPEG_B64; },
  };
  let failFirstTwo = 2; // 首轮双 400 → 双 failed；补跑轮转成功
  const fetchImpl = mockFetch(() => {
    if (failFirstTwo > 0) {
      failFirstTwo -= 1;
      return { ok: false, status: 400, json: async () => ({}) };
    }
    return jsonRes(contentOf());
  });
  const result = await runAnnotation(opts(storage, { source, fetchImpl }));

  assert.equal(result.stopped, 'empty');
  assert.equal((await storage.queryByStatus('failed')).length, 0, '补跑轮双双转标成功');
  assert.equal(result.reused, 1, '补跑轮后到者经在途合并等首条 done → donor 命中复用');
  assert.equal(fetchImpl.calls.length, 3, '首轮 2 次（首条败后到者自己付费）+ 补跑轮恰 1 次');
  assert.equal(transcodes.length, 3, '转码同频（复用者零转码零调用——inflight 落定即清，陈旧条目不放行）');
});

test('转码分支命中：非白名单字节 → 转码恰 1 次、载荷替换 JPEG、mime 改写 image/jpeg、hash=原图字节', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const transcodes = [];
  const source = {
    readMedia: async () => HEIC_B64,
    transcodeImage: async (data) => { transcodes.push(data); return JPEG_B64; },
  };
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { source, fetchImpl }));

  assert.equal(result.stopped, 'empty');
  assert.deepEqual(transcodes, [HEIC_B64], '转码恰 1 次且输入 = 原字节');
  const url = fetchImpl.calls[0].body.messages[1].content[1].image_url.url;
  assert.equal(url, `data:image/jpeg;base64,${JPEG_B64}`, '载荷替换 + data URL 声明 image/jpeg');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'done');
  assert.equal(row.hash, heicHash(), 'hash 按原图字节（转码前算，存量零漂移）');
  assert.equal(row.mimeType, 'image/jpeg', '库存登记 mime 归相册登记面、不被改写');
  assert.equal(row.lastError, null);
});

test('转码仅一次且跨重试复用：网络类总尝试 4、退避恰 [2000,4000,8000]、四次载荷同一份', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  let transcodes = 0;
  const source = {
    readMedia: async () => HEIC_B64,
    transcodeImage: async () => { transcodes += 1; return JPEG_B64; },
  };
  const fetchImpl = mockFetch(() => Promise.reject(new TypeError('fetch failed')));
  const delays = [];
  const result = await runAnnotation(opts(storage, {
    source,
    fetchImpl,
    delay: async (ms) => { delays.push(ms); },
  }));

  assert.equal(result.stopped, 'empty', 'B34：单图网络类耗尽不再直接 paused（回 pending 等 kick · §2.5/§2.7）');
  assert.equal(transcodes, 1, '转码在重试循环外恰 1 次（载荷跨重试复用）');
  assert.equal(fetchImpl.calls.length, 4, '总尝试 4 = 首试 + 3 重试');
  assert.deepEqual(delays, [2000, 4000, 8000], '退避恰 [2000,4000,8000]');
  for (const call of fetchImpl.calls) {
    assert.equal(payloadOf(call), JPEG_B64, '四次请求同一转码载荷');
  }
  assert.equal((await byId(storage, 'm:1')).status, 'pending', '网络类不计失败');
});

test('donor 命中零转码零请求：同 hash 已 done → 复用三件套，transcodeImage 不被调用', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker({
    id: 'm:99',
    status: 'done', hash: heicHash(), promptVersion: ANNOTATE_PROMPT_VERSION,
    tags: ['借来的'], description: 'd', ocr: 'o', annotationRev: 1,
    dateAdded: 1_726_000_000_000,
  }));
  await storage.putSticker(makeSticker());
  const source = {
    readMedia: async () => HEIC_B64,
    transcodeImage: async () => { throw new Error('donor 命中不应转码'); },
  };
  const fetchImpl = mockFetch(() => { throw new Error('donor 命中不应外呼'); });
  const result = await runAnnotation(opts(storage, { source, fetchImpl }));

  assert.equal(result.stopped, 'empty');
  assert.equal(result.reused, 1);
  assert.equal(fetchImpl.calls.length, 0, '零 API 请求');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'done');
  assert.deepEqual(row.tags, ['借来的'], '复用 donor 三件套');
});

test('能力缺失直送（D11）：源无 transcodeImage → 非白名单字节原样直送、mime 维持登记值（行为与今日一致）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const source = { readMedia: async () => HEIC_B64 }; // fixture/单测注入源形态：能力键缺位
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { source, fetchImpl }));

  assert.equal(result.stopped, 'empty');
  const url = fetchImpl.calls[0].body.messages[1].content[1].image_url.url;
  assert.equal(url, `data:image/jpeg;base64,${HEIC_B64}`, '原字节直送 + 登记 mime（零转码零改）');
  assert.equal((await byId(storage, 'm:1')).status, 'done');
});

test('白名单直送：真 JPEG 字节 → 零转码调用、载荷=原字节（既有 136 done 同类行为）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const source = {
    readMedia: async () => JPEG_B64,
    transcodeImage: async () => { throw new Error('白名单不应转码'); },
  };
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { source, fetchImpl }));

  assert.equal(result.stopped, 'empty');
  assert.equal(payloadOf(fetchImpl.calls[0]), JPEG_B64, '原字节直送');
  assert.equal((await byId(storage, 'm:1')).status, 'done');
  assert.equal((await byId(storage, 'm:1')).hash, sha256Hex(b64Bytes(JPEG_B64)));
});

test('ENOSDK fail-fast（D10）：转码能力在位但系统 <28 → failed 带系统版本文案 + hash 回填、零请求', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const err = new Error('图片转码需要 Android 9+（BitmapFactory HEIF 解码）');
  err.code = 'ENOSDK';
  const source = {
    readMedia: async () => HEIC_B64,
    transcodeImage: async () => { throw err; },
  };
  const fetchImpl = mockFetch(() => { throw new Error('ENOSDK 不应发请求'); });
  const result = await runAnnotation(opts(storage, { source, fetchImpl }));

  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 0, '已知不支持的字节零请求（含补跑轮）');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'failed');
  assert.equal(row.lastError, '图片转码不可用：需 Android 9+（系统版本过低）', 'ENOSDK 专属文案');
  assert.equal(row.hash, heicHash(), 'hash 回填（原图字节 → donor 自愈链不断）');
});

test('转码抛错：failed「图片转码失败：<消息>」+ hash 回填、不入单图重试（零请求零退避）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const source = {
    readMedia: async () => HEIC_B64,
    transcodeImage: async () => { throw new Error('解码失败'); },
  };
  const fetchImpl = mockFetch(() => { throw new Error('转码失败不应发请求'); });
  const delays = [];
  const result = await runAnnotation(opts(storage, {
    source,
    fetchImpl,
    delay: async (ms) => { delays.push(ms); },
  }));

  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 0, '转码失败不发请求');
  assert.deepEqual(delays, [], '不入单图重试循环（同字节必同结果）');
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'failed');
  assert.equal(row.lastError, '图片转码失败：解码失败', '非 ENOSDK → 图片转码失败：<msg>');
  assert.equal(row.hash, heicHash(), 'hash 回填');
});

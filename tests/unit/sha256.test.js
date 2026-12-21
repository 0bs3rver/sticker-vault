/**
 * hash 契约与去重消费（AC-2 面，B2 D5 消费链）：
 * NIST 向量钉死 sha256Hex + 同 hash 复用/在途合并/failed donor 不复用/三件套复制边界。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '../../src/utils/sha256.js';
import { ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

const bytes = (s) => new TextEncoder().encode(s);
const hashOf = (id) => sha256Hex(bytes(`bytes:${id}`));
const FIXED_NOW = 1_727_400_000_000;

// ———— NIST 向量（全文断言） ————

test('NIST 向量：空串 → e3b0c442…b855（全文断言）', () => {
  assert.equal(
    sha256Hex(new Uint8Array(0)),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
});

test('NIST 向量："abc" → ba7816bf…15ad（全文断言）', () => {
  assert.equal(
    sha256Hex(bytes('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('NIST 双块向量：448bit 消息 → 248d6a61…06c1（跨块边界）', () => {
  assert.equal(
    sha256Hex(bytes('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );
});

test('NIST 向量："a" → ca978112…48bb；同输入两次结果稳定', () => {
  const expect = 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb';
  assert.equal(sha256Hex(bytes('a')), expect);
  assert.equal(sha256Hex(bytes('a')), expect);
});

test('输入为 Uint8Array 视图（非独立 buffer）结果一致', () => {
  const buf = new Uint8Array([0, 97, 98, 99, 0]); // 含 abc
  assert.equal(sha256Hex(buf.subarray(1, 4)), sha256Hex(bytes('abc')));
});

// ———— hash 去重消费（1.5 ③④⑤，同字节 → 同 hash） ————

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
  // B18：补相册开行（1001 open:true）——闸①现读下无行 = fail-closed 全滤（:98 起标注用例同过闸）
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
    ...over,
  };
}

test('同字节两条 → fetch 仅 1 次、第二条复制三件套、annotationRev=1、hash 相等', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2'));
  const source = { readMedia: async () => btoa('bytes:1') }; // 同字节 → 同 hash
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { source, fetchImpl, concurrency: 1 }));

  assert.equal(fetchImpl.calls.length, 1, '同内容一次运行只付费一次');
  assert.equal(result.reused, 1);
  const [r1, r2] = (await storage.getAllStickers()).sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const row of [r1, r2]) {
    assert.equal(row.status, 'done');
    assert.equal(row.annotationRev, 1);
    assert.equal(row.hash, hashOf(1), '两条 hash 均回填且相等');
    assert.deepEqual(row.tags, ['摸鱼']);
    assert.equal(row.description, '梗描述');
    assert.equal(row.ocr, '图上字');
  }
});

test('异字节两条 → fetch 2 次（不误复用）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  await runAnnotation(opts(storage, { fetchImpl }));
  assert.equal(fetchImpl.calls.length, 2);
});

test('storage.queryByHash：返回全部同 hash 行，hash:null 不命中', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { hash: 'same' }));
  await storage.putSticker(makeSticker('m:2', { hash: 'same' }));
  await storage.putSticker(makeSticker('m:3', { hash: null }));
  const rows = await storage.queryByHash('same');
  assert.deepEqual(rows.map((r) => r.id).sort(), ['m:1', 'm:2'], '返回全部同 hash 行');
  assert.ok(!rows.some((r) => r.hash === null), 'hash:null 不命中');
  assert.deepEqual(await storage.queryByHash(null), [], 'null 查询恒空');
});

test('同 hash 并发在途合并：fetch 仅 1 次且双双 done', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2'));
  const source = { readMedia: async () => btoa('same-bytes') }; // 同字节 → 同 hash
  let calls = 0;
  let release;
  const fetchImpl = () => {
    calls += 1;
    return new Promise((resolve) => { release = () => resolve(jsonRes(contentOf())); });
  };
  const run = runAnnotation(opts(storage, { source, fetchImpl }));
  await waitUntilRelease(() => release);
  await tick();
  await tick();
  assert.equal(calls, 1, '后到者等待在途合并、不发第二次调用');
  release();
  assert.equal((await run).stopped, 'empty');
  assert.equal(calls, 1, 'fetch 仅 1 次');
  assert.equal((await storage.queryByStatus('done')).length, 2, '双双 done');
});

test('donor 为 failed → recipient 自己调 API 不复用', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  await storage.putSticker(makeSticker('m:2'));
  const source = { readMedia: async () => btoa('same-bytes') };
  const fetchImpl = mockFetch(({ n }) => (n === 1
    ? { ok: false, status: 400, json: async () => ({}) }
    : jsonRes(contentOf())));
  const result = await runAnnotation(opts(storage, { source, fetchImpl, concurrency: 1 }));

  assert.equal(result.stopped, 'empty');
  assert.equal(fetchImpl.calls.length, 2, '两条各调一次（failed donor 不算数）');
  const rows = await storage.getAllStickers();
  assert.equal(rows.find((r) => r.id === 'm:1').status, 'done', '先到者补跑轮命中 donor 自愈（B8 1.5，零新增调用）');
  assert.equal(rows.find((r) => r.id === 'm:2').status, 'done', 'recipient 自己付费标成功（首轮未复用 failed donor）');
});

test('vector/embeddingVersion 不被复制（阶段二各自补算）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', {
    status: 'done', hash: hashOf(2), promptVersion: ANNOTATE_PROMPT_VERSION,
    tags: ['借来的'], description: 'donor 描述', ocr: 'donor 字', annotationRev: 1,
    vector: Float32Array.from([1, 2, 3]), embeddingVersion: 'v1',
  }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => { throw new Error('复用不应外呼'); });
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(fetchImpl.calls.length, 0, '零 API 调用');
  assert.equal(result.reused, 1);
  const row = (await storage.getAllStickers()).find((s) => s.id === 'm:2');
  assert.equal(row.status, 'done');
  assert.deepEqual(row.tags, ['借来的'], '复制三件套');
  assert.equal(row.vector, null, 'vector 不复制');
  assert.equal(row.embeddingVersion, null, 'embeddingVersion 不复制');
  assert.equal(row.annotationRev, 1);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitUntilRelease(getter, label = '先到者发起调用') {
  for (let i = 0; i < 500; i += 1) {
    if (getter()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}

// ———— B11 donor 版本语义四用例（设计 1.3/1.6，断言类 1~4） ————

test('donor 同版复用：夹具 promptVersion=常量 → reused=1 零 API 调用', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', {
    status: 'done', hash: hashOf(2), promptVersion: ANNOTATE_PROMPT_VERSION,
    tags: ['借来的'], description: 'd', ocr: 'o', annotationRev: 1,
  }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => { throw new Error('同版复用不应外呼'); });
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(fetchImpl.calls.length, 0, '零 API 调用');
  assert.equal(result.reused, 1);
  const row = (await storage.getAllStickers()).find((s) => s.id === 'm:2');
  assert.equal(row.status, 'done');
  assert.deepEqual(row.tags, ['借来的']);
});

test('donor 跨版不复用：夹具带旧串 → recipient 自己按新 prompt 付费', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', {
    status: 'done', hash: hashOf(2), promptVersion: 'b10.9',
    tags: ['旧标签'], description: 'd', ocr: 'o', annotationRev: 1,
  }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(fetchImpl.calls.length, 1, '旧版 donor 不复用，自己付费');
  assert.equal(result.reused, 0);
  const row = (await storage.getAllStickers()).find((s) => s.id === 'm:2');
  assert.equal(row.status, 'done');
  assert.deepEqual(row.tags, ['摸鱼'], '新产出非旧标签');
  assert.equal(row.promptVersion, ANNOTATE_PROMPT_VERSION, '新落库快照 = 常量');
});

test('donor 老记录无键不复用：undefined ≠ 常量 → recipient 自己付费', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', {
    status: 'done', hash: hashOf(2),
    tags: ['旧标签'], description: 'd', ocr: 'o', annotationRev: 1,
  }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { fetchImpl }));

  assert.equal(fetchImpl.calls.length, 1, '无键存量记录不复用（保守：宁多付一次调用）');
  assert.equal(result.reused, 0);
  assert.equal((await storage.getAllStickers()).find((s) => s.id === 'm:2').status, 'done');
});

test('force 绕 donor：同版可复用 donor 在库，force:true 仍自己付费（CDP 重标通道）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', {
    status: 'done', hash: hashOf(2), promptVersion: ANNOTATE_PROMPT_VERSION,
    tags: ['借来的'], description: 'd', ocr: 'o', annotationRev: 1,
  }));
  await storage.putSticker(makeSticker('m:2'));
  const fetchImpl = mockFetch(() => jsonRes(contentOf()));
  const result = await runAnnotation(opts(storage, { fetchImpl, force: true }));

  assert.equal(fetchImpl.calls.length, 1, 'force 跳过 donor 查询直接付费');
  assert.equal(result.reused, 0);
  const row = (await storage.getAllStickers()).find((s) => s.id === 'm:2');
  assert.equal(row.status, 'done');
  assert.deepEqual(row.tags, ['摸鱼'], '重标为新产出而非复用三件套');
  assert.equal(row.promptVersion, ANNOTATE_PROMPT_VERSION);
});

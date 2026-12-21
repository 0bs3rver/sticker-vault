/**
 * B11 起跑 ensure 四态用例（版本镜像 annotatePromptVersion，评审 #1 断言类）——
 * 与 annotate.test.js 拆分（实测 321 行超 300 拆分阈值，按设计档 §4 拆分条款拆双测试文件，B4/B6 同款）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, kickAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

const FIXED_NOW = 1_727_400_000_000;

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
    ...over,
  };
}

const byId = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id);

/** 包裹 putMeta 计数（calls 记录每次 [key, value] 写入；fresh() 每测新建 storage，无需还原） */
function countEnsurePuts(storage) {
  const calls = [];
  const origPut = storage.putMeta.bind(storage);
  storage.putMeta = async (k, v) => { calls.push([k, v]); return origPut(k, v); };
  return { calls };
}

test('ensure 缺键（null ≠ 常量）→ putMeta 恰 1 次写常量，镜像落库', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  const { calls } = countEnsurePuts(storage);

  const result = await runAnnotation(opts(storage));
  assert.equal(result.stopped, 'empty');
  assert.deepEqual(calls, [['annotatePromptVersion', ANNOTATE_PROMPT_VERSION]], '缺键首写恰 1 次');
  assert.equal(await storage.getMeta('annotatePromptVersion'), ANNOTATE_PROMPT_VERSION);
});

test('ensure 值不等（旧串）→ putMeta 恰 1 次拉齐到常量', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  await storage.putMeta('annotatePromptVersion', 'b10.9');
  const { calls } = countEnsurePuts(storage);

  const result = await runAnnotation(opts(storage));
  assert.equal(result.stopped, 'empty');
  assert.deepEqual(calls, [['annotatePromptVersion', ANNOTATE_PROMPT_VERSION]], '不等拉齐恰 1 次');
  assert.equal(await storage.getMeta('annotatePromptVersion'), ANNOTATE_PROMPT_VERSION);
});

test('ensure 值相等 → putMeta 0 次（每 run 至多一次、相等不重写）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  await storage.putMeta('annotatePromptVersion', ANNOTATE_PROMPT_VERSION);
  const { calls } = countEnsurePuts(storage);

  const result = await runAnnotation(opts(storage));
  assert.equal(result.stopped, 'empty');
  assert.equal(calls.length, 0, '相等零写入');
  assert.equal((await byId(storage, 'm:1')).status, 'done');
});

test('ensure putMeta 抛错 → 既有 storage 错误类：kick 兜底 state=error reason=storage，条目不动', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker());
  storage.putMeta = async () => { throw new Error('meta 写失败'); };
  const store = createStore({ annotation: initialAnnotationState() });

  await kickAnnotation(opts(storage, { store }));
  const st = store.getState().annotation;
  assert.equal(st.state, 'error');
  assert.equal(st.reason, 'storage');
  assert.equal((await byId(storage, 'm:1')).status, 'pending', '起跑前失败零条目写入');
  assert.equal((await storage.queryByStatus('running')).length, 0, '锁已释放');
});

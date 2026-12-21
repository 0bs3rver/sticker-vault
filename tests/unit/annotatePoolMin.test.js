/**
 * B33 小批 min 语义（AC-I2 边界行）：有效并发 = min(并发参数, 待标数)——
 * 8 条 pending 且不传 concurrency ⇒ 在途峰值 = 8（不因缺省 64 虚开）。
 * 池实现 = src/services/annotatePool.js；缺省常量 = src/services/annotate.js（B33：64）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { createGate } from '../../src/services/annotateGate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

const FIXED_NOW = 1_727_400_000_000;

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

async function fresh() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitUntil(cond, label) {
  for (let i = 0; i < 500; i += 1) { if (cond()) return; await tick(); }
  throw new Error(`等待超时：${label}`);
}

test('小批 min 语义：8 条 pending + 不传 concurrency → 在途峰值 = 8（不因缺省 64 虚开）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 8; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  let open = 0; let peak = 0; const held = [];
  const fetchImpl = () => new Promise((resolve) => { // 挂起 fetch：峰值不依赖 microtask/timer 次序
    open += 1; peak = Math.max(peak, open);
    held.push(() => { open -= 1; resolve(jsonRes(contentOf())); });
  });
  let done = false;
  const run = runAnnotation({
    store: createStore({ annotation: initialAnnotationState() }), storage,
    source: { readMedia: async (id) => btoa(`bytes:${id}`) },
    fetchImpl, now: () => FIXED_NOW, delay: async () => {}, gate: createGate(),
  }).then((r) => { done = true; return r; }); // 不传 concurrency
  await waitUntil(() => held.length === 8, '8 件在途（待标数即上限）');
  assert.equal(open, 8, '在途恰 8、不虚开 64');
  await waitUntil(() => { held.splice(0).forEach((release) => release()); return done; }, '池 drain 完成（有界等待，死锁即失败）');
  assert.equal((await run).stopped, 'empty');
  assert.equal(peak, 8, '峰值 = 待标数 8（min(64, 8) 语义）');
  assert.equal(open, 0, '收尾全部释放（无悬挂在途）');
  assert.equal((await storage.queryByStatus('done')).length, 8);
});

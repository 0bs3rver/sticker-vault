/**
 * 单张重标（B76 · 用例 6.1-6.4 / 6.6-6.8）：不看版本陈旧、不看手改 · 备注与入队同一次写 ·
 * 四条零写拒绝分支（storage / missing / running / 预检）。`kick` 用探针替代真实标注链（本档只验服务契约）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { relabelOne } from '../../src/services/relabelOne.js';
import { ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';
import { initialAnnotationState } from '../../src/services/annotate.js';

const FIXED_NOW = 1_727_400_000_000;

/** 18 字段记录（v2 形状）；基底 = 已标注 done 行 */
function makeSticker(id, over = {}) {
  const n = Number(String(id).slice(2)) || 1;
  return {
    schemaVersion: 2, id,
    ref: { albumId: '1001', mediaStoreId: n, relativePath: `p/${n}.png`, displayName: `${n}.png` },
    hash: `h-${id}`, mimeType: 'image/png', sizeBytes: 100,
    dateAdded: 1_727_000_000_000 + n,
    tags: ['旧标签'], description: '旧描述', ocr: '旧字', userHint: '',
    vector: null, vectorDim: 1024, embeddingVersion: null,
    status: 'done', lastError: null, annotationRev: 1, promptVersion: ANNOTATE_PROMPT_VERSION,
    updatedAt: FIXED_NOW,
    ...over,
  };
}

async function fresh(withVision = true) {
  const storage = await createStorage(new MemoryBackend());
  if (withVision) {
    await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  }
  await storage.putAlbums([{ albumId: '1001', open: true }]);
  return storage;
}

/** kick 探针：只记实参（不跑真实标注 run） */
function kickProbe() {
  const calls = [];
  const kick = (opts) => { calls.push(opts); };
  kick.calls = calls;
  return kick;
}

const SOURCE = { readMedia: async (id) => btoa(`bytes:${id}`) };
const rowById = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id) ?? null;

test('6.1 正常：备注与入队同一次写；kick 收到 { storage, store, force: true }（store 同一引用）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const kick = kickProbe();
  const store = createStore({ annotation: initialAnnotationState() });

  const res = await relabelOne({
    id: 'm:1', userHint: '猫在开会', storage, store, source: SOURCE, now: () => FIXED_NOW, kick,
  });

  assert.equal(res.ok, true);
  const row = await rowById(storage, 'm:1');
  assert.equal(row.status, 'pending', '一次写库即入队（队列即库态）');
  assert.equal(row.userHint, '猫在开会');
  assert.equal(row.updatedAt, FIXED_NOW, 'updatedAt 取注入时钟');
  assert.equal(res.record.userHint, '猫在开会', '回执带写后的记录（视图据此刷新 store）');
  assert.equal(row.tags[0], '旧标签', '入队零改内容字段（重标落库才换）');
  assert.equal(kick.calls.length, 1, 'kick 恰一次');
  assert.equal(kick.calls[0].store, store, 'store 与入参同一引用（标注页进度回灌）');
  assert.equal(kick.calls[0].storage, storage);
  assert.equal(kick.calls[0].force, true, 'force=1 ⇒ 跳过 donor 复用，备注与最新提示词真被问到模型');
});

test('6.2 备注框留空：userHint="" 且仍入队（清备注也是一次重标意图）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { userHint: '旧备注' }));
  const res = await relabelOne({ id: 'm:1', userHint: '', storage, source: SOURCE, now: () => FIXED_NOW, kick: kickProbe() });
  assert.equal(res.ok, true);
  const row = await rowById(storage, 'm:1');
  assert.equal(row.userHint, '');
  assert.equal(row.status, 'pending');
});

test('6.3 边界：首尾空格与换行落库前 trim（落库值与请求块同源）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const res = await relabelOne({
    id: 'm:1', userHint: '  猫在开会\n', storage, source: SOURCE, now: () => FIXED_NOW, kick: kickProbe(),
  });
  assert.equal(res.ok, true);
  assert.equal((await rowById(storage, 'm:1')).userHint, '猫在开会');
});

test('6.4 不看陈旧、不看手改：版本已最新 + annotationRev=3 仍照常入队', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { annotationRev: 3, promptVersion: ANNOTATE_PROMPT_VERSION }));
  const kick = kickProbe();
  const res = await relabelOne({
    id: 'm:1', userHint: '猫在开会', storage, source: SOURCE, now: () => FIXED_NOW, kick,
  });
  assert.equal(res.ok, true, '判据⑪ ①：用户主动点即明确意图');
  assert.equal((await rowById(storage, 'm:1')).status, 'pending');
  assert.equal(kick.calls.length, 1);
});

test('6.6 在途 running：拒绝（running）、库内零写、kick 未调用', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { status: 'running', userHint: '旧备注' }));
  const before = JSON.stringify(await storage.getAllStickers());
  const kick = kickProbe();

  const res = await relabelOne({
    id: 'm:1', userHint: '猫在开会', storage, source: SOURCE, now: () => FIXED_NOW, kick,
  });

  assert.deepEqual(res, { ok: false, reason: 'running' });
  assert.equal(JSON.stringify(await storage.getAllStickers()), before, '零写（备注不被在途写回覆盖）');
  assert.equal(kick.calls.length, 0);
});

test('6.7 id 不在库：拒绝（missing）、零写不复活、kick 未调用', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:9'));
  const kick = kickProbe();

  const res = await relabelOne({
    id: 'm:1', userHint: '猫在开会', storage, source: SOURCE, now: () => FIXED_NOW, kick,
  });

  assert.deepEqual(res, { ok: false, reason: 'missing' });
  assert.deepEqual((await storage.getAllStickers()).map((s) => s.id), ['m:9'], '不复活写');
  assert.equal(kick.calls.length, 0);
});

test('6.8 未配 AI 服务：拒绝（vision-config）、零写、kick 未调用', async () => {
  const storage = await fresh(false);
  await storage.putSticker(makeSticker('m:1', { userHint: '旧备注' }));
  const kick = kickProbe();

  const res = await relabelOne({
    id: 'm:1', userHint: '猫在开会', storage, source: SOURCE, now: () => FIXED_NOW, kick,
  });

  assert.deepEqual(res, { ok: false, reason: 'vision-config' });
  assert.equal((await rowById(storage, 'm:1')).userHint, '旧备注', '零写');
  assert.equal((await rowById(storage, 'm:1')).status, 'done', '状态零改');
  assert.equal(kick.calls.length, 0);
});

test('预检另两因：无读图能力 ⇒ readMedia；无 storage ⇒ storage（均零写零 kick）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1', { userHint: '旧备注' }));
  const kick = kickProbe();

  const noRead = await relabelOne({
    id: 'm:1', userHint: '猫在开会', storage, source: {}, now: () => FIXED_NOW, kick,
  });
  assert.deepEqual(noRead, { ok: false, reason: 'readMedia' });

  const noStorage = await relabelOne({
    id: 'm:1', userHint: '猫在开会', storage: null, source: SOURCE, now: () => FIXED_NOW, kick,
  });
  assert.deepEqual(noStorage, { ok: false, reason: 'storage' });

  assert.equal((await rowById(storage, 'm:1')).userHint, '旧备注', '零写');
  assert.equal(kick.calls.length, 0);
});

test('存储 I/O 失败：读／写抛错都归 storage（零入队、零 kick，不冒泡成未处理拒绝）', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const kick = kickProbe();

  const origPut = storage.putSticker.bind(storage);
  storage.putSticker = async () => { throw new Error('IDB abort'); }; // 写失败（配额／事务中止等价面）
  const failedWrite = await relabelOne({ id: 'm:1', userHint: '猫在开会', storage, source: SOURCE, kick });
  storage.putSticker = origPut;
  assert.deepEqual(failedWrite, { ok: false, reason: 'storage' }, '写失败不谎报成功');
  assert.equal((await rowById(storage, 'm:1')).status, 'done', '零入队');
  assert.equal(kick.calls.length, 0);

  const origRead = storage.getAllStickers.bind(storage);
  storage.getAllStickers = async () => { throw new Error('IDB read failed'); }; // 读失败
  const failedRead = await relabelOne({ id: 'm:1', userHint: '猫在开会', storage, source: SOURCE, kick });
  storage.getAllStickers = origRead;
  assert.deepEqual(failedRead, { ok: false, reason: 'storage' });
  assert.equal(kick.calls.length, 0);
});


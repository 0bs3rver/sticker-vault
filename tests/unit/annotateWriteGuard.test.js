/**
 * B35 写回协调守卫（AC-I1~I10 的主判据面）：守卫语义 / J1 清空 × 在途 run / J2 导入 × 在途 run /
 * 新 run 门 / runLibraryMutation 语义 / 失效率行为 + 反证样本（no-op 守卫 ⇒ J1/J2 必判红 = 判别力证明）。
 * 判别点 = `annotateItem.js` 的 running 占位写（设计档坐标 `:59` · 现行 `:72`；旧 `stillRunning` 唯一拦不住的写）：
 * 注入点 = 包装 `gate.admitItem`（设计档坐标 `annotatePool.js:76` · 现行 `:78`，早于占位写）做可控挂起。
 * 全用例零墙钟睡眠：可编程 fetch / 假时钟 gate / MemoryBackend / opts.writeGuard 注入。
 * 设计档 = docs/design/v1-write-coordination-design.md §6（AC-I2~I5 · AC-I7 · AC-I10）· §7 用例表。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnnotation, initialAnnotationState } from '../../src/services/annotate.js';
import { terminalFailure } from '../../src/services/annotateFailure.js';
import { createGate } from '../../src/services/annotateGate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';
import { createWriteGuard, getWriteGuard, runLibraryMutation } from '../../src/services/annotateWriteGuard.js';
import { buildBackupDoc, importBackup, serializeBackup } from '../../src/services/backup.js';

const FIXED_NOW = 1_727_400_000_000;
const ENGINE_CONTENT = JSON.stringify({ tags: ['引擎值'], description: '引擎描述', ocr: '' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

/** 每个用例一个新区闸门（不跨用例污染）——假时钟 ⇒ 冷却零耗时；rand()=0 ⇒ 退避读数确定 */
function makeGate() {
  return createGate({ now: () => FIXED_NOW, delay: async () => {}, rand: () => 0 });
}

/** 17 字段记录（B1 §1.2 形状 · 范式 = tests/unit/annotatePool.test.js:28-37） */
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

/** run 注入面（store / source 桩 / 假时钟 / 零耗时 delay / 假闸门） */
function mkOpts(storage, over = {}) {
  return {
    store: createStore({ annotation: initialAnnotationState(), stickers: [] }),
    storage,
    source: { readMedia: async (id) => btoa(`bytes:${id}`) },
    fetchImpl: () => Promise.resolve(jsonRes(ENGINE_CONTENT)),
    now: () => FIXED_NOW,
    delay: async () => {},
    gate: makeGate(),
    ...over,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitUntil(cond, label) {
  for (let i = 0; i < 2000; i += 1) { if (await cond()) return; await tick(); }
  throw new Error(`等待超时：${label}`);
}

/** 起 run 并把已在途条目挂在池的 `admitItem` 上（= 已取件、`:59` 占位写尚未落） */
async function startHeldAtAdmit(storage, { writeGuard, n }) {
  const gate = makeGate();
  const realAdmit = gate.admitItem;
  const arrivals = [];
  gate.admitItem = () => new Promise((res) => arrivals.push(() => res(realAdmit())));
  const opts = mkOpts(storage, { gate, writeGuard, concurrency: n });
  const runPromise = runAnnotation(opts);
  await waitUntil(() => arrivals.length === n, `${n} 条已取件（停在 :59 之前）`);
  return { opts, runPromise, release: () => arrivals.splice(0).forEach((r) => r()) };
}

/** 起 run 并把已在途条目挂在 fetch 上（= `:59` 占位写已落、停在出境前） */
async function startHeldAtEgress(storage, { writeGuard, n }) {
  const held = [];
  const fetchImpl = () => new Promise((res) => held.push(() => res(jsonRes(ENGINE_CONTENT))));
  const opts = mkOpts(storage, { fetchImpl, writeGuard, concurrency: n });
  const runPromise = runAnnotation(opts);
  await waitUntil(async () => (await storage.queryByStatus('running')).length === n, `${n} 条占位写已落（停在出境前）`);
  return { opts, runPromise, release: () => held.splice(0).forEach((r) => r()) };
}

/** no-op 守卫 = 修复前行为（等价「无守卫」）——反证样本用 */
const NOOP_GUARD = { epoch: () => 0, stale: () => false, isMutating: () => false, beginMutation: () => {}, endMutation: () => {} };

/** 清空临界区（runLibraryMutation 包住 = 生产 dataSafety.doClear 的同形剧本） */
function clearVia(storage, store, guard) {
  return runLibraryMutation(async () => {
    await storage.clearAnnotationData();
    store.setState({ stickers: [], annotation: initialAnnotationState() });
  }, { guard });
}

const byId = async (storage, id) => (await storage.getAllStickers()).find((s) => s.id === id);

/** 备份文档（三行同 id · 与 seed 同代数）：`buildBackupDoc` → `serializeBackup` */
function backupText(ids, over = {}) {
  return serializeBackup(buildBackupDoc({
    records: ids.map((id) => ({
      id, hash: 'h-local', tags: ['备份标签'], description: '备份描述', ocr: '',
      status: 'done', lastError: null, annotationRev: 1, updatedAt: FIXED_NOW, promptVersion: null, ...over,
    })),
  }));
}

// ── 守卫语义与编排（AC-I2 · AC-I7）────────────────────────────────────

test('AC-I2 守卫语义：纪元只增 / stale 判定 / 变更锁深度 / 无纪元 fail-open / 会话单例', () => {
  const g = createWriteGuard();
  assert.equal(g.epoch(), 0);
  assert.equal(g.isMutating(), false);
  assert.equal(g.stale(0), false, '同纪元 ⇒ 未失效');
  assert.equal(g.stale(null), false, 'fail-open（null）');
  assert.equal(g.stale(undefined), false, 'fail-open（undefined）');
  g.beginMutation();
  assert.equal(g.epoch(), 1, 'begin ⇒ epoch + 1');
  assert.equal(g.isMutating(), true);
  assert.equal(g.stale(0), true, '纪元失配 ⇒ 失效');
  assert.equal(g.stale(1), false, '新纪元 ⇒ 未失效');
  g.beginMutation();
  assert.equal(g.epoch(), 2, '嵌套 begin 亦 +1');
  assert.equal(g.isMutating(), true, '深度计数：两次 begin 后仍真');
  g.endMutation();
  assert.equal(g.isMutating(), true, '只退一层');
  g.endMutation();
  assert.equal(g.isMutating(), false, '两次 end 后为假');
  assert.equal(getWriteGuard(), getWriteGuard(), '会话单例恒同引用');
});

test('AC-I7 runLibraryMutation：取锁期间 isMutating 真 / 返回后假 / 透传返回值 / 异常路径复锁', async () => {
  const g = createWriteGuard();
  let inside = null;
  const ret = await runLibraryMutation(async () => { inside = g.isMutating(); return 42; }, { guard: g });
  assert.equal(inside, true, '临界区内 isMutating 为真');
  assert.equal(ret, 42, '透传 fn 的返回值');
  assert.equal(g.isMutating(), false, '返回后复锁');
  assert.equal(g.epoch(), 1);
  await assert.rejects(() => runLibraryMutation(async () => { throw new Error('boom'); }, { guard: g }), /boom/);
  assert.equal(g.isMutating(), false, '异常路径亦复锁（finally）');
  assert.equal(g.epoch(), 2);
});

test('用例表·正常｜健康 run 零代价：无库级变更 ⇒ epoch 不变 · stale 恒假 · 六条全 done', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 6; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const writeGuard = createWriteGuard();
  const result = await runAnnotation(mkOpts(storage, { writeGuard, concurrency: 6 }));
  assert.equal(result.stopped, 'empty');
  assert.equal(writeGuard.epoch(), 0, '无变更 ⇒ 纪元不动');
  assert.equal((await storage.queryByStatus('done')).length, 6);
});

// ── J1：清空 × 在途 run（AC-I3 · 判别点 = :59 占位写）────────────────

test('AC-I3 J1 清空 × 在途 run：库内零复活（running/done/store 全零）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 6; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const writeGuard = createWriteGuard();
  const run = await startHeldAtAdmit(storage, { writeGuard, n: 6 });
  assert.equal((await storage.queryByStatus('running')).length, 0, '前置：尚无占位写落库（窗口确在 :59 之前）');
  await clearVia(storage, run.opts.store, writeGuard);
  run.release();
  assert.equal((await run.runPromise).stopped, 'empty');
  assert.equal((await storage.getAllStickers()).length, 0, '库内零行');
  assert.equal((await storage.queryByStatus('running')).length, 0, 'running 0');
  assert.equal((await storage.queryByStatus('done')).length, 0, 'done 0');
  assert.equal(run.opts.store.getState().stickers.length, 0, 'store 保持空态');
});

test('AC-I5 CS-A 反证 J1：no-op 守卫 ⇒ 六条经 :59 占位写复活（判别力证明）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 6; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const run = await startHeldAtAdmit(storage, { writeGuard: NOOP_GUARD, n: 6 });
  await clearVia(storage, run.opts.store, NOOP_GUARD);
  run.release();
  await run.runPromise;
  assert.equal((await storage.getAllStickers()).length, 6, '无守卫 ⇒ 复活：库内 6 行');
  assert.equal((await storage.queryByStatus('done')).length, 6, '六条落 done（旧 stillRunning 拦不住 :59 占位写）');
  assert.equal((await storage.queryByStatus('running')).length, 0, '成功写随后把 running 落 done');
});

// ── J2：导入 × 在途 run（AC-I4 等代数 · 引擎值不落库）────────────────

test('AC-I4 J2 导入 × 在途 run（等代数「保留本机」）：引擎标注值零落库 ∧ 代数未变', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 3; i += 1) {
    await storage.putSticker(makeSticker(`m:${i}`, { hash: 'h-local', tags: ['本机标签'], description: '本机描述', annotationRev: 1 }));
  }
  const writeGuard = createWriteGuard();
  const run = await startHeldAtEgress(storage, { writeGuard, n: 3 });
  await runLibraryMutation(() => importBackup({ storage, text: backupText(['m:1', 'm:2', 'm:3']) }), { guard: writeGuard });
  run.release();
  await run.runPromise;
  for (const id of ['m:1', 'm:2', 'm:3']) {
    const row = await byId(storage, id);
    assert.deepEqual(row.tags, ['本机标签'], `${id} 引擎标注值未落库`);
    assert.equal(row.description, '本机描述');
    assert.equal(row.annotationRev, 1, '代数未变');
  }
  // 自愈断言：残留 running 由下一次 kick 的归位翻回 pending 后标完（不自锁）
  await runAnnotation(mkOpts(storage, { writeGuard, concurrency: 3 }));
  assert.equal((await storage.queryByStatus('running')).length, 0, '残留 running 已被归位自愈');
});

test('AC-I5 CS-A 反证 J2：no-op 守卫 ⇒ 在途成功写覆盖本机值（主判据首条判红）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 3; i += 1) {
    await storage.putSticker(makeSticker(`m:${i}`, { hash: 'h-local', tags: ['本机标签'], description: '本机描述', annotationRev: 1 }));
  }
  const run = await startHeldAtEgress(storage, { writeGuard: NOOP_GUARD, n: 3 });
  await runLibraryMutation(() => importBackup({ storage, text: backupText(['m:1', 'm:2', 'm:3']) }), { guard: NOOP_GUARD });
  run.release();
  await run.runPromise;
  const row = await byId(storage, 'm:1');
  assert.deepEqual(row.tags, ['引擎值'], '无守卫 ⇒ 覆盖发生（引擎值落库）');
  assert.equal(row.status, 'done');
});

test('AC-I4-nonreg 恢复路（文件代数高）：逐字段 = 备份 ∧ 覆盖 0（非本批修复信号）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 3; i += 1) {
    await storage.putSticker(makeSticker(`m:${i}`, { hash: 'h-local', tags: ['本机标签'], description: '本机描述', annotationRev: 0 }));
  }
  const writeGuard = createWriteGuard();
  const run = await startHeldAtEgress(storage, { writeGuard, n: 3 });
  await runLibraryMutation(() => importBackup({ storage, text: backupText(['m:1', 'm:2', 'm:3']) }), { guard: writeGuard });
  run.release();
  await run.runPromise;
  for (const id of ['m:1', 'm:2', 'm:3']) {
    const row = await byId(storage, id);
    assert.deepEqual(row.tags, ['备份标签'], `${id} 恢复内容 = 备份`);
    assert.equal(row.description, '备份描述');
    assert.equal(row.annotationRev, 1);
  }
});

// ── AC-I10 新 run 门（CS-C 反证落点）──────────────────────────────────

test('AC-I10 新 run 门：变更临界区内起 run ⇒ 返回 null ∧ 库内零新写（临界区外照常起轮）', async () => {
  const storage = await fresh();
  for (let i = 1; i <= 6; i += 1) await storage.putSticker(makeSticker(`m:${i}`));
  const writeGuard = createWriteGuard();
  writeGuard.beginMutation();
  let ret;
  try {
    ret = await runAnnotation(mkOpts(storage, { writeGuard, concurrency: 6 }));
  } finally {
    writeGuard.endMutation();
  }
  assert.equal(ret, null, '门挡下：返回 null（未起 run）');
  assert.equal((await storage.queryByStatus('pending')).length, 6, '六条原样 pending');
  assert.equal((await storage.queryByStatus('running')).length, 0);
  assert.equal((await storage.queryByStatus('done')).length, 0);
  const ret2 = await runAnnotation(mkOpts(storage, { writeGuard, concurrency: 6 }));
  assert.notEqual(ret2, null, '临界区外照常起 run（门只在锁内挡）');
  assert.equal(ret2.stopped, 'empty');
  assert.equal((await storage.queryByStatus('done')).length, 6);
});

// ── 用例表边界/错误面 ────────────────────────────────────────────────

test('用例表·错误｜失效条目不再出境：attempt 1 后变更 ⇒ 无第二次外呼 · 不写终态', async () => {
  const storage = await fresh();
  await storage.putSticker(makeSticker('m:1'));
  const writeGuard = createWriteGuard();
  let calls = 0;
  const fetchImpl = () => { calls += 1; return Promise.reject(new TypeError('断网')); };
  const result = await runAnnotation(mkOpts(storage, {
    fetchImpl, writeGuard,
    delay: () => runLibraryMutation(async () => {}, { guard: writeGuard }), // 首次退避等待期间发生库级变更
  }));
  assert.equal(result.stopped, 'empty');
  assert.equal(calls, 1, '变更后 attempt 2 被 stale 早退拦下（零第二次出境）');
  assert.equal((await storage.queryByStatus('running')).length, 1, '残留 running（本 run 不再写终态）');
});

test('用例表·错误｜失效 run 的终态写被拦：变更后 terminalFailure 零写入', async () => {
  const storage = await fresh();
  const writeGuard = createWriteGuard();
  await storage.putSticker(makeSticker('m:1', { status: 'running', hash: 'h' }));
  const item = await byId(storage, 'm:1');
  writeGuard.beginMutation(); // epoch 1 ⇒ runEpoch 0 失效
  const ctx = { storage, now: () => FIXED_NOW, publish: async () => {}, parseStreak: 0, writeGuard, runEpoch: 0 };
  await terminalFailure(ctx, item, 'h', 'refusal', { status: 400 }, 0); // B75：第 6 参 attempt（终态 attempts = attempt + 1）
  const row = await byId(storage, 'm:1');
  assert.equal(row.status, 'running', '失效终态写被拦（不落 failed）');
  assert.equal(row.lastError, null);
  writeGuard.endMutation();
});

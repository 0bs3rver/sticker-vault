/**
 * B77 延迟样本池与冷却基数（egress 设计 §2.2 · AC-2）：只收成功样本 / 中位与 clamp 逐字搬移 / 会话级生命周期。
 * 池是纯对象（`push` / `medianMs` / `coolBaseMs` / `size`），经 `createGate({ cooling })` 注入；
 * 取样条件在 `settleEgress`（本档后半段经闸门驱动，AC-2 的剧本即此）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSamplePool,
  SAMPLE_POOL,
  COOL_MIN_MS,
  COOL_MAX_MS,
} from '../../src/services/annotateGateCooling.js';
import { createGate } from '../../src/services/annotateGate.js';

const FIXED_NOW = 1_727_400_000_000;

/** 确定性闸门：假时钟 + rand=0（样本池经注入，便于直接读 `medianMs` / `coolBaseMs`） */
function gateWith(cooling) {
  return createGate({ now: () => FIXED_NOW, delay: async () => {}, rand: () => 0, cooling });
}

test('空池（冷启动）：medianMs null · 冷却基数 2000（= COOL_MIN_MS · 不假设 p50）', () => {
  const pool = createSamplePool();
  assert.equal(pool.size(), 0);
  assert.equal(pool.medianMs(), null);
  assert.equal(COOL_MIN_MS, 2000);
  assert.equal(COOL_MAX_MS, 60000);
  assert.equal(pool.coolBaseMs(), COOL_MIN_MS);
  assert.equal(pool.coolBaseMs(), 2000, '无成功样本证据 ⇒ 取下限档，阶梯 [1,2,4] 负责增长（egress §2.2 · D8）');

  const nanPool = createSamplePool();
  nanPool.push(NaN); // 直接入池的非有限数：同一 `Number.isFinite` 守卫 ⇒ 仍取 COOL_MIN_MS
  assert.equal(nanPool.coolBaseMs(), COOL_MIN_MS);
});

test('中位算法逐字搬移：奇数取中 · 偶数取两中均值四舍五入', () => {
  const odd = createSamplePool();
  for (const ms of [3000, 1000, 2000]) odd.push(ms);
  assert.equal(odd.medianMs(), 2000, '奇数条数：排序后取中');

  const even = createSamplePool();
  even.push(1000);
  even.push(1001);
  assert.equal(even.medianMs(), 1001, '偶数条数：Math.round((1000 + 1001) / 2)');
});

test('冷却基数 = clamp(2 × p50, 2000, 60000)', () => {
  const low = createSamplePool();
  low.push(500); // 2 × 500 = 1000 < 2000
  assert.equal(low.coolBaseMs(), COOL_MIN_MS);

  const high = createSamplePool();
  high.push(40000); // 2 × 40000 = 80000 > 60000
  assert.equal(high.coolBaseMs(), COOL_MAX_MS);

  const mid = createSamplePool();
  mid.push(12600);
  assert.equal(mid.coolBaseMs(), 25200, 'p50 = 12.6s ⇒ 基数 ≈ 25.2s（不再是被截尾打满的 60s）');
});

test('池长上限 200：写满丢最旧', () => {
  const pool = createSamplePool();
  assert.equal(SAMPLE_POOL, 200);
  for (let i = 0; i < SAMPLE_POOL; i += 1) pool.push(1000);
  pool.push(5000);
  assert.equal(pool.size(), SAMPLE_POOL, '上限 200');
  assert.equal(pool.medianMs(), 1000, '最旧一条被丢，中位仍是 1000');
});

test('AC-2 只收成功样本：100 次 settleEgress（10 次 ok 12000ms + 90 次失败 60000ms）⇒ p50 12000 · 基数 24000', () => {
  const cooling = createSamplePool();
  const gate = gateWith(cooling);
  gate.beginRun({ pendingN: 0 });
  for (let i = 0; i < 10; i += 1) gate.settleEgress({ fetched: true, ok: true, ms: 12000, attempt: 0 });
  for (let i = 0; i < 90; i += 1) gate.settleEgress({ fetched: true, ok: false, cls: 'parse', ms: 60000, attempt: 0 });
  gate.settleEgress({ fetched: true, ok: true, ms: NaN, attempt: 0 }); // 既有守卫：ms 非有限数不入池

  assert.equal(cooling.size(), 10, '池只收那 10 条成功样本');
  assert.equal(cooling.medianMs(), 12000, '失败样本不得进入中位');
  assert.equal(cooling.coolBaseMs(), 24000, '基数跟随健康延迟，不跟随打满的超时窗');
  assert.equal(gate.snapshot().reqMedianMs, 12000, '状态行读数与池同源');
});

test('会话级生命周期：beginRun 不清样本池与冷却基数（保护状态跨 run 保留）', () => {
  const cooling = createSamplePool();
  const gate = gateWith(cooling);
  gate.beginRun({ pendingN: 5 });
  gate.settleEgress({ fetched: true, ok: true, ms: 12000, attempt: 0 });
  gate.beginRun({ pendingN: 5 });
  assert.equal(cooling.size(), 1, '新一轮样本池不清空');
  assert.equal(gate.snapshot().reqMedianMs, 12000, '新一轮仍读同一份会话级样本');
});

test('AC-2 全失败轮：100 次失败结算零成功样本 ⇒ 池空 · 冷却基数 2000（旧值 30000 在此红）', () => {
  const cooling = createSamplePool();
  const gate = gateWith(cooling);
  gate.beginRun({ pendingN: 0 });
  for (let i = 0; i < 100; i += 1) gate.settleEgress({ fetched: true, ok: false, cls: 'network', ms: 60000, attempt: 0 });

  assert.equal(cooling.size(), 0, '失败样本一条也不入池');
  assert.equal(cooling.medianMs(), null, '池空：连中位都没有');
  assert.equal(cooling.coolBaseMs(), COOL_MIN_MS, '无健康延迟证据 ⇒ 2000，而非 30000 中档');
  assert.equal(gate.snapshot().reqMedianMs, null, '状态行中位段隐去，与池同源');
});

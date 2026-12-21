/**
 * B74 建 · B75 扩：请求日志单测（设计 `v1-request-log-design.md` §5 RL-AC-1 / RL-AC-2 · §3.2）：
 * 环形 1000 / 丢最旧 + `dropped` 计数 / 两类条目的字段（尝试十一字段 · 终态七字段）/ 文档四项计数 / 文件名 / 导出编排。
 * 固定时刻按本地时间构造 ⇒ 文件名断言与本机时区无关。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOG_CAP,
  appendEntry,
  snapshotRequests,
  droppedCount,
  clearRequestLog,
  requestLogEntry,
  terminalLogEntry,
  buildLogDoc,
  serializeLog,
  logFileName,
  exportRequestLog,
} from '../../src/services/requestLog.js';

/** 本地 2026-10-27 23:21:00（用本地构造器 ⇒ 格式化结果不随测试机时区变化） */
const FIXED = new Date(2026, 9, 27, 23, 21, 0).getTime();
const FILE_NAME = 'sticker-vault-requestlog-20261027-232100.json';

test('环形缓冲：1001 条入 → 保留 1000、丢最旧、顺序保持、dropped 计 1（RL-AC-1）', () => {
  clearRequestLog();
  assert.equal(LOG_CAP, 1000, '单点常量 = 1000');
  for (let i = 0; i < 1001; i += 1) appendEntry({ seq: i });

  const list = snapshotRequests();
  assert.equal(list.length, 1000, '上限 1000');
  assert.equal(list[0].seq, 1, '最旧一条（seq 0）被丢');
  assert.equal(list[999].seq, 1000, '顺序保持（第 2…1001 条）');
  assert.equal(droppedCount(), 1, '每丢一条计一次（导出文件自证不完整）');
  clearRequestLog();
});

test('快照不与内部数组共享（导出不持内部引用）；清空后归零含 dropped（§1.3 R8）', () => {
  clearRequestLog();
  appendEntry({ seq: 0 });

  const snap = snapshotRequests();
  snap.push({ seq: 99 });
  assert.equal(snapshotRequests().length, 1, '改快照不污染缓冲');
  assert.notEqual(snapshotRequests(), snapshotRequests(), '每次快照都是新数组');

  clearRequestLog();
  for (let i = 0; i < LOG_CAP + 1; i += 1) appendEntry({ seq: i }); // 挤出 1 条 ⇒ dropped 非零才有判别力
  assert.equal(droppedCount(), 1, '前置：确有丢弃');

  clearRequestLog();
  assert.deepEqual(snapshotRequests(), [], '清空（单测隔离用）');
  assert.equal(droppedCount(), 0, '丢弃计数与缓冲同生命周期');
});

test('requestLogEntry：status 三判定 + 十一字段（§1.2 · B77 增 phases）', () => {
  const atMs = FIXED;
  const at = new Date(atMs).toISOString();

  // 成功 ⇒ 200（归一口径：成功路径不回传原状态码）
  const ok = requestLogEntry({
    id: 'm:123', attempt: 0, settled: { fetched: true, ok: true, cls: null, ms: 1234, err: null }, atMs, effort: 'max',
  });
  assert.deepEqual(ok, {
    kind: 'attempt', at, id: 'm:123', attempt: 0, status: 200, cls: null, ms: 1234, effort: 'max', errName: null, timedOut: false, phases: null,
  }, '十一字段逐字（phases 未传 ⇒ null）');

  // ① err.status 是数字 ⇒ 记该值
  const overload = requestLogEntry({
    id: 'm:1', attempt: 1, settled: { fetched: true, ok: false, cls: 'overload', ms: 900, err: { status: 429 } }, atMs, effort: 'max',
  });
  assert.equal(overload.status, 429);
  assert.equal(overload.cls, 'overload');
  assert.equal(overload.attempt, 1);
  assert.equal(overload.errName, null, '无 name 的错误对象 ⇒ errName null');

  // ② 解析类 ⇒ 200（响应已到、只是解析失败；err 上无 status）
  const parse = requestLogEntry({
    id: 'm:1', attempt: 2, settled: { fetched: true, ok: false, cls: 'parse', ms: 50, err: new Error('标注返回解析失败') }, atMs,
  });
  assert.equal(parse.status, 200, '解析类必在 2xx 响应之后');
  assert.equal(parse.cls, 'parse');
  assert.equal(parse.effort, null, '未给 effort ⇒ null（非 DeepSeek 端点）');
  assert.equal(parse.errName, 'Error', '指纹取错误 name（不取 errMsg ⇒ 不泄端点 URL · R6）');
  assert.equal(parse.timedOut, false, '普通错误不算超时');

  // ③ 未收到响应（超时 / 中断 / 网络）⇒ 0
  const network = requestLogEntry({
    id: 'm:1', attempt: 3, settled: { fetched: true, ok: false, cls: 'network', ms: 60004, err: { status: undefined, name: 'AbortError', timedOut: true } }, atMs, effort: 'max',
  });
  assert.equal(network.status, 0);
  assert.equal(network.ms, 60004, 'ms = 本次往返实测（60004 与 60s 超时同量级）');
  assert.equal(network.timedOut, true, 'B77：只认出口改写的 err.timedOut 标记（不判错误名）');
});

test('terminalLogEntry：终态七字段逐字（§1.2）', () => {
  const entry = terminalLogEntry({ id: 'm:7', atMs: FIXED, outcome: 'pending', stage: 'gate', reason: 'budget', attempts: 0 });
  assert.deepEqual(entry, {
    kind: 'terminal',
    at: new Date(FIXED).toISOString(),
    id: 'm:7',
    outcome: 'pending',
    stage: 'gate',
    reason: 'budget',
    attempts: 0,
  }, '终态七字段逐字');
});

test('文档形状与文件名（RL-AC-2 · §1.5）', () => {
  const entries = [{
    kind: 'attempt', at: 'x', id: 'm:1', attempt: 0, status: 200, cls: null, ms: 10, effort: 'max', errName: null, timedOut: false,
  }];
  const doc = buildLogDoc({ entries, appVersion: '0.10.11', now: FIXED, dropped: 0 });
  assert.equal(doc.format, 'sticker-vault-request-log');
  assert.equal(doc.formatVersion, 1);
  assert.equal(doc.appVersion, '0.10.11');
  assert.equal(doc.exportedAt, FIXED);
  assert.equal(doc.counts.entries, entries.length, 'counts.entries = entries.length');
  assert.equal(doc.counts.attempts, 1, 'kind=attempt 一条');
  assert.equal(doc.counts.terminals, 0);
  assert.equal(doc.counts.dropped, 0);
  assert.deepEqual(doc.entries, entries);
  assert.equal(serializeLog(doc), JSON.stringify(doc), '序列化 = 无缩进 JSON');

  assert.equal(logFileName(FIXED), FILE_NAME);

  // 边界：空日志照常成文（§6「空日志导出」）
  const empty = buildLogDoc({ entries: [], appVersion: '0.10.11', now: FIXED, dropped: 0 });
  assert.equal(empty.counts.entries, 0);
  assert.equal(empty.counts.attempts, 0, '空数组 ⇒ 零尝试（`kind` 缺省不计的反面：这里根本没有条目）');
  assert.equal(empty.counts.terminals, 0);
  assert.deepEqual(empty.entries, []);
});

test('counts 按 kind 逐字分计；kind 缺省或其它值只进 entries（§2.1）', () => {
  const entries = [
    { kind: 'attempt', id: 'm:1' },
    { kind: 'terminal', id: 'm:1' },
    { id: 'm:1' }, // 旧形状 / 无 kind ⇒ 不进任一档
    { kind: 'attempt', id: 'm:2' },
  ];
  const doc = buildLogDoc({ entries, appVersion: '0.10.11', now: FIXED, dropped: 3 });
  assert.equal(doc.counts.entries, 4);
  assert.equal(doc.counts.attempts, 2);
  assert.equal(doc.counts.terminals, 1);
  assert.equal(doc.counts.dropped, 3, 'dropped 直取入参（不可由 entries 算出）');
});

test('exportRequestLog：snapshot → build（dropped 取 droppedCount）→ serialize → name（§2.1）', () => {
  clearRequestLog();
  appendEntry(requestLogEntry({
    id: 'm:1', attempt: 0, settled: { fetched: true, ok: true, cls: null, ms: 5, err: null }, atMs: FIXED, effort: 'max',
  }));

  const out = exportRequestLog({ appVersion: '0.10.11', now: FIXED });
  assert.equal(out.count, 1);
  assert.equal(out.name, FILE_NAME);
  const doc = JSON.parse(out.text);
  assert.equal(doc.format, 'sticker-vault-request-log');
  assert.equal(doc.counts.entries, 1);
  assert.equal(doc.counts.attempts, 1);
  assert.equal(doc.counts.terminals, 0);
  assert.equal(doc.counts.dropped, 0);
  assert.equal(doc.entries[0].id, 'm:1');
  assert.equal(doc.entries[0].effort, 'max');

  // 溢出后导出：dropped 走 droppedCount() 单点来源（丢掉的条目不在 entries 里 ⇒ 算不出来 · §2.1）
  for (let i = 0; i < LOG_CAP; i += 1) appendEntry({ seq: i }); // 总 1001 条 ⇒ 挤掉最旧 1 条
  const spill = JSON.parse(exportRequestLog({ appVersion: '0.10.11', now: FIXED }).text);
  assert.equal(spill.counts.entries, LOG_CAP);
  assert.equal(spill.counts.dropped, 1, '导出文件自证不完整');
  clearRequestLog();
});

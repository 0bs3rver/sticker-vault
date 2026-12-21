/**
 * 请求日志（B74 建 · B75 扩 · 设计档 `v1-request-log-design.md` §1/§2 · 唯一定义处）：
 * 两类条目写进同一个内存环形缓冲、靠 `kind` 区分——**尝试**（每次真出境一条）与**终态**（每图每次写库一条）。
 * 同数组的理由：成功与失败的**交错时序本身就是证据**（「前 50 张全成，之后全 429」= 限流起点 · §1.2 R3）。
 * 环形上限 1000、重启即弃——诊断是当场需求，重启后那些请求已不在语境里；溢出每丢一条 `dropped += 1`，
 * 导出文档自证不完整（`counts.dropped`）。
 * 边界：不落持久层（`src/services/storage.js` 那条库：零 schema 变更、零写放大 · §1.3）·
 * 不记请求/响应体 / Key / URL / 图片内容（§7；错误指纹用 `errName` + `timedOut` 替代 `errMsg` · R6）。
 * 本模块纯函数 + 模块级缓冲，零 IO、零 DOM；记录点唯一 = `src/services/annotateItem.js` 重试循环与七出口（§1.4）。
 */

/** 环形上限（单点常量 · §1.3：一轮量级 ≈ 待标张数 + 外呼次数 ≈ 440 条 ⇒ 300 一轮内即截断，1000 ≈ 两轮余量） */
export const LOG_CAP = 1000;

/** 导出文档格式标识与版本（与备份文件格式互不相干：日志不进备份 · §7） */
const LOG_FORMAT = 'sticker-vault-request-log';
const LOG_FORMAT_VERSION = 1;

/** 环形缓冲（进程内唯一；写满丢最旧） */
let entries = [];

/** 本会话累计丢弃条数（与缓冲同生命周期：`clearRequestLog` 一并清零 · §1.3 R8） */
let droppedTotal = 0;

/** 追加一条（两类共用）；超上限丢最旧并累计 `droppedTotal`（顺序保持 · §1.3） */
export function appendEntry(entry) {
  entries.push(entry);
  const overflow = entries.length - LOG_CAP;
  if (overflow > 0) {
    entries.splice(0, overflow);
    droppedTotal += overflow;
  }
}

/** 浅拷贝快照（导出用；调用方改不到内部数组 · §1.3） */
export function snapshotRequests() {
  return entries.slice();
}

/** 本会话累计丢弃数（`counts.dropped` 的单点来源 · §2.1） */
export function droppedCount() {
  return droppedTotal;
}

/** 清空缓冲与丢弃计数（单测隔离用 · §2.1） */
export function clearRequestLog() {
  entries = [];
  droppedTotal = 0;
}

/**
 * 一次外呼 → 尝试条目（纯函数 · 十一字段）。`status` 三条判定（§1.2）：
 * ① `err.status` 是数字 ⇒ 记该值（非 2xx 的唯一来源，`src/services/annotateEgress.js:47-53`）；
 * ② 解析类 ⇒ 记 `200`（`res.ok` 为假已在 `:47` 先抛，`AnnotationParseError` 只可能出自其后的响应面解析）；
 * ③ 其余失败（超时 / 中断 / 网络，未收到响应）⇒ 记 `0`；成功 ⇒ 记 `200`（归一口径：成功路径不回传原状态码）。
 * `timedOut` 与 `src/services/annotateGate.js` 的 `timeouts` 读同一枚标记（`err.timedOut` · B77 起不判错误名）；
 * `phases` 直通 `settled.phases`（三段相位语义归 `v1-annotate-egress-resilience-design.md` §2.5，本档不重述）。
 * @param {{ id: string, attempt: number, settled: object, atMs: number, effort?: 'max'|null }} args
 */
export function requestLogEntry({ id, attempt, settled, atMs, effort = null }) {
  const errStatus = settled?.err?.status;
  const errName = settled?.err?.name ?? null;
  let status;
  if (typeof errStatus === 'number') status = errStatus;
  else if (settled?.cls === 'parse') status = 200;
  else status = settled?.ok ? 200 : 0;
  return {
    kind: 'attempt',
    at: new Date(atMs).toISOString(),
    id,
    attempt,
    status,
    cls: settled?.cls ?? null,
    ms: settled?.ms ?? 0,
    effort: effort ?? null,
    errName,
    timedOut: settled?.err?.timedOut === true,
    phases: settled?.phases ?? null,
  };
}

/**
 * 单图终态 → 终态条目（纯函数 · 七字段 · §1.2）。
 * `outcome` 由调用方按「与写进库的 `status` 逐字相等」给出；`attempts` 的口径见 §1.2（单一来源 = 重试循环变量）。
 * @param {{ id: string, atMs: number, outcome: 'done'|'failed'|'pending', stage: string, reason: string, attempts: number }} args
 */
export function terminalLogEntry({ id, atMs, outcome, stage, reason, attempts }) {
  return {
    kind: 'terminal',
    at: new Date(atMs).toISOString(),
    id,
    outcome,
    stage,
    reason,
    attempts,
  };
}

/**
 * 组导出文档（§1.5 形状 · `now` 可传函数或毫秒数，与 `src/services/backup.js` 同形）。
 * `counts.attempts` / `counts.terminals` 由 `entries` 按 `kind` **逐字相等**现算（`'attempt'` / `'terminal'`；
 * `kind` 缺省或其它值的条目只进 `counts.entries`）；`counts.dropped` 直取入参 ——
 * 被丢的条目已经不在 `entries` 里，不可能由数组算出（§2.1）。缺省不落 0：填 0 等于谎报「没丢」。
 * @param {{ entries?: object[], appVersion?: string|null, now?: number|(() => number), dropped: number }} args
 *   `dropped` **必填**（单点来源 = `droppedCount()`，由 `exportRequestLog` 传入）：漏传时该键不进文档，读的人分不清「没丢」与「没记」。
 */
export function buildLogDoc({ entries: list = [], appVersion = null, now = Date.now, dropped } = {}) {
  const countOf = (kind) => list.filter((e) => e.kind === kind).length;
  return {
    format: LOG_FORMAT,
    formatVersion: LOG_FORMAT_VERSION,
    appVersion,
    exportedAt: typeof now === 'function' ? now() : now,
    counts: {
      entries: list.length,
      attempts: countOf('attempt'),
      terminals: countOf('terminal'),
      dropped,
    },
    entries: list,
  };
}

/** 文档 → 文本（纯 · JSON 无缩进：诊断要按 `status` / `cls` / `outcome` 筛与聚合，机器可读优先 · §1.5） */
export function serializeLog(doc) {
  return JSON.stringify(doc);
}

/** 时间 → 日志文件名（本地时区 `sticker-vault-requestlog-YYYYMMDD-HHmmss.json` · 与备份文件名同形 · §1.5） */
export function logFileName(now = Date.now) {
  const d = new Date(typeof now === 'function' ? now() : now);
  const p = (n) => String(n).padStart(2, '0');
  return `sticker-vault-requestlog-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
}

/** 导出编排：snapshot → build（`dropped: droppedCount()`）→ serialize → name（零落盘；落盘由调用方注入 · §2.3） */
export function exportRequestLog({ appVersion = null, now = Date.now } = {}) {
  const list = snapshotRequests();
  const doc = buildLogDoc({ entries: list, appVersion, now, dropped: droppedCount() });
  return { name: logFileName(now), text: serializeLog(doc), count: list.length };
}

/**
 * 单图标注执行链（B3 1.5/1.8，从 annotate.js 拆出——实测 418 行超 300 拆分阈值，按设计档 §4 追加拆分；B18 实测 301 行（含末尾空行 302）≥300 再拆失败处置段 → annotateFailure.js）：
 * ① running 落库 → ② 取字节/hash（F4 读取类独立第五类；取字节经 stickerSource 派发，B50 §2.6）→ ③ 同 hash 在途合并 →
 * ④ queryByHash 查 donor（B11：force 真时跳过）→ ⑤ 复用或视觉调用 → ⑥ 失败终态带 hash → ⑦ 终态守卫（F3 不复活）。
 * ctx = run 作用域上下文（storage/source/now/fetchImpl/delay/config/inflight/计数/publish）；
 * opts 第三可选参（B11 1.4）：opts.force 真 → 跳过 ④ donor 直接付费标注，缺省 falsy = 零行为变。
 * B18 1.3 闸②：callVision 在标注请求链内唯一出境口（ctx.fetchImpl）紧前现读复验相册开放态，album-closed → 该图写回 pending（不 failed 不暂停 · TOCTOU 收口）。
 * B34 §4 越阈预案：callVision（含 Retry-After 解析）已移入 `annotateEgress.js`（本档并入出境许可后实测 314 > 300 ⇒ 拆档），本档 import 之。
 * B30 D6：ctx.timing?.({stage,ms}) 六段只读打点（read/hash/transcode/request/parse/write）；缺省 undefined = 零行为变（仅加打点，逻辑逐字零改）。
 * B34：出境前过共享准入闸门（`ctx.gate.admitEgress/settleEgress` · 重试预算 + 熔断冷却）；重试类加 `overload`（429/503）；
 * 退避基数 [2000,4000,8000] 不变、由闸门加抖动并尊重 `Retry-After`；闸门拒绝（预算耗尽/硬停）⇒ 该图回 pending。
 * B35：写回守卫接入——条目顶 / attempt 循环顶过 `ctx.writeGuard` stale 早退；五处写回守卫换 `mayWrite`
 *（未因库级变更失效 ∧ `stillRunning`）。设计档 = docs/design/v1-write-coordination-design.md §2/§3。
 * B75：请求日志两类条目——尝试（记录行包「出境 + 解析」，`settled` 已反映解析结果；`settled.fetched` 为真才记）+
 * 七出口终态（失败面经 `annotateFailure.writeTerminal`，写库与记录同一次完成）——只观测，不动重试/熔断/超时语义。
 */
import { sha256Hex } from '../utils/sha256.js';
import { hashOfId } from './stickerId.js';
import { readBytesFor } from './stickerSource.js';
import {
  parseAnnotationContent,
  classifyError,
  isEndpointSupportedImage,
  reasoningEffortFor,
  ANNOTATE_PROMPT_VERSION,
} from './annotateFormat.js';
import { transcodeFailure, terminalFailure, writeTerminal } from './annotateFailure.js';
import { getSessionGate } from './annotateGate.js';
import { callVision } from './annotateEgress.js';
import { appendEntry, requestLogEntry, terminalLogEntry } from './requestLog.js';
import { isHidden, whenVisible } from './annotateVisibility.js';

/**
 * 单图重试退避（B8 1.5）：2s/4s/8s 三档，attempt < 3 才续（总尝试 4 = 首试 + 3 重试，D6 取裁决区间上限）；
 * 仅 network|overload|parse（B34：429/503 单列 overload 并入可重试类；refusal/config 归类零改——重试必然无效）。
 * 退避走可注入 ctx.delay，时长由闸门算（基数不变 + 抖动 / Retry-After · B34 §2.3）。
 */
const RETRY_DELAYS_MS = [2000, 4000, 8000];

const egressMsOf = (phases) => (phases?.head ?? 0) + (phases?.body ?? 0); // B77 §2.5：出境耗时 = 已走相位之和（含 head + body，不含 local）

/** B30 D6：只读六段打点（缺省 ctx.timing=undefined → 零行为变） */
function emitStage(ctx, stage, ms) {
  if (typeof ctx.timing === 'function') ctx.timing({ stage, ms });
}

/** base64 → 字节（atob 抛错并入 1.5 ② 读取类终态） */
export function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** 终态守卫（F3 / 1.5 ⑦）：落库写前复核记录仍在库（running 期间被删 → 放弃本次落库，不复活） */
export async function stillRunning(storage, id) {
  const rows = await storage.queryByStatus('running');
  return rows.some((r) => r.id === id);
}

/**
 * 写回许可（B35）：未因库级变更失效 ∧ 该 id 仍在 running（⑦ 终态守卫的升级版 = 纪元复核 + 归属复核）。
 * 变更后本轮快照条目的回写一律失效；`ctx.runEpoch` 缺失（直驱 processOne 的既有测试）走 fail-open。
 * @returns {Promise<boolean>}
 */
export async function mayWrite(ctx, id) {
  if (ctx.writeGuard?.stale(ctx.runEpoch)) return false;
  return stillRunning(ctx.storage, id);
}

/**
 * 单图全链（1.5 ①-⑦）。attempted：run 内一图只取一次——① 落库异常等未分类失败留在 pending 时
 * 不被当轮重取（防批循环空转悬挂；下轮 kick/归位照常续跑）。
 */
export async function processOne(item, ctx, opts = {}) {
  if (ctx.writeGuard?.stale(ctx.runEpoch)) return; // B35：库级变更后本条目零动作（含 ① 的 running 占位写）
  const { storage, source, now } = ctx;
  ctx.gate = ctx.gate ?? getSessionGate(); // B34：闸门缺省回退会话单例（直驱 processOne 的既有测试不 TypeError）
  ctx.processed += 1;
  ctx.attempted.add(item.id);
  await storage.putSticker({ ...item, status: 'running', updatedAt: now() }); // ①

  let b64;
  let hash;
  let supported;
  try {
    const tRead = now();
    try {
      // ② 取原字节：stickerSource 派发（m: → readMedia(mediaId)；f: → readStickerFile({ fileName })）；B8 1.4 口径零改
      b64 = await readBytesFor(item, source);
    } finally {
      emitStage(ctx, 'read', now() - tRead); // B30 D6：读取抛错也出 read（失败路径只出 read）
    }
    const tHash = now();
    const bytes = b64ToBytes(b64);
    hash = hashOfId(item.id) ?? sha256Hex(bytes); // D4：f: 记录的 hash 即 id 的 hex，不必重算（省一遍全量字节哈希）
    supported = isEndpointSupportedImage(bytes); // ② 同一次 atob 嗅探（B8 1.2/D5：白名单四格式）
    emitStage(ctx, 'hash', now() - tHash);
  } catch {
    // F4：读取/解码/哈希抛错 → 该图 failed、不重试不留 running、hash 不回填
    ctx.parseStreak = 0; // 非解析类事件清零（F6）
    if (await mayWrite(ctx, item.id)) {
      // 出口 1 读取失败（B75 §1.4）：hash 缺省 = 不写该键（本出口今日就不回填 hash）
      await writeTerminal(ctx, { item, outcome: 'failed', stage: 'read', reason: 'read', attempts: 0, lastError: '图片读取失败' });
    }
    return;
  }

  const annotate = async () => {
    if (!opts.force) { // B11 1.4：force 真跳过 donor 查询（CDP 重标通道），缺省行为与今日逐点相同
      const donor = await findDonor(ctx, hash, item.id); // ④
      if (donor) {
        await reuseWrite(ctx, item, donor, hash); // ⑤ 复用复制三件套（零 API 调用、零转码）
        return;
      }
    }
    await annotateAndWrite(ctx, item, hash, b64, supported); // ⑤ 未命中 → 转码判定 + 视觉调用
  };

  // ③ 同 hash 在途合并：后到者等先到者完成后重查 donor（donor 失败了自己照常付费标）
  const inflight = ctx.inflight.get(hash);
  if (inflight) {
    await inflight.catch(() => {});
    await annotate();
    return;
  }
  const task = annotate();
  ctx.inflight.set(hash, task);
  try {
    await task;
  } finally {
    // 落定即清（B8 补跑轮交互）：残留的已 settle 条目会让补跑轮二次入链者跳过等待 →
    // 查 donor 时首条尚在途 → miss → 重复转码重复付费（在途合并与 donor 复用成对才零调用）
    ctx.inflight.delete(hash);
  }
}

/** ④ donor = 同 hash 已 done、非自身且 promptVersion 等于当前版本常量的记录（老记录无键 = 不复用，B11 1.3） */
async function findDonor(ctx, hash, selfId) {
  const rows = await ctx.storage.queryByHash(hash);
  return rows.find((r) => r.id !== selfId && r.status === 'done'
    && r.promptVersion === ANNOTATE_PROMPT_VERSION) ?? null;
}

/** ⑤ 复用（donor 命中 · 零 API 调用零转码）：本路径的成功段集合 = read/hash/write（无 request/parse）——设计档「成功路径必出五段」指视觉成功路径 */
async function reuseWrite(ctx, item, donor, hash) {
  if (!(await mayWrite(ctx, item.id))) return; // ⑦ 终态守卫
  const tWrite = ctx.now();
  const at = ctx.now(); // 写库 updatedAt 与终态条目 at 同一时刻
  await ctx.storage.putSticker({
    ...item,
    promptVersion: ANNOTATE_PROMPT_VERSION,
    hash,
    tags: donor.tags,
    description: donor.description,
    ocr: donor.ocr,
    status: 'done',
    annotationRev: 1,
    lastError: null,
    updatedAt: at,
  });
  ctx.reused += 1;
  ctx.parseStreak = 0; // 任一 done 落库清零（F6——复用写同清）
  await ctx.publish();
  emitStage(ctx, 'write', ctx.now() - tWrite);
  // 出口 2 donor 复用（B75 §1.4）：未出境 ⇒ 零尝试条目、终态 attempts = 0
  appendEntry(terminalLogEntry({ id: item.id, atMs: at, outcome: 'done', stage: 'reuse', reason: 'reused', attempts: 0 }));
}

/**
 * 视觉调用（1.3 + B8 1.2/1.5）：格式不支持 ∧ 能力在位 → 转码一次（donor 未命中后、首次视觉调用前；
 * 载荷跨重试复用不重复转码，mime 改写 image/jpeg）；能力缺失 → 原字节直送（D11）；
 * 转码失败 → 就地 failed 不入单图重试（D10）。单图重试 2s/4s/8s 共 3 次（总尝试 4，仅 network|overload|parse）。
 */
async function annotateAndWrite(ctx, item, hash, b64, supported) {
  let payload = b64;
  let payloadItem = item;
  if (!supported && typeof ctx.source.transcodeImage === 'function') {
    try {
      const tTranscode = ctx.now();
      payload = await ctx.source.transcodeImage(b64);
      emitStage(ctx, 'transcode', ctx.now() - tTranscode); // 仅转码产出成功时发（口径「命中」= 产出结果；失败路径走 transcodeFailure 不发）
      payloadItem = { ...item, mimeType: 'image/jpeg' }; // mime 改写：data URL 声明与字节一致（B8 1.2）
    } catch (err) {
      await transcodeFailure(ctx, item, hash, err); // D10：零请求、不入重试循环、hash 回填
      return;
    }
  }
  let reqMs = 0; // B30：request 段跨重试累计（§1.3「POST 往返 + 重试累计」· 每图一条）
  let parseMs = 0; // B30：parse 段跨重试累计（每图一条）
  for (let attempt = 0; ; attempt += 1) {
    if (ctx.writeGuard?.stale(ctx.runEpoch)) return; // B35：本轮已失效 ⇒ 不再出境/重试（本图止）
    if (isHidden()) await whenVisible(); // B40 停车点②：页面不可见 ⇒ 停在出境前（重试退避到期亦不外呼）
    let parsed;
    let content;
    // B34：出境许可（熔断冷却 + 半开探测 + 重试预算）；被拒 ⇒ 该图回 pending（硬停则置 ctx.paused）· B77 §2.6：attempt > 0 取重试额度（票据回带 pool 供退还归池）
    const permit = await ctx.gate.admitEgress({ retry: attempt > 0 }); // 许可票据（false = 被拒）；结算时原样回传
    if (!permit) {
      await egressRejected(ctx, item, hash, attempt);
      return;
    }
    let settled = { fetched: false, ok: false, cls: null, ms: 0, err: null, phases: null };
    try {
      // B75 §1.4：记录行只包「出境 + 解析」——它的 finally 先于下面的 catch 跑，
      // 尝试条目因此先入数组、终态条目后入（父侧裁定 A：「最后一次尝试 → 终局」的次序本身是证据）
      try {
        const tEgress = ctx.now();
        try {
          const out = await callVision(ctx, payloadItem, payload); // B77 §2.5：返回 {content, phases}
          content = out.content;
          settled = { fetched: true, ok: true, cls: null, ms: egressMsOf(out.phases), err: null, phases: out.phases };
        } catch (err) {
          settled = { // 闸② albumClosed 未真出境 ⇒ fetched:false ⇒ 闸门退还该次预算（§2.7）
            fetched: err?.albumClosed !== true,
            ok: false,
            cls: err?.albumClosed === true ? null : classifyError(err),
            ms: egressMsOf(err?.phases), // B77 §2.5：失败路径 ms 同样取已走相位之和
            err,
            phases: err?.phases ?? null, // 失败尝试的相位由出口挂在错误上（外层 catch 统一挂载）
          };
          throw err;
        } finally {
          reqMs += ctx.now() - tEgress; // callVision 抛错（超时往返）亦计入 request 段
          ctx.gate.settleEgress({ ...settled, attempt, permit }); // B34：每次外呼结算（预算/熔断/读数）· 位置与入参零改
        }
        const tParse = ctx.now();
        try {
          parsed = parseAnnotationContent(content);
        } catch (err) {
          // 解析失败先反映进 settled 再抛（B75 §1.4）：这条记录必须说「解析失败」，不是「200 / 无分类」
          settled = { ...settled, ok: false, cls: 'parse', err };
          throw err;
        } finally {
          parseMs += ctx.now() - tParse;
        }
      } finally {
        // B75 请求日志（§1.4）：唯一记录点——真出境才记（settled.fetched 假 = 闸② 未出境，记了就是假记录）
        if (settled.fetched) {
          appendEntry(requestLogEntry({ id: item.id, attempt, settled, atMs: ctx.now(), effort: reasoningEffortFor(ctx.config) }));
        }
      }
    } catch (err) {
      if (err?.albumClosed === true) {
        // 闸②分流（B18）：相册已关 → 写回 pending（不 failed、不计失败、不暂停、lastError 不写）→ 本图止；
        // 关闭者留库不传（D6），重勾后下一既有 kick 放行恢复、零重标（D7）；单图止不拖批
        if (await mayWrite(ctx, item.id)) {
          // 出口 5 相册已关（B75 §1.4）：未出境 ⇒ attempts = attempt（首试即关 ⇒ 0）；hash 缺省 = 不写该键
          await writeTerminal(ctx, { item, outcome: 'pending', stage: 'gate', reason: 'albumClosed', attempts: attempt });
        }
        return;
      }
      const cls = classifyError(err);
      // B34：overload（429/503）并入可重试类；退避走闸门（基数 2s/4s/8s 不变 + 抖动 / Retry-After）
      if ((cls === 'network' || cls === 'overload' || cls === 'parse') && attempt < RETRY_DELAYS_MS.length) {
        await ctx.delay(ctx.gate.retryDelayMs(RETRY_DELAYS_MS[attempt], err));
        continue;
      }
      emitStage(ctx, 'request', reqMs); // 终态：累计段仍发（诊断面）
      emitStage(ctx, 'parse', parseMs);
      await terminalFailure(ctx, item, hash, cls, err, attempt); // 出口 6：本次已真出境 ⇒ 终态 attempts = attempt + 1
      return;
    }
    emitStage(ctx, 'request', reqMs); // 成功：累计段（每图一条）
    emitStage(ctx, 'parse', parseMs);
    // 成功路径：写库/发布异常上抛（allSettled 吸收，残留 running 由下次 kick 归位）——不误判为请求类重试
    if (!(await mayWrite(ctx, item.id))) return; // ⑦ 终态守卫
    const tWrite = ctx.now();
    const at = ctx.now(); // 写库 updatedAt 与终态条目 at 同一时刻
    await ctx.storage.putSticker({
      ...item,
      promptVersion: ANNOTATE_PROMPT_VERSION,
      hash,
      status: 'done',
      tags: parsed.tags,
      description: parsed.description,
      ocr: parsed.ocr,
      annotationRev: 1,
      lastError: null,
      updatedAt: at,
    });
    ctx.parseStreak = 0; // 任一 done 落库清零（F6）
    await ctx.publish();
    emitStage(ctx, 'write', ctx.now() - tWrite);
    // 出口 7 成功写入（B75 §1.4）：publish 之后补一行记录（本路保留自己的写库段 = 带着打点与计数）
    appendEntry(terminalLogEntry({ id: item.id, atMs: at, outcome: 'done', stage: 'write', reason: 'ok', attempts: attempt + 1 }));
    return;
  }
}

/** B34：出境许可被拒（预算耗尽 / 硬停）⇒ 该图回 pending 不 failed、不写 lastError；硬停经闸门置 ctx.paused（§3） */
async function egressRejected(ctx, item, hash, attempt) {
  const stopReason = ctx.gate.snapshot().stopReason; // 出口 4 的唯一判据（§1.10：不另设判据、不读 budgetHit）
  if (stopReason && !ctx.paused) ctx.paused = { reason: stopReason, error: null }; // 置位留在调用处、写库之前（与今日同序）
  if (await mayWrite(ctx, item.id)) {
    // 出口 4 闸门拒发（B75 §1.4）：被拒那一次没有出境 ⇒ attempts = attempt（首试即拒 ⇒ 0，第 k 次被拒 ⇒ k）
    await writeTerminal(ctx, { item, hash, outcome: 'pending', stage: 'gate', reason: stopReason ? 'stop' : 'budget', attempts: attempt });
  }
}

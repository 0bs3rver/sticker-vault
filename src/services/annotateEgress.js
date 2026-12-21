/**
 * 单图出境段（B34 §4 越阈预案拆分 · 同 B3 D11 先例）：`callVision` 与 `Retry-After` 解析自 annotateItem.js 移出，
 * 逻辑逐字零改（annotateItem 并入 B34 出境许可后实测 314 行 > 300 阈值 ⇒ 按设计档 §4 预案拆本档）。
 * 闸② 记录开放现读复验（B18 · TOCTOU 收口 · B50 双形状：f: 恒开放）与闸② 否决错误随 `callVision` 同宿——album-closed 标志位由
 * annotateItem 的 annotateAndWrite catch 首位分流（先于 classifyError，不进单图重试、不改错误五分类）。
 * B77（`v1-annotate-egress-resilience-design.md` §2.1/§2.3/§2.5）：计时器只在真出境前一刻 arm（本地准备段不吃超时预算）；
 * 读体段只分「我方中止 / 字节不是 JSON」；出口把「计时器已中止」改写成 `{name:'AbortError', timedOut:true}`
 * （全树唯一超时事实：分类 / timeouts 计数 / 日志 timedOut 三处读同一枚标记）；
 * 三段相位 local/head/body —— 成功随返回值带出，失败挂 `err.phases`（外层 catch 统一挂载，四条失败出口都带）。
 */
import { isRecordOpen } from './albumOpen.js';
import {
  AnnotationParseError,
  buildChatRequest,
  extractContent,
  ANNOTATE_PROMPT_VERSION,
} from './annotateFormat.js';

/** B34：`Retry-After` 上限（= 冷却阶梯天花板 · §2.8），防服务端给超大值 */
const RETRY_AFTER_CAP = 120000;

/** 闸② 否决错误（B18 · 模块内私有）：albumClosed 标志位供 annotateAndWrite catch 首位分流 */
function albumClosedError() {
  const err = new Error('album closed');
  err.albumClosed = true;
  return err;
}

/** B34：服务端 `Retry-After` 解析（仅秒数形式；HTTP-date 忽略 → null），上限 RETRY_AFTER_CAP（§2.3） */
function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (text === '') return null;
  const secs = Number(text);
  if (!Number.isFinite(secs) || secs < 0) return null;
  return Math.min(Math.round(secs * 1000), RETRY_AFTER_CAP);
}

/**
 * 请求侧一次调用：本地准备（组请求体 + 闸② 现读复验）→ arm 超时控制器 → 出境 → 读体。
 * 返回 `{content, phases}`；失败时抛错，错误对象带同一份 `phases`（`err.phases`）。
 */
export async function callVision(ctx, item, b64) {
  const phases = {}; // 三段相位：未走过的相位省略该键，不填 0（§2.5）
  const controller = new AbortController(); // 建控制器，但先不上计时器
  let timer = null;
  try {
    const tLocal = ctx.now(); // phases.local 起点 = 进 callVision
    const { url, init } = buildChatRequest(item, b64, ctx.config, controller.signal); // 组请求体：属 local 段
    // 闸② fetch 前现读复验（B18 · TOCTOU 收口）：复验 resolve 与下方 fetchImpl 调用同一同步段——
    // 取消事件属宏任务插不进微任务链；复验读取后才提交的取消按在途论（承诺句2 如实覆盖）
    const albums = await ctx.storage.getAlbums();
    phases.local = ctx.now() - tLocal; // 先落 local 值 ⇒ albumClosed 出口也带 local
    if (!isRecordOpen(albums, item)) throw albumClosedError();
    timer = setTimeout(() => controller.abort(), ctx.timeoutMs); // B77 §2.3：只在真出境前一刻 arm
    let json;
    try { // 内层 catch = 超时改写（只包 fetchImpl 与读体段 · §2.1）
      const tHead = ctx.now();
      let res;
      try {
        res = await ctx.fetchImpl(url, init); // 标注请求链内唯一出境口（B18 复验行紧邻其前 · 单图重试每次尝试均过闸②）
      } finally {
        phases.head = ctx.now() - tHead; // fetch 一落定就写：拿到响应头 / 中止 / reject 三种都算（§2.5）
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        const retryAfterMs = parseRetryAfterMs(res.headers); // B34：尊重服务端 Retry-After（§2.3）
        if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
        throw err;
      }
      const tBody = ctx.now();
      try { // phases.body：响应头到手 → res.json() 落定
        try {
          json = await res.json();
        } catch (raw) {
          if (controller.signal.aborted) throw raw; // 读体段中止 ⇒ 交给出口统一改写（§2.1）
          throw new AnnotationParseError(); // 真·解析失败（字节不是合法 JSON · 1.8）
        }
      } finally {
        phases.body = ctx.now() - tBody;
      }
    } catch (raw) {
      // 非中止 / 服务端已回话（带数字 status，如 429/503）⇒ 原样上抛，由外层挂 phases
      if (!controller.signal.aborted || typeof raw?.status === 'number') throw raw;
      const err = new Error('egress timeout');
      err.name = 'AbortError'; // 供人读与日志 errName 展示
      err.timedOut = true; // 机器判据：timeouts 计数与日志 timedOut 读这一处（§2.1）
      err.cause = raw; // 原始错误（不落日志、不外传）
      err.phases = phases; // 规范化错误也带相位（外层还会再挂一份，同一对象）
      throw err;
    }
    const usage = json?.usage; // B11 1.5：对象时 console 记录（显式键，缺失零日志，零 schema 改）
    if (usage && typeof usage === 'object') {
      console.info('标注 usage', { promptVersion: ANNOTATE_PROMPT_VERSION, ...usage });
    }
    return { content: extractContent(json), phases }; // §2.5：成功时相位随返回值带出
  } catch (raw) {
    // 外层统一挂载（包住整个函数体含本地准备段）：albumClosed · 真坏 JSON · 内层超时 · fetch 平台拒绝 四条出口都带相位
    if (raw && typeof raw === 'object') raw.phases = phases;
    throw raw;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

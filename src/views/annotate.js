/**
 * 标注页（B1 占位转正）：进度 + 失败数 + 一键重试 + 继续（设计 1.6 / §9 选择器与文案定案）。
 * 订阅约定：render 先退订上次监听再订阅（模块级 unsubscribe 护栏，路由反复进出不泄漏）；
 * DOM 更新一律按需重查当前容器（hashchange 重渲后旧处理函数也能刷到新元素）；
 * 例外：B23 重标按钮单点取用（refresh 置态与点击绑定共用同一引用，见其上方注释）。
 * 进页即 kick（覆盖「配好配置后回来开标」场景）。
 * B34：`running` 分支并入降级可见性（已标/单请求中位/重试 + 降速/预算耗尽追加锚 · 设计 §2.6 · 取代声明⑥）——
 * `paused`/`idle`/`error` 三态文案与选择器逐字不动。
 * B34 终态可见性：预算耗尽正常收尾（idle ∧ budgetHit ∧ 余项 pending）⇒ 诚实预算行（不落兜底「等待标注…」）；
 * `#btn-resume` 可见判据抽为 `resumeVisible`（paused ∨ 该终态）——设计 §2.6 / AC-I13③。
 * B23：旧版标注重标入口——提示行 + 按钮 + 原生 confirm，计数由 staleLabelSplit 从 store 现算（零新会话态字段）。
 */
import { kickAnnotation, retryFailed } from '../services/annotate.js';
import { staleLabelSplit, relabelStale } from '../services/annotateRelabel.js';
import { helpBtn, helpBody, bindHelp } from '../ui/help.js';

/** 模块级退订护栏：上次 render 的监听先退订再订阅 */
let unsubscribe = null;

/**
 * 「继续标注」按钮可见性（B34 §2.6 终态可见性 · AC-I13③）：paused 态，或 idle 且开放域还有待标条目。
 * B46：后一条件不再要求 budgetHit —— 预算耗尽只是其中一种停因；run 因库级变更等原因静默收尾时，
 * 同样有「还有活没干完」，不能因为不是预算档就把唯一入口藏起来（B40 AC-W2 走查命中的死态即此）。
 * 与 paused 互斥（state 单值）。
 */
export function resumeVisible(a) {
  if (a.state === 'paused') return true;
  return a.state === 'idle' && (a.queued ?? 0) > 0;
}

/** 状态行映射（§9，优先级从上到下）：唯一 #annotate-status，互斥单行 */
export function statusText(a) {
  if (a.state === 'error') {
    if (a.reason === 'storage') return '本地存储不可用';
    if (a.reason === 'vision-config') return '未配置 Vision：请在设置页保存 API 地址与模型名';
    if (a.reason === 'readMedia') return '图片读取未就绪（原生能力待 Phase B）';
    return '';
  }
  if (a.state === 'paused') {
    if (a.reason === 'network') return '已暂停：网络或服务暂不可用，恢复后自动继续';
    if (a.reason === 'hidden') return '已暂停：应用不在前台，回到应用后自动继续'; // B40：不可见即显式暂停
    if (a.reason === 'config') return `已暂停：${a.error ?? ''}，修复后点「继续」`;
    if (a.reason === 'parse-storm') return '已暂停：标注返回持续解析失败，请检查端点与模型后点「继续」';
    return '';
  }
  if (a.state === 'running') {
    const total = a.total ?? 0;
    const done = a.done ?? 0;
    const parts = [`已标 ${done}/${total}`];
    // 无样本（reqMedianMs === null）⇒ 整段「单请求中位 Xs」省略，不得渲染 `null/1000 = 0s`
    if (typeof a.reqMedianMs === 'number') parts.push(`单请求中位 ${a.reqMedianMs / 1000}s`);
    parts.push(`外呼 ${a.egress ?? 0} 次`); // B77 §2.5：预算进度常驻
    parts.push(`重试 ${a.retries ?? 0} 次`);
    // B68：括号内容另起一行（用换行符 + CSS white-space:pre-line）—— 否则整行宽度随数字变化，不断闪动
    let text = `标注中…\n（${parts.join(' · ')}）`;
    if ((a.timeouts ?? 0) > 0) text += ` · 超时 ${a.timeouts} 次`; // B77 §2.5：仅 T > 0 出现（读不到超时别占位）
    if (a.slow === true) text += ' · 服务端偏慢已降速';
    if (a.budgetHit === true) text += ' · 本轮外呼已达预算上限，剩余条目可续跑';
    return text;
  }
  // 终态可见性（B34 §2.6 / AC-I13③ + B46）：只要开放域还有待标条目，就不能落兜底「等待标注…」
  // （那等于谎报「没任务了」）。预算耗尽只是其中一种停因，保留 B34 原字面；其它停因（如 B35 库级变更
  // 导致 pool worker 静默退出）给一条如实的中性句，两者都配 resumeVisible 的续跑入口。
  if (a.state === 'idle' && (a.queued ?? 0) > 0) {
    if (a.budgetHit === true) return `本轮外呼已达预算上限，剩余 ${a.queued} 条待续跑`;
    return `还有 ${a.queued} 张待标注，点「继续标注」接着跑`;
  }
  const total = a.total ?? 0;
  const done = a.done ?? 0;
  const failed = a.failed ?? 0;
  if (total > 0 && done === total) return `标注完成：${done}/${total}`;
  if (failed > 0) return `标注结束：完成 ${done}/${total}，失败 ${failed}`;
  return '等待标注…';
}


/** 极简转义（内容均代码生成，无用户输入；仍过一道以防将来注入） */
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/**
 * B68 二轮：把状态行渲染成「标题 + 若干独立占位块」。
 * 终态（单行）保持 textContent；running 态（两行）拆成 span —— 每块按类型给固定 min-width，
 * 位数变化（9→10、99→100）不再推挤相邻块。
 */
function renderStatus(el, a) {
  const raw = statusText(a);
  const nl = raw.indexOf('\n');
  if (nl < 0) { el.textContent = raw; return; }   // 终态/暂停态：单行，零结构
  const title = raw.slice(0, nl);
  let rest = raw.slice(nl + 1);
  rest = rest.replace(/^（/, '').replace(/）/, '');   // 去括号（只去首尾各一个）
  const segs = rest.split(' · ').map((s) => {
    let cls = 'st-other';
    if (/^已标/.test(s)) cls = 'st-done';
    else if (/^单请求中位/.test(s)) cls = 'st-median';
    else if (/^重试/.test(s)) cls = 'st-retry';
    else if (/^外呼/.test(s)) cls = 'st-egress'; // B77 §2.5：预算进度段
    else if (/^超时/.test(s)) cls = 'st-timeout'; // B77 §2.5：超时段
    return `<span class="st-seg ${cls}">${escHtml(s)}</span>`;
  }).join('');
  el.innerHTML = `<span class="st-title">${escHtml(title)}</span><span class="st-metrics">${segs}</span>`;
}

/** 提示行文案（U3）+ 手改披露追加句（U4，仅 kept>0 出现）：计数与批翻转同源（staleLabelSplit） */
function staleHintText(stale, kept) {
  const base = `有 ${stale} 张图是旧版规则标注的，可点「重新标注旧图」按新规则重标：每张 1 次模型调用，重标期间这些图暂时搜不到，标完即恢复。`;
  return kept > 0 ? `${base}另有 ${kept} 张你手动改过，保持不变。` : base;
}

export async function render(container, store) {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }

  container.innerHTML = `
    <section class="view">
      <div class="view-head"><h1>标注</h1>${helpBtn('annotate', '标注页模块说明')}</div>
      <p class="view-desc">自动标注的进度、失败与重试都在本页。</p>
      ${helpBody('annotate', '<div>新图自动排队标注，「完成/总数」是进度。</div><div>「失败 N」是坏图数，点「一键重试失败项」只重跑它们。</div><div>断网点「继续标注」接着跑，空着就是没任务。</div>')}
      <div class="annotate-progress-row">
        <span id="annotate-progress"></span>
        <span id="annotate-failed"></span>
      </div>
      <p id="annotate-status" role="status" aria-live="polite"></p>
      <p id="annotate-stale-hint" class="stale-hint"></p>
      <div class="actions">
        <button id="btn-retry-failed" type="button">一键重试失败项</button>
        <button id="btn-relabel-stale" type="button">重新标注旧图</button>
        <button id="btn-resume" type="button">继续标注</button>
      </div>
      <p class="empty">没有待标注任务。</p>
    </section>`;

  bindHelp(container); // render 期逐钮绑定（B14 设计 1.2，随 DOM 回收）

  // 重标按钮单点取用（AC-6b：绑定处 querySelector 恰 1 处）——refresh 置态与点击绑定共用同一引用
  const relabelBtn = container.querySelector('#btn-relabel-stale');

  /** 按需重查当前容器刷新（进度/失败数/状态行/按钮随 store.annotation 同步） */
  const refresh = () => {
    const a = store.getState().annotation ?? {};
    const total = a.total ?? 0;
    const done = a.done ?? 0;
    const failed = a.failed ?? 0;

    const statusEl = container.querySelector('#annotate-status');
    if (statusEl) renderStatus(statusEl, a);
    const row = container.querySelector('.annotate-progress-row');
    if (row) row.hidden = total === 0;
    const progressEl = container.querySelector('#annotate-progress');
    if (progressEl) progressEl.textContent = `${done}/${total}`;
    const failedEl = container.querySelector('#annotate-failed');
    if (failedEl) failedEl.textContent = `失败 ${failed}`;
    const emptyEl = container.querySelector('.empty');
    if (emptyEl) emptyEl.hidden = total !== 0;
    const retryBtn = container.querySelector('#btn-retry-failed');
    if (retryBtn) retryBtn.disabled = failed === 0 || a.state === 'running';
    const resumeBtn = container.querySelector('#btn-resume');
    if (resumeBtn) resumeBtn.hidden = !resumeVisible(a);

    // B23 陈旧标注计数（零新会话态字段）：与批翻转同源 staleLabelSplit 现算
    const s = store.getState();
    const split = staleLabelSplit(s.stickers ?? [], s.albums ?? []);
    const stale = split.relabel.length;
    const hintEl = container.querySelector('#annotate-stale-hint');
    if (hintEl) {
      hintEl.textContent = stale > 0 ? staleHintText(stale, split.kept.length) : '';
      hintEl.hidden = stale === 0;
    }
    relabelBtn.hidden = stale === 0;
    relabelBtn.disabled = stale === 0 || a.state === 'running' || a.state === 'error';
  };

  container.querySelector('#btn-retry-failed').addEventListener('click', () => {
    void retryFailed({ store });
  });
  container.querySelector('#btn-resume').addEventListener('click', () => {
    void kickAnnotation({ store });
  });
  relabelBtn.addEventListener('click', () => {
    const s = store.getState();
    const { relabel } = staleLabelSplit(s.stickers ?? [], s.albums ?? []);
    if (!confirm(`重新标注 ${relabel.length} 张旧版标注？每张 1 次模型调用；重标期间这些图暂时搜不到。`)) return;
    void relabelStale({ store });
  });

  unsubscribe = store.subscribe(refresh);
  refresh();
  void kickAnnotation({ store }); // 进页即 kick（幂等，后台推进不阻塞渲染）
}

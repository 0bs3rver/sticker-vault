/**
 * 就地帮助组件（B14 D1 内联 → B16 pen批2 用户 17:34 改**悬浮气泡**）：
 * 问号钮 toggle 气泡 · 点气泡/钮外任意处关闭 · 页面切换自清（detached 节点守卫）。
 * 气泡 = absolute 浮层（guidance.css 锚 .field-head/.view-head——与字段标题行水平带对齐、紧凑、不挤页面）。
 * 单 document 监听模块级去重；文案由各视图传入（HTML 直插），绑定随 DOM 回收。
 */

/** 当前打开的气泡与钮（点外关 + 跨页自清的模块状态） */
let openBody = null;
let openBtn = null;
let docBound = false;

function closeOpen() {
  if (openBody) openBody.hidden = true;
  if (openBtn) openBtn.setAttribute('aria-expanded', 'false');
  openBody = null;
  openBtn = null;
}

/** 外部浮层（公告面板等）收起气泡的统一入口——互斥：两者不同时在场 */
export function closeHelp() {
  closeOpen();
}

/** 问号钮 HTML：id=btn-help-<anchorId>、aria-controls=help-<anchorId>、初始收起 */
export function helpBtn(anchorId, label) {
  return `<button type="button" class="help-btn" id="btn-help-${anchorId}" aria-expanded="false" aria-controls="help-${anchorId}" aria-label="${label}">?</button>`;
}

/** 气泡正文 HTML：默认 hidden，与 helpBtn 同锚配对（id=help-<anchorId>） */
export function helpBody(anchorId, text) {
  return `<div class="help-body" id="help-${anchorId}" hidden>${text}</div>`;
}

/** render 期逐钮绑定：点钮 toggle 气泡（开-关-复开路径不变 · aria 同步）；document 级点外关单例 */
export function bindHelp(root) {
  // 跨页自清：上一页的气泡已脱离文档（render 换容器）→ 状态归零，防悬挂引用误关新页
  if (openBody && !document.contains(openBody)) closeOpen();

  for (const btn of root.querySelectorAll('.help-btn')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation(); // 防 document 点外关立即吃掉本次 toggle
      const anchorId = btn.id.slice('btn-help-'.length);
      const body = root.querySelector(`#help-${anchorId}`);
      if (!body) return;
      const isOpen = openBody === body;
      closeOpen();
      if (!isOpen) {
        body.hidden = false;
        btn.setAttribute('aria-expanded', 'true');
        openBody = body;
        openBtn = btn;
        document.dispatchEvent(new CustomEvent('help-open')); // 互斥：通知公告面板等浮层收起
      }
    });
  }

  if (!docBound) {
    docBound = true;
    document.addEventListener('click', (e) => {
      if (!openBody) return;
      if (openBody.contains(e.target)) return;
      if (openBtn && openBtn.contains(e.target)) return;
      closeOpen(); // 点任意他处 → 关（用户 17:34 点①）
    });
  }
}

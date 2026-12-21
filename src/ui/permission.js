/**
 * 导入页权限知情区（B21 · 条目①②③）：进入导入页时按探测级别条件渲染 `#album-permission`——
 * full 零 DOM；partial / denied 出「事实句 + 入口钮」。denied 入口 → 原生 openAppSettings 跳本应用
 * 系统设置详情页；partial 入口 → 复用 B17 reselect()。
 * 升到 full 时由 retire() 双退场（权限区 + B17「添加相册」钮节点）；B17 钮自身路径升 full 由
 * MutationObserver 观测其消失后同向收敛。无弹窗 / 无遮罩 / 无一次性键；本模块不调桥（级别由调用方传入）。
 */

/** 级别文案表（设计 §1.5 逐字 · 如实不诱导：两种模式只陈述事实，选择权归用户） */
const TEXT = {
  deniedBoth: '相册权限有两种：「全部允许」——新图片自动跟进；「选择照片」——更私密，但新图片不会自动跟进，未选中的相册读不到。',
  deniedLegacy: '开启相册权限后，才能扫描并登记相册里的图片。',
  partialLevel: '当前权限：选择照片（仅你选中的相册）',
  partialFacts: '「全部允许」——新图片自动跟进；「选择照片」——更私密，新图片不会自动跟进，要再选一次（点「添加相册」），未选中的相册读不到。',
  partialGuide: '点下面的钮后在系统面板里选「全部允许」（各机型文案可能不同）。',
  openBtn: '去开启权限',
  upgradeBtn: '改为「全部允许」',
};

/** 在场权限区的兄弟钮观测器（观测扫描块按钮行 #scan-actions 的 childList · 只读）；每次挂载 / 退场先断开旧的 */
let watcher = null;

/** 观测器断开（挂载 / 退场 / 收敛共用；先断再动节点，自己的动作不回声） */
function disconnectWatcher() {
  if (watcher) {
    watcher.disconnect();
    watcher = null;
  }
}

/** 退场例程：权限区 + B17「添加相册」钮双 remove（升 full / 级别缺失路径） */
function retire(container) {
  disconnectWatcher();
  container.querySelector('#album-permission')?.remove();
  container.querySelector('#btn-add-album')?.remove();
}

/**
 * B17「添加相册」钮节点补插（形态与导入页探测回调同款 · 只做节点插入，不重发探测）：
 * 权限区复用同一探测结果，而该钮只在探测回调内按 partial 条件插入——经系统设置页改选
 * 「选择照片」返回时本渲染期探测结果是 denied ⇒ 由本模块补插，使块内事实句指向的钮实在。
 * 插入点 = 扫描块按钮行 #scan-actions（与导入页探测回调同一锚 · #btn-scan 同行护栏）；点击由导入页既有委托接管。
 * 为何不用 .actions 选：B50 导入面板在页面首位、也带一组 .actions ⇒ .actions 已不是唯一锚（插错行 / 观测错行）。
 */
function ensureSiblingButton(container) {
  const actions = container.querySelector('#scan-actions');
  if (!actions || !actions.querySelector('#btn-scan') || actions.querySelector('#btn-add-album')) return;
  actions.insertAdjacentHTML('beforeend', '<button id="btn-add-album" type="button">添加相册</button>');
}

/** 块内 HTML（静态字符串，无用户输入 · 入口钮复用既有 .actions 按钮样式 · 零新 CSS） */
function blockHtml(level, sdkInt) {
  if (level === 'denied') {
    const facts = sdkInt >= 34 ? TEXT.deniedBoth : TEXT.deniedLegacy;
    return `<p>${facts}</p><div class="actions">`
      + `<button id="btn-open-permission" type="button">${TEXT.openBtn}</button></div>`;
  }
  return `<p>${TEXT.partialLevel}</p><p>${TEXT.partialFacts}</p><p>${TEXT.partialGuide}</p>`
    + `<div class="actions"><button id="btn-upgrade-full" type="button">${TEXT.upgradeBtn}</button></div>`;
}

/**
 * 入口返回后的收敛：level 转非 partial ⇒ B17「添加相册」钮由模块退场（设计 §1.3）；
 * level 转 partial ⇒ 该钮由模块补插（探测回调不会重插 · 本轮探测结果是别的态）；
 * 新 level 为 partial / denied ⇒ 权限区按新 level 重渲；full / 级别缺失 ⇒ 权限区整块退场。
 */
function rerender(container, info, deps) {
  const level = info?.level;
  if (level !== 'partial') {
    disconnectWatcher();
    container.querySelector('#btn-add-album')?.remove();
  } else {
    ensureSiblingButton(container);
  }
  if (level === 'partial' || level === 'denied') {
    mountPermission(container, info, deps);
    return;
  }
  retire(container);
}

/** 入口点击（委托绑在块节点上，随 DOM 回收）：denied → 原生设置页；partial → reselect 升级 */
function bindEntry(block, level, container, deps) {
  block.addEventListener('click', async (ev) => {
    if (level === 'denied') {
      if (!ev.target.closest('#btn-open-permission')) return;
      try {
        rerender(container, await deps.openAppSettings(), deps); // 设置页返回 level → 块重渲 / 升 full 退场
        await deps.onRefresh(); // 复用 pen批5 回场刷新链（设计 §1.2）
      } catch {
        // 入口调用失败：块保持、零状态行写入（设计 §1.7）
      }
      return;
    }
    const btn = ev.target.closest('#btn-upgrade-full');
    if (!btn || btn.disabled) return;
    btn.disabled = true; // 系统面板在途防重入（同 B17）
    try {
      rerender(container, await deps.reselect(), deps); // 面板关闭 = 结果回传
      await deps.onRefresh(); // 复用 pen批5 刷新链
    } catch {
      // 桥失败：块保持、零状态行写入
    } finally {
      if (btn.isConnected) btn.disabled = false; // 钮在场则恢复可点；块已退场 → 跳过
    }
  });
}

/** partial 块在场时观测扫描块按钮行 #scan-actions 的 childList（只读）：B17 钮被其委托移除 ⇒ 同向退场 */
function watchSiblingButton(container) {
  const actions = container.querySelector('#scan-actions');
  if (!actions) return;
  watcher = new MutationObserver(() => {
    if (!actions.querySelector('#btn-add-album')) retire(container); // 判据与导入页既有逻辑同源（升非 partial ⇒ 钮退场）
  });
  watcher.observe(actions, { childList: true });
}

/**
 * 权限知情区（B21）：按探测结果条件渲染 + 绑定入口。
 * @param {HTMLElement} container 导入页容器（#app）
 * @param {{level?: string, sdkInt?: number}} info 探测结果（requestAccess / reselect / openAppSettings 同形）
 * @param {{reselect(): Promise<object>, openAppSettings(): Promise<object>, onRefresh(): Promise<void>}} deps
 * @returns {boolean} 是否渲染出权限区（full / 级别缺失 / 已切页 → false，零 DOM）
 */
export function mountPermission(container, info, deps) {
  disconnectWatcher();
  const level = info?.level;
  if (level !== 'partial' && level !== 'denied') return false;
  if (!container.querySelector('#scan-status')) return false; // 切页护栏（只读）：非导入页零操作、零残留
  const anchor = container.querySelector('#album-open-note');
  if (!anchor) return false;

  const block = document.createElement('div');
  block.id = 'album-permission';
  block.innerHTML = blockHtml(level, info?.sdkInt);
  container.querySelector('#album-permission')?.remove(); // 重渲 = 换块（不叠同 id）
  anchor.insertAdjacentElement('beforebegin', block);

  bindEntry(block, level, container, deps);
  if (level === 'partial') watchSiblingButton(container);
  return true;
}

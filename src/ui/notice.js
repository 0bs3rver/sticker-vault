/**
 * 公告栏挂载（B14 设计 1.4 · D6/D7）：版本行 JS 注入 + 入口开合 + hashchange 跨页收起 + 重看链。
 * 静态骨架在 index.html（#btn-notice / #notice-panel / #btn-rerun-guide 等，接线在 R2）；
 * 结构缺失（手改 HTML）→ 直接 return，启动不炸；面板关闭面 = 入口钮唯一（点外部/Esc 不做）。
 */
import { APP_VERSION } from '../version.js';
import { openOnboarding } from './onboarding.js';
import { closeHelp } from './help.js';
import { getLatestInfo } from '../services/updater.js';
import { shouldShowAnnouncement, dismissAnnouncement } from '../services/announcement.js';
import { ISSUES_URL, ISSUES_LABEL, DATA_LOSS_NOTICE } from './supportInfo.js';

export function mountNotice() {
  const btn = document.getElementById('btn-notice');
  const panel = document.getElementById('notice-panel');
  if (!btn || !panel) return; // 结构缺失静默 return（设计 1.10 降级面）

  const version = document.getElementById('notice-version');
  if (version) version.textContent = `当前 v${APP_VERSION}`; // 表四：当前 v0.10.1（AC-5.4 同步机验）

  // 反馈入口指向 GitHub Issues（单源常量）
  const feedback = document.getElementById('notice-feedback');
  if (feedback) { feedback.href = ISSUES_URL; feedback.textContent = ISSUES_LABEL; }
  const dataSafety = document.getElementById('notice-data-safety');
  if (dataSafety) dataSafety.textContent = DATA_LOSS_NOTICE;

  // B54 远程公告：骨架在 index.html，值由远程清单供给（#notice-announce 三节点）；缺节点静默降级（同 :15 面）
  const announce = document.getElementById('notice-announce');
  const announceBody = document.getElementById('notice-announce-body');
  const announceDismiss = document.getElementById('btn-announce-dismiss');

  /** B54 只渲染：写 textContent（纯文字）+ 切显隐；零监听、零存储写（判定在 services/announcement.js） */
  const syncAnnouncement = () => {
    if (!announce || !announceBody) return;
    const text = getLatestInfo()?.announcement ?? '';
    announceBody.textContent = text;
    announce.hidden = !shouldShowAnnouncement(text);
  };

  // B54 关闭监听只绑一次（refreshLatest 每次开面板都跑，绑那里会累积且闭包抓到旧文案）：
  // 点击现读文案——先写哈希、再立即隐藏（「点了没反应」读作失灵，设计档决策 5）
  if (announceDismiss) {
    announceDismiss.addEventListener('click', () => {
      const text = getLatestInfo()?.announcement;
      if (!text) return;
      dismissAnnouncement(text);
      if (announce) announce.hidden = true;
    });
  }

  const setOpen = (open) => {
    if (open) closeHelp(); // 互斥（B16 走查缺陷修）：面板打开时先收起帮助气泡，两面不叠
    // 面板在 #nav（sticky + z-index:10 = 层叠上下文）内——子元素 z 对其外无效，
    // 需抬父层才能盖过页面内容（.help-btn z70 在根层级）；关时还原 CSS 的 10
    const nav = document.getElementById('nav');
    if (nav) nav.style.zIndex = open ? '90' : '';
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  };

  // 互斥反向：帮助气泡打开时收起面板（help.js dispatch · 单向 import 零循环依赖）
  document.addEventListener('help-open', () => setOpen(false));

  /** B15 接线（设计 1.3/2）：仅 relation='newer' 走远程「新版本」条目，其余（older/same/null）本地静态回落 */
  const refreshLatest = () => {
    const info = getLatestInfo();
    if (version) version.textContent = info?.relation === 'newer' ? `v${info.version}` : `当前 v${APP_VERSION}`;
    syncAnnouncement(); // B54：公告与版本行同源（同为面板打开时读取）
  };

  btn.addEventListener('click', () => {
    const open = panel.hidden;
    if (open) refreshLatest(); // B15 接线：公告面板打开时读取（数据晚于打开到达 → 下次打开可见，设计 1.3）
    setOpen(open);
  }); // 开/关 toggle（入口钮唯一开关面）

  // 跨路由收起（AC-4.1）：hashchange 时 hidden + aria-expanded 归位，防面板盖住新页
  window.addEventListener('hashchange', () => setOpen(false));

  // B16 pen批2（用户 17:34 点②）：点面板/入口钮之外任意处 → 关
  document.addEventListener('click', (e) => {
    if (panel.hidden) return;
    if (panel.contains(e.target) || btn.contains(e.target)) return;
    setOpen(false);
  });

  const rerun = document.getElementById('btn-rerun-guide');
  if (rerun) {
    rerun.addEventListener('click', () => {
      setOpen(false); // 重看时面板先收起再开引导（§9 交互定案）
      openOnboarding();
    });
  }
}

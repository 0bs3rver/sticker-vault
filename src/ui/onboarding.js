/**
 * 新手引导（B14 设计 1.3 · D3/D4/D10 + B25 设计 §3.2）：全屏 overlay 单层 6 步文案卡，挂 document.body（不挂 #app，
 * 路由 replaceChildren 不会误删）。一次性判定键 = localStorage['sv.onboarded']：缺键出引导、
 * 关闭（完成/跳过）置 '1' 幂等、重看关闭写回同值不改语义、读/写抛错 fail-open。
 * 点遮罩不关闭（防误触丢引导）、无 Esc 行为——唯一关闭面 = 三个按钮。
 * B25：第 2 步「配 Key 与费用」（步数翻案记载见设计档 §3.2/§10 D11）；关闭回调 onClose（首进补扫接线）。
 */

/** 6 步文案（D10 · 设计 §9 表二/表三逐字，e2e 关键词源；改字面必须回 §9 同步） */
const GUIDE_STEPS = [
  {
    id: 'authorize',
    title: '导入表情包',
    text: '打开「导入」页，把要管理的表情包导进来：在相册 app 里全选后分享到本应用（大批量走这条），或点「选择图片」挑几张。导入的图会复制一份到应用里，原图删了也不影响。',
  },
  {
    id: 'config',
    title: '配 Key 与费用',
    text: '标注要调用大模型，得先有自己的 API Key：进「设置」页填上地址、Key、模型名。这一步按量计费，钱花在你自己在服务商开的账号里（实测：100 张不到一块钱，按 deepseek-v4.1-flash）；不配 Key 就只能登记图片，搜不到内容。',
  },
  {
    id: 'annotate',
    title: '自动标注',
    text: '导入的图会自动排队标注，生成标签、描述和图上文字。进度、失败数和一键重试都在「标注」页。',
  },
  {
    id: 'search',
    title: '搜索',
    text: '首页输入关键词，就能搜标签、描述和图上文字，结果按相关度排序。索引在本机，离线也能搜。',
  },
  {
    id: 'send',
    title: '发送',
    text: '点图片即复制，回微信长按粘贴；也可以点「分享」用系统面板发送，GIF 保持动图。',
  },
  {
    id: 'rerun',
    title: '重看与公告',
    text: '顶部导航右侧的「公告」入口一直在：打开可重看本引导，也能看到当前版本、下载与反馈信息。',
  },
];

const ONBOARDED_KEY = 'sv.onboarded';

/** 置首进完成键（幂等写 '1'；写抛错 fail-open，不阻断关闭） */
function markOnboarded() {
  try {
    localStorage.setItem(ONBOARDED_KEY, '1');
  } catch (err) {
    console.error('写入引导状态失败:', err);
  }
}

/**
 * 打开引导（唯一渲染入口：首进 / 完成 / 跳过 / 公告重看共用），从第 1 步起。
 * @param {{ onClose?: Function }} [opts] onClose = 关闭回调（B25：首进补扫/重渲/kick 接线；重看路径不传 ⇒ 不触发）
 */
export function openOnboarding({ onClose } = {}) {
  document.getElementById('onboarding')?.remove(); // 单层：防重复叠加
  let index = 0;
  const overlay = document.createElement('div');
  overlay.id = 'onboarding';
  overlay.innerHTML = `
    <div class="guide-card">
      <div id="guide-step-count"></div>
      <div id="guide-title"></div>
      <div id="guide-text"></div>
      <div class="guide-actions">
        <button type="button" id="btn-guide-prev">上一步</button>
        <button type="button" id="btn-guide-skip">跳过</button>
        <button type="button" id="btn-guide-next">下一步</button>
      </div>
    </div>`;
  document.body.appendChild(overlay); // 不挂 #app——路由 replaceChildren 不会误删

  const renderStep = () => {
    overlay.querySelector('#guide-step-count').textContent = `第 ${index + 1}/${GUIDE_STEPS.length} 步`;
    overlay.querySelector('#guide-title').textContent = GUIDE_STEPS[index].title;
    overlay.querySelector('#guide-text').textContent = GUIDE_STEPS[index].text;
    overlay.querySelector('#btn-guide-prev').hidden = index === 0; // 第 1 步 hidden
    overlay.querySelector('#btn-guide-next').textContent =
      index === GUIDE_STEPS.length - 1 ? '完成' : '下一步'; // 末步文案 = 完成
  };

  const close = () => {
    overlay.remove();
    markOnboarded(); // 完成/跳过同值置键；重看关闭写回同值，判定语义不变
    // 关闭回调内联包裹：回调抛错（含异步拒绝）不得影响引导关闭，零白屏（设计 §6 用例表）
    if (typeof onClose !== 'function') return;
    try { void Promise.resolve(onClose()).catch((err) => console.error('引导关闭回调失败:', err)); }
    catch (err) { console.error('引导关闭回调失败:', err); }
  };

  overlay.querySelector('#btn-guide-prev').addEventListener('click', () => {
    if (index > 0) {
      index -= 1;
      renderStep();
    }
  });
  overlay.querySelector('#btn-guide-next').addEventListener('click', () => {
    if (index < GUIDE_STEPS.length - 1) {
      index += 1;
      renderStep();
    } else {
      close();
    }
  });
  overlay.querySelector('#btn-guide-skip').addEventListener('click', close);
  renderStep();
}

/** 首进判定（单点 · B25 复用于 main.js 启动闸）：读 localStorage['sv.onboarded'] 严格等 '1'；读抛错 fail-open 判首进 */
export function isOnboarded() {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === '1';
  } catch (err) {
    console.error('读取引导状态失败:', err); // fail-open：读失败照出引导（去重降级为每次冷启都出）
    return false;
  }
}

/**
 * 首进判定 → 打开引导（复用 isOnboarded 同源判定）
 * @returns {boolean} 引导是否挂出（true = 本次已出引导层）
 */
export function maybeShowOnboarding({ onClose } = {}) {
  if (isOnboarded()) return false;
  openOnboarding({ onClose });
  return true;
}

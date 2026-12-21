import { createStore } from './store.js';
import { openStorage, getStorage } from './services/storage.js';
import { runScan, initialScanState } from './services/scan.js';
import { kickAnnotation, initialAnnotationState } from './services/annotate.js';
import { mountVisibilityPause } from './services/annotateVisibility.js';
import { initGuidance } from './ui/guidance.js';
import { isOnboarded } from './ui/onboarding.js';
import { shouldScanOnStartup } from './services/userCopy.js';
import { checkForUpdate } from './services/updater.js';
import { initImportIntake } from './services/importIntake.js';
import { initialImportState } from './services/importPipeline.js';

/** 全局状态（图片集合 / 标注状态 / 设置 / 扫描），页面通过 store 读写；storageError = 本地存储不可用 */
export const store = createStore({
  stickers: [],
  albums: [],
  settings: {},
  annotation: initialAnnotationState(),
  import: initialImportState(),
  storageError: false,
  scan: initialScanState(),
});

// B40：装配可见性暂停（visibilitychange → 闸门；跑批中且可见时持 Screen Wake Lock 作保险）
mountVisibilityPause({ store });

const routes = {
  search: () => import('./views/search.js'),
  gallery: () => import('./views/gallery.js'),
  detail: () => import('./views/detail.js'),
  annotate: () => import('./views/annotate.js'),
  settings: () => import('./views/settings.js'),
  import: () => import('./views/import.js'),
  removed: () => import('./views/removed.js'),
};

const app = document.getElementById('app');

let renderSeq = 0; // 并发 render 守卫：快速切页时只让最新一次落 DOM（防过期 render 覆盖，B13 §6 存量发现 · 台账 #27）
async function render() {
  const seq = ++renderSeq;
  const name = (location.hash.replace(/^#\//, '') || 'search').split('?')[0].split('/')[0]; // 首段=路由名（#/detail/:id 取 detail）；默认落地页 = 搜索（REQ 5.2）
  // hasOwn 防原型链继承键（如 #/constructor）命中非路由函数导致清空后白屏
  const loader = (Object.hasOwn(routes, name) ? routes[name] : null) ?? routes.gallery;
  const view = await loader();
  if (seq !== renderSeq) return; // 过期 render 让位（不改 DOM）——最新一次胜出
  app.replaceChildren();
  await view.render(app, store);
}

/** 启动水合：打开存储读全部记录入 store；失败置 storageError（设置页显「本地存储不可用」，不白屏） */
async function hydrate() {
  try {
    const storage = await openStorage();
    store.setState({
      stickers: await storage.getAllStickers(),
      albums: await storage.getAlbums(),
      settings: (await storage.getSettings()) ?? {},
    });
  } catch (err) {
    console.error('本地存储打开失败:', err);
    store.setState({ storageError: true });
  }
}

/**
 * 启动自动扫描（D2 触发点一）：await 于首渲前，失败捕获置 scan.error、不阻断渲染；
 * 落库后读库回灌 setState（D11），首渲即见扫描结果（避免「先空态、后静默填充」）。
 */
async function scanOnStartup() {
  try {
    const result = await runScan();
    const storage = getStorage();
    if (storage) {
      store.setState({ stickers: await storage.getAllStickers(), albums: await storage.getAlbums() });
    }
    const base = initialScanState();
    if (result === null) {
      store.setState({ scan: base }); // 存储降级跳过（D10）→ 回 idle，状态行按 storageError 兜底
    } else if (!result.ok) {
      store.setState({ scan: { ...base, state: 'error', reason: result.reason } });
    } else {
      store.setState({
        scan: {
          ...base,
          state: 'done',
          kind: result.kind,
          added: result.added,
          missing: result.missing,
          unchanged: result.unchanged,
          reason: result.reason ?? null,
        },
      });
    }
  } catch (err) {
    console.error('启动扫描失败:', err);
    store.setState({ scan: { ...initialScanState(), state: 'error', error: String(err?.message ?? err) } });
  }
}

// 导航栈（B7 1.8 共享底座，分支 A/B 都落）：恢复态下 history.length 不可靠，栈自维护；栈顶恒等于当前 hash
const navStack = [location.hash || '#/']; // 播种：恢复态 hash 即栈底
window.addEventListener('hashchange', () => {
  const h = location.hash || '#/';
  const hit = navStack.lastIndexOf(h); // 回到已知页（back/历史跳转）→ 截断为真退栈；新页 → 入栈
  if (hit >= 0) navStack.length = hit + 1;
  else navStack.push(h);
  render();
});
window.__navStack = navStack; // §2 接口契约：导航栈可观测面（与模块内 navStack 同一引用）

/** 逻辑返回：栈内回上一页；无来路回根页——原生返回 canGoBack=false 时委派本函数（仅非根页被调用） */
window.__logicalBack = () => {
  if (navStack.length > 1) {
    navStack.pop();
    const target = navStack[navStack.length - 1];
    if ((location.hash || '#/') !== target) location.hash = target;
  } else {
    location.hash = '#/';
  }
};
window.addEventListener('online', () => {
  void kickAnnotation({ store }); // REQ 5.1 联网自动补标（kick 触发点四）
});
await hydrate(); // 先水合后扫描，扫描读到水合后的库态
const onboarded = isOnboarded(); // B4 闸：已引导过才照旧启动扫描（首进不扫 ⇒ 权限框落在解释之后）
if (onboarded) await scanOnStartup(); // 启动自动扫描 await 于首渲前（D2），首渲即见扫描结果
await render(); // 首进 = 空库首渲，引导层随后叠其上
if (onboarded) void kickAnnotation({ store }); // 启动 kick fire-and-forget（不进首渲前，REQ 5.2；触发点一）
const { onboardingShown } = initGuidance({ // B14 启动尾装配（设计 1.5 · D5 位置不变）+ B25 首进关闭回调
  onFirstRunDone: async () => { await scanOnStartup(); await render(); void kickAnnotation({ store }); },
});
if (!onboarded && shouldScanOnStartup({ onboarded, onboardingShown })) {
  await scanOnStartup(); // 兜底补扫（在 render() 之后）：引导未挂出 ⇒ 本次仍扫一次，库不恒空
  await render(); // 与 onFirstRunDone 同形（扫完补渲）；不补 kick：未过引导不起跑计费
}
initImportIntake({ store }); // B50 分享导入接收（shareIn 事件 + 冷启动拉队列；队列空 = 零副作用）
void checkForUpdate(); // B15 render 后 fire-and-forget 更新检查（设计 1.1 · D1，不进任何 await 链）

/**
 * 导入面板（B50 设计 §2.7 · 2026-10-25 用户裁定 D）
 * 版面：说明块在上（分享是主推路径，纯文字 —— app 内无法拉起别的 app 的分享面板，做成按钮必然点不动），
 * 「选择图片」真按钮在下（补图路径），暂存区 + 进度行 + 失败明细依次跟随；旧扫描块在面板下方保留（设计 §2.7）。
 * 面板只管「暂存 → 导入」；分享入口由 importIntake 直接驱动流水线，两者共用 store.import 这一条进度面。
 */
import { getAlbumSource } from '../services/albumSource.js';
import { runImport, initialImportState } from '../services/importPipeline.js';

/** 暂存区（模块级：部分 ROM 的 picker 只给单选，多次选择累积成一批；切页回来不丢 · 设计 §2.5） */
let staged = [];
/** 上一次 store 订阅的退订（每次 mount 换新，防订阅叠积） */
let unsubscribe = null;

/** HTML 文本/属性最小转义（URI、文件名来自系统） */
function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 展示用短名：URI 的有意义部分在尾部（content://…/12345），故取尾段而非首段；只用于失败明细这种诊断面 */
function shortName(uri) {
  const text = String(uri ?? '');
  return text.length > 42 ? `…${text.slice(-42)}` : text;
}

/** 面板骨架（挂在导入页第一位；选择器 id 供 e2e 与用户可见面共用）
 *  首行是设计 §2.7 指定的说明句（两句都是承诺级：私有副本⇔原图删了也不影响；只标注导入的图⇔授权范围）
 */
export function importPanelHtml() {
  return `
      <p id="import-panel-desc" class="hint">导入的图会复制一份到 app 里，原图删了也不影响；只标注你导入的图。</p>
      <div id="import-share-hint">
        <strong>从相册分享过来</strong>
        <p>在相册里全选 → 分享 → 选「表情锦囊」</p>
      </div>
      <div class="actions">
        <button id="btn-pick-images" type="button">选择图片</button>
        <button id="btn-import-staged" type="button" hidden></button>
      </div>
      <ul id="import-staged-list"></ul>
      <p id="import-progress" role="status" aria-live="polite"></p>
      <details id="import-failures" hidden><summary>失败明细</summary><ul></ul></details>`;
}

/** 失败码 → 人话（B51 · 台账 #107）：裸码对用户无意义，尤其是云端图拉不到时得到的 `ENOENT` */
const FAILURE_HINTS = {
  ENOENT: '文件不存在或不可访问（可能是相册里的图还在云端、未下载到本地）',
  EACCES: '读取被拒（分享授权已失效，重新分享一次）',
  EREAD: '读取失败（文件损坏或读取中断）',
  ETOOLARGE: '图太大，超出单张上限',
  ETIMEOUT: '读取超时',
  EWRITE: '写入失败（手机存储可能已满）',
  EBADARGS: '图片参数异常',
};

/** @param {string|null} code @returns {string} */
export function failureHint(code) {
  if (!code) return '未知错误';
  return FAILURE_HINTS[code] ?? `未知错误（${code}）`;
}

/** 进度行文案（running / done / error 三态；idle 不占行）；error 带原因时直显原因（失败必须可见） */
function progressText(imp) {
  if (!imp || imp.state === 'idle') return '';
  if (imp.state === 'error') {
    if (imp.error) return imp.error; // 错误文案已是完整可读的一句（调用方自带「导入失败：」前缀）
    return `导入中断：已新增 ${imp.added} 张 · 已存在 ${imp.existing} 张 · 失败 ${imp.failed.length} 张`;
  }
  if (imp.state === 'running') {
    return `导入中 ${imp.done}/${imp.total} · 新增 ${imp.added} · 已存在 ${imp.existing} · 失败 ${imp.failed.length}`;
  }
  const tail = imp.failed.length > 0
    ? `（展开「失败明细」看原因；若是「文件不存在」，多半是相册里的图还在云端，先在相册里下载原图再分享）`
    : '';
  return `导入完成：新增 ${imp.added} 张 · 已存在 ${imp.existing} 张 · 失败 ${imp.failed.length} 张${tail}`;
}

/**
 * 挂载面板（每次进导入页调用一次）
 * @param {HTMLElement} container 视图容器（import.js 的 app 根）
 * @param {{ getState: Function, subscribe?: Function, setState: Function }} store
 * @param {{ source?: object, storage?: object, kick?: Function }} [opts] 注入面（生产全缺省）
 */
export function mountImportPanel(container, store, opts = {}) {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  const source = opts.source ?? getAlbumSource();
  const q = (sel) => container.querySelector(sel);

  const renderStaged = () => {
    const list = q('#import-staged-list');
    if (list) {
      // 暂存项标「第 N 张」：选图返回的只有 content:// URI，用户从中读不出任何信息；原名要等导入后才有
      list.innerHTML = staged.map((uri, i) => `<li>第 ${i + 1} 张`
        + `<button type="button" class="btn-unstage" data-uri="${esc(uri)}">移除</button></li>`).join('');
    }
    const btn = q('#btn-import-staged');
    if (btn) {
      btn.hidden = staged.length === 0;
      btn.textContent = `导入 ${staged.length} 张`;
    }
  };

  const renderProgress = () => {
    const imp = store.getState().import ?? initialImportState();
    const el = q('#import-progress');
    if (el) el.textContent = progressText(imp);
    const box = q('#import-failures');
    if (!box) return;
    const rows = imp.failed ?? [];
    box.hidden = rows.length === 0;
    const ul = box.querySelector('ul');
    if (ul) {
      ul.innerHTML = rows.map((f) => `<li>${esc(shortName(f.uri))} — ${esc(failureHint(f.code))}`
        + `${f.message ? `（${esc(f.message)}）` : ''}</li>`).join('');
    }
  };

  // 面板自身错误（选图器打不开 / 流水线抛错）进 store 的 import 切片，由 progressText 统一渲染——
  // 直写 DOM 会被下一次 store 刷新（标注链每张一次 publish）抹掉，错误自己就“消失”了
  const showError = (text) => {
    const imp = store.getState().import ?? initialImportState();
    store.setState({ import: { ...imp, state: 'error', error: String(text) } });
  };

  q('#btn-pick-images')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const ret = await source.pickImages();
      const uris = (ret?.uris ?? []).filter((u) => typeof u === 'string' && u.length > 0);
      for (const uri of uris) if (!staged.includes(uri)) staged.push(uri); // 同一张重复选只留一条（原生队列同款）
      renderStaged();
    } catch (err) {
      showError(`打开系统选图器失败：${err?.message ?? err}`);
    } finally {
      btn.disabled = false;
    }
  });

  q('#import-staged-list')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.btn-unstage');
    if (!btn) return;
    staged = staged.filter((uri) => uri !== btn.dataset.uri);
    renderStaged();
  });

  q('#btn-import-staged')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    const uris = [...staged];
    if (uris.length === 0) return;
    btn.disabled = true;
    try {
      const stats = await runImport({ ...opts, uris, source, store });
      if (stats.state === 'done') {
        staged = []; // 成功才清暂存；中断保留，用户可原地重试（幂等）
        renderStaged();
      }
    } catch (err) {
      showError(`导入失败：${err?.message ?? err}`);
    } finally {
      btn.disabled = false;
    }
  });

  unsubscribe = store.subscribe?.(() => renderProgress()) ?? null;
  renderStaged();
  renderProgress();
}

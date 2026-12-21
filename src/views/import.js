/**
 * 导入页（正式 UI，整体替换 spike 三按钮 + <pre> 面板——spike 四 id 随面板删除，不留兼容）
 * 结构：丢失横幅 → 立即扫描 → 状态行 → 已移除入口 → 相册开放清单；选择器 id 与文案按设计 §9 定案。
 * 开放态 change 即时写穿（putAlbums）且不触发扫描——扫描只有启动 / 手动两个触发点（D2）。
 * 相册计数取 listAlbums() 实时值（fixture 下随测试钩动态同步，设计 §9）。
 */
import { getAlbumSource } from '../services/albumSource.js';
import { getStorage } from '../services/storage.js';
import { runScan, initialScanState } from '../services/scan.js';
import { kickAnnotation } from '../services/annotate.js';
import { helpBtn, helpBody, bindHelp } from '../ui/help.js';
import { mountPermission } from '../ui/permission.js';
import { importPanelHtml, mountImportPanel } from '../ui/importPanel.js';
import { STORAGE_UNAVAILABLE, scanFailureText, visionStatus, visionScanHint } from '../services/userCopy.js';

/** B17 探测新鲜度 token：每 render 递增——旧 render 在途的探测结算时失配即弃，防以旧 level 向新 DOM 插钮 */
let probeSeq = 0;

/** HTML 文本/属性最小转义（displayName 来自媒体库，可能含特殊字符） */
function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 状态行映射（§9，优先级从上到下）：唯一 #scan-status，互斥单行 */
function statusText(scan, storageError) {
  if (scan.state === 'scanning') return '扫描中…';
  if (scan.state === 'error') {
    if (scan.reason === 'denied') return '相册权限被拒绝';
    if (scan.error) return scanFailureText(scan.error);
    return '';
  }
  if (scan.state === 'done') {
    if (scan.reason === 'no-albums') return '没有发现相册';
    if (scan.reason === 'none-open') return '没有开放的相册';
    if (scan.kind === 'full' && scan.added > 0) return `首次全量登记 ${scan.added} 张`;
    if (scan.added > 0 || scan.missing > 0) return `扫描完成：新增 ${scan.added} 张，移除 ${scan.missing} 张`;
    return '扫描完成：无变化';
  }
  return storageError ? STORAGE_UNAVAILABLE : '';
}

function noticeHtml(notice) {
  return `<div id="scan-notice" class="notice" role="status">
        发现 ${notice.count} 张图片已不在相册，已移除
        <button id="btn-dismiss-notice" type="button">知道了</button>
      </div>`;
}

/** 相册清单行（首渲与扫描后刷新共用——张数实时面 · pen批5） */
function albumListHtml(albums, openOf) {
  return albums.map((a) => `
        <li class="album-row" data-album-id="${esc(a.albumId)}">
          <label>
            <input type="checkbox" class="album-open" data-album-id="${esc(a.albumId)}"${(openOf.get(a.albumId) ?? false) ? ' checked' : ''} />
            ${esc(a.displayName)}（${a.count} 张）
          </label>
        </li>`).join('');
}

export async function render(container, store) {
  const source = getAlbumSource();
  let liveAlbums = [];
  try {
    liveAlbums = await source.listAlbums();
  } catch {
    // 相册源不可用 → 清单为空；状态行与扫描按钮照常（错误由扫描路径如实上报）
  }

  const storage = getStorage();
  const notice = storage ? await storage.getMeta('missingNotice') : null;
  const removedIds = storage ? ((await storage.getMeta('removed')) ?? []) : []; // B28：入口计数 = 墓碑数（与已移除页同源同值）
  const { scan, storageError, albums } = store.getState();
  const openOf = new Map(albums.map((row) => [row.albumId, row.open]));

  // B18 承诺两句（设计 §1.7）：清单上方知情行（句1 逐字 · 常驻不弹框 · 独立 id 零 .view-desc 计数扰动）
  // + 问号气泡 #help-import 第三行（句2 逐字 · 既有两行字面不动 · 气泡机制零改）
  container.innerHTML = `
    <section class="view">
      <div class="view-head"><h1>导入</h1>${helpBtn('import', '导入页模块说明')}</div>
      ${importPanelHtml()}
      <hr class="section-sep" />
      <p class="view-desc">勾选开放相册，点「立即扫描」登记图片——原图不动。</p>
      ${notice ? noticeHtml(notice) : ''}
      ${helpBody('import', '<div>主路径是导入：在相册里全选 → 分享到「表情锦囊」，或点「选择图片」。导入的图会复制一份到 app 里，删了原图也不影响。</div>'
        + '<div>只有你导入的图，才会传给大模型标注；没导入的图，app 不读、不传。已发出的标注请求无法撤回。</div>'
        + '<div>页面下方的「勾选相册 + 立即扫描」是早先的方式，仍然可用：只扫勾中的相册。启动自动扫一次，点「立即扫描」手动来，勾选下次扫描生效。</div>'
        + '<div>相册改名或图片换个相册，扫描来的记录会跟着走；但图片被「复制到新相册再删掉原图」时，系统会换一个新编号，'
        + 'app 只能把它当新图重新登记。</div>')}
      <div class="actions" id="scan-actions">
        <button id="btn-scan" type="button">立即扫描</button>
      </div>
      <p id="scan-status" role="status" aria-live="polite"></p>
      <p id="scan-vision-hint" class="hint" hidden></p>
      <p class="hint"><a id="link-removed" href="#/removed">已移除的图（${removedIds.length}）</a></p>
      <p id="album-open-note" class="hint">勾中的相册（以及你导入的图），图片才会传给大模型标注。</p>
      <ul id="album-open-list">${albumListHtml(liveAlbums, openOf)}</ul>
    </section>`;

  bindHelp(container); // render 期逐钮绑定（B14 设计 1.2，随 DOM 回收）
  mountImportPanel(container, store); // B50 导入面板（设计 §2.7，挂在旧扫描块上方）

  // 状态行/按钮按需重查当前 DOM（而非首渲捕获）：扫描在途发生 hashchange 重渲时，
  // 旧处理函数也能刷新到新视图的元素——「状态行 / 按钮随 scan.state 同步」（1.3 / §9）
  const setStatus = (text) => {
    const el = container.querySelector('#scan-status');
    if (el) el.textContent = text;
  };
  const setScanButton = (disabled) => {
    const el = container.querySelector('#btn-scan');
    if (el) el.disabled = disabled;
  };
  /** B25 A2 面 3：扫描完成提示（未配好/被拒时告知「本次新增的图标不了」；条件与文案均单源求值） */
  const refreshVisionHint = () => {
    const s = store.getState();
    const text = visionScanHint(visionStatus(s.settings ?? {}, s.annotation), s.scan);
    const el = container.querySelector('#scan-vision-hint');
    if (!el) return;
    el.hidden = !text;
    el.innerHTML = text ? `${text} <a href="#/settings">去「设置」页</a>` : '';
  };
  const refreshStatus = () => {
    const s = store.getState();
    setStatus(statusText(s.scan, s.storageError));
    refreshVisionHint();
  };
  setStatus(statusText(scan, storageError)); // 首渲状态行经 textContent 注入（转义，不走 innerHTML）
  refreshVisionHint(); // 首渲提示：渲染时扫描已是 done+added>0（如引导关闭后的补扫）⇒ 同链求值

  const bindDismiss = () => {
    container.querySelector('#btn-dismiss-notice')?.addEventListener('click', async () => {
      const st = getStorage();
      if (st) await st.putMeta('missingNotice', null); // 关闭 = 已阅，清键
      container.querySelector('#scan-notice')?.remove();
    });
  };
  bindDismiss();

  /** 手动扫描后横幅即时刷新（新丢失出现 → 重绘；已无 → 隐藏） */
  const refreshNotice = async () => {
    const st = getStorage();
    const current = st ? await st.getMeta('missingNotice') : null;
    const existing = container.querySelector('#scan-notice');
    if (!current) {
      existing?.remove();
      return;
    }
    if (existing) existing.outerHTML = noticeHtml(current);
    // 锚 = .view-desc（B14 直标落位后 h1 包进 .view-head，横幅改挂直标之后，与首渲模板位置一致）
    else container.querySelector('.view-desc')?.insertAdjacentHTML('afterend', noticeHtml(current));
    bindDismiss();
  };

  // pen批5（bug修：张数不实时）：开放态改 ul 事件委托——重渲染清单后绑定不丢（原逐钮绑随 innerHTML 回收）
  container.querySelector('#album-open-list')?.addEventListener('change', async (ev) => {
    const input = ev.target.closest('.album-open');
    if (!input) return;
    const st = getStorage();
    if (!st) return; // storageError：开放态无法落库，不谎报已保存
    const albumId = input.dataset.albumId;
    const live = liveAlbums.find((a) => a.albumId === albumId);
    if (!live) return;
    const rows = store.getState().albums;
    const existing = rows.find((r) => r.albumId === albumId);
    const row = existing
      ? { ...existing, displayName: live.displayName, relativePath: live.relativePath, count: live.count, open: input.checked }
      : {
        albumId,
        displayName: live.displayName,
        relativePath: live.relativePath,
        count: live.count,
        open: input.checked,
        discoveredAt: Date.now(),
      };
    await st.putAlbums([row]);
    store.setState({ albums: [...rows.filter((r) => r.albumId !== albumId), row] });
    setStatus('开放状态已保存，下次扫描生效');
  });

  /** pen批5：扫描后刷新相册清单（张数/新增相册实时——原实现 store 回灌但 DOM 快照永不重绘） */
  const refreshAlbumList = async () => {
    try {
      liveAlbums = await source.listAlbums();
    } catch {
      return; // 相册源读失败：保留现清单（与首渲降级一致，错误由扫描路径如实上报）
    }
    const ul = container.querySelector('#album-open-list');
    if (!ul) return;
    const openNow = new Map(store.getState().albums.map((r) => [r.albumId, r.open]));
    ul.innerHTML = albumListHtml(liveAlbums, openNow);
  };

  // B17 条目③ 探测块（每次进入导入页重探）：full/partial 短路零框；denied 每次进页重入授权请求（系统是否弹框由
  // 系统裁决）＝启动扫描同款既有行为；桥失败 → 不插钮、页面照常。仅 level === 'partial' 条件插入 DOM，full/denied 零钮
  // B21：同一回调再挂权限知情区（消费同一探测结果，桥读口不变）——full 零 DOM，partial / denied 出块
  const seq = ++probeSeq;
  void source.requestAccess().then((r) => {
    if (seq !== probeSeq) return; // 旧 render 在途探测已过期（渲染新鲜度守卫）
    mountPermission(container, r, { // B21 接线（唯一调用行；入口与刷新链显式注入）
      reselect: () => source.reselect(),
      openAppSettings: () => source.openAppSettings(),
      onRefresh: refreshAlbumList,
    });
    if (r?.level !== 'denied') void refreshAlbumList(); // B32 #60：授权后清单当刻收敛（denied ⇒ 保持降级，不刷新）
    if (r?.level === 'partial') {
      // 插入护栏（setScanButton 同款重查）：切页（须验同行 #btn-scan）/ 重复触发 → 直返
      // B50：页面上现有两组 .actions（导入面板一组），故改按 #scan-actions 定位旧扫描块（否则钮插错行）
      const actions = container.querySelector('#scan-actions');
      if (!actions || !actions.querySelector('#btn-scan') || actions.querySelector('#btn-add-album')) return;
      actions.insertAdjacentHTML('beforeend', '<button id="btn-add-album" type="button">添加相册</button>');
    }
  }).catch(() => {});

  setScanButton(scan.state === 'scanning');
  container.querySelector('#btn-scan').addEventListener('click', async () => {
    if (store.getState().scan.state === 'scanning') return; // 重入防线一（runScan 模块锁为最终防线）
    store.setState({ scan: { ...initialScanState(), state: 'scanning' } });
    setScanButton(true);
    setStatus('扫描中…');
    try {
      const result = await runScan();
      const st = getStorage();
      if (st) {
        // 写穿后读库回灌（D11：storage 先、store 后，落库后读库回灌，杜绝双源合并漂移）
        store.setState({ stickers: await st.getAllStickers(), albums: await st.getAlbums() });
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
      store.setState({ scan: { ...initialScanState(), state: 'error', error: String(err?.message ?? err) } });
    } finally {
      setScanButton(false);
      await refreshAlbumList(); // pen批5：扫描后张数/清单实时刷新（bug：下方张数不更新）
      refreshStatus();
      await refreshNotice();
      void kickAnnotation({ store }); // 手动扫描后 kick（幂等，触发点二）
    }
  });

  // B17 条目④ 点击块（render 尾 · #scan-actions 事件委托，插钮后绑定不丢）：防重入 → 系统 reselect → 钮态收口 → 回场刷新
  container.querySelector('#scan-actions')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('#btn-add-album');
    if (!btn || btn.disabled) return;
    btn.disabled = true; // 系统框在途防重入（双击 = 双授权框）
    try {
      const level = (await source.reselect())?.level; // 系统框关闭 = activity result 回传 = 回前台
      if (level !== 'partial') btn.remove(); // 升 full / 落 denied → 钮退场（本视图内）
      await refreshAlbumList(); // 复用 pen批5 刷新链：重取 listAlbums 重绘清单
    } catch {
      // 桥失败：保现清单、零状态行写入（#scan-status 归扫描链独占）
    } finally {
      if (btn.isConnected) btn.disabled = false; // 钮在场则恢复可点；已 remove → 跳过
    }
  });
}

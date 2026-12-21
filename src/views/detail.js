/**
 * 详情页（B4 1.2~1.4 / 1.7）：查看（三件套）+ 编辑面 + 保存序 ①-⑤，路由 #/detail/:id。
 * - id 自读 location.hash（decodeURIComponent，main.js 只管 name 分发）；查无 → .empty 不复活写；
 * - 非 done 只读（1.5 D8）：pending/failed 无内容字段、编辑面不渲染，#detail-status 给状态提示；
 * - 保存串行链（D5/F2）：click 序 = 落库序，①-⑤ 全链入链——③ 构造延至链首（每次构造自最新已保存记录，
 *   annotationRev 单调 +1 由链序保证）；「已保存」即终态；文本路即时由 ⑤ putSticker + setState 保证（search.js 读 store）。
 * - 发送面（B6 1.2 / D10）：#detail-image 点击=复制（点图语义全局一致）+ #btn-copy/#btn-share（B4 预留位兑现），
 *   全部标注状态可用（pending/failed 也可发）——绑定先于非 done 早返回。
 * - 单张重标（B76 §2.5）：备注框 #detail-hint + 「重新标注」钮 **恒可用**（非 done 也能带备注再试），
 *   与复制/移除同层绑在非 done 早返回之前；成功后记录回 pending、一次性状态行走模块级单槽跨过重渲染。
 * - 界面返回按钮（B7 1.7）：两渲染分支首子元素 #btn-back（←），模块级共享 bindBackButton——
 *   有来路 history.back() 回上一页 / 无来路（history.length≤1）location.hash='#/' 回根页，永不退出。
 * - B18 1.4/1.5 闸③：分享钮随相册可见性收（关相册不渲染 · D10，复制钮恒在）；详情不滤（拍板「详情可看」）。
 */
import { getAlbumSource } from '../services/albumSource.js';
import { isRecordOpen } from '../services/albumOpen.js';
import { getStorage } from '../services/storage.js';
import { thumbUrl } from '../services/thumbs.js';
import { splitTagsInput, formatTagsForEdit, isSameEdit, buildEditedRecord } from '../services/correctFormat.js';
import { copySticker, shareSticker } from '../services/send.js';
import { relabelOne } from '../services/relabelOne.js';
import { helpBtn, helpBody, bindHelp } from '../ui/help.js';
import { setPendingRemoveNotice } from '../ui/removeNotice.js';

/** HTML 文本/属性最小转义（displayName 来自媒体库，可能含特殊字符） */
function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 当前 hash 的 detail id（入口 encodeURIComponent / 详情 decodeURIComponent 往返）；畸形编码不抛错，按查无处置（1.2） */
function currentHashId() {
  const raw = location.hash.replace(/^#\/detail\//, '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // 畸形百分号序列（如 #/detail/%）→ 查找不命中 → .empty，不白屏
  }
}

/** 界面返回按钮（B7 件④ 扩展 · 1.7）：有来路回上一页（语义表行 1），无来路回根页 */
function bindBackButton(container) {
  container.querySelector('#btn-back').addEventListener('click', () => {
    if (history.length > 1) history.back();
    else location.hash = '#/';
  });
}

/** 重标成功的一次性状态行（§2.5：队列进度只有一个家——标注页，详情页不复制进度面） */
const RELABEL_DONE_TEXT = '已排入重新标注，标注页可见进度';

/** 重标失败原因的就地文案（§2.5 五因各一句；原因是 relabelOne 契约里的闭集） */
const RELABEL_FAIL_TEXT = {
  missing: '这张图已被移除，未重标',
  running: '这张图正在标注，稍后再试',
  storage: '本地存储不可用，未重标',
  'vision-config': '还没配置 AI 服务，去设置页填 Key',
  readMedia: '读不到相册图片，无法重标',
};

/**
 * 重标一次性状态行单槽（B76 §2.5 · 与 ui/removeNotice.js 同形）：点「重新标注」后本页会重渲染，
 * 重渲染先把 #detail-status 刷回 statusText ⇒ 提示先落单槽、由 render 消费一次并清空。
 * 带 id：切到另一张图的详情时，过期提示不串到别人页面上。
 * @type {{ id: string, text: string }|null}
 */
let relabelNotice = null;

/** 记下重标后的一次性提示（单槽，后来的覆盖前一个） */
function setPendingRelabelNotice(entry) {
  relabelNotice = entry ?? null;
}

/** 取走待显示的重标提示并清空（恰一次消费） */
function takePendingRelabelNotice() {
  const v = relabelNotice;
  relabelNotice = null;
  return v;
}

export async function render(container, store) {
  const id = currentHashId();
  const record = store.getState().stickers.find((s) => s.id === id) ?? null;

  // 查无态（1.2 / 1.7 三态之一）：不渲染编辑面、不复活写；返回按钮在 early return 前绑定（B7 1.7）
  if (!record) {
    container.innerHTML = '<section class="view">'
      + '<button id="btn-back" type="button" aria-label="返回">←</button>'
      + '<p class="empty">这张图已不在图库</p></section>';
    bindBackButton(container);
    return;
  }

  // B18 分享随可见性收（D10）：关相册不渲染 #btn-share（机验面 = 元素计数 0），重勾后回场恢复渲染；
  // 复制钮恒在（本机面）、详情按 id 直取不滤（拍板「详情可看」——本机浏览非传输面）；
  // 判据 = albumOpen.isRecordOpen（store 侧同步 state · 无行 fail-closed · f: 记录恒开放）
  const shareVisible = isRecordOpen(store.getState().albums, record);
  const src = await thumbUrl(record, getAlbumSource());
  const editable = record.status === 'done';
  const ocrText = String(record.ocr ?? '') === '' ? '（无图上文字）' : String(record.ocr);
  // 失败原因可见（B8 1.7/D9）：lastError 非空 → 带原因展示，空则保持原文案；esc 包裹在 #detail-status 渲染处
  const statusText = record.status === 'pending' ? '标注还没完成，完成后可编辑'
    : record.status === 'failed'
      ? (record.lastError ? `标注失败了，去标注页重试（原因：${record.lastError}）` : '标注失败了，去标注页重试')
      : '';
  const ro = editable ? '' : ' readonly';

  container.innerHTML = `
    <section class="view detail">
      <button id="btn-back" type="button" aria-label="返回">←</button>
      <h1>图片详情</h1>
      <p class="view-desc">改完点「保存」，搜索结果立即更新，无需重启。</p>
      <img id="detail-image" src="${src}" alt="${esc(record.ref?.displayName ?? record.id)}"
           data-media-id="${esc(record.ref?.mediaStoreId ?? '')}" />
      <div class="form-group">
        <div class="field">
          <div class="field-head">
            <label for="detail-tags">标签</label>
            ${helpBtn('detail-tags', '标签字段说明')}
          </div>
          <input id="detail-tags" type="text" value="${esc(formatTagsForEdit(record.tags))}"
                 placeholder="标签，用、分隔" autocomplete="off"${ro} />
          ${helpBody('detail-tags', '<div>关键词用「、」隔开，至少留 1 个。</div><div>保存后新词马上能搜到。</div>')}
        </div>
        <div class="field">
          <div class="field-head">
            <label for="detail-description">描述</label>
            ${helpBtn('detail-description', '描述字段说明')}
          </div>
          <textarea id="detail-description" placeholder="一句中文描述（可空）"${ro}>${esc(record.description ?? '')}</textarea>
          ${helpBody('detail-description', '<div>给这张图写一句话，可以不填。</div><div>保存后搜索也匹配这句话。</div>')}
        </div>
        <div class="field">
          <div class="field-head">
            <span>OCR</span>
            ${helpBtn('detail-ocr', 'OCR 字段说明')}
          </div>
          <div id="detail-ocr">${esc(ocrText)}</div>
          ${helpBody('detail-ocr', '<div>图上认出来的字，只能看不能改。</div><div>搜图上的原话就靠它。</div>')}
        </div>
      </div>
      <div class="actions">
        <button id="btn-copy" type="button">复制</button>
        ${shareVisible ? '<button id="btn-share" type="button">分享</button>' : ''}
        ${editable ? '<button id="btn-save" type="button">保存</button>' : ''}
        <button id="btn-relabel" type="button">重新标注</button>
        <button id="btn-remove" type="button" class="btn-remove">移除</button>
      </div>
      <div class="form-group">
        <div class="field">
          <div class="field-head">
            <label for="detail-hint">备注</label>
            ${helpBtn('detail-hint', '备注说明')}
          </div>
          <textarea id="detail-hint" rows="2" placeholder="给这张图记一句备注（重新标注时带给 AI）">${esc(record.userHint ?? '')}</textarea>
          ${helpBody('detail-hint', '<div>备注只给 AI 看，不影响搜索结果。</div><div>点“重新标注”会用最新提示词覆盖现有标签与描述。</div>')}
        </div>
      </div>
      <p id="detail-status" role="status">${esc(statusText)}</p>
    </section>`;

  bindHelp(container); // render 期逐钮绑定（B14 设计 1.2，只读/编辑两分支共用——查无态不渲染问号）

  // 界面返回按钮（B7 1.7）：正常分支绑在其余绑定之前（先于非 done 早返回，与发送面同理由）
  bindBackButton(container);

  /** 状态行写入（错误态 .error）；过期回调重查当前容器 + hash 归属判空（B3 §9 同款精神，防串视图污染）
   *  B76 §2.5：定义上移到早返回之前——备注框与「重新标注」恒可用，非 done 分支也要能写状态；runSave 复用同一闭包 */
  const setStatus = (text, isError = false) => {
    const el = container.querySelector('#detail-status');
    if (!el || currentHashId() !== id) return;
    el.textContent = text;
    el.classList.toggle('error', isError);
  };

  // 发送面（B6 1.2 / D10）：发送只要字节，标注状态与发送无关——绑定先于非 done 早返回
  container.querySelector('#detail-image').addEventListener('click', () => {
    void copySticker(record); // 点图=复制（REQ 2.4）
  });
  container.querySelector('#btn-copy').addEventListener('click', () => {
    void copySticker(record);
  });
  container.querySelector('#btn-share')?.addEventListener('click', () => {
    void shareSticker(record); // 关相册无钮 → ?. 短路（B18 分享随可见性收）
  });

  // B70：移除入口（自图库卡搬来）。所有分支可用（不依赖 editable）；语义与 B28 逐字一致
  container.querySelector('#btn-remove')?.addEventListener('click', async () => {
    if (!confirm('从 app 移除这张？相册原图不会被删除。以后扫描不会再自动导入它，可在导入页「已移除的图」里找回。')) return;
    const st = getStorage();
    if (!st) return; // storageError：无删除通道，页面照常展示
    await st.removeSticker(id);
    store.setState({ stickers: store.getState().stickers.filter((s) => s.id !== id) });
    setPendingRemoveNotice(record); // 交给图库渲染撤销提示（单槽）
    location.hash = '#/gallery'; // 图已没了 → 回图库（详情页再渲染会落查无态）
  });

  // B76 单张重标（§2.5）：备注框与按钮恒可用（与复制/移除同「恒可用」面；pending/failed 也能带备注再试）
  container.querySelector('#btn-relabel')?.addEventListener('click', async () => {
    const userHint = container.querySelector('#detail-hint')?.value ?? '';
    const res = await relabelOne({ id, userHint, store });
    if (!res.ok) {
      setStatus(RELABEL_FAIL_TEXT[res.reason] ?? '重标失败', true); // 五因各一句，就地写状态行（零写库）
      return;
    }
    // 入队成功：记录已回 pending ⇒ 先刷 store 再重渲染本页（备注可见、编辑面随状态收）；提示走单槽跨过这次 render
    store.setState({ stickers: store.getState().stickers.map((s) => (s.id === id ? res.record : s)) });
    setPendingRelabelNotice({ id, text: RELABEL_DONE_TEXT });
    await render(container, store);
  });

  // 一次性状态行（§2.5 写序）：render 已按 statusText 刷过 #detail-status，此处消费单槽覆盖它
  //（下一次重渲染回到 statusText —— 重标成功后即 pending 那句）
  const notice = takePendingRelabelNotice();
  if (notice && notice.id === id) setStatus(notice.text);

  if (!editable) return; // 非 done：只读 + 状态提示，编辑面（#btn-save）不渲染（1.5 D8）

  /** 保存串行链（D5/F2）：每次点击入链一个任务、自链首顺序跑（click 序 = 落库序） */
  let chain = Promise.resolve();

  /** 保存序 ①-⑤（1.4）：全部在保存串行链内执行；edits 取点击时输入（用户提交意图），基记录取链内最新 */
  const runSave = async ({ tagsText, description }) => {
    // ① 归一校验：0 项 → 阻止保存（零写库），焦点回 #detail-tags
    const tags = splitTagsInput(tagsText);
    if (tags.length === 0) {
      setStatus('至少保留 1 个标签', true);
      if (currentHashId() === id) container.querySelector('#detail-tags')?.focus();
      return;
    }
    const edits = { tags, description };
    // ② 无改动短路（基=最新已保存记录）：零写库、零 rev 增长
    const cur = store.getState().stickers.find((s) => s.id === id) ?? null;
    if (cur && isSameEdit(cur, edits)) {
      setStatus('没有改动');
      return;
    }
    // ③ 构造（延至链首，基=最新已保存记录）：rev+1 + 保存写失效先行（vector=null，D4）
    const next = cur ? buildEditedRecord(cur, edits, Date.now()) : null;
    // ④ 存在性核对（快速失败闸）：store 当前查无该 id → 弃写（绝不复活写，B3 1.5 ⑦ 同构）
    if (!next) {
      setStatus('这张图已被移除，未保存');
      return;
    }
    // ⑤ 落库前复核闸（紧邻 putSticker）：库中查无即弃（残窗缩至微秒级，1.7）→ 写库 + setState（文本路即时）
    const storage = getStorage();
    try {
      if (!storage || store.getState().storageError) throw new Error('storage unavailable');
      const rows = await storage.getAllStickers();
      if (!rows.some((r) => r.id === id)) {
        setStatus('这张图已被移除，未保存');
        return;
      }
      await storage.putSticker(next);
    } catch {
      setStatus('本地存储不可用，保存失败', true); // 输入保留，可重试
      return;
    }
    store.setState({ stickers: store.getState().stickers.map((s) => (s.id === id ? next : s)) });
    setStatus('已保存'); // 终态（1.4 保存链 ①-⑤）
  };

  container.querySelector('#btn-save').addEventListener('click', () => {
    const tagsText = container.querySelector('#detail-tags')?.value ?? '';
    const description = container.querySelector('#detail-description')?.value ?? '';
    chain = chain
      .then(() => runSave({ tagsText, description }))
      .catch((err) => console.error('保存任务异常:', err)); // 单任务异常不裂链
  });
}

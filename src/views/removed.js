/**
 * 已移除的图（B28 §2.3 · 独立路由 `#/removed`，入口 = 导入页 `#link-removed`）
 * 清单成员 = 墓碑数组（`meta.removed` · 追加序倒序）；行内容全来自归档快照——不查相册源、不取缩略图（D5）。
 * 行三链：有快照 → 「恢复」/「彻底放弃恢复」；无快照 → 「重新导入」/「彻底放弃恢复」；
 * 无快照三来源（旧数据 / FIFO 淘汰 / 已放弃恢复）按 `removedNoSnapshot` 标记在行上分别如实说明（D13）。
 * 本页不设 `.view-desc` / `.help-btn`（既有页形态计数零扰动）；披露行常驻（不弹框）。
 */
import { getStorage, REMOVED_ARCHIVE_CAP } from '../services/storage.js';
import { isRecordOpen } from '../services/albumOpen.js';

/** HTML 文本/属性最小转义（displayName 来自媒体库，可能含特殊字符） */
function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 摘要行（§2.4 №4）：可找回上限取 `REMOVED_ARCHIVE_CAP`——禁止另写字面值（§2.1 常量唯一权威源）。
 * @param {number} total 墓碑总数（= 本页行数）
 * @param {number} restorable 其中有归档快照的行数
 */
export function summaryText(total, restorable) {
  return `共 ${total} 张被移除 · 其中 ${restorable} 张可找回（最多保留最近 ${REMOVED_ARCHIVE_CAP} 张的快照）`;
}

/**
 * 「彻底放弃恢复」confirm 文案（§2.4 №7 有快照行 / №7b 无快照行 · §9：无副本可删时文案不得承诺「删副本」）。
 * @param {boolean} hasSnapshot 该行是否有可恢复副本
 */
export function dropConfirmText(hasSnapshot) {
  return hasSnapshot
    ? '放弃这张的找回副本？这张图仍不会自动导入；只是不再保留可恢复的副本（含已标注的内容）。'
    : '此条没有可找回的原图（没有可放弃的副本）；放弃后这张图仍不会自动导入，本行保留为移除记录。';
}

/** 「已移除 MM-DD HH:mm」（本地时区 · 两位补零） */
function removedAtText(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 无快照行说明（§2.4 №6a-6c 三来源分别如实说明；上限数字同样取常量） */
function noCopyText(reason) {
  if (reason === 'evicted') return `可恢复的副本已清理（只保留最近 ${REMOVED_ARCHIVE_CAP} 张）`;
  if (reason === 'dropped') return '已放弃恢复（这张仍不会自动导入）';
  return '较早的移除记录（没有可恢复的副本）';
}

/** 无快照行没有记录 ⇒ 名称只能取 id 里的图片编号（§2.4 №6d） */
function mediaLabel(id) {
  return `图片 ${String(id).replace(/^m:/, '')}`;
}

/** 行标签：有快照用 displayName，无快照用编号 */
function rowLabel(entry) {
  return entry?.snapshot?.ref?.displayName ?? mediaLabel(entry?.id ?? '');
}

/** 单行 HTML：`li.removed-row[data-id]`，动作链按有无快照切换（§2.3 行形态） */
function rowHtml(entry) {
  const meta = entry.snapshot
    ? (entry.removedAt == null ? '' : `已移除 ${removedAtText(entry.removedAt)}`)
    : noCopyText(entry.noCopy);
  const actions = entry.snapshot
    ? '<button type="button" class="btn-restore">恢复</button>'
      + '<button type="button" class="btn-drop">彻底放弃恢复</button>'
    : '<button type="button" class="btn-reimport">重新导入</button>'
      + '<button type="button" class="btn-drop">彻底放弃恢复</button>';
  return `<li class="removed-row actions" data-id="${esc(entry.id)}">
        <span>${esc(rowLabel(entry))}</span>
        <span>${esc(meta)}</span>
        ${actions}
      </li>`;
}

/** 披露行（§2.4 №5 逐字 · §8 边界披露的用户可见面 · 常驻本页） */
const HINT_TEXT = '说明：app 用系统给的图片编号记住被移除的图——图片在相册里改名、移动或重新保存后编号会变，'
  + '这张会被当成新图重新导入；系统重建相册库后，新图也可能恰好顶上旧编号而被误跳过。'
  + '被移除的图永远不会自动导入回来，原图已不在相册的图不在这里。';

export async function render(container, store) {
  const storage = getStorage();
  /** 结果行（§2.4 №8-№10/№13 · 单行互斥）：paint 时随模板重绘，动作只改它 */
  let status = '';
  /** 本次绘制行的 id → 行（结果文案取名称用；不重新查库） */
  let byId = new Map();

  /** 整页绘制：每次动作后重读清单重画（行数/行态/结果行同步；无缩略图零 IO，无水位类不变量） */
  async function paint() {
    const offline = !storage || store.getState().storageError; // 库不可用（§2.4 №11）：三链均无通道，页面照常展示
    const rows = storage ? await storage.listRemoved() : [];
    byId = new Map(rows.map((r) => [r.id, r]));
    container.innerHTML = `
    <section class="view">
      <h1>已移除的图</h1>
      ${offline ? '<p class="storage-error">本地存储不可用</p>' : `${summaryHtml(rows)}${listHtml(rows)}`}
      <p id="removed-status" role="status" aria-live="polite">${esc(status)}</p>
      <p id="removed-hint" class="hint">${HINT_TEXT}</p>
    </section>`;
    container.querySelector('#removed-list')?.addEventListener('click', onListClick);
  }

  function summaryHtml(rows) {
    return `<p id="removed-summary">${esc(summaryText(rows.length, rows.filter((r) => r.snapshot).length))}</p>`;
  }

  /** 清单区：空态 `.empty`（№12）与清单 `ul` 互斥 */
  function listHtml(rows) {
    return rows.length === 0
      ? '<p class="empty">没有已移除的图。</p>'
      : `<ul id="removed-list">${rows.map(rowHtml).join('\n')}</ul>`;
  }

  /** 结果行写入（不重读库）：catch 分支用——写失败后重画可能再次失败 */
  function setStatusText() {
    const el = container.querySelector('#removed-status');
    if (el) el.textContent = status;
  }

  async function onListClick(ev) {
    const btn = ev.target.closest('button');
    const row = btn?.closest('.removed-row');
    if (!btn || !row || !storage) return;
    const id = row.dataset.id;
    try {
      if (btn.classList.contains('btn-restore') || btn.classList.contains('btn-reimport')) await actRestore(id);
      else if (btn.classList.contains('btn-drop')) await actDrop(id);
    } catch {
      // 存储写失败（配额/中断 → §2.4 №11「任一动」）：如实单行提示，不进重画（避免二次失败）；行态保持原样
      status = '本地存储不可用';
      setStatusText();
    }
  }

  /** 恢复 / 重新导入（§2.2 三态）：成功后读库回灌 store（D11 同形），结果行按 mode 出文案（№8/№9） */
  async function actRestore(id) {
    const res = await storage.restoreSticker(id);
    if (!res?.ok) {
      status = '恢复失败：这张的移除记录已不在'; // №13
      await paint();
      return;
    }
    store.setState({ stickers: await storage.getAllStickers(), albums: await storage.getAlbums() });
    if (res.mode === 'snapshot') {
      const name = res.record?.ref?.displayName ?? mediaLabel(id);
      status = isRecordOpen(store.getState().albums, res.record)
        ? `已恢复：${name}`
        : `已恢复：${name}（所在相册当前未勾选，勾选后才能看到）`;
    } else if (res.mode === 'reimport') {
      status = '已重新导入：接下来会重新标注这张（按量计费）'; // №9（f: 记录无快照，回库后直接进标注队列；不涉及扫描）
    } else {
      status = '已恢复：图库里已有这张'; // already-present：本机已有同 id 行，零覆盖
    }
    await paint();
  }

  /** 彻底放弃恢复（§2.1 · D8）：只删找回副本、墓碑保留 ⇒ 行进无快照态、图不复活；二次确认（№7 有快照 / №7b 无快照） */
  async function actDrop(id) {
    const entry = byId.get(id) ?? { id };
    if (!confirm(dropConfirmText(!!entry.snapshot))) return;
    const label = rowLabel(entry);
    const res = await storage.dropRestoreCopy(id);
    status = res?.ok
      ? `已放弃恢复：${label}（这张仍不会自动导入；本行保留为移除记录）` // №10
      : '恢复失败：这张的移除记录已不在';
    await paint();
  }

  await paint();
}

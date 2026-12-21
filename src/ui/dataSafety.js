/**
 * 设置页「数据安全」区（B26 §1.6/§2.3 · 条目 A4 导出/导入 + B7 清空）：区骨架 + 三链绑定 + 落盘/读文件。
 * 零新依赖：导出落盘走原生桥 `ShareNative.saveBackupFile`（API ≥29 写系统「下载」；24–28 写缓存 + 分享面板）；
 * 桥不在（浏览器 / Playwright）回落 `Blob` + `a[download]`。导入走隐藏 `<input type=file>` + `file.text()`。
 * 结果行 `#data-safety-status` 单行互斥（同设置页既有 `#conn-status` 形态）。
 */
import { getStorage } from '../services/storage.js';
import { exportBackup, importBackup, parseBackup, planImport } from '../services/backup.js';
import { getAlbumSource } from '../services/albumSource.js';
import { toBase64 } from '../services/updateFetch.js';
import { APP_VERSION } from '../version.js';
import { STORAGE_UNAVAILABLE } from '../services/userCopy.js';
import { DATA_LOSS_NOTICE } from './supportInfo.js';
import { initialAnnotationState } from '../services/annotate.js';
import { runLibraryMutation } from '../services/annotateWriteGuard.js';

/** 导入失败文案（§9 五档 · reason ∈ parse|format|format-version|shape|row-shape） */
const IMPORT_FAIL_TEXT = {
  parse: '导入失败：备份文件无法解析',
  format: '导入失败：不是本应用的备份文件',
  'format-version': '备份文件版本较新，请升级 app 后导入',
  shape: '导入失败：备份文件结构不完整',
  'row-shape': '导入失败：备份文件内容不完整',
};

/** 导入失败文案取值（未知 reason 归解析档——文案链不留空） */
function importFailText(reason) {
  return IMPORT_FAIL_TEXT[reason] ?? IMPORT_FAIL_TEXT.parse;
}

/** 清空确认块正文（§9 逐字 · N = 当前本机标注条数） */
function clearConfirmText(count) {
  return `清空本机所有标注数据？将删除 ${count} 张图片的标签 / 描述 / OCR 与手工修改，以及「已移除」记录`
    + '（这些图会在下次扫描时重新出现）——原图不受影响，且不可撤销。'
    + '已开放的相册会在下次扫描时重新登记并重新标注（按量计费）；导入的图则需重新导入。'
    + '建议先点「先导出一份备份」：备份含移除记录，导回后连移除意图一起恢复。'
    + '若之后要找回：先把图重新导进来（或扫描重新登记），再导入备份（顺序反了会全数跳过）。';
}

/** 导入结果行（§9）：已恢复 / 保留本机（同代 + 本机较新 + 内容已变不恢复）/ 跳过 / 已移除 */
function importResultText(stats) {
  const kept = stats.same + stats.kept + stats.stale;
  const base = `已恢复 ${stats.restored} 条 · 保留本机 ${kept} 条 · 跳过 ${stats.skipped} 条 · 已移除 ${stats.removedApplied} 条`;
  return stats.skipped > 0
    ? `${base}（跳过的记录在本机没有对应图片；请等启动扫描完成后再导入一次）`
    : base;
}

/** 数据安全区骨架（顶部告知行 / 动作行 / 隐藏 file input / 隐藏确认块 / 结果行）——五区之第二（§1.7） */
export function dataSafetyHtml(store) {
  const count = (store?.getState?.().stickers ?? []).length;
  return `
      <div class="form-group" id="data-safety-group">
        <div class="field-head"><h2>数据安全</h2></div>
        <p id="settings-data-safety" class="notice">${DATA_LOSS_NOTICE}</p>
        <div class="actions">
          <button id="btn-export-backup" type="button">导出备份</button>
          <button id="btn-import-backup" type="button">导入备份</button>
          <button id="btn-clear-data" type="button" class="btn-danger">清空本机标注数据</button>
        </div>
        <input type="file" id="import-file" accept="application/json,.json" hidden />
        <div id="clear-confirm" class="confirm-block" hidden>
          <p id="clear-confirm-text">${clearConfirmText(count)}</p>
          <div class="actions">
            <button id="btn-clear-export" type="button">先导出一份备份</button>
            <button id="btn-clear-confirm" type="button" class="btn-danger">确认清空</button>
            <button id="btn-clear-cancel" type="button">取消</button>
          </div>
        </div>
        <p id="data-safety-status" role="status" aria-live="polite"></p>
      </div>`;
}

/**
 * 落盘（原生存在 → `ShareNative.saveBackupFile`；否则 `Blob` + `a[download]`）。
 * 消费方 = 备份导出链 + 请求日志导出链（B74 自 `saveBackupToDevice` 更名：第二个消费方到达后「备份」已在说谎）。
 * @returns {Promise<{ mode: 'downloads'|'share'|'browser', fileName: string }>}
 */
export async function saveTextToDevice(name, text) {
  const source = getAlbumSource();
  if (typeof source?.saveBackupFile === 'function') {
    const ret = await source.saveBackupFile({ name, data: toBase64(new TextEncoder().encode(text)) });
    const location = typeof ret?.location === 'string' && ret.location ? ret.location : name;
    return { mode: ret?.mode === 'share' ? 'share' : 'downloads', fileName: location.split('/').pop() };
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000); // 延后释放：部分浏览器在 click 后仍需读 blob
  return { mode: 'browser', fileName: name };
}

/** 绑定导出 / 导入 / 清空三链（render 期逐钮绑定——DOM 随 render 回收 ⇒ 无跨渲泄漏） */
export function bindDataSafety(container, store) {
  const q = (id) => container.querySelector(`#${id}`);
  const status = q('data-safety-status');
  const input = q('import-file');
  const confirmBlock = q('clear-confirm');
  if (!status || !input) return; // 结构缺失（手改 HTML）：静默降级，启动不炸
  const setStatus = (text) => { status.textContent = text; };
  /** 存储可用前置（§9「存储不可用（任一动）」）：不可用 ⇒ 单源全句、零下载零原生调用 */
  const storageReady = () => {
    const storage = getStorage();
    if (!storage || store.getState().storageError) { setStatus(STORAGE_UNAVAILABLE); return null; }
    return storage;
  };

  /** 导出链（§2.3）：读库 → 组装文本 → 落盘 → 结果行 */
  const doExport = async () => {
    const storage = storageReady();
    if (!storage) return;
    try {
      const res = await exportBackup({ storage, appVersion: APP_VERSION });
      const saved = await saveTextToDevice(res.name, res.text);
      if (saved.mode === 'downloads') setStatus(`已导出 ${res.count} 条标注到 下载/${saved.fileName}`);
      else if (saved.mode === 'share') {
        setStatus(`已导出 ${res.count} 条标注（${saved.fileName}）。请在弹出的分享面板里选「保存到文件」/发送给自己；缓存里的副本会在系统清理时被删`);
      } else setStatus(`已导出 ${res.count} 条标注（${saved.fileName}）`);
    } catch (err) {
      setStatus(`导出失败：${err?.message ?? err}`); // 不谎报成功
    }
  };

  /** 导入链（§2.3）：parse（失败即止、零写入）→ plan → confirm 摘要 → 落库 → store 回灌 → 结果行 */
  const doImport = async (file) => {
    const storage = storageReady();
    if (!storage) return;
    setStatus('');
    try {
      let text;
      try {
        text = await file.text();
      } catch {
        setStatus(importFailText('parse'));
        return;
      }
      const preview = parseBackup(text);
      if (!preview.ok) { setStatus(importFailText(preview.reason)); return; }
      const plan = planImport({ local: await storage.getAllStickers(), localRemoved: await storage.getRemovedIds(), doc: preview.doc });
      const kept = plan.stats.same + plan.stats.kept + plan.stats.stale;
      const go = confirm(`将导入 ${plan.stats.total} 条标注记录，其中恢复 ${plan.stats.restored} 条、保留本机 ${kept} 条、跳过 ${plan.stats.skipped} 条。继续？`);
      if (!go) { setStatus('已取消'); return; }
      // B35：库级变更临界区（确认框之后取锁，不在用户对话期间持锁）——beginMutation 使此前所有在途 run 整轮失效
      const res = await runLibraryMutation(async () => {
        const r = await importBackup({ storage, text });
        if (r.ok) store.setState({ stickers: await storage.getAllStickers() }); // 与 annotate publish / scan 回灌同形
        return r;
      });
      if (!res.ok) { setStatus(importFailText(res.reason)); return; }
      setStatus(importResultText(res.stats));
    } catch {
      setStatus(STORAGE_UNAVAILABLE); // 存储读写失败（配额/中断）：如实单行提示，不谎报成功
    }
  };

  /** 清空链（§2.3）：确认 → `clearAnnotationData` → store 回灌（stickers 空 + 标注计数归零）→ 结果行 */
  const doClear = async () => {
    const storage = storageReady();
    if (!storage) return;
    setStatus(''); // §9 交互细节：导入/清空进行中先清空结果行
    try {
      // B35：库级变更临界区（epoch + 1 ⇒ 在途 run 整轮失效；临界区内新 run 被 isMutating 挡下）
      await runLibraryMutation(async () => {
        const count = (await storage.getAllStickers()).length;
        await storage.clearAnnotationData();
        store.setState({ stickers: [], annotation: initialAnnotationState() });
        if (confirmBlock) confirmBlock.hidden = true;
        setStatus(`已清空本机标注数据（${count} 条）`);
      });
    } catch {
      setStatus(STORAGE_UNAVAILABLE); // 存储写失败（配额/中断）：如实单行提示
    }
  };

  q('btn-export-backup')?.addEventListener('click', () => { void doExport(); });
  q('btn-import-backup')?.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = ''; // 复位：同一文件可再次选择
    if (file) void doImport(file);
  });
  q('btn-clear-data')?.addEventListener('click', () => {
    const text = q('clear-confirm-text');
    if (text) text.textContent = clearConfirmText((store.getState().stickers ?? []).length); // 展开时文案含实时条数
    if (confirmBlock) confirmBlock.hidden = false;
  });
  q('btn-clear-export')?.addEventListener('click', () => { void doExport(); }); // 先导出一份：不自动清空
  q('btn-clear-confirm')?.addEventListener('click', () => { void doClear(); });
  q('btn-clear-cancel')?.addEventListener('click', () => { if (confirmBlock) confirmBlock.hidden = true; });
}

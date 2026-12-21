/**
 * 单张重标（B76 §2.4）：详情页读备注 → 一次写库把 `userHint` 与 `status='pending'` 落同一行
 * → 既有标注 run 照常取件（队列即库态 · 零新队列、零新状态）。
 * 不看版本陈旧、不受「手改过」筛选限制（判据⑪ ①：用户主动点即明确意图）；批量重标口径零改
 * （annotateRelabel.js 一字不改）。顺序即判据顺序——每步失败都零写。
 */
import { getStorage } from './storage.js';
import { getAlbumSource } from './albumSource.js';
import { precheck, kickAnnotation } from './annotate.js';

/**
 * @param {{ id: string, userHint?: string, storage?: object, store?: object, source?: object,
 *           now?: () => number, kick?: Function }} opts
 *   `store` 只透传给 `kick`（标注页进度回灌：annotate.js 取 `opts.store`、有则写状态；漏传只让进度不刷新）
 * @returns {Promise<{ ok: true, record: object }
 *   | { ok: false, reason: 'storage'|'missing'|'running'|'vision-config'|'readMedia' }>}
 */
export async function relabelOne({ id, userHint, storage, store, source, now = Date.now, kick = kickAnnotation }) {
  const st = storage ?? getStorage();
  if (!st) return { ok: false, reason: 'storage' };
  const src = source ?? getAlbumSource();
  // 自库定位当前行：查无即弃（不复活写，与详情页查无态同判据）；读失败同归 storage（不冒泡成未处理拒绝）
  let cur;
  try {
    cur = (await st.getAllStickers()).find((r) => r.id === id) ?? null;
  } catch (err) {
    console.error('单张重标读取失败:', err);
    return { ok: false, reason: 'storage' };
  }
  if (!cur) return { ok: false, reason: 'missing' };
  // 业务闸（4.6）：在途 run 的写回用取件时快照 `{ ...item }`（成功 annotateItem、失败／门禁 annotateFailure 同形）
  // ⇒ 此刻写备注会被覆盖回旧值；拒绝并明示，不让用户数据静默丢失
  if (cur.status === 'running') return { ok: false, reason: 'running' };
  const pre = await precheck({ storage: st, source: src });
  if (pre.reason) return { ok: false, reason: pre.reason }; // vision-config / readMedia（预检单源）
  // 备注与入队同一行、同一次写（4.3）：结构上没有「备注存了但没入队」的中间态
  const record = { ...cur, userHint: String(userHint ?? '').trim(), status: 'pending', updatedAt: now() };
  try {
    await st.putSticker(record);
  } catch (err) {
    console.error('单张重标写入失败:', err);
    return { ok: false, reason: 'storage' }; // 写失败 = 零入队、零 kick：不谎报成功
  }
  // kick 不 await 整轮：详情页不等一次标注跑完（与导入侧收尾 kick 同形）；异常不外抛
  void Promise.resolve(kick({ storage: st, store, force: true })).catch((err) => console.error('单张重标 kick 异常:', err));
  return { ok: true, record };
}

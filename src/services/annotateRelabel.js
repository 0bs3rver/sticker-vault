/**
 * 旧版标注重标（B23）：筛选（版本不符 ∧ 开放域 ∧ 未手改）+ 批量翻 pending + kick。
 * 队列复用既有四态语义（pending 即队列 · B3 D2）——零新队列、零新字段、零 schema 改；
 * 闸①「开放域」与 D6/D7（留库不传 / 重勾恢复）由既有 isRecordOpen 与 runAnnotation 承接。
 * 依赖方向单向：annotateRelabel → annotate（不反向），故不引入循环依赖。
 */
import { isRecordOpen } from './albumOpen.js';
import { getStorage } from './storage.js';
import { getAlbumSource } from './albumSource.js';
import { ANNOTATE_PROMPT_VERSION } from './annotateFormat.js';
import { precheck, kickAnnotation } from './annotate.js';

/** 手改判定线：0=扫描登记 · 1=首标落库 · ≥2=用户手改过（correctFormat.js:58 每次保存 +1） */
const MANUAL_REV_MIN = 2;

/** 陈旧标注拆分（纯函数 · 单一事实源：视图计数与批量翻转共用同一筛） */
export function staleLabelSplit(rows, albums) {
  const stale = (rows ?? []).filter((r) => r?.status === 'done'
    && r.promptVersion !== ANNOTATE_PROMPT_VERSION
    && isRecordOpen(albums, r)); // B50：f: 记录无 ref.albumId，按相册判会恒 false（导入的图永远进不了重标集）
  return {
    relabel: stale.filter((r) => (r.annotationRev ?? 0) < MANUAL_REV_MIN),
    kept: stale.filter((r) => (r.annotationRev ?? 0) >= MANUAL_REV_MIN),
  };
}

/** 批量翻转 + kick；预检未过 → 0（零翻转零请求） */
export async function relabelStale(opts = {}) {
  const storage = opts.storage ?? getStorage();
  if (!storage) return 0;
  const source = opts.source ?? getAlbumSource();
  if ((await precheck({ storage, source })).reason) return 0;
  const albums = await storage.getAlbums();
  const rows = staleLabelSplit(await storage.queryByStatus('done'), albums).relabel;
  const at = (opts.now ?? Date.now)();
  for (const r of rows) await storage.putSticker({ ...r, status: 'pending', updatedAt: at });
  await kickAnnotation(opts);
  return rows.length;
}

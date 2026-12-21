/**
 * 陈旧重标集收 f: 记录（B50 §2.6 · AC-22 · T16）
 * 改前 `open.has(r.ref.albumId)` 对 f: 记录恒 false（ref 无 albumId）⇒ 导入的图永远进不了重标集，
 * views/annotate.js 的「有 N 张旧版标注可重标」计数行也恒为 0 —— 这是消费面里唯一一处「静默错」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { staleLabelSplit } from '../../src/services/annotateRelabel.js';
import { ANNOTATE_PROMPT_VERSION } from '../../src/services/annotateFormat.js';
import { precheck } from '../../src/services/annotate.js';
import { createStorage, MemoryBackend } from '../../src/services/storage.js';

const HEX = 'cd'.repeat(32);
const OLD_VERSION = 'b11.1';

/** f: 形状记录（17 字段；ref 恰三键，无 albumId / mediaStoreId） */
function fileRecord(over = {}) {
  return {
    schemaVersion: 1,
    id: `f:${HEX}`,
    ref: { fileName: `${HEX}.png`, displayName: '导入.png', sizeBytes: 4096 },
    hash: HEX,
    mimeType: 'image/png',
    sizeBytes: 4096,
    dateAdded: 1_727_500_000_000,
    tags: ['旧标签'],
    description: '旧描述',
    ocr: '旧字',
    vector: null,
    vectorDim: 1024,
    embeddingVersion: null,
    status: 'done',
    lastError: null,
    annotationRev: 1,
    promptVersion: OLD_VERSION,
    updatedAt: 1_727_500_000_000,
    ...over,
  };
}

/** m: 形状记录（同一批里的旧扫描记录，按相册判开放） */
function mediaRecord(over = {}) {
  return fileRecord({
    id: 'm:10001',
    ref: { albumId: '1001', mediaStoreId: 10001, relativePath: 'Pictures/表情包/1.png', displayName: '1.png' },
    hash: null,
    ...over,
  });
}

test('AC-22：f: 记录 + 陈旧 promptVersion → 进 relabel 桶（改前恒 0）', () => {
  const { relabel, kept } = staleLabelSplit([fileRecord()], []);
  assert.equal(relabel.length, 1);
  assert.equal(kept.length, 0);
  assert.equal(relabel[0].id, `f:${HEX}`);
});

test('AC-22：版本已是当前常量 / 非 done 的 f: 记录不入桶', () => {
  assert.equal(staleLabelSplit([fileRecord({ promptVersion: ANNOTATE_PROMPT_VERSION })], []).relabel.length, 0);
  assert.equal(staleLabelSplit([fileRecord({ status: 'pending' })], []).relabel.length, 0);
  assert.equal(staleLabelSplit([fileRecord({ status: 'failed' })], []).relabel.length, 0);
});

test('AC-22：手改过（annotationRev ≥ 2）的 f: 进 kept 披露、不进 relabel（不覆盖用户手改）', () => {
  const { relabel, kept } = staleLabelSplit([fileRecord({ annotationRev: 2 })], []);
  assert.equal(relabel.length, 0);
  assert.equal(kept.length, 1);
});

test('m: 记录仍按相册开放态（关闭 → 不入桶；开放 → 入桶），与 f: 混排时各判各的', () => {
  const rows = [fileRecord(), mediaRecord()];
  assert.equal(staleLabelSplit(rows, [{ albumId: '1001', open: false }]).relabel.length, 1, 'f: 入桶、m: 不入');
  assert.equal(staleLabelSplit(rows, [{ albumId: '1001', open: true }]).relabel.length, 2);
});

// ———— B50 F3：预检能力闸改认派发层能力（只认 readMedia 时，只服务导入记录的源过闸后按单图落 failed）————

async function visionReady() {
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ vision: { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-flash' } });
  return storage;
}

test('F3：只有 readStickerFile（只服务导入记录的源）⇒ 预检通过（改前恒 reason=readMedia）', async () => {
  const storage = await visionReady();
  const pre = await precheck({ storage, source: { readStickerFile: async () => 'B64' } });
  assert.equal(pre.reason, null);
  assert.equal(pre.config.model, 'deepseek-flash');
});

test('F3：只有 readMedia（只服务扫描记录的源）仍通过；两者都缺 ⇒ 仍 blocked', async () => {
  const storage = await visionReady();
  assert.equal((await precheck({ storage, source: { readMedia: async () => 'x' } })).reason, null);
  assert.equal((await precheck({ storage, source: {} })).reason, 'readMedia');
});

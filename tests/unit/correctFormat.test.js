import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitTagsInput,
  formatTagsForEdit,
  isSameEdit,
  buildEditedRecord,
} from '../../src/services/correctFormat.js';

/** 17 字段记录（B1 schema）——编辑面只动 tags/description/annotationRev/vector/embeddingVersion/updatedAt */
function makeSticker(over = {}) {
  return {
    schemaVersion: 1, id: 'm:1', ref: { albumId: '1001', mediaStoreId: 10001 }, hash: 'h1',
    mimeType: 'image/png', sizeBytes: 1, dateAdded: 1_727_000_000_000,
    tags: ['老鼠', '无语'], description: '一只老鼠翻白眼', ocr: '啊？', vector: null, vectorDim: 4,
    embeddingVersion: null, status: 'done', lastError: null, annotationRev: 1,
    updatedAt: 1_727_000_000_000, ...over,
  };
}

// ── splitTagsInput：切分集 / trim / 滤空项 / 单标签 ─────────────────────

test('splitTagsInput 切分集「、，,;；/」与空白全覆盖，trim + 滤空项', () => {
  assert.deepEqual(splitTagsInput('老鼠 ，， 无语;摸鱼'), ['老鼠', '无语', '摸鱼']);
  assert.deepEqual(splitTagsInput('a、b,c；d/e\tf\ng'), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(splitTagsInput('  老鼠  '), ['老鼠'], 'trim');
  assert.deepEqual(splitTagsInput('老鼠、、，，无语'), ['老鼠', '无语'], '连续分隔符滤空项');
});

test('splitTagsInput 无分隔符整串 → 单标签（用例表：「皮卡丘」）', () => {
  assert.deepEqual(splitTagsInput('皮卡丘'), ['皮卡丘']);
});

test('空 tags 判定：空串 / 全空白 / 全分隔符 → 0 项；≥1 项合法（1.3 空 tags 校验底座）', () => {
  assert.deepEqual(splitTagsInput(''), []);
  assert.deepEqual(splitTagsInput('   \t\n '), []);
  assert.deepEqual(splitTagsInput('、，,;；/'), []);
  assert.deepEqual(splitTagsInput('、、，，  ;; //'), []);
  assert.equal(splitTagsInput('x').length >= 1, true, '≥1 项合法');
});

// ── formatTagsForEdit：往返一致 ─────────────────────────────────────────

test('formatTagsForEdit 往返：splitTagsInput(formatTagsForEdit(tags)) 逐项相等', () => {
  for (const tags of [['皮卡丘'], ['老鼠', '无语', '摸鱼'], ['a', 'b']]) {
    assert.deepEqual(splitTagsInput(formatTagsForEdit(tags)), tags);
  }
  assert.equal(formatTagsForEdit(['老鼠', '无语']), '老鼠、无语');
  assert.equal(formatTagsForEdit([]), '', '空数组 → 空串（编辑框初值）');
});

// ── isSameEdit：无改动短路判定 ──────────────────────────────────────────

test('isSameEdit 归一后同值 → true（保存序 ② 短路）', () => {
  const rec = makeSticker();
  assert.equal(isSameEdit(rec, { tags: ['老鼠', '无语'], description: '一只老鼠翻白眼' }), true);
  assert.equal(isSameEdit(makeSticker({ tags: [], description: '' }), { tags: [], description: '' }), true);
});

test('isSameEdit tags 任一不同 / 数量不同 / description 不同 → false', () => {
  const rec = makeSticker();
  assert.equal(isSameEdit(rec, { tags: ['老鼠', '摸鱼'], description: '一只老鼠翻白眼' }), false, '逐项不同');
  assert.equal(isSameEdit(rec, { tags: ['老鼠'], description: '一只老鼠翻白眼' }), false, '数量不同');
  assert.equal(isSameEdit(rec, { tags: ['无语', '老鼠'], description: '一只老鼠翻白眼' }), false, '顺序不同');
  assert.equal(isSameEdit(rec, { tags: ['老鼠', '无语'], description: '改了' }), false, 'description 不同');
});

// ── buildEditedRecord：rev+1 / 失效先行 / 身份字段不动 ──────────────────

test('buildEditedRecord：annotationRev +1、（?? 0）兜底、hash/ref/dateAdded/status 不动', () => {
  const rec = makeSticker();
  const next = buildEditedRecord(rec, { tags: ['皮卡丘', '无语'], description: '新描述' }, 1_728_000_000_000);
  assert.equal(next.annotationRev, 2, '纠错代数 +1（B3 1.2）');
  assert.equal(next.hash, 'h1', 'hash 不动（内容身份与模型无关）');
  assert.deepEqual(next.ref, rec.ref);
  assert.equal(next.dateAdded, rec.dateAdded);
  assert.equal(next.status, 'done');
  assert.equal(next.lastError, rec.lastError);

  const zero = buildEditedRecord(makeSticker({ annotationRev: undefined }), { tags: ['x'], description: '' }, 1);
  assert.equal(zero.annotationRev, 1, '?? 0 兜底：缺失 rev 视作 0');
});

test('buildEditedRecord：vector/embeddingVersion 置 null（保存写失效先行 D4）+ updatedAt===now', () => {
  const rec = makeSticker({ vector: new Float32Array([1, 2, 3, 4]), embeddingVersion: 'test-model@4' });
  const next = buildEditedRecord(rec, { tags: ['x'], description: 'y' }, 42);
  assert.equal(next.vector, null);
  assert.equal(next.embeddingVersion, null);
  assert.equal(next.updatedAt, 42);
  assert.equal(rec.vector.length, 4, '原记录不被就地修改');
});

test('buildEditedRecord：tags/description 归一写入（edits 已由 splitTagsInput 归一）', () => {
  const next = buildEditedRecord(makeSticker(), {
    tags: splitTagsInput('老鼠 ，， 无语;摸鱼'),
    description: '三只',
  }, 7);
  assert.deepEqual(next.tags, ['老鼠', '无语', '摸鱼']);
  assert.equal(next.description, '三只');
});

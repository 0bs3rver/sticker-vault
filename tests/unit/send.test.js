import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { copySticker, shareSticker } from '../../src/services/send.js';

/**
 * B10 发送编排单测（桥化后，设计 AC-2 断言面）：
 * 能力注入 opts/source · 桥参数形状（零字节结构）· 码分流四路 · 能力缺失两路 ·
 * MSG 七条字面与 cancelled 退役 · GIF 文案以桥回传真 mime 分派。零 DOM——toast 全走注入桩。
 */

/** toast 捕获桩：calls = [{ text, error }] */
function makeToast() {
  const calls = [];
  return { calls, fn: (text, opts = {}) => calls.push({ text, error: !!opts.error }) };
}

/** 与 rec('m:1') 同形状的最小贴纸记录 */
const STICKER = {
  ref: { albumId: '1001', mediaStoreId: 10001, relativePath: 'Pictures/表情包/m:1.png', displayName: 'm:1.png' },
  mimeType: 'image/png',
  id: 'm:1',
  status: 'done',
};

/** 以指定错误码 reject 的桥能力桩 */
const rejectWith = (code) => async () => {
  const err = new Error(`bridge reject ${code}`);
  err.code = code;
  throw err;
};

// ── 复制：参数形状与文案分派 ────────────────────────────────────────────────

test('copyToClipboard 参数恰 {mediaId,name}（零字节零 mime 结构自证）+ resolve → copyOk 文案', async () => {
  const seen = [];
  const toast = makeToast();
  const out = await copySticker(STICKER, {
    source: { copyToClipboard: async (args) => { seen.push(args); return { mime: 'image/jpeg' }; } },
    toast: toast.fn,
  });
  assert.deepEqual(out, { ok: true });
  assert.deepEqual(seen, [{ mediaId: 10001, name: 'm:1.png' }], '桥入参仅 mediaId/name，无字节无 mime 键');
  assert.deepEqual(toast.calls, [{ text: '已复制，回微信长按粘贴', error: false }]);
});

test('复制文案以桥回传真 mime 分派（GIF 引导前置；登记 mimeType 不参与判断）', async () => {
  const gifBridge = makeToast();
  await copySticker({ ...STICKER, mimeType: 'image/jpeg' }, {
    source: { copyToClipboard: async () => ({ mime: 'image/gif' }) },
    toast: gifBridge.fn,
  });
  assert.equal(gifBridge.calls[0].text, '已复制 GIF，回微信长按粘贴；若粘贴后不动，请用「分享」发原图');
  assert.equal(gifBridge.calls[0].error, false);

  const plainBridge = makeToast();
  await copySticker({ ...STICKER, mimeType: 'image/gif' }, {
    source: { copyToClipboard: async () => ({ mime: 'image/png' }) },
    toast: plainBridge.fn,
  });
  assert.equal(plainBridge.calls[0].text, '已复制，回微信长按粘贴', '真值非 gif → copyOk，不信登记 mime');
});

test('复制桥 reject 读取类码 ENOENT / EACCESS → readFail + error=read-media', async () => {
  for (const code of ['ENOENT', 'EACCESS']) {
    const toast = makeToast();
    const out = await copySticker(STICKER, {
      source: { copyToClipboard: rejectWith(code) },
      toast: toast.fn,
    });
    assert.deepEqual(out, { ok: false, error: 'read-media' }, code);
    assert.deepEqual(toast.calls, [{ text: '图片读取失败，无法发送', error: true }], code);
  }
});

test('复制桥 reject EBADARGS / ECLIP → copyFail（引导分享）+ error=clipboard', async () => {
  for (const code of ['EBADARGS', 'ECLIP']) {
    const toast = makeToast();
    const out = await copySticker(STICKER, {
      source: { copyToClipboard: rejectWith(code) },
      toast: toast.fn,
    });
    assert.deepEqual(out, { ok: false, error: 'clipboard' }, code);
    assert.deepEqual(toast.calls, [{ text: '复制失败，请用「分享」发送', error: true }], code);
  }
});

test('复制能力缺失（源不实现 copyToClipboard）→ copyFail 引导分享 + error=clipboard', async () => {
  const toast = makeToast();
  const out = await copySticker(STICKER, { source: {}, toast: toast.fn });
  assert.deepEqual(out, { ok: false, error: 'clipboard' });
  assert.deepEqual(toast.calls, [{ text: '复制失败，请用「分享」发送', error: true }]);
});

// ── 分享：参数形状与码分流 ──────────────────────────────────────────────────

test('shareImage 参数恰 {mediaId}（零字节结构自证）+ resolve → shared 文案', async () => {
  const seen = [];
  const toast = makeToast();
  const out = await shareSticker(STICKER, {
    source: { shareImage: async (args) => { seen.push(args); return {}; } },
    toast: toast.fn,
  });
  assert.deepEqual(out, { ok: true });
  assert.deepEqual(seen, [{ mediaId: 10001 }], '桥入参仅 mediaId');
  assert.deepEqual(toast.calls, [{ text: '已分享', error: false }]);
});

test('分享 ESHARE → shareUnsupported + error=unsupported；能力缺失分享 → 同', async () => {
  const toastEshare = makeToast();
  const outEshare = await shareSticker(STICKER, {
    source: { shareImage: rejectWith('ESHARE') },
    toast: toastEshare.fn,
  });
  assert.deepEqual(outEshare, { ok: false, error: 'unsupported' });
  assert.deepEqual(toastEshare.calls, [{ text: '分享不可用，请用复制', error: true }]);

  const toastMissing = makeToast();
  const outMissing = await shareSticker(STICKER, { source: {}, toast: toastMissing.fn });
  assert.deepEqual(outMissing, { ok: false, error: 'unsupported' });
  assert.deepEqual(toastMissing.calls, [{ text: '分享不可用，请用复制', error: true }]);
});

test('分享非 ESHARE reject → shareFail + error=share；ENOENT/EACCESS → readFail + read-media', async () => {
  const toastOther = makeToast();
  const outOther = await shareSticker(STICKER, {
    source: { shareImage: rejectWith('EBADARGS') },
    toast: toastOther.fn,
  });
  assert.deepEqual(outOther, { ok: false, error: 'share' });
  assert.deepEqual(toastOther.calls, [{ text: '分享失败，请用复制', error: true }]);

  for (const code of ['ENOENT', 'EACCESS']) {
    const toast = makeToast();
    const out = await shareSticker(STICKER, { source: { shareImage: rejectWith(code) }, toast: toast.fn });
    assert.deepEqual(out, { ok: false, error: 'read-media' }, code);
    assert.deepEqual(toast.calls, [{ text: '图片读取失败，无法发送', error: true }], code);
  }
});

// ── 能力解析与 MSG 表终态 ──────────────────────────────────────────────────

test('能力解析 opts 优先于 source（opts.X ?? source.X）', async () => {
  const seen = [];
  const toast = makeToast();
  const out = await copySticker(STICKER, {
    source: { copyToClipboard: async () => { throw new Error('source 桩不应被调用'); } },
    copyToClipboard: async (args) => { seen.push(args); return { mime: 'image/png' }; },
    toast: toast.fn,
  });
  assert.deepEqual(out, { ok: true });
  assert.equal(seen.length, 1, 'opts 注入能力胜出');
});

test('MSG 终态七条字面在位且「已取消分享」已退役（send.js 源结构扫描，AC-1.2 同源）', () => {
  const src = readFileSync(new URL('../../src/services/send.js', import.meta.url), 'utf8');
  const seven = [
    '已复制，回微信长按粘贴',
    '已复制 GIF',
    '复制失败，请用「分享」发送',
    '图片读取失败，无法发送',
    '已分享',
    '分享失败，请用复制',
    '分享不可用，请用复制',
  ];
  for (const text of seven) assert.ok(src.includes(text), `缺文案 ${text}`);
  assert.ok(!src.includes('已取消分享'), 'cancelled 文案未退役');
  assert.ok(!src.includes('cancelled'), 'cancelled 键未退役');
});

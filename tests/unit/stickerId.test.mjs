/**
 * 记录身份形状判定单点（B50 §2.1 · D5 · AC-12/AC-15/AC-16/AC-23）
 * 判据只问 id 前缀，不问 ref 有没有某个键（ref 会演进，按它判会让行为静默翻面）。
 * 形状不对必须当场抛：一条猜不回来的 id 比一次失败更难查。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isFileId, fileIdOf, hashOfId } from '../../src/services/stickerId.js';
import { readBytesFor, thumbFor, copyArgsFor, shareArgsFor } from '../../src/services/stickerSource.js';

const HEX = 'ab'.repeat(32); // 64 位小写 hex
const hexOf = (ch) => ch.repeat(64);

test('isFileId：f:<64hex> 为真；m: 前缀 / 长度不合 / 大写 / 非字符串一律为假', () => {
  assert.equal(isFileId(`f:${HEX}`), true);
  assert.equal(isFileId(`m:10001`), false, '扫描记录不是导入记录');
  assert.equal(isFileId(`f:${hexOf('a').slice(0, 63)}`), false, '63 位不够');
  assert.equal(isFileId(`f:${hexOf('a')}0`), false, '65 位超长');
  assert.equal(isFileId(`f:${hexOf('A')}`), false, '大写 hex 不认（文件名恒小写）');
  assert.equal(isFileId(`F:${hexOf('a')}`), false, '前缀大小写敏感');
  assert.equal(isFileId(`f:${hexOf('g')}`), false, '非 hex 字符');
  assert.equal(isFileId(` f:${hexOf('a')}`), false, '前后空白不认（不做宽容匹配）');
  assert.equal(isFileId(null), false);
  assert.equal(isFileId(undefined), false);
  assert.equal(isFileId(123), false);
});

test('fileIdOf：hex → f:<hex>；形状不对当场抛（不生成猜不回来的 id）', () => {
  assert.equal(fileIdOf(HEX), `f:${HEX}`);
  assert.throws(() => fileIdOf('NOT-HEX'), TypeError);
  assert.throws(() => fileIdOf(hexOf('A')), TypeError, '大写不认');
  assert.throws(() => fileIdOf(HEX.slice(2)), TypeError, '长度不对');
  assert.throws(() => fileIdOf(null), TypeError);
});

test('hashOfId：f: 取 hex；m: / 损坏值返回 null（f: 记录不重算 sha256，D4）', () => {
  assert.equal(hashOfId(`f:${HEX}`), HEX);
  assert.equal(hashOfId('m:10001'), null);
  assert.equal(hashOfId(''), null);
  assert.equal(hashOfId(undefined), null);
});

test('AC-16 往返：hashOfId(fileIdOf(hash)) === hash（id 与内容哈希同源，备份重导才命中）', () => {
  for (const ch of ['0', '9', 'a', 'f']) {
    const hash = hexOf(ch);
    assert.equal(hashOfId(fileIdOf(hash)), hash);
  }
});

test('AC-12 双形状闸门：f: 恒开放（无相册可关）；m: 按所属相册的 open', async () => {
  const { isRecordOpen, openRecords } = await import('../../src/services/albumOpen.js');
  const albums = [{ albumId: '1001', open: false }, { albumId: '1002', open: true }];
  assert.equal(isRecordOpen([], { id: `f:${HEX}` }), true, '导入即授权，无相册行也开放');
  assert.equal(isRecordOpen(albums, { id: 'm:1', ref: { albumId: '1001' } }), false, '关闭相册的 m: 不开放');
  assert.equal(isRecordOpen(albums, { id: 'm:2', ref: { albumId: '1002' } }), true, '开放相册的 m: 开放');
  assert.equal(isRecordOpen([], { id: 'm:3', ref: { albumId: '9999' } }), false, '无行 = fail-closed');
  assert.equal(openRecords(albums, [{ id: `f:${HEX}` }, { id: 'm:1', ref: { albumId: '1001' } }]).length, 1);
});

test('AC-23：f: 记录三面派发只走 file 分支（无 mediaStoreId 也不抛）', async () => {
  const calls = [];
  const source = {
    readStickerFile: async (args) => { calls.push(['readStickerFile', args]); return 'B64'; },
    thumbStickerFile: async (args) => { calls.push(['thumbStickerFile', args]); return 'data:image/png;base64,T'; },
    readMedia: async (id) => { calls.push(['readMedia', id]); return 'x'; },
    getThumbnail: async (id) => { calls.push(['getThumbnail', id]); return 'x'; },
  };
  const fileName = `${HEX}.png`;
  const rec = { id: `f:${HEX}`, ref: { fileName, displayName: '原文件名.png', sizeBytes: 9 } };
  assert.equal(await readBytesFor(rec, source), 'B64');
  assert.equal(await thumbFor(rec, source), 'data:image/png;base64,T');
  assert.deepEqual(copyArgsFor(rec), { file: fileName, name: '原文件名.png' });
  assert.deepEqual(shareArgsFor(rec), { file: fileName });
  assert.deepEqual(calls, [
    ['readStickerFile', { fileName }],
    ['thumbStickerFile', { fileName }],
  ]);
});

test('AC-11 / AC-13：m: 记录三面派发只走媒体库分支（file 分支零调用），发送参数两形状恰一', async () => {
  const calls = [];
  const source = {
    readStickerFile: async (args) => { calls.push(['readStickerFile', args]); return 'B64'; },
    thumbStickerFile: async (args) => { calls.push(['thumbStickerFile', args]); return 'data:image/png;base64,T'; },
    readMedia: async (id) => { calls.push(['readMedia', id]); return 'x'; },
    getThumbnail: async (id) => { calls.push(['getThumbnail', id]); return 'y'; },
  };
  const rec = { id: 'm:10001', ref: { mediaStoreId: 10001, displayName: '1.png' } };
  assert.equal(await readBytesFor(rec, source), 'x');
  assert.equal(await thumbFor(rec, source), 'y');
  assert.deepEqual(copyArgsFor(rec), { mediaId: 10001, name: '1.png' }, '复制载荷 = mediaId + name');
  assert.deepEqual(shareArgsFor(rec), { mediaId: 10001 }, '分享载荷 = mediaId');
  assert.deepEqual(calls, [['readMedia', 10001], ['getThumbnail', 10001]], '零 file 分支调用');
});

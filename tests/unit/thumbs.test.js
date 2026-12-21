import test from 'node:test';
import assert from 'node:assert/strict';
import { placeholderThumb, thumbUrl } from '../../src/services/thumbs.js';

/** 按 StickerRecord 真实形状构造——displayName 只在 ref 内（顶层无此字段），占位派生须走 ref 路径 */
function makeSticker(over = {}) {
  return {
    id: 'm:10001',
    ref: {
      albumId: '1001',
      mediaStoreId: 10001,
      relativePath: 'Pictures/表情包/开心_001.png',
      displayName: '开心_001.png',
    },
    ...over,
  };
}

test('占位缩略图：确定性 SVG data URL，同 sticker 两次派生完全一致', () => {
  const s = makeSticker();
  assert.equal('displayName' in s, false, '生产形状顶层无 displayName（派生必须走 ref.displayName）');
  const a = placeholderThumb(s);
  const b = placeholderThumb({ ...s });
  assert.equal(a, b, '同 id + displayName 必须派生同 URL');
  assert.ok(a.startsWith('data:image/svg+xml,'), '离线内联 data URL（REQ 5.1 零网络）');
  const svg = decodeURIComponent(a.slice('data:image/svg+xml,'.length));
  assert.ok(svg.includes('<svg'), '解码后为 SVG 文档');
  assert.ok(svg.includes('开'), '首字取自 ref.displayName');
});

test('占位缩略图：不同 sticker 派生不同 URL（底色或首字有别）', () => {
  const a = placeholderThumb(makeSticker());
  const b = placeholderThumb(makeSticker({
    id: 'm:10011',
    ref: {
      albumId: '1002',
      mediaStoreId: 10011,
      relativePath: 'Pictures/GIF精选/滚动_001.gif',
      displayName: '滚动_001.gif',
    },
  }));
  assert.notEqual(a, b);
});

test('thumbUrl：getThumbnail 缺失（fixture / Phase B 前）→ 占位回落', async () => {
  const s = makeSticker();
  assert.equal(await thumbUrl(s), placeholderThumb(s));
  assert.equal(await thumbUrl(s, {}), placeholderThumb(s));
});

test('thumbUrl：getThumbnail 可用 → 按 mediaStoreId 取回 base64 组装 data URL', async () => {
  const asked = [];
  const source = {
    async getThumbnail(mediaId) {
      asked.push(mediaId);
      return 'QUJDREVGRw==';
    },
  };
  const url = await thumbUrl(makeSticker(), source);
  assert.deepEqual(asked, [10001], '传给原生的应为 ref.mediaStoreId');
  assert.equal(url, 'data:image/png;base64,QUJDREVGRw==');
});

test('thumbUrl：getThumbnail 抛错 → 同一占位降级，不向上抛', async () => {
  const s = makeSticker();
  const source = { async getThumbnail() { throw new Error('真机缩略图失败'); } };
  assert.equal(await thumbUrl(s, source), placeholderThumb(s));
});

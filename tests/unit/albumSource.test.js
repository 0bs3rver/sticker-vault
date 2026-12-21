import test from 'node:test';
import assert from 'node:assert/strict';
import { getAlbumSource } from '../../src/services/albumSource.js';

test('getAlbumSource：非原生环境走 fixture 源（进程内单例）', () => {
  assert.ok(globalThis.Capacitor, '@capacitor/core 产物已加载');
  assert.equal(globalThis.Capacitor.isNativePlatform(), false, 'node 环境判定为非原生');
  assert.equal(typeof globalThis.Capacitor.registerPlugin, 'function');
  const source = getAlbumSource();
  assert.equal(getAlbumSource(), source, '单例');
});

test('requestAccess 形状：level ∈ 枚举、sdkInt 为 number', async () => {
  const r = await getAlbumSource().requestAccess();
  assert.ok(['full', 'partial', 'denied'].includes(r.level), `level=${r.level}`);
  assert.equal(typeof r.sdkInt, 'number');
});

test('reselect 形状：level ∈ 枚举、sdkInt 为 number（B17 同形状恒 full）', async () => {
  const r = await getAlbumSource().reselect();
  assert.ok(['full', 'partial', 'denied'].includes(r.level), `level=${r.level}`);
  assert.equal(typeof r.sdkInt, 'number');
});

test('listAlbums：2 相册、计数合计 12、含 GIF 相册', async () => {
  const albums = await getAlbumSource().listAlbums();
  assert.equal(albums.length, 2);
  for (const a of albums) {
    assert.equal(typeof a.albumId, 'string');
    assert.equal(typeof a.displayName, 'string');
    assert.ok(a.relativePath.startsWith('Pictures/'), '只碰 Pictures/ 标准目录');
    assert.equal(typeof a.count, 'number');
  }
  assert.equal(albums.reduce((n, a) => n + a.count, 0), 12, '计数合计 = 12');

  const gifAlbum = albums.find((a) => a.displayName.includes('GIF'));
  assert.ok(gifAlbum, '应含 GIF 相册');
  const gifMedia = await getAlbumSource().listMedia([gifAlbum.albumId]);
  assert.ok(gifMedia.length > 0);
  assert.ok(gifMedia.every((m) => m.mimeType === 'image/gif'), 'GIF 相册内全为 GIF');
});

test('listMedia：12 条、逐条 7 字段齐、恰 2 条 GIF', async () => {
  const media = await getAlbumSource().listMedia();
  assert.equal(media.length, 12);
  let gifs = 0;
  for (const m of media) {
    assert.equal(typeof m.mediaId, 'number');
    assert.equal(typeof m.albumId, 'string');
    assert.equal(typeof m.displayName, 'string');
    assert.ok(m.relativePath.startsWith('Pictures/'));
    assert.equal(typeof m.mimeType, 'string');
    assert.equal(typeof m.sizeBytes, 'number');
    assert.equal(typeof m.dateAddedMs, 'number');
    if (m.mimeType === 'image/gif') gifs += 1;
  }
  assert.equal(gifs, 2, '恰 2 条 GIF（12 条中占比 16.7% < 20%）');
});

test('listMedia 过滤：只返回所选相册，不串档', async () => {
  const albums = await getAlbumSource().listAlbums();
  const emojiAlbum = albums.find((a) => !a.displayName.includes('GIF'));
  const only = await getAlbumSource().listMedia([emojiAlbum.albumId]);
  assert.equal(only.length, emojiAlbum.count);
  assert.ok(only.every((m) => m.albumId === emojiAlbum.albumId));
  assert.ok(only.every((m) => m.mimeType !== 'image/gif'));
});

test('B21：openAppSettings 与 __FIXTURE_ACCESS 钩——三方法同形状直读、缺省恒 full（finally 还原全局）', async () => {
  const source = getAlbumSource();
  try {
    globalThis.__FIXTURE_ACCESS = { level: 'denied', sdkInt: 34 };
    assert.deepEqual(await source.requestAccess(), { level: 'denied', sdkInt: 34 });
    assert.deepEqual(await source.reselect(), { level: 'denied', sdkInt: 34 });
    assert.deepEqual(await source.openAppSettings(), { level: 'denied', sdkInt: 34 });
  } finally {
    delete globalThis.__FIXTURE_ACCESS;
  }
  assert.deepEqual(await source.requestAccess(), { level: 'full', sdkInt: 0 }, '缺省恒 full（零扰）');
  assert.deepEqual(await source.openAppSettings(), { level: 'full', sdkInt: 0 });
});

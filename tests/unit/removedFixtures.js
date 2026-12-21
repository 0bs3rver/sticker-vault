/**
 * B28 单测共用夹具（零断言）：17 字段记录构造 / fake 相册源 / 新鲜库 / 相册全开 / 归档键枚举 / 批量媒体。
 * 拆分口径（项目既有「主文件 + 夹具半」先例，同 `tests/e2e/detailFixtures.js`）：**断言全数留在
 * `tests/unit/removed.test.js`**（机验命令与断言同文件），本文件只承载可复用夹具——本批单测实测超 300 行，
 * 夹具外移后主文件回落 300 行硬门内。
 */
import { createStorage, MemoryBackend, REMOVED_ARCHIVE_PREFIX } from '../../src/services/storage.js';
import { FIXTURE_ALBUMS, FIXTURE_MEDIA } from '../../src/services/fixtures.js';

/** 固定 now（注入面 · 与 scan.test.js 同值） */
export const fixedNow = () => 1_727_300_000_000;

/** fake 相册源（同 scan.test.js:11-30 注入面 · 单测不自带权限形状注入面） */
export function fakeSource({ albums = FIXTURE_ALBUMS, media = FIXTURE_MEDIA } = {}) {
  return {
    async requestAccess() { return { level: 'full', sdkInt: 0 }; },
    async listAlbums() { return albums.map((a) => ({ ...a })); },
    async listMedia(albumIds = []) {
      const set = new Set(albumIds);
      return media.filter((m) => set.has(m.albumId)).map((m) => ({ ...m }));
    },
  };
}

/** 按设计 §1.2 StickerRecord（17 字段）构造记录（同 storage.test.js 形状） */
export function makeSticker(over = {}) {
  return {
    schemaVersion: 1,
    id: 'm:1',
    ref: { albumId: '1001', mediaStoreId: 1, relativePath: 'Pictures/表情包/', displayName: '开心_001.png' },
    hash: 'hash-1',
    mimeType: 'image/png',
    sizeBytes: 50_000,
    dateAdded: 1_727_000_000_000,
    tags: [],
    description: '',
    ocr: '',
    vector: null,
    vectorDim: 1024,
    embeddingVersion: null,
    status: 'pending',
    lastError: null,
    annotationRev: 0,
    updatedAt: 1_727_000_000_000,
    ...over,
  };
}

/** 全新库（MemoryBackend） */
export async function fresh() {
  return createStorage(new MemoryBackend());
}

/** 归档快照键集（meta 仓按前缀枚举） */
export async function archiveKeys(storage) {
  return (await storage.backend.getAll('meta'))
    .map((row) => row.key)
    .filter((key) => key.startsWith(REMOVED_ARCHIVE_PREFIX));
}

/** 次扫前提（B17：缺省不勾 → 显式开放，否则 none-open 短路） */
export async function openAll(storage) {
  await storage.putAlbums((await storage.getAlbums()).map((r) => ({ ...r, open: true })));
}

/** 构造 n 条自定义媒体（FIFO 面用） */
export function mediaBatch(count) {
  return Array.from({ length: count }, (_, i) => ({
    mediaId: 20001 + i,
    albumId: '1001',
    displayName: `批量_${i}.png`,
    relativePath: `Pictures/表情包/批量_${i}.png`,
    mimeType: 'image/png',
    sizeBytes: 1,
    dateAddedMs: 1_727_000_000_000,
  }));
}

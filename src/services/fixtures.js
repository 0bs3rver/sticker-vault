/**
 * fixture 相册数据（浏览器开发 + Playwright 确定性假数据）
 * 形状与原生 AlbumPlugin 完全一致（设计 §1.6）：2 相册 / 12 条 / 含 2 条 GIF（占比 16.7% < 20%）
 * 全部为固定值——不含 Date.now()，保证测试可复现。
 */
import { sha256Hex } from '../utils/sha256.js';

export const FIXTURE_ALBUMS = [
  { albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/', count: 10 },
  { albumId: '1002', displayName: 'GIF 精选', relativePath: 'Pictures/GIF精选/', count: 2 },
];

const EMOJI_NAMES = [
  '开心', '大笑', '哭笑', '比心', '点赞',
  '拜托', '惊呆', '得意', '委屈', '无语',
];

export const FIXTURE_MEDIA = [
  ...EMOJI_NAMES.map((name, i) => ({
    mediaId: 10001 + i,
    albumId: '1001',
    displayName: `${name}_${String(i + 1).padStart(3, '0')}.png`,
    relativePath: `Pictures/表情包/${name}_${String(i + 1).padStart(3, '0')}.png`,
    mimeType: i % 3 === 0 ? 'image/jpeg' : 'image/png',
    sizeBytes: 48_000 + i * 1_337,
    dateAddedMs: 1_727_000_000_000 + i * 60_000,
  })),
  ...['滚动', '鼓掌'].map((name, i) => ({
    mediaId: 10011 + i,
    albumId: '1002',
    displayName: `${name}_${String(i + 1).padStart(3, '0')}.gif`,
    relativePath: `Pictures/GIF精选/${name}_${String(i + 1).padStart(3, '0')}.gif`,
    mimeType: 'image/gif',
    sizeBytes: 820_000 + i * 55_000,
    dateAddedMs: 1_727_100_000_000 + i * 60_000,
  })),
];

/** 测试钩（调用时求值，仅浏览器 / e2e 注入）：listMedia 排除的 mediaId */
function droppedIds() {
  return new Set(globalThis.__FIXTURE_DROP ?? []);
}

/** 测试钩（调用时求值）：追加媒体（7 字段同原生形状），listAlbums 计数同步递增 */
function extraMedia() {
  return globalThis.__FIXTURE_EXTRA ?? [];
}

/** 测试钩（调用时求值）：readMedia 同内容注入（mediaId → base64 字符串，压过确定性假字节） */
function byteMap() {
  return globalThis.__FIXTURE_BYTE_MAP ?? {};
}

/** 测试钩（调用时求值 · 仅浏览器 / e2e 注入）：权限级别；缺省恒 full（既有 e2e 零扰） */
function accessInfo() {
  return globalThis.__FIXTURE_ACCESS ?? { level: 'full', sdkInt: 0 };
}

/** 确定性假字节：由 mediaId 派生固定内容（同 id 同字节 → 同 hash），B3 hash 去重验收面 */
function fakeBase64(mediaId) {
  return btoa(`fixture-media:${mediaId}`);
}

/** B50 选图调用序（确定性：同一会话内第 1/2/3 次 = 固定三张，不含时间） */
let pickSeq = 0;

/** 测试钩（调用时求值）：选图结果队列（每次调用取一组；用尽后按调用序生成新图） */
function pickQueue() {
  return globalThis.__FIXTURE_PICK ?? [];
}

/** 测试钩（调用时求值）：导入结果后缀（uri → ext；原生按魔数定，fixture 用钩代替） */
function extMap() {
  return globalThis.__FIXTURE_EXT ?? {};
}

/** 测试钩（调用时求值）：失效 URI（importUris 回 ok:false ENOENT，AC-6 / T10 面） */
function deadUris() {
  return new Set(globalThis.__FIXTURE_DEAD_URI ?? []);
}

/** 测试钩（调用时求值）：待消费分享 URI（getPendingShares 快照；ackShares 后移除） */
function pendingShares() {
  return globalThis.__FIXTURE_SHARES ?? [];
}

/** 私有副本缩略图替身：由文件名确定性派生的 SVG data URL（同原生 thumbStickerFile 出参形状） */
function fileThumb(fileName) {
  const first = String(fileName ?? '').charAt(0) || '?';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120">'
    + '<rect width="120" height="120" fill="#4f8cff"/>'
    + `<text x="60" y="60" fill="#ffffff" font-size="48" font-family="sans-serif" text-anchor="middle" dominant-baseline="central">${first}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/**
 * 浏览器 fixture 相册源：方法名与返回形状同原生桥（设计 §1.6）
 * requestAccess 的 sdkInt=0 标识非 Android 环境；权限三方法直读 __FIXTURE_ACCESS 钩，缺省恒 full（fixture 即全量可见）
 */
export function fixtureAlbumSource() {
  return {
    /** B25：权限请求调用计数钩（判据⑥可跑断言；镜像 openAppSettings 的 __FIXTURE_SETTINGS_CALLS，缺省不激活） */
    async requestAccess() {
      if (typeof globalThis.__FIXTURE_ACCESS_CALLS === 'number') globalThis.__FIXTURE_ACCESS_CALLS += 1;
      return accessInfo();
    },
    /** B17「添加相册」：同形状直读钩（缺省恒 full → 浏览器零扰 → 探测恒非 partial → 钮永不插入） */
    async reselect() {
      return accessInfo();
    },
    /** B21 denied 重授权入口：同形状直读钩 + 调用计数（__FIXTURE_SETTINGS_CALLS 为 number 时 +1） */
    async openAppSettings() {
      if (typeof globalThis.__FIXTURE_SETTINGS_CALLS === 'number') globalThis.__FIXTURE_SETTINGS_CALLS += 1;
      return accessInfo();
    },
    async listAlbums() {
      const drop = droppedIds();
      const extra = extraMedia();
      return FIXTURE_ALBUMS.map((a) => ({
        ...a,
        count: FIXTURE_MEDIA.filter((m) => m.albumId === a.albumId && !drop.has(m.mediaId)).length
          + extra.filter((m) => m.albumId === a.albumId).length,
      }));
    },
    async listMedia(albumIds = []) {
      const filter = Array.isArray(albumIds) && albumIds.length > 0 ? new Set(albumIds) : null;
      const drop = droppedIds();
      const keep = (m) => (!filter || filter.has(m.albumId)) && !drop.has(m.mediaId);
      return [...FIXTURE_MEDIA.filter(keep), ...extraMedia().filter(keep)]
        .map((m) => ({ ...m }));
    },
    /** 可选能力（B3，getThumbnail 同款）：mediaId → base64；__FIXTURE_BYTE_MAP 注入同内容优先 */
    async readMedia(mediaId) {
      const map = byteMap();
      if (Object.hasOwn(map, mediaId)) return map[mediaId];
      return fakeBase64(mediaId);
    },
    /** B50 选图入口（设计 §2.5）：每次一组；不传任何上限参数与原生一致（D7） */
    async pickImages() {
      const queue = pickQueue();
      if (queue.length > 0) return { uris: queue.shift(), cancelled: false };
      pickSeq += 1;
      return { uris: [`content://fixture/pick/${pickSeq}`], cancelled: false };
    },
    /** B50 导入落盘替身（原生 ImportedFiles）：uri → 逐条 {ok:true,...} / {ok:false,code}
     *  hash 由 uri 确定性派生（同 uri 必同 hash = 内容幂等）；扩展名取 __FIXTURE_EXT 钩（原生按魔数定） */
    async importUris(uris = []) {
      const dead = deadUris();
      const ext = extMap();
      return uris.map((uri) => {
        if (typeof uri !== 'string' || uri === '') {
          return { uri: String(uri ?? ''), ok: false, code: 'EBADARGS', message: 'uri 须为非空字符串' };
        }
        if (dead.has(uri)) return { uri, ok: false, code: 'ENOENT', message: 'fixture：URI 已失效' };
        const hash = sha256Hex(new TextEncoder().encode(`fixture-import:${uri}`));
        const suffix = ext[uri] ?? 'png';
        const last = uri.split('/').pop() ?? '';
        return {
          uri,
          ok: true,
          hash,
          fileName: `${hash}.${suffix}`,
          mimeType: `image/${suffix === 'jpg' ? 'jpeg' : suffix}`,
          sizeBytes: 4096,
          displayName: last.includes('.') ? last : `${hash.slice(0, 8)}.${suffix}`,
        };
      });
    },
    /** B50 分享队列快照（不清空；ackShares 才移除） */
    async getPendingShares() {
      return [...pendingShares()];
    },
    /** B50 消费确认：从队列移除（重复 ack 幂等） */
    async ackShares(uris = []) {
      if (Array.isArray(globalThis.__FIXTURE_SHARES)) {
        globalThis.__FIXTURE_SHARES = globalThis.__FIXTURE_SHARES.filter((u) => !uris.includes(u));
      }
      return {};
    },
    /** B50 私有文件字节（已解包的裸 base64 形状） */
    async readStickerFile({ fileName } = {}) {
      return btoa(`fixture-file:${fileName}`);
    },
    /** B50 私有文件缩略图（已解包的 data URL 形状） */
    async thumbStickerFile({ fileName } = {}) {
      return fileThumb(fileName);
    },
    /** B50 tmp 清扫（fixture 无可清扫物） */
    async sweepTmp() {
      return { removed: 0 };
    },
    /** B50 shareIn 事件（浏览器无系统分享，恒不触发；形状同原生 addListener） */
    onShareIn() {
      return Promise.resolve({ remove() {} });
    },
  };
}

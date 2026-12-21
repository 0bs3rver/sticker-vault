/**
 * detail.spec / send.spec 共用夹具（零断言）：记录构造 / 种子 / 读库 / 快速输入
 * + injectSendBridge 发送桥能力注入（B10：source 两能力 + 调用捕获）。§4 超限拆分条款（B3 D11 同款：主文件 + 纯函数/夹具半）：
 * detail.spec.js 实测超 300 行触发，断言全数留在各 spec 文件（AC §6 命令与断言同文件），本文件只承载可复用夹具。
 */
const DIM = 8;

/**
 * 17 字段记录（B1 schema）。ref.mediaStoreId 对齐 fixture 媒体（id 'm:N' → 10000+N）：
 * 启动扫描丢失桶按「ref.albumId 开放 ∧ mediaStoreId 不在相册」删行（scan.js ⑤），
 * 对齐后种子记录在重载扫描中属 unchanged 存活——「刷新后原值未变」断言面依赖此形状。
 * B29 起身份漂移会被刷新：种子 ref.albumId 恒 '1001'，凡 mediaStoreId 撞上 fixture 媒体 10011/10012
 * （属 album '1002'）者（如 m:11/m:12、s:11/s:12），重载扫描后 ref.albumId 会被改为 '1002'。
 */
export function rec(id, over = {}) {
  const mediaStoreId = 10000 + Number(String(id).split(':')[1]);
  return {
    schemaVersion: 1,
    id,
    ref: { albumId: '1001', mediaStoreId, relativePath: 'Pictures/表情包/x.png', displayName: `${id}.png` },
    hash: null,
    mimeType: 'image/png',
    sizeBytes: 1,
    dateAdded: 1_727_000_000_000,
    tags: [],
    description: '',
    ocr: '',
    vector: null,
    vectorDim: DIM,
    embeddingVersion: null,
    status: 'done',
    lastError: null,
    annotationRev: 1,
    updatedAt: 1_727_000_000_000,
    ...over,
  };
}

/** 直落种子：storage.putSticker + store.setState（同 search.spec；零 settings——配置面归设置页用例） */
export async function seed(page, records) {
  await page.evaluate(async ({ records }) => {
    const { getStorage } = await import('/services/storage.js');
    const { store } = await import('/main.js');
    const storage = getStorage();
    // B18：种子面补相册开行——fail-closed 谓词下无行/关行 = 检索/卡面全滤（detail/send/help/backState）；
    // 开行集 = records 出现的全部 albumId ∪ {1001}（设计 §4.2 明列 1001；send.spec GIF 用例种 1002 记录，缺该行即卡面滤除）
    const live = await storage.getAlbums();
    const ids = new Set(['1001', ...records.map((r) => r.ref?.albumId ?? '1001')]);
    await storage.putAlbums([...ids].map((albumId) => {
      const row = live.find((r) => r.albumId === albumId);
      return row
        ? { ...row, open: true }
        : { albumId, displayName: albumId, relativePath: '', count: records.length, open: true, discoveredAt: 1_727_000_000_000 };
    }));
    for (const r of records) await storage.putSticker(r);
    store.setState({ stickers: await storage.getAllStickers(), albums: await storage.getAlbums() });
  }, { records });
}

/** 读库单条（向量转普通数组过 evaluate 序列化） */
export async function readDb(page, id) {
  return page.evaluate(async (id) => {
    const { getStorage } = await import('/services/storage.js');
    const r = (await getStorage().getAllStickers()).find((x) => x.id === id) ?? null;
    return r ? { ...r, vector: r.vector ? Array.from(r.vector) : null } : null;
  }, id);
}

/** 快速输入（单次 evaluate 同步连发 input 事件，压防抖）；调用前须等 #search-input 渲染 */
export function typeFast(page, values) {
  return page.evaluate((vals) => {
    const input = document.querySelector('#search-input');
    for (const v of vals) {
      input.value = v;
      input.dispatchEvent(new Event('input'));
    }
  }, values);
}

/**
 * 发送桥能力注入（B10 桥化后的 e2e 注入面，替代 B6 三 Web 桩）：须在 load 后调用——
 * dynamic import 同 URL 共享 module map → getAlbumSource() 返回 app 同一 cached 单例对象，
 * 就地挂 source 两能力（fixture 源本不实现，D8）。
 * 捕获 __clipCalls {mediaId,name} / __shareCalls {mediaId}（零字节结构面）；
 * 开关 __clipMode（ok | reject→ECLIP | enoent | eaccess）· __shareMode（ok | reject→EBADARGS |
 * eshare | enoent | eaccess）· __clipMime（桥回传真 mime，GIF 文案分派面）。
 */
export async function injectSendBridge(page) {
  await page.evaluate(async () => {
    const { getAlbumSource } = await import('/services/albumSource.js');
    window.__clipCalls = [];
    window.__shareCalls = [];
    window.__clipMode = 'ok';
    window.__shareMode = 'ok';
    window.__clipMime = 'image/jpeg';
    const fail = (message, code) => Object.assign(new Error(message), { code });
    const source = getAlbumSource();
    source.copyToClipboard = async (args) => {
      window.__clipCalls.push(args);
      if (window.__clipMode === 'reject') throw fail('clip failed', 'ECLIP');
      if (window.__clipMode === 'enoent') throw fail('missing', 'ENOENT');
      if (window.__clipMode === 'eaccess') throw fail('denied', 'EACCESS');
      return { mime: window.__clipMime };
    };
    source.shareImage = async (args) => {
      window.__shareCalls.push(args);
      if (window.__shareMode === 'reject') throw fail('share failed', 'EBADARGS');
      if (window.__shareMode === 'eshare') throw fail('no handler', 'ESHARE');
      if (window.__shareMode === 'enoent') throw fail('missing', 'ENOENT');
      if (window.__shareMode === 'eaccess') throw fail('denied', 'EACCESS');
      return {};
    };
  });
}

/** 卸下发送两能力（能力缺失形态断言面）：fixture 源本不实现两键，delete 即还原「源不实现」语义 */
export async function dropSendBridge(page) {
  await page.evaluate(async () => {
    const { getAlbumSource } = await import('/services/albumSource.js');
    const source = getAlbumSource();
    delete source.copyToClipboard;
    delete source.shareImage;
  });
}

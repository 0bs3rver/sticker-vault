/**
 * 相册访问统一接口：依 Capacitor.isNativePlatform() 二选一（设计 §1.6）
 * - 原生：registerPlugin('AlbumNative') 直调 Java 桥（AlbumPlugin，Phase A 落码 / Phase B 编译真机验证）
 * - 浏览器：FixtureAlbumSource（确定性假数据，形状与原生一致，供开发与 Playwright）
 *
 * 零编译落位说明：本项目无打包器，裸导入 '@capacitor/core' 在浏览器/WebView 均不可解析，
 * 因此以 @capacitor/core 官方 dist 产物副本 src/vendor/capacitor.js 落进 src（cap sync 随 webDir 同步）；
 * 副作用导入后 globalThis.Capacitor 即带 registerPlugin/isNativePlatform（原生下由 native-bridge 注入的
 * window.Capacitor 被同对象增强，传输层 nativePromise 保留）。
 */
import '../vendor/capacitor.js';
import { fixtureAlbumSource } from './fixtures.js';

const cap = globalThis.Capacitor;

/**
 * 桥返回包裹对象解包：成功但缺键 = 桥 bug 检出器——throw 后走各消费方既有失败处置，不静默吞空值。
 * 与既有解包无重名（既有为内联 ?. / ?? 形态）。
 */
const unwrap = (ret, key) =>
  typeof ret?.[key] === 'string' && ret[key]
    ? ret[key]
    : (() => { throw new Error(`AlbumNative 桥返回缺 ${key}`); })();

/** 数组字段解包（同 unwrap 语义）：缺键 = 桥 bug 当场抛，不回落空数组——空数组会被读成「一张都没有」 */
const unwrapArray = (ret, key) =>
  Array.isArray(ret?.[key])
    ? ret[key]
    : (() => { throw new Error(`ImportNative 桥返回缺 ${key}`); })();

function createNativeSource() {
  const AlbumNative = cap.registerPlugin('AlbumNative');
  const ShareNative = cap.registerPlugin('ShareNative'); // B10 发送面桥（SharePlugin，设计 2）
  const ImportNative = cap.registerPlugin('ImportNative'); // B50 导入面桥（ImportPlugin，设计 §2.3）
  return {
    // 桥返回包裹对象（PluginCall.resolve 只收 JSON 对象），此处解开为设计契约的裸数组
    requestAccess: () => AlbumNative.requestAccess(),
    // B17「添加相册」透传（设计 2.1）：partial 再请求 reselect，形状同 requestAccess（{level,sdkInt} 直返）
    reselect: () => AlbumNative.reselect(),
    // B21 denied 重授权入口透传（设计 2.2）：跳本应用系统设置详情页，形状同 requestAccess（{level,sdkInt} 直返）
    openAppSettings: () => AlbumNative.openAppSettings(),
    listAlbums: () => AlbumNative.listAlbums().then((ret) => ret?.albums ?? []),
    listMedia: (albumIds = []) => AlbumNative.listMedia({ albumIds }).then((ret) => ret?.media ?? []),
    // B7 能力方法透传（设计 2）：readMedia 解开为裸 base64，getThumbnail 解开为完整 data: URL
    readMedia: (mediaId) => AlbumNative.readMedia({ mediaId }).then((ret) => unwrap(ret, 'data')),
    getThumbnail: (mediaId) => AlbumNative.getThumbnail({ mediaId }).then((ret) => unwrap(ret, 'dataUrl')),
    // B8 能力方法透传（设计 2）：按需转码——JPEG 裸 base64；桥失败原样 reject（err.code 带码）
    transcodeImage: (data) => AlbumNative.transcodeImage({ data }).then((ret) => unwrap(ret, 'data')),
    // B10 能力方法透传（设计 2）：复制/分享原生桥（SharePlugin）；桥失败原样 reject（err.code 带码）
    copyToClipboard: (args) => ShareNative.copyToClipboard(args),
    shareImage: (args) => ShareNative.shareImage(args),
    // B26 A4 导出落盘透传（SharePlugin.saveBackupFile）：API ≥29 写系统「下载」；24–28 写缓存 + 分享面板
    saveBackupFile: (args) => ShareNative.saveBackupFile(args),
    // B50 导入面透传（设计 §2.3 桥表七方法 + shareIn 事件）
    // ⚠️ readStickerFile / thumbStickerFile 必须按 readMedia 同一先例解包成裸字符串：
    // 原样透传包裹对象时，缩略图因 `typeof value !== 'string'` 静默回落占位——全库变占位且不报错
    pickImages: () => ImportNative.pickImages(),
    importUris: (uris) => ImportNative.importUris({ uris }).then((ret) => unwrapArray(ret, 'results')),
    getPendingShares: () => ImportNative.getPendingShares().then((ret) => unwrapArray(ret, 'uris')),
    ackShares: (uris) => ImportNative.ackShares({ uris }),
    readStickerFile: (args) => ImportNative.readStickerFile(args).then((ret) => unwrap(ret, 'data')),
    thumbStickerFile: (args) => ImportNative.thumbStickerFile(args).then((ret) => unwrap(ret, 'dataUrl')),
    sweepTmp: () => ImportNative.sweepTmp(),
    onShareIn: (cb) => ImportNative.addListener('shareIn', cb),
  };
}

/** @type {null | ReturnType<typeof createNativeSource> | ReturnType<typeof fixtureAlbumSource>} */
let cached = null;

/**
 * 取相册源（原生 / fixture 二选一，进程内单例）
 * 核心三读方法之外另有可选能力方法（getThumbnail / readMedia，B2/B3 扩展；transcodeImage，B8；
 * copyToClipboard / shareImage，B10 发送面桥）——存在性由消费方检查，fixture 源不实现发送两能力（D8）。
 * @returns {{ requestAccess(): Promise<{level:string,sdkInt:number}>,
 *             reselect?(): Promise<{level:string,sdkInt:number}>,  // B17 partial 扩选（fixture 同形状实现）
 *             openAppSettings?(): Promise<{level:string,sdkInt:number}>,  // B21 denied 重授权入口（fixture 同形状）
 *             listAlbums(): Promise<Array<{albumId:string,displayName:string,relativePath:string,count:number}>>,
 *             listMedia(albumIds?: string[]): Promise<Array<{mediaId:number,albumId:string,displayName:string,relativePath:string,mimeType:string,sizeBytes:number,dateAddedMs:number}>>,
 *             readMedia?(mediaId: number): Promise<string>,
 *             getThumbnail?(mediaId: number): Promise<string>,
 *             transcodeImage?(data: string): Promise<string>,
 *             copyToClipboard?(args: { mediaId: number, name: string }): Promise<{ mime: string }>,
 *             shareImage?(args: { mediaId: number }): Promise<object>,
 *             saveBackupFile?(args: { name: string, data: string }): Promise<{ location: string, mode: string }>,
 *             pickImages?(): Promise<{ uris: string[], cancelled: boolean }>,  // B50 导入面
 *             importUris?(uris: string[]): Promise<Array<object>>,
 *             getPendingShares?(): Promise<string[]>,
 *             ackShares?(uris: string[]): Promise<object>,
 *             readStickerFile?(args: { fileName: string }): Promise<string>,  // 裸 base64（已解包）
 *             thumbStickerFile?(args: { fileName: string }): Promise<string>,  // data URL（已解包）
 *             sweepTmp?(): Promise<{ removed: number }>,
 *             onShareIn?(cb: (data: object) => void): Promise<{ remove: () => void }> }}
 */
export function getAlbumSource() {
  if (!cached) cached = cap.isNativePlatform() ? createNativeSource() : fixtureAlbumSource();
  return cached;
}

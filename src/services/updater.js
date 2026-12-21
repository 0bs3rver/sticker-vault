/**
 * 整包更新器（B15 设计 1.1/2/9）：render 后 fire-and-forget 检查链 + 下载/校验/分块/安装编排 + banner。
 * 五态比对仅 'newer' 出提示；离线/失败/畸形全静默（零 DOM 零 storage 零文案——REQ 5.1 · D10）；
 * 能力注入 opts（annotate.js fetchImpl / B10 send 同款）：e2e 与真机走查经 window.__updateCheck 驱动（D8）。
 * 零新依赖：sha256Hex 复用 ../utils/sha256.js；下载 = XHR 进度（无第三方库，deps 恒 4）。
 */
import '../vendor/capacitor.js';
import { sha256Hex } from '../utils/sha256.js';
import { downloadWithXhr, fetchManifest, toBase64 } from './updateFetch.js'; // B20 拆分（设计档 §3.3）

const cap = globalThis.Capacitor;

/** 更新清单地址（硬编码常量——更新地址不进设置面，D1）：拉取失败时静默降级 */
export const VERSION_URL = 'https://0bs3rver.space/version.json';

const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const SHA_RE = /^[0-9a-fA-F]{64}$/;
const CHUNK = 4 * 1024 * 1024; // 4MB 分块桥写

/** 模块内存态（进程内有效、零 storage 写入，接线契约见设计 1.3）：清单过校验即写、与是否弹提示无关 */
let latest = null; // 公开形状 { version, notes, apkUrl, relation, announcement }——公告栏远程条目单一数据源（D9）
let latestFull = null; // 含 sha256 的内部全量（下载校验用，不外泄）
let session = null; // banner 在途会话（能力桩 + 取消态），banner 关闭即清
let bridge = null; // UpdateNative 惰性句柄（浏览器缺省从不触达——原生门在前）

const native = () => (bridge ??= cap.registerPlugin('UpdateNative'));

/**
 * 三段整数五态比对（AC-1）：仅 'newer' 出提示。
 * remote 缺失/非串 → 'missing'；remote 或 local 非三段整数 → 'malformed'；逐段数值比较。
 */
export function compareVersions(remote, local) {
  if (typeof remote !== 'string') return 'missing';
  if (!VERSION_RE.test(remote) || typeof local !== 'string' || !VERSION_RE.test(local)) return 'malformed';
  const a = remote.split('.').map(Number);
  const b = local.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 'newer' : 'older';
  }
  return 'same';
}

/**
 * 四必需字段清单校验（schema 见设计 2）：任一缺键/非预期类型 → 'missing'；
 * 形状错（version 非三段整数 / apkUrl 非绝对 http(s) / notes 空 / sha256 非 [0-9a-fA-F]{64}）→ 'malformed'。
 * 可选第五字段 announcement（B54 设计 1.1）：缺省 / 非字符串 / trim 后空 ⇒ ''（视为无公告），
 * 非空 ⇒ trim 后的原文；类型错不升级为 'malformed'（可选装饰字段的笔误不得炸掉更新通道）。
 */
export function parseManifest(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, reason: 'malformed' };
  const required = ['version', 'apkUrl', 'notes', 'sha256'];
  for (const key of required) if (!(key in obj)) return { ok: false, reason: 'missing' };
  for (const key of required) if (typeof obj[key] !== 'string') return { ok: false, reason: 'missing' };
  if (!VERSION_RE.test(obj.version)) return { ok: false, reason: 'malformed' };
  if (!/^https?:\/\/.+/.test(obj.apkUrl)) return { ok: false, reason: 'malformed' };
  if (!obj.notes) return { ok: false, reason: 'malformed' };
  if (!SHA_RE.test(obj.sha256)) return { ok: false, reason: 'malformed' };
  const announcement = typeof obj.announcement === 'string' ? obj.announcement.trim() : '';
  return {
    ok: true,
    manifest: { version: obj.version, apkUrl: obj.apkUrl, notes: obj.notes, sha256: obj.sha256, announcement },
  };
}

/** 清单消费面（条目 ④）：面板打开时读取；仅 relation='newer' 走「新版本」条目，其余/null → 本地静态回落 */
export function getLatestInfo() {
  return latest;
}

function closeBanner() {
  session = null;
  document.getElementById('update-banner')?.remove();
}

/** 按钮（§9 选择器契约）：cls = e2e 断言锚 */
function bannerButton(label, cls, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

/** banner 渲染（唯一 DOM 面 · 挂 body · §9 状态 × 文案 × 控件全集字面）；无 DOM（node 单测）不触达 */
function renderBanner(state, data = {}) {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('update-banner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'update-banner';
    document.body.appendChild(el);
  }
  el.replaceChildren();
  const main = document.createElement('div');
  main.className = 'update-main';
  const actions = document.createElement('div');
  actions.className = 'update-actions';
  const sub = (text) => Object.assign(document.createElement('div'), { className: 'update-sub', textContent: text });
  if (state === 'newer') {
    main.textContent = `发现新版本 ${data.version}`;
    el.append(main, sub(data.notes), actions);
    actions.append(
      bannerButton('立即更新', 'btn-update-now', () => void startDownload()),
      bannerButton('稍后', 'btn-update-later', closeBanner),
    );
  } else if (state === 'downloading') {
    main.textContent = `正在下载 ${data.version}`;
    const progress = document.createElement('div');
    progress.className = 'update-progress';
    progress.textContent = `${data.percent}%`;
    el.append(main, progress, actions);
    actions.append(bannerButton('取消', 'btn-update-cancel', cancelDownload));
  } else if (state === 'failed' || state === 'verify-failed' || state === 'write-failed' || state === 'probe-failed') {
    main.textContent = state === 'failed' ? '更新下载失败，请检查网络' : state === 'verify-failed' ? '更新包校验失败，已停止安装'
      : state === 'write-failed' ? '更新包写入失败，请检查存储空间' : '安装权限检测失败，请重试';
    el.append(main, actions);
    actions.append(
      bannerButton('重试', 'btn-update-retry', () => void startDownload()),
      bannerButton('关闭', 'btn-update-close', closeBanner),
    );
  } else if (state === 'auth') {
    main.textContent = '安装需允许本应用安装未知应用';
    el.append(main, sub('开启后返回点「安装」'), actions);
    actions.append(
      bannerButton('去授权', 'btn-update-grant', () => void session?.openInstallPermission()),
      bannerButton('安装', 'btn-update-install', () => void installClicked()),
      bannerButton('关闭', 'btn-update-close', closeBanner),
    );
  } else if (state === 'install-failed') {
    main.textContent = '安装调起失败，请重试';
    el.append(main, actions);
    actions.append(
      bannerButton('重试', 'btn-update-retry', () => void installClicked()),
      bannerButton('关闭', 'btn-update-close', closeBanner),
    );
  }
}

/** 调起安装：成功即关 banner（系统安装器接管，app 不监听系统结果）；失败出 install-failed 态可重试（不静默不崩溃） */
async function launchInstall() {
  try {
    await session.installApk();
    closeBanner();
  } catch {
    if (session) renderBanner('install-failed'); // B20 条目①：不回授权态（权限在位时回授 = 死路误导）
  }
}

async function installClicked() {
  if (!session) return;
  try {
    const ret = await session.canInstall();
    if (ret?.granted === true) await launchInstall();
    else await session.openInstallPermission(); // 授权未到位 → 再引导设置页（§9：不静默失败）
  } catch {
    if (session) renderBanner('auth');
  }
}

function cancelDownload() {
  if (!session) return;
  session.cancelled = true; // 取消与失败分流：reject 回调据此静默
  session.abort?.abort();
  closeBanner(); // 静默关闭，无残留提示
}

/** 下载 → sha256 校验 → 4MB 分块桥写 → 安装分支；异常按 phase 分流（download→failed · write→write-failed · probe→probe-failed），sha 不等 → 校验失败态（拒装零写缓存） */
async function startDownload() {
  if (!session) return;
  const current = session;
  current.abort = new AbortController();
  current.cancelled = false;
  renderBanner('downloading', { version: current.info.version, percent: 0 });
  let phase = 'download'; // 异常分流标志（B20 设计 §2.2）：download→failed · write→write-failed · probe→probe-failed
  try {
    const buf = await current.downloadImpl(
      current.info.apkUrl,
      (loaded, total) => {
        if (session !== current || current.cancelled) return;
        const progress = document.querySelector('#update-banner .update-progress');
        if (progress) progress.textContent = `${Math.min(100, Math.floor((loaded / total) * 100))}%`;
      },
      current.abort.signal,
    );
    if (session !== current || current.cancelled) return;
    const bytes = new Uint8Array(buf);
    if (sha256Hex(bytes) !== current.info.sha256.toLowerCase()) {
      renderBanner('verify-failed'); // 拒装、不写缓存（§9）
      return;
    }
    phase = 'write';
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      await current.writeChunk({
        data: toBase64(bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length))),
        offset,
      });
    }
    if (session !== current || current.cancelled) return;
    phase = 'probe';
    const ret = await current.canInstall();
    if (session !== current || current.cancelled) return;
    if (ret?.granted === true) await launchInstall();
    else renderBanner('auth');
  } catch {
    // phase 分流（B20 设计 §2.2）：download→failed · write→write-failed · probe→probe-failed；用户取消 → cancelled 守卫静默
    if (session === current && !current.cancelled) renderBanner(phase === 'write' ? 'write-failed' : phase === 'probe' ? 'probe-failed' : 'failed');
  }
}

/**
 * 检查链（fire-and-forget，内部全程捕获收敛）：① 原生门 → ② 当前版本 → ③ 拉清单（8s 超时）
 * → ④ 四字段校验 → ⑤ 五态比对（清单过校验即写内存态）→ ⑥ newer 出 banner。
 * @returns {Promise<null | { relation, version, notes, apkUrl }>} 任何异常收敛为 null（静默）。
 */
export async function checkForUpdate(opts = {}) {
  try {
    const gate = opts.native ?? cap.isNativePlatform();
    if (!gate) return null; // 原生门：浏览器/全部 e2e 缺省零 fetch 零 DOM
    let currentVersion = opts.currentVersion;
    if (currentVersion === undefined) currentVersion = (await native().getVersionName())?.versionName;
    const text = await fetchManifest(opts.versionUrl ?? VERSION_URL, opts.timeoutMs ?? 8000, opts.fetchImpl);
    if (text === null) return null;
    const parsed = parseManifest(text);
    if (!parsed.ok) return null;
    const relation = compareVersions(parsed.manifest.version, currentVersion);
    latestFull = { ...parsed.manifest, relation };
    latest = {
      version: parsed.manifest.version,
      notes: parsed.manifest.notes,
      apkUrl: parsed.manifest.apkUrl,
      relation,
      announcement: parsed.manifest.announcement, // B54：面板打开时读取（返回 info 形状零改）
    };
    const info = { relation, version: latest.version, notes: latest.notes, apkUrl: latest.apkUrl };
    if (relation === 'newer') {
      session = {
        info: latestFull,
        downloadImpl: opts.downloadImpl ?? downloadWithXhr,
        writeChunk: opts.writeChunk ?? ((args) => native().writeChunk(args)),
        canInstall: opts.canInstall ?? (() => native().canInstall()),
        openInstallPermission: opts.openInstallPermission ?? (() => native().openInstallPermission()),
        installApk: opts.installApk ?? (() => native().installApk()),
        abort: null,
        cancelled: false,
      };
      if (typeof document !== 'undefined') renderBanner('newer', info); // node 单测无 DOM：只写内存态
    }
    return info;
  } catch {
    return null;
  }
}

// e2e / 真机走查驱动面（main.js __navStack/__logicalBack 同类可观测契约，生产调用不经过它）
if (typeof document !== 'undefined') globalThis.__updateCheck = checkForUpdate;

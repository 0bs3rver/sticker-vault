import { readFileSync } from 'node:fs';
import { sha256Hex } from '../../src/utils/sha256.js';

/**
 * update.spec.js 的数据夹具与驱动助手（B20 拆分 · 设计档 §3.3 · B4 detailFixtures.js 先例）。
 * 动因 = update.spec.js 新增 B20 四用例后实测 395 行 > 300 拆分阈值；断言全留 update.spec.js
 * （AC 命令口径不变 = npx playwright test tests/e2e/update.spec.js → 17 passed）。
 * 助手形态与行为零改，仅模块私有改导出（bigBytes / APK_SHA 仅本文件夹具内部使用，仍私有）。
 */

export const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const NOTES = '走查更新说明';
/** 5MB 确定性载荷（i%251）——跨块链面：Node 算 sha 入清单、浏览器侧同式重建同字节（多分块 writeChunk 覆盖） */
const bigBytes = () => {
  const b = new Uint8Array(5 * 1024 * 1024);
  for (let i = 0; i < b.length; i += 1) b[i] = i % 251;
  return b;
};
export const BIG_SHA = sha256Hex(bigBytes());
export const APK_BYTES = new TextEncoder().encode('mock apk bytes — B15 update.spec payload');
const APK_SHA = sha256Hex(APK_BYTES); // 用例内对同一字节自洽计算（AC-2 mock 形态）
export const CORS = { 'access-control-allow-origin': '*' };
export const manifest = (over = {}) => ({
  version: '999.0.1',
  apkUrl: 'https://mock.local/apk/sticker-vault.apk',
  notes: NOTES,
  sha256: APK_SHA,
  ...over,
});

export async function routeManifest(page, over = {}, status = 200) {
  await page.route('**/version.json', (route) =>
    route.fulfill({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(manifest(over)) }));
}
export const routeApkOk = (page) =>
  page.route('**/*.apk', (route) => route.fulfill({ status: 200, headers: CORS, body: Buffer.from(APK_BYTES) }));

/** 驱动一次检查（默认 fetch → version.json 定向 mock 路由；函数不跨 evaluate 序列化——浏览器侧构造） */
export async function drive(page, { current = pkg.version, timeoutMs } = {}) {
  return page.evaluate(({ current, timeoutMs }) => {
    const opts = { native: true, currentVersion: current, versionUrl: 'https://mock.local/version.json' };
    if (timeoutMs) opts.timeoutMs = timeoutMs;
    return window.__updateCheck(opts);
  }, { current, timeoutMs });
}

/** 安装链能力桩：seq 记 write/grant/install 恰序，granted 可中途切换（授权回环面）；缺省真 XHR 下载 */
export async function driveInstall(page, { granted = true } = {}) {
  await page.evaluate((granted) => {
    window.__upd = { seq: [], granted };
    return window.__updateCheck({
      native: true,
      currentVersion: '0.10.1',
      versionUrl: 'https://mock.local/version.json',
      writeChunk: async (args) => { window.__upd.seq.push(`write:${args.offset}`); return { bytesWritten: 1 }; },
      canInstall: async () => ({ granted: window.__upd.granted }),
      openInstallPermission: async () => { window.__upd.seq.push('grant'); return {}; },
      installApk: async () => { window.__upd.seq.push('install'); return {}; },
    });
  }, granted);
}
export const seq = (page) => page.evaluate(() => window.__upd.seq);

/** B20 失败态驱动：可翻转失败桩（failInstall / failWrite / failProbe · granted 可中途切换），seq 恰序同 driveInstall */
export async function driveFailure(page, flags = {}) {
  await page.evaluate((flags) => {
    window.__upd = { seq: [], granted: true, failInstall: false, failWrite: false, failProbe: false, ...flags };
    return window.__updateCheck({
      native: true,
      currentVersion: '0.10.1',
      versionUrl: 'https://mock.local/version.json',
      writeChunk: async (args) => {
        window.__upd.seq.push(`write:${args.offset}`);
        if (window.__upd.failWrite) throw new Error('EWRITE');
        return { bytesWritten: 1 };
      },
      canInstall: async () => {
        if (window.__upd.failProbe) throw new Error('EPROBE');
        return { granted: window.__upd.granted };
      },
      openInstallPermission: async () => { window.__upd.seq.push('grant'); return {}; },
      installApk: async () => {
        window.__upd.seq.push('install');
        if (window.__upd.failInstall) throw new Error('EINSTALL');
        return {};
      },
    });
  }, flags);
}

import { test, expect } from '@playwright/test';
import {
  pkg, NOTES, BIG_SHA, APK_BYTES, CORS, manifest, routeManifest, routeApkOk, drive, driveInstall, driveFailure, seq,
} from './updateFixtures.js';

/**
 * B15 更新检查链 e2e（AC-2 · 设计 6/7）：三态 mock（新版 banner / 同版静默 / 拉取失败零打扰）+ 超时 +
 * UI 流（进度 50% · 真 XHR 下载校验安装恰序 · 取消 · sha 失败 · 下载失败重试 · 授权回环 · 未授权再装）+
 * 门零动作 + 公告栏远程条目消费；B20 失败态四例（install-failed 含撤销分支 / 授权态 [关闭] 计数守卫 /
 * write-failed / probe-failed）。驱动 = window.__updateCheck opts 注入（D8）；
 * 路由只注册清单与 APK 两条定向 glob、不注册全站阻断 glob（设计 §4 随迁表：零全局路由依赖）。
 */

test('三态-新版：banner 出（主行「发现新版本」+ notes 副行 + 双按钮），[稍后] 关闭', async ({ page }) => {
  await routeManifest(page);
  await page.goto('/');
  const out = await drive(page);
  expect(out).toEqual({ relation: 'newer', version: '999.0.1', apkUrl: manifest().apkUrl, notes: NOTES });
  const banner = page.locator('#update-banner');
  await expect(banner.locator('.update-main')).toHaveText('发现新版本 999.0.1');
  await expect(banner.locator('.update-sub')).toHaveText(NOTES);
  await expect(banner.locator('.btn-update-now')).toBeVisible();
  await expect(banner.locator('.btn-update-later')).toBeVisible();
  await page.click('.btn-update-later');
  await expect(banner).toHaveCount(0);
});

test('公告栏消费（D9 单源）：newer → 面板远程「新版本」条目；同版 → 本地静态回落', async ({ page }) => {
  let remoteVersion = '999.0.1';
  await page.route('**/version.json', (route) => route.fulfill({
    status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(manifest({ version: remoteVersion })),
  }));
  await page.goto('/');
  await drive(page);
  await page.click('#btn-notice'); // 面板打开时读取
  await expect(page.locator('#notice-version')).toHaveText('v999.0.1'); // relation='newer' 远程条目
  await page.click('#btn-notice');
  await page.click('.btn-update-later'); // 收 banner（同版驱动前清面）
  remoteVersion = pkg.version;
  const out = await drive(page);
  expect(out.relation).toBe('same');
  await expect(page.locator('#update-banner')).toHaveCount(0); // 同版静默
  await page.click('#btn-notice');
  await expect(page.locator('#notice-version')).toHaveText(`当前 v${pkg.version}`); // 非 newer → 本地回落
});

test('三态-拉取失败：route abort → null 静默零打扰（banner 不在 + 可见面零新增文案，REQ 5.1）', async ({ page }) => {
  await page.route('**/version.json', (route) => route.abort('connectionfailed'));
  await page.goto('/');
  await expect(page.locator('#notice-version')).toHaveText(`当前 v${pkg.version}`); // 启动尾完成锚（确定性替代墙钟）
  const before = await page.locator('body').innerText();
  expect(await drive(page)).toBeNull();
  await expect(page.locator('#update-banner')).toHaveCount(0);
  expect(await page.locator('body').innerText(), '既有可见面零新增文案').toBe(before);
});

test('三态-超时：route 挂起 + opts 注入 timeoutMs 短时长 → 收敛 null 静默（真 8s 墙钟不进 e2e）', async ({ page }) => {
  await page.route('**/version.json', () => new Promise(() => {})); // 挂起不响应
  await page.goto('/');
  expect(await drive(page, { timeoutMs: 300 })).toBeNull();
  await expect(page.locator('#update-banner')).toHaveCount(0);
});

test('进度中段：脚本化 downloadImpl 报 50% → 进度文案「50%」（确定性断言）', async ({ page }) => {
  await routeManifest(page);
  await page.goto('/');
  await page.evaluate(() => window.__updateCheck({
    native: true,
    currentVersion: '0.10.1',
    versionUrl: 'https://mock.local/version.json',
    downloadImpl: (url, onProgress) => { onProgress(50, 100); return new Promise(() => {}); },
  }));
  await page.click('.btn-update-now');
  await expect(page.locator('.update-progress')).toHaveText('50%');
  await expect(page.locator('.update-main')).toHaveText('正在下载 999.0.1');
});

test('下载链：真 XHR 完成 → sha256 过 → writeChunk→installApk 恰序 → banner 关闭', async ({ page }) => {
  await routeManifest(page);
  await routeApkOk(page);
  await page.goto('/');
  await driveInstall(page);
  await page.click('.btn-update-now');
  await expect(page.locator('#update-banner')).toHaveCount(0); // installApk resolve 即关（系统安装器接管）
  expect(await seq(page)).toEqual(['write:0', 'install']); // 恰序：先分块写、后调起
});

test('多分块桥写：5MB 载荷 → writeChunk 恰 offset 0 与 4194304 两块 → install（4MB 分块链实测）', async ({ page }) => {
  await routeManifest(page, { sha256: BIG_SHA });
  await page.goto('/');
  await page.evaluate(() => {
    window.__upd = { seq: [] };
    const bytes = new Uint8Array(5 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251; // 与 Node 侧 bigBytes 同式同字节
    return window.__updateCheck({
      native: true,
      currentVersion: '0.10.1',
      versionUrl: 'https://mock.local/version.json',
      downloadImpl: () => Promise.resolve(bytes.buffer),
      writeChunk: async (args) => { window.__upd.seq.push(`write:${args.offset}`); return { bytesWritten: 1 }; },
      canInstall: async () => ({ granted: true }),
      openInstallPermission: async () => { window.__upd.seq.push('grant'); return {}; },
      installApk: async () => { window.__upd.seq.push('install'); return {}; },
    });
  });
  await page.click('.btn-update-now');
  await expect(page.locator('#update-banner')).toHaveCount(0);
  expect(await seq(page)).toEqual(['write:0', 'write:4194304', 'install']); // 4MB 整块 + 尾块，恰序后装
});

test('[取消] → abort 静默关闭：无残留提示、不进失败态', async ({ page }) => {
  await routeManifest(page);
  await page.goto('/');
  await page.evaluate(() => window.__updateCheck({
    native: true,
    currentVersion: '0.10.1',
    versionUrl: 'https://mock.local/version.json',
    downloadImpl: (url, onProgress, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cancelled')));
    }),
  }));
  await page.click('.btn-update-now');
  await expect(page.locator('.update-progress')).toHaveText('0%');
  await page.click('.btn-update-cancel');
  await expect(page.locator('#update-banner')).toHaveCount(0);
  await page.waitForTimeout(300); // reject 传播窗口：失败态不得回弹（区分取消与失败）
  await expect(page.locator('#update-banner')).toHaveCount(0);
});

test('sha256 不匹配 → 校验失败态 + [重试]；缓存零写入（拒装）', async ({ page }) => {
  await routeManifest(page, { sha256: '0'.repeat(64) });
  await routeApkOk(page);
  await page.goto('/');
  await driveInstall(page);
  await page.click('.btn-update-now');
  const banner = page.locator('#update-banner');
  await expect(banner.locator('.update-main')).toHaveText('更新包校验失败，已停止安装');
  await expect(banner.locator('.btn-update-retry')).toBeVisible();
  await expect(banner.locator('.btn-update-close')).toBeVisible();
  expect(await seq(page), '拒装不写缓存').toEqual([]);
  await page.click('.btn-update-retry'); // 重试 = 重新下载（仍不匹配 → 仍校验失败态）
  await expect(banner.locator('.update-main')).toHaveText('更新包校验失败，已停止安装');
  expect(await seq(page)).toEqual([]);
});

test('下载网络错 → 失败态 [重试] → route 恢复 → 整包重下、安装链照常', async ({ page }) => {
  await routeManifest(page);
  let broken = true;
  await page.route('**/*.apk', (route) => (broken
    ? route.abort('connectionfailed')
    : route.fulfill({ status: 200, headers: CORS, body: Buffer.from(APK_BYTES) })));
  await page.goto('/');
  await driveInstall(page);
  await page.click('.btn-update-now');
  const banner = page.locator('#update-banner');
  await expect(banner.locator('.update-main')).toHaveText('更新下载失败，请检查网络');
  await expect(banner.locator('.btn-update-retry')).toBeVisible();
  await expect(banner.locator('.btn-update-close')).toBeVisible();
  broken = false;
  await page.click('.btn-update-retry');
  await expect(page.locator('#update-banner')).toHaveCount(0);
  expect(await seq(page)).toEqual(['write:0', 'install']);
});

test('授权流：canInstall=false → 授权态 [去授权] 桩捕获 → 置真 [安装] 回环 → install + 关闭', async ({ page }) => {
  await routeManifest(page);
  await routeApkOk(page);
  await page.goto('/');
  await driveInstall(page, { granted: false });
  await page.click('.btn-update-now');
  const banner = page.locator('#update-banner');
  await expect(banner.locator('.update-main')).toHaveText('安装需允许本应用安装未知应用');
  await expect(banner.locator('.update-sub')).toHaveText('开启后返回点「安装」');
  await page.click('.btn-update-grant');
  expect(await seq(page)).toEqual(['write:0', 'grant']); // 授权设置页调起（分块写在前）
  await page.evaluate(() => { window.__upd.granted = true; });
  await page.click('.btn-update-install');
  await expect(page.locator('#update-banner')).toHaveCount(0);
  expect(await seq(page)).toEqual(['write:0', 'grant', 'install']);
});

test('未授权点 [安装] → 回引导设置页（再调 openInstallPermission）、授权态保持不崩溃', async ({ page }) => {
  await routeManifest(page);
  await routeApkOk(page);
  await page.goto('/');
  await driveInstall(page, { granted: false });
  await page.click('.btn-update-now');
  await expect(page.locator('.update-main')).toHaveText('安装需允许本应用安装未知应用');
  await page.click('.btn-update-install');
  expect(await seq(page)).toEqual(['write:0', 'grant']); // canInstall 仍 false → 再引导
  await expect(page.locator('#update-banner')).toHaveCount(1); // 授权态仍在（不静默失败）
  await expect(page.locator('.update-main')).toHaveText('安装需允许本应用安装未知应用');
});

test('门零动作：不注入 native:true → fetch 计数 0、banner 不在 DOM、驱动面在位', async ({ page }) => {
  let versionFetches = 0;
  await page.route('**/version.json', async (route) => {
    versionFetches += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(manifest()) });
  });
  await page.goto('/');
  // 启动尾完成锚：main.js 中 initGuidance() 与 void checkForUpdate() 同步相邻——见到文本即门已执行（防空转绿）
  await expect(page.locator('#notice-version')).toHaveText(`当前 v${pkg.version}`);
  expect(versionFetches, '原生门在 fetch 之前短路（浏览器缺省全走此路）').toBe(0);
  await expect(page.locator('#update-banner')).toHaveCount(0);
  expect(await page.evaluate(() => typeof window.__updateCheck)).toBe('function');
});

// ── B20 更新安装失败态（设计档 §5 · AC-1/AC-2/AC-3/AC-6）─────────────────────

test('安装失败态：installApk reject → 独立态双钮不回授权；[重试] 不重下；授权撤销再引导；恢复走通（AC-1）', async ({ page }) => {
  await routeManifest(page);
  await routeApkOk(page);
  await page.goto('/');
  await driveFailure(page, { failInstall: true });
  const banner = page.locator('#update-banner');
  await page.click('.btn-update-now');
  await expect(banner.locator('.update-main')).toHaveText('安装调起失败，请重试'); // 主行字面（AC-1）
  await expect(banner.locator('.btn-update-retry')).toBeVisible();
  await expect(banner.locator('.btn-update-close')).toBeVisible();
  expect(await banner.locator('.btn-update-grant').count(), '不回授权态').toBe(0);
  await page.click('.btn-update-retry'); // 桩仍 reject → 多一次 install、零新增 write = 不重下
  await expect.poll(() => seq(page)).toEqual(['write:0', 'install', 'install']);
  await expect(banner.locator('.update-main')).toHaveText('安装调起失败，请重试'); // 再败留本态
  await page.evaluate(() => { window.__upd.granted = false; }); // 授权中途被撤（撤销分支）
  await page.click('.btn-update-retry');
  await expect.poll(() => seq(page)).toEqual(['write:0', 'install', 'install', 'grant']); // 再引导设置页可探
  await expect(banner.locator('.update-main')).toHaveText('安装调起失败，请重试'); // 横幅保持本态（未重绘 auth）
  expect(await banner.count()).toBe(1);
  expect(await banner.locator('.btn-update-grant').count()).toBe(0);
  await page.evaluate(() => { window.__upd.granted = true; window.__upd.failInstall = false; }); // 恢复放行
  await page.click('.btn-update-retry');
  await expect.poll(() => seq(page)).toEqual(['write:0', 'install', 'install', 'grant', 'install']);
  await expect(banner).toHaveCount(0); // 撤销恢复走通（修复闭环；[关闭] 承接见 AC-2 同款 closeBanner）
});

test('授权态 [关闭]：三钮在位 → 点关闭移除 → 版本检查计数恒 1 + 300ms 不重弹（AC-2）', async ({ page }) => {
  let versionFetches = 0;
  await page.route('**/version.json', async (route) => {
    versionFetches += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(manifest()) });
  });
  await routeApkOk(page);
  await page.goto('/');
  await driveInstall(page, { granted: false });
  await page.click('.btn-update-now');
  const banner = page.locator('#update-banner');
  await expect(banner.locator('.update-main')).toHaveText('安装需允许本应用安装未知应用');
  await expect(banner.locator('.btn-update-grant')).toBeVisible(); // 回归：前两钮在位
  await expect(banner.locator('.btn-update-install')).toBeVisible();
  await expect(banner.locator('.btn-update-close')).toBeVisible(); // 新增第三钮（条目②）
  await page.click('.btn-update-close');
  await expect(banner).toHaveCount(0);
  expect(versionFetches, '非时序守卫：同次启动版本检查计数恒 1（关闭后无第二次检查）').toBe(1);
  await page.waitForTimeout(300); // 辅助窗口（cancel 用例同款）
  await expect(banner).toHaveCount(0);
  expect(versionFetches).toBe(1);
  expect(await page.locator('body').innerText(), '授权文案随横幅移除').not.toContain('安装需允许本应用安装未知应用');
});

test('写入失败态：writeChunk reject → 独立文案双钮；[重试] 整包重下 → 放行走通（AC-3）', async ({ page }) => {
  await routeManifest(page);
  await routeApkOk(page);
  await page.goto('/');
  await driveFailure(page, { failWrite: true });
  const banner = page.locator('#update-banner');
  await page.click('.btn-update-now');
  await expect(banner.locator('.update-main')).toHaveText('更新包写入失败，请检查存储空间'); // 主行字面（AC-3）
  await expect(banner.locator('.btn-update-retry')).toBeVisible();
  await expect(banner.locator('.btn-update-close')).toBeVisible();
  await page.click('.btn-update-retry'); // 仍 reject → 整包重下（sha 重校、从 offset 0 重写）
  await expect(banner.locator('.update-main')).toHaveText('更新包写入失败，请检查存储空间'); // 持续失败回本态
  expect(await seq(page), '重试再现 write:0').toEqual(['write:0', 'write:0']);
  await page.evaluate(() => { window.__upd.failWrite = false; });
  await page.click('.btn-update-retry');
  await expect(banner).toHaveCount(0); // 放行 → write → install（修复闭环）
  expect(await seq(page)).toEqual(['write:0', 'write:0', 'write:0', 'install']);
});

test('probe 失败态：canInstall throw → 独立文案（不含网络文案）双钮；[重试] 全链重走 → 放行走通（AC-6）', async ({ page }) => {
  await routeManifest(page);
  await routeApkOk(page);
  await page.goto('/');
  await driveFailure(page, { failProbe: true });
  const banner = page.locator('#update-banner');
  await page.click('.btn-update-now');
  await expect(banner.locator('.update-main')).toHaveText('安装权限检测失败，请重试'); // 主行字面（AC-6）
  expect(await banner.innerText(), '横幅不含网络文案').not.toContain('更新下载失败，请检查网络');
  await expect(banner.locator('.btn-update-retry')).toBeVisible();
  await expect(banner.locator('.btn-update-close')).toBeVisible();
  expect(await banner.locator('.btn-update-grant').count(), '不入授权态').toBe(0);
  await page.click('.btn-update-retry'); // 桩仍 throw → 全链重走（重下后重做探测）
  await expect(banner.locator('.update-main')).toHaveText('安装权限检测失败，请重试'); // 回本态不落 failed
  expect(await seq(page), '全链重走再现 write:0').toEqual(['write:0', 'write:0']);
  await page.evaluate(() => { window.__upd.failProbe = false; });
  await page.click('.btn-update-retry');
  await expect(banner).toHaveCount(0); // 放行 → write → install（修复闭环）
  expect(await seq(page)).toEqual(['write:0', 'write:0', 'write:0', 'install']);
});

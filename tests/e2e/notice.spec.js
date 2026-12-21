import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

/**
 * 公告栏 e2e（B14 AC-4 · 设计 §6）：4 用例——
 * 1 常驻开合 + 跨页（hashchange）收起 · 2 内容字面与 href 逐字（版本 Node 侧读 package.json 兼验同步）·
 * 3 重看链（不重置首进判定）· 4 411dp 窄视口（T-NAV 机验面）。
 */
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

test('常驻开合：入口任意页可开合；面板开着切页（hashchange）自动收起、入口仍可见', async ({ page }) => {
  await page.goto('/#/settings');
  const btn = page.locator('#btn-notice');
  const panel = page.locator('#notice-panel');
  await expect(btn).toBeVisible();
  await expect(panel).toBeHidden();
  await btn.click();
  await expect(panel).toBeVisible();
  await expect(btn).toHaveAttribute('aria-expanded', 'true');
  await btn.click();
  await expect(panel).toBeHidden();
  await expect(btn).toHaveAttribute('aria-expanded', 'false');

  // 面板开着切图库页 → hashchange 收起（hidden + aria-expanded 归位），入口常驻可见
  await btn.click();
  await expect(panel).toBeVisible();
  await page.click('a[href="#/gallery"]');
  await expect(panel).toBeHidden();
  await expect(btn).toHaveAttribute('aria-expanded', 'false');
  await expect(btn).toBeVisible();

  // 收起后可复开（开关面 = 入口钮唯一）
  await btn.click();
  await expect(panel).toBeVisible();
});

test('内容字面与 href 逐字：重看引导 + 新版本/反馈（GitHub Issues），版本 ≡ package.json', async ({ page }) => {
  await page.goto('/#/settings');
  await page.click('#btn-notice');
  const panel = page.locator('#notice-panel');
  await expect(panel).toContainText('重看新手引导');
  await expect(panel).toContainText('新版本');
  await expect(panel).toContainText('反馈');
  await expect(page.locator('#notice-download')).toHaveCount(0);
  await expect(page.locator('#notice-site')).toHaveCount(0);
  // 版本行 = `当前 v` + package.json version（Node 侧读，兼验 AC-5.4 同步）
  await expect(page.locator('#notice-version')).toHaveText(`当前 v${pkg.version}`);
  const feedback = page.locator('#notice-feedback');
  await expect(feedback).toHaveAttribute('href', /https:\/\/github\.com\/.+\/issues$/);
  await expect(feedback).toHaveText('GitHub Issues');
  await expect(feedback).toHaveAttribute('target', '_blank');
  await expect(feedback).toHaveAttribute('rel', 'noopener noreferrer');
});

test('重看链：点重看先收面板 → 引导出 → 完成 → 键仍「1」→ reload 不出（重看不重置）', async ({ page }) => {
  await page.goto('/#/settings');
  await page.click('#btn-notice');
  await expect(page.locator('#notice-panel')).toBeVisible();
  await page.click('#btn-rerun-guide');
  await expect(page.locator('#notice-panel')).toBeHidden(); // 重看时面板先收起再开引导
  await expect(page.locator('#onboarding')).toBeVisible();
  for (let step = 0; step < 5; step++) await page.click('#btn-guide-next'); // B25：引导 5 步 → 6 步（B14 AC-4 面同步）
  await expect(page.locator('#btn-guide-next')).toHaveText('完成');
  await page.click('#btn-guide-next');
  await expect(page.locator('#onboarding')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('sv.onboarded'))).toBe('1');
  await page.reload();
  await expect(page.locator('#onboarding')).toHaveCount(0);
});

test('411dp 窄视口：nav 无横向溢出且公告入口可见（T-NAV 机验面）', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 823 });
  await page.goto('/#/settings');
  const noOverflow = await page.evaluate(() => {
    const nav = document.getElementById('nav');
    return nav.scrollWidth <= nav.clientWidth;
  });
  expect(noOverflow, 'nav 无横向溢出').toBe(true);
  await expect(page.locator('#btn-notice')).toBeVisible();
});

test('层级：面板打开时导航层抬升以盖过页面内容、关闭后还原（B16 走查缺陷回归锚② · 2026-10-08）', async ({ page }) => {
  await page.goto('/#/settings');
  const navZ = () => page.evaluate(() => getComputedStyle(document.getElementById('nav')).zIndex);

  expect(await navZ(), '初始 = CSS 基线 10').toBe('10');
  await page.click('#btn-notice');
  expect(await navZ(), '面板开 → 导航层抬升（> 问号钮 z70）').toBe('90');
  await page.click('#btn-notice');
  expect(await navZ(), '面板关 → 还原基线').toBe('10');
});

test('互斥：公告面板与帮助气泡不同时在场（B16 走查缺陷回归锚 · 2026-10-08）', async ({ page }) => {
  await page.goto('/#/settings');
  const panel = page.locator('#notice-panel');
  const bubble = page.locator('#help-vision');
  const helpBtn = page.locator('#btn-help-vision');

  // 面板开 → 点设置页问号 → 面板自动收起、气泡开
  await page.click('#btn-notice');
  await expect(panel).toBeVisible();
  await page.click('#btn-help-vision');
  await expect(panel, '气泡打开时公告面板应收起').toBeHidden();
  await expect(bubble).toBeVisible();

  // 气泡开着 → 点公告 → 气泡自动收起、面板开
  await page.click('#btn-notice');
  await expect(bubble, '面板打开时气泡应收起').toBeHidden();
  await expect(helpBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeVisible();
});

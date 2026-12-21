import { test, expect } from '@playwright/test';

/**
 * 新手引导 e2e（B14 AC-3 · B25 AC-6/AC-8 · 设计 §6）：4 用例，文件级空态覆盖 config 播种（D9）——
 * 1 首进 6 步字面与关键词 + 完成置键 + B4 权限请求计数 · 2 二进不出（用例自备前置）·
 * 3 清存储复现（判据 3 字面）· 4 跳过路径置键 + B4 跳过路同款计数。
 * Playwright 每用例独立 context，键不跨用例延续——用例 2/3/4 前置各自备齐。
 */
test.use({ storageState: { cookies: [], origins: [] } });

/** 走完 6 步至第 6 步（5 次「下一步」） */
async function toLastStep(page) {
  for (let step = 0; step < 5; step++) await page.click('#btn-guide-next');
  await expect(page.locator('#guide-step-count')).toHaveText('第 6/6 步');
}

/** B4 判据⑥计数钩：须先于首航注册（每文档加载重置为 0） */
function armAccessCounter(page) {
  return page.addInitScript(() => { globalThis.__FIXTURE_ACCESS_CALLS = 0; });
}

test('首进：#onboarding 出现，6 步字面与关键词，完成置键；B4 引导期间零权限请求 → 关闭后补扫', async ({ page }) => {
  await armAccessCounter(page);
  await page.goto('/');
  const overlay = page.locator('#onboarding');
  await expect(overlay).toBeVisible();

  await expect(page.locator('#guide-step-count')).toHaveText('第 1/6 步');
  await expect(page.locator('#guide-title')).toHaveText('导入表情包');
  await expect(page.locator('#guide-text')).toContainText('选择图片');
  await expect(page.locator('#btn-guide-prev')).toBeHidden();
  expect(await page.evaluate(() => globalThis.__FIXTURE_ACCESS_CALLS), '引导在场零权限请求').toBe(0);

  await page.click('#btn-guide-next');
  await expect(page.locator('#guide-step-count')).toHaveText('第 2/6 步');
  await expect(page.locator('#guide-title')).toHaveText('配 Key 与费用');
  await expect(page.locator('#guide-text')).toContainText('按量计费');
  await expect(page.locator('#guide-text')).toContainText('100 张不到一块钱');

  await page.click('#btn-guide-next');
  await expect(page.locator('#guide-step-count')).toHaveText('第 3/6 步');
  await expect(page.locator('#guide-title')).toHaveText('自动标注');
  await expect(page.locator('#guide-text')).toContainText('一键重试');

  await page.click('#btn-guide-next');
  await expect(page.locator('#guide-step-count')).toHaveText('第 4/6 步');
  await expect(page.locator('#guide-title')).toHaveText('搜索');
  await expect(page.locator('#guide-text')).toContainText('离线');

  await page.click('#btn-guide-next');
  await expect(page.locator('#guide-step-count')).toHaveText('第 5/6 步');
  await expect(page.locator('#guide-title')).toHaveText('发送');
  await expect(page.locator('#guide-text')).toContainText('长按粘贴');

  await page.click('#btn-guide-next');
  await expect(page.locator('#guide-step-count')).toHaveText('第 6/6 步');
  await expect(page.locator('#guide-title')).toHaveText('重看与公告');
  await expect(page.locator('#guide-text')).toContainText('公告');
  await expect(page.locator('#btn-guide-next')).toHaveText('完成');
  await page.click('#btn-guide-next');
  await expect(overlay).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('sv.onboarded'))).toBe('1');
  // 判据⑥：权限框落在解释之后——关闭引导后补扫才请求权限
  await expect.poll(() => page.evaluate(() => globalThis.__FIXTURE_ACCESS_CALLS)).toBeGreaterThanOrEqual(1);
});

test('二进不出（本用例自备前置：完成置键 → reload 不再出）', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#onboarding')).toBeVisible();
  await toLastStep(page);
  await page.click('#btn-guide-next'); // 第 6 步「完成」→ 置键
  await expect(page.locator('#onboarding')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#onboarding')).toHaveCount(0);
});

test('清存储复现（本用例自备前置：跳过置键 → clear → reload 引导再现）', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#onboarding')).toBeVisible();
  await page.click('#btn-guide-skip');
  await expect(page.locator('#onboarding')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('sv.onboarded'))).toBe('1');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('#onboarding')).toBeVisible();
});

test('跳过路径：首进第 1 步点跳过 → 置键 → 补扫计数 ≥1 → reload 不出', async ({ page }) => {
  await armAccessCounter(page);
  await page.goto('/');
  await page.click('#btn-guide-skip');
  await expect(page.locator('#onboarding')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('sv.onboarded'))).toBe('1');
  await expect.poll(() => page.evaluate(() => globalThis.__FIXTURE_ACCESS_CALLS)).toBeGreaterThanOrEqual(1);
  await page.reload();
  await expect(page.locator('#onboarding')).toHaveCount(0);
});

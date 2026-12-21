import { test, expect } from '@playwright/test';

test('首页加载：落地即搜索（h1=搜索 + #search-input 可见）', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Sticker Vault/);
  await expect(page.locator('h1')).toHaveText('搜索');
  // 落地页随迁（REQ 5.2，B5 1.6/D9）：12 卡启动扫描断言已由 gallery.spec 用例 1 独立覆盖
  await expect(page.locator('#search-input')).toBeVisible();
});

test('导航可切换四个页面', async ({ page }) => {
  await page.goto('/');
  const cases = [
    ['#/annotate', '标注'],
    ['#/settings', '设置'],
    ['#/import', '导入'],
    ['#/gallery', '图库'],
  ];
  for (const [hash, title] of cases) {
    await page.click(`a[href="${hash}"]`);
    await expect(page.locator('h1')).toHaveText(title);
  }
});

test('快速连续切页：终态 = 最后目标页（并发 render 守卫 · 台账 #27 回归锚）', async ({ page }) => {
  await page.goto('/#/settings');
  // 5ms 间隔连切——render 未完成即被下一次打断（首次动态 import 有真实窗口）
  await page.evaluate(async () => {
    for (const h of ['#/gallery', '#/annotate', '#/settings', '#/detail/zzz-not-exist']) {
      location.hash = h;
      await new Promise((r) => setTimeout(r, 5));
    }
  });
  await page.waitForTimeout(1200);
  // 终态必须是最后目标（detail 查无态），而非中间某页——守卫前此断言可偶发红
  await expect(page.locator('.empty')).toContainText('这张图已不在图库');
});


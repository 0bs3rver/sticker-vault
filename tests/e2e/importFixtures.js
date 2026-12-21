import { expect } from '@playwright/test';

/**
 * B18 e2e 前置单点（设计 docs/design/v1-privacy-boundary-design.md §4.2 · D9）：
 * 导入页真实勾选全部相册 → 点「立即扫描」→ 等登记状态行落定。
 *
 * 缺省不勾（import.js ?? false）之后，凡需要「相册开放 + 图片已登记」的用例都先调它——
 * 走真实用户首勾路径（change → putAlbums 写穿 → 手动扫描登记），零产品码旁路钩。
 * 落在页面上时停在 #/import；后续保存 Vision 配置前无配置 → 启动 kick 被预检挡下，不会提前开标。
 *
 * @param {import('@playwright/test').Page} page
 */
export async function openAlbums(page) {
  await page.goto('/#/import');
  const boxes = page.locator('.album-open');
  await expect(boxes.first()).toBeVisible(); // 首渲落定（count() 不自等待：boot 扫+动态 import 是异步链）
  const n = await boxes.count();
  expect(n, 'fixture 相册清单须渲染出勾选行').toBeGreaterThan(0);
  for (let i = 0; i < n; i += 1) await boxes.nth(i).check();
  await page.click('#btn-scan');
  // 首扫 = 「首次全量登记 N 张」；已有行重扫 = 「扫描完成…」——两者都登记落定
  await expect(page.locator('#scan-status')).toHaveText(/(首次全量登记|扫描完成)/);
}

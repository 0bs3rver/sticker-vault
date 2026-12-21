import { test, expect } from '@playwright/test';
import { rec, seed } from './detailFixtures.js';
import { openAlbums } from './importFixtures.js';

/**
 * 搜索页提示链 e2e（B25 设计 §3.3 · AC-3）：三态 = 0 图未配（链 1）/ 有图未配（链 2）/ 查无结果零回归（链 4）。
 * 新用例独立文件承载（既有 search.spec.js 逼近 300 行档位；拆分先例 = B13 D9 同款口径）。
 */

test('链 1：0 图 + 未配 → .hint 含「还没有表情包」与核心句，动作为去「导入」页', async ({ page }) => {
  await page.goto('/');
  const hint = page.locator('.hint');
  await expect(hint).toContainText('还没有表情包');
  await expect(hint).toContainText('还没配好大模型 API Key');
  await expect(page.locator('#search-guide-action')).toBeVisible();
  await expect(page.locator('#search-guide-link')).toHaveText('去「导入」页');
  await expect(page.locator('#search-guide-link')).toHaveAttribute('href', '#/import');
});

test('链 2：已登记未标注 + 未配 → .hint 含「已登记 12 张」与核心句，动作为去「设置」页', async ({ page }) => {
  await openAlbums(page); // 双箱勾选 + 扫描 → 12 张 pending 登记，零配置
  await page.goto('/');
  const hint = page.locator('.hint');
  await expect(hint).toContainText('已登记 12 张');
  await expect(hint).toContainText('还没配好大模型 API Key');
  await expect(page.locator('#search-guide-link')).toHaveText('去「设置」页');
  await expect(page.locator('#search-guide-link')).toHaveAttribute('href', '#/settings');
});

test('链 4 / 链 5：有标注的图查无结果 → 既有字面；清空 → 空查询字面且无动作入口', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]); // done 图 → 前链不命中
  await page.fill('#search-input', 'zzz不存在');
  await expect(page.locator('.empty')).toContainText('没搜到「zzz不存在」');
  await expect(page.locator('.empty')).toContainText('换个短词试试');
  await page.fill('#search-input', '');
  await expect(page.locator('.hint')).toContainText('输入关键词开始搜索');
  await expect(page.locator('#search-guide-action')).toBeHidden();
});

// ———— B32 权限状态感知（#40 · denied 落地搜索页即见提示）————

test('B32 AC-1：denied 落地搜索页零点击即见权限句 + 入口跳导入页', async ({ page }) => {
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'denied', sdkInt: 34 }; });
  await page.goto('/');
  await expect(page.locator('section.view h1')).toHaveText('搜索'); // 零切页：仍停在恒落地页
  await expect(page.locator('.hint')).toContainText('相册权限被拒绝');
  await expect(page.locator('#search-guide-action')).toBeVisible();
  await expect(page.locator('#search-guide-link')).toHaveText('去「导入」页');
  await expect(page.locator('#search-guide-link')).toHaveAttribute('href', '#/import');
});

test('B32 AC-2：full / partial 落地搜索页零新增 DOM（.hint 不含「权限」+ section.view 子节点序列恒定）', async ({ page }) => {
  const seqOf = () => page.evaluate(() => [...document.querySelector('section.view').children]
    .map((el) => (el.id ? `#${el.id}` : el.className ? `.${String(el.className).split(/\s+/)[0]}` : el.tagName.toLowerCase())));
  const FULL = ['h1', '.search-bar', '#search-count', '.hint', '.empty', '#search-guide-action', '#search-results'];
  const assertNoPermissionDom = async () => {
    await expect(page.locator('.hint')).toBeVisible(); // 首渲落定（有提示内容）
    await expect(page.locator('.hint')).not.toContainText('权限');
    expect(await seqOf()).toEqual(FULL); // section.view 直接子节点序列恒 7 项（未新增元素）
    for (const sel of ['.hint', '.empty', '#search-guide-action', '#search-results']) await expect(page.locator(sel)).toHaveCount(1);
  };
  await page.goto('/'); // 缺省（恒 full）
  await assertNoPermissionDom();
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'partial', sdkInt: 34 }; });
  await page.reload();
  await assertNoPermissionDom();
});

test('B32 AC-1b：denied + 有图（无条件面）→ 权限链仍命中，含可用性说明', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]); // open 相册 done 图 ⇒ stickerCount > 0
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'denied', sdkInt: 34 }; });
  await page.reload();
  const hint = page.locator('.hint');
  await expect(hint).toContainText('相册权限被拒绝');
  await expect(hint).toContainText('只能搜已登记的内容');
  await expect(hint).toContainText('原图也读不到');
  await expect(page.locator('#search-guide-link')).toHaveText('去「导入」页');
  await expect(page.locator('#search-guide-link')).toHaveAttribute('href', '#/import');
});

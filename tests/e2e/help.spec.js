import { test, expect } from '@playwright/test';
import { rec, seed } from './detailFixtures.js';

/**
 * 就地帮助 e2e（B14 AC-1 / AC-2 · 设计 §6）：4 用例——
 * 1 开关循环（7 问号全量开-非空-关-复开）· 2 设置三字段关键词（§9 表一字面）·
 * 3 不聚焦（D2 结构判据）· 4 四页形态计数 + 详情查无态零问号。
 * 7 锚 = vision（设置模块级）· annotate · import · detail-tags/detail-description/detail-ocr/detail-hint（B76 备注框）。
 */

/** [路径, 该页问号锚列表]（合计 1+1+1+4 = 7 · B16 pen批3 设置三字段上收单问号 · B76 详情页加备注问号） */
const PAGES = [
  ['/#/settings', ['vision']],
  ['/#/annotate', ['annotate']],
  ['/#/import', ['import']],
  ['/#/detail/m:1', ['detail-tags', 'detail-description', 'detail-ocr', 'detail-hint']],
];

test('开关循环：7 问号逐一点开-正文非空-关-再开可见', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  let total = 0;
  for (const [path, anchors] of PAGES) {
    await page.goto(path);
    for (const anchor of anchors) {
      const btn = page.locator(`#btn-help-${anchor}`);
      const body = page.locator(`#help-${anchor}`);
      await expect(btn).toHaveCount(1);
      await btn.click();
      await expect(body).toBeVisible();
      expect((await body.textContent()).trim(), `#${anchor} 正文非空`).not.toBe('');
      await btn.click();
      await expect(body).toBeHidden();
      await btn.click();
      await expect(body).toBeVisible();
      total += 1;
    }
  }
  expect(total).toBe(7);
});

test('设置页模块关键词（设计 §9 表一字面断言词 · 合并单条）', async ({ page }) => {
  await page.goto('/#/settings');
  const rows = [
    ['vision', ['http', 'https://api.deepseek.com', 'sk-', '手机', '不上传', '区分大小写', '列表', '文档', 'deepseek-flash']],
  ];
  for (const [anchor, words] of rows) {
    const body = page.locator(`#help-${anchor}`);
    await expect(body).toBeHidden();
    await page.click(`#btn-help-${anchor}`);
    await expect(body).toBeVisible();
    const text = (await body.textContent()) ?? '';
    for (const word of words) {
      expect(text, `#help-${anchor} 含「${word}」`).toContain(word);
    }
  }
});

test('不聚焦：点问号不聚焦对应输入（D2 div 容器结构判据）', async ({ page }) => {
  await page.goto('/#/settings');
  for (const anchor of ['vision']) {
    await page.click(`#btn-help-${anchor}`);
    const focused = await page.evaluate(() => document.activeElement?.id ?? '');
    expect(focused, `#btn-help-${anchor} 点击不得聚焦 #${anchor}`).not.toBe(anchor);
    await page.click(`#btn-help-${anchor}`);
  }
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  await page.goto('/#/detail/m:1');
  for (const anchor of ['detail-tags', 'detail-description']) {
    await page.click(`#btn-help-${anchor}`);
    const focused = await page.evaluate(() => document.activeElement?.id ?? '');
    expect(focused, `#btn-help-${anchor} 点击不得聚焦 #${anchor}`).not.toBe(anchor);
  }
});

test('形态计数：四页 .view-desc 恰 1 非空、.help-btn 计数 1/1/1/4 = 7；详情查无态零问号', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  let total = 0;
  for (const [path, anchors] of PAGES) {
    await page.goto(path);
    const desc = page.locator('.view-desc');
    await expect(desc).toHaveCount(1, `${path} 直标恰 1`);
    expect((await desc.textContent()).trim(), `${path} 直标非空`).not.toBe('');
    await expect(page.locator('.help-btn')).toHaveCount(anchors.length, `${path} 问号计数`);
    total += anchors.length;
  }
  expect(total).toBe(7);
  // AC-2 查无态分支：零 .help-btn、.empty 文案零改（detail.spec 同跑全绿）
  await page.goto('/#/detail/不存在');
  await expect(page.locator('.help-btn')).toHaveCount(0);
  await expect(page.locator('.empty')).toHaveText('这张图已不在图库');
});

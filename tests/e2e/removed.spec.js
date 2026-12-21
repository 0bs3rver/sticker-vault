import { test, expect } from '@playwright/test';
import { readDb } from './detailFixtures.js';
import { openAlbums } from './importFixtures.js';

/**
 * B28 移除可恢复 e2e（设计档 §5 AC-3/AC-5/AC-6/AC-8/AC-11 · 全为用户可见业务场景）：
 * 入口计数 → 列表 → 恢复（四件套复原 + 标注计数零新增）· 放弃恢复 · 图库撤销（原位回插）·
 * 关闭相册期间恢复 · 旧墓碑「重新导入」。夹具 = 12 条 fixture 媒体（id `m:10001…m:10012`）。
 */

/** 图库移除一张（接受原生 confirm） */
async function removeViaGallery(page, id) {
  await page.goto('/#/gallery');
  await page.locator(`.card[data-id="${id}"] .btn-detail`).click();   // B70：移除入口在详情页
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#btn-remove').click();
}

test('入口与列表：移除 1 张 → 导入页入口计数 1 → 已移除页行含名称与三链', async ({ page }) => {
  await openAlbums(page);
  await removeViaGallery(page, 'm:10012');
  await expect(page.locator('.card')).toHaveCount(11);

  await page.goto('/#/import');
  const link = page.locator('#link-removed');
  await expect(link).toHaveText('已移除的图（1）');
  await link.click();
  await expect(page).toHaveURL(/#\/removed$/);
  await expect(page.locator('h1')).toHaveText('已移除的图');

  const row = page.locator('.removed-row[data-id="m:10012"]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('鼓掌_002.gif');
  await expect(row.locator('.btn-restore')).toHaveCount(1);
  await expect(row.locator('.btn-drop')).toHaveCount(1);
  await expect(page.locator('#removed-summary'))
    .toHaveText('共 1 张被移除 · 其中 1 张可找回（最多保留最近 50 张的快照）');
  await expect(page.locator('#removed-hint')).toContainText('被移除的图永远不会自动导入回来');
});

test('恢复：归档快照逐字段复原 + 标注进度零新增（AC-3/AC-8）', async ({ page }) => {
  await openAlbums(page);
  await page.evaluate(async () => {
    const { getStorage } = await import('/services/storage.js');
    const storage = getStorage();
    const rec = (await storage.getAllStickers()).find((s) => s.id === 'm:10012');
    await storage.putSticker({ ...rec, tags: ['鼓掌'], description: '描述', ocr: 'OCR 文本', annotationRev: 2, status: 'done' });
  });
  await page.reload();
  const before = await readDb(page, 'm:10012');
  expect(before.tags).toEqual(['鼓掌']);

  await page.goto('/#/annotate');
  // 水合等待（台账 #135 的「单条抖动」实测根因）：`#annotate-progress` 初值是占位 `0/0`，
  // 而本 fixture 至少有一张 done（`:47` 把 m:10012 置 done）⇒ 水合后真值不可能是 0/0。
  // 不等到真值就取快照，会在整机并发负载下读到水合前态，造成「进度零新增」假红。
  await page.waitForFunction(() => document.querySelector('#annotate-progress')?.textContent?.trim() !== '0/0');
  const progressBefore = await page.locator('#annotate-progress').textContent();
  const statusBefore = await page.locator('#annotate-status').textContent();

  await removeViaGallery(page, 'm:10012');
  await expect(page.locator('.card')).toHaveCount(11);

  await page.goto('/#/removed');
  await page.locator('.removed-row[data-id="m:10012"] .btn-restore').click();
  await expect(page.locator('#removed-status')).toHaveText('已恢复：鼓掌_002.gif');
  await expect(page.locator('.empty')).toHaveText('没有已移除的图。');

  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);
  await expect(page.locator('.card[data-id="m:10012"]')).toHaveCount(1);
  expect(await readDb(page, 'm:10012')).toEqual(before); // 四件套（tags/description/ocr/annotationRev）与移除前一致

  await page.goto('/#/annotate');
  expect(await page.locator('#annotate-progress').textContent()).toBe(progressBefore);
  expect(await page.locator('#annotate-status').textContent()).toBe(statusBefore);
});

test('彻底放弃恢复：confirm 逐字 → 结果行 → 刷新不复活 → 行转「已放弃恢复」（AC-5）', async ({ page }) => {
  await openAlbums(page);
  await removeViaGallery(page, 'm:10012');
  await expect(page.locator('.card')).toHaveCount(11);

  await page.goto('/#/removed');
  let asked = '';
  page.once('dialog', (dialog) => { asked = dialog.message(); dialog.accept(); });
  await page.locator('.removed-row[data-id="m:10012"] .btn-drop').click();
  expect(asked).toBe('放弃这张的找回副本？这张图仍不会自动导入；只是不再保留可恢复的副本（含已标注的内容）。');
  await expect(page.locator('#removed-status')).toContainText('这张仍不会自动导入');

  const row = page.locator('.removed-row[data-id="m:10012"]');
  await expect(row).toContainText('图片 10012');
  await expect(row).toContainText('已放弃恢复（这张仍不会自动导入）');
  await expect(row.locator('.btn-reimport')).toHaveCount(1);
  await expect(row.locator('.btn-restore')).toHaveCount(0);

  await page.reload();
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(11, { timeout: 10000 }); // 墓碑保留 ⇒ 不复活
  await page.goto('/#/removed');
  await expect(page.locator('.removed-row[data-id="m:10012"]')).toContainText('已放弃恢复（这张仍不会自动导入）');
});

test('图库撤销：移除 → 提示块「撤销」→ 卡片按排序位原位回插（AC-11）', async ({ page }) => {
  await openAlbums(page);
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);
  const before = await page.locator('.card img[data-media-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.mediaId));

  await removeViaGallery(page, 'm:10012');
  await expect(page.locator('.card')).toHaveCount(11);
  const notice = page.locator('#remove-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('已从 app 移除：鼓掌_002.gif');
  await expect(page.locator('#btn-undo-remove')).toHaveCount(1);

  await page.locator('#btn-undo-remove').click();
  await expect(page.locator('.card')).toHaveCount(12);
  await expect(notice).toContainText('已恢复：鼓掌_002.gif');
  await expect(page.locator('#remove-notice button')).toHaveCount(0, '撤销后按钮退场');

  const after = await page.locator('.card img[data-media-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.mediaId));
  expect(after).toEqual(before); // 排序位原位（dateAdded 降序序列与移除前一致）
  const removed = await page.evaluate(async () => {
    const { getStorage } = await import('/services/storage.js');
    return (await getStorage().getMeta('removed')) ?? [];
  });
  expect(removed).toEqual([]);
});

test('关闭相册期间恢复：结果行提示未勾选 → 卡不出现 → 重勾刷新后可见（AC-6）', async ({ page }) => {
  await openAlbums(page); // 双箱勾选 + 12 卡（m:10012 ∈ 相册 1002）
  await removeViaGallery(page, 'm:10012');
  await expect(page.locator('.card')).toHaveCount(11);

  await page.goto('/#/import');
  await page.locator('.album-open[data-album-id="1002"]').uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存');

  await page.goto('/#/removed');
  await page.locator('.removed-row[data-id="m:10012"] .btn-restore').click();
  await expect(page.locator('#removed-status')).toContainText('所在相册当前未勾选');

  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(10, { timeout: 10000 }); // 该相册未勾选 ⇒ 不可见

  await page.goto('/#/import');
  await page.locator('.album-open[data-album-id="1002"]').check();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存'); // 等写穿落库再刷新（否则 reload 先于 putAlbums 提交）
  await page.reload();
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12, { timeout: 10000 }); // 重勾 + 刷新 ⇒ 恢复可见
});

test('旧墓碑（无快照）：行说明 + 放弃恢复 confirm（№7b）+ 重新导入 → 结果行含「重新标注」（AC-8/AC-5）', async ({ page }) => {
  await page.goto('/#/import');
  await page.waitForFunction(async () => {
    const { getStorage } = await import('/services/storage.js');
    return getStorage() !== null;
  });
  await page.evaluate(async () => {
    const { getStorage } = await import('/services/storage.js');
    const storage = getStorage();
    await storage.putMeta('removed', ['m:10012']); // 早于本版本的移除记录：只有墓碑、无快照
    await storage.delSticker('m:10012'); // 且本机无这条记录（不受启动扫描先后影响）
  });
  await page.reload();

  await page.goto('/#/import');
  await expect(page.locator('#link-removed')).toHaveText('已移除的图（1）');
  await page.goto('/#/removed');
  const row = page.locator('.removed-row[data-id="m:10012"]');
  await expect(row).toContainText('图片 10012');
  await expect(row).toContainText('较早的移除记录（没有可恢复的副本）');
  await expect(row.locator('.btn-reimport')).toHaveCount(1);

  // 无快照行点「彻底放弃恢复」：confirm = §2.4 №7b（无副本可删）；dismiss ⇒ 放弃未发生、行态不变
  let dropAsked = '';
  page.once('dialog', (dialog) => { dropAsked = dialog.message(); dialog.dismiss(); });
  await row.locator('.btn-drop').click();
  expect(dropAsked).toBe('此条没有可找回的原图（没有可放弃的副本）；放弃后这张图仍不会自动导入，本行保留为移除记录。');
  await expect(row).toContainText('较早的移除记录（没有可恢复的副本）');

  await row.locator('.btn-reimport').click();
  await expect(page.locator('#removed-status')).toContainText('重新标注');
  await expect(page.locator('.empty')).toHaveText('没有已移除的图。');
});

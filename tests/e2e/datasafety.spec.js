import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { rec, seed, readDb } from './detailFixtures.js';

/**
 * 数据安全 e2e（AC-1..AC-4 · 全为用户可见业务场景）：
 * 告知面（AC-1 · 四区顺序）· 固定入口（AC-2 · GitHub Issues）· 清空与二次确认（AC-3）· 导出/导入往返复原（AC-4）+
 * §6 用例表的「清空前导出」「导入失败文案」。
 * 夹具 = detailFixtures 的 rec/seed/readDb（同 search/detail 面）。
 * B35 追加：清空 × 在途标注 run（变更后零复活）——会话闸门 `admitItem` 挂起把变更送进「已取件、:59 占位写尚未落」
 * 窗口 + kick 返回的 run promise 作收尾信号 + 条件轮询；零固定墙钟、不以 `annotation.state === 'idle'` 作收尾条件。
 */
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

/** 库中 sticker 行数（直读 IndexedDB） */
function countStickers(page) {
  return page.evaluate(async () => {
    const { getStorage } = await import('/services/storage.js');
    return (await getStorage().getAllStickers()).length;
  });
}

/** 精确库态：先 seed（开相册 + 落行），再删掉 boot 扫描登记的 fixture 行（只留给定 ids——本批断言需全库确定） */
async function seedExact(page, records) {
  await seed(page, records);
  await page.evaluate(async (ids) => {
    const { getStorage } = await import('/services/storage.js');
    const { store } = await import('/main.js');
    const st = getStorage();
    for (const row of await st.getAllStickers()) if (!ids.includes(row.id)) await st.delSticker(row.id);
    store.setState({ stickers: await st.getAllStickers() });
  }, records.map((r) => r.id));
}

test('告知面：设置页与公告面板渲染同一常量、文本非空且两处逐字相等（AC-1）', async ({ page }) => {
  await page.goto('/#/settings');
  const settingsNotice = page.locator('#settings-data-safety');
  await expect(settingsNotice).toBeVisible();
  const settingsText = (await settingsNotice.textContent()).trim();
  expect(settingsText, '告知文本非空').not.toBe('');
  expect(settingsText).toContain('卸载');
  expect(settingsText).toContain('标注');
  // 四区顺序（AC-1）：Vision 视觉模型 → 数据安全 → 问题反馈 → 关于与支持（.form-group 自上而下）
  const groups = page.locator('#app .view > .form-group');
  await expect(groups).toHaveCount(4, '四区');
  await expect(groups.nth(0).locator('h2')).toHaveText('Vision 视觉模型');
  await expect(groups.nth(1)).toHaveId('data-safety-group');
  await expect(groups.nth(1).locator('h2')).toHaveText('数据安全');
  await expect(groups.nth(2)).toHaveId('feedback-group');
  await expect(groups.nth(2).locator('h2')).toHaveText('问题反馈');
  await expect(groups.nth(3)).toHaveId('about-group');
  await expect(groups.nth(3).locator('h2')).toHaveText('关于与支持');
  await expect(page.locator('#icp-group')).toHaveCount(0);
  await expect(page.locator('#settings-email')).toHaveCount(0);
  await expect(page.locator('#settings-site')).toHaveCount(0);
  // Vision 区尾界：#conn-status 的 DOM 序位须先于 #data-safety-group
  const seq = page.locator('#app .view > #conn-status, #app .view > #data-safety-group');
  await expect(seq.nth(0)).toHaveId('conn-status');
  await expect(seq.nth(1)).toHaveId('data-safety-group');

  await page.click('#btn-notice');
  const panelNotice = page.locator('#notice-data-safety');
  await expect(panelNotice).toBeVisible();
  expect((await panelNotice.textContent()).trim(), '两处逐字相等（同一常量渲染）').toBe(settingsText);
});

test('B40 AC-11 告知文案与恢复机制一致：同机可恢复 · 换机不可（旧承诺句零残留）', async ({ page }) => {
  await page.goto('/#/settings');
  const notice = page.locator('#settings-data-safety');
  await expect(notice).toBeVisible();
  const text = (await notice.textContent()).trim();
  expect(text).toContain('同一台手机');
  expect(text).toContain('换一台手机则不能');
  expect(text, '旧承诺句零残留').not.toContain('换手机会丢掉');
});

test('固定入口：问题反馈指向 GitHub Issues，无邮箱/官网/备案入口（AC-2）', async ({ page }) => {
  await page.goto('/#/settings');
  const issues = page.locator('#settings-issues');
  await expect(issues).toHaveAttribute('href', /https:\/\/github\.com\/.+\/issues$/);
  await expect(issues).toHaveText('GitHub Issues');
  await expect(issues).toHaveAttribute('target', '_blank');
  await expect(issues).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.locator('#settings-version')).toHaveText(`当前 v${pkg.version}`);
  await expect(page.locator('#icp-group')).toHaveCount(0);
  await expect(page.locator('#settings-email')).toHaveCount(0);
  await expect(page.locator('#settings-site')).toHaveCount(0);

  await page.click('#btn-notice');
  const feedback = page.locator('#notice-feedback');
  await expect(feedback).toHaveAttribute('href', /https:\/\/github\.com\/.+\/issues$/);
  await expect(feedback).toHaveText('GitHub Issues');
  await expect(page.locator('#notice-download')).toHaveCount(0);
  await expect(page.locator('#notice-site')).toHaveCount(0);
});

test('清空入口与二次确认：取消零写入；确认清空标注、保留配置、墓碑类键零残留（AC-3）', async ({ page }) => {
  await page.route('**/chat/completions', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.goto('/#/settings');
  await seedExact(page, [
    rec('m:1', { status: 'done', annotationRev: 2, tags: ['x'] }),
    rec('m:2', { status: 'done', annotationRev: 1 }),
    rec('m:3', { status: 'done', annotationRev: 1 }),
  ]);
  await page.evaluate(async () => { // 墓碑类键（removed + 归档 / 无快照两族）
    const { getStorage } = await import('/services/storage.js');
    const st = getStorage();
    await st.putMeta('removed', ['m:9']);
    await st.putRemovedArchive('m:9', { id: 'm:9', removedAt: 1, record: null });
    await st.putRemovedNoSnapshot('m:8', { reason: 'dropped', at: 1 });
  });
  await page.fill('#vision-key', 'sk-keep-me');
  await page.click('#btn-save');
  await expect(page.locator('#conn-status')).toHaveText('已保存');
  expect(await countStickers(page)).toBe(3);

  // 二次确认面：取消 ⇒ 零写入
  await page.click('#btn-clear-data');
  await expect(page.locator('#clear-confirm')).toBeVisible();
  await expect(page.locator('#clear-confirm #btn-clear-export')).toHaveCount(1);
  await page.click('#btn-clear-cancel');
  await expect(page.locator('#clear-confirm')).toBeHidden();
  expect(await countStickers(page), '取消 ⇒ 零写入').toBe(3);

  // 再次进入并确认清空
  await page.click('#btn-clear-data');
  await page.click('#btn-clear-confirm');
  await expect(page.locator('#data-safety-status')).toHaveText('已清空本机标注数据（3 条）');
  expect(await countStickers(page)).toBe(0);
  await expect(page.locator('#clear-confirm')).toBeHidden();

  await page.goto('/#/gallery');
  await expect(page.locator('.empty')).toBeVisible();

  const leftover = await page.evaluate(async () => {
    const { getStorage, isRemovedMetaKey } = await import('/services/storage.js');
    const st = getStorage();
    const metaKeys = (await st.backend.getAll('meta')).map((r) => r.key);
    return { removed: await st.getMeta('removed'), tombstoneLike: metaKeys.filter((k) => k === 'removed' || isRemovedMetaKey(k)) };
  });
  expect(leftover.removed, 'meta.removed 为空').toBeNull();
  expect(leftover.tombstoneLike, '归档 / 无快照两族零残留').toEqual([]);

  await page.goto('/#/settings');
  await page.reload(); // 配置不随清空丢失（reload 后仍回显）
  await expect(page.locator('#vision-key')).toHaveValue('sk-keep-me');
});

test('清空 × 在途标注 run：确认清空后库内零复活（变更后旧 run 的回写一律不算数）', async ({ page }) => {
  const N = 6;
  const ENGINE_BODY = JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ tags: ['引擎值'], description: '引擎描述', ocr: '' }) } }],
  });
  await page.route('**/chat/completions', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: ENGINE_BODY }));
  await page.goto('/#/settings');
  await seedExact(page, Array.from({ length: N }, (_, i) => rec(`m:${i + 1}`, { status: 'pending', annotationRev: 0 })));
  // 配置面在起轮前写入：启动 kick（load 时）已被「无 vision 配置」预检挡下 ⇒ 起轮前本会话无在途 run
  await page.fill('#vision-baseurl', 'http://127.0.0.1:5173/api');
  await page.fill('#vision-key', 'sk-b35');
  await page.fill('#vision-model', 'deepseek-flash');
  await page.click('#btn-save');
  await expect(page.locator('#conn-status')).toHaveText('已保存');

  // 把变更送进「已取件、:59 占位写尚未落」窗口：包装会话闸门 admitItem（annotatePool.js 取件之后、processOne 之前）
  await page.evaluate(async () => {
    const { getSessionGate } = await import('/services/annotateGate.js');
    const gate = getSessionGate();
    const realAdmit = gate.admitItem;
    window.__heldAdmit = [];
    gate.admitItem = () => new Promise((res) => window.__heldAdmit.push(() => res(realAdmit())));
  });

  // 起 run 并捕获其 promise 作收尾信号（__runSettled 只由这一轮 run 落定置真）
  await page.evaluate(async () => {
    const { kickAnnotation } = await import('/services/annotate.js');
    const { store } = await import('/main.js');
    window.__runSettled = false;
    kickAnnotation({ store }).then(() => { window.__runSettled = true; });
  });
  await page.waitForFunction((n) => window.__heldAdmit.length === n, N);
  // fail-closed 前置：kick 若被重入锁空转（本会话已有在途 run）⇒ 捕获的 promise 立刻落定 ⇒ 本用例响亮失败
  expect(await page.evaluate(() => window.__runSettled), 'kick 必须真起了一轮 run（重入空转不许静默通过）').toBe(false);

  // 变更（真实 UI 流）
  await page.click('#btn-clear-data');
  await expect(page.locator('#clear-confirm')).toBeVisible();
  await page.click('#btn-clear-confirm');
  await expect(page.locator('#data-safety-status')).toHaveText(`已清空本机标注数据（${N} 条）`);

  // 释放 + 收尾（只用该 run 的收尾信号——清空链自己置的 annotation.state==='idle' 不作数）
  await page.evaluate(() => window.__heldAdmit.splice(0).forEach((r) => r()));
  await page.waitForFunction(() => window.__runSettled === true);

  expect(await countStickers(page), '清空后库内零行（在途回写不复活）').toBe(0);
  const counts = await page.evaluate(async () => {
    const { getStorage } = await import('/services/storage.js');
    const st = getStorage();
    return { running: (await st.queryByStatus('running')).length, done: (await st.queryByStatus('done')).length };
  });
  expect(counts.running, 'running 计数 0').toBe(0);
  expect(counts.done, 'done 计数 0').toBe(0);
});

test('往返复原：导出下载 → 清空 → 重登记 → 导入同一文件 ⇒ 逐字段复原且跳过 0 条（AC-4）', async ({ page }) => {
  await page.goto('/#/settings');
  await seedExact(page, [
    rec('m:1', { status: 'done', annotationRev: 2, tags: ['开心', '笑'], description: '第一条', ocr: '' }),
    rec('m:2', { status: 'done', annotationRev: 1, tags: ['鼓掌'], description: '第二条中文', ocr: '图上文字' }),
    rec('m:3', { status: 'done', annotationRev: 1, tags: ['无语'], description: '第三条', ocr: '' }),
  ]);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export-backup'),
  ]);
  expect(download.suggestedFilename()).toMatch(/^sticker-vault-backup-\d{8}-\d{6}\.json$/);
  const filePath = await download.path();
  const doc = JSON.parse(readFileSync(filePath, 'utf8'));
  expect(doc.format).toBe('sticker-vault.annotation-backup');
  expect(doc.counts.stickers).toBe(3);

  await page.click('#btn-clear-data'); // 清空（等价「卸载重装」）
  await page.click('#btn-clear-confirm');
  await expect(page.locator('#data-safety-status')).toHaveText('已清空本机标注数据（3 条）');
  expect(await countStickers(page)).toBe(0);

  await seed(page, [ // 重登记（启动扫描完成：同 id 的 pending 空壳行）
    rec('m:1', { status: 'pending', annotationRev: 0 }),
    rec('m:2', { status: 'pending', annotationRev: 0 }),
    rec('m:3', { status: 'pending', annotationRev: 0 }),
  ]);

  page.once('dialog', (dialog) => dialog.accept());
  await page.setInputFiles('#import-file', filePath);
  await expect(page.locator('#data-safety-status')).toContainText('已恢复 3 条');
  await expect(page.locator('#data-safety-status')).toContainText('跳过 0 条');

  const r1 = await readDb(page, 'm:1');
  expect(r1.tags).toEqual(['开心', '笑']);
  expect(r1.description).toBe('第一条');
  expect(r1.annotationRev).toBe(2);
  const r2 = await readDb(page, 'm:2');
  expect(r2.tags).toEqual(['鼓掌']);
  expect(r2.description).toBe('第二条中文');
  expect(r2.ocr).toBe('图上文字');
  expect(r2.annotationRev).toBe(1);
});

test('清空前导出：确认块点「先导出一份备份」触发导出且不自动清空（§6）', async ({ page }) => {
  await page.goto('/#/settings');
  await seedExact(page, [rec('m:1', { status: 'done', annotationRev: 1 })]);
  await page.click('#btn-clear-data');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-clear-export'),
  ]);
  expect(download.suggestedFilename()).toMatch(/^sticker-vault-backup-\d{8}-\d{6}\.json$/);
  await expect(page.locator('#data-safety-status')).toContainText('已导出 1 条标注');
  await expect(page.locator('#clear-confirm')).toBeVisible();
  expect(await countStickers(page), '不自动清空').toBe(1);
});

test('导入失败：非 JSON / 格式不符 ⇒ 结果行文案、零写入（§6 错误面）', async ({ page }) => {
  await page.goto('/#/settings');
  await seedExact(page, [rec('m:1', { status: 'done', annotationRev: 1 })]);
  const before = await countStickers(page);

  await page.setInputFiles('#import-file', { name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('abc') });
  await expect(page.locator('#data-safety-status')).toHaveText('导入失败：备份文件无法解析');

  await page.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"x"}') });
  await expect(page.locator('#data-safety-status')).toHaveText('导入失败：不是本应用的备份文件');

  expect(await countStickers(page), '零写入').toBe(before);
});

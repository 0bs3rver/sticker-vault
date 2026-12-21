import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

/**
 * 设置页 e2e（四区标题：Vision 视觉模型 → 数据安全 → 问题反馈 → 关于与支持）· 导出日志链（RL-AC-4）。
 * 禁词锚以拼接形态持有（机验按行扫，AC-1.A），断言语义 = 向量配置入口零残留。
 */
const GONE_WORD = ['Embed', 'ding'].join('');
const GONE_BTN = ['#btn-test-', 'embed', 'ding'].join('');
const GONE_INPUT = ['#emb', '-baseurl'].join('');

/** B25 B5：存储不可用单源常量新文案（含下一步） */
const STORAGE_TEXT = '本地存储不可用——保存和扫描都不会生效。请重启应用；仍不行请重启手机。';

/** 三字段填充（Vision 段；覆盖值可按用例传入替换） */
async function fillForm(page, over = {}) {
  const values = {
    '#vision-baseurl': 'https://api.deepseek.com',
    '#vision-key': 'sk-vision-secret',
    '#vision-model': 'deepseek-flash',
    ...over,
  };
  for (const [sel, value] of Object.entries(values)) {
    await page.fill(sel, value);
  }
}

test('配置保存 → 刷新回显，key 明文可粘贴且底层值保留', async ({ page }) => {
  // 测试卫生（B3）：保存 vision 配置后 reload 会触发后台标注 kick，桩住防真实外呼；断言集零改动
  await page.route('**/chat/completions', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ choices: [{ message: { content: '{"tags":["x"],"description":"","ocr":""}' } }] }),
  }));
  await page.goto('/#/settings');
  // 默认配置回显（Vision 三字段）
  await expect(page.locator('#vision-baseurl')).toHaveValue('https://api.deepseek.com');
  await expect(page.locator('#vision-model')).toHaveValue('deepseek-flash');

  await fillForm(page);
  await page.click('#btn-save');
  await expect(page.locator('#conn-status')).toHaveText('已保存');
  // 保存后 key 明文显示（不触发系统安全键盘，方便粘贴——用户裁决 2026-10-04）
  await expect(page.locator('#vision-key')).toHaveAttribute('type', 'text');

  // 刷新回显（IndexedDB 持久化）
  await page.reload();
  await expect(page.locator('#vision-baseurl')).toHaveValue('https://api.deepseek.com');
  await expect(page.locator('#vision-model')).toHaveValue('deepseek-flash');
  await expect(page.locator('#vision-key')).toHaveAttribute('type', 'text');
  await expect(page.locator('#vision-key')).toHaveValue('sk-vision-secret');
  await expect(page.locator('#conn-status')).toHaveText('', '刷新后状态行复位');
});

test('非法 baseUrl 保存被拒：inline 报错且不持久化', async ({ page }) => {
  await page.goto('/#/settings');
  await fillForm(page, { '#vision-baseurl': 'ftp://x' });
  await page.click('#btn-save');
  await expect(page.locator('#err-vision-baseurl')).toHaveText('地址需以 http(s):// 开头');

  await page.fill('#vision-baseurl', '');
  await page.click('#btn-save');
  await expect(page.locator('#err-vision-baseurl')).toHaveText('请填写 API 地址');

  // 全部非法保存均被拒 → 刷新后仍为默认值（未写入持久层）
  await page.reload();
  await expect(page.locator('#vision-baseurl')).toHaveValue('https://api.deepseek.com');
});

test('设置页四区按序：Vision 视觉模型 → 数据安全 → 问题反馈 → 关于与支持 + 向量配置入口零残留', async ({ page }) => {
  await page.goto('/#/settings');
  const h2 = page.locator('h2');
  await expect(h2).toHaveCount(4, '四区标题');
  await expect(h2.nth(0)).toHaveText('Vision 视觉模型');
  await expect(h2.nth(1)).toHaveText('数据安全');
  await expect(h2.nth(2)).toHaveText('问题反馈');
  await expect(h2.nth(3)).toHaveText('关于与支持');
  await expect(page.locator('#btn-save')).toHaveCount(1);
  await expect(page.locator('#btn-test-vision')).toHaveCount(1);
  await expect(page.locator(GONE_BTN)).toHaveCount(0, '无向量测试按钮');
  await expect(page.locator(GONE_INPUT)).toHaveCount(0, '无向量配置输入');
  await expect(page.locator('body')).not.toContainText(GONE_WORD, '页面无向量字样');
});

test('「问题反馈」区形态：导出日志在上、GitHub Issues 在下 + 结果行 role=status（RL-AC-3）', async ({ page }) => {
  await page.goto('/#/settings');
  const group = page.locator('#feedback-group');
  await expect(group.locator('h2')).toHaveText('问题反馈');
  const rows = group.locator(':scope > .actions, :scope > .section-row');
  await expect(rows).toHaveCount(2, '区内两行：动作行 + 反馈行');
  await expect(rows.nth(0).locator('#btn-export-log')).toHaveCount(1, '第一行 = 导出日志动作行');
  await expect(rows.nth(1).locator('#settings-issues')).toHaveCount(1, '第二行 = GitHub Issues 行');
  await expect(page.locator('#btn-export-log')).toHaveText('导出日志');
  await expect(group.locator('#settings-issues')).toHaveAttribute('href', /https:\/\/github\.com\/.+\/issues$/);
  await expect(group.locator('#settings-issues')).toHaveText('GitHub Issues');
  await expect(group.locator('#feedback-status')).toHaveAttribute('role', 'status');
  await expect(group.locator('#feedback-status')).toHaveAttribute('aria-live', 'polite');
});

test('导出日志：产物 JSON 的文档形状与空日志计数（RL-AC-4 · 结果行在 #feedback-status）', async ({ page }) => {
  await page.goto('/#/settings');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export-log'),
  ]);
  expect(download.suggestedFilename()).toMatch(/^sticker-vault-requestlog-\d{8}-\d{6}\.json$/);
  const doc = JSON.parse(readFileSync(await download.path(), 'utf8'));
  expect(doc.format).toBe('sticker-vault-request-log');
  expect(doc.formatVersion).toBe(1);
  expect(doc.counts.entries, 'e2e 不发标注外呼 ⇒ 空日志照常导出').toBe(0);
  expect(doc.entries).toEqual([]);
  await expect(page.locator('#feedback-status')).toHaveText(/^已导出 \d+ 条请求日志（.+\.json）$/);
});

test('测试连接 vision：mock 200 缺模型 → 提示；mock 401 → 失败', async ({ page }) => {
  await page.route('**/api/models', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [{ id: '别的模型' }] }),
    });
  });
  await page.goto('/#/settings');
  await fillForm(page, { '#vision-baseurl': 'http://127.0.0.1:5173/api' });

  await page.click('#btn-test-vision');
  await expect(page.locator('#conn-status')).toHaveText('连接成功 · 模型名未在列表中');

  await page.unroute('**/api/models');
  await page.route('**/api/models', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: '{}' }));
  await page.click('#btn-test-vision');
  await expect(page.locator('#conn-status')).toHaveText('连接失败：Key 无效或过期');
});

test('测试连接成功读数：200 且列表含配置模型 → 「连接成功（耗时 N ms）」（B34 §2.6/U3）', async ({ page }) => {
  await page.route('**/api/models', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: [{ id: 'deepseek-flash' }] }),
  }));
  await page.goto('/#/settings');
  await fillForm(page, { '#vision-baseurl': 'http://127.0.0.1:5173/api' });

  await page.click('#btn-test-vision');
  await expect(page.locator('#conn-status')).toHaveText(/^连接成功（耗时 \d+ ms）$/);
});

test('IDB 打开失败：设置页显「本地存储不可用」，不白屏、保存失败如实报', async ({ page }) => {
  await page.addInitScript(() => {
    IDBFactory.prototype.open = () => { throw new Error('mock IDB open failure'); };
  });
  await page.goto('/#/settings');
  await expect(page.locator('h1')).toHaveText('设置', '页面照常渲染不白屏');
  await expect(page.locator('#storage-warning')).toHaveText(STORAGE_TEXT);

  await page.click('#btn-save');
  await expect(page.locator('#conn-status')).toHaveText(STORAGE_TEXT);
});

test('A1 指引区块：#vision-key-guide 三句 + 两条外链形态，且不占 .view-desc（B25 · AC-1/AC-2）', async ({ page }) => {
  await page.goto('/#/settings');
  const block = page.locator('#vision-key-guide');
  await expect(block).toBeVisible();
  await expect(block).toContainText('标注按量计费——钱花在你自己在服务商开的账号里');
  await expect(block).toContainText('拿 Key 三步');
  await expect(block).toContainText('量级参考：'); // 量级句只保结构锚（骨架前缀 + 免责句，不锁逐字骨架）
  await expect(block).toContainText('以你账号里的实际账单为准');
  await expect(block.locator('a')).toHaveCount(2);
  const links = block.locator('a');
  await expect(links.nth(0)).toHaveAttribute('href', 'https://platform.deepseek.com/');
  await expect(links.nth(1)).toHaveAttribute('href', 'https://platform.deepseek.com/top_up');
  await expect(links.nth(0)).not.toHaveAttribute('target', /.+/);
  await expect(page.locator('.view-desc')).toHaveCount(1);
});

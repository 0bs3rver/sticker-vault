import { test, expect } from '@playwright/test';
import { rec, seed, readDb, typeFast } from './detailFixtures.js';

/**
 * 详情页 e2e（AC-1~AC-5 + 用例表）：种子直落 IDB+store（确定性语料，不经标注等待）。
 * 夹具在 detailFixtures.js（§4 超限拆分：断言全数在本文件，AC 命令与断言同文件）。
 */

test('详情查看与图库入口：点 .btn-detail → #/detail/:id（id 编码往返）+ 三件套；空 ocr 显「（无图上文字）」', async ({ page }) => {
  await page.goto('/');
  await seed(page, [
    rec('m:1', { tags: ['老鼠', '无语'], description: '一只老鼠翻白眼', ocr: '啊？你在说什么' }),
    rec('m:2', { tags: ['空白'], ocr: '' }),
  ]);
  await page.goto('/#/gallery');
  await page.locator('.card[data-id="m:1"] .btn-detail').click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await expect(page).toHaveURL(/#\/detail\/m%3A1$/);
  await expect(page.locator('#detail-image[data-media-id]')).toHaveCount(1);
  await expect(page.locator('#detail-tags')).toHaveValue('老鼠、无语');
  await expect(page.locator('#detail-description')).toHaveValue('一只老鼠翻白眼');
  await expect(page.locator('#detail-ocr')).toHaveText('啊？你在说什么');
  await page.goto('/#/detail/m:2');
  await expect(page.locator('#detail-ocr')).toHaveText('（无图上文字）');
});

test('搜索入口：命中结果卡 .btn-detail → #/detail/:id（B6 入口分工：详情入口按钮化）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]);
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-results .card[data-id="m:1"]')).toHaveCount(1);
  await page.locator('#search-results .card[data-id="m:1"] .btn-detail').click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await expect(page).toHaveURL(/#\/detail\/m%3A1$/);
  await expect(page.locator('#detail-tags')).toHaveValue('皮卡丘');
});

test('非 done 只读：pending/failed 无 #btn-save + 状态提示（1.5 D8）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { status: 'pending' }), rec('m:2', { status: 'failed' })]);
  await page.goto('/#/detail/m:1');
  await expect(page.locator('#btn-save')).toHaveCount(0);
  await expect(page.locator('#detail-status')).toHaveText('标注还没完成，完成后可编辑');
  await page.goto('/#/detail/m:2');
  await expect(page.locator('#btn-save')).toHaveCount(0);
  await expect(page.locator('#detail-status')).toHaveText('标注失败了，去标注页重试');
});

test('查无态：#/detail/不存在 → .empty「这张图已不在图库」（不渲染编辑面）；畸形 id 编码同落查无不白屏', async ({ page }) => {
  await page.goto('/#/detail/xyz不存在');
  await expect(page.locator('.empty')).toHaveText('这张图已不在图库');
  await expect(page.locator('#btn-save')).toHaveCount(0);
  await page.goto('/#/detail/%'); // decodeURIComponent 畸形序列 → 查无分支（不抛错不白屏）
  await expect(page.locator('.empty')).toHaveText('这张图已不在图库');
});

test('编辑面校验：空 tags「至少保留 1 个标签」(.error)+焦点回框+刷新后原值未变；无改动「没有改动」零 rev 增长', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['老鼠', '无语'], description: '旧', hash: 'h1', annotationRev: 3 })]);
  await page.goto('/#/detail/m:1');
  await page.fill('#detail-tags', ' 、， ');
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toHaveText('至少保留 1 个标签');
  await expect(page.locator('#detail-status')).toHaveClass(/error/);
  await expect(page.locator('#detail-tags')).toBeFocused();
  await page.reload(); // 刷新 = 读库（零写库断言）
  await expect(page.locator('#detail-tags')).toHaveValue('老鼠、无语');
  await page.click('#btn-save'); // 不改直接保存 → 无改动短路
  await expect(page.locator('#detail-status')).toHaveText('没有改动');
  expect((await readDb(page, 'm:1')).annotationRev).toBe(3);
});

test('改标签保存：状态终态「已保存」+ 文本路即时命中（零刷新）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['老鼠'], description: '旧描述', hash: 'h1' })]);
  await page.goto('/#/detail/m:1');
  await page.fill('#detail-tags', '皮卡丘、无语');
  await page.fill('#detail-description', '新描述');
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toHaveText('已保存');
  await page.click('a[href="#/search"]');
  await expect(page.locator('#search-input')).toBeVisible();
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-count')).toHaveText('1 个结果');
  await expect(page.locator('#search-results .card[data-id="m:1"]')).toHaveCount(1);
});

test('annotationRev 代数与失效先行：保存后 rev+1 · hash 不变 · 库 vector=null → 连续两次保存单调 +2', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['老鼠'], hash: 'h1', annotationRev: 1 })]);
  await page.goto('/#/detail/m:1');
  await page.fill('#detail-tags', '皮卡丘');
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toHaveText('已保存');
  const mid = await readDb(page, 'm:1');
  expect([mid.annotationRev, mid.hash, mid.vector, mid.embeddingVersion]).toEqual([2, 'h1', null, null]);
  // 连续第二次保存（串行链构造自最新已保存记录，lost-update 封死）：rev 单调 +2
  await page.fill('#detail-tags', '皮卡丘、无语');
  await page.click('#btn-save');
  await expect.poll(async () => (await readDb(page, 'm:1')).annotationRev, { timeout: 5000 }).toBe(3);
  expect((await readDb(page, 'm:1')).tags).toEqual(['皮卡丘', '无语']);
  await expect(page.locator('#detail-status')).toHaveText('已保存');
});

test('保存时查无双闸：⑤ removeSticker 后保存弃写不复活；④ store 查无快速失败', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['老鼠'], hash: 'h1' }), rec('m:2', { tags: ['老鼠'], hash: 'h2' })]);
  // ⑤ 落库前复核闸：库已删（store 仍在）→ 弃写 + 刷新后库中仍无
  await page.goto('/#/detail/m:1');
  await page.evaluate(async () => {
    const { getStorage } = await import('/services/storage.js');
    await getStorage().removeSticker('m:1');
  });
  await page.fill('#detail-tags', '皮卡丘');
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toHaveText('这张图已被移除，未保存');
  await page.reload();
  await expect(page.locator('.empty')).toHaveText('这张图已不在图库');
  expect(await readDb(page, 'm:1')).toBeNull();
  // ④ 快速失败闸：store 已无（库仍在）→ 同款弃写、库中原值不动
  await page.goto('/#/detail/m:2');
  await page.evaluate(async () => {
    const { store } = await import('/main.js');
    store.setState({ stickers: store.getState().stickers.filter((s) => s.id !== 'm:2') });
  });
  await page.fill('#detail-tags', '皮卡丘');
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toHaveText('这张图已被移除，未保存');
  expect((await readDb(page, 'm:2')).tags).toEqual(['老鼠']);
});

test('离线保存：阻断非本机路由 → 保存照常（已保存+库中已写）+ 搜索文本路命中（REQ 5.1）', async ({ page }) => {
  await page.route('**/*', (route) => {
    const { hostname } = new URL(route.request().url());
    return ['127.0.0.1', 'localhost'].includes(hostname) ? route.continue() : route.abort();
  });
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['老鼠'], hash: 'h1' })]);
  await page.goto('/#/detail/m:1');
  await page.fill('#detail-tags', '皮卡丘');
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toContainText('已保存');
  expect((await readDb(page, 'm:1')).tags).toEqual(['皮卡丘']);
  await page.click('a[href="#/search"]');
  await expect(page.locator('#search-input')).toBeVisible();
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-results .card[data-id="m:1"]')).toHaveCount(1);
});

test('storageError 态保存：「本地存储不可用，保存失败」(.error)+输入保留+零写库', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['老鼠'], hash: 'h1' })]);
  await page.goto('/#/detail/m:1');
  await page.fill('#detail-tags', '皮卡丘');
  await page.evaluate(async () => {
    const { store } = await import('/main.js');
    store.setState({ storageError: true }); // storage 打开失败态注入
  });
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toHaveText('本地存储不可用，保存失败');
  await expect(page.locator('#detail-status')).toHaveClass(/error/);
  await expect(page.locator('#detail-tags')).toHaveValue('皮卡丘');
  expect((await readDb(page, 'm:1')).tags).toEqual(['老鼠']);
});

test('清空描述保存合法（描述可空）+ 分隔符归一：「老鼠 ，， 无语;摸鱼」→ 三项、rev+1', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['旧标签'], description: '旧描述', hash: 'h1' })]);
  await page.goto('/#/detail/m:1');
  await page.fill('#detail-tags', '老鼠 ，， 无语;摸鱼');
  await page.fill('#detail-description', '');
  await page.click('#btn-save');
  await expect(page.locator('#detail-status')).toHaveText('已保存');
  const row = await readDb(page, 'm:1');
  expect(row.tags).toEqual(['老鼠', '无语', '摸鱼']);
  expect(row.description).toBe('');
  expect(row.annotationRev).toBe(2);
});

/** 合法标注响应体（三件套 JSON · 同 annotate.spec） */
const OK_BODY = JSON.stringify({
  choices: [{ message: { content: JSON.stringify({ tags: ['摸鱼', '打工人'], description: '重标后的新描述', ocr: '上班使我快乐' }) } }],
});

test('单张重标（B76）：备注写进记录 + 「重新标注」把图排回队列，请求带上备注、落库走最新提示词', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['旧标签'], description: '旧描述', hash: 'h1', annotationRev: 3 })]);
  // AI 服务配置直落库（不经设置页 UI）：预检过了标注链才真跑；baseUrl 指向本机，真外呼一律拦在 route 上
  await page.evaluate(async () => {
    const { getStorage } = await import('/services/storage.js');
    await getStorage().saveSettings({ vision: { baseUrl: 'http://127.0.0.1:5173/api', apiKey: 'sk-x', model: 'deepseek-flash' } });
  });
  const bodies = [];
  await page.route('**/chat/completions', async (route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await page.goto('/#/detail/m:1');
  await expect(page.locator('#detail-hint')).toHaveValue(''); // 备注框初值 = 记录值（无备注即空）
  await page.fill('#detail-hint', '猫在开会');
  await page.click('#btn-relabel');

  // 一次性状态行 + 备注已落库且在详情页可见（重渲染后仍在新行上）
  await expect(page.locator('#detail-status')).toHaveText('已排入重新标注，标注页可见进度');
  await expect(page.locator('#detail-hint')).toHaveValue('猫在开会');
  expect((await readDb(page, 'm:1')).userHint).toBe('猫在开会');

  // 手改过（annotationRev=3）的图照常重标：标注 run 取件 → 新标注落库、rev 归 1（不 +1）
  await expect.poll(async () => (await readDb(page, 'm:1')).tags.join(','), { timeout: 15000 }).toBe('摸鱼,打工人');
  const done = await readDb(page, 'm:1');
  expect(done.status).toBe('done');
  expect(done.annotationRev).toBe(1);
  expect(done.userHint).toBe('猫在开会');

  // 请求体：备注作为独立 text 块紧跟规则块，图片仍末位。
  // 注意：重载后启动扫描会把相册里其余 11 张 fixture 也登记成 pending 并一起标注 ⇒ 只挑带备注的那次请求
  const relabelBody = bodies.find((b) => b.messages[1].content.some((part) => part.type === 'text' && part.text.includes('猫在开会')));
  expect(relabelBody, '重标那次请求带上备注').toBeTruthy();
  const parts = relabelBody.messages[1].content;
  expect(parts.length).toBe(3);
  expect(parts[2].type).toBe('image_url');
});


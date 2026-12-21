import { test, expect } from '@playwright/test';
import { openAlbums } from './importFixtures.js';

/**
 * 搜索页 e2e（AC-4/AC-5）：种子链路走真实「标注 12/12 → 进搜索页」链路；
 * 其余检索行为用例经模块级种子直落 IDB+store（确定性语料，不经标注等待）。
 * 排序断言面 = #search-results 的 data-id 序列（1.3 四键序：textScore → coverage → breadth → id，
 * 比较器零 dateAdded——REQ 2.4）；防抖/清抖观察面 = 渲染计数（D11，MutationObserver on #search-count）。
 */
const DIM = 8;

/**
 * 本地记录构造（与 detailFixtures.rec 同形）：mediaStoreId 固定 90001、不与 fixture 媒体对齐——
 * 本文件所有用例均为「goto 先于 seed、种后不再整页 reload」，启动扫描丢失桶不触及种子；
 * 若在本文件新增 reload/重载断言，改用 detailFixtures 的对齐版（m:N → 10000+N）。
 */
function rec(id, over = {}) {
  return {
    schemaVersion: 1,
    id,
    ref: { albumId: '1001', mediaStoreId: 90001, relativePath: 'Pictures/x.png', displayName: `${id}.png` },
    hash: null,
    mimeType: 'image/png',
    sizeBytes: 1,
    dateAdded: 1_727_000_000_000,
    tags: [],
    description: '',
    ocr: '',
    vector: null,
    vectorDim: DIM,
    embeddingVersion: null,
    status: 'done',
    lastError: null,
    annotationRev: 1,
    updatedAt: 1_727_000_000_000,
    ...over,
  };
}

/** 直落种子：storage.putAlbums（1001 开行）+ putSticker + store 回灌（零 settings——配置面归设置页用例） */
async function seed(page, records) {
  await page.evaluate(async ({ records }) => {
    const { getStorage } = await import('/services/storage.js');
    const { store } = await import('/main.js');
    const storage = getStorage();
    // B18：种子面补相册开行——fail-closed 谓词下无行/关行 = 检索全滤（visibleStickers）
    await storage.putAlbums([{
      albumId: '1001', displayName: '表情包', relativePath: 'Pictures/表情包/',
      count: records.length, open: true, discoveredAt: 1_727_000_000_000,
    }]);
    for (const r of records) await storage.putSticker(r);
    store.setState({ stickers: await storage.getAllStickers(), albums: await storage.getAlbums() });
  }, { records });
}

/** 快速输入（单次 evaluate 同步连发 input 事件）：事件间隔 0ms，确定性压防抖 */
function typeFast(page, values) {
  return page.evaluate((vals) => {
    const input = document.querySelector('#search-input');
    for (const v of vals) {
      input.value = v;
      input.dispatchEvent(new Event('input'));
    }
  }, values);
}

/** 渲染计数观察面（D11）：MutationObserver 挂 #search-count，每次 showResults 写 textContent = 一次渲染 */
async function observeRenders(page) {
  await page.evaluate(() => {
    window.__renders = 0;
    new MutationObserver(() => {
      window.__renders += 1;
    }).observe(document.querySelector('#search-count'), { childList: true, characterData: true, subtree: true });
  });
}

/** 三字段填齐保存（同 annotate.spec；baseUrl 指向本机防真实外呼） */
async function saveVisionConfig(page) {
  await page.goto('/#/settings');
  const values = {
    '#vision-baseurl': 'http://127.0.0.1:5173/api',
    '#vision-key': 'sk-vision-secret',
    '#vision-model': 'deepseek-flash',
  };
  for (const [sel, value] of Object.entries(values)) await page.fill(sel, value);
  await page.click('#btn-save');
  await expect(page.locator('#conn-status')).toHaveText('已保存');
}

test('落地即搜索：/ → h1=搜索 + #search-input 可见', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Sticker Vault/);
  await expect(page.locator('h1')).toHaveText('搜索');
  await expect(page.locator('#search-input')).toBeVisible();
});

test('种子链路：stub 分条标签 → 标注 12/12 → 进 #/search 检索面可达', async ({ page }) => {
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 pending
  await page.route('**/chat/completions', async (route) => {
    const parts = route.request().postDataJSON().messages[1].content;
    const b64 = parts.find((p) => p.type === 'image_url').image_url.url.split(',')[1];
    const mediaId = Number(atob(b64).split(':')[1]);
    const annotation = { tags: [`标签${mediaId - 10000}`], description: `第 ${mediaId - 10000} 张的梗描述`, ocr: '' };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ choices: [{ message: { content: JSON.stringify(annotation) } }] }),
    });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');

  await page.click('a[href="#/search"]');
  await expect(page.locator('#search-input')).toBeVisible();
});

test('短词命中：输入「皮卡丘」→ #search-count=「1 个结果」+ 结果卡含标签', async ({ page }) => {
  await page.goto('/');
  await seed(page, [
    rec('m:1', { tags: ['皮卡丘'] }),
    rec('m:2', { tags: ['老鼠'] }),
    rec('m:3', { description: '一只猫' }),
  ]);
  await typeFast(page, ['皮', '皮卡', '皮卡丘']);
  await expect(page.locator('#search-count')).toHaveText('1 个结果');
  await expect(page.locator('#search-results .card')).toHaveCount(1);
  await expect(page.locator('#search-results .card')).toContainText('皮卡丘');
});

test('相关度序：data-id 序列与四键序一致（四档降序；dateAdded 不入序）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [
    rec('m:1', { description: '皮卡丘真可爱', dateAdded: 500 }),
    rec('m:2', { tags: ['电气皮卡丘'], dateAdded: 400 }),
    rec('m:3', { ocr: '皮卡丘卡片', dateAdded: 300 }),
    rec('m:4', { tags: ['皮卡丘'], dateAdded: 900 }),
  ]);
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-count')).toHaveText('4 个结果');
  const ids = await page.locator('#search-results .card[data-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.id));
  // 四档 1.00 > 0.85 > 0.80 > 0.75；m:4 dateAdded 最大而居首、m:1 dateAdded 中游而垫底 = 档位主导
  expect(ids).toEqual(['m:4', 'm:2', 'm:3', 'm:1']);
});

test('次级信号序：同档同覆盖按 breadth 降序（多字段命中前置，dateAdded 逆序铺垫不生效）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [
    rec('m:1', { tags: ['怼人'], dateAdded: 300 }),
    rec('m:2', { tags: ['怼人'], description: '日常怼人现场', dateAdded: 200 }),
    rec('m:3', { tags: ['怼人'], ocr: '怼人', description: '怼人', dateAdded: 100 }),
  ]);
  await typeFast(page, ['怼人']);
  await expect(page.locator('#search-count')).toHaveText('3 个结果');
  const ids = await page.locator('#search-results .card[data-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.id));
  expect(ids).toEqual(['m:3', 'm:2', 'm:1'], '三字段 > 两字段 > 单字段（取证 41 张同分块形态）');
});

test('同分非最近保存序（REQ 2.4 · AC-3 e2e 锚）：两卡同档同次级、dateAdded 相反 → data-id = id 升序', async ({ page }) => {
  await page.goto('/');
  await seed(page, [
    rec('m:1', { tags: ['怼人'], dateAdded: 1000 }), // id 小者更旧
    rec('m:2', { tags: ['怼人'], dateAdded: 2000 }),
  ]);
  await typeFast(page, ['怼人']);
  await expect(page.locator('#search-count')).toHaveText('2 个结果');
  const ids = await page.locator('#search-results .card[data-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.id));
  expect(ids).toEqual(['m:1', 'm:2'], '同分四键全平 → id 字典序升序');
  expect(ids).not.toEqual(['m:2', 'm:1'], 'dateAdded 降序（最近保存优先）被排除');
});

test('OCR 词命中：输入图上原文 → 命中', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['文字图'], ocr: '啊？你在说什么' })]);
  await typeFast(page, ['你在说什么']);
  await expect(page.locator('#search-count')).toHaveText('1 个结果');
  await expect(page.locator('#search-results .card')).toHaveCount(1);
});

test('空结果：输入「zzz不存在」→ .empty 含「没搜到」与换词引导', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]);
  await typeFast(page, ['zzz不存在']);
  const empty = page.locator('.empty');
  await expect(empty).toBeVisible();
  await expect(empty).toContainText('没搜到「zzz不存在」');
  await expect(empty).toContainText('换个短词试试');
});

test('空查询：清空输入 → .hint 可见、结果区为空', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]);
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-count')).toHaveText('1 个结果');
  await page.fill('#search-input', '');
  await expect(page.locator('.hint')).toBeVisible();
  await expect(page.locator('#search-results .card')).toHaveCount(0);
  await expect(page.locator('#search-count')).toHaveText('');
});

test('防抖：快速输入 3 字 → 越过防抖窗后渲染恰 1 次（渲染计数观察面）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]);
  await observeRenders(page);
  await typeFast(page, ['皮', '皮卡', '皮卡丘']);
  await expect(page.locator('#search-count')).toHaveText('1 个结果');
  await page.waitForTimeout(400); // 越过 250ms 防抖窗：若 timer 未被前值清掉，二次渲染必在此窗内落账
  expect(await page.evaluate(() => window.__renders)).toBe(1, '同步连发 3 字只压出 1 个防抖 timer → 渲染恰 1 次');
});

test('Enter 立即 + 清抖：输入后 Enter 出结果、pending 防抖不二次跑（渲染计数观察面）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]);
  await observeRenders(page);
  await page.evaluate(() => {
    const input = document.querySelector('#search-input');
    input.value = '皮卡丘';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); // 同步紧贴 input：验证清抖
  });
  await expect(page.locator('#search-count')).toHaveText('1 个结果', { timeout: 3000 });
  await page.waitForTimeout(400); // 越过防抖窗：Enter 未清 pending timer 则此处二次渲染
  expect(await page.evaluate(() => window.__renders)).toBe(1, 'Enter 清掉 pending 防抖，全程只渲染一次');
});

test('离线主路径：阻断非本机路由 → 输入关键词结果照出（REQ 5.1 零网络）', async ({ page }) => {
  await page.route('**/*', (route) => {
    const { hostname } = new URL(route.request().url());
    return ['127.0.0.1', 'localhost'].includes(hostname) ? route.continue() : route.abort();
  });
  await page.goto('/');
  await seed(page, [
    rec('m:1', { tags: ['皮卡丘'] }),
    rec('m:2', { tags: ['老鼠'] }),
  ]);
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-count')).toHaveText('1 个结果');
  await expect(page.locator('#search-results .card')).toContainText('皮卡丘');
});

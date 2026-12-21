import { test, expect } from '@playwright/test';
import pwConfig from '../../playwright.config.js';
import { rec, seed, typeFast } from './detailFixtures.js';
import { openAlbums } from './importFixtures.js';

/**
 * 返回态保持 e2e（B13 · docs/design/v1-back-state-design.md §6 AC-1~AC-4）：恰 6 用例 C1~C6。
 * 断言面 = 进详情前四元（#search-input 值 / #search-count 文本 / 卡 data-id 序 / scrollY）返回后同读：
 * 前三项严格相等、|Δy| ≤ 1（D5 容差）；冷路径（C3/C6）断初始态、无快照不恢复；
 * store 变更（C4/C5）按当前 store 重放、死卡不占位。快照写点 = .btn-detail 点击，
 * 故点击卡须完全在视口内（Playwright 点击的自动滚动入视会改写点击时刻的 scrollY）。
 */

/** __FIXTURE_EXTRA 注入 100 条 → 图库总 112 卡（同 gallery.spec 的 B9 测试钩） */
function injectExtra100(page) {
  return page.addInitScript(() => {
    globalThis.__FIXTURE_EXTRA = Array.from({ length: 100 }, (_, i) => ({
      mediaId: 20001 + i,
      albumId: '1001',
      displayName: `批量_${String(i + 1).padStart(3, '0')}.png`,
      relativePath: `Pictures/表情包/批量_${String(i + 1).padStart(3, '0')}.png`,
      mimeType: 'image/png',
      sizeBytes: 50_000,
      dateAddedMs: 1_727_300_000_000 + i * 1000,
    }));
  });
}

/** 搜索页四元读数（AC-1 断言面） */
function readQuad(page) {
  return page.evaluate(() => ({
    input: document.querySelector('#search-input')?.value ?? null,
    count: document.querySelector('#search-count')?.textContent ?? null,
    ids: [...document.querySelectorAll('#search-results .card[data-id]')].map((el) => el.dataset.id),
    y: window.scrollY,
  }));
}

/** 步进滚动至目标 y（400px 步长 · 60ms 步停，B9 步进口径） */
async function scrollStepToY(page, target) {
  for (let y = 0; y < target; y += 400) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(60);
  }
  await page.evaluate((top) => window.scrollTo(0, top), target);
  await page.waitForTimeout(60);
}

/** 图库步进滚动至 .card 数 ≥ n（首达标即停，防越过目标水位）；封顶 60 步防悬挂 */
async function scrollToCardCount(page, n) {
  for (let y = 400, steps = 0; steps < 60; y += 400, steps += 1) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(60);
    if ((await page.locator('.card').count()) >= n) return;
  }
  throw new Error(`步进滚动未达 ${n} 卡`);
}

/** 从当前位步进滚动续至底（哨兵追加至全量）；封顶 100 步防悬挂，耗尽即显式抛错（与 scrollToCardCount 同款诊断） */
async function scrollContinueToBottom(page) {
  const start = await page.evaluate(() => window.scrollY);
  for (let y = start + 400, steps = 0; steps < 100; y += 400, steps += 1) {
    const reached = await page.evaluate((top) => {
      window.scrollTo(0, top);
      return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight;
    }, y);
    await page.waitForTimeout(60);
    if (reached) return;
  }
  throw new Error('步进滚动未达文档底');
}

/** 视口内完全可见的首张卡 data-id（避免点击的自动滚动入视改写快照 scrollY） */
async function visibleCardId(page, scope) {
  const id = await page.evaluate((sel) => {
    const hit = [...document.querySelectorAll(sel)].find((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    });
    return hit?.dataset.id ?? null;
  }, `${scope} .card[data-id]`);
  expect(id, `视口内须有完全可见卡（${scope}）`).not.toBeNull();
  return id;
}

/** store 变更移除 1 卡（detail.spec.js:123-125 store.setState 先例，AC-4 用） */
function removeInStore(page, id) {
  return page.evaluate(async (deadId) => {
    const { store } = await import('/main.js');
    store.setState({ stickers: store.getState().stickers.filter((s) => s.id !== deadId) });
  }, id);
}

test('C1 搜索三路返回三元组：#btn-back / goBack / __logicalBack 各路 input·count·卡序严格相等、|Δy|≤1', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await page.goto('/');
  await seed(page, Array.from({ length: 30 }, (_, i) => rec(`m:${i + 1}`, { tags: ['尴尬'] })));
  await typeFast(page, ['尴尬']);
  await expect(page.locator('#search-count')).toHaveText('30 个结果');
  await scrollStepToY(page, 400);

  const backs = [
    () => page.locator('#btn-back').click(), // ① 界面返回按钮（detail.js history.back 路）
    () => page.goBack(), // ② 系统 back / 浏览器后退同通道
    () => page.evaluate(() => window.__logicalBack()), // ③ 委派返回（main.js 直设 hash 路）
  ];
  for (const back of backs) {
    const before = await readQuad(page);
    expect(before.y).toBeGreaterThan(0);
    const id = await visibleCardId(page, '#search-results');
    await page.locator(`#search-results .card[data-id="${id}"] .btn-detail`).click();
    await expect(page.locator('h1')).toHaveText('图片详情');
    await back();
    await expect(page.locator('#search-count')).toHaveText(before.count); // 恢复完成锚（严等三元组之一）
    await expect.poll(async () => Math.abs((await readQuad(page)).y - before.y)).toBeLessThanOrEqual(1);
    const after = await readQuad(page);
    expect(after.input).toBe(before.input);
    expect(after.count).toBe(before.count);
    expect(after.ids).toEqual(before.ids);
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
  }
});

test('C2 图库水位往返：112 卡滚至 80 → 进详情 → goBack → 卡 80 · |Δy|≤1 · 续滚至 112（哨兵可用）', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await injectExtra100(page); // 先注册：openAlbums 首航（about:blank → #/import）是真实加载 → init script 生效
  await openAlbums(page); // B18 前置：首航载入 extra，勾选+扫描单次登记 112
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(40);
  await scrollToCardCount(page, 80);
  await expect(page.locator('.card')).toHaveCount(80);

  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(0);
  const id = await visibleCardId(page, '.grid');
  await page.locator(`.card[data-id="${id}"] .btn-detail`).click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await page.goBack();
  await expect(page.locator('.card')).toHaveCount(80, '返回恢复水位 80（非首批 40）');
  await expect.poll(async () => Math.abs((await page.evaluate(() => window.scrollY)) - before)).toBeLessThanOrEqual(1);
  expect(Math.abs((await page.evaluate(() => window.scrollY)) - before)).toBeLessThanOrEqual(1);

  await scrollContinueToBottom(page);
  await expect(page.locator('.card')).toHaveCount(112, { timeout: 10000 });
});

test('C3 冷路径双腿：首进初始态 · 图库详情刷新后返回 40 非 80（滚动面不越界）· 搜索刷新后返回全空 y=0', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await injectExtra100(page); // 先注册：openAlbums 首航（about:blank → #/import）是真实加载 → init script 生效
  await openAlbums(page); // B18 前置：首航载入 extra，勾选+扫描单次登记 112（② 腿的 112 卡面依赖此登记）

  // ① 首进两视图初始态
  await page.goto('/');
  await expect(page.locator('h1')).toHaveText('搜索');
  await expect(page.locator('#search-input')).toHaveValue('');
  await expect(page.locator('#search-count')).toHaveText('');
  await expect(page.locator('.hint')).toBeVisible();
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(40);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  // ② 图库腿：滚至 80 → 进详情 → reload（文档销毁，内存快照归零）→ 返回 → 40 非 80 + 滚动面不越界
  await scrollToCardCount(page, 80);
  await expect(page.locator('.card')).toHaveCount(80);
  const gid = await visibleCardId(page, '.grid');
  await page.locator(`.card[data-id="${gid}"] .btn-detail`).click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await page.reload();
  await expect(page.locator('#btn-back')).toBeVisible();
  await page.locator('#btn-back').click();
  await expect(page.locator('h1')).toHaveText('图库');
  await expect(page.locator('.card')).toHaveCount(40, '冷路径不误恢复：首批 40 非快照 80');
  const bound = await page.evaluate(() => ({
    y: window.scrollY,
    max: document.documentElement.scrollHeight - window.innerHeight,
  }));
  expect(bound.y).toBeGreaterThanOrEqual(0);
  expect(bound.y).toBeLessThanOrEqual(Math.max(0, bound.max) + 1);

  // ③ 搜索腿：出结果（进详情前不滚动，存档 y=0）→ 进详情 → reload → 返回 → 输入/计数全空、y=0
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['尴尬'] })]);
  await typeFast(page, ['尴尬']);
  await expect(page.locator('#search-count')).toHaveText('1 个结果');
  const sid = await visibleCardId(page, '#search-results');
  await page.locator(`#search-results .card[data-id="${sid}"] .btn-detail`).click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await page.reload();
  await expect(page.locator('#btn-back')).toBeVisible();
  await page.locator('#btn-back').click();
  await expect(page.locator('h1')).toHaveText('搜索');
  await expect(page.locator('#search-input')).toHaveValue('');
  await expect(page.locator('#search-count')).toHaveText('');
  await expect(page.locator('.hint')).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('C4 搜索 store 变更返回：60 结果 → 详情期移除 1 卡 → count 59 · 死卡不现 · 余序 = 当前 store 重放 · |Δy|≤1', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await page.goto('/');
  await seed(page, Array.from({ length: 60 }, (_, i) => rec(`s:${i + 1}`, { tags: ['皮卡丘'] })));
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-count')).toHaveText('60 个结果');
  await scrollStepToY(page, 400);

  const before = await readQuad(page);
  expect(before.y).toBeGreaterThan(0);
  expect(before.ids).toHaveLength(60);
  const dead = before.ids[0];
  const id = await visibleCardId(page, '#search-results');
  await page.locator(`#search-results .card[data-id="${id}"] .btn-detail`).click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await removeInStore(page, dead);
  await page.goBack();

  await expect(page.locator('#search-count')).toHaveText('59 个结果');
  await expect.poll(async () => Math.abs((await readQuad(page)).y - before.y)).toBeLessThanOrEqual(1);
  const after = await readQuad(page);
  expect(after.ids).not.toContain(dead, '死卡不复活');
  expect(after.ids).toEqual(before.ids.filter((x) => x !== dead), '余卡序 = 当前 store 重放序');
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
});

test('C5 图库 store 变更返回：112 滚至 80（死卡在已渲染段）→ 详情期移除 → 返回 80 无死卡 · |Δy|≤1 · 续滚至 111', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await injectExtra100(page); // 先注册：openAlbums 首航（about:blank → #/import）是真实加载 → init script 生效
  await openAlbums(page); // B18 前置：首航载入 extra，勾选+扫描单次登记 112
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(40);
  await scrollToCardCount(page, 80);
  await expect(page.locator('.card')).toHaveCount(80);

  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(0);
  const dead = await page.locator('.card').first().getAttribute('data-id'); // 首卡恒在已渲染段 [0,80)
  const id = await visibleCardId(page, '.grid');
  await page.locator(`.card[data-id="${id}"] .btn-detail`).click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await removeInStore(page, dead);
  await page.goBack();

  await expect(page.locator('.card')).toHaveCount(80, 'DOM = min(快照水位, 当前 store 全量)');
  await expect(page.locator(`.card[data-id="${dead}"]`)).toHaveCount(0, '死卡不入基底不占位');
  await expect.poll(async () => Math.abs((await page.evaluate(() => window.scrollY)) - before)).toBeLessThanOrEqual(1);

  await scrollContinueToBottom(page);
  await expect(page.locator('.card')).toHaveCount(111, { timeout: 10000 });
});

test('C6 深链返回冷态：首航 location.replace 直进详情（history.length=1 无来路）→ #btn-back → 根页 hint 初始、y=0', async ({ page }) => {
  await page.goto('about:blank');
  const appUrl = `${pwConfig.use.baseURL}/#/detail/m:1`;
  await page.evaluate((url) => location.replace(url), appUrl)
    .catch(() => { /* 导航提交打断 evaluate 返回 = 首航预期竞态，后续断言兜底（详情未落则下步必红） */ });
  await expect(page.locator('#btn-back')).toBeVisible();
  expect(await page.evaluate(() => history.length), '首航直进 = 无来路判据').toBe(1);

  await page.locator('#btn-back').click();
  await expect(page).toHaveURL(/#\/$/);
  await expect(page.locator('h1')).toHaveText('搜索');
  await expect(page.locator('.hint')).toBeVisible();
  await expect(page.locator('#search-input')).toHaveValue('');
  await expect(page.locator('#search-count')).toHaveText('');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

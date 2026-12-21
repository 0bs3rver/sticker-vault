import { test, expect } from '@playwright/test';
import { rec, seed } from './detailFixtures.js';
import { openAlbums } from './importFixtures.js';

test('列表：启动扫描后 12 卡、内联 SVG 占位缩略图、dateAdded 降序 data-media-id 序列', async ({ page }) => {
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 卡
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);

  // D6 缩略图渲染期派生：不入库存、离线内联 data URL（REQ 5.1）
  await expect(page.locator('img[src^="data:image/svg+xml"]')).toHaveCount(12);

  // dateAdded 降序钉死（同毫秒按 id 降序兜底）
  const ids = await page.locator('.card img[data-media-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.mediaId));
  expect(ids).toEqual([
    '10012', '10011', '10010', '10009', '10008', '10007',
    '10006', '10005', '10004', '10003', '10002', '10001',
  ]);
});

test('移除：拒绝 dialog 卡片仍在；接受 dialog → 卡片消失且刷新后仍 11（移除持久不重登记）', async ({ page }) => {
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 卡
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);

  // 拒绝确认 → 记录与卡片均不变；confirm 文案写明原图保留（D8）
  let asked = '';
  page.once('dialog', (dialog) => { asked = dialog.message(); dialog.dismiss(); });
  await page.locator('.btn-detail').first().click();
  await expect(page).toHaveURL(/#\/detail\//);
  await page.locator('#btn-remove').click();
  expect(asked).toBe('从 app 移除这张？相册原图不会被删除。以后扫描不会再自动导入它，可在导入页「已移除的图」里找回。');
  // B70：拒绝后停在详情页（不移除就不回图库）—— 回图库核对卡片未变
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);

  // 接受确认 → 记录删除、卡片消失；刷新（启动重扫）仍 11
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('.btn-detail').first().click();
  await expect(page).toHaveURL(/#\/detail\//);
  await page.locator('#btn-remove').click();
  await expect(page).toHaveURL(/#\/gallery$/); // B70：移除后自动回图库
  await expect(page.locator('.card')).toHaveCount(11);
  await page.reload();
  await expect(page.locator('.card')).toHaveCount(11);
});

test('空态：drop-all 测试钩 → .empty 含「还没有表情包」', async ({ page }) => {
  await page.addInitScript(() => {
    globalThis.__FIXTURE_DROP = Array.from({ length: 12 }, (_, i) => 10001 + i);
  });
  await page.goto('/#/gallery');
  await expect(page.locator('.empty')).toContainText('还没有表情包');
});

test('丢失横幅：drop 1 条重载 → 横幅含「已移除」与计数 1；知道了 → 刷新横幅消失', async ({ page }) => {
  await openAlbums(page); // B18 前置：双箱勾选+扫描 → 12 卡登记（含 10001，次扫才有 diff 可进）
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);

  await page.addInitScript(() => { globalThis.__FIXTURE_DROP = [10001]; });
  await page.reload();
  await expect(page.locator('.card')).toHaveCount(11);

  const banner = page.locator('#scan-notice');
  await expect(banner).toContainText('发现 1 张图片已不在相册，已移除');
  await page.click('#btn-dismiss-notice');
  await expect(banner).toHaveCount(0, '点击「知道了」即时隐藏');

  await page.reload();
  await expect(page.locator('#scan-notice')).toHaveCount(0, '关闭 = 已阅，刷新后横幅消失');
  await expect(page.locator('.card')).toHaveCount(11, '未读事件不因新扫描恢复');
});

test('增量发现：__FIXTURE_EXTRA 追加 1 条重载 → 13 卡，导入页计数同步', async ({ page }) => {
  await openAlbums(page); // B18 前置：双箱勾选+扫描 → 12 卡登记（次扫才纳入新行）
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);

  await page.addInitScript(() => {
    globalThis.__FIXTURE_EXTRA = [{
      mediaId: 10013,
      albumId: '1001',
      displayName: '新增_013.png',
      relativePath: 'Pictures/表情包/新增_013.png',
      mimeType: 'image/png',
      sizeBytes: 52_000,
      dateAddedMs: 1_727_200_000_000,
    }];
  });
  await page.reload();
  await expect(page.locator('.card')).toHaveCount(13);

  await page.goto('/#/import');
  await expect(page.locator('#album-open-list')).toContainText('表情包（11 张）');
});

test('离线：阻断非本机路由后仍 12 卡（REQ 5.1 零网络）', async ({ page }) => {
  await openAlbums(page); // B18 前置：先登记 12 卡，再上离线路由
  await page.route('**/*', (route) => {
    const { hostname } = new URL(route.request().url());
    return ['127.0.0.1', 'localhost'].includes(hostname) ? route.continue() : route.abort();
  });
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(12);
});

test('返回：图库 done 图进详情 → page.goBack() → 回图库列表（hash 历史栈，B7 件④ 返回语义 e2e 面）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]); // rec 默认 status=done → done 图走 detail 路由（编辑面）
  await page.goto('/#/gallery');
  await page.locator('.card[data-id="m:1"] .btn-detail').click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await expect(page).toHaveURL(/#\/detail\/m%3A1$/);
  await page.goBack(); // 同一 hash 历史（真机侧 = MainActivity.onBackPressed canGoBack → goBack）
  await expect(page).toHaveURL(/#\/gallery$/);
  await expect(page.locator('h1')).toHaveText('图库');
  await expect(page.locator('.card[data-id="m:1"]')).toHaveCount(1);
});

test('返回按钮：图库 done 图进详情 → 点 #btn-back → 回图库列表（界面返回入口，B7 1.7 e2e 面）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]); // rec 默认 status=done → done 图走 detail 路由
  await page.goto('/#/gallery');
  await page.locator('.card[data-id="m:1"] .btn-detail').click();
  await expect(page.locator('h1')).toHaveText('图片详情');
  await expect(page).toHaveURL(/#\/detail\/m%3A1$/);
  await expect(page.locator('#btn-back')).toBeVisible(); // 详情页首子元素（1.7）
  await page.locator('#btn-back').click();
  await expect(page).toHaveURL(/#\/gallery$/); // 有来路（history.length>1）→ history.back() 回列表
  await expect(page.locator('h1')).toHaveText('图库');
  await expect(page.locator('.card[data-id="m:1"]')).toHaveCount(1);
});

// ===== B25 A2 面 2（未配 Vision 横幅）：设计档 §3.2 / AC-4 =====

test('未配 Vision：图库 #vision-banner 出现含核心句；配好后 reload → 零 DOM（B25 · AC-4）', async ({ page }) => {
  await page.route('**/chat/completions', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '{"tags":[],"description":"","ocr":""}' } }] }) }));
  await openAlbums(page); // 12 张 pending 登记、零配置
  await page.goto('/#/gallery');
  const banner = page.locator('#vision-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('图片不会自动标注：');
  await expect(banner).toContainText('还没配好大模型 API Key');
  await page.goto('/#/settings');
  await page.fill('#vision-key', 'sk-test');
  await page.click('#btn-save');
  await expect(page.locator('#conn-status')).toHaveText('已保存');
  await page.goto('/#/gallery');
  await expect(page.locator('#vision-banner')).toHaveCount(0);
});

// ===== B9 浏览性能（设计 docs/design/v1-browse-perf-design.md §6 AC-1/AC-2/AC-4）：净增 3 用例，既有断言零改 =====

/** __FIXTURE_EXTRA 注入 100 条 → 图库总 112 卡（既有测试钩 src/services/fixtures.js extraMedia） */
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

/** 步进滚动至底（步长 400px、每步 60ms——AC-1 字面口径）；封顶 100 步防悬挂 */
async function scrollStepToBottom(page) {
  for (let y = 400, steps = 0; steps < 100; y += 400, steps += 1) {
    const reached = await page.evaluate((top) => {
      window.scrollTo(0, top);
      return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight;
    }, y);
    await page.waitForTimeout(60);
    if (reached) return;
  }
}

test('分页：411 视口注入 100 条（总 112）初始 40 卡 + 哨兵在位，步进滚动至底追加至 112（B9 AC-1）', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await injectExtra100(page); // 先注册：openAlbums 首航（about:blank → #/import）是真实加载 → init script 生效
  await openAlbums(page); // B18 前置：首航载入 extra，勾选+扫描单次登记 112
  await page.goto('/#/gallery');

  await expect(page.locator('.card')).toHaveCount(40); // 首批 BATCH_SIZE=40（判据 2 字面 ≤40）
  await expect(page.locator('.grid-sentinel')).toHaveCount(1);

  await scrollStepToBottom(page);
  await expect(page.locator('.card')).toHaveCount(112, { timeout: 10000 }); // 批次 40/40/32，全量可达无断层
});

test('懒加载：112 卡初始视口外无 src 且 img[src] ≤ 40，步进滚动全程后 img:not([src]) 归零（B9 AC-2）', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await injectExtra100(page); // 先注册：openAlbums 首航（about:blank → #/import）是真实加载 → init script 生效
  await openAlbums(page); // B18 前置：首航载入 extra，勾选+扫描单次登记 112
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(40);

  // 初始：视口外未取（加载中无 src，非终态）
  expect(await page.locator('.card img:not([src])').count()).toBeGreaterThan(0);
  expect(await page.locator('.card img[src]').count()).toBeLessThanOrEqual(40);

  await scrollStepToBottom(page);
  await expect(page.locator('.card')).toHaveCount(112, { timeout: 10000 });
  await expect(page.locator('.card img:not([src])')).toHaveCount(0, { timeout: 10000 }); // 滚动可达面全部取图（终态恒 img[src]）
});

test('列宽：411×800 图库 3-4 列且分享/详情按钮单行不截断（B9 AC-4）', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 800 });
  await openAlbums(page); // B18 前置：缺省不勾下先登记，首卡可见面才有卡可测
  await page.goto('/#/gallery');
  await expect(page.locator('.card').first()).toBeVisible();

  const tracks = await page.locator('.grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).length);
  expect(tracks).toBeGreaterThanOrEqual(3);
  expect(tracks).toBeLessThanOrEqual(4);

  const clipped = await page.locator('.card').first().evaluate((card) => [...card.querySelectorAll('.card-actions button')]
    .some((btn) => btn.scrollWidth > btn.clientWidth));
  expect(clipped).toBe(false); // nowrap + flex:1 → 分享/详情单行不裁
});

/**
 * B71 列宽下限：360dp 是 2 列且按钮行零截断（会诊结论的机闸面）。
 *
 * 为什么需要这条：既有 `列宽` 用例只测 411dp。列宽下限被改小时（如误把 116 调回 100），
 * 411dp 仍可能 3 列而按钮已截断 —— 单点测试看不见。360dp 是 Android 最常见的窄屏，
 * 在这里断言「2 列 + 零截断」等于把「禁止硬凑 3 列」锁进回归。
 */
test('B71 窄屏：360×800 图库 2 列且按钮行零截断（禁止硬凑 3 列）', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await openAlbums(page);
  await page.goto('/#/gallery');
  await expect(page.locator('.card').first()).toBeVisible();

  const tracks = await page.locator('.grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).length);
  expect(tracks).toBe(2); // 116px 下限 × 3 + 20 gap = 368 > 328 内容宽 ⇒ 只能 2 列

  // 按钮行与按钮本身都不得溢出（截断即失败）
  const overflow = await page.locator('.card').first().evaluate((card) => {
    const actions = card.querySelector('.card-actions');
    const btns = [...card.querySelectorAll('.card-actions button')];
    return {
      actions: actions.scrollWidth > actions.clientWidth,
      btn: btns.some((b) => b.scrollWidth > b.clientWidth),
    };
  });
  expect(overflow.actions).toBe(false);
  expect(overflow.btn).toBe(false);

  // 导航栏单行（B71 nav 修复的锚）：tabs 高度不因换行翻倍
  const tabsH = await page.locator('.nav-tabs').evaluate((el) => Math.round(el.getBoundingClientRect().height));
  const oneLine = await page.locator('.nav-tabs a').first().evaluate((el) => Math.round(el.getBoundingClientRect().height));
  expect(tabsH).toBeLessThan(oneLine * 1.6); // 换行会到 ~62px（单行 28px×2+gap）
});




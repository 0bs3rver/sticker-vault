import { test, expect } from '@playwright/test';

test('开放管理：2 相册默认不勾、计数与 fixture 一致；先勾后取消链均写穿且刷新回显', async ({ page }) => {
  await page.goto('/#/import');
  await expect(page.locator('h1')).toHaveText('导入');

  const boxes = page.locator('.album-open');
  await expect(boxes).toHaveCount(2);
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();
  // 相册行形态 [ ] 表情包（10 张）——计数取 listAlbums().count
  await expect(page.locator('#album-open-list')).toContainText('表情包（10 张）');
  await expect(page.locator('#album-open-list')).toContainText('GIF 精选（2 张）');

  // 先勾：勾选 GIF 相册 → 即时写穿（putAlbums，不触发扫描）→ 状态行确认
  await boxes.nth(1).check();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');

  // 开放态持久化：刷新（启动扫描保留 open 既定值）仍回显已勾选
  await page.reload();
  await expect(page.locator('.album-open').nth(0)).not.toBeChecked();
  await expect(page.locator('.album-open').nth(1)).toBeChecked();

  // 后取消：同样即时写穿 → 刷新仍回显未勾选（缺省态复位 · B18 §4.2 先勾后取消链）
  await boxes.nth(1).uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await page.reload();
  await expect(page.locator('.album-open').nth(0)).not.toBeChecked();
  await expect(page.locator('.album-open').nth(1)).not.toBeChecked();
});

test('手动扫描状态行：先勾一箱再点「立即扫描」→ 命中首次全量登记或扫描完成', async ({ page }) => {
  await page.goto('/#/import');
  await page.locator('.album-open').nth(0).check();
  await page.click('#btn-scan');
  await expect(page.locator('#scan-status')).toHaveText(/(首次全量登记|扫描完成)/);
});

test('两相册全关后再扫 → 「没有开放的相册」', async ({ page }) => {
  await page.goto('/#/import');
  const boxes = page.locator('.album-open');

  // 接前置（§4.2 · 读A 裁定）：先勾两箱 → 取消两箱——change 触发写穿，「开放状态已保存」断言活着
  await boxes.nth(0).check();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await boxes.nth(1).check();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await boxes.nth(0).uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await boxes.nth(1).uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');

  await page.click('#btn-scan');
  await expect(page.locator('#scan-status')).toHaveText('没有开放的相册');
});

test('full 态零钮（fixture 恒 full）：#btn-add-album 不入 DOM', async ({ page }) => {
  await page.goto('/#/import');
  await expect(page.locator('#album-open-list .album-row')).toHaveCount(2); // 首渲落定（探测已发起）
  await expect(page.locator('#btn-add-album')).toHaveCount(0);
  await expect(page.locator('#album-permission')).toHaveCount(0); // B21：full 态零 DOM
});

// ———— B25 A2 面 3 / B5（扫描完成提示 + 扫描失败文案）————

test.describe('B25 首进（无 sv.onboarded）：引导关闭补扫后到导入页出提示', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('扫描完成提示 #scan-vision-hint 含前缀与核心句（B25 · AC-5）', async ({ page }) => {
    await page.goto('/');
    await page.click('#btn-guide-skip'); // 首进跳过引导 → B4 补扫（首次全量登记 12 张）
    await page.click('a[href="#/import"]');
    const hint = page.locator('#scan-vision-hint');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText('刚登记的 12 张标不了：还没配好大模型 API Key');
    await expect(hint.locator('a')).toHaveAttribute('href', '#/settings');
  });
});

test('扫描失败文案：原始串保留 + 下一步（B25 · B5 / AC-9）', async ({ page }) => {
  await page.goto('/#/import');
  await page.evaluate(() => import('/services/albumSource.js').then(({ getAlbumSource }) => { getAlbumSource().listAlbums = async () => { throw new Error('boom'); }; }));
  await page.click('#btn-scan');
  await expect(page.locator('#scan-status')).toContainText('扫描失败：boom。请再点一次「立即扫描」');
  await expect(page.locator('#scan-status')).toContainText('设置 → 应用 → 权限');
});

// ———— B21 权限知情区（三态入口可达 · fixture 注入面 __FIXTURE_ACCESS）————

test('B21 denied 态：权限区出块 + 「去开启权限」入口，点击调原生 1 次且块保持', async ({ page }) => {
  await page.addInitScript(() => {
    globalThis.__FIXTURE_ACCESS = { level: 'denied', sdkInt: 34 };
    globalThis.__FIXTURE_SETTINGS_CALLS = 0;
  });
  await page.goto('/#/import');
  await expect(page.locator('#scan-status')).toHaveText('相册权限被拒绝');
  const block = page.locator('#album-permission');
  await expect(block).toBeVisible();
  await expect(block).toContainText('新图片自动跟进');
  await expect(block).not.toContainText('当前权限：选择照片'); // denied 态不出级别行
  await expect(page.locator('#btn-open-permission')).toHaveText('去开启权限');
  await page.evaluate(() => { // 钩注入可见变化：只有回场刷新链实跑，清单计数才会跟进
    globalThis.__FIXTURE_EXTRA = [{
      mediaId: 10999, albumId: '1001', displayName: 'b21.png', relativePath: 'Pictures/表情包/b21.png',
      mimeType: 'image/png', sizeBytes: 1024, dateAddedMs: 1_727_000_000_000,
    }];
  });
  await page.click('#btn-open-permission');
  await expect.poll(() => page.evaluate(() => globalThis.__FIXTURE_SETTINGS_CALLS)).toBe(1);
  await expect(block).toBeVisible(); // 块保持可再点（D8：denied 钮不禁用）
  await expect(page.locator('#album-open-list')).toContainText('表情包（11 张）'); // 回场刷新链实跑（设计 §1.2）
});

test('B21 partial 态：级别行（宿主 #album-permission）与 B17「添加相册」钮共存', async ({ page }) => {
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'partial', sdkInt: 34 }; });
  await page.goto('/#/import');
  const block = page.locator('#album-permission');
  await expect(block).toBeVisible();
  await expect(block).toContainText('当前权限：选择照片（仅你选中的相册）');
  await expect(block).toContainText('各机型文案可能不同');
  await expect(page.locator('#btn-upgrade-full')).toHaveText('改为「全部允许」');
  await expect(page.locator('#btn-add-album')).toHaveCount(1);
  await expect(page.locator('#scan-status')).not.toContainText('选择照片'); // 状态行归扫描链独占
});

test('B21 partial → full：点「改为「全部允许」」后块与 B17 钮双退场、清单刷新', async ({ page }) => {
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'partial', sdkInt: 34 }; });
  await page.goto('/#/import');
  await expect(page.locator('#album-permission')).toBeVisible();
  await expect(page.locator('#btn-add-album')).toHaveCount(1);
  // 钩切 full = 用户在系统面板里选了「允许全部」（面板弹出面归真机 T-PERM-B 硬门）
  await page.evaluate(() => { globalThis.__FIXTURE_ACCESS = { level: 'full', sdkInt: 34 }; });
  await page.click('#btn-upgrade-full');
  await expect(page.locator('#album-permission')).toHaveCount(0);
  await expect(page.locator('#btn-add-album')).toHaveCount(0);
  await expect(page.locator('#album-open-list .album-row')).toHaveCount(2);
});

test('B21 B17 钮路径升 full：点「添加相册」升全量 ⇒ 权限区块同步退场', async ({ page }) => {
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'partial', sdkInt: 34 }; });
  await page.goto('/#/import');
  await expect(page.locator('#album-permission')).toBeVisible();
  await expect(page.locator('#btn-add-album')).toHaveCount(1);
  await page.evaluate(() => { globalThis.__FIXTURE_ACCESS = { level: 'full', sdkInt: 34 }; });
  await page.click('#btn-add-album');
  await expect(page.locator('#btn-add-album')).toHaveCount(0);
  await expect(page.locator('#album-permission')).toHaveCount(0); // 块随兄弟钮退场（同一 retire 例程）
  await expect(page.locator('#album-open-list .album-row')).toHaveCount(2);
});

test('B21 partial → denied：面板内选「不允许」⇒ 块按 denied 重渲且 B17 钮退场', async ({ page }) => {
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'partial', sdkInt: 34 }; });
  await page.goto('/#/import');
  await expect(page.locator('#album-permission')).toBeVisible();
  await expect(page.locator('#btn-add-album')).toHaveCount(1);
  await page.evaluate(() => { globalThis.__FIXTURE_ACCESS = { level: 'denied', sdkInt: 34 }; });
  await page.click('#btn-upgrade-full');
  await expect(page.locator('#album-permission')).toContainText('去开启权限'); // 按新 level 重渲为 denied 块
  await expect(page.locator('#btn-upgrade-full')).toHaveCount(0);
  await expect(page.locator('#btn-add-album')).toHaveCount(0); // 转非 partial ⇒ B17 钮退场（设计 §1.3）
  await expect(page.locator('#album-open-list .album-row')).toHaveCount(2);
});

test('B21 denied → partial：设置页改选「选择照片」⇒ 块重渲为 partial 且 B17 钮由模块补插', async ({ page }) => {
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'denied', sdkInt: 34 }; });
  await page.goto('/#/import');
  await expect(page.locator('#album-permission')).toBeVisible();
  await expect(page.locator('#btn-add-album')).toHaveCount(0); // denied 态无该钮（设计 §1.6 矩阵）
  // 钩切 partial = 用户在系统设置详情页里改选「选择照片」后返回（设计 §1.2 三选路径）
  await page.evaluate(() => { globalThis.__FIXTURE_ACCESS = { level: 'partial', sdkInt: 34 }; });
  await page.click('#btn-open-permission');
  await expect(page.locator('#album-permission')).toContainText('当前权限：选择照片（仅你选中的相册）');
  await expect(page.locator('#btn-upgrade-full')).toHaveCount(1);
  await expect(page.locator('#btn-add-album')).toHaveCount(1); // 模块按 B17 同款补插（只做节点插入 · 不重发探测）
});

// ———— B32 权限状态感知（#60 · 首进导入页授权后相册清单当刻刷新）————

/** B32 前置：等搜索页首渲落定（启动扫描 await 于首渲前 ⇒ 此后补丁的首个 listAlbums 调用必属导入页） */
async function gotoSearchSettled(page) {
  await page.goto('/');
  await expect(page.locator('#search-input')).toBeVisible();
}

test('B32 AC-3a：#60 首取空 → 授权探测后清单当刻补回（无需点任何钮）', async ({ page }) => {
  await gotoSearchSettled(page);
  await page.evaluate(async () => {
    const { getAlbumSource } = await import('/services/albumSource.js');
    const src = getAlbumSource();
    const real = src.listAlbums;
    let first = true;
    src.listAlbums = async () => { if (first) { first = false; return []; } return real.call(src); };
    location.hash = '#/import';
  });
  await expect(page.locator('h1')).toHaveText('导入');
  await expect(page.locator('#album-open-list .album-row')).toHaveCount(2); // :67 取空 → 探测 full → 门控刷新补回（无修复则恒 0）
});

test('B32 AC-3b：denied 首取空 → 不刷新，保持降级（清单空 + 状态行照常）', async ({ page }) => {
  await page.addInitScript(() => { globalThis.__FIXTURE_ACCESS = { level: 'denied', sdkInt: 34 }; });
  await gotoSearchSettled(page);
  await page.evaluate(async () => {
    const { getAlbumSource } = await import('/services/albumSource.js');
    const src = getAlbumSource();
    const real = src.listAlbums;
    let first = true;
    src.listAlbums = async () => { if (first) { first = false; return []; } return real.call(src); };
    location.hash = '#/import';
  });
  await expect(page.locator('h1')).toHaveText('导入');
  await expect(page.locator('#scan-status')).toHaveText('相册权限被拒绝');
  await expect(page.locator('#album-open-list .album-row')).toHaveCount(0); // denied ⇒ 门控不刷新 ⇒ 保持空
});

test('B32 AC-3c：桥失败零副作用（首取成功 → 探测刷新遇 throw ⇒ 清单保持 / 状态行零写入 / 无未捕获异常）', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(err));
  await gotoSearchSettled(page);
  await page.evaluate(async () => {
    const { getAlbumSource } = await import('/services/albumSource.js');
    const src = getAlbumSource();
    const real = src.listAlbums;
    let first = true;
    src.listAlbums = async () => { if (first) { first = false; return real.call(src); } throw new Error('boom'); };
    location.hash = '#/import';
  });
  await expect(page.locator('h1')).toHaveText('导入');
  await expect(page.locator('#album-open-list .album-row')).toHaveCount(2); // 首取成功；探测 full 刷新遇 throw → try/catch 静默返回 ⇒ 保持
  await expect(page.locator('#scan-status')).not.toContainText('扫描失败'); // 状态行零写入
  expect(errors).toHaveLength(0); // 页面无未捕获异常
});

// ———— B50 图片导入（AC-10：暂存区可累积 + 导入后图库刷新·收尾 publish）————

test('B50 AC-10：连点两次「选择图片」→ 暂存 2 张 → 导入 → 图库卡数 +2', async ({ page }) => {
  await page.goto('/#/import');
  // 设计 §2.7 首行说明句（承诺级：私有副本 + 只标注导入的图）
  await expect(page.locator('#import-panel-desc')).toContainText('原图删了也不影响；只标注你导入的图');
  // 主推路径 = 分享：说明块以纯文字呈现（app 内无法拉起别的 app 的分享面板，故不是按钮）
  await expect(page.locator('#import-share-hint')).toContainText('从相册分享过来');
  await expect(page.locator('#import-share-hint')).toContainText('在相册里全选 → 分享 → 选「表情锦囊」');
  await expect(page.locator('#import-staged-list li')).toHaveCount(0);

  // 两次选图累积（部分 ROM 的 picker 只给单选，暂存区把多次选择攒成一批）
  await page.click('#btn-pick-images');
  await page.click('#btn-pick-images');
  await expect(page.locator('#import-staged-list li')).toHaveCount(2);
  await expect(page.locator('#btn-import-staged')).toHaveText('导入 2 张');

  await page.click('#btn-import-staged');
  await expect(page.locator('#import-progress')).toHaveText('导入完成：新增 2 张 · 已存在 0 张 · 失败 0 张');
  await expect(page.locator('#btn-import-staged')).toBeHidden(); // 成功即清暂存

  // 可见性绑在收尾 publish 上：图库读 store 快照，导入后不刷新则恒 0
  await page.goto('/#/gallery');
  await expect(page.locator('.card')).toHaveCount(2);

  // 刷新仍在（落库 + 私有副本引用持久）：杀进程重进不丢
  await page.reload();
  await expect(page.locator('.card')).toHaveCount(2);
});


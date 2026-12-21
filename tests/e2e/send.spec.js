import { test, expect } from '@playwright/test';
import { rec, seed, typeFast, injectSendBridge, dropSendBridge } from './detailFixtures.js';

/**
 * 发送 e2e（B10 桥化后，设计 AC-3 断言面 + §4 随迁清单 ①-⑩）：注入 source 两桥能力并捕获调用参数
 * （__clipCalls {mediaId,name} / __shareCalls {mediaId}——零字节结构面，载荷不过 JS，原文件 URI 直通）；
 * GIF 文案分派 = __clipMime 桥回真值（1.4）；toast 断言在存续窗口内按文本/类，禁墙钟硬断言（1.6）。
 */

const clipCount = (page) => page.evaluate(() => window.__clipCalls.length);
const shareCount = (page) => page.evaluate(() => window.__shareCalls.length);
const lastClip = (page) => page.evaluate(() => window.__clipCalls.at(-1));
const lastShare = (page) => page.evaluate(() => window.__shareCalls.at(-1));

test('点图=复制三面（搜索卡图 / gallery 卡图 / 详情图+按钮）：桥捕获恰各 1 · 参数恰{mediaId,name} · toast；HEIC 登记面同链并入', async ({ page }) => {
  await page.goto('/');
  await seed(page, [
    rec('m:1', { tags: ['皮卡丘'] }),
    rec('m:2', { mimeType: 'image/heic' }), // 登记 mime 撒谎面（真实 HEIC 同形）——桥链不信登记值
  ]);
  await injectSendBridge(page);
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-results .card[data-id="m:1"]')).toHaveCount(1);
  await page.locator('#search-results .card[data-id="m:1"] img').click();
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴');
  await expect.poll(() => clipCount(page)).toBe(1);
  expect(await lastClip(page)).toEqual({ mediaId: 10001, name: 'm:1.png' }, '桥入参仅 mediaId/name（零字节）');
  await page.goto('/#/gallery');
  await page.locator('.card[data-id="m:1"] img').click();
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴');
  await expect.poll(() => clipCount(page)).toBe(2);
  await page.locator('.card[data-id="m:2"] img').click();
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴', 'HEIC 登记面与 PNG 同链同 toast（无解码面）');
  await expect.poll(() => clipCount(page)).toBe(3);
  expect(await lastClip(page)).toEqual({ mediaId: 10002, name: 'm:2.png' });
  await page.goto('/#/detail/m:1');
  await page.locator('#detail-image').click();
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴');
  await page.locator('#btn-copy').click();
  await expect.poll(() => clipCount(page)).toBe(5);
  expect(await lastClip(page)).toEqual({ mediaId: 10001, name: 'm:1.png' });
});

test('按钮排除守卫负向（F4）：点 .btn-share/.btn-detail 后复制桥零捕获；详情入口 .btn-detail → hash 编码往返 + 三件套；B70 详情页 #btn-remove 不触发复制', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  await page.locator('.card[data-id="m:1"] .btn-share').click();
  await expect(page.locator('#send-toast')).toHaveText('已分享');
  expect(await clipCount(page)).toBe(0, '.btn-share 不触发复制');
  await page.locator('.card[data-id="m:1"] .btn-detail').click();
  await expect(page).toHaveURL(/#\/detail\/m%3A1$/);
  await expect(page.locator('h1')).toHaveText('图片详情');
  await expect(page.locator('#detail-image[data-media-id]')).toHaveCount(1);
  await expect(page.locator('#detail-tags')).toHaveValue('');
  expect(await clipCount(page)).toBe(0, '.btn-detail 不触发复制');
  // B70：移除入口已搬到详情页 —— 进详情点 #btn-remove，语义不变（不触发复制）
  await page.goto('/#/detail/m%3A1');
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#btn-remove').click();
  await expect(page).toHaveURL(/#\/gallery$/);          // 移除后回图库
  await expect(page.locator('.card[data-id="m:1"]')).toHaveCount(0);
  expect(await clipCount(page)).toBe(0, '#btn-remove 不触发复制');
});

test('卡体非图区=复制（§9 语义面）：点卡图以外的卡体非按钮区 → 复制桥捕获 1 次', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', { tags: ['皮卡丘'] })]);
  await injectSendBridge(page);
  await typeFast(page, ['皮卡丘']);
  await expect(page.locator('#search-results .card[data-id="m:1"]')).toHaveCount(1);
  await page.locator('#search-results .card[data-id="m:1"] .tag-row').click();
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴');
  await expect.poll(() => clipCount(page)).toBe(1);
});

test('分享主链：卡上 .btn-share 与详情 #btn-share → shareImage 桥参数恰{mediaId} + toast「已分享」', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  await page.locator('.card[data-id="m:1"] .btn-share').click();
  await expect(page.locator('#send-toast')).toHaveText('已分享');
  await expect.poll(() => shareCount(page)).toBe(1);
  expect(await lastShare(page)).toEqual({ mediaId: 10001 }, '桥入参仅 mediaId（零字节）');
  await page.goto('/#/detail/m:1');
  await page.locator('#btn-share').click();
  await expect(page.locator('#send-toast')).toHaveText('已分享');
  await expect.poll(() => shareCount(page)).toBe(2);
});

test('分享分支：不注入 shareImage→「分享不可用，请用复制」· 桥 ESHARE→同 · 非 ESHARE reject→「分享失败，请用复制」（均 .error）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  const btn = page.locator('.card[data-id="m:1"] .btn-share');
  await dropSendBridge(page); // 能力缺失形态（fixture 源不实现两能力，D8）
  await btn.click();
  await expect(page.locator('#send-toast')).toHaveText('分享不可用，请用复制');
  await expect(page.locator('#send-toast')).toHaveClass(/error/);
  expect(await shareCount(page)).toBe(0, '能力缺失 → 桥零调用');
  await injectSendBridge(page);
  await page.evaluate(() => { window.__shareMode = 'eshare'; });
  await btn.click();
  await expect(page.locator('#send-toast')).toHaveText('分享不可用，请用复制');
  await expect(page.locator('#send-toast')).toHaveClass(/error/);
  expect(await shareCount(page)).toBe(1, 'ESHARE 分支桥已调用');
  await page.evaluate(() => { window.__shareMode = 'reject'; });
  await btn.click();
  await expect(page.locator('#send-toast')).toHaveText('分享失败，请用复制');
  await expect(page.locator('#send-toast')).toHaveClass(/error/);
  expect(await shareCount(page)).toBe(2);
});

test('GIF：桥回真 mime=image/gif → copyGif 引导前置 toast + 桥参数 · 分享桥参数 · 复制桥拒→copyFail .error', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1', {
    mimeType: 'image/gif',
    ref: { albumId: '1001', mediaStoreId: 10001, relativePath: 'Pictures/GIF精选/滚动_011.gif', displayName: '滚动_011.gif' },
  })]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  await page.evaluate(() => { window.__clipMime = 'image/gif'; });
  await page.locator('.card[data-id="m:1"] img').click();
  await expect(page.locator('#send-toast'))
    .toHaveText('已复制 GIF，回微信长按粘贴；若粘贴后不动，请用「分享」发原图');
  await expect.poll(() => clipCount(page)).toBe(1);
  expect(await lastClip(page)).toEqual({ mediaId: 10001, name: '滚动_011.gif' }, 'GIF 同链零字节参数');
  await page.locator('.card[data-id="m:1"] .btn-share').click();
  await expect.poll(() => shareCount(page)).toBe(1);
  expect(await lastShare(page)).toEqual({ mediaId: 10001 });
  await page.evaluate(() => { window.__clipMode = 'reject'; });
  await page.locator('.card[data-id="m:1"] img').click();
  await expect(page.locator('#send-toast')).toHaveText('复制失败，请用「分享」发送');
  await expect(page.locator('#send-toast')).toHaveClass(/error/);
});

test('失败兜底：桥 ECLIP 拒 / 能力缺失 →「复制失败，请用「分享」发送」· 桥 ENOENT →「图片读取失败，无法发送」', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  const img = page.locator('.card[data-id="m:1"] img');
  await page.evaluate(() => { window.__clipMode = 'reject'; });
  await img.click();
  await expect(page.locator('#send-toast')).toHaveText('复制失败，请用「分享」发送');
  await expect(page.locator('#send-toast')).toHaveClass(/error/);
  await dropSendBridge(page); // 能力缺失形态（原 ClipboardItem 缺失随迁面）
  await img.click();
  await expect(page.locator('#send-toast')).toHaveText('复制失败，请用「分享」发送');
  await expect(page.locator('#send-toast')).toHaveClass(/error/);
  expect(await clipCount(page)).toBe(1, '能力缺失 → 桥零新调用（与上一步 ECLIP 拒可区分）');
  await injectSendBridge(page); // 桥读取类错（原 readMedia 拒随迁面 → 同文案）
  await page.evaluate(() => { window.__clipMode = 'enoent'; });
  await img.click();
  await expect(page.locator('#send-toast')).toHaveText('图片读取失败，无法发送');
  await expect(page.locator('#send-toast')).toHaveClass(/error/);
});

test('桥读取类错误分流：复制/分享 enoent·eaccess 两码 →「图片读取失败，无法发送」（.error，两桥同文案）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  const img = page.locator('.card[data-id="m:1"] img');
  const btn = page.locator('.card[data-id="m:1"] .btn-share');
  for (const mode of ['enoent', 'eaccess']) {
    await page.evaluate((m) => { window.__clipMode = m; }, mode);
    await img.click();
    await expect(page.locator('#send-toast')).toHaveText('图片读取失败，无法发送');
    await expect(page.locator('#send-toast')).toHaveClass(/error/);
    await page.evaluate((m) => { window.__shareMode = m; }, mode);
    await btn.click();
    await expect(page.locator('#send-toast')).toHaveText('图片读取失败，无法发送');
    await expect(page.locator('#send-toast')).toHaveClass(/error/);
  }
  expect(await clipCount(page)).toBe(2, '读取类错两码各 1 次桥调用');
  expect(await shareCount(page)).toBe(2, '读取类错两码各 1 次桥调用');
});

test('双路径离线：阻断非本机路由 → 复制与分享两桥照常（零网络，REQ 5.1）', async ({ page }) => {
  await page.route('**/*', (route) => {
    const { hostname } = new URL(route.request().url());
    return ['127.0.0.1', 'localhost'].includes(hostname) ? route.continue() : route.abort();
  });
  await page.goto('/');
  await seed(page, [rec('m:1')]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  await page.locator('.card[data-id="m:1"] img').click();
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴');
  await expect.poll(() => clipCount(page)).toBe(1);
  expect(await lastClip(page)).toEqual({ mediaId: 10001, name: 'm:1.png' });
  await page.locator('.card[data-id="m:1"] .btn-share').click();
  await expect(page.locator('#send-toast')).toHaveText('已分享');
  await expect.poll(() => shareCount(page)).toBe(1);
  expect(await lastShare(page)).toEqual({ mediaId: 10001 });
});

test('边界：连点两次复制桥 2 次捕获且单一 toast 无残留 · 复制在途切页 toast 挂 body 仍在 · 非 done 记录可发（D10）', async ({ page }) => {
  await page.goto('/');
  await seed(page, [rec('m:1'), rec('m:2', { status: 'pending' })]);
  await injectSendBridge(page);
  await page.goto('/#/gallery');
  const img = page.locator('.card[data-id="m:1"] img');
  await img.click();
  await img.click();
  await expect.poll(() => clipCount(page)).toBe(2, '连点各自独立桥调用（后者覆盖剪贴板）');
  await expect(page.locator('#send-toast')).toHaveCount(1, '单一提示机制，无残留状态');
  await page.locator('.card[data-id="m:1"] img').click();
  await page.click('a[href="#/settings"]');
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴', '提示挂 body，切页不销毁');
  await page.goto('/#/detail/m:2');
  await expect(page.locator('#btn-save')).toHaveCount(0, 'pending 保存面仍只读');
  await page.locator('#btn-copy').click();
  await expect(page.locator('#send-toast')).toHaveText('已复制，回微信长按粘贴');
  await page.locator('#btn-share').click();
  await expect(page.locator('#send-toast')).toHaveText('已分享');
  await expect.poll(() => shareCount(page)).toBe(1, '分享行改桥参数（⑩ 随迁清单）');
  expect(await lastShare(page)).toEqual({ mediaId: 10002 });
});

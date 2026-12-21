import { test, expect } from '@playwright/test';
import { routeManifest, drive } from './updateFixtures.js';
import { announcementHash } from '../../src/services/announcement.js';

/**
 * B54 远程公告 e2e（设计档 §5 AC-1~AC-4 + §6 边界行）：面板顶部一条纯文字 + × 关闭 + 同内容关过不再出现 +
 * 内容变则再出。清单走 updateFixtures 的 page.route（`routeManifest` 内部已 `manifest(over)` 包裹）；
 * 换注入文案前先用 `page.unroute` 清掉清单路由再重新注册，不依赖路由匹配顺序。
 * `drive(page)` = window.__updateCheck 能力注入驱动。
 * localStorage 每用例来自 storageState（只种 sv.onboarded，不含 sv.announcementDismissed）⇒ 用例间零串味。
 */

const A = '今晚 22:00 停机维护';
const A2 = '今晚 23:00 停机维护'; // 只改一个字符（AC-4 的「内容变化则重新出现」）

test('有公告：清单带 announcement ⇒ 面板顶部显示该文案（与版本行同源不互扰）', async ({ page }) => {
  await routeManifest(page, { announcement: A });
  await page.goto('/');
  await drive(page);
  await page.click('#btn-notice');
  await expect(page.locator('#notice-announce')).toBeVisible();
  await expect(page.locator('#notice-announce-body')).toHaveText(A);
  await expect(page.locator('#btn-announce-dismiss')).toBeVisible();
  await expect(page.locator('#notice-version')).toContainText('999.0.1'); // 版本行口径不变
  await expect(page.locator('#notice-panel')).toContainText('关于与支持'); // 公告插在分组行之上，不挤掉既有行
});

test('无公告：缺字段 / 空串 / 纯空白 三态 ⇒ 公告块与 × 双隐藏', async ({ page }) => {
  await page.goto('/');
  for (const over of [{}, { announcement: '' }, { announcement: '   ' }]) {
    await page.unroute('**/version.json'); // 先清上一轮注册，不依赖路由匹配顺序
    await routeManifest(page, over);
    await drive(page);
    await page.click('#btn-notice'); // 开面板（此时才 refreshLatest）
    await expect(page.locator('#notice-panel')).toBeVisible(); // 防「面板没开 ⇒ 一切隐藏」的假绿
    await expect(page.locator('#notice-announce')).toBeHidden();
    await expect(page.locator('#btn-announce-dismiss')).toBeHidden(); // 逐元素 [hidden] 规则缺位时它会露出
    await page.click('#btn-notice'); // 收起，进入下一态
    await expect(page.locator('#notice-panel')).toBeHidden();
  }
});

test('关掉：点 × 立即隐藏 + 写 64 位哈希，reload 后同文案不再出现', async ({ page }) => {
  await routeManifest(page, { announcement: A });
  await page.goto('/');
  await drive(page);
  await page.click('#btn-notice');
  await expect(page.locator('#notice-announce')).toBeVisible();
  await page.click('#btn-announce-dismiss');
  await expect(page.locator('#notice-announce')).toBeHidden(); // 立即隐藏（决策 5）
  const h = await page.evaluate(() => localStorage.getItem('sv.announcementDismissed'));
  expect(h).toMatch(/^[0-9a-f]{64}$/);

  await page.reload();
  await drive(page);
  await page.click('#btn-notice');
  await expect(page.locator('#notice-panel')).toBeVisible();
  await expect(page.locator('#notice-announce')).toBeHidden(); // 同内容关过 ⇒ 不再出
});

test('改内容：A 关过后换 A′ ⇒ 重新出现且哈希变化（点× 收起 重开序列）', async ({ page }) => {
  await routeManifest(page, { announcement: A });
  await page.goto('/');
  await drive(page);
  await page.click('#btn-notice'); // ① 开面板
  await expect(page.locator('#notice-announce-body')).toHaveText(A);
  await page.click('#btn-announce-dismiss'); // ② 关掉旧文案
  await expect(page.locator('#notice-announce')).toBeHidden();
  const h1 = await page.evaluate(() => localStorage.getItem('sv.announcementDismissed'));
  expect(h1).toMatch(/^[0-9a-f]{64}$/);
  await page.click('#btn-notice'); // ③ 收起（面板仍开着时点入口 = 收起，不触发 refreshLatest）
  await expect(page.locator('#notice-panel')).toBeHidden();

  await page.unroute('**/version.json'); // 清掉 A 的路由，不依赖匹配顺序
  await routeManifest(page, { announcement: A2 }); // ④ 换注入文案
  await drive(page);
  await page.click('#btn-notice'); // ⑤ 真刷新
  await expect(page.locator('#notice-announce')).toBeVisible();
  await expect(page.locator('#notice-announce-body')).toHaveText(A2);
  await page.click('#btn-announce-dismiss'); // ⑥ 再关掉 A′ —— 存储只在点 × 时写（syncAnnouncement 零存储写）
  await expect(page.locator('#notice-announce')).toBeHidden();
  const h2 = await page.evaluate(() => localStorage.getItem('sv.announcementDismissed'));
  expect(h2).toMatch(/^[0-9a-f]{64}$/);
  expect(h1).toBe(announcementHash(A)); // 存储值 = 内容指纹（非常量）
  expect(h2).toBe(announcementHash(A2));
  expect(h2).not.toBe(h1);
});

test('改内容-同文案重开：新页面注入同一 A ⇒ 关过仍隐藏（条目③前半）', async ({ page }) => {
  await routeManifest(page, { announcement: A });
  await page.goto('/');
  await drive(page);
  await page.click('#btn-notice');
  await expect(page.locator('#notice-announce')).toBeVisible();
  await page.click('#btn-announce-dismiss');
  await expect(page.locator('#notice-announce')).toBeHidden();
  await page.click('#btn-notice'); // 收起
  await expect(page.locator('#notice-panel')).toBeHidden();
  await page.click('#btn-notice'); // 同内容重开（真刷新）⇒ 仍隐藏；全程不 reload、不手清键
  await expect(page.locator('#notice-panel')).toBeVisible();
  await expect(page.locator('#notice-announce')).toBeHidden();
});

test('窄视口长文：2000 字单段 ⇒ 正文块内滚动、× 仍在视口、nav 无横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 411, height: 823 });
  const long = '公告'.repeat(1000); // 2000 字单段中文
  await routeManifest(page, { announcement: long });
  await page.goto('/');
  await drive(page);
  await page.click('#btn-notice');
  await expect(page.locator('#notice-announce-body')).toHaveText(long);
  const m = await page.evaluate(() => {
    const body = document.getElementById('notice-announce-body');
    const nav = document.getElementById('nav');
    const box = document.getElementById('btn-announce-dismiss').getBoundingClientRect();
    return {
      bodyScrolls: body.scrollHeight > body.clientHeight,
      bodyHeight: body.clientHeight,
      navNoOverflow: nav.scrollWidth <= nav.clientWidth,
      box: { top: box.top, bottom: box.bottom, left: box.left, right: box.right },
    };
  });
  expect(m.bodyScrolls, '正文块内滚动（max-height: 30vh + overflow-y: auto）').toBe(true);
  expect(m.bodyHeight).toBeLessThanOrEqual(Math.ceil(823 * 0.3) + 1); // 30vh 上限生效
  expect(m.navNoOverflow, 'nav 无横向溢出（overflow-wrap: anywhere）').toBe(true);
  expect(m.box.top).toBeGreaterThanOrEqual(0);
  expect(m.box.bottom).toBeLessThanOrEqual(823);
  expect(m.box.left).toBeGreaterThanOrEqual(0);
  expect(m.box.right).toBeLessThanOrEqual(411);
  await expect(page.locator('#btn-rerun-guide')).toBeVisible(); // 面板其余行未被顶出
});

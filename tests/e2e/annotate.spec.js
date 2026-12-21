import { test, expect } from '@playwright/test';
import { openAlbums } from './importFixtures.js';

/** 合法标注响应体（三件套 JSON） */
const OK_BODY = JSON.stringify({
  choices: [{ message: { content: JSON.stringify({ tags: ['摸鱼', '打工人'], description: '上班偷偷刷手机的自我写照', ocr: '上班使我快乐' }) } }],
});

/** 三字段填齐后保存（validateConfig 需双组合法；baseUrl 指向本机防真实外呼） */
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

/**
 * B40：在页内驱动产品同一实例的可见性闸门 `setHidden`（AC-I7）。
 * URL 取得方式 = 从页面入口 `script[type=module]`（= `src/main.js`）的模块 URL 派生同源 specifier——
 * 不得自拟 specifier（解析出不同 URL 会取到第二个模块实例 ⇒ 隐藏打不到产品实例 ⇒ 假绿）。
 */
async function setHiddenViaProduct(page, next) {
  await page.evaluate(async (hidden) => {
    const entry = new URL(document.querySelector('script[type="module"][src]').getAttribute('src'), location.href).href;
    const mod = await import(new URL('./services/annotateVisibility.js', entry).href);
    mod.setHidden(hidden);
  }, next);
}

test('自动开标：保存配置进标注页 → 12/12 · 失败 0 · 「标注完成」· GIF 请求体 data:image/gif;base64,', async ({ page }) => {
  await openAlbums(page); // B18 前置：双箱勾选+扫描 → 12 pending（此后才有配置面，boot kick 零外呼）
  let calls = 0;
  const gifUrls = [];
  await page.route('**/chat/completions', async (route) => {
    calls += 1;
    for (const part of route.request().postDataJSON().messages[1].content) {
      if (part.type === 'image_url' && part.image_url.url.startsWith('data:image/gif;base64,')) {
        gifUrls.push(part.image_url.url);
      }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');

  await expect(page.locator('#annotate-progress')).toHaveText('12/12');
  await expect(page.locator('#annotate-failed')).toHaveText('失败 0');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
  expect(calls).toBe(12, '12 条 pending 各一次调用');
  expect(gifUrls.length).toBe(2, 'fixture 2 张 GIF 原样送模型');
});

test('失败与一键重试：2 张 HTTP 400 → 失败 2；mock 转成功 → 重试 → 失败 0 且 12/12', async ({ page }) => {
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 pending
  // 按 payload 持久黑名单（B8 补跑轮随迁）：首轮头 2 张不同图恒 400 → 补跑轮再败仍失败 2（中间态稳定可观测）；
  // 旧实现 failBudget 按调用计数耗尽，补跑轮里 2 张被自动救回 → 「失败 2」闪没，断言永不中
  const blacklist = new Set();
  let broken = true;
  await page.route('**/chat/completions', async (route) => {
    const url = route.request().postDataJSON().messages[1].content
      .find((part) => part.type === 'image_url').image_url.url;
    if (broken && (blacklist.has(url) || blacklist.size < 2)) {
      blacklist.add(url);
      await route.fulfill({ status: 400, contentType: 'application/json', body: '{}' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');

  await expect(page.locator('#annotate-failed')).toHaveText('失败 2');
  await expect(page.locator('#annotate-progress')).toHaveText('10/12');

  await expect(page.locator('#btn-retry-failed')).toBeEnabled();
  broken = false; // mock 转成功 → 手动一键重试（按钮测点不回退）
  await page.click('#btn-retry-failed');
  await expect(page.locator('#annotate-failed')).toHaveText('失败 0');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
});

test('断网排队等网（REQ 5.1 · B34 冷却自愈优先）：route abort → 冷却阶梯耗尽后进「已暂停」+#btn-resume 可见、失败数不增加；修复后点继续续跑', async ({ page }) => {
  test.slow(); // B34：可见暂停改由闸门边界口径触发（3 轮半开探测全败：≈ 2+4+8 s 冷却）——放宽等待
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 pending
  let broken = true;
  await page.route('**/chat/completions', async (route) => {
    if (broken) return route.abort('connectionfailed');
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');

  // 机制迁移（B34 §2.5/§2.7）：不再「单图耗尽即暂停」——先按尝试判熔断 ⇒ 冷却 + 半开探测自愈，
  // 冷却阶梯耗尽（3 轮探测全败）才落边界可见暂停；全程失败不落 failed（条目回 pending）
  await expect(page.locator('#annotate-status')).toContainText('已暂停', { timeout: 60000 });
  await expect(page.locator('#btn-resume')).toBeVisible();
  await expect(page.locator('#annotate-failed')).toHaveText('失败 0', '排队等网不计失败');

  // 恢复：mock 转成功 → 点「继续标注」→ 幂等 kick 续跑至清空（会话级冷却到期后自愈）
  broken = false;
  await page.click('#btn-resume');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12', { timeout: 30000 });
  await expect(page.locator('#annotate-failed')).toHaveText('失败 0');
});

test('online 事件自动补标（REQ 5.1 · B34 冷却自愈优先）：断网 → 冷却阶梯耗尽进「已暂停」→ mock 恢复 → 派发 online → 零点击续跑清空', async ({ page }) => {
  test.slow(); // B34：同断网用例——可见暂停须等冷却阶梯走完（≈ 2+4+8 s）
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 pending
  let broken = true;
  await page.route('**/chat/completions', async (route) => {
    if (broken) return route.abort('connectionfailed');
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-status')).toContainText('已暂停', { timeout: 60000 });

  broken = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#annotate-progress')).toHaveText('12/12', { timeout: 30000 });
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
});

test('降速可见（B34 §2.6）：首波全失败 → 连败由构造成立 ⇒ 熔断进冷却，状态行追加「服务端偏慢已降速」', async ({ page }) => {
  await openAlbums(page); // B18 前置：同上登记 12 pending
  const PENDING = 12; // 待标张数 = 首波外呼数（须 ≥ NET_TRIP = 5）
  let n = 0;
  await page.route('**/chat/completions', async (route) => {
    n += 1;
    // 确定性口径（设计 §6 AC-I13）：全部首试外呼为网络类失败，成功只在重试（首波之后）放行
    // ⇒ 前 5 次结算必为失败（NET_TRIP 由构造成立），不依赖任何固定墙钟等待
    if (n <= PENDING) return route.abort('connectionfailed');
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');

  // 熔断 ⇒ 冷却中（limit 已降档 · slow）+ 重试条目完成并 publish ⇒ 状态行带降速锚（设计 §2.6）
  // 注：预算 = 12 + max(8, 3) = 20 < 首波 12 + 成功重试 12 ⇒ 预算先耗尽、余项留 pending ⇒ 只断言降速锚（设计 §6）
  // 「降速」行只在预算耗尽前的 running 窗口短暂出现（随后即转终态行），故用紧凑轮询采样（采样间隔 ≠ 墙钟等待）
  await expect
    .poll(() => page.locator('#annotate-status').textContent(), { timeout: 20000, intervals: [100] })
    .toContain('服务端偏慢已降速');
});

test('B40 AC-I7① 跑批中隐藏：setHidden(true) ⇒ 状态行翻「已暂停」+#btn-resume 可见；可见后同一 run 续跑至 12/12', async ({ page }) => {
  await openAlbums(page); // 12 pending
  let release;
  const hold = new Promise((res) => { release = res; });
  let calls = 0;
  await page.route('**/chat/completions', async (route) => {
    calls += 1;
    await hold; // 全部停在途中（跑到完成前）——由测试放行
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');
  await expect.poll(() => calls, { timeout: 15000 }).toBeGreaterThan(0); // 起跑（有在途）

  await setHiddenViaProduct(page, true);
  // 「驱动生效」断言（必写 · 防假绿）：先断隐藏已作用到产品实例
  await expect(page.locator('#annotate-status')).toContainText('已暂停');
  await expect(page.locator('#btn-resume')).toBeVisible();

  release();
  await setHiddenViaProduct(page, false);
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
  expect(calls, '每张恰一次（同一 run · 零第二轮跑批）').toBe(12);
});

test('B40 AC-I7② 完成后隐藏：12 张跑完后再 setHidden(true) ⇒ 状态行仍落完成行（不谎报「已暂停」）', async ({ page }) => {
  await openAlbums(page);
  await page.route('**/chat/completions', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY }));

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');

  await setHiddenViaProduct(page, true);
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
  await expect(page.locator('#annotate-status')).not.toContainText('已暂停');
  await setHiddenViaProduct(page, false);
});

test('手动扫描后 kick（D2 触发点）：导入页点扫描 → 后台自动标注 12 张', async ({ page }) => {
  await openAlbums(page); // B18「先勾再扫」：前置登记 12（无配置零外呼），配置后的手动扫描 = 首个 kick
  let calls = 0;
  await page.route('**/chat/completions', async (route) => {
    calls += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.click('a[href="#/import"]');
  await page.click('#btn-scan');
  await expect.poll(() => calls, { timeout: 15000 }).toBe(12, '手动扫描后 kick 推进');
});

test('配置无效 401：状态行「已暂停：Key 无效或过期，修复后点「继续」」', async ({ page }) => {
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 pending（401 暂停才有面可断）
  await page.route('**/chat/completions', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: '{}' }));

  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');

  await expect(page.locator('#annotate-status')).toHaveText('已暂停：Key 无效或过期，修复后点「继续」', '状态行按 §9 文案映射');
  await expect(page.locator('#annotate-failed')).toHaveText('失败 0');
});

test('空态（drop-all 钩）：.empty 含「没有待标注任务」', async ({ page }) => {
  await page.addInitScript(() => {
    globalThis.__FIXTURE_DROP = Array.from({ length: 12 }, (_, i) => 10001 + i);
  });
  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');

  await expect(page.locator('.empty')).toContainText('没有待标注任务');
  await expect(page.locator('#annotate-progress')).toHaveText('0/0');
});

test('未配置用户进页：状态行提示去设置页且零外呼', async ({ page }) => {
  let calls = 0;
  await page.route('**/chat/completions', async (route) => {
    calls += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });
  await page.goto('/#/annotate');

  await expect(page.locator('#annotate-status'))
    .toHaveText('未配置 Vision：请在设置页保存 API 地址与模型名');
  expect(calls).toBe(0, '预检阻断零外呼');
});

test('自动开标零操作（REQ 3.4）：保存配置 reload 后后台 kick 零点击标完', async ({ page }) => {
  await openAlbums(page); // B18 前置：缺省不勾下先勾选+扫描登记 12 pending
  let calls = 0;
  await page.route('**/chat/completions', async (route) => {
    calls += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await saveVisionConfig(page);
  await page.reload();
  await expect.poll(() => calls, { timeout: 15000 }).toBe(12, '启动 kick 后台推进，用户零操作');

  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
});

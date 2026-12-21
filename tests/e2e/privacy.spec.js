import { test, expect } from '@playwright/test';
import { openAlbums } from './importFixtures.js';

/**
 * 隐私边界 e2e（B18 · docs/design/v1-privacy-boundary-design.md §4.2 / AC-2~AC-7）：
 * 会诊 4 条字面用例（AC-4/AC-5/AC-6）+ 知情行 / 承诺句2 / 分享随关（AC-2/AC-3/AC-7）。
 * 前置一律走 openAlbums（真实勾选+扫描路径 · D9）；B = 1002「GIF 精选」（mediaId 10011/10012），
 * A = 1001「表情包」（mediaId 10001-10010）。fetch 观测面 = chat/completions 路由计数。
 */

/** 合法标注响应体（三件套 JSON · annotate.spec 同款——12 张同词，搜共词全命中） */
const OK_BODY = JSON.stringify({
  choices: [{ message: { content: JSON.stringify({ tags: ['摸鱼', '打工人'], description: '上班偷偷刷手机的自我写照', ocr: '上班使我快乐' }) } }],
});

/** 三字段填齐后保存（validateConfig 需双组合法；baseUrl 指向本机防真实外呼 · annotate.spec 同款） */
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

/** 请求体首张图 → mediaId（fixture 字节 fixture-media:<id> · search.spec 同款解析） */
function mediaIdOf(route) {
  const b64 = route.request().postDataJSON().messages[1].content
    .find((p) => p.type === 'image_url').image_url.url.split(',')[1];
  return Number(atob(b64).split(':')[1]);
}

const A_MEDIA = (id) => id <= 10010; // 表情包域
const B_MEDIA = (id) => id >= 10011; // GIF 精选域

test('取消 B 后 kick 零 fetch 含 B mediaId', async ({ page }) => {
  const fetched = [];
  await page.route('**/chat/completions', async (route) => {
    fetched.push(mediaIdOf(route));
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await openAlbums(page); // 双箱勾选 + 扫描 → 12 pending（B 两图在列）
  await page.locator('.album-open[data-album-id="1002"]').uncheck(); // 取消 B：change 写穿 open:false
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');

  await saveVisionConfig(page); // 本跳转 boot kick 无配置 → 预检挡下零外呼
  await page.click('a[href="#/annotate"]'); // 进页 kick（触发点三）

  await expect(page.locator('#annotate-progress')).toHaveText('10/10', '进度分母只数开放域（D5）');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
  expect(fetched.filter(B_MEDIA)).toEqual([], '取消的 B 相册零 fetch');
  expect(new Set(fetched.filter(A_MEDIA)).size).toBe(10, '开放域 A 10 张各取一次');
});

test('failed 取消后 retry 零新增', async ({ page }) => {
  const failIds = new Set([10001, 10011, 10012]); // A 败 1 + B 败 2
  const fetched = [];
  await page.route('**/chat/completions', async (route) => {
    const id = mediaIdOf(route);
    fetched.push(id);
    if (failIds.has(id)) {
      await route.fulfill({ status: 400, contentType: 'application/json', body: '{}' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await openAlbums(page);
  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');

  // run 1（B 开放）：12 全试 + 补跑一轮 → 恰 3 败
  await expect(page.locator('#annotate-progress')).toHaveText('9/12');
  await expect(page.locator('#annotate-failed')).toHaveText('失败 3');
  await expect(page.locator('#annotate-status')).toHaveText('标注结束：完成 9/12，失败 3');

  // 取消 B（hash 切页零 kick）→ 重进标注页 = run 2：补跑只翻开放域
  await page.click('a[href="#/import"]');
  await page.locator('.album-open[data-album-id="1002"]').uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-status')).toHaveText('标注结束：完成 9/10，失败 1', '计数过滤：B 的 2 败不入账');
  await expect(page.locator('#annotate-failed')).toHaveText('失败 1');

  // 一键重试：开放域 10001 翻回并成功；关相册 failed 零翻转零 fetch
  const snapshot = fetched.length;
  failIds.delete(10001); // 开放域本次转成功
  await page.click('#btn-retry-failed');
  await expect(page.locator('#annotate-failed')).toHaveText('失败 0');
  await expect(page.locator('#annotate-progress')).toHaveText('10/10');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');
  expect(fetched.slice(snapshot)).toEqual([10001], 'retry 仅开放域一条 · B 零新增');
});

test('双相册 done 取消 B → 搜索全属 A', async ({ page }) => {
  await page.route('**/chat/completions', async (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY }));

  await openAlbums(page);
  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');
  await expect(page.locator('#annotate-status')).toContainText('标注完成');

  // 标注 publish 即回灌 store.stickers（B19 ②）：标完免刷新，直跳检索读到 done 新值

  // 全域可搜：12 条 done 全命中
  await page.click('a[href="#/search"]');
  await page.fill('#search-input', '摸鱼');
  await expect(page.locator('#search-count')).toHaveText('12 个结果');

  // 取消 B → 重搜 → 10 条全属 A（B 的 done 检索隐藏）
  await page.click('a[href="#/import"]');
  await page.locator('.album-open[data-album-id="1002"]').uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');

  await page.click('a[href="#/search"]');
  await page.fill('#search-input', '摸鱼');
  await expect(page.locator('#search-count')).toHaveText('10 个结果');
  const ids = await page.locator('#search-results .card[data-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.id));
  expect(ids).toHaveLength(10);
  expect(ids.filter((id) => B_MEDIA(Number(id.split(':')[1])))).toEqual([], '结果零 B mediaId');
  expect(ids.filter((id) => A_MEDIA(Number(id.split(':')[1])))).toHaveLength(10, '全部属 A');
});

test('取消→重勾恢复可搜且 fetch 计数不增', async ({ page }) => {
  let calls = 0;
  await page.route('**/chat/completions', async (route) => {
    calls += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY });
  });

  await openAlbums(page);
  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');
  expect(calls).toBe(12, '双箱标完恰 12 次');
  const doneCalls = calls;

  // 标注 publish 即回灌 store.stickers（B19 ②）：取消 B 后直跳检索读到回灌新值，零刷新

  // 取消 B → 检索 10（B 的 done 隐藏 · 留库不删）
  await page.click('a[href="#/import"]');
  await page.locator('.album-open[data-album-id="1002"]').uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await page.click('a[href="#/search"]');
  await page.fill('#search-input', '摸鱼');
  await expect(page.locator('#search-count')).toHaveText('10 个结果');

  // 重勾 B → 启动 kick（触发点一）全程零新 fetch → 检索 12 恢复
  await page.click('a[href="#/import"]');
  await page.locator('.album-open[data-album-id="1002"]').check();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await page.reload(); // boot kick：done 全终态 → 零 pending 零 fetch
  await page.click('a[href="#/search"]');
  await page.fill('#search-input', '摸鱼');
  await expect(page.locator('#search-count')).toHaveText('12 个结果');
  expect(calls).toBe(doneCalls, '重勾 + 启动 kick fetch 计数不增');
});

test('知情行：#album-open-note 承诺句1 逐字 · 紧邻清单上方（AC-2）', async ({ page }) => {
  await page.goto('/#/import');
  await expect(page.locator('#album-open-note'))
    .toHaveText('勾中的相册（以及你导入的图），图片才会传给大模型标注。');
  // 清单上方位置 = #album-open-list 的前邻元素即知情行
  const prevId = await page.locator('#album-open-list')
    .evaluate((el) => el.previousElementSibling?.id ?? '');
  expect(prevId).toBe('album-open-note');
});

test('问号气泡追加承诺句2 逐字 · 既有两行仍在（AC-3）', async ({ page }) => {
  await page.goto('/#/import');
  await page.click('#btn-help-import');
  const body = page.locator('#help-import');
  await expect(body).toBeVisible();
  await expect(body).toContainText('只有你导入的图，才会传给大模型标注；没导入的图，app 不读、不传。已发出的标注请求无法撤回。');
  // B16 既有两行字面零迁移
  await expect(body).toContainText('只扫勾中的相册。');
  await expect(body).toContainText('启动自动扫一次，点「立即扫描」手动来，勾选下次扫描生效。');
});

test('详情可看 · 分享随关：关相册三件套可看 + 复制在位零分享 · 重勾恢复分享钮（AC-7）', async ({ page }) => {
  await page.route('**/chat/completions', async (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: OK_BODY }));

  await openAlbums(page);
  await saveVisionConfig(page);
  await page.click('a[href="#/annotate"]');
  await expect(page.locator('#annotate-progress')).toHaveText('12/12');

  // 取消 B → 直航 B 的 done 图（详情不滤 · 本机浏览）
  await page.click('a[href="#/import"]');
  await page.locator('.album-open[data-album-id="1002"]').uncheck();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await page.goto('/#/detail/m:10011');
  await expect(page.locator('#detail-tags')).toBeVisible();
  await expect(page.locator('#detail-description')).toBeVisible();
  await expect(page.locator('#detail-ocr')).toBeVisible();
  await expect(page.locator('#btn-copy')).toHaveCount(1, '复制钮恒在');
  await expect(page.locator('#btn-share')).toHaveCount(0, '关相册不渲染分享钮（D10）');

  // 重勾 B → 回 detail → 分享恢复渲染
  await page.goto('/#/import');
  await page.locator('.album-open[data-album-id="1002"]').check();
  await expect(page.locator('#scan-status')).toContainText('开放状态已保存，下次扫描生效');
  await page.goto('/#/detail/m:10011');
  await expect(page.locator('#btn-share')).toHaveCount(1);
});

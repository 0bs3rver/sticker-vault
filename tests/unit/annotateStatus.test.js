import test from 'node:test';
import assert from 'node:assert/strict';
import { statusText, resumeVisible } from '../../src/views/annotate.js';

/**
 * B34 ④ 可见性：标注页状态行文案（设计 §2.6 · §9 U1/U2 · 档头取代声明⑥）。
 * 行为式断言：直接驱动状态行映射纯函数（`statusText`）——`running` 分支锚（已标/中位/外呼/重试/超时）+ 无样本省略段 + 终态（预算耗尽）诚实行；
 * `resumeVisible` 纯谓词（`#btn-resume` 可见判据 · AC-I13③）；
 * `paused`/`idle`/`error` 三态文案逐字不动（对应的 e2e 逐字断言面另在 `tests/e2e/annotate.spec.js`）。
 */

/** 运行态基底（健康窗口：有样本、不降速、未达预算；B77：外呼常驻段 + 超时 0） */
const RUN = {
  state: 'running', total: 10, done: 3, egress: 9, retries: 2, timeouts: 0, reqMedianMs: 1200, slow: false, budgetHit: false,
};

test('B34 AC-I13① running 分支：已标/中位/外呼/重试四锚 + 降速 / 预算耗尽追加锚（B77 §2.5 新文案改形）', () => {
  assert.equal(statusText(RUN), '标注中…\n（已标 3/10 · 单请求中位 1.2s · 外呼 9 次 · 重试 2 次）');
  assert.equal(
    statusText({ ...RUN, slow: true }),
    '标注中…\n（已标 3/10 · 单请求中位 1.2s · 外呼 9 次 · 重试 2 次） · 服务端偏慢已降速',
  );
  assert.equal(
    statusText({ ...RUN, budgetHit: true }),
    '标注中…\n（已标 3/10 · 单请求中位 1.2s · 外呼 9 次 · 重试 2 次） · 本轮外呼已达预算上限，剩余条目可续跑',
  );
  assert.equal(
    statusText({ ...RUN, slow: true, budgetHit: true }),
    '标注中…\n（已标 3/10 · 单请求中位 1.2s · 外呼 9 次 · 重试 2 次） · 服务端偏慢已降速 · 本轮外呼已达预算上限，剩余条目可续跑',
  );
});

test('B34 AC-I13① 无样本分支：reqMedianMs === null ⇒ 整段「单请求中位」省略（不得出现 0s）', () => {
  const text = statusText({ ...RUN, reqMedianMs: null });
  assert.equal(text, '标注中…\n（已标 3/10 · 外呼 9 次 · 重试 2 次）');
  assert.equal(text.includes('单请求中位'), false, '无样本不渲染中位段');
  assert.equal(text.includes('0s'), false, '不得渲染 null/1000 = 0s');
});

test('B77 AC-6 超时段：timeouts 0 ⇒ 行内无「超时」；timeouts 4 ⇒ 含「超时 4 次」（括号后、降速前）', () => {
  const a = { state: 'running', total: 10, done: 3, egress: 9, retries: 2, timeouts: 0, reqMedianMs: 12000 };
  assert.equal(statusText(a).includes('超时'), false, '读不到超时就不占位');
  const text = statusText({ ...a, timeouts: 4 });
  assert.equal(text, '标注中…\n（已标 3/10 · 单请求中位 12s · 外呼 9 次 · 重试 2 次） · 超时 4 次');
  assert.equal(text.includes('超时 4 次'), true);
});

test('B34 AC-I13① 三态文案逐字不动（paused / idle / error）', () => {
  assert.equal(statusText({ state: 'paused', reason: 'network' }), '已暂停：网络或服务暂不可用，恢复后自动继续');
  assert.equal(statusText({ state: 'paused', reason: 'config', error: 'Key 无效或过期' }), '已暂停：Key 无效或过期，修复后点「继续」');
  assert.equal(statusText({ state: 'paused', reason: 'parse-storm' }), '已暂停：标注返回持续解析失败，请检查端点与模型后点「继续」');
  assert.equal(statusText({ state: 'error', reason: 'storage' }), '本地存储不可用');
  assert.equal(statusText({ state: 'error', reason: 'vision-config' }), '未配置 Vision：请在设置页保存 API 地址与模型名');
  assert.equal(statusText({ state: 'error', reason: 'readMedia' }), '图片读取未就绪（原生能力待 Phase B）');
  assert.equal(statusText({ state: 'idle', total: 12, done: 12, failed: 0 }), '标注完成：12/12');
  assert.equal(statusText({ state: 'idle', total: 12, done: 9, failed: 3 }), '标注结束：完成 9/12，失败 3');
  assert.equal(statusText({ state: 'idle', total: 0, done: 0, failed: 0 }), '等待标注…');
});

test('B34 AC-I13③ 终态可见性：预算耗尽正常收尾（idle ∧ budgetHit ∧ 余项 pending）⇒ 诚实预算行', () => {
  const text = statusText({ state: 'idle', total: 50, done: 40, failed: 0, queued: 10, budgetHit: true });
  assert.equal(text, '本轮外呼已达预算上限，剩余 10 条待续跑');
  // 否定式①：不得渲染 0s / 单请求中位
  assert.equal(text.includes('0s'), false, '终态行不含 0s');
  assert.equal(text.includes('单请求中位'), false, '终态行不含单请求中位');
  // 否定式②：不得谎报结束（设计 §2.6 终态可见性）
  assert.equal(text.includes('标注完成'), false, '终态行不谎报完成');
  assert.equal(text.includes('标注结束'), false, '终态行不谎报结束');
  assert.equal(text.includes('等待标注'), false, '终态行不落兜底「等待标注…」');
});

test('B34 AC-I13③ 无余项差异：queued === 0 ⇒ 仍走既有完成行（不得因 budgetHit 谎报待续跑）', () => {
  assert.equal(
    statusText({ state: 'idle', total: 50, done: 50, failed: 0, queued: 0, budgetHit: true }),
    '标注完成：50/50',
  );
});

test('B40 AC-I3 不可见暂停文案（逐字）：paused(hidden) ⇒ 「已暂停：应用不在前台，回到应用后自动继续」∧ 恢复入口可见', () => {
  const a = { state: 'paused', reason: 'hidden' };
  assert.equal(statusText(a), '已暂停：应用不在前台，回到应用后自动继续');
  assert.equal(resumeVisible(a), true, '#btn-resume 可见（复用既有 paused 判据）');
});

test('B34 AC-I13③ + B46 #btn-resume 可见谓词：paused ∨ (idle ∧ queued > 0)', () => {
  assert.equal(resumeVisible({ state: 'paused', reason: 'network' }), true, 'paused 可见');
  assert.equal(resumeVisible({ state: 'idle', total: 50, done: 40, queued: 10, budgetHit: true }), true, '预算耗尽有余项可见');
  assert.equal(resumeVisible({ state: 'idle', total: 50, done: 50, queued: 0, budgetHit: true }), false, '无余项隐藏');
  // B46 改正：B34 原判据要求 budgetHit，导致「run 静默收尾但仍有活」时把唯一入口藏起来（B40 AC-W2 走查命中的死态）
  assert.equal(resumeVisible({ state: 'idle', total: 50, done: 40, queued: 10, budgetHit: false }), true, '非预算停因但有余项 ⇒ 仍须给续跑入口');
  assert.equal(resumeVisible({ state: 'running', total: 50, done: 40, queued: 10, budgetHit: true }), false, 'running 隐藏');
  assert.equal(resumeVisible({ state: 'idle', total: 0, done: 0, queued: 0 }), false, '空态隐藏');
});

test('B46 静默停因可见性：idle ∧ queued > 0 ∧ 非预算 ⇒ 如实中性句 + 续跑入口（不落兜底「等待标注…」）', () => {
  const a = { state: 'idle', total: 210, done: 141, failed: 0, queued: 69, budgetHit: false };
  const text = statusText(a);
  assert.equal(text, '还有 69 张待标注，点「继续标注」接着跑');
  assert.equal(text.includes('等待标注'), false, '不得落兜底（那等于谎报没任务了）');
  assert.equal(text.includes('标注完成'), false, '不得谎报完成');
  assert.equal(text.includes('预算'), false, '非预算停因不得套用预算文案');
  assert.equal(resumeVisible(a), true, '同情形下续跑入口必须可见');
  // 对照：真没活干时仍保留兜底与隐藏（不把空态说成「还有 0 张」）
  assert.equal(statusText({ state: 'idle', total: 0, done: 0, failed: 0, queued: 0 }), '等待标注…');
  assert.equal(resumeVisible({ state: 'idle', total: 0, done: 0, queued: 0 }), false);
});

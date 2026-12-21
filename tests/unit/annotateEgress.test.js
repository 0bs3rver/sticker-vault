/**
 * B77 出境段：超时分类与标记、三段相位、计时窗（egress 设计 §2.1 / §2.3 / §2.5 · AC-1 · AC-3）。
 * 剧本全用**真计时器**（`timeoutMs` 取小值）+ 监听 `signal` 的 `fetchImpl`——中止必须由我方计时器发起；
 * 裸抛一个 `name:'AbortError'` 的假错误测不到标记（`signal.aborted` 为假就不是我方中止 · AC-1 末条）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { callVision } from '../../src/services/annotateEgress.js';
import { AnnotationParseError, classifyError } from '../../src/services/annotateFormat.js';
import { createGate } from '../../src/services/annotateGate.js';
import { requestLogEntry } from '../../src/services/requestLog.js';

const ITEM = {
  schemaVersion: 1,
  id: 'm:1',
  ref: { albumId: '1001', mediaStoreId: 1, relativePath: 'p/1.png', displayName: '1.png' },
  mimeType: 'image/png',
};
const CFG = { baseUrl: 'https://api.test/v1', apiKey: 'sk-x', model: 'deepseek-chat' };
const contentOf = () => JSON.stringify({ tags: ['摸鱼'], description: '梗描述', ocr: '图上字' });
const jsonRes = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

function makeCtx(over = {}) {
  return {
    storage: { getAlbums: async () => [{ albumId: '1001', open: true }] },
    config: CFG,
    now: Date.now,
    timeoutMs: 40,
    fetchImpl: async () => jsonRes(contentOf()),
    ...over,
  };
}

/** 跑一次 `callVision`，失败不抛到用例外面（返回 {out} 或 {err}） */
async function run(ctx) {
  try {
    return { out: await callVision(ctx, ITEM, 'QUJD') };
  } catch (err) {
    return { err };
  }
}

/** 一处事实三处读：闸门 `timeouts` 计数 + 日志 `timedOut`（§2.1 的「三处读同一事实」）。
 * AC-1 的 `ms === head + body` 一面由本条目的 `ms` 保持生产同形（真值断言在 AC-7 的条目级用例：
 * `tests/unit/annotateItem.requestLog.test.js` 读的是 `callVision` 真产出的 `phases`）。 */
function readersOf(err) {
  const gate = createGate({ now: () => 1000, delay: async () => {}, rand: () => 0 });
  gate.beginRun({ pendingN: 1 });
  const settled = {
    fetched: true, ok: false, cls: classifyError(err), ms: (err.phases?.head ?? 0) + (err.phases?.body ?? 0), err,
  };
  gate.settleEgress({ ...settled, attempt: 0 });
  const entry = requestLogEntry({ id: 'm:1', attempt: 0, settled, atMs: 1000 });
  return { timeouts: gate.snapshot().timeouts, timedOut: entry.timedOut };
}

test('AC-1 剧本 a（读体段超时）：AbortError + timedOut · classify network · timeouts +1 · 日志 timedOut · phases 含 head + body', async () => {
  const fetchImpl = async (url, init) => ({ // 响应头到手，json() 挂到 timeoutMs 后才被 abort 拒
    ok: true,
    status: 200,
    json: () => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError')));
    }),
  });
  const { err } = await run(makeCtx({ fetchImpl, timeoutMs: 30 }));

  assert.ok(err, '必须抛错');
  assert.equal(err.name, 'AbortError');
  assert.equal(err.timedOut, true, '一枚显式标记（不判错误名）');
  assert.equal(err instanceof AnnotationParseError, false, '读体中止不得记成解析失败');
  assert.equal(classifyError(err), 'network', '恢复 annotateFormat 既有语义（超时 Abort ⇒ network）');
  assert.deepEqual(Object.keys(err.phases).sort(), ['body', 'head', 'local'], '读体超时：head 与 body 都走过');
  const { timeouts, timedOut } = readersOf(err);
  assert.equal(timeouts, 1, 'timeouts 计数读 err.timedOut');
  assert.equal(timedOut, true, '日志 timedOut 读同一枚标记');
});

test('AC-1 剧本 b（fetch 段超时）：同断言，但 phases 只有 head（无 body 键）', async () => {
  const fetchImpl = (url, init) => new Promise((resolve, reject) => { // 到 timeoutMs 仍不 resolve
    init.signal.addEventListener('abort', () => reject(new DOMException('超时', 'AbortError')));
  });
  const { err } = await run(makeCtx({ fetchImpl, timeoutMs: 30 }));

  assert.equal(err.name, 'AbortError');
  assert.equal(err.timedOut, true);
  assert.equal(classifyError(err), 'network');
  assert.deepEqual(Object.keys(err.phases), ['local', 'head'], '首呼无响应：只有 head（未读体）');
  assert.equal('body' in err.phases, false, '未走过的相位省略该键，不填 0');
  const { timeouts, timedOut } = readersOf(err);
  assert.equal(timeouts, 1);
  assert.equal(timedOut, true);
});

test('AC-1 剧本 c（真坏 JSON）：AnnotationParseError · 无 timedOut · classify parse · timeouts 不变 · phases 记真实 head + body', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } });
  const { err } = await run(makeCtx({ fetchImpl }));

  assert.equal(err instanceof AnnotationParseError, true);
  assert.equal('timedOut' in err, false, '真解析失败不带超时标记');
  assert.equal(classifyError(err), 'parse');
  assert.deepEqual(Object.keys(err.phases).sort(), ['body', 'head', 'local'], '失败路径同样带相位');
  assert.ok(Number.isFinite(err.phases.head) && Number.isFinite(err.phases.body), '记真实耗时，不填 0');
  assert.equal(readersOf(err).timeouts, 0, 'timeouts 不因解析失败增加');
});

test('AC-1 成功：返回 {content, phases}，phases 含 head + body（未出境前的 local 也在）', async () => {
  const { out } = await run(makeCtx());
  assert.equal(typeof out.content, 'string');
  assert.equal(JSON.parse(out.content).description, '梗描述');
  assert.deepEqual(Object.keys(out.phases), ['local', 'head', 'body']);
});

test('AC-3 计时窗：getAlbums 挂 500ms ∧ timeoutMs = 100 ⇒ fetch 仍发出 · phases.local ≥ 500 · head + body < 100', async () => {
  const slowAlbums = () => new Promise((resolve) => {
    setTimeout(() => resolve([{ albumId: '1001', open: true }]), 500);
  });
  let calls = 0;
  const fetchImpl = (url, init) => {
    calls += 1;
    if (init.signal.aborted) return Promise.reject(new DOMException('超时', 'AbortError')); // 旧实现：计时器在本地段已到期
    return Promise.resolve(jsonRes(contentOf()));
  };
  const { out, err } = await run(makeCtx({ fetchImpl, timeoutMs: 100, storage: { getAlbums: slowAlbums } }));

  assert.equal(err, undefined, '慢本地读不得吃掉超时预算');
  assert.equal(calls, 1, 'fetch 照常发出');
  assert.ok(out.phases.local >= 500, `phases.local 如实记录，实测 ${out.phases.local}`);
  assert.ok(out.phases.head + out.phases.body < 100, `远端两段 < timeoutMs，实测 ${out.phases.head + out.phases.body}`);
});

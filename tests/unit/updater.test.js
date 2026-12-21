import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareVersions, parseManifest, getLatestInfo, checkForUpdate } from '../../src/services/updater.js';

/**
 * B15 更新器单测（AC-1 断言面）：五态比对 · 段边界 · schema 缺四键/形态拒收 · sha256 大小写 ·
 * getLatestInfo 消费面（字段齐全）· 检查链门/失败静默。banner DOM 面归 e2e（AC-2，node 无 DOM）。
 * 模块内存态跨用例共享（同文件顺序执行）：失败态先行（断言仍 null）、成功态殿后（逐态覆写）。
 */

const VALID = {
  version: '0.10.1',
  apkUrl: 'https://www.example.com/apk/sv.apk',
  notes: '测试更新说明',
  sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
};
/** 成功拉取响应桩（能力注入 fetchImpl 形状：ok/status/text） */
const okRes = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

// ── compareVersions：五态 + 边界 ────────────────────────────────────────────

test('compareVersions 五态之三（newer/same/older）+ 段边界', () => {
  assert.equal(compareVersions('0.10.2', '0.10.1'), 'newer');
  assert.equal(compareVersions('0.10.1', '0.10.0'), 'newer', '段边界：末段进位');
  assert.equal(compareVersions('1.0.0', '0.99.99'), 'newer', '段边界：高位优先');
  assert.equal(compareVersions('0.10.1', '0.10.1'), 'same');
  assert.equal(compareVersions('0.10.0', '0.10.1'), 'older');
});

test('compareVersions malformed：remote/local 非三段整数各向拒收', () => {
  for (const bad of ['1.2', 'v1.2.3', '1.2.3.4', '', '1.2.3a', '1..3']) {
    assert.equal(compareVersions(bad, '0.10.1'), 'malformed', `remote=${bad}`);
  }
  assert.equal(compareVersions('0.10.1', '1.2'), 'malformed', 'local 形态错');
  assert.equal(compareVersions('0.10.1', undefined), 'malformed', 'local 缺');
});

test('compareVersions missing：remote 缺失/非串', () => {
  assert.equal(compareVersions(undefined, '0.10.1'), 'missing');
  assert.equal(compareVersions(null, '0.10.1'), 'missing');
  assert.equal(compareVersions(101, '0.10.1'), 'missing');
});

// ── parseManifest：schema 四键 + 形状 ──────────────────────────────────────

test('parseManifest 缺四键各 → missing（键逐个删）', () => {
  for (const key of ['version', 'apkUrl', 'notes', 'sha256']) {
    const body = { ...VALID };
    delete body[key];
    const r = parseManifest(JSON.stringify(body));
    assert.equal(r.ok, false, key);
    assert.equal(r.reason, 'missing', key);
  }
});

test('parseManifest 非预期类型 → missing（键在值非串）', () => {
  const r = parseManifest(JSON.stringify({ ...VALID, version: 123 }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing');
});

test('parseManifest version 形态拒收 → malformed（1.2 / v1.2.3 / 1.2.3.4）', () => {
  for (const bad of ['1.2', 'v1.2.3', '1.2.3.4']) {
    const r = parseManifest(JSON.stringify({ ...VALID, version: bad }));
    assert.equal(r.ok, false, bad);
    assert.equal(r.reason, 'malformed', bad);
  }
});

test('parseManifest apkUrl 相对/非 http(s)、notes 空、sha256 形状错 → malformed', () => {
  const cases = [
    [{ ...VALID, apkUrl: '/apk/x.apk' }, 'apkUrl 相对路径'],
    [{ ...VALID, apkUrl: 'ftp://e/x.apk' }, 'apkUrl 非 http(s)'],
    [{ ...VALID, notes: '' }, 'notes 空串'],
    [{ ...VALID, sha256: 'ab12' }, 'sha256 过短'],
    [{ ...VALID, sha256: 'g'.repeat(64) }, 'sha256 非十六进制'],
    [{ ...VALID, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b85500' }, 'sha256 超长'],
  ];
  for (const [body, label] of cases) {
    const r = parseManifest(JSON.stringify(body));
    assert.equal(r.ok, false, label);
    assert.equal(r.reason, 'malformed', label);
  }
});

test('parseManifest 非 JSON / 非对象 → malformed', () => {
  assert.equal(parseManifest('not json{').reason, 'malformed');
  assert.equal(parseManifest('[1,2]').reason, 'malformed');
  assert.equal(parseManifest('null').reason, 'malformed');
});

test('parseManifest 合法清单（sha256 大写）→ ok + 字段齐全（大小写不敏感接受）', () => {
  const r = parseManifest(JSON.stringify({ ...VALID, sha256: VALID.sha256.toUpperCase() }));
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.manifest).sort(), ['announcement', 'apkUrl', 'notes', 'sha256', 'version']);
});

// ── parseManifest 可选第五字段 announcement（B54 设计 1.1 解析规则） ───────────

test('parseManifest announcement 可选：缺省 / 空串 / 纯空白 / 非字符串 ⇒ "" 且 ok:true', () => {
  const cases = [
    [{ ...VALID }, '缺省'],
    [{ ...VALID, announcement: '' }, '空串'],
    [{ ...VALID, announcement: '   ' }, '纯空白'],
    [{ ...VALID, announcement: 123 }, '非字符串（数字）'],
    [{ ...VALID, announcement: ['a'] }, '非字符串（数组）'],
    [{ ...VALID, announcement: null }, 'null'],
  ];
  for (const [body, label] of cases) {
    const r = parseManifest(JSON.stringify(body));
    assert.equal(r.ok, true, label);
    assert.equal(r.manifest.announcement, '', label);
  }
});

test('parseManifest announcement 非空 → trim 后原文，四字段与无该字段时逐字相同（AC-5 多余键零判定）', () => {
  const withField = parseManifest(JSON.stringify({ ...VALID, announcement: '  今晚 22:00 停机维护  ' }));
  const without = parseManifest(JSON.stringify(VALID));
  assert.equal(withField.ok, true);
  assert.equal(without.ok, true);
  assert.equal(withField.manifest.announcement, '今晚 22:00 停机维护');
  for (const key of ['version', 'apkUrl', 'notes', 'sha256']) {
    assert.equal(withField.manifest[key], without.manifest[key], `${key} 不受新增字段影响`);
  }
});

// ── checkForUpdate：门 / 失败静默 / 五态落内存态（失败先行防状态污染） ─────

test('门：native:false → null 且零 fetch（浏览器缺省路，getLatestInfo 不写）', async () => {
  let fetched = 0;
  const out = await checkForUpdate({
    native: false,
    currentVersion: '0.10.1',
    fetchImpl: async () => {
      fetched += 1;
      return okRes(VALID);
    },
  });
  assert.equal(out, null);
  assert.equal(fetched, 0, '原生门在 fetch 之前短路');
  assert.equal(getLatestInfo(), null, '门短路零写入');
});

test('拉取失败 / 非 200 / 超时（timeoutMs 注入）→ null 静默，内存态不写', async () => {
  const thrown = await checkForUpdate({
    native: true,
    currentVersion: '0.10.1',
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(thrown, null, '网络错静默');
  const serverErr = await checkForUpdate({
    native: true,
    currentVersion: '0.10.1',
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => '' }),
  });
  assert.equal(serverErr, null, '非 200 静默');
  const timedOut = await checkForUpdate({
    native: true,
    currentVersion: '0.10.1',
    timeoutMs: 20,
    fetchImpl: () => new Promise(() => {}), // 挂起不响应 → race 超时收敛（真 8s 墙钟不进单测）
  });
  assert.equal(timedOut, null, '超时静默');
  assert.equal(getLatestInfo(), null, '失败态零写入（REQ 5.1 · 不打扰三零）');
});

test('畸形清单 / 缺字段 → null 静默，内存态不写', async () => {
  const malformed = await checkForUpdate({
    native: true,
    currentVersion: '0.10.1',
    fetchImpl: async () => okRes({ version: '1.2' }),
  });
  assert.equal(malformed, null);
  const missing = await checkForUpdate({
    native: true,
    currentVersion: '0.10.1',
    fetchImpl: async () => {
      const { sha256, ...rest } = VALID;
      return okRes(rest);
    },
  });
  assert.equal(missing, null);
  assert.equal(getLatestInfo(), null, '校验不过不写数据源');
});

test('同版/旧版：返回带 relation 的 info（非 newer 只静默零 DOM），内存态写入并逐次覆写', async () => {
  const same = await checkForUpdate({ native: true, currentVersion: '0.10.1', fetchImpl: async () => okRes(VALID) });
  assert.deepEqual(same, {
    relation: 'same',
    version: '0.10.1',
    apkUrl: VALID.apkUrl,
    notes: VALID.notes,
  });
  assert.deepEqual(getLatestInfo(), {
    version: '0.10.1',
    notes: VALID.notes,
    apkUrl: VALID.apkUrl,
    relation: 'same',
    announcement: '',
  }, '同版清单已校验 → 公告栏数据源在位');
  const older = await checkForUpdate({ native: true, currentVersion: '0.11.0', fetchImpl: async () => okRes(VALID) });
  assert.equal(older.relation, 'older');
  assert.equal(getLatestInfo().relation, 'older', '覆写为最新一次校验结果');
});

test('新版：返回 info 四字段 + getLatestInfo 字段齐全（公告栏消费面，条目 ④）', async () => {
  const out = await checkForUpdate({ native: true, currentVersion: '0.10.0', fetchImpl: async () => okRes(VALID) });
  assert.deepEqual(out, {
    relation: 'newer',
    version: '0.10.1',
    apkUrl: VALID.apkUrl,
    notes: VALID.notes,
  });
  const info = getLatestInfo();
  for (const key of ['version', 'notes', 'apkUrl', 'relation']) assert.ok(key in info, `缺 ${key}`);
  assert.equal(info.relation, 'newer');
  assert.ok(!('sha256' in info), '公开形状不含 sha256（内部全量另存）');
});

// ── sha256 大小写归一（AC-1 断言面，源结构扫描——send.test MSG 同款先例） ────

test('sha256 大小写归一比较：解析端大小写不敏感 + 校验端比较前归一小写', () => {
  const src = readFileSync(new URL('../../src/services/updater.js', import.meta.url), 'utf8');
  assert.match(src, /SHA_RE = \/\^\[0-9a-fA-F\]\{64\}\$\//, '解析端大小写不敏感正则');
  assert.match(src, /sha256Hex\(bytes\) !== current\.info\.sha256\.toLowerCase\(\)/, '校验端清单值归一小写');
  assert.match(src, /compareVersions\(parsed\.manifest\.version, currentVersion\)/, '比对走五态纯函数');
});

// ── B54：announcement 落内存态，返回 info 形状零改 ───────────────────────────

test('checkForUpdate：announcement 落 getLatestInfo；返回 info 仍四字段（形状零改）', async () => {
  const out = await checkForUpdate({
    native: true,
    currentVersion: '0.10.1',
    fetchImpl: async () => okRes({ ...VALID, announcement: '今晚 22:00 停机维护' }),
  });
  assert.deepEqual(Object.keys(out).sort(), ['apkUrl', 'notes', 'relation', 'version'], '返回 info 形状零改');
  assert.equal(getLatestInfo().announcement, '今晚 22:00 停机维护');
  const none = await checkForUpdate({ native: true, currentVersion: '0.10.1', fetchImpl: async () => okRes(VALID) });
  assert.equal(none.relation, 'same');
  assert.equal(getLatestInfo().announcement, '', '无字段 ⇒ 空串（不留上一条残影，条目④）');
});


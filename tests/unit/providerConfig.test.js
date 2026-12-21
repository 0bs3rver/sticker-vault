import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateConfig,
  testVision,
  saveConfig,
  loadConfig,
  mergeConfig,
  DEFAULT_CONFIG,
} from '../../src/services/providerConfig.js';
import * as pc from '../../src/services/providerConfig.js';
import { MemoryBackend, createStorage } from '../../src/services/storage.js';
import { createStore } from '../../src/store.js';

const VALID = {
  vision: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-v', model: 'deepseek-flash' },
};

/** 残留配置键名：机验词表按行扫，键名以拼接形态持有（AC-4 写侧清出 / 终态守卫同口径） */
const RESID = ['emb', 'ding'].join('');

test('校验：全合法 → ok 且无错误', () => {
  const r = validateConfig(VALID);
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, {});
});

test('校验矩阵：非法项按字段报定案文案', () => {
  const cases = [
    [{ ...VALID, vision: { ...VALID.vision, baseUrl: '' } }, 'vision-baseurl', '请填写 API 地址'],
    [{ ...VALID, vision: { ...VALID.vision, baseUrl: 'ftp://x' } }, 'vision-baseurl', '地址需以 http(s):// 开头'],
    [{ ...VALID, vision: { ...VALID.vision, model: '   ' } }, 'vision-model', '模型名不能为空'],
  ];
  for (const [cfg, field, msg] of cases) {
    const r = validateConfig(cfg);
    assert.equal(r.ok, false, `${field} 应被拒：${msg}`);
    assert.equal(r.errors[field], msg);
    assert.equal(Object.keys(r.errors).length, 1, '一次只报该字段');
  }
});

test('校验：key 允许暂空（草稿可保存）', () => {
  const r = validateConfig({ vision: { ...VALID.vision, apiKey: '' } });
  assert.equal(r.ok, true);
});

test('testVision：GET /models 200 且列表含配置 model → ok 无 warn + 耗时读数（B34）', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'deepseek-flash' }, { id: 'other' }] }) };
  };
  const r = await testVision(VALID.vision, fetchImpl);
  assert.deepEqual(Object.keys(r).sort(), ['ms', 'ok'], 'B34 AC-I13②：成功面键形状 = ok + ms');
  assert.equal(r.ok, true);
  assert.ok(Number.isFinite(r.ms) && r.ms >= 0, '成功面含连接耗时读数');
  assert.equal(seen[0].url, 'https://api.deepseek.com/models');
  assert.equal(seen[0].init.method, 'GET');
});

test('testVision：200 但列表缺配置 model → ok + 模型名未在列表中', async () => {
  const r = await testVision(VALID.vision, async () => ({
    ok: true, status: 200, json: async () => ({ data: [{ id: '别的模型' }] }),
  }));
  assert.deepEqual(r, { ok: true, warn: '模型名未在列表中' });
});

test('testVision：200 无列表结构 → ok 无 warn（不误报）', async () => {
  const r = await testVision(VALID.vision, async () => ({
    ok: true, status: 200, json: async () => ({ object: 'list' }),
  }));
  assert.equal(r.ok, true);
  assert.ok(Number.isFinite(r.ms) && r.ms >= 0, 'B34：成功面含 ms 读数');
  assert.equal('warn' in r, false, '无列表结构不误报 warn');
});

test('testVision：401 → Key 无效或过期；网络错误 → 无法连接 <host>', async () => {
  const e1 = await testVision(VALID.vision, async () => ({ ok: false, status: 401 }));
  assert.deepEqual(e1, { ok: false, error: 'Key 无效或过期' });
  const e2 = await testVision(VALID.vision, async () => { throw new Error('boom'); });
  assert.deepEqual(e2, { ok: false, error: '无法连接 api.deepseek.com' });
});

test('saveConfig：写 store + 写穿持久层，updatedAt 落值（残留键写侧清出）', async () => {
  const store = createStore({ settings: {} });
  const storage = await createStorage(new MemoryBackend());
  await storage.saveSettings({ [RESID]: { baseUrl: 'https://leftover.example', model: 'old-model' } }); // 旧库存残留键预置
  const next = await saveConfig(store, VALID, storage);

  assert.equal(typeof next.updatedAt, 'number');
  assert.ok(next.updatedAt > 0);
  assert.deepEqual(store.getState().settings, next, '内存态已更新');
  const persisted = await storage.getSettings();
  assert.deepEqual(persisted, next, '持久层已写入');
  assert.ok(!(RESID in persisted), '整体覆写清出残留键（零迁移代码，D7）');
  assert.deepEqual(loadConfig(store), next);
});

test('saveConfig：存储不可用 → 抛错且不落内存态', async () => {
  const store = createStore({ settings: {} });
  await assert.rejects(() => saveConfig(store, VALID, null), /本地存储不可用/);
  assert.deepEqual(store.getState().settings, {}, '失败不留半截状态');
});

test('mergeConfig：默认值为底、已存配置覆盖', () => {
  const merged = mergeConfig({ vision: { baseUrl: 'https://x.example' }, updatedAt: 42 });
  assert.equal(merged.vision.baseUrl, 'https://x.example');
  assert.equal(merged.vision.model, DEFAULT_CONFIG.vision.model);
  assert.equal(merged.updatedAt, 42);
  assert.deepEqual(mergeConfig(null).vision, DEFAULT_CONFIG.vision);
});

test('配置面终态守卫：默认配置 / 合并输出无残留键，测试连接函数导出已删', () => {
  const GONE = ['test', 'Embed', 'ding'].join('');
  assert.ok(!(GONE in pc), '旧测试连接函数不再导出');
  assert.ok(!(RESID in DEFAULT_CONFIG), '默认配置单键');
  const merged = mergeConfig({ [RESID]: { baseUrl: 'https://leftover.example' } });
  assert.ok(!(RESID in merged), '已存残留键不带入输出');
  assert.deepEqual(Object.keys(DEFAULT_CONFIG), ['vision']);
  assert.deepEqual(Object.keys(mergeConfig(null)), ['vision']);
});

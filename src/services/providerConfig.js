/**
 * Vision 配置：读写 store + 校验（纯函数）+ 测试连接（fetch 可注入）
 * 配置形状（设计 §1.4）：{ vision: { baseUrl, apiKey, model }, updatedAt }
 * 测试连接失败不阻塞保存（离线可配）。
 */
import { getStorage } from './storage.js';

/** 默认值（PROJECT_PLAN.md 决策表：vision=deepseek） */
export const DEFAULT_CONFIG = Object.freeze({
  vision: Object.freeze({
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    model: 'deepseek-flash',
  }),
});

const HTTP_RE = /^https?:\/\//i;

/** 缺省 fetch 包装：保持 this=globalThis（裸 fetch 脱离接收者会 Illegal invocation） */
const defaultFetch = (url, init) => globalThis.fetch(url, init);

function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return String(baseUrl);
  }
}

/** URL 拼接单一权威源（导出复用：标注请求构造 joinUrl(baseUrl,'chat/completions')） */
export function joinUrl(baseUrl, path) {
  return `${String(baseUrl).replace(/\/+$/, '')}/${path}`;
}

/**
 * 校验 Vision 配置（纯函数）
 * @param {{ vision: {baseUrl:string, model:string} }} cfg
 * @returns {{ ok: boolean, errors: Record<string, string> }} errors 键 = 字段 id（vision-baseurl 等）
 */
export function validateConfig(cfg) {
  const errors = {};
  const checkBase = (field, v) => {
    const value = String(v ?? '').trim();
    if (!value) errors[field] = '请填写 API 地址';
    else if (!HTTP_RE.test(value)) errors[field] = '地址需以 http(s):// 开头';
  };
  const checkModel = (field, v) => {
    if (!String(v ?? '').trim()) errors[field] = '模型名不能为空';
  };

  checkBase('vision-baseurl', cfg?.vision?.baseUrl);
  checkModel('vision-model', cfg?.vision?.model);

  return { ok: Object.keys(errors).length === 0, errors };
}

/**
 * 保存配置：先写内存态（store.setState）再写穿持久层
 * @param {{ setState: Function }} store
 * @param {object} cfg
 * @param {{ saveSettings: Function } | null} [storage] 缺省取全局单例（可注入供单测）；
 *   存储不可用（未打开/打开失败）时抛错，视图呈现「本地存储不可用」
 */
export async function saveConfig(store, cfg, storage = getStorage()) {
  const next = { ...cfg, updatedAt: Date.now() };
  if (!storage) throw new Error('本地存储不可用');
  store.setState({ settings: next });
  await storage.saveSettings(next);
  return next;
}

/** 读配置（启动水合后的 store 状态） */
export function loadConfig(store) {
  return store.getState().settings ?? {};
}

/** 表单/深合并：默认值 ← 已存配置 */
export function mergeConfig(saved) {
  const s = saved ?? {};
  return {
    vision: { ...DEFAULT_CONFIG.vision, ...(s.vision ?? {}) },
    ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
  };
}

/**
 * 测试 Vision 连接：GET {baseUrl}/models → 200 即成功（零 token 成本）；
 * 列表存在但缺配置 model → 提示「模型名未在列表中」
 * B34：本出境**刻意不过**标注链准入闸门——1 次 · 零 token · 诊断用，不计预算/冷却/降档（设计 §2.2 / §8）。
 * @returns {Promise<{ ok: true, ms: number } | { ok: true, warn: string } | { ok: false, error: string }>}
 *   成功且无 warn 的面附 `ms`（连接耗时读数 · B34 §2.6 · 免费健康读数；设置页在该分支展示）；warn / 失败面形状与今日逐字一致。
 */
export async function testVision(cfg, fetchImpl = defaultFetch) {
  const t0 = Date.now(); // B34：耗时起点
  let res;
  try {
    res = await fetchImpl(joinUrl(cfg.baseUrl, 'models'), {
      method: 'GET',
      headers: { authorization: `Bearer ${cfg.apiKey ?? ''}` },
    });
  } catch {
    return { ok: false, error: `无法连接 ${hostOf(cfg.baseUrl)}` };
  }
  if (res.status === 401) return { ok: false, error: 'Key 无效或过期' };
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };

  let json;
  try {
    json = await res.json();
  } catch {
    return { ok: false, error: '响应解析失败' };
  }

  let ids = null;
  if (Array.isArray(json?.data)) ids = json.data.map((m) => m?.id).filter((x) => typeof x === 'string');
  else if (Array.isArray(json?.models)) {
    ids = json.models.map((m) => (typeof m === 'string' ? m : m?.id)).filter((x) => typeof x === 'string');
  }

  if (ids && !ids.includes(cfg.model)) return { ok: true, warn: '模型名未在列表中' };
  return { ok: true, ms: Date.now() - t0 };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STORAGE_UNAVAILABLE,
  VISION_GALLERY_PREFIX,
  visionImportPrefix,
  visionCoreSentence,
  visionStatus,
  visionScanHint,
  searchGuide,
  shouldScanOnStartup,
  scanFailureText,
} from '../../src/services/userCopy.js';

/** B25 三态/文案单源单测（设计档 §3 逐字表） */
const CONFIGURED = { vision: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-v', model: 'deepseek-flash' } };
const CORE_MISSING = '还没配好大模型 API Key——去「设置」页填上（按量计费，钱花在你自己账号里）。';
const CORE_INVALID = '标注被拒绝了（Key、地址或模型不对，或账号余额不足）——去「设置」页检查 API Key、接口地址、模型名与账号余额，改好后回「标注」页点「继续标注」。';

test('visionStatus 三态：missing（三字段任一为空，空 Key 也算）', () => {
  assert.equal(visionStatus({}, {}), 'missing');
  assert.equal(visionStatus({ vision: { baseUrl: 'https://x', model: 'm' } }, {}), 'missing', '空 Key = 没配好');
  assert.equal(visionStatus({ vision: { apiKey: 'sk', model: 'm' } }, {}), 'missing');
  assert.equal(visionStatus({ vision: { baseUrl: '  ', apiKey: 'sk', model: 'm' } }, {}), 'missing');
});

test('visionStatus 三态：invalid（全 config 归类）/ ok', () => {
  assert.equal(visionStatus(CONFIGURED, { state: 'paused', reason: 'config' }), 'invalid');
  assert.equal(visionStatus(CONFIGURED, {}), 'ok');
  assert.equal(visionStatus(CONFIGURED, { state: 'paused', reason: 'network' }), 'ok', '非 config 归类不算 invalid');
  assert.equal(visionStatus(CONFIGURED, { state: 'running' }), 'ok');
});

test('visionCoreSentence：两态逐字，ok 无句', () => {
  assert.equal(visionCoreSentence('missing'), CORE_MISSING);
  assert.equal(visionCoreSentence('invalid'), CORE_INVALID);
  assert.equal(visionCoreSentence('ok'), '');
});

test('searchGuide 五支：命中即止（0 图 → 未配 → 未标完 → 查无结果 → 空查询）', () => {
  const empty = { status: 'missing', stickerCount: 0, doneCount: 0, raw: '' };
  assert.deepEqual(searchGuide(empty), {
    text: `还没有表情包——去「导入」页：在相册里全选后分享过来，或点「选择图片」挑几张。${CORE_MISSING}`,
    action: { text: '去「导入」页', hash: '#/import' },
  });
  assert.deepEqual(searchGuide({ ...empty, status: 'ok' }), {
    text: '还没有表情包——去「导入」页：在相册里全选后分享过来，或点「选择图片」挑几张。',
    action: { text: '去「导入」页', hash: '#/import' },
  });

  const registered = { status: 'missing', stickerCount: 12, doneCount: 0, raw: '' };
  assert.deepEqual(searchGuide(registered), {
    text: `已登记 12 张，${CORE_MISSING}`,
    action: { text: '去「设置」页', hash: '#/settings' },
  });
  assert.deepEqual(searchGuide({ ...registered, status: 'ok' }), {
    text: '已登记 12 张，标注还没完成——标完就能搜到（进度见「标注」页）。',
    action: { text: '去「标注」页', hash: '#/annotate' },
  });

  // 链 4 / 链 5 = 既有字面逐字不动（零回归）；有标注时前链不命中
  const searched = { status: 'missing', stickerCount: 12, doneCount: 1, raw: 'zzz' };
  assert.deepEqual(searchGuide(searched), {
    text: '没搜到「zzz」——换个短词试试，比如标签或图上的一句话',
    action: null,
  });
  assert.deepEqual(searchGuide({ ...searched, raw: '' }), {
    text: '输入关键词开始搜索——可以搜标签、图上的一句话',
    action: null,
  });
});

test('searchGuide 链首权限链（B32 · 无条件）：denied → 权限句 + 去「导入」页（有图同命中）；缺省 / false → 原链逐字', () => {
  const zero = { status: 'missing', stickerCount: 0, doneCount: 0, raw: '' };
  const deniedText = `相册权限被拒绝了——只能搜已登记的内容；新图登记不了、原图也读不到。去「导入」页恢复权限。${CORE_MISSING}`;
  const zeroText = `还没有表情包——去「导入」页：在相册里全选后分享过来，或点「选择图片」挑几张。${CORE_MISSING}`;
  const zeroAction = { text: '去「导入」页', hash: '#/import' };
  assert.deepEqual(searchGuide({ ...zero, denied: true }), { text: deniedText, action: zeroAction });
  assert.deepEqual(searchGuide(zero), { text: zeroText, action: zeroAction }); // 既有调用不传 denied ⇒ 原链逐字（零回归锚）
  assert.deepEqual(searchGuide({ ...zero, denied: false }), { text: zeroText, action: zeroAction });
  // 无条件（用户裁定 (a)）：denied 且已有图（stickerCount > 0）⇒ 权限链同样命中（不覆盖可用状态的定稿文案）
  assert.deepEqual(searchGuide({ ...zero, stickerCount: 12, denied: true }), { text: deniedText, action: zeroAction });
});

test('shouldScanOnStartup 三行真值表（B4 兜底补扫判据）', () => {
  assert.equal(shouldScanOnStartup({ onboarded: true, onboardingShown: true }), true);
  assert.equal(shouldScanOnStartup({ onboarded: true, onboardingShown: false }), true);
  assert.equal(shouldScanOnStartup({ onboarded: false, onboardingShown: true }), false, '首进且引导已挂出 → 不扫');
  assert.equal(shouldScanOnStartup({ onboarded: false, onboardingShown: false }), true, '引导未挂出 → 兜底补扫');
});

test('各面前缀 / 核心句单源：图库前缀 + 导入前缀 + 扫描完成提示条件', () => {
  assert.equal(VISION_GALLERY_PREFIX, '图片不会自动标注：');
  assert.equal(visionImportPrefix(12), '刚登记的 12 张标不了：');
  assert.equal(visionScanHint('missing', { state: 'done', added: 12 }), `刚登记的 12 张标不了：${CORE_MISSING}`);
  assert.equal(visionScanHint('invalid', { state: 'done', added: 1 }), `刚登记的 1 张标不了：${CORE_INVALID}`);
  assert.equal(visionScanHint('ok', { state: 'done', added: 12 }), '', '配好了不提示');
  assert.equal(visionScanHint('missing', { state: 'done', added: 0 }), '', '无新增不提示');
  assert.equal(visionScanHint('missing', { state: 'idle' }), '', '未扫描完成不提示');
});

test('错误处置句：存储不可用含下一步；扫描失败保留原始串 + 下一步', () => {
  assert.equal(STORAGE_UNAVAILABLE, '本地存储不可用——保存和扫描都不会生效。请重启应用；仍不行请重启手机。');
  assert.equal(
    scanFailureText('boom'),
    '扫描失败：boom。请再点一次「立即扫描」；若一直失败，去系统「设置 → 应用 → 权限」确认本应用能访问相册。',
  );
});

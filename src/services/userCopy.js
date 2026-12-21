/**
 * 用户可见文案与状态判定单源（B25 设计 §3）：A2「配置没完成」全局可感知 + B9 搜索页空态引导 + B5 错误处置句。
 * 纪律（D1）：判定与文案只在本模块产出，各视图只做挂载（各面只加前缀，永不各写一句）；
 * 机检面 = AC-3 / AC-4 / AC-5 / AC-7 / AC-9。纯函数、零 DOM、零 IO、零依赖。
 */

/** 存储不可用（B5 · 设置页两处 / 图库页 / 导入页共四处引用同一常量；含可执行的下一步） */
export const STORAGE_UNAVAILABLE = '本地存储不可用——保存和扫描都不会生效。请重启应用；仍不行请重启手机。';

/** 图库面前缀（A2 面 2：核心句另由 visionCoreSentence 单源产出，本面只加前缀） */
export const VISION_GALLERY_PREFIX = '图片不会自动标注：';

/** 导入面前缀（A2 面 3；added = 本次扫描新增张数） */
export function visionImportPrefix(added) {
  return `刚登记的 ${added} 张标不了：`;
}

/** 核心句表（A2 · 逐字 · 设计 §9 表三）：ok 无句，返回空串 */
export function visionCoreSentence(status) {
  if (status === 'missing') {
    return '还没配好大模型 API Key——去「设置」页填上（按量计费，钱花在你自己账号里）。';
  }
  if (status === 'invalid') {
    return '标注被拒绝了（Key、地址或模型不对，或账号余额不足）——去「设置」页检查 API Key、接口地址、模型名与账号余额，改好后回「标注」页点「继续标注」。';
  }
  return '';
}

/**
 * 配置状态判定（纯函数 · 设计 §3.2 三态）：
 * missing（地址/模型/Key 任一为空——空 Key 仍可保存，故不能只判地址模型）→
 * invalid（服务端拒绝：全 config 归类——Key 无效/过期、地址或模型不对、账号余额不足）→ ok。
 * invalid 属会话态：冷启后 annotation 复位，下一次拒绝重新置位（设计 §7 边界）。
 */
export function visionStatus(settings, annotation) {
  const vision = settings?.vision ?? {};
  const blank = (value) => !String(value ?? '').trim();
  if (blank(vision.baseUrl) || blank(vision.model) || blank(vision.apiKey)) return 'missing';
  if (annotation?.state === 'paused' && annotation?.reason === 'config') return 'invalid';
  return 'ok';
}

/** 导入页扫描完成提示（A2 面 3）：status ≠ ok 且扫描已完成且有新增 → 「前缀 + 核心句」；否则空串（不显示） */
export function visionScanHint(status, scan) {
  if (status === 'ok') return '';
  if (scan?.state !== 'done' || !(scan?.added > 0)) return '';
  return `${visionImportPrefix(scan.added)}${visionCoreSentence(status)}`;
}

/**
 * 搜索页提示链（B9 × A2 合并唯一出口 · 设计 §3.3 逐字）：自上而下命中即止，返回 { text, action }。
 * action = { text, hash } 或 null（无动作入口）；两落点由视图按「空查询 → .hint / 有查询 → .empty」择一。
 * 链 4 / 链 5 = 既有字面逐字不动（零回归）。
 * B32 增链首权限链（六链 · 置顶 · **无条件** · 用户裁定 (a)）：`denied` → 权限句 + 去「导入」页（既有调用不传 `denied` ⇒ `undefined` ⇒ 不命中）。
 */
export function searchGuide({ status, stickerCount, doneCount, raw, denied }) {
  if (denied) { // B32 权限链（置顶 · 无条件 · 用户裁定 (a)）：权限受限（已登记内容仍可搜 · 新图登记不了、原图读不到）→ 复用既有 .hint / #search-guide-action（零新增 DOM）
    return {
      text: `相册权限被拒绝了——只能搜已登记的内容；新图登记不了、原图也读不到。去「导入」页恢复权限。${status === 'ok' ? '' : visionCoreSentence(status)}`,
      action: { text: '去「导入」页', hash: '#/import' },
    };
  }
  if (stickerCount === 0) {
    return {
      text: `还没有表情包——去「导入」页：在相册里全选后分享过来，或点「选择图片」挑几张。${status === 'ok' ? '' : visionCoreSentence(status)}`,
      action: { text: '去「导入」页', hash: '#/import' },
    };
  }
  if (doneCount === 0 && status !== 'ok') {
    return {
      text: `已登记 ${stickerCount} 张，${visionCoreSentence(status)}`,
      action: { text: '去「设置」页', hash: '#/settings' },
    };
  }
  if (doneCount === 0) {
    return {
      text: `已登记 ${stickerCount} 张，标注还没完成——标完就能搜到（进度见「标注」页）。`,
      action: { text: '去「标注」页', hash: '#/annotate' },
    };
  }
  if (String(raw ?? '') !== '') {
    return { text: `没搜到「${raw}」——换个短词试试，比如标签或图上的一句话`, action: null };
  }
  return { text: '输入关键词开始搜索——可以搜标签、图上的一句话', action: null };
}

/**
 * 启动扫描判定（B4 · 设计 §3.5 三行真值表）：已引导过 → 照旧扫描；
 * 首进且引导已挂出 → 不扫（权限框推迟到引导关闭之后）；首进且引导未挂出 → 兜底补扫一次（库不恒空）。
 */
export function shouldScanOnStartup({ onboarded, onboardingShown }) {
  return Boolean(onboarded) || !onboardingShown;
}

/** 扫描失败文案（B5 · 导入页状态行）：原始错误串保留 + 可执行的下一步 */
export function scanFailureText(raw) {
  return `扫描失败：${raw}。请再点一次「立即扫描」；若一直失败，去系统「设置 → 应用 → 权限」确认本应用能访问相册。`;
}

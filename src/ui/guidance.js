/**
 * 装配入口（B14 设计 1.5 · AC-6.3）：initGuidance() = main.js 启动尾调用（接线在 R2）。
 * 双隔离：公告挂载失败不挡引导、引导失败不挡公告——各包一层，只捕函数运行期异常、console.error 后继续；
 * 引导依赖链 import 期失败发生在模块解析期、早于任何隔离层，与既有模块 import 同险（设计 1.5 注明）。
 * B25：透传 onFirstRunDone（引导关闭回调）+ 返回 { onboardingShown }（引导是否挂出 ⇒ 启动序兜底补扫判定）。
 */
import { mountNotice } from './notice.js';
import { maybeShowOnboarding } from './onboarding.js';

/**
 * 启动尾装配：公告先挂（入口常驻优先），再做首进引导判定
 * @param {{ onFirstRunDone?: Function }} [opts] onFirstRunDone = 首进引导关闭回调（完成/跳过同路；重看路径不传）
 * @returns {{ onboardingShown: boolean }} 引导是否挂出（异常吞没路径 = false ⇒ main.js 兜底补扫）
 */
export function initGuidance({ onFirstRunDone } = {}) {
  try {
    mountNotice();
  } catch (err) {
    console.error('公告栏挂载失败:', err);
  }
  let onboardingShown = false;
  try {
    onboardingShown = maybeShowOnboarding({ onClose: onFirstRunDone }) === true;
  } catch (err) {
    console.error('新手引导显示失败:', err);
  }
  return { onboardingShown };
}

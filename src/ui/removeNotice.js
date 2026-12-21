/**
 * 移除撤销提示的单槽跨视图传递（B70）。
 *
 * 场景：详情页移除一张图 → 回图库 → 图库要显示「已从 app 移除：<名字> [撤销]」。
 * 但图库是新渲染的视图，看不出「刚刚有人移除了什么」。
 *
 * 用模块级单槽传一次：详情页 setPending(sticker) → 图库 takePending() 取走并清空。
 * 放模块而不是 store —— 这是一次性 UI 事件，塞进 store 会让所有订阅者收到与己无关的变更。
 */

/** @type {object|null} 待显示的「刚被移除的」记录 */
let pending = null;

/** 记下刚被移除的记录（单槽，后来的覆盖前一个） */
export function setPendingRemoveNotice(sticker) {
  pending = sticker ?? null;
}

/** 取走待显示的记录并清空（恰一次消费） */
export function takePendingRemoveNotice() {
  const v = pending;
  pending = null;
  return v;
}

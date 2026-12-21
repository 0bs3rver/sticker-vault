/**
 * 「关于与支持」固定字面单源：问题反馈入口 / 数据丢失告知等与运行态无关的常驻字面。
 * 分工：`src/services/userCopy.js` = 运行时状态 / 错误处置文案；本模块 = 固定字面。
 * 消费方 = 设置页「问题反馈」区（`src/views/settings.js`）与公告面板（`src/ui/notice.js`）。
 */

/** 问题反馈入口（GitHub Issues 地址单点常量；新建仓库名确定后在此一行更新） */
export const ISSUES_URL = 'https://github.com/0bs3rver/sticker-vault/issues';
/** 问题反馈入口的可见文本 */
export const ISSUES_LABEL = 'GitHub Issues';
/** 数据丢失告知（同机可恢复 · 换机不可 + 可执行的下一步）；设置页与公告面板两处渲染同一常量，DOM 文本逐字相等（AC-1） */
export const DATA_LOSS_NOTICE = '导出备份可保住花了钱的标注：同一台手机卸载重装、或清空数据后，先把图重新导进来（或扫描登记）、再导入备份即可恢复。换一台手机则不能——备份按本机图片编号对应：新手机上的编号不同，导入会全部跳过；万一编号撞上别的图，还会把标注贴错。换机后请在新机上重新导入并重新标注（按量计费）。原图不受影响；备份只含标注、不含原图（原图在系统相册）。';

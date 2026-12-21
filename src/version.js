/**
 * 应用版本常量（B14 设计 1.4 · D7）：字面 ≡ package.json version，AC-5.4 同步机验、漂移即红。
 * 否决 fetch('package.json')——开发服务器只出 src/、Capacitor 资产面同样无；零编译契约下否决构建注入。
 */
export const APP_VERSION = '0.10.13';

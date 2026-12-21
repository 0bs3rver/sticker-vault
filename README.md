# 表情锦囊（Sticker Vault）

表情包太多，找不到想发的那张？

**表情锦囊**是一款安卓本地表情包管理工具（Capacitor 8 + 纯静态零构建 Web 前端）。它给每张表情包自动打上中文标签、描述和图上的文字，输入当时会打的词就能搜出想要的那张，点一下复制到剪贴板，回聊天软件直接粘贴发送。

---

## 三步用起来

1. **把表情包导进来**：在手机相册里选中表情包，分享到「表情锦囊」；也可以在导入页点「选择图片」。
2. **等它自动标注**：在设置页填上你自己配置的视觉模型（Vision）API Key，应用会给每张图生成 3~6 个中文标签、一句用途描述，以及图上文字的原样转录。
3. **搜到就复制**：输入关键词，标签、描述和图上的字会一起搜；点一下图片就复制到剪贴板，回聊天软件长按粘贴。想发给其他 app 可以用系统分享面板，GIF 复制过去仍保持动画。

---

## 主要功能

- **导入与本地副本**：导入时会把图片复制一份到应用私有目录，之后在系统相册里删掉原图也不影响搜索、浏览和发送；重复导入会自动跳过。
- **自动标注**：既有描述场合与情绪的用法词，也有描述画面内容的画面词；标注失败会自动退避重试，断网先排队、连上后继续，切到后台自动暂停、回到应用继续。
- **关键词检索**：标签全等排最前，其次按标签子串、图上文字（OCR）、用途描述综合排序；同词命中越多排得越靠前。
- **详情页纠错与重标**：标签和描述可以随时修改，保存后立刻生效；支持写备注并单张重新标注。
- **移除与恢复**：从图库移除某张图后不再出现在搜索里，但保留最近 50 张标注快照，误删可在「已移除」页找回。
- **备份与诊断日志**：支持一键导出/导入标注 JSON 备份，以及导出最近 1000 条请求诊断日志。
- **完全离线浏览**：浏览、搜索、复制、分享与本地备份都在手机本机完成，断网照常使用。

---

## 使用技巧

- **换一种说法再搜**：可以按用法搜（想在什么场合发）、按画面搜（图里画了什么），也可以直接搜图上的字幕原话。
- **点图就是复制**：点一下图就进了剪贴板，切回微信等聊天软件长按输入框粘贴即可。
- **断网照常可用**：只有标注阶段需要联网，其余功能全在本地运行。

---

## 数据与隐私

- **无账号、无注册**：图片和标注结果全部保存在手机本地的 IndexedDB 与应用私有存储中。
- **只传你导入的图**：应用不会扫描或读取未导入的相册内容；标注阶段仅将你主动导入的图片发往你在设置页填写的 AI 视觉服务，由你的模型服务商按量计费。
- **WebView 明文开关说明**：应用保留 `android:usesCleartextTraffic="true"` 与 `MIXED_CONTENT_ALWAYS_ALLOW`，以兼容用户自配的 `http://` 模型端点；默认接口与更新检查均走 `https://`。

---

## 本地开发与构建

项目采用 **纯静态 Web 前端 + Capacitor 8**，前端零构建（原生 ES Modules + 手写 DOM + JSDoc）。

### 前端运行与测试

环境要求：Node.js ≥ 20。

```sh
npm ci
npm test                           # 逻辑层单元测试（node --test）
npx playwright install chromium    # 首次运行 e2e 时安装对应版本的 Chromium
npx playwright test                # 端到端测试（fixture 驱动，不连真机）
npm run dev                        # 本地预览（默认 http://127.0.0.1:4173）
```

### Android 同步与打包

环境要求：JDK 21、Android SDK（API 36）。

```sh
npm ci
npx cap sync android
cd android
./gradlew assembleDebug          # macOS / Linux
gradlew.bat assembleDebug        # Windows
```

- `src/vendor/capacitor.js` 为手工打包的 `@capacitor/core` 浏览器桥接（MIT License），请保持原样不要覆盖。
- `android/gradle/wrapper/gradle-wrapper.properties` 使用腾讯云 Gradle 镜像，`android/build.gradle` 使用阿里云 Maven 镜像；海外环境可按需切换回官方源。
- Release 构建通过本地 `android/keystore.properties`（与 `*.keystore` 均不入库）读取签名配置；缺少该文件时 release 构建会显式报错（fail-closed）。

---

## 反馈与许可

- **问题反馈**：欢迎通过本仓库的 **GitHub Issues** 提交问题或建议。
- **开源许可**：本项目采用 **GNU Affero General Public License v3.0 only**（`AGPL-3.0-only`）发布，完整条款见 [LICENSE](LICENSE)；第三方开源组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

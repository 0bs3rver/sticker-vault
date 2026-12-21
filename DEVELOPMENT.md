# 本地开发与构建指南

> 本文档面向需要本地运行、调试或自行打包 Android 安装包的开发者。普通用户使用说明见 [README.md](README.md)。

## 项目架构

- **前端（`src/`）**：纯静态原生 ES Modules + 手写 DOM + JSDoc，**零前端构建步骤**。
- **移动端壳（`android/`）**：Capacitor 8，包含相册读取、复制/分享、分享导入与整包更新四个本地插件。
- **测试（`tests/`）**：逻辑层单元测试（`node --test`）与端到端测试（Playwright，fixture 驱动，不连真机）。

## 前端运行与测试

环境要求：Node.js ≥ 20。

```sh
npm ci
npm test                           # 逻辑层单元测试（node --test）
npx playwright install chromium    # 首次运行 e2e 时安装对应版本的 Chromium
npx playwright test                # 端到端测试（fixture 驱动，不连真机）
npm run dev                        # 本地预览（默认 http://127.0.0.1:4173）
```

修改 `src/` 后如需同步到 Android 壳工程，须执行 `npx cap sync android`。

## Android 同步与打包

环境要求：JDK 21、Android SDK（API 36）。

```sh
npm ci
npx cap sync android
cd android
./gradlew assembleDebug          # macOS / Linux
gradlew.bat assembleDebug        # Windows
```

- **Gradle / Maven 镜像**：`android/gradle/wrapper/gradle-wrapper.properties` 默认使用腾讯云 Gradle 镜像，`android/build.gradle` 默认配置阿里云 Maven 镜像；海外环境可按需切换回官方源（`services.gradle.org` / `dl.google.com` / `repo.maven.apache.org`）。
- **Release 签名（fail-closed）**：`android/app/build.gradle` 的 `signingConfigs.release` 读取本地 `android/keystore.properties`（该文件与 `*.keystore` 均不入库）。当 `keystore.properties` 缺失时 release 构建会显式失败（fail-closed），debug 构建不受影响。

## 工程注意事项

- **`src/vendor/capacitor.js` 为手工打包产物**：它是 `@capacitor/core` 浏览器桥接层（MIT License，见 `THIRD_PARTY_NOTICES.md`），随仓库静态托管以维持前端零构建，请保持原样不要覆盖。
- **WebView 明文流量开关（刻意保留）**：`android/app/src/main/AndroidManifest.xml` 的 `android:usesCleartextTraffic="true"` 与 `android/app/src/main/java/com/obs3rver/stickervault/MainActivity.java` 的 `MIXED_CONTENT_ALWAYS_ALLOW` 用于兼容用户在设置页自配的 `http://` 模型端点；应用自身的默认接口与更新检查均走 `https://`。
- **`FileProvider` 边界**：`android/app/src/main/res/xml/file_paths.xml` 仅声明了应用私有目录 `<files-path path="stickers/" />` 与 `<cache-path path="." />`，且 `FileProvider` 未导出（`exported="false"`），仅在用户主动分享或安装更新时按次授予临时 URI 权限。

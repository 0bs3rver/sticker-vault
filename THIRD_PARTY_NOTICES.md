# Third-Party Notices

本项目（表情锦囊 / Sticker Vault）采用 **GNU Affero General Public License v3.0 only**（`AGPL-3.0-only`，见 `LICENSE`）发布。
本项目兼容以下第三方开源组件，各自版权与许可条款汇总如下：

---

## 1. Capacitor（`@capacitor/core`、`@capacitor/android`、`@capacitor/cli`）

- 用途：Android 原生壳与 WebView 桥接运行时（含 `src/vendor/capacitor.js` 手工打包产物）
- 来源：https://capacitorjs.com/ · https://github.com/ionic-team/capacitor
- 许可证：MIT License

```text
The MIT License (MIT)

Copyright (c) 2017-present Drifty Co.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

---

## 2. AndroidX & Android Support Libraries

- 用途：Android 原生壳工程依赖（通过 Gradle 拉取，不直接入库）
- 来源：https://developer.android.com/jetpack/androidx
- 许可证：Apache License 2.0（https://www.apache.org/licenses/LICENSE-2.0）

---

## 3. Playwright（`@playwright/test`，仅测试开发依赖）

- 用途：端到端回归测试（`tests/e2e/`），不打包进 APK
- 来源：https://playwright.dev/ · https://github.com/microsoft/playwright
- 许可证：Apache License 2.0（https://www.apache.org/licenses/LICENSE-2.0）

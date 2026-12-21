package com.obs3rver.stickervault;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 本地自定义插件注册：必须在 super.onCreate() 之前（super 内部 load() 消费插件表）
        registerPlugin(AlbumPlugin.class);
        registerPlugin(SharePlugin.class); // B10 发送面桥（ShareNative，设计 2）
        registerPlugin(UpdatePlugin.class); // B15 更新链桥（UpdateNative，设计 2）
        registerPlugin(ImportPlugin.class); // B50 导入面桥（ImportNative，设计 §2.3）
        super.onCreate(savedInstanceState);
        // 保留（与 Manifest usesCleartextTraffic 同组）：app 页为 https://localhost，用户自配的 http:// 模型端点
        // 属 mixed content，需放行以保持 http/https 自配端点均可用（docs/design/v1-brand-distribution-design.md §4.1 / §4.4 / §10 D6）
        android.webkit.WebView bridgeWv = getBridge() != null ? getBridge().getWebView() : null;
        if (bridgeWv != null) {
            bridgeWv.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        // 分支 B 壳（1.8）：API 33+ 注册预测性返回回调，与 onBackPressed 同判据汇入 handleBack（<33 设备仍走遗留分发）
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
    }

    /** 系统返回键（B7 件④ · 设计 1.6/1.8）：直接进入 handleBack 判据序 */
    @Override
    public void onBackPressed() {
        handleBack();
    }

    /** 返回判据序（1.8 共享底座，分支 A/B 同源）：① canGoBack → goBack；② hash 非根 → 委派 JS 导航栈；③ 根页/无栈 → 退出 */
    private void handleBack() {
        if (getBridge() == null || getBridge().getWebView() == null) {
            super.onBackPressed(); // 桥未 ready → 退出（防 NPE 直退）
            return;
        }
        android.webkit.WebView wv = getBridge().getWebView();
        if (wv.canGoBack()) {
            wv.goBack(); // ① 回上一页（1.6 行 1 不变）
            return;
        }
        String url = wv.getUrl();
        int i = url == null ? -1 : url.indexOf('#');
        String hash = i >= 0 ? url.substring(i) : "";
        if (!hash.isEmpty() && !hash.equals("#") && !hash.equals("#/")) {
            // ② 非根页且历史无 back 可用 → 委派 JS 导航栈（只发不收，无回环）
            wv.evaluateJavascript("window.__logicalBack&&window.__logicalBack()", null);
            return;
        }
        super.onBackPressed(); // ③ 根页 / 无栈 → 退出（1.6 行 2 不变）
    }
}

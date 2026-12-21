package com.obs3rver.stickervault;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import com.getcapacitor.JSObject;

/**
 * 相册权限助手（B21 §3.3 第一杠杆 · 自 AlbumPlugin 机械搬出 · 包私有）。
 * 职责：授权级别判定（currentLevel）· 级别 → JS 结果包裹（accessResult）· 单权限 granted。
 * 行为与 AlbumPlugin 原私有三件逐字等价——唯一差异是 Context 由调用点显式传入（B21 设计 2.1）。
 */
final class AlbumAccess {

    private AlbumAccess() {
    }

    /** 当前设备的授权级别；未授权返回 null（需要弹系统授权框） */
    static String currentLevel(Context ctx, int sdkInt) {
        if (sdkInt >= 34) {
            boolean visualSelected = granted(ctx, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED);
            if (visualSelected) {
                return granted(ctx, Manifest.permission.READ_MEDIA_IMAGES) ? "full" : "partial";
            }
            return granted(ctx, Manifest.permission.READ_MEDIA_IMAGES) ? "full" : null;
        }
        if (sdkInt >= 33) {
            return granted(ctx, Manifest.permission.READ_MEDIA_IMAGES) ? "full" : null;
        }
        return granted(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) ? "full" : null;
    }

    /** 级别 → JS 结果包裹（形状同 requestAccess / reselect / openAppSettings 回场 · 无需 unwrap） */
    static JSObject accessResult(String level) {
        JSObject ret = new JSObject();
        ret.put("level", level);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        return ret;
    }

    /** 单权限是否已授予 */
    private static boolean granted(Context ctx, String permission) {
        return ctx.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }
}

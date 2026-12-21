package com.obs3rver.stickervault;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;

/**
 * 更新链原生桥（B15 设计 2，name="UpdateNative"，与 AlbumPlugin/SharePlugin 同款本地注册于 MainActivity）。
 * JS 桥接口：registerPlugin('UpdateNative') 后
 *   getVersionName()           → { versionName }（versionName 单一事实源 build.gradle 的运行时读面）
 *   writeChunk({data, offset}) → { bytesWritten }（offset 0 截断重建 · 4MB 分块 base64 → cacheDir/updates/update.apk）
 *   canInstall()               → { granted }（API 26+ canRequestPackageInstalls；<26 无逐应用授权位 → 恒 true）
 *   openInstallPermission()    → {}（ACTION_MANAGE_UNKNOWN_APP_SOURCES 按包引导设置页）
 *   installApk()               → {}（守卫未授权 reject EPERM → FileProvider URI + ACTION_VIEW 调起系统安装器）
 * reject 码（本插件局部，不并入媒体十码族——消费方不同）：EBADARGS（参数）· EPERM（未授权安装）·
 *   EWRITE（缓存区读写失败）· EINSTALL（Intent 失败）。
 * file_paths.xml cache-path path="." 已在位 → cacheDir/updates/ 子目录可服务（设计 1.1 写入链）。
 */
@CapacitorPlugin(name = "UpdateNative")
public class UpdatePlugin extends Plugin {

    private static final String APK_REL = "updates/update.apk";

    /** 读版本号：PackageManager PackageInfo.versionName（运行时读面，与 build.gradle versionName 同源） */
    @PluginMethod
    public void getVersionName(PluginCall call) {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            JSObject ret = new JSObject();
            ret.put("versionName", info.versionName);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取版本号失败: " + e.getMessage());
        }
    }

    /**
     * 分块写更新包：入参 { data: base64, offset: number }；offset 0 → 截断重建，否则定位续写。
     * 成功 resolve { bytesWritten = offset + 本块字节（累计回传）}；失败 reject EBADARGS / EWRITE。
     */
    @PluginMethod
    public void writeChunk(PluginCall call) {
        String data = call.getString("data");
        Object raw = call.getData().opt("offset");
        if (data == null || data.isEmpty() || !(raw instanceof Number) || ((Number) raw).longValue() < 0) {
            call.reject("data 须为非空 base64、offset 须为非负数", "EBADARGS");
            return;
        }
        long offset = ((Number) raw).longValue();
        File apk = new File(getContext().getCacheDir(), APK_REL);
        File parent = apk.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.exists()) {
            call.reject("缓存目录创建失败: " + parent, "EWRITE");
            return;
        }
        byte[] chunk;
        try {
            chunk = Base64.decode(data, Base64.NO_WRAP);
        } catch (IllegalArgumentException e) {
            call.reject("base64 解码失败: " + e.getMessage(), "EBADARGS");
            return;
        }
        try (RandomAccessFile raf = new RandomAccessFile(apk, "rw")) {
            if (offset == 0) raf.setLength(0); // offset 0 截断重建（重试整包重下不留残块）
            raf.seek(offset);
            raf.write(chunk);
            JSObject ret = new JSObject();
            ret.put("bytesWritten", offset + chunk.length);
            call.resolve(ret);
        } catch (IOException e) {
            call.reject("缓存写入失败: " + e.getMessage(), "EWRITE");
        }
    }

    /**
     * 是否可安装未知应用：API 26+ 查 per-app 授权位；<26 无该机制（全局「未知来源」设置面）→ 恒 true，
     * 安装 Intent 照常调起、由系统按全局设置处置（minSdk 24 分支，设计 canInstall 映射）。
     */
    @PluginMethod
    public void canInstall(PluginCall call) {
        try {
            boolean granted =
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                            || getContext().getPackageManager().canRequestPackageInstalls();
            JSObject ret = new JSObject();
            ret.put("granted", granted);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("查询安装授权失败: " + e.getMessage());
        }
    }

    /** 引导「安装未知应用」授权设置页（按本包定位）→ resolve {}；设置页不可用 → 无码 reject（JS 回授权态可重试） */
    @PluginMethod
    public void openInstallPermission(PluginCall call) {
        try {
            Intent intent =
                    new Intent(
                            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            Uri.parse("package:" + getContext().getPackageName()));
            getActivity().startActivity(intent);
            call.resolve(new JSObject());
        } catch (ActivityNotFoundException e) {
            call.reject("系统设置页不可用: " + e.getMessage());
        } catch (Exception e) {
            call.reject("打开授权页失败: " + e.getMessage());
        }
    }

    /**
     * 调起系统安装器：守卫 canInstall（未授权 → EPERM）→ 缓存包存在（缺失 → EWRITE）→
     * FileProvider URI（authority ${applicationId}.fileprovider）+ ACTION_VIEW +
     * application/vnd.android.package.archive + FLAG_GRANT_READ_URI_PERMISSION → startActivity → resolve {}。
     * 非静默安装：系统安装器弹出即判据达成，app 不监听系统结果（设计 1.1 · 裁决 1）。
     */
    @PluginMethod
    public void installApk(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getContext().getPackageManager().canRequestPackageInstalls()) {
            call.reject("未授权安装未知应用", "EPERM");
            return;
        }
        File apk = new File(getContext().getCacheDir(), APK_REL);
        if (!apk.exists()) {
            call.reject("更新包不存在: " + apk, "EWRITE");
            return;
        }
        try {
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            // T-UPDATE-B 实测：隐式 resolve 在本 ROM 落进「打开方式」且候选不含安装器（可见性声明已加仍如此）——
            // 显式探测安装器包名（queries 已声明可见）直连；探不到则回落隐式
            for (String pkg : new String[]{"com.miui.packageinstaller", "com.android.packageinstaller", "com.google.android.packageinstaller"}) {
                intent.setPackage(pkg);
                if (intent.resolveActivity(getContext().getPackageManager()) != null) break;
                intent.setPackage(null);
            }
            getActivity().startActivity(intent);
            call.resolve(new JSObject());
        } catch (ActivityNotFoundException e) {
            call.reject("无应用可处理安装: " + e.getMessage(), "EINSTALL");
        } catch (Exception e) {
            call.reject("调起安装器失败: " + e.getMessage(), "EINSTALL");
        }
    }
}

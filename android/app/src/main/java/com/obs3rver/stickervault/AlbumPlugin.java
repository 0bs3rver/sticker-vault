package com.obs3rver.stickervault;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.LinkedHashMap;
import org.json.JSONException;

/**
 * 自定义相册插件（设计 §1.6，Phase A 落码 / Phase B 编译与真机验证）。
 * JS 桥接口：registerPlugin('AlbumNative') 后
 *   requestAccess() → { level:'full'|'partial'|'denied', sdkInt:number }
 *   reselect()      → { level:'full'|'partial'|'denied', sdkInt:number }（形状同 requestAccess · B17 partial 扩选）
 *   listAlbums()    → { albums:  [{ albumId, displayName, relativePath, count }] }（JS 侧解开为裸数组）
 *   listMedia(ids)  → { media:   [{ mediaId, albumId, displayName, relativePath,
 *                                  mimeType, sizeBytes, dateAddedMs }] }
 *   readMedia(id)   → { data:    原文件字节 base64（NO_WRAP）}（B7 设计 1.2，字节逻辑在 MediaAccess）
 *   getThumbnail(id)→ { dataUrl: "data:image/jpeg;base64,…" }（B7 设计 1.3，缩略图 LRU 缓存归 MediaAccess）
 *   transcodeImage(data)→ { data: JPEG 字节 base64（NO_WRAP）}（B8 设计 1.3，转码逻辑在 MediaAccess.transcodeJpeg）
 *   openAppSettings() → { level, sdkInt }（B21 跳本应用系统设置详情页 · 返回时活动结果回调 settle）
 * 权限三分支按 Build.VERSION.SDK_INT 全预写（D5，分支真机验证待 S4）：
 *   ≥34 READ_MEDIA_IMAGES（系统「全部/仅选择」，选部分时仅授 VISUAL_USER_SELECTED → partial）
 *   33  READ_MEDIA_IMAGES → full/denied
 *   ≤32 READ_EXTERNAL_STORAGE（manifest maxSdkVersion=32）→ full/denied
 * 说明：PluginCall.resolve 只收 JSON 对象，两个列表方法在 Java 侧带包裹键，
 * 由 services/albumSource.js 解开后对 JS 呈裸数组（设计契约形状）。
 */
@CapacitorPlugin(
    name = "AlbumNative",
    permissions = {
        @Permission(strings = { Manifest.permission.READ_MEDIA_IMAGES }, alias = "images"),
        @Permission(strings = { Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED }, alias = "visualSelected"),
        @Permission(strings = { Manifest.permission.READ_EXTERNAL_STORAGE }, alias = "storage")
    }
)
public class AlbumPlugin extends Plugin {

    @PluginMethod
    public void requestAccess(PluginCall call) {
        int sdkInt = Build.VERSION.SDK_INT;
        String level = AlbumAccess.currentLevel(getContext(), sdkInt);
        if (level != null) {
            call.resolve(AlbumAccess.accessResult(level));
            return;
        }
        // ActivityResultLauncher 必须在 UI 线程启动（插件方法体在后台 HandlerThread 执行）
        String alias = sdkInt >= 33 ? "images" : "storage";
        getActivity().runOnUiThread(() -> requestPermissionForAlias(alias, call, "onAccessResult"));
    }

    @PermissionCallback
    private void onAccessResult(PluginCall call) {
        String level = AlbumAccess.currentLevel(getContext(), Build.VERSION.SDK_INT);
        call.resolve(AlbumAccess.accessResult(level != null ? level : "denied"));
    }

    /** B17「添加相册」：partial → 再请求 READ_MEDIA_VISUAL_USER_SELECTED → 系统给出「选择更多照片」reselect 入口；
     * full / denied → 零系统框直返当前 level（reselect 只服务 partial 扩选，首授权入口归 requestAccess） */
    @PluginMethod
    public void reselect(PluginCall call) {
        String level = AlbumAccess.currentLevel(getContext(), Build.VERSION.SDK_INT);
        if (!"partial".equals(level)) {
            call.resolve(AlbumAccess.accessResult(level != null ? level : "denied"));
            return;
        }
        // ActivityResultLauncher 必须在 UI 线程启动（同 requestAccess 注）
        // T-ADD-R 硬门实测（API 36）：请求已授的 visualSelected 系统 18ms 直回 granted 不弹框——
        // partial 态下请求 READ_MEDIA_IMAGES（alias "images"）才触发系统「选择更多照片/允许全部」选择器
        getActivity().runOnUiThread(() -> requestPermissionForAlias("images", call, "onAccessResult"));
    }

    /** B21 条目②：跳本应用系统设置详情页（denied 重授权入口）；设置页返回时以活动结果回调 settle（回场信号）。 */
    @PluginMethod
    public void openAppSettings(PluginCall call) {
        // ActivityResultLauncher 必须在 UI 线程启动（插件方法体在后台 HandlerThread 执行 · 同 requestAccess / reselect）
        getActivity().runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getContext().getPackageName()));
                startActivityForResult(call, intent, "onSettingsReturned");
            } catch (ActivityNotFoundException e) {
                call.reject("系统设置页不可用: " + e.getMessage());
            } catch (Exception e) {
                call.reject("打开系统设置失败: " + e.getMessage());
            }
        });
    }

    /** 系统设置页返回 → 重算级别并 resolve（形状同 requestAccess / reselect · 未授权映射 denied） */
    @ActivityCallback
    private void onSettingsReturned(PluginCall call, ActivityResult result) {
        if (call == null) return;
        String level = AlbumAccess.currentLevel(getContext(), Build.VERSION.SDK_INT);
        call.resolve(AlbumAccess.accessResult(level != null ? level : "denied"));
    }

    /** 按相册 bucket 分组列相册：RELATIVE_PATH LIKE 'Pictures/%'（REQ 1.1 只碰 Pictures/ 标准目录） */
    @PluginMethod
    public void listAlbums(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("列相册需要 Android 10+（RELATIVE_PATH bucket 查询）", "ENOSDK");
            return;
        }
        JSArray albums = new JSArray();
        try (Cursor cursor = getContext().getContentResolver().query(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                AlbumQuery.ALBUM_PROJECTION,
                MediaStore.MediaColumns.RELATIVE_PATH + " LIKE ?",
                new String[] { AlbumQuery.PICTURES_LIKE },
                null)) {
            LinkedHashMap<String, JSObject> grouped = new LinkedHashMap<>();
            while (cursor != null && cursor.moveToNext()) {
                String albumId = String.valueOf(cursor.getLong(0));
                JSObject album = grouped.get(albumId);
                if (album == null) {
                    album = new JSObject();
                    album.put("albumId", albumId);
                    album.put("displayName", cursor.isNull(1) ? "未命名" : cursor.getString(1));
                    album.put("relativePath", cursor.isNull(2) ? "Pictures/" : cursor.getString(2));
                    album.put("count", 0);
                    grouped.put(albumId, album);
                }
                album.put("count", album.getInt("count") + 1);
            }
            for (JSObject album : grouped.values()) {
                albums.put(album);
            }
        } catch (Exception e) {
            call.reject("查询相册失败: " + e.getMessage(), "EQUERY", e);
            return;
        }
        JSObject ret = new JSObject();
        ret.put("albums", albums);
        call.resolve(ret);
    }

    /** 按相册 bucket 过滤列图片；albumIds 为空 = 不过滤（仍限定 Pictures/）。DATE_ADDED 秒 → 毫秒 ×1000 */
    @PluginMethod
    public void listMedia(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("列图片需要 Android 10+（RELATIVE_PATH bucket 查询）", "ENOSDK");
            return;
        }
        JSArray albumIds = call.getArray("albumIds");
        AlbumQuery.Selection query;
        try {
            query = AlbumQuery.mediaSelection(albumIds);
        } catch (JSONException | NumberFormatException e) {
            call.reject("albumIds 须为数字数组: " + e.getMessage(), "EBADARGS", e);
            return;
        }
        JSArray media = new JSArray();
        try (Cursor cursor = getContext().getContentResolver().query(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                AlbumQuery.MEDIA_PROJECTION,
                query.selection,
                query.args,
                MediaStore.MediaColumns.DATE_ADDED + " DESC")) {
            while (cursor != null && cursor.moveToNext()) {
                JSObject item = new JSObject();
                item.put("mediaId", cursor.getLong(0));
                item.put("albumId", String.valueOf(cursor.getLong(3)));
                item.put("displayName", cursor.isNull(1) ? "" : cursor.getString(1));
                item.put("relativePath", cursor.isNull(2) ? "" : cursor.getString(2));
                item.put("mimeType", cursor.isNull(4) ? "" : cursor.getString(4));
                item.put("sizeBytes", cursor.getLong(5));
                item.put("dateAddedMs", cursor.getLong(6) * 1000L);
                media.put(item);
            }
        } catch (Exception e) {
            call.reject("查询图片失败: " + e.getMessage(), "EQUERY", e);
            return;
        }
        JSObject ret = new JSObject();
        ret.put("media", media);
        call.resolve(ret);
    }

    /**
     * 取原文件字节 base64（B7，B3 取字节契约兑现，设计 1.2）。
     * 守卫序：参数（instanceof Number——getLong 仅认 Long 不可用）→ 权限（读路径不弹授权框）→ MediaAccess。
     * 成功 resolve { data }；失败 reject：EBADARGS/EACCESS/ENOENT/ETOOLARGE/ETIMEOUT/EREAD。
     */
    @PluginMethod
    public void readMedia(PluginCall call) {
        Object raw = call.getData().opt("mediaId");
        if (!(raw instanceof Number) || ((Number) raw).longValue() <= 0) {
            call.reject("mediaId 须为正整数", "EBADARGS");
            return;
        }
        long id = ((Number) raw).longValue();
        if (AlbumAccess.currentLevel(getContext(), Build.VERSION.SDK_INT) == null) {
            call.reject("无相册读取权限", "EACCESS");
            return;
        }
        try {
            JSObject ret = new JSObject();
            ret.put("data", MediaAccess.readMediaBase64(getContext(), id));
            call.resolve(ret);
        } catch (MediaAccessException e) {
            call.reject(e.getMessage(), e.getCode());
        }
    }

    /**
     * 取系统缩略图 data URL（B7，B2 渲染期派生契约兑现，设计 1.3）。
     * 守卫序：SDK（loadThumbnail 自 API 29 → ENOSDK）→ 参数 → 权限 → MediaAccess（LRU 命中直返）。
     * 成功 resolve { dataUrl }；失败 reject：ENOSDK/EBADARGS/EACCESS/ENOENT/EREAD → 消费侧占位回落。
     */
    @PluginMethod
    public void getThumbnail(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("缩略图需要 Android 10+（loadThumbnail）", "ENOSDK");
            return;
        }
        Object raw = call.getData().opt("mediaId");
        if (!(raw instanceof Number) || ((Number) raw).longValue() <= 0) {
            call.reject("mediaId 须为正整数", "EBADARGS");
            return;
        }
        long id = ((Number) raw).longValue();
        if (AlbumAccess.currentLevel(getContext(), Build.VERSION.SDK_INT) == null) {
            call.reject("无相册读取权限", "EACCESS");
            return;
        }
        try {
            JSObject ret = new JSObject();
            ret.put("dataUrl", MediaAccess.thumbnailDataUrl(getContext(), id));
            call.resolve(ret);
        } catch (MediaAccessException e) {
            call.reject(e.getMessage(), e.getCode());
        }
    }

    /**
     * 转码任意图片字节 → JPEG base64（B8 设计 1.3，字节逻辑在 MediaAccess.transcodeJpeg）。
     * 守卫序：SDK<28 → ENOSDK（BitmapFactory 解 HEIF 需 API 28+，fail-fast 零请求）→ 参数 → MediaAccess
     * （长度守卫 ETOOLARGE / 解码压缩失败 ETRANSCODE 归本类）。
     * 无权限守卫（纯字节计算不碰文件）。成功 resolve { data }；失败 reject：ENOSDK/EBADARGS/ETOOLARGE/ETRANSCODE。
     */
    @PluginMethod
    public void transcodeImage(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            call.reject("图片转码需要 Android 9+（BitmapFactory HEIF 解码）", "ENOSDK");
            return;
        }
        Object raw = call.getData().opt("data");
        if (!(raw instanceof String) || ((String) raw).isEmpty()) {
            call.reject("data 须为非空 base64 字符串", "EBADARGS");
            return;
        }
        try {
            JSObject ret = new JSObject();
            ret.put("data", MediaAccess.transcodeJpeg((String) raw));
            call.resolve(ret);
        } catch (MediaAccessException e) {
            call.reject(e.getMessage(), e.getCode());
        }
    }
}

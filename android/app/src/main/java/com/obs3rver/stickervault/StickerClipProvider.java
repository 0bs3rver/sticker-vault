package com.obs3rver.stickervault;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import java.io.File;
import java.io.FileNotFoundException;
import java.util.List;

/**
 * 剪贴板专用 provider（B50 §2.3.1 · D15，authority = "&lt;pkg&gt;.stickerclip"）。
 * 为什么需要它：分享链有 Intent.FLAG_GRANT_READ_URI_PERMISSION，剪贴板没有——ClipData 只带 URI 与 mime、不带任何 flag；
 * FileProvider 是 exported="false"，粘贴方拿不到授权就是 SecurityException。所以复制链的 URI 由本 provider 供出：
 * 它自己声明 exported="true" 且不声明 readPermission ⇒ 任何包都能读，与「粘贴目标是谁、它有没有媒体权限」无关。
 * 这不是疏忽：改成 exported="false" 或加 readPermission，用户点「复制」到微信就必然失败，而复制到微信是本 app 的主动作。
 *
 * 安全面（就这三条，见 §2.3.1）：
 * 1) 只服务 &lt;filesDir&gt;/stickers/ 下、名字匹配 64 位 hex + 五族后缀/bin 的单个文件：
 *    不接受子路径，名字含 "/" 或 ".." 一律拒；不实现目录列举（query 恒 null），insert/update/delete 一律抛。
 * 2) 名字 = 内容哈希 ⇒ 没拿到这个 URI 的调用方猜不到，无从枚举。
 * 3) getType() 按后缀回 mime（mime 表只在 ImageMagic 一份），供粘贴方分派。
 */
public class StickerClipProvider extends ContentProvider {

    /** authority 后缀：与 AndroidManifest 的 ${applicationId}.stickerclip 同源 */
    static final String AUTHORITY_SUFFIX = ".stickerclip";

    /** 复制链的 URI 构造点（只有纯 ASCII 文件名的私有贴纸才会走到这里） */
    static Uri uriFor(Context ctx, String fileName) {
        return new Uri.Builder()
            .scheme("content")
            .authority(ctx.getPackageName() + AUTHORITY_SUFFIX)
            .appendPath(fileName)
            .build();
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    /** 不实现列举：任何查询都返回空（导出面的安全边界，§2.3.1） */
    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        return null;
    }

    @Override
    public String getType(Uri uri) {
        String fileName = safeFileName(uri);
        return fileName == null ? null : ImageMagic.mimeByExt(ImportedFiles.extOf(fileName));
    }

    /** 只读打开：单文件、名字合法、文件在盘；其余一律 FileNotFoundException（不泄露目录信息） */
    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) {
            throw new FileNotFoundException("StickerClipProvider 只提供只读访问: mode=" + mode);
        }
        String fileName = safeFileName(uri);
        if (fileName == null) {
            throw new FileNotFoundException("非法贴纸路径: " + uri);
        }
        File file = ImportedFiles.fileFor(getContext(), fileName);
        if (file == null || !file.isFile()) {
            throw new FileNotFoundException("私有文件不存在: " + fileName);
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("StickerClipProvider 只读");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("StickerClipProvider 只读");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("StickerClipProvider 只读");
    }

    /** URI → 合法文件名（单段、无 "/" 与 ".."、匹配内容哈希命名）；任一不满足返回 null */
    private static String safeFileName(Uri uri) {
        if (uri == null) return null;
        List<String> segments = uri.getPathSegments();
        if (segments == null || segments.size() != 1) return null;
        String name = segments.get(0);
        if (name == null || name.contains("/") || name.contains("..")) return null;
        return ImportedFiles.isValidFileName(name) ? name : null;
    }
}

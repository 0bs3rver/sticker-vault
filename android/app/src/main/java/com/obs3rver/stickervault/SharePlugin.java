package com.obs3rver.stickervault;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * 发送面原生桥（B10 设计 2，name="ShareNative"，与 AlbumPlugin 同款本地注册于 MainActivity）。
 * JS 桥接口：registerPlugin('ShareNative') 后
 *   copyToClipboard({ mediaId, name } | { file, name }) → { mime: 嗅探真 mime（JS 文案分派唯一依据）}
 *   shareImage({ mediaId } | { file })                  → {}（startActivity 即 resolve，选择器弹出 = 判据达成点）
 * B50 扩 file 键（D12：扩参不新开方法；与 mediaId 恰一）：file = 私有副本文件名，URI 权威分工见 §2.3.1——
 * 分享走 FileProvider + Intent 授权，复制走 StickerClipProvider（剪贴板无授权通道，D15）。
 * 两方法载荷 = MediaStore 原文件 content URI 直通：零字节过 JS、零位图/压缩/转码/编码加工（REQ 2.3
 * 零加工结构证明，AC-1.5b 负向自证）；GIF/HEIC 保真由文件语义保证（1.4）。
 * B26 A4：saveBackupFile({ name, data }) → 导出备份落盘（API ≥29 写系统「下载」请求回读真实名；24–28 写缓存 + FileProvider 分享）。
 * 错误码（B10 十码族 +ESHARE/ECLIP，D9）：EBADARGS/ENOENT/EACCESS/ECLIP（复制）· EBADARGS/ENOENT/EACCESS/ESHARE（分享）
 * · saveBackupFile 局部码 EBADARGS/EWRITE/ESHARE（消费方与媒体十码族不同）。
 */
@CapacitorPlugin(name = "ShareNative")
public class SharePlugin extends Plugin {

    /** 嗅探失败携带错误码（与 reject code 同族，消费侧 err.code 分流面连续） */
    private static final class MimeSniffException extends Exception {
        final String code;

        MimeSniffException(String message, String code) {
            super(message);
            this.code = code;
        }
    }

    /**
     * 复制到系统剪贴板（B10 设计 1.3；B50 扩 file 键 · D12/D15）。
     * 守卫序：参数（mediaId 与 file 恰一）→ name 缺失（EBADARGS）→ 取 mime
     * （file 分支：私有文件在盘 → 魔数嗅探，缺失 ENOENT · 读拒 EACCESS；mediaId 分支：既有嗅探链）
     * → 手工 ClipData（label=name、mime=真值、item=URI——newUri 糖取登记 mime 会撒谎）→ setPrimaryClip
     * （失败/无服务 → ECLIP）→ resolve { mime }。setPrimaryClip 为系统服务调用，零权限需求。
     * URI 权威分工（§2.3.1）：file 分支走 StickerClipProvider（剪贴板无授权通道，只能靠 provider 不检查权限）；
     * mediaId 分支沿用 MediaStore URI（粘贴方按自身媒体权限读）。
     */
    @PluginMethod
    public void copyToClipboard(PluginCall call) {
        long id = mediaIdOrZero(call);
        String file = call.getString("file");
        if (file == null ? id <= 0 : id > 0) {
            call.reject("mediaId 与 file 须恰一（mediaId 正整数 / file 私有文件名）", "EBADARGS");
            return;
        }
        String name = call.getString("name");
        if (name == null) { // 「缺」= 键缺失/null；空串 label 放行（MediaStore NULL→"" 映射面，空 label 不影响粘贴）
            call.reject("name 须为字符串（ClipData label）", "EBADARGS");
            return;
        }
        Uri uri;
        String mime;
        if (file != null) {
            File local = ImportedFiles.fileFor(getContext(), file);
            if (local == null) {
                call.reject("file 须为 stickers 目录下的内容哈希文件名", "EBADARGS");
                return;
            }
            if (!local.isFile()) {
                call.reject("私有文件不存在: " + file, "ENOENT");
                return;
            }
            try {
                mime = mimeOfFile(local);
            } catch (MimeSniffException e) {
                call.reject(e.getMessage(), e.code);
                return;
            }
            // 复制链的 URI 权威 = "<pkg>.stickerclip"（StickerClipProvider，§2.3.1）：剪贴板无授权通道，
            // 只能靠 provider 自身 exported + 不检查权限；分享链那道 authority 是 fileprovider，两者不复用。
            uri = StickerClipProvider.uriFor(getContext(), file);
        } else {
            uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id);
            try {
                mime = sniffImageMime(getContext().getContentResolver(), uri);
            } catch (MimeSniffException e) {
                call.reject(e.getMessage(), e.code);
                return;
            } catch (Exception e) {
                call.reject("嗅探原图失败: " + e.getMessage()); // 未预期异常 → 无码（JS 1.7「其他」桶 → copyFail）
                return;
            }
        }
        try {
            ClipboardManager manager = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            if (manager == null) throw new IllegalStateException("ClipboardManager 不可用");
            ClipData clip = new ClipData(name, new String[] { mime }, new ClipData.Item(uri));
            manager.setPrimaryClip(clip);
        } catch (Exception e) {
            call.reject("写入剪贴板失败: " + e.getMessage(), "ECLIP");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("mime", mime);
        call.resolve(ret);
    }

    /**
     * 分享到系统应用选择器（B10 设计 1.5，ACTION_SEND chooser 含微信；B50 扩 file 键 · D12/D15）。
     * 守卫序：参数（mediaId 与 file 恰一 → EBADARGS）→ 取 mime（file 分支：在盘守卫 + 魔数嗅探；mediaId 分支：同上）
     * → ACTION_SEND + setType(真 mime) + EXTRA_STREAM(URI) + ClipData(由 URI 构造)
     * + FLAG_GRANT_READ_URI_PERMISSION（内层授权主体）→ createChooser（外层同 flag 双层保险）→ startActivity → resolve {}。
     * URI 权威（§2.3.1）：file 分支走 FileProvider（分享有 Intent 授权通道，这是它与复制链的唯一差异）。
     * 失败：ActivityNotFoundException → ESHARE（无处理器）· SecurityException → EACCESS · 其他 → 无码 reject（JS 侧落 shareFail）。
     */
    @PluginMethod
    public void shareImage(PluginCall call) {
        long id = mediaIdOrZero(call);
        String file = call.getString("file");
        if (file == null ? id <= 0 : id > 0) {
            call.reject("mediaId 与 file 须恰一（mediaId 正整数 / file 私有文件名）", "EBADARGS");
            return;
        }
        Uri uri;
        String mime;
        if (file != null) {
            File local = ImportedFiles.fileFor(getContext(), file);
            if (local == null) {
                call.reject("file 须为 stickers 目录下的内容哈希文件名", "EBADARGS");
                return;
            }
            if (!local.isFile()) { // 文件被外部删掉（T13）：读取失败面，不崩
                call.reject("私有文件不存在: " + file, "ENOENT");
                return;
            }
            try {
                mime = mimeOfFile(local);
            } catch (MimeSniffException e) {
                call.reject(e.getMessage(), e.code);
                return;
            }
            try {
                uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", local);
            } catch (IllegalArgumentException e) { // <files-path path="stickers/"> 缺失时的显式失败
                call.reject("私有文件不在 FileProvider 授权路径内: " + e.getMessage(), "EBADARGS");
                return;
            }
        } else {
            uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id);
            try {
                mime = sniffImageMime(getContext().getContentResolver(), uri);
            } catch (MimeSniffException e) {
                call.reject(e.getMessage(), e.code);
                return;
            } catch (Exception e) {
                call.reject("嗅探原图失败: " + e.getMessage()); // 未预期异常 → 无码（JS 1.7「其他」桶 → shareFail）
                return;
            }
        }
        try {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mime);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.setClipData(ClipData.newRawUri("", uri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, null);
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(chooser);
            call.resolve(new JSObject()); // startActivity 成功即 resolve（设计 1.5/§2：选择器弹出 = REQ 2.2 达成点）
        } catch (android.content.ActivityNotFoundException e) {
            call.reject("无应用可处理该分享: " + e.getMessage(), "ESHARE");
        } catch (SecurityException e) {
            call.reject("分享被系统拒绝: " + e.getMessage(), "EACCESS");
        } catch (Exception e) {
            call.reject("分享启动失败: " + e.getMessage()); // 无码 = JS 侧「其他」→ shareFail
        }
    }

    /** mediaId 守卫取值：键缺失/非数/非正整数（含小数、溢出）返回 0（调用方 reject EBADARGS——设计「非正整数」字面） */
    private long mediaIdOrZero(PluginCall call) {
        Object raw = call.getData().opt("mediaId");
        if (!(raw instanceof Number)) return 0;
        Number num = (Number) raw;
        long asLong = num.longValue();
        double asDouble = num.doubleValue();
        return (asDouble > 0 && asDouble == (double) asLong) ? asLong : 0;
    }

    /**
     * 魔数嗅探真 mime（B8 魔数为准 doctrine，D5）：开流读首 16 字节 → ImageMagic 判定表（唯一真值源，D16）。
     * 兜底链（D5「兜底不撒谎」）：开流失败非 FNF / 未知魔数 → resolver.getType 登记值 → image/*。
     * 异常映射：FileNotFoundException → ENOENT · SecurityException → EACCESS。
     */
    private String sniffImageMime(ContentResolver resolver, Uri uri) throws MimeSniffException {
        byte[] head = null;
        try {
            head = readHead(resolver, uri);
        } catch (FileNotFoundException e) {
            throw new MimeSniffException("原图不存在: " + e.getMessage(), "ENOENT");
        } catch (SecurityException e) {
            throw new MimeSniffException("原图不可读: " + e.getMessage(), "EACCESS");
        } catch (IOException e) {
            head = null; // 非 FNF 读流失败 → 走兜底链
        }
        if (head != null) {
            String byMagic = ImageMagic.mimeByMagic(head);
            if (byMagic != null) return byMagic;
        }
        String registered;
        try {
            registered = resolver.getType(uri);
        } catch (SecurityException e) {
            throw new MimeSniffException("原图不可读: " + e.getMessage(), "EACCESS");
        }
        return registered == null || registered.isEmpty() ? "image/*" : registered;
    }

    /** 读流头 ≤16 字节（单次嗅探，不读全字节）；文件缺失/权限异常按 IOException 族上抛 */
    private byte[] readHead(ContentResolver resolver, Uri uri) throws IOException {
        try (InputStream in = resolver.openInputStream(uri)) {
            return readHead(in);
        }
    }

    /** 流头 ≤16 字节（content 流与私有文件流共用同一读取形状） */
    private static byte[] readHead(InputStream in) throws IOException {
        if (in == null) return null;
        byte[] buf = new byte[16];
        int got = 0;
        while (got < buf.length) {
            int r = in.read(buf, got, buf.length - got);
            if (r < 0) break;
            got += r;
        }
        return got == buf.length ? buf : java.util.Arrays.copyOf(buf, got);
    }

    /**
     * 私有文件 → mime（B50 file 分支）：只读头 16 字节问 ImageMagic（D16 单一真值源）；
     * 魔数未命中 → 后缀兜底（ImageMagic.mimeByExt）——私有副本的 mime 始终有确定来源，不回 image/*。
     * 异常映射同嗅探链：FileNotFoundException → ENOENT · SecurityException → EACCESS。
     */
    private String mimeOfFile(File file) throws MimeSniffException {
        byte[] head;
        try (InputStream in = new FileInputStream(file)) {
            head = readHead(in);
        } catch (FileNotFoundException e) {
            throw new MimeSniffException("私有文件不存在: " + e.getMessage(), "ENOENT");
        } catch (SecurityException e) {
            throw new MimeSniffException("私有文件不可读: " + e.getMessage(), "EACCESS");
        } catch (IOException e) {
            head = null; // 非 FNF 读流失败 → 走后缀兜底
        }
        String byMagic = head == null ? null : ImageMagic.mimeByMagic(head);
        if (byMagic != null) return byMagic;
        return ImageMagic.mimeByExt(ImportedFiles.extOf(file.getName()));
    }

    /**
     * 导出备份落盘（B26 A4 设计 §2.4）：入参 { name, data }（data = UTF-8 JSON 的 base64）。
     * API ≥29：写 MediaStore.Downloads（RELATIVE_PATH = DIRECTORY_DOWNLOADS，零权限）→ 回读真实 DISPLAY_NAME；
     * API 24–28：写 cacheDir/backups/<name> → 既有 FileProvider → ACTION_SEND 选择器
     * （缓存目录用户找不到 ⇒ 由 JS 结果行给「怎么存下来」的指引）。
     * 出参 { location: "Download/<真实文件名>", mode: "downloads" | "share" }；
     * reject 码（本插件局部，与媒体十码族消费方不同）：EBADARGS / EWRITE / ESHARE。
     */
    @PluginMethod
    public void saveBackupFile(PluginCall call) {
        String name = call.getString("name");
        String data = call.getString("data");
        if (name == null || !name.matches("^[A-Za-z0-9._-]{1,64}$")) {
            call.reject("name 须匹配 ^[A-Za-z0-9._-]{1,64}$", "EBADARGS");
            return;
        }
        if (data == null || data.isEmpty()) {
            call.reject("data 须为非空 base64", "EBADARGS");
            return;
        }
        byte[] bytes;
        try {
            bytes = Base64.decode(data, Base64.DEFAULT);
        } catch (Exception e) {
            call.reject("data 不是合法 base64: " + e.getMessage(), "EBADARGS");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveToDownloads(call, name, bytes);
        } else {
            saveToCacheAndShare(call, name, bytes);
        }
    }

    /** API ≥29：MediaStore.Downloads 两段式写入（IS_PENDING 1→0）；失败清理半成品行（不谎报成功） */
    private void saveToDownloads(PluginCall call, String name, byte[] bytes) {
        ContentResolver resolver = getContext().getContentResolver();
        ContentValues cv = new ContentValues();
        cv.put(MediaStore.Downloads.DISPLAY_NAME, name);
        cv.put(MediaStore.Downloads.MIME_TYPE, "application/json");
        cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        cv.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri item = null;
        try {
            item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
            if (item == null) throw new IOException("MediaStore 插入返回 null");
            OutputStream out = resolver.openOutputStream(item);
            if (out == null) throw new IOException("openOutputStream 返回 null");
            try {
                out.write(bytes);
            } finally {
                out.close();
            }
            cv.clear();
            cv.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(item, cv, null, null);
        } catch (Exception e) {
            if (item != null) {
                try { resolver.delete(item, null, null); } catch (Exception ignored) { }
            }
            call.reject("写入下载目录失败: " + e.getMessage(), "EWRITE");
            return;
        }
        String realName = name;
        try (Cursor cursor = resolver.query(item, new String[] { MediaStore.Downloads.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) realName = cursor.getString(0);
        } catch (Exception ignored) { }
        JSObject ret = new JSObject();
        ret.put("location", "Download/" + realName);
        ret.put("mode", "downloads");
        call.resolve(ret);
    }

    /** API 24–28：cacheDir/backups 写入 + FileProvider 分享（<29 无系统「下载」直写路径） */
    private void saveToCacheAndShare(PluginCall call, String name, byte[] bytes) {
        File dir = new File(getContext().getCacheDir(), "backups");
        if (!dir.exists() && !dir.mkdirs()) {
            call.reject("创建缓存目录失败", "EWRITE");
            return;
        }
        File file = new File(dir, name);
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        } catch (Exception e) {
            call.reject("写入缓存失败: " + e.getMessage(), "EWRITE");
            return;
        }
        try {
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("application/json");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.setClipData(ClipData.newRawUri("", uri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, null);
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(chooser);
        } catch (android.content.ActivityNotFoundException e) {
            call.reject("无应用可处理该分享: " + e.getMessage(), "ESHARE");
            return;
        } catch (Exception e) {
            call.reject("分享启动失败: " + e.getMessage(), "ESHARE");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("location", "Download/" + name);
        ret.put("mode", "share");
        call.resolve(ret);
    }
}

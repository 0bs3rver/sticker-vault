package com.obs3rver.stickervault;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Size;
import java.io.ByteArrayOutputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 相册字节/缩略图读取辅助类（B7 设计 1.2 / 1.3 / 2，包私有）。
 * AlbumPlugin 只留守卫与薄包裹，取字节/取图/转码逻辑、错误码载体（MediaAccessException）、
 * 常量与缩略图进程内 LRU（128 张，synchronized）全部归本类。
 * 错误码（八码表 = B7 七码 + B8 ETRANSCODE，设计 1.3）：
 * EBADARGS/EACCESS/ENOENT/ETOOLARGE/ETIMEOUT/EREAD/ENOSDK/ETRANSCODE——
 * ENOSDK 守卫在 AlbumPlugin 薄方法（loadThumbnail 自 API 29 / 转码自 API 28），本类不重复设。
 */
final class MediaAccess {

    /** 取字节上限 20MB（20971520）：超限断流 reject ETOOLARGE（tech_todo #8，设计 1.2） */
    private static final int MAX_READ_BYTES = 20 * 1024 * 1024;

    /** 取字节累计超时 10s：每轮读之间检查，超限 reject ETIMEOUT */
    private static final long READ_TIMEOUT_MS = 10_000L;

    /** 循环读缓冲 256KB：超时/上限检查点粒度 */
    private static final int READ_BUFFER = 256 * 1024;

    /** 缩略图 LRU 上限 128 张（128×~50KB ≈ 6MB 常驻） */
    private static final int THUMB_MAX_CACHE = 128;

    /** loadThumbnail 目标边 480×480（卡片网格 120 CSS px × ~3.5 DPR ≈ 420 物理 px，480 覆盖清晰度） */
    private static final int THUMB_SIZE = 480;

    /** 缩略图 JPEG 质量 85 */
    private static final int THUMB_QUALITY = 85;

    /** 转码目标最长边 2048（B8 D3：两段式 inSampleSize 至最长边 ≤2048，ARGB_8888 峰值 2048²×4 = 16MB/图） */
    private static final int TRANSCODE_MAX_SIDE = 2048;

    /** 转码 JPEG 质量 90（B8 D3：标注是语义识别不是画质存档，OCR 面宁高一档） */
    private static final int TRANSCODE_QUALITY = 90;

    /**
     * 进程内静态 LRU：access-order LinkedHashMap，超 128 张逐出最久未用；
     * 读写走下方 synchronized 静态方法（渲染期派生不落地，设计 D4）。
     */
    private static final LinkedHashMap<Long, String> THUMB_CACHE =
        new LinkedHashMap<Long, String>(64, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<Long, String> eldest) {
                return size() > THUMB_MAX_CACHE;
            }
        };

    private MediaAccess() {
    }

    /**
     * 读原文件字节 → 裸 base64（NO_WRAP，JS atob 兼容）。
     * 路径：ContentUris 拼 Images URI → openInputStream → 256KB 缓冲循环 → 计数/超时检查 → NO_WRAP 编码。
     * 无版本守卫：openInputStream 全 API 可用，上游 listMedia 已 Q+ 门禁。
     *
     * @throws MediaAccessException ETOOLARGE（达 20MB 上限）/ ETIMEOUT（累计超 10s）/
     *                              ENOENT（FileNotFoundException）/ EACCESS（SecurityException）/
     *                              EREAD（其他 IOException / 流为 null）
     */
    static String readMediaBase64(Context ctx, long id) throws MediaAccessException {
        Uri uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id);
        long startNs = System.nanoTime();
        try (InputStream in = ctx.getContentResolver().openInputStream(uri)) {
            if (in == null) {
                throw new MediaAccessException("读取图片失败: 输入流为空", "EREAD");
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[READ_BUFFER];
            long total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                if (System.nanoTime() - startNs > READ_TIMEOUT_MS * 1_000_000L) {
                    throw new MediaAccessException("读取超时（10s）: mediaId=" + id, "ETIMEOUT");
                }
                total += n;
                if (total > MAX_READ_BYTES) {
                    throw new MediaAccessException("图片超过读取上限 20MB: mediaId=" + id, "ETOOLARGE");
                }
                out.write(buf, 0, n);
            }
            return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
        } catch (FileNotFoundException e) {
            throw new MediaAccessException("图片不存在或不可访问: mediaId=" + id, "ENOENT");
        } catch (SecurityException e) {
            throw new MediaAccessException("读取被拒（可能在部分授权选中集之外）: mediaId=" + id, "EACCESS");
        } catch (IOException e) {
            throw new MediaAccessException("读取图片失败: " + e.getMessage(), "EREAD");
        }
    }

    /**
     * 取系统缩略图 → 完整 data URL（"data:image/jpeg;base64,…"，thumbs.js 认 data: 前缀原样采用）。
     * 路径：LRU 命中直返 → loadThumbnail(480×480)（API 29+，守卫在 AlbumPlugin）→ JPEG 85 → 写缓存。
     * GIF 走系统静态首帧（缩略图不保动画，设计 1.3 边界）。
     *
     * @throws MediaAccessException ENOENT（FileNotFoundException）/ EACCESS（SecurityException）/
     *                              EREAD（IOException / bitmap 为空 / compress 失败）
     */
    static String thumbnailDataUrl(Context ctx, long id) throws MediaAccessException {
        String cached = cacheGet(id);
        if (cached != null) {
            return cached;
        }
        Uri uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id);
        Bitmap bitmap = null;
        try {
            ContentResolver resolver = ctx.getContentResolver();
            bitmap = resolver.loadThumbnail(uri, new Size(THUMB_SIZE, THUMB_SIZE), null);
            if (bitmap == null) {
                throw new MediaAccessException("生成缩略图失败: 缩略图为空", "EREAD");
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, THUMB_QUALITY, out)) {
                throw new MediaAccessException("生成缩略图失败: JPEG 压缩失败", "EREAD");
            }
            String dataUrl =
                "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
            cachePut(id, dataUrl);
            return dataUrl;
        } catch (FileNotFoundException e) {
            throw new MediaAccessException("图片不存在或不可访问: mediaId=" + id, "ENOENT");
        } catch (SecurityException e) {
            throw new MediaAccessException("读取被拒（可能在部分授权选中集之外）: mediaId=" + id, "EACCESS");
        } catch (IOException e) {
            throw new MediaAccessException("生成缩略图失败: " + e.getMessage(), "EREAD");
        } finally {
            if (bitmap != null) {
                bitmap.recycle();
            }
        }
    }

    /**
     * 任意可解码图片字节 → JPEG base64（NO_WRAP，B8 设计 1.3，纯字节计算不碰文件——无权限/ENOENT/EACCESS 面）。
     * 两段式：inJustDecodeBounds 取尺寸 → inSampleSize 2 的幂至最长边 ≤2048 → 正式解码 → JPEG 90 → finally recycle。
     * 预算（D3）：ARGB_8888 2048²×4 = 16MB/图峰值（并发 2 ≤32MB）；全尺寸解码 4000×3000≈48MB/图在
     * minSdk 24 低内存设备有 OOM 风险，否决。
     *
     * @throws MediaAccessException ETOOLARGE（base64 展开超 20MB）/
     *                              ETRANSCODE（base64 非法 / 尺寸非法 / 解码失败 / OOM / 压缩失败）
     */
    static String transcodeJpeg(String b64) throws MediaAccessException {
        if (b64.length() > MAX_READ_BYTES * 4 / 3 + 4) {
            throw new MediaAccessException("转码输入超过 20MB 上限", "ETOOLARGE");
        }
        Bitmap bitmap = null;
        try {
            byte[] input = Base64.decode(b64, Base64.NO_WRAP);
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(input, 0, input.length, bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                throw new MediaAccessException("图片转码失败: 无法识别图片尺寸", "ETRANSCODE");
            }
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight);
            bitmap = BitmapFactory.decodeByteArray(input, 0, input.length, opts);
            if (bitmap == null) {
                throw new MediaAccessException("图片转码失败: 解码失败（格式不支持或字节损坏）", "ETRANSCODE");
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, TRANSCODE_QUALITY, out)) {
                throw new MediaAccessException("图片转码失败: JPEG 压缩失败", "ETRANSCODE");
            }
            return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
        } catch (IllegalArgumentException e) {
            throw new MediaAccessException("图片转码失败: base64 解码失败", "ETRANSCODE");
        } catch (OutOfMemoryError e) {
            throw new MediaAccessException("图片转码失败: 内存不足", "ETRANSCODE");
        } finally {
            if (bitmap != null) {
                bitmap.recycle();
            }
        }
    }

    /** 2 的幂 inSampleSize：最长边缩至 ≤ TRANSCODE_MAX_SIDE（原图不超 → 1，原尺寸解码） */
    private static int sampleSize(int width, int height) {
        int longest = Math.max(width, height);
        int size = 1;
        while (longest / size > TRANSCODE_MAX_SIDE) {
            size *= 2;
        }
        return size;
    }

    private static synchronized String cacheGet(long id) {
        return THUMB_CACHE.get(id);
    }

    private static synchronized void cachePut(long id, String dataUrl) {
        THUMB_CACHE.put(id, dataUrl);
    }
}

/** 带错误码的读取失败载体（八码表 = B7 七码 + B8 ETRANSCODE，设计 1.3）；code 由 AlbumPlugin 透传 call.reject 第二参 */
final class MediaAccessException extends Exception {

    final String code;

    MediaAccessException(String message, String code) {
        super(message);
        this.code = code;
    }

    String getCode() {
        return code;
    }
}

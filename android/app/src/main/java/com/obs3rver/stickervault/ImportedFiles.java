package com.obs3rver.stickervault;

import android.content.Context;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * 导入面文件层（B50 设计 §2.2 / §2.4，包私有）：私有副本落盘、读字节、缩略图 LRU、tmp 清扫。
 * 目录布局 = &lt;filesDir&gt;/stickers/&lt;sha256&gt;.&lt;ext&gt;，写中临时名 &lt;sha256&gt;.tmp；
 * 扩展名与 mimeType 一律问 ImageMagic（D16 单一真值源，本类不写魔数表）。
 * 错误码 = MediaAccessException 载体（八码表 + 本批新增 EWRITE），本类实际产生
 * EBADARGS/ENOENT/EACCESS/ETOOLARGE/ETIMEOUT/EREAD/EWRITE 七项。
 * 写入顺序（D2）：先 tmp 写 + rename 成目标名，成功后才由 JS 落库——有文件没记录可补，有记录没文件是永久坏图。
 */
final class ImportedFiles {

    /** 私有副本目录名（FileProvider 的 &lt;files-path path="stickers/"&gt; 与之同源） */
    static final String DIR_NAME = "stickers";

    /** 写中临时后缀：中断留下的半截文件永不被当成「已存在」 */
    private static final String TMP_SUFFIX = ".tmp";

    /** 单张读入上限 20MB（与 MediaAccess 同口径）：超限断流报 ETOOLARGE */
    private static final int MAX_READ_BYTES = 20 * 1024 * 1024;

    /** 单张读入累计超时 10s：每轮读之间检查 */
    private static final long READ_TIMEOUT_MS = 10_000L;

    /** 读缓冲 256KB：上限/超时检查点粒度 */
    private static final int READ_BUFFER = 256 * 1024;

    /** 缩略图目标边 480（与 MediaAccess.thumbnailDataUrl 同口径） */
    private static final int THUMB_SIZE = 480;

    /** 缩略图 JPEG 质量 85 */
    private static final int THUMB_QUALITY = 85;

    /** 缩略图 LRU 上限 128 张（沿用 B7 额度） */
    private static final int THUMB_MAX_CACHE = 128;

    /** 合法文件名 = 64 位小写 hex + 五族后缀/bin（内容哈希命名，见 D1）；后缀表拼自 ImageMagic，不在本类另存一份 */
    private static final Pattern FILE_NAME =
        Pattern.compile("^[0-9a-f]{64}\\.(" + ImageMagic.EXT_ALTERNATION + ")$");

    /** 进程内缩略图 LRU：access-order，超 128 张逐出最久未用 */
    private static final LinkedHashMap<String, String> THUMB_CACHE =
        new LinkedHashMap<String, String>(64, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                return size() > THUMB_MAX_CACHE;
            }
        };

    private ImportedFiles() {
    }

    /** 单张导入结果（§2.3 Result.ok = true 的载荷） */
    static final class ImportedFile {

        final String hash;
        final String fileName;
        final String mimeType;
        final String displayName;
        final long sizeBytes;

        ImportedFile(String hash, String fileName, String mimeType, String displayName, long sizeBytes) {
            this.hash = hash;
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.displayName = displayName;
            this.sizeBytes = sizeBytes;
        }
    }

    /** 文件名是否合法（StickerClipProvider 与 fileFor 共用同一守卫） */
    static boolean isValidFileName(String fileName) {
        return fileName != null && FILE_NAME.matcher(fileName).matches();
    }

    /** 文件名 → 私有文件（名字非法返回 null；不建目录、不查存在） */
    static File fileFor(Context ctx, String fileName) {
        if (!isValidFileName(fileName)) return null;
        return new File(new File(ctx.getFilesDir(), DIR_NAME), fileName);
    }

    /** 文件名后缀（含非法名的安全取值：无点 → bin） */
    static String extOf(String fileName) {
        if (fileName == null) return ImageMagic.EXT_BIN;
        int dot = fileName.lastIndexOf('.');
        return dot < 0 || dot == fileName.length() - 1 ? ImageMagic.EXT_BIN : fileName.substring(dot + 1);
    }

    /**
     * 单张 URI → 私有副本（§2.4 幂等五步的 ①②③④ 步）。
     * 读字节 → 算 sha256 → 目标已存在则跳过写 → 否则 tmp 写 + rename。
     * 不写库（第 ⑤ 步归 JS），GIF 原字节直写不重编码。
     *
     * @throws MediaAccessException EBADARGS（URI 非法）/ ENOENT / EACCESS / ETOOLARGE / ETIMEOUT / EREAD / EWRITE
     */
    static ImportedFile importUri(Context ctx, Uri uri) throws MediaAccessException {
        if (uri == null) {
            throw new MediaAccessException("URI 为空", "EBADARGS");
        }
        byte[] bytes = readAll(ctx, uri);
        String hash = sha256Hex(bytes);
        String ext = ImageMagic.extByMagic(bytes);
        String fileName = hash + "." + ext;
        String mimeType = ImageMagic.mimeByMagic(bytes);
        if (mimeType == null) {
            mimeType = ImageMagic.mimeByExt(ext);
        }
        File dir = ensureDir(ctx);
        File target = new File(dir, fileName);
        if (!target.isFile()) {
            writeAtomic(dir, hash, target, bytes);
        }
        String displayName = displayNameOf(ctx, uri);
        if (displayName == null || displayName.isEmpty()) {
            displayName = hash.substring(0, 8) + "." + ext;
        }
        return new ImportedFile(hash, fileName, mimeType, displayName, bytes.length);
    }

    /**
     * 私有文件 → 裸 base64（NO_WRAP，JS atob 兼容）。
     *
     * @throws MediaAccessException EBADARGS（名字非法）/ ENOENT（文件不在）/ ETOOLARGE / ETIMEOUT / EREAD
     */
    static String readBase64(Context ctx, String fileName) throws MediaAccessException {
        File file = fileFor(ctx, fileName);
        if (file == null) {
            throw new MediaAccessException("fileName 须为 64 位小写 hex + 合法后缀: " + fileName, "EBADARGS");
        }
        if (!file.isFile()) {
            throw new MediaAccessException("私有文件不存在: " + fileName, "ENOENT");
        }
        byte[] bytes = readAll(file);
        return Base64.encodeToString(bytes, Base64.NO_WRAP);
    }

    /**
     * 私有文件 → 缩略图 data URL（inSampleSize 解码到 480 边 → JPEG 85，LRU 命中直返）。
     *
     * @throws MediaAccessException EBADARGS / ENOENT / EREAD（解码或压缩失败）
     */
    static String thumbnailDataUrl(Context ctx, String fileName) throws MediaAccessException {
        File file = fileFor(ctx, fileName);
        if (file == null) {
            throw new MediaAccessException("fileName 须为 64 位小写 hex + 合法后缀: " + fileName, "EBADARGS");
        }
        synchronized (THUMB_CACHE) {
            String cached = THUMB_CACHE.get(fileName);
            if (cached != null && file.isFile()) return cached;
            if (cached != null) THUMB_CACHE.remove(fileName);
        }
        if (!file.isFile()) {
            throw new MediaAccessException("私有文件不存在: " + fileName, "ENOENT");
        }
        Bitmap bitmap = null;
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                throw new MediaAccessException("生成缩略图失败: 无法识别图片尺寸", "EREAD");
            }
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight);
            bitmap = BitmapFactory.decodeFile(file.getAbsolutePath(), opts);
            if (bitmap == null) {
                throw new MediaAccessException("生成缩略图失败: 解码为空", "EREAD");
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, THUMB_QUALITY, out)) {
                throw new MediaAccessException("生成缩略图失败: JPEG 压缩失败", "EREAD");
            }
            String dataUrl = "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
            synchronized (THUMB_CACHE) {
                THUMB_CACHE.put(fileName, dataUrl);
            }
            return dataUrl;
        } catch (OutOfMemoryError e) {
            throw new MediaAccessException("生成缩略图失败: 内存不足", "EREAD");
        } finally {
            if (bitmap != null) {
                bitmap.recycle();
            }
        }
    }

    /** 清扫 stickers/*.tmp（启动与每次导入前调用）：返回删除个数，目录不存在/无权限删 → 0 */
    static int sweepTmp(Context ctx) {
        File dir = new File(ctx.getFilesDir(), DIR_NAME);
        File[] files = dir.listFiles();
        if (files == null) return 0;
        int removed = 0;
        for (File f : files) {
            if (f.isFile() && f.getName().endsWith(TMP_SUFFIX) && f.delete()) removed += 1;
        }
        return removed;
    }

    /** 私有目录（不存在则创建）；建不出来 = EWRITE */
    private static File ensureDir(Context ctx) throws MediaAccessException {
        File dir = new File(ctx.getFilesDir(), DIR_NAME);
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new MediaAccessException("创建私有目录失败: " + dir.getAbsolutePath(), "EWRITE");
        }
        return dir;
    }

    /** tmp 写 + rename 成目标名（写入中断只留 .tmp，不会被当成已存在） */
    private static void writeAtomic(File dir, String hash, File target, byte[] bytes) throws MediaAccessException {
        File tmp = new File(dir, hash + TMP_SUFFIX);
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(bytes);
            out.flush();
        } catch (Exception e) {
            tmp.delete();
            throw new MediaAccessException("写入私有文件失败: " + e.getMessage(), "EWRITE");
        }
        if (!tmp.renameTo(target)) {
            tmp.delete();
            throw new MediaAccessException("落盘改名失败: " + target.getName(), "EWRITE");
        }
    }

    /** 展示名取自源 URI 的 DISPLAY_NAME（缺/查不到 → null，调用方回落 sha8.ext） */
    private static String displayNameOf(Context ctx, Uri uri) {
        try (Cursor cursor = ctx.getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) {
                String name = cursor.getString(0);
                return name == null || name.isEmpty() ? null : name;
            }
        } catch (Exception ignored) {
            // 源端不支持 DISPLAY_NAME 查询：回落 sha8.ext，不影响导入
        }
        return null;
    }

    /** URI → 全部字节（20MB 上限 / 10s 超时 / 异常码映射，口径同 MediaAccess.readMediaBase64） */
    private static byte[] readAll(Context ctx, Uri uri) throws MediaAccessException {
        try (InputStream in = ctx.getContentResolver().openInputStream(uri)) {
            return readStream(in, String.valueOf(uri));
        } catch (FileNotFoundException e) {
            throw new MediaAccessException("图片不存在或不可访问: " + uri, "ENOENT");
        } catch (SecurityException e) {
            throw new MediaAccessException("读取被拒（URI 授权已失效）: " + uri, "EACCESS");
        } catch (IOException e) {
            throw new MediaAccessException("读取图片失败: " + e.getMessage(), "EREAD");
        }
    }

    /** 私有文件 → 全部字节（上限/超时同口径；尺寸已由导入时把关） */
    private static byte[] readAll(File file) throws MediaAccessException {
        try (InputStream in = new FileInputStream(file)) {
            return readStream(in, file.getName());
        } catch (FileNotFoundException e) {
            throw new MediaAccessException("私有文件不存在: " + file.getName(), "ENOENT");
        } catch (SecurityException e) {
            throw new MediaAccessException("读取被拒: " + file.getName(), "EACCESS");
        } catch (IOException e) {
            throw new MediaAccessException("读取私有文件失败: " + e.getMessage(), "EREAD");
        }
    }

    /** 流 → 全部字节：每轮读之间查超时与上限（content 流与文件流共用同一读取形状） */
    private static byte[] readStream(InputStream in, String label) throws MediaAccessException, IOException {
        if (in == null) {
            throw new MediaAccessException("读取图片失败: 输入流为空: " + label, "EREAD");
        }
        long startNs = System.nanoTime();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[READ_BUFFER];
        long total = 0;
        int n;
        while ((n = in.read(buf)) != -1) {
            if (System.nanoTime() - startNs > READ_TIMEOUT_MS * 1_000_000L) {
                throw new MediaAccessException("读取超时（10s）: " + label, "ETIMEOUT");
            }
            total += n;
            if (total > MAX_READ_BYTES) {
                throw new MediaAccessException("图片超过读取上限 20MB: " + label, "ETOOLARGE");
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    /** 内容 sha256 → 64 位小写 hex（记录主键与文件名同源，D1/D3） */
    static String sha256Hex(byte[] bytes) throws MediaAccessException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new MediaAccessException("SHA-256 不可用: " + e.getMessage(), "EREAD");
        }
        byte[] sum = digest.digest(bytes);
        StringBuilder hex = new StringBuilder(sum.length * 2);
        for (byte b : sum) {
            hex.append(Character.forDigit((b >> 4) & 0xF, 16));
            hex.append(Character.forDigit(b & 0xF, 16));
        }
        return hex.toString();
    }

    /** 2 的幂 inSampleSize：最长边缩至 ≤ THUMB_SIZE */
    private static int sampleSize(int width, int height) {
        int longest = Math.max(width, height);
        int size = 1;
        while (longest / size > THUMB_SIZE) {
            size *= 2;
        }
        return size;
    }
}

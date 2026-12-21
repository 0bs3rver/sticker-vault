package com.obs3rver.stickervault;

/**
 * 魔数 → mime / 扩展名的唯一真值源（B50 · D16）。
 * 判定表原属 SharePlugin.mimeByMagic（B10 嗅探面），本批迁入此处供三处共用：
 * SharePlugin（复制/分享嗅探）· ImportedFiles（导入落盘定后缀）· StickerClipProvider（getType 回 mime）。
 * 两处各留一份表必然漂移（同一张图得到两种 mime），故只留这一份；魔数只由原生判，JS 侧不复制此表。
 * 五族：jpeg FFD8FF · png 89504E47 · gif GIF8 · webp RIFF+偏移8 WEBP · heic 偏移4 ftyp；未命中一律 bin。
 */
final class ImageMagic {

    /** 五族 + 兜底：每个字面量只写一次，判定与反查都引用常量（同一映射不重复出现） */
    static final String MIME_JPEG = "image/jpeg";
    static final String MIME_PNG = "image/png";
    static final String MIME_GIF = "image/gif";
    static final String MIME_WEBP = "image/webp";
    static final String MIME_HEIC = "image/heic";
    static final String MIME_BIN = "application/octet-stream";

    static final String EXT_JPEG = "jpg";
    static final String EXT_PNG = "png";
    static final String EXT_GIF = "gif";
    static final String EXT_WEBP = "webp";
    static final String EXT_HEIC = "heic";
    static final String EXT_BIN = "bin";

    /** 全部合法后缀的 alternation（文件名正则就拼它——后缀只此一份，加族不会漏第二处） */
    static final String EXT_ALTERNATION =
        EXT_JPEG + "|" + EXT_PNG + "|" + EXT_GIF + "|" + EXT_WEBP + "|" + EXT_HEIC + "|" + EXT_BIN;

    private ImageMagic() {
    }

    /** 魔数判定表（唯一 mime 真值来源；未命中返回 null，调用方走各自兜底链） */
    static String mimeByMagic(byte[] b) {
        if (b == null || b.length < 4) return null;
        int b0 = b[0] & 0xFF;
        if (b0 == 0xFF && (b[1] & 0xFF) == 0xD8 && (b[2] & 0xFF) == 0xFF) return MIME_JPEG;
        if (b0 == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return MIME_PNG;
        if (b[0] == 'G' && b[1] == 'I' && b[2] == 'F' && b[3] == '8') return MIME_GIF;
        if (b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F') {
            if (b.length >= 12 && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return MIME_WEBP;
            return null;
        }
        if (b.length >= 8 && b[4] == 'f' && b[5] == 't' && b[6] == 'y' && b[7] == 'p') return MIME_HEIC;
        return null;
    }

    /** 魔数 → 落盘后缀（未命中 = bin）：后缀只给人看，mime 才是判定值 */
    static String extByMagic(byte[] b) {
        String mime = mimeByMagic(b);
        if (mime == null) return EXT_BIN;
        return extOfMime(mime);
    }

    /** mime → 后缀（五族之外 → bin） */
    static String extOfMime(String mime) {
        if (MIME_JPEG.equals(mime)) return EXT_JPEG;
        if (MIME_PNG.equals(mime)) return EXT_PNG;
        if (MIME_GIF.equals(mime)) return EXT_GIF;
        if (MIME_WEBP.equals(mime)) return EXT_WEBP;
        if (MIME_HEIC.equals(mime)) return EXT_HEIC;
        return EXT_BIN;
    }

    /** 后缀 → mime（StickerClipProvider.getType 与「魔数未命中」的兜底共用） */
    static String mimeByExt(String ext) {
        if (ext == null) return MIME_BIN;
        switch (ext.toLowerCase(java.util.Locale.ROOT)) {
            case EXT_JPEG:
                return MIME_JPEG;
            case EXT_PNG:
                return MIME_PNG;
            case EXT_GIF:
                return MIME_GIF;
            case EXT_WEBP:
                return MIME_WEBP;
            case EXT_HEIC:
                return MIME_HEIC;
            default:
                return MIME_BIN;
        }
    }
}

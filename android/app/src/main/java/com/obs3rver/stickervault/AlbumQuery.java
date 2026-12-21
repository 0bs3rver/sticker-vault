package com.obs3rver.stickervault;

import android.provider.MediaStore;
import com.getcapacitor.JSArray;
import org.json.JSONException;

/**
 * 相册/图片查询构造助手（B21 §3.3 第二杠杆 · 自 AlbumPlugin 机械搬出 · 包私有）。
 * 职责：列投影常量（ALBUM_PROJECTION / MEDIA_PROJECTION）与 listMedia 的 selection/args 构造。
 * 行为与原段逐字等价：同 selection 字面、同 args 次序、非数字 albumIds 同样抛
 * JSONException / NumberFormatException（由调用点原样 reject EBADARGS，零查询）。
 */
final class AlbumQuery {

    /** 只碰 Pictures/ 标准目录（REQ 1.1） */
    static final String PICTURES_LIKE = "Pictures/%";

    /** listAlbums 列投影：bucket 分组所需三列（索引序对应 getLong(0) / getString(1) / getString(2)） */
    static final String[] ALBUM_PROJECTION = {
        MediaStore.MediaColumns.BUCKET_ID,
        MediaStore.MediaColumns.BUCKET_DISPLAY_NAME,
        MediaStore.MediaColumns.RELATIVE_PATH,
    };

    /** listMedia 列投影：7 字段（索引序与 item.put 一一对应） */
    static final String[] MEDIA_PROJECTION = {
        MediaStore.MediaColumns._ID,
        MediaStore.MediaColumns.DISPLAY_NAME,
        MediaStore.MediaColumns.RELATIVE_PATH,
        MediaStore.MediaColumns.BUCKET_ID,
        MediaStore.MediaColumns.MIME_TYPE,
        MediaStore.MediaColumns.SIZE,
        MediaStore.MediaColumns.DATE_ADDED,
    };

    private AlbumQuery() {
    }

    /**
     * listMedia 查询构造：albumIds 为空 = 不过滤（仍限定 Pictures/）；否则 BUCKET_ID IN (?,…)。
     *
     * @throws JSONException albumIds 元素非数字（调用点 reject EBADARGS，零查询）
     */
    static Selection mediaSelection(JSArray albumIds) throws JSONException {
        int idCount = albumIds == null ? 0 : albumIds.length();
        if (idCount == 0) {
            return new Selection(MediaStore.MediaColumns.RELATIVE_PATH + " LIKE ?",
                    new String[] { PICTURES_LIKE });
        }
        StringBuilder marks = new StringBuilder();
        String[] args = new String[idCount];
        for (int i = 0; i < idCount; i++) {
            marks.append(i == 0 ? "?" : ",?");
            args[i] = String.valueOf(albumIds.getLong(i));
        }
        return new Selection(MediaStore.MediaColumns.BUCKET_ID + " IN (" + marks + ")", args);
    }

    /** selection + args 载体（避免列表返参拆箱） */
    static final class Selection {

        final String selection;
        final String[] args;

        Selection(String selection, String[] args) {
            this.selection = selection;
            this.args = args;
        }
    }
}

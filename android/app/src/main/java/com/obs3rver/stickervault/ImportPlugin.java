package com.obs3rver.stickervault;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;

/**
 * 导入面原生桥（B50 设计 §2.3，name="ImportNative"，与 AlbumPlugin/SharePlugin 同款本地注册于 MainActivity）。
 * JS 桥接口：registerPlugin('ImportNative') 后
 *   importUris({ uris })      → { results: [{ uri, ok, hash, fileName, mimeType, sizeBytes, displayName }
 *                                            | { uri, ok:false, code, message }] }（不写库）
 *   pickImages({})            → { uris, cancelled }（API 33+ ACTION_PICK_IMAGES，不传任何上限参数 · D7）
 *   getPendingShares({})      → { uris }（队列快照，不清空）
 *   ackShares({ uris })       → {}（移除已消费项）
 *   readStickerFile({ fileName }) → { data }（裸 base64 NO_WRAP）
 *   thumbStickerFile({ fileName })→ { dataUrl }（JPEG 85 · 进程内 LRU 128）
 *   sweepTmp({})              → { removed }（清 stickers/*.tmp）
 * 事件：shareIn → { uris, count }（前台接收）。
 * 分享三层接收（D6）：handleOnNewIntent（singleTask 复用）+ load() 读 getIntent()（冷启动）+ getPendingShares（JS 拉取）
 * ——只挂事件会在冷启动丢一次导入，所以三层都在；队列是 LinkedHashSet，同一 URI 重复交入只算一次。
 * 错误码 ⊆ MediaAccess 八码表 + 本批新增 EWRITE（§2.3）；importUris 逐条上报，不吞不重试（D9）。
 */
@CapacitorPlugin(name = "ImportNative")
public class ImportPlugin extends Plugin {

    /** 待消费的分享 URI 队列（内存态：杀进程后必须重新分享/重选，见 §2.4） */
    private final LinkedHashSet<String> pendingShares = new LinkedHashSet<>();

    /** 冷启动：清扫 tmp + 读启动 intent（已在前台时由 handleOnNewIntent 收）。 */
    @Override
    public void load() {
        ImportedFiles.sweepTmp(getContext());
        Intent intent = getActivity() != null ? getActivity().getIntent() : null;
        enqueue(intent, false);
    }

    /** singleTask 复用：再次分享到本 app 时走这里（BridgeActivity.onNewIntent → Bridge.onNewIntent → 本方法） */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        enqueue(intent, true);
    }

    /** 队列快照（不清空——消费方读完再 ackShares，避免「通知了但导入没开始」） */
    @PluginMethod
    public void getPendingShares(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("uris", toArray(snapshot()));
        call.resolve(ret);
    }

    /** 从队列移除已消费项（未在队列中的 uri 静默忽略——重复 ack 幂等） */
    @PluginMethod
    public void ackShares(PluginCall call) {
        List<String> uris = stringList(call.getArray("uris"));
        if (uris == null) {
            call.reject("uris 须为字符串数组", "EBADARGS");
            return;
        }
        synchronized (pendingShares) {
            pendingShares.removeAll(uris);
        }
        call.resolve(new JSObject());
    }

    /**
     * 逐张导入：读字节 → sha256 → 目标存在则跳过写 → tmp+rename。不写库（落库归 JS，D2/D3）。
     * 每张独立成败，失败带 code + message（§2.3 Result 形状）；空数组 = 空结果，不算错误。
     */
    @PluginMethod
    public void importUris(PluginCall call) {
        JSArray input = call.getArray("uris");
        if (input == null) {
            call.reject("uris 须为字符串数组", "EBADARGS");
            return;
        }
        ImportedFiles.sweepTmp(getContext());
        JSArray results = new JSArray();
        for (int i = 0; i < input.length(); i++) {
            Object raw = input.opt(i);
            if (!(raw instanceof String) || ((String) raw).isEmpty()) {
                results.put(badUriRow(raw));
                continue;
            }
            results.put(importOne((String) raw));
        }
        JSObject ret = new JSObject();
        ret.put("results", results);
        call.resolve(ret);
    }

    /**
     * 拉起系统选图器（D7：不传任何 picker 上限参数——传了会把小米路由打回「安全访问」，203 张只剩 75 张）。
     * API 33+ 用 ACTION_PICK_IMAGES 且限定 image/*；更早版本该 action 不存在，用系统文件选择器
     * ACTION_GET_CONTENT（多选，同一「选图」语义）——两者都不带上限参数。
     * 真机修正（2026-10-25）：小米在 app 内真实调用时路由到「安全访问」（MediaStore 路径），
     * 看不到用户相册里那些 MediaStore 不索引的图 —— 那些图只能走分享导入。此处只是补图入口。
     */
    @PluginMethod
    public void pickImages(PluginCall call) {
        Intent intent;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent = new Intent(MediaStore.ACTION_PICK_IMAGES);
            intent.setType("image/*"); // 设计 §2.3：只图片（不设则 picker 连视频一并列出）
        } else {
            intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("image/*");
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        // ActivityResultLauncher 必须在 UI 线程启动（插件方法体在后台线程执行）
        getActivity().runOnUiThread(() -> {
            try {
                startActivityForResult(call, intent, "onPicked");
            } catch (ActivityNotFoundException e) {
                call.reject("系统选图器不可用: " + e.getMessage());
            } catch (Exception e) {
                call.reject("打开系统选图器失败: " + e.getMessage());
            }
        });
    }

    /** 选图返回：ClipData 多选 / data 单选（选图结果 Intent 不带 ACTION_SEND 动作，不能走分享链的 urisOf） */
    @ActivityCallback
    private void onPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        List<String> uris = urisOfPickerResult(result.getData());
        boolean cancelled = result.getResultCode() != android.app.Activity.RESULT_OK || uris.isEmpty();
        JSObject ret = new JSObject();
        ret.put("uris", toArray(uris));
        ret.put("cancelled", cancelled);
        call.resolve(ret);
    }

    /** 私有文件 → 裸 base64（标注取字节面） */
    @PluginMethod
    public void readStickerFile(PluginCall call) {
        String fileName = call.getString("fileName");
        if (fileName == null) {
            call.reject("fileName 须为字符串", "EBADARGS");
            return;
        }
        try {
            JSObject ret = new JSObject();
            ret.put("data", ImportedFiles.readBase64(getContext(), fileName));
            call.resolve(ret);
        } catch (MediaAccessException e) {
            call.reject(e.getMessage(), e.getCode());
        }
    }

    /** 私有文件 → 缩略图 data URL（渲染面） */
    @PluginMethod
    public void thumbStickerFile(PluginCall call) {
        String fileName = call.getString("fileName");
        if (fileName == null) {
            call.reject("fileName 须为字符串", "EBADARGS");
            return;
        }
        try {
            JSObject ret = new JSObject();
            ret.put("dataUrl", ImportedFiles.thumbnailDataUrl(getContext(), fileName));
            call.resolve(ret);
        } catch (MediaAccessException e) {
            call.reject(e.getMessage(), e.getCode());
        }
    }

    /** 清扫中断遗留的 stickers/*.tmp */
    @PluginMethod
    public void sweepTmp(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("removed", ImportedFiles.sweepTmp(getContext()));
        call.resolve(ret);
    }

    /** 单张导入（失败也 resolve 成 ok:false 行——逐条上报，不整批 reject） */
    private JSObject importOne(String uriText) {
        JSObject row = new JSObject();
        row.put("uri", uriText);
        Uri uri;
        try {
            uri = Uri.parse(uriText);
        } catch (Exception e) {
            row.put("ok", false);
            row.put("code", "EBADARGS");
            row.put("message", "URI 解析失败: " + e.getMessage());
            return row;
        }
        try {
            ImportedFiles.ImportedFile file = ImportedFiles.importUri(getContext(), uri);
            row.put("ok", true);
            row.put("hash", file.hash);
            row.put("fileName", file.fileName);
            row.put("mimeType", file.mimeType);
            row.put("sizeBytes", file.sizeBytes);
            row.put("displayName", file.displayName);
        } catch (MediaAccessException e) {
            row.put("ok", false);
            row.put("code", e.getCode());
            row.put("message", e.getMessage());
        } catch (Exception e) {
            row.put("ok", false);
            row.put("code", "EREAD");
            row.put("message", "导入失败: " + e.getMessage());
        }
        return row;
    }

    /** 非字符串 / 空串元素 → 该条 ok:false 行（D9 逐条上报：一个坏元素不得让整批不处理） */
    private static JSObject badUriRow(Object raw) {
        JSObject row = new JSObject();
        row.put("uri", raw == null ? "" : String.valueOf(raw));
        row.put("ok", false);
        row.put("code", "EBADARGS");
        row.put("message", "uri 须为非空字符串");
        return row;
    }

    /** 收进队列；在前台（emit=true 且有新增）时发 shareIn 事件 */
    private void enqueue(Intent intent, boolean emit) {
        List<String> uris = urisOf(intent);
        if (uris.isEmpty()) return;
        int added = 0;
        synchronized (pendingShares) {
            for (String uri : uris) {
                if (pendingShares.add(uri)) added += 1;
            }
        }
        if (emit && added > 0) {
            JSObject data = new JSObject();
            data.put("uris", toArray(uris));
            data.put("count", added);
            notifyListeners("shareIn", data);
        }
    }

    private List<String> snapshot() {
        synchronized (pendingShares) {
            return new ArrayList<>(pendingShares);
        }
    }

    /** ACTION_SEND / ACTION_SEND_MULTIPLE 的 URI 提取：ClipData（多选主路径）先，EXTRA_STREAM 兜底 */
    private static List<String> urisOf(Intent intent) {
        List<String> out = new ArrayList<>();
        if (intent == null) return out;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return out;
        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) addUnique(out, uri.toString());
            }
        }
        try {
            android.os.Bundle extras = intent.getExtras();
            ArrayList<Uri> list = extras == null ? null : extras.getParcelableArrayList(Intent.EXTRA_STREAM);
            if (list != null) {
                for (Uri uri : list) {
                    if (uri != null) addUnique(out, uri.toString());
                }
            }
            Object single = extras == null ? null : extras.get(Intent.EXTRA_STREAM);
            if (single instanceof Uri) {
                addUnique(out, ((Uri) single).toString());
            } else if (single instanceof String) {
                addUnique(out, (String) single);
            }
        } catch (Exception ignored) {
            // 个别 ROM 的 EXTRA_STREAM 类型不规范：ClipData 已收到的部分照用
        }
        return out;
    }

    private static void addUnique(List<String> out, String uri) {
        if (!out.contains(uri)) out.add(uri);
    }

    /** 选图结果 Intent → URI 列表：ClipData（多选主路径）+ data（单选）；不看 action（结果 Intent 无 SEND 动作） */
    private static List<String> urisOfPickerResult(Intent data) {
        List<String> out = new ArrayList<>();
        if (data == null) return out;
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) addUnique(out, uri.toString());
            }
        }
        Uri single = data.getData();
        if (single != null) addUnique(out, single.toString());
        return out;
    }

    /** JSArray → List&lt;String&gt;；缺键/非字符串元素 → null（调用方按 EBADARGS 拒） */
    private static List<String> stringList(JSArray array) {
        if (array == null) return null;
        List<String> out = new ArrayList<>();
        for (int i = 0; i < array.length(); i++) {
            Object raw = array.opt(i);
            if (!(raw instanceof String) || ((String) raw).isEmpty()) return null;
            out.add((String) raw);
        }
        return out;
    }

    private static JSArray toArray(List<String> uris) {
        JSArray array = new JSArray();
        for (String uri : uris) array.put(uri);
        return array;
    }
}

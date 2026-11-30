package com.beecodeai.app;

import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * 接收系统分享（ACTION_SEND / ACTION_SEND_MULTIPLE）。
 *
 * 只保存元数据，不复制、不读取文件：内容在 Web 侧按需读成 File（convertFileSrc），
 * 面板和任务页都不必等原生把几百 MB 拷一遍。
 */
@CapacitorPlugin(name = "ShareTarget")
public class ShareTargetPlugin extends Plugin {
    private static final String TAG = "ShareTarget";

    /** Web 还没挂监听时也要能拿到：保存最近一次分享，由 getPendingShare 取走。 */
    private JSObject pendingShare;

    @Override
    public void load() {
        super.load();
        MainActivity activity = (MainActivity) getActivity();
        if (activity != null) {
            activity.setShareTargetPlugin(this);
        }
    }

    /** MainActivity 在 onNewIntent / onCreate 时调用；重复 intent 按分享 id 去重。 */
    public void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;
        JSObject share = buildShare(intent);
        if (share == null) return;
        pendingShare = share;
        notifyListeners("shareReceived", share, true);
    }

    private JSObject buildShare(Intent intent) {
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        String type = intent.getType();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> extra = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (extra != null) uris.addAll(extra);
        } else {
            Uri single = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (single != null) uris.add(single);
        }
        // 有些应用只把图片放在 ClipData 里。
        if (uris.isEmpty() && intent.getClipData() != null) {
            for (int i = 0; i < intent.getClipData().getItemCount(); i++) {
                Uri uri = intent.getClipData().getItemAt(i).getUri();
                if (uri != null) uris.add(uri);
            }
        }
        if (uris.isEmpty() && (text == null || text.trim().isEmpty())) return null;

        JSArray items = new JSArray();
        Map<String, Boolean> seen = new LinkedHashMap<>();
        for (Uri uri : uris) {
            String key = uri.toString();
            if (seen.containsKey(key)) continue;
            seen.put(key, true);
            JSObject item = new JSObject();
            item.put("uri", key);
            item.put("name", queryName(uri));
            item.put("mimeType", queryType(uri, type));
            item.put("sizeBytes", querySize(uri));
            items.put(item);
        }

        JSObject share = new JSObject();
        share.put("id", UUID.randomUUID().toString());
        share.put("receivedAt", System.currentTimeMillis());
        share.put("text", text);
        share.put("subject", subject);
        share.put("items", items);
        return share;
    }

    private String queryName(Uri uri) {
        String name = null;
        try (Cursor cursor = getContext().getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) name = cursor.getString(index);
            }
        } catch (Exception ignored) {
        }
        if (name == null || name.isEmpty()) {
            String last = uri.getLastPathSegment();
            name = last == null || last.isEmpty() ? "shared" : last;
        }
        return name;
    }

    private long querySize(Uri uri) {
        try (Cursor cursor = getContext().getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (index >= 0 && !cursor.isNull(index)) return cursor.getLong(index);
            }
        } catch (Exception ignored) {
        }
        return -1;
    }

    private String queryType(Uri uri, String fallback) {
        String type = getContext().getContentResolver().getType(uri);
        if (type != null && !type.isEmpty()) return type;
        return fallback;
    }

    @PluginMethod
    public void getPendingShare(PluginCall call) {
        JSObject result = new JSObject();
        result.put("share", pendingShare);
        call.resolve(result);
    }

    @PluginMethod
    public void clearPendingShare(PluginCall call) {
        String id = call.getString("id");
        if (id == null || pendingShare == null || id.equals(pendingShare.optString("id"))) {
            pendingShare = null;
        }
        call.resolve();
    }
}

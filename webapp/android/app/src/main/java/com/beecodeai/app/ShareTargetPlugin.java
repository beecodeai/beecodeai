package com.beecodeai.app;

import android.content.Intent;
import android.util.Base64;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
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

    /**
     * 已打开的 content:// 输入流：分片读取要顺序读，不能每片重新 skip（1 GB 会变成 O(N²)）。
     * 只在 offset 回退（续传/重试）时重开并丢弃前 offset 字节。
     */
    private final Map<String, StreamState> streams = new LinkedHashMap<>();

    private static final class StreamState {
        final InputStream input;
        long position;

        StreamState(InputStream input) {
            this.input = input;
        }
    }

    @Override
    protected void handleOnDestroy() {
        for (String uri : new ArrayList<>(streams.keySet())) closeStream(uri);
        super.handleOnDestroy();
    }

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

    /**
     * 分片读取分享进来的 content:// 内容。
     *
     * <p>不让 WebView 直接 fetch（Capacitor 的本地服务没有长度/Range 支持，大文件会先把
     * 整个响应体塞进渲染进程，1.5 GB 起渲染进程直接 OOM）。这里按 offset 顺序读，内存只占一片。
     *
     * <p>调用方按 uploadChunk 的 8 MiB 分片来读；返回 base64，空串表示读完。
     */
    @PluginMethod
    public void readShareChunk(PluginCall call) {
        String uri = call.getString("uri");
        // offset 用 long：2 GB 以上文件的分片 offset 会超过 int 上限。
        Double offsetArg = call.getDouble("offset");
        Integer lengthArg = call.getInt("length");
        long offset = offsetArg == null ? 0 : offsetArg.longValue();
        int length = lengthArg == null ? 0 : lengthArg;
        if (uri == null || offset < 0 || length <= 0) {
            call.reject("invalid params");
            return;
        }
        try {
            StreamState state = streams.get(uri);
            if (state == null || offset < state.position) {
                closeStream(uri);
                InputStream input = getContext().getContentResolver().openInputStream(Uri.parse(uri));
                if (input == null) throw new FileNotFoundException(uri);
                state = new StreamState(input);
                streams.put(uri, state);
            }
            // 续传：把 offset 之前的字节丢掉再继续（只在重试时发生一次）。
            while (state.position < offset) {
                long skipped = state.input.skip(offset - state.position);
                if (skipped <= 0) {
                    int byt = state.input.read();
                    if (byt < 0) break;
                    skipped = 1;
                }
                state.position += skipped;
            }
            byte[] buffer = new byte[length];
            int total = 0;
            while (total < length) {
                int read = state.input.read(buffer, total, length - total);
                if (read < 0) break;
                total += read;
            }
            state.position += total;
            if (total == 0) {
                closeStream(uri);
                JSObject empty = new JSObject();
                empty.put("data", "");
                call.resolve(empty);
                return;
            }
            byte[] slice = total == length ? buffer : java.util.Arrays.copyOf(buffer, total);
            closeStreamIfDone(uri, state);
            JSObject result = new JSObject();
            result.put("data", Base64.encodeToString(slice, Base64.NO_WRAP));
            call.resolve(result);
        } catch (IOException | SecurityException error) {
            closeStream(uri);
            call.reject("read failed", error);
        }
    }

    /** 释放某个 URI 的输入流（取消、失败、任务结束时调用）。 */
    @PluginMethod
    public void closeShareStream(PluginCall call) {
        String uri = call.getString("uri");
        if (uri != null) closeStream(uri);
        call.resolve();
    }

    private void closeStreamIfDone(String uri, StreamState state) {
        // 文件大小未知时无法判断读完，由调用方在读到空串时收尾。
    }

    private void closeStream(String uri) {
        StreamState state = streams.remove(uri);
        if (state == null) return;
        try {
            state.input.close();
        } catch (IOException ignored) {
        }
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

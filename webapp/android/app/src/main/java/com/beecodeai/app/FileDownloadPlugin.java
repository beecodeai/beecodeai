package com.beecodeai.app;

import android.Manifest;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.widget.Toast;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import android.content.ActivityNotFoundException;
import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

@CapacitorPlugin(
    name = "FileDownload",
    permissions = {
        // Android 8/9（API≤28）写公共「下载」目录要运行时授予；Android 10+ 由 MediaStore 承担，不需要。
        @Permission(alias = "storage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
    }
)
public class FileDownloadPlugin extends Plugin {

    private final Map<Long, String> pendingDownloads = new HashMap<>();
    private BroadcastReceiver downloadCompleteReceiver;

    @Override
    public void load() {
        super.load();
        registerDownloadReceiver();
    }

    private void registerDownloadReceiver() {
        downloadCompleteReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                long downloadId = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
                if (downloadId == -1) return;
                handleDownloadStatus(context, downloadId);
            }
        };

        IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
            getContext().registerReceiver(downloadCompleteReceiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            getContext().registerReceiver(downloadCompleteReceiver, filter);
        }
    }

    private void handleDownloadStatus(Context context, long downloadId) {
        String filename = pendingDownloads.get(downloadId);
        if (filename == null) return;

        DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        DownloadManager.Query query = new DownloadManager.Query();
        query.setFilterById(downloadId);
        try (Cursor cursor = dm.query(query)) {
            if (cursor == null || !cursor.moveToFirst()) return;

            int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            if (status == DownloadManager.STATUS_SUCCESSFUL) {
                pendingDownloads.remove(downloadId);
                Toast.makeText(
                    getContext(),
                    "已保存到 下载/" + filename,
                    Toast.LENGTH_LONG
                ).show();
            } else if (status == DownloadManager.STATUS_FAILED) {
                pendingDownloads.remove(downloadId);
                Toast.makeText(getContext(), "下载失败：" + filename, Toast.LENGTH_LONG).show();
            }
        } catch (Exception e) {
            android.util.Log.e("FileDownload", "Download query failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void enqueueDownload(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url is required");
            return;
        }

        // Android 8/9 必须先拿到 WRITE_EXTERNAL_STORAGE 才能写公共「下载」目录，
        // 否则 DownloadManager.enqueue 直接抛 SecurityException。Android 10+ 不需要该权限，也就不弹框。
        if (
            Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
            getPermissionState("storage") != PermissionState.GRANTED
        ) {
            requestPermissionForAlias("storage", call, "storagePermissionCallback");
            return;
        }

        enqueue(call, url);
    }

    /** 权限框回来后接着同一次下载：允许就入队，拒绝才用固定错误码拒绝。 */
    @PermissionCallback
    private void storagePermissionCallback(PluginCall call) {
        if (getPermissionState("storage") == PermissionState.GRANTED) {
            enqueue(call, call.getString("url"));
            return;
        }
        call.reject("storage permission denied", "PERMISSION_DENIED");
    }

    private void enqueue(PluginCall call, String url) {
        String filename = call.getString("filename");
        if (filename == null || filename.isEmpty()) {
            filename = Uri.parse(url).getLastPathSegment();
        }
        String mimeType = call.getString("mimeType");

        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setTitle(filename);
            request.setDescription("Downloading " + filename);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);

            if (mimeType != null && !mimeType.isEmpty()) {
                request.setMimeType(mimeType);
            }

            DownloadManager dm = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
            long downloadId = dm.enqueue(request);

            pendingDownloads.put(downloadId, filename);
            // A small local file can finish before ACTION_DOWNLOAD_COMPLETE reaches this plugin.
            // Query once after registration so the completion message is not lost in that race.
            handleDownloadStatus(getContext(), downloadId);

            JSObject result = new JSObject();
            result.put("downloadId", downloadId);
            result.put("status", "enqueued");
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Download failed: " + e.getMessage());
        }
    }

    /**
     * 保存调用方直接提供的文本（诊断日志导出）到用户可达位置。
     *
     * API 29+：MediaStore.Downloads 写入公共「下载」目录（Download/），
     * 先以 IS_PENDING=1 占位、写完置 0，避免半成品被其它 App 看到。
     * API <29：回退到 App 专属外部 Documents 目录（无需存储权限）。
     */
    @PluginMethod
    public void saveLocalFile(PluginCall call) {
        String filename = call.getString("filename");
        if (filename == null || filename.isEmpty()) {
            filename = "diagnostics.log";
        }

        // Two payload shapes share this method: base64 bytes (binary exports such as
        // PDF) and plain text (diagnostics logs). base64 wins when both are present.
        String base64 = call.getString("base64");
        byte[] data;
        String mimeType;
        if (base64 != null) {
            try {
                data = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
            } catch (IllegalArgumentException e) {
                call.reject("base64 is invalid");
                return;
            }
            mimeType = call.getString("mimeType");
            if (mimeType == null || mimeType.isEmpty()) {
                mimeType = "application/octet-stream";
            }
        } else {
            String text = call.getString("text");
            if (text == null) {
                call.reject("base64 or text is required");
                return;
            }
            data = text.getBytes(StandardCharsets.UTF_8);
            mimeType = call.getString("mimeType");
            if (mimeType == null || mimeType.isEmpty()) {
                mimeType = "text/plain";
            }
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                saveToPublicDownloads(call, data, filename, mimeType);
            } else {
                saveToAppDocuments(call, data, filename);
            }
        } catch (Exception e) {
            call.reject("Save failed: " + e.getMessage());
        }
    }

    /** 用系统应用打开已保存的文件（content:// URI）。 */
    @PluginMethod
    public void openSavedFile(PluginCall call) {
        Intent intent = buildFileIntent(Intent.ACTION_VIEW, call);
        if (intent == null) return;
        launchFileIntent(call, intent);
    }

    /** 把已保存的文件分享到其他应用（系统分享面板）。 */
    @PluginMethod
    public void shareSavedFile(PluginCall call) {
        Intent intent = buildFileIntent(Intent.ACTION_SEND, call);
        if (intent == null) return;
        launchFileIntent(call, intent);
    }

    private Intent buildFileIntent(String action, PluginCall call) {
        String uriString = call.getString("uri");
        if (uriString == null || uriString.isEmpty()) {
            call.reject("uri is required");
            return null;
        }
        String mimeType = call.getString("mimeType");
        if (mimeType == null || mimeType.isEmpty()) {
            mimeType = "application/octet-stream";
        }
        Uri uri = Uri.parse(uriString);
        if ("file".equals(uri.getScheme())) {
            // Android 7+ 不能把 file:// 交给其他应用，换成 FileProvider 的 content://。
            uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", new File(uri.getPath()));
        }
        Intent intent = new Intent(action);
        if (Intent.ACTION_SEND.equals(action)) {
            // 分享只用 setType + EXTRA_STREAM；带 data 会让部分目标匹配不到。
            intent.setType(mimeType);
            intent.putExtra(Intent.EXTRA_STREAM, uri);
        } else {
            intent.setDataAndType(uri, mimeType);
        }
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        return intent;
    }

    private void launchFileIntent(PluginCall call, Intent intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            if (Intent.ACTION_SEND.equals(intent.getAction())) {
                // 分享：始终走系统分享面板。
                getContext().startActivity(Intent.createChooser(intent, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } else {
                // 打开：优先系统默认应用；没有应用能处理时退回选择器。
                try {
                    getContext().startActivity(intent);
                } catch (ActivityNotFoundException e) {
                    getContext().startActivity(Intent.createChooser(intent, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                }
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Open failed: " + e.getMessage());
        }
    }

    private void saveToPublicDownloads(PluginCall call, byte[] data, String filename, String mimeType) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);

        // 同名孤儿/冲突行会让 insert 返回 null；用唯一后缀重试，保证总能落盘。
        Uri item = null;
        String savedName = filename;
        for (int attempt = 1; attempt <= 5 && item == null; attempt++) {
            savedName = attempt == 1 ? filename : withSuffix(filename, attempt);
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, savedName);
            values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            item = resolver.insert(collection, values);
        }
        if (item == null) {
            throw new IOException("Failed to create download entry");
        }

        try (OutputStream output = resolver.openOutputStream(item)) {
            if (output == null) {
                throw new IOException("Failed to open output stream");
            }
            output.write(data);
        } catch (Exception e) {
            // 写失败必须清掉 IS_PENDING=1 的挂起行，否则同名后续 insert 会一直失败。
            resolver.delete(item, null, null);
            throw e instanceof IOException ? (IOException) e : new IOException(e);
        }

        ContentValues done = new ContentValues();
        done.put(MediaStore.Downloads.IS_PENDING, 0);
        resolver.update(item, done, null, null);

        // 同名冲突时 MediaStore 会自动改名（name (1).pdf），查回实际落盘名返回给调用方。
        String actualName = savedName;
        try (Cursor cursor = resolver.query(item, new String[]{MediaStore.Downloads.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String queried = cursor.getString(0);
                if (queried != null && !queried.isEmpty()) {
                    actualName = queried;
                }
            }
        }
        JSObject result = new JSObject();
        result.put("status", "saved");
        result.put("uri", item.toString());
        result.put("filename", actualName);
        call.resolve(result);
    }

    /** 给文件名加唯一后缀：name.pdf -> name (2).pdf。 */
    private static String withSuffix(String filename, int index) {
        int dot = filename.lastIndexOf('.');
        if (dot <= 0) {
            return filename + " (" + index + ")";
        }
        return filename.substring(0, dot) + " (" + index + ")" + filename.substring(dot);
    }

    private void saveToAppDocuments(PluginCall call, byte[] data, String filename) throws IOException {
        File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
        if (dir == null) {
            throw new IOException("External storage unavailable");
        }
        // 文件名从 WebView 过桥进来，这里按单段路径处理：只取 basename，并要求 canonical
        // 父目录仍是 Documents。实测 `../../x.txt` 会落到应用外部目录根下（Documents 之外），
        // 所以不能直接 new File(dir, filename)。
        File documents = dir.getCanonicalFile();
        File target = new File(documents, new File(filename).getName()).getCanonicalFile();
        if (!documents.equals(target.getParentFile())) {
            throw new IOException("Invalid filename");
        }
        try (FileOutputStream output = new FileOutputStream(target)) {
            output.write(data);
        }
        JSObject result = new JSObject();
        result.put("status", "saved");
        result.put("uri", Uri.fromFile(target).toString());
        result.put("filename", target.getName());
        call.resolve(result);
    }

    @Override
    protected void handleOnDestroy() {
        if (downloadCompleteReceiver != null) {
            try {
                getContext().unregisterReceiver(downloadCompleteReceiver);
            } catch (Exception ignored) {
                // Already unregistered
            }
        }
        super.handleOnDestroy();
    }
}

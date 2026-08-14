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
import android.webkit.MimeTypeMap;
import android.widget.Toast;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

@CapacitorPlugin(
        name = "FileDownload",
        permissions = {
                @Permission(strings = {Manifest.permission.WRITE_EXTERNAL_STORAGE}, alias = "storage")
        }
)
public class FileDownloadPlugin extends Plugin {

    private final Map<Long, PluginCall> pendingCalls = new HashMap<>();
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

                PluginCall call = pendingCalls.remove(downloadId);
                if (call == null) return;

                DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
                DownloadManager.Query query = new DownloadManager.Query();
                query.setFilterById(downloadId);
                try (Cursor cursor = dm.query(query)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                        if (status == DownloadManager.STATUS_SUCCESSFUL) {
                            String localUri = cursor.getString(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI));
                            JSObject result = new JSObject();
                            result.put("downloadId", downloadId);
                            result.put("localUri", localUri);
                            result.put("status", "success");
                            call.resolve(result);

                            // Open the downloaded file via content:// URI
                            openDownloadedFile(dm, downloadId);
                        } else {
                            int reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                            JSObject result = new JSObject();
                            result.put("downloadId", downloadId);
                            result.put("status", "failed");
                            result.put("reason", reason);
                            call.resolve(result);
                        }
                    } else {
                        call.reject("Download not found");
                    }
                } catch (Exception e) {
                    call.reject("Download query failed: " + e.getMessage());
                }
            }
        };

        IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
            getContext().registerReceiver(downloadCompleteReceiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            getContext().registerReceiver(downloadCompleteReceiver, filter);
        }
    }

    private void openDownloadedFile(DownloadManager dm, long downloadId) {
        try {
            Uri uri = dm.getUriForDownloadedFile(downloadId);
            // Use ContentResolver to get the actual MIME type for content:// URIs
            String mimeType = getContext().getContentResolver().getType(uri);
            if (mimeType == null) {
                mimeType = getMimeTypeByExtension(uri.toString());
            }
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mimeType);
            intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            try {
                getContext().startActivity(intent);
            } catch (Exception e) {
                // No app can handle this file type — show Toast as fallback
                Toast.makeText(getContext(), "已下载到 Downloads 文件夹", Toast.LENGTH_LONG).show();
            }
        } catch (Exception e) {
            android.util.Log.e("FileDownload", "Failed to get download URI: " + e.getMessage());
            Toast.makeText(getContext(), "已下载到 Downloads 文件夹", Toast.LENGTH_LONG).show();
        }
    }

    /** Fallback: infer MIME type from file extension in URL string */
    private String getMimeTypeByExtension(String fileName) {
        String extension = MimeTypeMap.getFileExtensionFromUrl(fileName);
        if (extension != null) {
            String mimeType = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
            if (mimeType != null) return mimeType;
        }
        return "application/octet-stream";
    }

    @PluginMethod
    public void enqueueDownload(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url is required");
            return;
        }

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

            pendingCalls.put(downloadId, call);

            JSObject result = new JSObject();
            result.put("downloadId", downloadId);
            result.put("status", "enqueued");
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Download failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void downloadAttachment(PluginCall call) {
        String url = call.getString("url");
        String taskId = call.getString("taskId");
        String attachmentRef = call.getString("attachmentRef");
        if (url == null || url.isEmpty() || taskId == null || taskId.isEmpty()
                || attachmentRef == null || attachmentRef.isEmpty()) {
            call.reject("url, taskId and attachmentRef are required");
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "storagePermissionCallback");
            return;
        }
        new Thread(() -> downloadAttachmentInBackground(call, url, taskId, attachmentRef),
                "attachment-download").start();
    }

    @PermissionCallback
    public void storagePermissionCallback(PluginCall call) {
        if (getPermissionState("storage") == PermissionState.GRANTED) {
            downloadAttachment(call);
        } else {
            call.reject("Storage permission is required");
        }
    }

    private void downloadAttachmentInBackground(
            PluginCall call,
            String urlValue,
            String taskId,
            String attachmentRef
    ) {
        HttpURLConnection connection = null;
        Uri pendingUri = null;
        File tempFile = null;
        try {
            URL url = new URL(urlValue);
            if (!"http".equals(url.getProtocol()) && !"https".equals(url.getProtocol())) {
                throw new IllegalArgumentException("Attachment endpoint must be HTTP(S)");
            }
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(30_000);
            connection.setReadTimeout(600_000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            JSONObject request = new JSONObject();
            request.put("taskId", taskId);
            request.put("attachmentRef", attachmentRef);
            byte[] requestBytes = request.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(requestBytes.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(requestBytes);
            }

            String localUri;
            try (AttachmentDownloadResponse response = AttachmentDownloadResponse.open(connection)) {
                String filename = response.filename();
                String mediaType = response.mediaType();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContext().getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                    values.put(MediaStore.Downloads.MIME_TYPE, mediaType);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    pendingUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (pendingUri == null) throw new IllegalStateException("Cannot create download");
                    try (OutputStream output = resolver.openOutputStream(pendingUri, "w")) {
                        if (output == null) throw new IllegalStateException("Cannot open download");
                        response.copyTo(output);
                    }
                    ContentValues publish = new ContentValues();
                    publish.put(MediaStore.Downloads.IS_PENDING, 0);
                    if (resolver.update(pendingUri, publish, null, null) != 1) {
                        throw new IllegalStateException("Cannot publish download");
                    }
                    localUri = pendingUri.toString();
                    pendingUri = null;
                } else {
                    File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!downloads.exists() && !downloads.mkdirs()) {
                        throw new IllegalStateException("Cannot create Downloads directory");
                    }
                    File finalFile = new File(downloads, filename);
                    if (finalFile.exists()) throw new IllegalStateException("Download already exists");
                    tempFile = new File(downloads, "." + filename + "." + UUID.randomUUID() + ".part");
                    try (FileOutputStream output = new FileOutputStream(tempFile)) {
                        response.copyTo(output);
                        output.getFD().sync();
                    }
                    if (!tempFile.renameTo(finalFile)) {
                        throw new IllegalStateException("Cannot publish download");
                    }
                    tempFile = null;
                    localUri = Uri.fromFile(finalFile).toString();
                }
            }

            JSObject result = new JSObject();
            result.put("downloadId", -1);
            result.put("localUri", localUri);
            result.put("status", "success");
            call.resolve(result);
        } catch (Exception error) {
            if (pendingUri != null) {
                getContext().getContentResolver().delete(pendingUri, null, null);
            }
            if (tempFile != null) tempFile.delete();
            call.reject("Attachment download failed: " + error.getMessage());
        } finally {
            if (connection != null) connection.disconnect();
        }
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

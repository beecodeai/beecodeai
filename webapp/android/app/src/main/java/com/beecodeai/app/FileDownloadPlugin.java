package com.beecodeai.app;

import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.widget.Toast;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.HashMap;
import java.util.Map;

@CapacitorPlugin(name = "FileDownload")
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

                String filename = pendingDownloads.remove(downloadId);
                if (filename == null) return;

                DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
                DownloadManager.Query query = new DownloadManager.Query();
                query.setFilterById(downloadId);
                try (Cursor cursor = dm.query(query)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                        if (status == DownloadManager.STATUS_SUCCESSFUL) {
                            Toast.makeText(
                                getContext(),
                                "已保存到 下载/" + filename,
                                Toast.LENGTH_LONG
                            ).show();
                        } else {
                            Toast.makeText(
                                getContext(),
                                "下载失败：" + filename,
                                Toast.LENGTH_LONG
                            ).show();
                        }
                    } else {
                        Toast.makeText(getContext(), "下载失败：" + filename, Toast.LENGTH_LONG).show();
                    }
                } catch (Exception e) {
                    android.util.Log.e("FileDownload", "Download query failed: " + e.getMessage());
                    Toast.makeText(getContext(), "下载失败：" + filename, Toast.LENGTH_LONG).show();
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

            pendingDownloads.put(downloadId, filename);

            JSObject result = new JSObject();
            result.put("downloadId", downloadId);
            result.put("status", "enqueued");
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Download failed: " + e.getMessage());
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

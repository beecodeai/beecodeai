package com.beecodeai.app.server;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Log;

import androidx.annotation.RequiresApi;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * 备份的输出目标：文件（Android 8/9）或相册 MediaStore（10+），以及未完成下载的清理。
 *
 * <p>命名不在这里：同分钟重名、.part/.enc 后缀都归 BackupFiles；本类只选目标、开流、收尾。
 */
final class BackupOutput {

    private BackupOutput() {}

    /**
     * 删掉没写完的备份。
     *
     * <p>10+ 走 MediaStore 的 pending 条目：{@code media} 默认不返回 pending 行，必须显式
     * {@code setIncludePending}（API 29–32）或 {@code QUERY_ARG_MATCH_PENDING}（30+），
     * 否则查询恒为 0 条、清理静默失效。8/9 直接落盘，按 {@code .part} 名字删。
     */
    static void deleteUnfinishedDownloads(Context context) {
        int deleted = 0;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // 限定本应用：API 29–32 声明了 READ_EXTERNAL_STORAGE，只按目录过滤会看到别的应用的条目。
            String selection = MediaStore.Downloads.RELATIVE_PATH + " LIKE ? AND "
                    + MediaStore.Downloads.IS_PENDING + "=1 AND "
                    + MediaStore.Downloads.OWNER_PACKAGE_NAME + "=?";
            String[] args = {
                    Environment.DIRECTORY_DOWNLOADS + "/BeecodeAI%",
                    context.getPackageName()
            };
            Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            try (Cursor cursor = queryIncludingPending(context, collection, selection, args)) {
                if (cursor == null) return;
                while (cursor.moveToNext()) {
                    Uri entry = ContentUris.withAppendedId(collection, cursor.getLong(0));
                    deleted += context.getContentResolver().delete(entry, null, null);
                }
            } catch (Exception error) {
                // 清理是尽力而为：provider 异常时下次启动还会再试，不影响主流程。
                Log.w(BackupJob.TAG, "clear unfinished backup entries failed", error);
            }
        } else {
            File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "BeecodeAI");
            deleted = BackupFiles.deleteParts(dir);
        }
        // 被杀时可能没走到这里，这行日志用来确认清理真的跑过（删 0 条也算跑过）。
        Log.i(BackupJob.TAG, "unfinished backups deleted=" + deleted);
    }

    /**
     * 查 Downloads，并且**带上 pending 条目**。
     *
     * <p>media 默认把 pending 行滤掉：API 30+ 要 {@code QUERY_ARG_MATCH_PENDING=MATCH_INCLUDE}，
     * API 29 要 {@code MediaStore.setIncludePending}。少了这一步，清理会恒删 0 条且静默失效。
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    static Cursor queryIncludingPending(Context context, Uri collection, String selection,
                                                String[] args) {
        String[] projection = {MediaStore.Downloads._ID};
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Bundle queryArgs = new Bundle();
            queryArgs.putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE);
            queryArgs.putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection);
            queryArgs.putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, args);
            return context.getContentResolver().query(collection, projection, queryArgs, null);
        }
        //noinspection deprecation
        return context.getContentResolver().query(
                MediaStore.setIncludePending(collection), projection, selection, args, null);
    }

    static Target openTarget(Context context, String name) throws BackupJob.Failure {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                return new MediaStoreTarget(context, name);
            }
            return new FileTarget(context, name);
        } catch (Exception failure) {
            throw new BackupJob.Failure("BACKUP_IO_FAILED", "无法创建备份文件：" + BackupJob.shortMessage(failure));
        }
    }

    /** 文件已经写完就不能删：写完的归档是用户唯一的数据副本。 */
    static void abortUnlessWritten(Target target) {
        if (target != null && !BackupJob.written) target.abort();
    }

    interface Target {
        OutputStream open() throws IOException;

        void finish() throws IOException;

        void abort();

        String displayPath();
    }

    /** Android 8/9：直接写公共下载目录。写入期间带 .part，写完再改名，半个文件不会冒充备份。 */
    static final class FileTarget implements Target {
        final Context context;
        final File dir;
        final File part;
        final String name;
        File file;
        OutputStream stream;

        FileTarget(Context context, String name) throws IOException {
            this.context = context;
            this.name = name;
            dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "BeecodeAI");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建下载目录");
            part = new File(dir, BackupFiles.uniqueName(dir, name) + BackupFiles.PART);
        }

        @Override
        public OutputStream open() throws IOException {
            stream = new FileOutputStream(part);
            return stream;
        }

        @Override
        public void finish() throws IOException {
            closeQuietly(stream);
            file = new File(dir, BackupFiles.commit(dir, part, name));
            MediaScannerConnection.scanFile(context, new String[]{file.getAbsolutePath()},
                    new String[]{"application/octet-stream"}, null);
        }

        @Override
        public void abort() {
            closeQuietly(stream);
            if (part.exists()) part.delete();
        }

        @Override
        public String displayPath() {
            return "下载/BeecodeAI/" + (file == null ? part.getName() : file.getName());
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    static final class MediaStoreTarget implements Target {
        final Context context;
        final Uri uri;
        OutputStream stream;
        String actualName;
        final String name;

        MediaStoreTarget(Context context, String name) throws IOException {
            this.context = context;
            this.name = name;
            ContentValues values = new ContentValues();
            // 10+ 用 pending 条目：写入期间用户看不到，不靠 .part 名字。清理查询必须
            // include pending，否则读不到这一行、删除恒为 0 条。
            values.put(MediaStore.Downloads.DISPLAY_NAME, name);
            values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
            values.put(MediaStore.Downloads.RELATIVE_PATH,
                    Environment.DIRECTORY_DOWNLOADS + "/BeecodeAI");
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            uri = context.getContentResolver().insert(collection, values);
            if (uri == null) throw new IOException("无法创建下载条目");
            actualName = name;
        }

        @Override
        public OutputStream open() throws IOException {
            stream = context.getContentResolver().openOutputStream(uri);
            if (stream == null) throw new IOException("无法写入下载目录");
            return stream;
        }

        @Override
        public void finish() throws IOException {
            closeQuietly(stream);
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            context.getContentResolver().update(uri, done, null, null);
            try (Cursor cursor = context.getContentResolver().query(uri,
                    new String[]{MediaStore.Downloads.DISPLAY_NAME}, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    String queried = cursor.getString(0);
                    if (queried != null && !queried.isEmpty()) actualName = queried;
                }
            }
        }

        @Override
        public void abort() {
            closeQuietly(stream);
            try {
                context.getContentResolver().delete(uri, null, null);
            } catch (Exception ignored) {
            }
        }

        @Override
        public String displayPath() {
            return "下载/BeecodeAI/" + actualName;
        }
    }

    static void closeQuietly(OutputStream stream) {
        if (stream == null) return;
        try {
            stream.close();
        } catch (Exception ignored) {
        }
    }
}

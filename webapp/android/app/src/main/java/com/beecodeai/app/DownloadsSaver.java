package com.beecodeai.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import androidx.annotation.RequiresApi;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * 把内容写到用户拿得到的地方：Android 10+ 写公共「下载」目录，更早版本写 App 专属 Documents。
 *
 * 安装包下载与诊断日志归档共用这一处（同一份 MediaStore 处理，不要各写一套）：
 * 先 IS_PENDING=1 占位、写完置 0，避免半成品被别的 App 看到；写失败要删掉挂起行，
 * 否则同名后续 insert 会一直失败。
 */
public final class DownloadsSaver {
    private DownloadsSaver() {
    }

    /** 写出内容的方式：字节已在内存里就直接写，zip 这类大文件就从磁盘流。 */
    public interface Source {
        void writeTo(OutputStream output) throws IOException;
    }

    public static final class Saved {
        public final String uri;
        public final String filename;

        Saved(String uri, String filename) {
            this.uri = uri;
            this.filename = filename;
        }
    }

    public static Saved saveBytes(Context context, String filename, String mimeType, final byte[] data)
            throws IOException {
        return save(context, filename, mimeType, new Source() {
            @Override
            public void writeTo(OutputStream output) throws IOException {
                output.write(data);
            }
        });
    }

    public static Saved saveFile(Context context, String filename, String mimeType, final File file)
            throws IOException {
        return save(context, filename, mimeType, new Source() {
            @Override
            public void writeTo(OutputStream output) throws IOException {
                try (InputStream input = new FileInputStream(file)) {
                    byte[] buffer = new byte[64 * 1024];
                    int read;
                    while ((read = input.read(buffer)) > 0) {
                        output.write(buffer, 0, read);
                    }
                }
            }
        });
    }

    private static Saved save(Context context, String filename, String mimeType, Source source)
            throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return saveToDownloads(context, filename, mimeType, source);
        }
        return saveToAppDocuments(context, filename, source);
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private static Saved saveToDownloads(Context context, String filename, String mimeType, Source source)
            throws IOException {
        ContentResolver resolver = context.getContentResolver();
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
            source.writeTo(output);
        } catch (Exception error) {
            // 写失败必须清掉 IS_PENDING=1 的挂起行，否则同名后续 insert 会一直失败。
            resolver.delete(item, null, null);
            throw error instanceof IOException ? (IOException) error : new IOException(error);
        }

        ContentValues done = new ContentValues();
        done.put(MediaStore.Downloads.IS_PENDING, 0);
        resolver.update(item, done, null, null);

        // 同名冲突时 MediaStore 会自动改名（name (1).zip），查回实际落盘名返回给调用方。
        String actualName = savedName;
        try (Cursor cursor = resolver.query(item,
                new String[]{MediaStore.Downloads.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String queried = cursor.getString(0);
                if (queried != null && !queried.isEmpty()) {
                    actualName = queried;
                }
            }
        }
        return new Saved(item.toString(), actualName);
    }

    private static Saved saveToAppDocuments(Context context, String filename, Source source)
            throws IOException {
        File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
        if (dir == null) {
            throw new IOException("External storage unavailable");
        }
        // 文件名从 WebView 过桥进来：只取 basename，并要求 canonical 父目录仍是 Documents。
        File documents = dir.getCanonicalFile();
        File target = new File(documents, new File(filename).getName()).getCanonicalFile();
        if (!documents.equals(target.getParentFile())) {
            throw new IOException("Invalid filename");
        }
        try (FileOutputStream output = new FileOutputStream(target)) {
            source.writeTo(output);
        }
        return new Saved(Uri.fromFile(target).toString(), target.getName());
    }

    /** 给文件名加唯一后缀：name.pdf -> name (2).pdf。 */
    private static String withSuffix(String filename, int index) {
        int dot = filename.lastIndexOf('.');
        if (dot <= 0) {
            return filename + " (" + index + ")";
        }
        return filename.substring(0, dot) + " (" + index + ")" + filename.substring(dot);
    }
}

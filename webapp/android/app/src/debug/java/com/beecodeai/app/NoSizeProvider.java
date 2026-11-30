package com.beecodeai.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;

/**
 * 调试专用的「不声明大小」的 provider：复现系统分享里 SIZE 未知的情况。
 *
 * <p>Android 的 {@link OpenableColumns#SIZE} 是可选列，云盘/远程存储、SAF 虚拟文档等 provider 可以不返回；
 * 这类文件在分享面板里必须被拦下（提示改用任务电脑上的文件），而不是进了任务才发现传不了。
 * 本机没有真实的这类来源，所以只在 debug 包里注册一个固定 8 MiB 的假来源，用 adb 触发分享验证。
 *
 * <p>只进 debug 构建（{@code src/debug}），release 包里没有这个 provider。
 * 用法：
 * <pre>
 * adb shell am start -a android.intent.action.SEND -t application/octet-stream \
 *   -d content://<applicationId>.nosize/thing \
 *   --eu android.intent.extra.STREAM content://<applicationId>.nosize/thing \
 *   --grant-read-uri-permission \
 *   -n <applicationId>/com.beecodeai.app.MainActivity
 * </pre>
 */
public class NoSizeProvider extends ContentProvider {
    private static final int SIZE_BYTES = 8 * 1024 * 1024;

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        // 故意不带 OpenableColumns.SIZE：模拟 provider 不声明大小。
        MatrixCursor cursor = new MatrixCursor(new String[] {OpenableColumns.DISPLAY_NAME});
        cursor.addRow(new Object[] {"nosize.bin"});
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        return "application/octet-stream";
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException();
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        try {
            // 用管道边写边读：不落盘、不占空间，读侧仍然是流式。
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            final ParcelFileDescriptor writeSide = pipe[1];
            new Thread(
                            () -> {
                                byte[] buffer = new byte[64 * 1024];
                                try (FileOutputStream out = new FileOutputStream(writeSide.getFileDescriptor())) {
                                    int remaining = SIZE_BYTES;
                                    while (remaining > 0) {
                                        int chunk = Math.min(buffer.length, remaining);
                                        out.write(buffer, 0, chunk);
                                        remaining -= chunk;
                                    }
                                } catch (IOException ignored) {
                                    // 读侧提前关闭时写入失败是正常路径。
                                } finally {
                                    try {
                                        writeSide.close();
                                    } catch (IOException ignored) {
                                        // 已关闭。
                                    }
                                }
                            },
                            "nosize-provider")
                    .start();
            return pipe[0];
        } catch (IOException error) {
            throw new FileNotFoundException("无法创建调试数据流: " + error.getMessage());
        }
    }
}

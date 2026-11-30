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
 * 调试专用：读取到一半会失败的 provider，用来复现「分享的文件读不出来」。
 *
 * <p>声明 16 MiB、实际读到 8 MiB 就抛 {@link IOException}：第一次失败是
 * {@code SourceReadFailed}（可重试），重试后仍然失败升级 {@code SourceGone}（提示重新分享）。
 * 只进 debug 构建（{@code src/debug}），release 包里没有这个 provider。
 *
 * <p>用法：
 * <pre>
 * adb shell am start -a android.intent.action.SEND -t application/octet-stream \\
 *   -d content://<applicationId>.flaky/thing \\
 *   --eu android.intent.extra.STREAM content://<applicationId>.flaky/thing \\
 *   --grant-read-uri-permission \\
 *   -n <applicationId>/com.beecodeai.app.MainActivity
 * </pre>
 */
public class FlakyProvider extends ContentProvider {
    /** 声明大小要 >10 MiB，才会走大文件队列（否则走附件上传）。 */
    private static final int SIZE_BYTES = 16 * 1024 * 1024;
    /** 实际写到这么多字节就失败。 */
    private static final int FAIL_AFTER_BYTES = 8 * 1024 * 1024;

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        MatrixCursor cursor =
                new MatrixCursor(new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
        cursor.addRow(new Object[] {"flaky.bin", SIZE_BYTES});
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
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            final ParcelFileDescriptor writeSide = pipe[1];
            new Thread(
                            () -> {
                                byte[] buffer = new byte[64 * 1024];
                                int written = 0;
                                try (FileOutputStream out =
                                        new FileOutputStream(writeSide.getFileDescriptor())) {
                                    while (written < FAIL_AFTER_BYTES) {
                                        int chunk = Math.min(buffer.length, FAIL_AFTER_BYTES - written);
                                        out.write(buffer, 0, chunk);
                                        written += chunk;
                                    }
                                    // 写到一半失败：模拟提供方进程被杀 / 网盘断连。
                                    throw new IOException("debug flaky provider: read failed");
                                } catch (IOException error) {
                                    // 关闭写端让读侧看到 EOF 之前的错误。
                                    try {
                                        writeSide.close();
                                    } catch (IOException ignored) {
                                        // 已关闭。
                                    }
                                }
                            },
                            "flaky-provider")
                    .start();
            return pipe[0];
        } catch (IOException error) {
            throw new FileNotFoundException("无法创建调试数据流: " + error.getMessage());
        }
    }
}

package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 主机版的用法标记：server = 内置服务器（默认）；daemon = 只跑接入器接入已有服务器。
 *
 * 只用一个文件表达一个事实：App 启动、前台服务被系统重启、界面判断该显示哪一页，
 * 都读它。没有标记文件就是 server，不需要迁移旧数据。
 */
public final class HostMode {
    private static final String TAG = "BeeHostMode";

    static final String SERVER = "server";
    static final String DAEMON = "daemon";

    private HostMode() {}

    private static File file(Context context) {
        return new File(new File(context.getFilesDir(), "data"), "host-mode");
    }

    public static String read(Context context) {
        File file = file(context);
        try {
            if (!file.isFile()) return SERVER;
            String value = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            return DAEMON.equals(value) ? DAEMON : SERVER;
        } catch (Exception error) {
            Log.w(TAG, "read mode failed", error);
            return SERVER;
        }
    }

    static void write(Context context, String mode) {
        File file = file(context);
        try {
            File parent = file.getParentFile();
            if (parent != null) parent.mkdirs();
            Files.write(file.toPath(), mode.getBytes(StandardCharsets.UTF_8));
            file.setReadable(true, true);
            file.setWritable(true, true);
        } catch (Exception error) {
            Log.w(TAG, "write mode failed", error);
        }
    }

    static void clear(Context context) {
        File file = file(context);
        try {
            Files.deleteIfExists(file.toPath());
        } catch (Exception error) {
            Log.w(TAG, "clear mode failed", error);
        }
    }
}

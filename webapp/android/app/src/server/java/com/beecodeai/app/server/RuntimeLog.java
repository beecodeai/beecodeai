package com.beecodeai.app.server;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 运行日志（data/runtime-spike.log）的唯一写入点。
 *
 * <p>阶段行统一带完整时间戳（本地日期 + 毫秒 + 偏移），可与 Server / daemon 日志直接对齐；
 * 启动流程用一条打开的流，运行期回调按行追加。
 */
final class RuntimeLog {
    static final String FILE_NAME = "runtime-spike.log";

    private RuntimeLog() {}

    static File file(Context context) {
        return new File(context.getFilesDir(), FILE_NAME);
    }

    static FileOutputStream open(Context context) throws Exception {
        return new FileOutputStream(file(context), true);
    }

    static void write(FileOutputStream log, String line) {
        if (log == null) return;
        try {
            log.write((timestamp() + " " + line + "\n").getBytes(StandardCharsets.UTF_8));
            log.flush();
        } catch (Exception ignored) {
            // 写不进日志不能影响运行判断：同一行已经在 logcat 里。
        }
    }

    /** 运行期回调按行追加；启动流程的流已经关闭，不能复用。 */
    static void append(Context context, String line) {
        try (FileOutputStream log = open(context)) {
            write(log, line);
        } catch (Exception ignored) {
        }
    }

    static String timestamp() {
        return LogTimestamp.now();
    }

    static String now() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
    }
}

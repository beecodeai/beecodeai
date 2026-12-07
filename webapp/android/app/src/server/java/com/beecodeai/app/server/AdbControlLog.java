package com.beecodeai.app.server;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 设备控制的事件日志：用户导出诊断日志时能看到端口/配对/看护的真实原因。
 *
 * <p>不记录配对码，也不记录原始密钥。超过 1MB 轮转一次，只留一份 .1。
 */
final class AdbControlLog {
    private static final long MAX_BYTES = 1024 * 1024L;

    private final File file;
    private final SimpleDateFormat format =
            new SimpleDateFormat("MM-dd HH:mm:ss.SSS", Locale.US);

    AdbControlLog(File file) {
        this.file = file;
    }

    File file() {
        return file;
    }

    synchronized void write(String message) {
        File parent = file.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs() && !parent.isDirectory()) return;
        rotateIfNeeded();
        String line = format.format(new Date()) + " " + message + "\n";
        try (FileOutputStream output = new FileOutputStream(file, true)) {
            output.write(line.getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {
            // 日志失败不影响设备控制。
        }
    }

    private void rotateIfNeeded() {
        if (!file.isFile() || file.length() < MAX_BYTES) return;
        File old = new File(file.getPath() + ".1");
        if (old.exists() && !old.delete()) return;
        if (!file.renameTo(old)) {
            // 轮转失败就保留原文件，不把日志清空（对照记忆：轮转不清空）。
        }
    }
}

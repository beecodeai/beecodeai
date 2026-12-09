package com.beecodeai.app.server;

import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * 本机服务日志轮转。
 *
 * 高水位 10 MB：文件超过 10 MB 才轮转；轮转保留最近 2 MB。
 * 每天检查一次：服务启动后 60 秒首检，之后每 24 小时。
 *
 * 定时器就是本机服务里的这个常驻线程；服务本身是前台服务并在 onCreate 持有
 * PARTIAL_WAKE_LOCK，所以线程的定时等待不会被系统休眠暂停。服务被系统杀掉重建时，
 * onCreate 会重新起线程，60 秒首检就是兜底。
 *
 * 写入方（Server / 接入器 / PG / Meili / adb）都持有 O_APPEND 文件句柄：
 * - 不能 rename：fd 跟着旧 inode 走，新建的同名文件会一直是空的；
 * - 不能 truncate 到 0：会丢证据；
 * - 所以这里从偏移 0 覆盖写「标记行 + 保留内容」，把期间新追加的行补到末尾，最后才截断。
 *   文件在整个过程中不为空；轮转中途被杀/断电，下次检查会重做，不会丢整份日志。
 */
final class ServiceLogRotation {
    static final long LIMIT_BYTES = 10L * 1024 * 1024;
    static final long KEEP_BYTES = 2L * 1024 * 1024;
    static final long INITIAL_DELAY_MS = 60_000L;
    static final long INTERVAL_MS = 24L * 60 * 60 * 1000;
    private static final String TAG = "BeeLogRotation";
    private static final String RUNTIME_LOG = "runtime-spike.log";
    private static final String[] DATA_LOGS = {
            "server.log", "daemon.log", "pglite.log", "meilisearch.log", "termux.log", "backup.log",
    };
    private static final int ADB_KEEP_FILES = 2;

    interface Logger {
        void warn(String message, Throwable error);
    }

    interface FileTrimmer {
        void trim(File file) throws IOException;
    }

    private final File filesDir;
    private final long initialDelayMs;
    private final long intervalMs;
    private final Logger logger;
    private final FileTrimmer trimmer;
    private Thread worker;

    ServiceLogRotation(File filesDir, long initialDelayMs, long intervalMs,
                       Logger logger, FileTrimmer trimmer) {
        this.filesDir = filesDir;
        this.initialDelayMs = initialDelayMs;
        this.intervalMs = intervalMs;
        this.logger = logger;
        this.trimmer = trimmer;
    }

    /** 生产入口：固定 60 秒首检、24 小时周期、10 MB/2 MB、真实文件操作与日志出口。 */
    static ServiceLogRotation startForService(File filesDir) {
        ServiceLogRotation rotation = new ServiceLogRotation(
                filesDir, INITIAL_DELAY_MS, INTERVAL_MS,
                (message, error) -> logFailure(filesDir, message, error),
                file -> trim(file, LIMIT_BYTES, KEEP_BYTES));
        rotation.start();
        return rotation;
    }

    synchronized void start() {
        if (worker != null) return;
        Thread thread = new Thread(() -> runLoop(initialDelayMs, intervalMs,
                () -> rotateAll(filesDir, logger, trimmer), logger), "bee-log-rotation");
        thread.setDaemon(true);
        worker = thread;
        thread.start();
    }

    synchronized void stop() {
        Thread thread = worker;
        worker = null;
        if (thread != null) thread.interrupt();
    }

    /**
     * 定时循环：先等首检延迟，然后执行任务并等一个周期。
     * 外层 catch 防止单轮异常把整个循环打死；InterruptedException 直接退出。
     */
    static void runLoop(long initialDelayMs, long intervalMs, Runnable task, Logger logger) {
        try {
            Thread.sleep(initialDelayMs);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return;
        }
        while (!Thread.currentThread().isInterrupted()) {
            try {
                task.run();
            } catch (Throwable error) {
                logger.warn("轮转任务异常", error);
            }
            try {
                Thread.sleep(intervalMs);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    /**
     * 一轮：处理启动日志与 data 下的 6 份服务日志，再清理 data/tmp 的旧 adb 日志。
     * 单个文件失败只记录、不影响其他文件；文件不存在直接跳过。
     */
    static void rotateAll(File filesDir, Logger logger, FileTrimmer trimmer) {
        File dataRoot = new File(filesDir, "data");
        List<File> logs = new ArrayList<>();
        logs.add(new File(filesDir, RUNTIME_LOG));
        for (String name : DATA_LOGS) logs.add(new File(dataRoot, name));
        for (File log : logs) {
            if (!log.isFile()) continue;
            try {
                trimmer.trim(log);
            } catch (Throwable error) {
                logger.warn("轮转失败 " + log.getName(), error);
            }
        }
        rotateAdbLogs(new File(dataRoot, "tmp"), logger, trimmer);
    }

    /** adb 每次 server 启动新建一份；按 mtime 只留最新两份，其余删除；保留的两份也走轮转。 */
    static void rotateAdbLogs(File tmpDir, Logger logger, FileTrimmer trimmer) {
        File[] files = tmpDir.listFiles((dir, name) -> name.matches("adb\\.\\d+\\.log"));
        if (files == null || files.length == 0) return;
        Arrays.sort(files, (left, right) -> Long.compare(right.lastModified(), left.lastModified()));
        for (int index = ADB_KEEP_FILES; index < files.length; index++) {
            if (!files[index].delete()) {
                logger.warn("删除旧 adb 日志失败 " + files[index].getName(), null);
            }
        }
        int keep = Math.min(ADB_KEEP_FILES, files.length);
        for (int index = 0; index < keep; index++) {
            try {
                trimmer.trim(files[index]);
            } catch (Throwable error) {
                logger.warn("轮转失败 " + files[index].getName(), error);
            }
        }
    }

    /**
     * 单个文件的高水位/低水位轮转：只在 size > limit 时执行，保留最近 keep 字节。
     *
     * 先读末尾窗口，再从偏移 0 覆盖写入「标记 + 窗口」，然后补读轮转期间新追加的行，
     * 最后才 setLength。文件不会变空；写入方的 O_APPEND fd 不需要重新打开。
     */
    static void trim(File file, long limit, long keep) throws IOException {
        if (!file.isFile()) return;
        long length = file.length();
        if (length <= limit) return;
        if (keep <= 0) throw new IOException("keep must be positive");
        String marker = timestamp() + " ===== 日志超过 " + limitLabel(limit)
                + "，已移除较早内容（原 " + String.format(Locale.US, "%.1f", length / (1024.0 * 1024.0))
                + " MB） =====\n";
        byte[] head = marker.getBytes(StandardCharsets.UTF_8);
        long window = keep - head.length;
        if (window <= 0) throw new IOException("marker longer than keep");
        try (RandomAccessFile raf = new RandomAccessFile(file, "rw")) {
            long start = length - window;
            byte[] tail = new byte[(int) (length - start)];
            raf.seek(start);
            raf.readFully(tail);
            int offset = 0;
            while (offset < tail.length && tail[offset] != '\n') offset++;
            if (offset < tail.length) {
                offset++;
            } else {
                // 整段没有换行（极端长行）：保留全部，避免丢内容。
                offset = 0;
            }
            long written = 0;
            raf.seek(0);
            raf.write(head);
            written += head.length;
            raf.write(tail, offset, tail.length - offset);
            written += tail.length - offset;
            long end = length;
            int rounds = 0;
            while (rounds++ < 64) {
                long current = raf.length();
                if (current <= end) break;
                int deltaLength = (int) (current - end);
                byte[] delta = new byte[deltaLength];
                raf.seek(end);
                raf.readFully(delta);
                raf.seek(written);
                raf.write(delta);
                written += deltaLength;
                end = current;
            }
            raf.setLength(written);
        }
    }

    private static String timestamp() {
        return new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.US).format(new Date());
    }

    private static String limitLabel(long limit) {
        long mb = 1024L * 1024L;
        if (limit % mb == 0) return (limit / mb) + " MB";
        return String.format(Locale.US, "%.1f MB", limit / (double) mb);
    }

    private static void logFailure(File filesDir, String message, Throwable error) {
        if (error == null) {
            Log.w(TAG, message);
        } else {
            Log.w(TAG, message, error);
        }
        String detail = error == null ? "" : ": " + error;
        try (FileOutputStream out = new FileOutputStream(new File(filesDir, RUNTIME_LOG), true)) {
            out.write((timestamp() + " [log] " + message + detail + "\n")
                    .getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
        }
    }
}

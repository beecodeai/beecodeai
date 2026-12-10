package com.beecodeai.app.server;

import android.content.Context;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * 诊断日志的段清单与行读取：有哪些段、每段多大、首尾行对应什么时间。
 *
 * <p>清单是单一真源，列表 / 预览 / 导出三处共用；行读取只碰首行与尾行，不把正文读进内存。
 */
final class DiagnosticsLogSegments {

    /** 诊断日志的一段：本机服务侧的一个日志文件。 */
    static final class LogSegment {
        final String key;
        final String title;
        final File file;

        LogSegment(String key, String title, File file) {
            this.key = key;
            this.title = title;
            this.file = file;
        }
    }

    /** 每段最多取 2MB：头 512KB + 尾 1.5MB，超出部分中间截断。 */
    static final long SEGMENT_CAP_BYTES = 2L * 1024 * 1024;

    /** 本机服务侧的日志清单（客户端日志由 JS 侧产出，不在这里读）。 */
    static java.util.List<LogSegment> logSegments(android.content.Context context) {
        File files = context.getFilesDir();
        File dataRoot = new File(files, "data");
        java.util.List<LogSegment> segments = new java.util.ArrayList<>();
        segments.add(new LogSegment("runtime", "启动日志", new File(files, "runtime-spike.log")));
        segments.add(new LogSegment("server", "Server 日志", new File(dataRoot, "server.log")));
        segments.add(new LogSegment("daemon", "接入器日志", new File(dataRoot, "daemon.log")));
        segments.add(new LogSegment("db", "数据库日志", new File(dataRoot, "pglite.log")));
        segments.add(new LogSegment("meili", "搜索日志", new File(dataRoot, "meilisearch.log")));
        segments.add(new LogSegment("termux", "运行环境日志", new File(dataRoot, "termux.log")));
        segments.add(new LogSegment("adb", "adb 日志", newestAdbLog(new File(dataRoot, "tmp"))));
        segments.add(new LogSegment("adb-control", "设备控制日志", new File(dataRoot, "adb-control.log")));
        segments.add(new LogSegment("backup", "备份日志", new File(dataRoot, "backup.log")));
        return segments;
    }

    /** adb server 每次启动新建一个文件：只导最新那份。 */
    static File newestAdbLog(File dir) {
        File newest = null;
        File[] files = dir.listFiles();
        if (files != null) {
            for (File file : files) {
                if (!file.isFile() || !file.getName().matches("adb\\.\\d+\\.log")) continue;
                if (newest == null || file.lastModified() > newest.lastModified()) newest = file;
            }
        }
        return newest == null ? new File(dir, "adb.log") : newest;
    }

    /**
     * 一段日志的首行 / 尾行时间，转成 ISO（带设备偏移）；解析不出返回 null。
     *
     * 只读首行与尾行：页面要的是范围，不是正文。格式覆盖本次统一的
     * `2026-12-07 00:25:27.448+08:00`、客户端的 `[2026-12-06T16:25:27.448Z]`、PG 的 `... CST`。
     */
    static String[] readSegmentEdges(File file) {
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            return new String[] { edgeToIso(firstLine(raf)), edgeToIso(lastLine(raf)) };
        } catch (Exception ignored) {
            return new String[] { null, null };
        }
    }

    static String edgeToIso(String line) {
        if (line == null) return null;
        java.util.regex.Matcher matcher = java.util.regex.Pattern
                .compile("(\\d{4})-(\\d{2})-(\\d{2})[ T](\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,3}))?")
                .matcher(line);
        if (!matcher.find()) return null;
        String fraction = matcher.group(7) == null ? "000" : (matcher.group(7) + "000").substring(0, 3);
        String base = matcher.group(1) + "-" + matcher.group(2) + "-" + matcher.group(3) + "T"
                + matcher.group(4) + ":" + matcher.group(5) + ":" + matcher.group(6) + "." + fraction;
        java.util.regex.Matcher offset = java.util.regex.Pattern
                .compile("([+-])(\\d{2}):?(\\d{2})")
                .matcher(line.substring(matcher.end()));
        if (offset.find()) return base + offset.group(1) + offset.group(2) + ":" + offset.group(3);
        if (line.contains("Z")) return base + "Z";
        return base + deviceOffset();
    }

    /** 设备当前时区偏移，形如 +08:00。 */
    static String deviceOffset() {
        int minutes = java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60000;
        int abs = Math.abs(minutes);
        return String.format(java.util.Locale.US, "%s%02d:%02d", minutes >= 0 ? "+" : "-", abs / 60, abs % 60);
    }

    static String firstLine(java.io.RandomAccessFile raf) throws IOException {
        int cap = (int) Math.min(raf.length(), 4096);
        if (cap == 0) return null;
        byte[] buffer = new byte[cap];
        raf.seek(0);
        raf.readFully(buffer);
        String text = new String(buffer, StandardCharsets.UTF_8);
        int end = text.indexOf('\n');
        return end >= 0 ? text.substring(0, end) : text;
    }

    static String lastLine(java.io.RandomAccessFile raf) throws IOException {
        long length = raf.length();
        if (length == 0) return null;
        long start = Math.max(0, length - 8192);
        raf.seek(start);
        byte[] buffer = new byte[(int) (length - start)];
        raf.readFully(buffer);
        String text = new String(buffer, StandardCharsets.UTF_8);
        if (start > 0) {
            int newline = text.indexOf('\n');
            text = newline >= 0 ? text.substring(newline + 1) : "";
        }
        String[] lines = text.split("\n", -1);
        for (int index = lines.length - 1; index >= 0; index--) {
            if (!lines[index].isEmpty()) return lines[index];
        }
        return null;
    }

    /** 进页面只取元信息：9 段的长度、是否截断、是否读不到。不搬正文。 */
    static void read(PluginCall call, Context context) {
        JSArray segments = new JSArray();
        for (LogSegment segment : logSegments(context)) {
            boolean exists = segment.file != null && segment.file.isFile();
            long bytes = exists ? segment.file.length() : 0;
            JSObject item = new JSObject();
            item.put("key", segment.key);
            item.put("title", segment.title);
            item.put("missing", !exists);
            item.put("bytes", bytes);
            item.put("truncated", bytes > SEGMENT_CAP_BYTES);
            if (exists && !segment.file.canRead()) {
                item.put("error", "Permission denied");
            } else if (exists) {
                // 页面「时间范围」要覆盖全部 9 段：这里只读首行/尾行，不搬正文。
                String[] edges = readSegmentEdges(segment.file);
                if (edges[0] != null) item.put("oldest", edges[0]);
                if (edges[1] != null) item.put("newest", edges[1]);
            }
            segments.put(item);
        }
        JSObject result = new JSObject();
        result.put("segments", segments);
        call.resolve(result);
    }
}

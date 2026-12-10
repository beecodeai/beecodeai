package com.beecodeai.app.server;

import android.content.Context;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * 诊断日志的读取窗口：预览（最近 50 行）、头尾截断窗口、行边界、客户端日志首尾时间。
 *
 * <p>纯 File 计算，不依赖 Android 组件，可在 JVM 单测里直接跑。
 */
final class DiagnosticsLogWindows {

    static final long SEGMENT_HEAD_BYTES = 512L * 1024;
    /** 行边界最多再找 64KB：单行超过窗口时宁可在行内截断，也不能把整行/整文件读进内存。 */
    static final long LINE_SCAN_BYTES = 64L * 1024;
    /** 预览每段最近 50 行；为了知道「还有没有更早的行」，最多读尾部 256KB。 */
    static final int PREVIEW_LINES = 50;
    static final long PREVIEW_TAIL_BYTES = 256L * 1024;
    /** 客户端日志目录（Capacitor Directory.Data 映射到 filesDir）。 */
    static final String CLIENT_LOG_DIR = "diagnostics";

    /** 一段日志的取用窗口。 */
    static final class LogWindow {
        final String text;
        final long shownBytes;
        final boolean truncated;

        LogWindow(String text, long shownBytes, boolean truncated) {
            this.text = text;
            this.shownBytes = shownBytes;
            this.truncated = truncated;
        }
    }

    /** 预览窗口：最近 50 行；omitted 表示还有更早的行。 */
    static final class PreviewWindow {
        final String text;
        final long shownBytes;
        final boolean omitted;

        PreviewWindow(String text, long shownBytes, boolean omitted) {
            this.text = text;
            this.shownBytes = shownBytes;
            this.omitted = omitted;
        }
    }

    static String readEdgeTimestamp(File file, boolean first) {
        if (!file.isFile() || !file.canRead()) return null;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            String line = first ? DiagnosticsLogSegments.firstLine(raf) : DiagnosticsLogSegments.lastLine(raf);
            if (line == null) return null;
            int open = line.indexOf('[');
            int close = open >= 0 ? line.indexOf(']', open + 1) : -1;
            return open >= 0 && close > open ? line.substring(open + 1, close) : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    static PreviewWindow readPreviewWindow(File file) throws IOException {
        long length = file.length();
        if (length == 0) return new PreviewWindow("", 0, false);
        long start = Math.max(0, length - PREVIEW_TAIL_BYTES);
        byte[] buffer;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            raf.seek(start);
            buffer = new byte[(int) (length - start)];
            raf.readFully(buffer);
        }
        String text = new String(buffer, StandardCharsets.UTF_8);
        boolean omitted = start > 0;
        if (start > 0) {
            int newline = text.indexOf('\n');
            text = newline >= 0 ? text.substring(newline + 1) : "";
        }
        String[] lines = text.split("\n", -1);
        int count = lines.length;
        if (count > 0 && lines[count - 1].isEmpty()) count--;
        if (count > PREVIEW_LINES) omitted = true;
        int from = Math.max(0, count - PREVIEW_LINES);
        StringBuilder shown = new StringBuilder();
        for (int index = from; index < count; index++) {
            shown.append(lines[index]).append('\n');
        }
        String value = shown.toString();
        return new PreviewWindow(value, value.getBytes(StandardCharsets.UTF_8).length, omitted);
    }

    static LogWindow readWindow(File file) throws IOException {
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            long length = raf.length();
            if (length <= DiagnosticsLogSegments.SEGMENT_CAP_BYTES) {
                byte[] all = new byte[(int) length];
                raf.readFully(all);
                return new LogWindow(new String(all, StandardCharsets.UTF_8), length, false);
            }
            long headEnd = headEnd(raf, SEGMENT_HEAD_BYTES, length);
            byte[] head = new byte[(int) headEnd];
            raf.seek(0);
            raf.readFully(head);
            long tailStart = tailStart(raf, length - (DiagnosticsLogSegments.SEGMENT_CAP_BYTES - SEGMENT_HEAD_BYTES), length);
            raf.seek(tailStart);
            byte[] tail = new byte[(int) (length - tailStart)];
            raf.readFully(tail);
            long dropped = Math.max(0, tailStart - headEnd);
            String marker = "\n…（中间已截断 " + (dropped / 1024) + " KB）…\n";
            String text = new String(head, StandardCharsets.UTF_8) + marker
                    + new String(tail, StandardCharsets.UTF_8);
            return new LogWindow(text, headEnd + tail.length, true);
        }
    }

    /** 头部窗口按行边界结束：最多再往后读一行。 */
    private static long headEnd(java.io.RandomAccessFile raf, long cap, long length) throws IOException {
        long end = Math.min(cap, length);
        long limit = Math.min(length, end + LINE_SCAN_BYTES);
        raf.seek(end);
        while (end < limit) {
            int next = raf.read();
            if (next == -1) break;
            end += 1;
            if (next == '\n') break;
        }
        return end;
    }

    /** 尾部窗口按行边界开始：跳到下一个换行之后，避免从行中间开始。 */
    private static long tailStart(java.io.RandomAccessFile raf, long start, long length) throws IOException {
        if (start <= 0) return 0;
        long limit = Math.min(length, start + LINE_SCAN_BYTES);
        raf.seek(start);
        while (start < limit) {
            int next = raf.read();
            if (next == -1) break;
            start += 1;
            if (next == '\n') break;
        }
        return start;
    }

    static String describeError(Throwable error) {
        String message = error.getMessage();
        return message == null || message.isEmpty() ? error.getClass().getSimpleName() : message;
    }

    /** 预览：9 段，每段最近 50 行。读不到的段带 error，页面照常显示其余段。 */
    static void preview(PluginCall call, Context context) {
        JSArray segments = new JSArray();
        for (DiagnosticsLogSegments.LogSegment segment : DiagnosticsLogSegments.logSegments(context)) {
            boolean exists = segment.file != null && segment.file.isFile();
            JSObject item = new JSObject();
            item.put("key", segment.key);
            item.put("title", segment.title);
            item.put("missing", !exists);
            item.put("bytes", exists ? segment.file.length() : 0);
            item.put("truncated", exists && segment.file.length() > DiagnosticsLogSegments.SEGMENT_CAP_BYTES);
            if (!exists) {
                item.put("shownBytes", 0);
                item.put("omitted", false);
                item.put("text", "");
            } else {
                try {
                    DiagnosticsLogWindows.PreviewWindow window = readPreviewWindow(segment.file);
                    item.put("shownBytes", window.shownBytes);
                    item.put("omitted", window.omitted);
                    item.put("text", window.text);
                } catch (Exception error) {
                    item.put("error", describeError(error));
                    item.put("shownBytes", 0);
                    item.put("omitted", false);
                    item.put("text", "");
                }
            }
            segments.put(item);
        }
        JSObject result = new JSObject();
        result.put("segments", segments);
        call.resolve(result);
    }

    /** 客户端日志的首/尾时间：文件名由 JS 按自己的轮转规则选出，原生只读首行 / 尾行。 */
    static void edgeLines(PluginCall call, String[] names, Context context) {
        String oldest = null;
        String newest = null;
        try {
            if (names != null && names.length > 0) {
                File dir = new File(context.getFilesDir(), CLIENT_LOG_DIR);
                oldest = readEdgeTimestamp(new File(dir, new File(names[0]).getName()), true);
                newest = readEdgeTimestamp(new File(dir, new File(names[names.length - 1]).getName()), false);
            }
        } catch (Exception ignored) {
            // 文件名参数异常时按没有时间范围返回，不影响页面。
        }
        JSObject result = new JSObject();
        result.put("oldest", oldest == null ? JSONObject.NULL : oldest);
        result.put("newest", newest == null ? JSONObject.NULL : newest);
        call.resolve(result);
    }
}

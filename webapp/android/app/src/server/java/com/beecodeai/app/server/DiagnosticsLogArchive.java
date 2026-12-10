package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * 诊断日志导出：把客户端段与本机 9 段打成 zip 存进系统「下载」。
 *
 * <p>一次要带 10 份文件，逐个下载不现实，zip 是唯一能一次交付的形态；大文件不进内存，
 * 每段按窗口读、写完再从缓存文件流进 MediaStore。没有日志或单段读不到也照常导出。
 */
final class DiagnosticsLogArchive {

    private static void writeArchive(File target, String clientText, long clientBytes, long clientShownBytes,
            boolean clientTruncated, String clientError, java.util.List<DiagnosticsLogSegments.LogSegment> segments)
            throws IOException {
        java.util.List<String> states = new java.util.ArrayList<>();
        for (DiagnosticsLogSegments.LogSegment segment : segments) {
            if (segment.file == null || !segment.file.isFile()) {
                states.add("缺失");
            } else if (!segment.file.canRead()) {
                states.add("读取失败：Permission denied");
            } else {
                try {
                    DiagnosticsLogWindows.LogWindow window = DiagnosticsLogWindows.readWindow(segment.file);
                    states.add(window.truncated
                            ? "原始 " + segment.file.length() + " 字节，导出 " + window.shownBytes + " 字节（已截断）"
                            : "原始 " + segment.file.length() + " 字节");
                } catch (Exception error) {
                    states.add("读取失败：" + DiagnosticsLogWindows.describeError(error));
                }
            }
        }
        try (java.util.zip.ZipOutputStream zip = new java.util.zip.ZipOutputStream(
                new java.io.BufferedOutputStream(new FileOutputStream(target)))) {
            zip.putNextEntry(new java.util.zip.ZipEntry("README.txt"));
            zip.write(buildReadme(clientBytes, clientShownBytes, clientTruncated, clientError,
                    states, segments).getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
            zip.putNextEntry(new java.util.zip.ZipEntry("01-client.log"));
            zip.write(clientText.getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
            int index = 2;
            for (int position = 0; position < segments.size(); position++) {
                DiagnosticsLogSegments.LogSegment segment = segments.get(position);
                String name = String.format(java.util.Locale.US, "%02d-%s.log", index++, segment.key);
                zip.putNextEntry(new java.util.zip.ZipEntry(name));
                if (segment.file == null || !segment.file.isFile()) {
                    zip.write("（没有这个文件）\n".getBytes(StandardCharsets.UTF_8));
                } else if (!segment.file.canRead()) {
                    zip.write("（读取失败：Permission denied）\n".getBytes(StandardCharsets.UTF_8));
                } else {
                    try {
                        zip.write(DiagnosticsLogWindows.readWindow(segment.file).text.getBytes(StandardCharsets.UTF_8));
                    } catch (Exception error) {
                        zip.write(("（读取失败：" + DiagnosticsLogWindows.describeError(error) + "）\n")
                                .getBytes(StandardCharsets.UTF_8));
                    }
                }
                zip.closeEntry();
            }
        }
    }

    /** 每段时间格式：各写入方格式不同，README 里逐段写清，跨日志对齐才不用猜。 */
    private static String timeFormatFor(String key) {
        switch (key) {
            case "pg":
                return "本地时间（PostgreSQL 输出 CST，无显式偏移）";
            case "meili":
                return "UTC";
            case "adb":
            case "adb-control":
                return "本地时间，带月日与毫秒，无年份";
            case "runtime":
            case "server":
            case "daemon":
            case "termux":
            case "backup":
                return "本地时间 + 毫秒 + 时区偏移（如 2026-12-07 00:25:27.448+08:00）";
            default:
                return "未知";
        }
    }

    /** 说明文件：让拿到 zip 的人不用问就知道每段是什么、截断多少、时区是什么。 */
    private static String buildReadme(long clientBytes, long clientShownBytes, boolean clientTruncated,
            String clientError, java.util.List<String> states, java.util.List<DiagnosticsLogSegments.LogSegment> segments) {
        StringBuilder text = new StringBuilder();
        text.append("BeeCodeAI 诊断日志\n\n");
        text.append("生成时间：").append(LogTimestamp.now()).append("\n");
        text.append("构建：").append(com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID).append("\n\n");
        text.append("每段最多取 2MB：头 512KB + 尾 1.5MB，超出部分中间截断。\n");
        text.append("时间格式：[本地时间 毫秒 时区偏移]，如 2026-12-06 20:22:24.123+08:00；\n");
        text.append("客户端日志是 ISO UTC；PostgreSQL 用本地时区、Meilisearch 用 UTC、adb 用本地时间带日期，\n");
        text.append("跨日志对齐时按各自时区换算。\n\n");
        text.append("01-client.log  客户端日志  原始 ").append(clientBytes)
                .append(" 字节，导出 ").append(clientShownBytes).append(" 字节（含文件头）")
                .append(clientTruncated ? "（已截断）" : "")
                .append(clientError == null || clientError.isEmpty() ? "" : "；读取失败：" + clientError)
                .append("\n");
        for (int position = 0; position < segments.size(); position++) {
            DiagnosticsLogSegments.LogSegment segment = segments.get(position);
            text.append(String.format(java.util.Locale.US, "%02d-%s.log  %s  %s  %s  时间格式：%s\n",
                    position + 2, segment.key, segment.title,
                    segment.file == null ? "-" : segment.file.getName(), states.get(position),
                    timeFormatFor(segment.key)));
        }
        return text.toString();
    }

    /** 导出诊断日志：客户端段由 JS 传入，本机服务 9 段在这里读，打成 zip 存进系统「下载」。 */
    static void export(PluginCall call, Context context, String clientText, long clientBytes,
            long clientShownBytes, boolean clientTruncated, String clientError) {
        java.util.List<DiagnosticsLogSegments.LogSegment> segments = DiagnosticsLogSegments.logSegments(context);
        String stamp = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US)
                .format(new java.util.Date());
        String filename = "diagnostics-" + com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID + "-" + stamp + ".zip";
        File zipFile = new File(context.getCacheDir(), filename);
        try {
            writeArchive(zipFile, clientText, clientBytes, clientShownBytes, clientTruncated,
                    clientError, segments);
            com.beecodeai.app.DownloadsSaver.Saved saved = com.beecodeai.app.DownloadsSaver
                    .saveFile(context, filename, "application/zip", zipFile);
            JSObject result = new JSObject();
            result.put("status", "saved");
            result.put("uri", saved.uri);
            result.put("filename", saved.filename);
            result.put("bytes", zipFile.length());
            result.put("format", "zip");
            call.resolve(result);
        } catch (Exception error) {
            call.reject("导出日志失败：" + DiagnosticsLogWindows.describeError(error), "ExportLogArchiveFailed");
        } finally {
            if (zipFile.exists() && !zipFile.delete()) {
                Log.w(LocalRuntimePlugin.TAG, "log archive cache not deleted");
            }
        }
    }
}

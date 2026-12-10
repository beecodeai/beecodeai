package com.beecodeai.app.server;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 手机服务端版的控制面桥：WebView 里的「本机」页通过它读取/操作本机服务端与接入器。
 *
 * <p>它自己<b>不再是</b>本机状态的持有者：监护服务声明在 {@code :supervisor} 进程后，服务状态、
 * 接入器状态、adb/查看器状态都只存在于那个进程。这里的读与写统一经 {@link RuntimeIpc} 转到
 * {@code :supervisor}，本进程只保留「必须发生在 UI 进程」的动作：
 * 权限申请、系统设置跳转、{@code notifyListeners}、日志文件读取与导出。
 *
 * <p>参数只在宿主校验（{@link RuntimeContract}），这里只做 Capacitor 参数到 JSON 的适配，
 * 不重复校验、不解释结果。
 */
@CapacitorPlugin(
        name = "LocalRuntime",
        permissions = {
            @Permission(
                    alias = "storage",
                    strings = {
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE
                    })
        })
public class LocalRuntimePlugin extends Plugin {
    private static final String TAG = "BeeLocalRuntime";
    private static final String PLATFORM_HUAWEI = "huawei";
    private static final String HUAWEI_MANAGER_PACKAGE = "com.huawei.systemmanager";
    private static final String HUAWEI_MANAGER_ACTION = "huawei.intent.action.PHONE_MANAGER";

    /** 到 {@code :supervisor} 的命令通道；本进程不持有任何服务状态。 */
    private RuntimeIpc ipc;
    /**
     * 插件方法在 UI 主线程被调用；IPC 等待不能占主线程，否则 refresh/connect 这类长命令
     * 会把 WebView 冻住，后面的停止命令也发不出去。每条命令一个短命 worker。
     */
    private final ExecutorService workers = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "BeeLocalRuntimeCall");
        thread.setDaemon(true);
        return thread;
    });

    @Override
    public void load() {
        ipc = new RuntimeIpc(getContext());
        ipc.setListener((name, payload) -> {
            if (getActivity() == null) return;
            JSObject status = new JSObject();
            java.util.Iterator<String> names = payload.keys();
            while (names.hasNext()) {
                String key = names.next();
                // 显式 null 要保留成 null：put(key, null) 会删键，页面就看不出「字段存在且为空」。
                status.put(key, payload.isNull(key) ? JSONObject.NULL : payload.opt(key));
            }
            if (!payload.has("progress")) status.put("progress", new JSObject());
            getActivity().runOnUiThread(() -> notifyListeners(name, status));
        });
        ipc.bind();
    }

    @Override
    protected void handleOnDestroy() {
        workers.shutdownNow();
        ipc.setListener(null);
        ipc.unbind();
        super.handleOnDestroy();
    }

    /** 把宿主返回的 JSON 解成页面要的对象；数值/布尔原样透传。 */
    private void resolve(PluginCall call, JSONObject result) {
        JSObject out = new JSObject();
        java.util.Iterator<String> names = result.keys();
        while (names.hasNext()) {
            String key = names.next();
            // 显式 null 要保留成 null：put(key, null) 会删键，页面就看不出「字段存在且为空」。
            out.put(key, result.isNull(key) ? JSONObject.NULL : result.opt(key));
        }
        call.resolve(out);
    }

    /**
     * 转一条命令到 {@code :supervisor}。失败按宿主的 code/message 回给页面：
     * 「服务未运行」这类失败要能被页面区分，不能都压成一句通用错误。
     */
    private void forward(PluginCall call, String method, JSONObject params) {
        workers.execute(() -> {
            try {
                resolve(call, ipc.call(method, params));
            } catch (RuntimeContract.IpcException error) {
                // 命令失败要能在日志里定位是哪一条，但不按秒刷屏：「启动中」时页面会轮询状态。
                Log.w(TAG, "command " + method + " failed: " + error.code + " " + error.getMessage());
                call.reject(error.getMessage(), error.code);
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "操作失败" : error.getMessage(), "Failed");
            }
        });
    }

    private static JSONObject params() {
        return new JSONObject();
    }

    @PluginMethod
    public void getRuntimeStatus(PluginCall call) {
        forward(call, RuntimeCommands.GET_RUNTIME_STATUS, params());
    }

    @PluginMethod
    public void startRuntime(PluginCall call) {
        forward(call, RuntimeCommands.START_RUNTIME, params());
    }

    @PluginMethod
    public void stopRuntime(PluginCall call) {
        // 停止顺序在监护人进程里完成：先回复，再停接入器/PG/Server 并撤通知。
        // 服务可能在回复送达前退出：这种情况说明「已经停了」，按成功返回。
        workers.execute(() -> {
            try {
                resolve(call, ipc.call(RuntimeCommands.STOP_RUNTIME, params()));
            } catch (RuntimeContract.IpcException error) {
                if (RuntimeContract.SERVICE_UNAVAILABLE.equals(error.code)) {
                    call.resolve(new JSObject());
                    return;
                }
                Log.w(TAG, "command stopRuntime failed: " + error.code + " " + error.getMessage());
                call.reject(error.getMessage(), error.code);
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "操作失败" : error.getMessage(), "Failed");
            }
        });
    }

    @PluginMethod
    public void getViewerStatus(PluginCall call) {
        forward(call, ViewerCommands.GET_VIEWER_STATUS, params());
    }

    @PluginMethod
    public void startViewer(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("source", call.getString("source"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, ViewerCommands.START_VIEWER, payload);
    }

    @PluginMethod
    public void stopViewer(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("source", call.getString("source"));
        } catch (Exception ignored) {
            // 同上。
        }
        forward(call, ViewerCommands.STOP_VIEWER, payload);
    }

    @PluginMethod
    public void setPhantomGuard(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("enabled", call.getBoolean("enabled"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, DeviceCommands.SET_PHANTOM_GUARD, payload);
    }

    @PluginMethod
    public void refreshAdb(PluginCall call) {
        forward(call, DeviceCommands.REFRESH_ADB, params());
    }

    @PluginMethod
    public void enableAdb(PluginCall call) {
        forward(call, DeviceCommands.ENABLE_ADB, params());
    }

    @PluginMethod
    public void disableAdb(PluginCall call) {
        forward(call, DeviceCommands.DISABLE_ADB, params());
    }

    @PluginMethod
    public void pairAdb(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("code", call.getString("code"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, DeviceCommands.PAIR_ADB, payload);
    }

    @PluginMethod
    public void connectDaemon(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("code", call.getString("code"));
            payload.put("host", call.getString("host"));
        } catch (Exception ignored) {
            // 字符串不会序列化失败。
        }
        forward(call, DaemonCommands.CONNECT_DAEMON, payload);
    }

    @PluginMethod
    public void refreshDaemonInfo(PluginCall call) {
        forward(call, DaemonCommands.REFRESH_DAEMON_INFO, params());
    }

    @PluginMethod
    public void startDaemon(PluginCall call) {
        forward(call, DaemonCommands.START_DAEMON, params());
    }

    @PluginMethod
    public void stopDaemon(PluginCall call) {
        forward(call, DaemonCommands.STOP_DAEMON, params());
    }

    @PluginMethod
    public void uninstallDaemon(PluginCall call) {
        forward(call, DaemonCommands.UNINSTALL_DAEMON, params());
    }

    /**
     * 一键导出加密备份。
     *
     * <p>写入公共下载目录在 Android 8/9 需要存储权限：先在停服务之前申请，
     * 拒绝就直接回错误，服务保持运行。
     */
    @PluginMethod
    public void exportBackup(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "backupStoragePermission");
            return;
        }
        startBackup(call);
    }

    @PermissionCallback
    private void backupStoragePermission(PluginCall call) {
        if (getPermissionState("storage") != PermissionState.GRANTED) {
            call.reject("没有存储权限，无法保存备份。请允许「存储」权限后重试。",
                    "BACKUP_PERMISSION_DENIED");
            return;
        }
        startBackup(call);
    }

    private void startBackup(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("password", call.getString("password"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, BackupCommands.EXPORT_BACKUP, payload);
    }

    @PluginMethod
    public void getBackupStatus(PluginCall call) {
        forward(call, BackupCommands.GET_BACKUP_STATUS, params());
    }

    @PluginMethod
    public void cancelBackup(PluginCall call) {
        forward(call, BackupCommands.CANCEL_BACKUP, params());
    }

    /**
     * 打开系统「开发者选项」。
     *
     * <p>直接 startActivity：这个页面是本进程能自行打开的，不需要 adb 通道；
     * 走 {@link AdbController} 会在这个进程里再建一个单例，和服务进程抢同一个无线调试端口。
     */
    @PluginMethod
    public void openDeveloperSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception error) {
            Log.w(TAG, "open developer settings failed", error);
            call.reject("打不开开发者选项，请手动到系统设置里打开。", "OpenSettingsFailed");
        }
    }

    /**
     * 共享存储的授权状态：granted = 读写都已授予；prompt = 还能再弹授权框；
     * denied = 系统不再弹框（拒绝过两次或选择不再询问），只能去系统设置。
     */
    private String storageState() {
        PermissionState state = getPermissionState("storage");
        if (state == PermissionState.GRANTED) return "granted";
        if (state == PermissionState.DENIED) return "denied";
        return "prompt";
    }

    /**
     * 申请共享存储权限（读 + 写）。主机版 target 28，一次弹窗同时拿到读写；
     * 返回时系统弹窗已经关闭，页面重读 getStatus 拿结果，这里不猜。
     */
    @PluginMethod
    public void requestFileAccess(PluginCall call) {
        requestPermissionForAlias("storage", call, "storagePermissionResult");
    }

    @PermissionCallback
    private void storagePermissionResult(PluginCall call) {
        call.resolve();
    }

    /** 打开本应用的电池优化设置页；MIUI 落在「电量详情 → 省电策略」。 */
    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        String pkg = getContext().getPackageName();
        Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + pkg));
        // 个别 ROM 移除了按包名的页面；不兜底会 ActivityNotFoundException 崩溃。
        if (intent.resolveActivity(getContext().getPackageManager()) == null) {
            intent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
        }
        getContext().startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        call.resolve();
    }

    /**
     * 开机自启开关：只写用户偏好，不在这次调用里启停服务。
     * 失败必须显式回错误，不能静默保存失败让开关看起来生效。
     */
    @PluginMethod
    public void setAutoStart(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("缺少 enabled 参数", "InvalidParams");
            return;
        }
        if (!AutoStart.setEnabled(getContext(), enabled)) {
            call.reject("开机自启设置没有保存成功，请重试。", "SaveFailed");
            return;
        }
        call.resolve();
    }

    /** 系统「自启动」引导的平台：华为且手机管家首页可解析才算 huawei，其余 default。 */
    private String autoStartPlatform() {
        if ("HUAWEI".equalsIgnoreCase(Build.MANUFACTURER)) {
            Intent intent = huaweiManagerIntent();
            if (intent.resolveActivity(getContext().getPackageManager()) != null) {
                return PLATFORM_HUAWEI;
            }
        }
        return "default";
    }

    private Intent huaweiManagerIntent() {
        return new Intent(HUAWEI_MANAGER_ACTION)
                .setPackage(HUAWEI_MANAGER_PACKAGE)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    private Intent appInfoIntent() {
        return new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + getContext().getPackageName()))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    /**
     * 打开系统「自启动」设置：华为落到手机管家首页（应用启动管理入口），其他落到应用信息页。
     * 没有参数，平台由原生自己判断；华为入口打不开时退回应用信息页，不把用户停在打不开的页面。
     */
    @PluginMethod
    public void openAutoStartSettings(PluginCall call) {
        if (PLATFORM_HUAWEI.equals(autoStartPlatform())) {
            try {
                getContext().startActivity(huaweiManagerIntent());
                call.resolve();
                return;
            } catch (ActivityNotFoundException | SecurityException error) {
                Log.w(TAG, "open huawei phone manager failed", error);
            }
        }
        try {
            getContext().startActivity(appInfoIntent());
            call.resolve();
        } catch (Exception error) {
            Log.w(TAG, "open app info failed", error);
            call.reject("打不开系统设置，请手动到系统设置里允许本应用自启动。", "OpenSettingsFailed");
        }
    }

    /** 权限被永久拒绝时，只能去系统设置里打开；这里打开本应用详情页。 */
    @PluginMethod
    public void openAppSettings(PluginCall call) {
        getContext().startActivity(appInfoIntent());
        call.resolve();
    }
    /** 诊断日志的一段：本机服务侧的一个日志文件。 */
    private static final class LogSegment {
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
    private static final long SEGMENT_CAP_BYTES = 2L * 1024 * 1024;
    private static final long SEGMENT_HEAD_BYTES = 512L * 1024;
    /** 行边界最多再找 64KB：单行超过窗口时宁可在行内截断，也不能把整行/整文件读进内存。 */
    private static final long LINE_SCAN_BYTES = 64L * 1024;
    /** 预览每段最近 50 行；为了知道「还有没有更早的行」，最多读尾部 256KB。 */
    private static final int PREVIEW_LINES = 50;
    private static final long PREVIEW_TAIL_BYTES = 256L * 1024;
    /** 客户端日志目录（Capacitor Directory.Data 映射到 filesDir）。 */
    private static final String CLIENT_LOG_DIR = "diagnostics";

    /** 本机服务侧的日志清单（客户端日志由 JS 侧产出，不在这里读）。 */
    private static java.util.List<LogSegment> logSegments(android.content.Context context) {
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
    private static File newestAdbLog(File dir) {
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

    /** 一段日志的取用窗口。 */
    private static final class LogWindow {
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
    private static final class PreviewWindow {
        final String text;
        final long shownBytes;
        final boolean omitted;

        PreviewWindow(String text, long shownBytes, boolean omitted) {
            this.text = text;
            this.shownBytes = shownBytes;
            this.omitted = omitted;
        }
    }

    /**
     * 进页面只取元信息：9 段的长度、是否截断、是否读不到。不搬正文。
     */
    @PluginMethod
    public void readLogs(PluginCall call) {
        workers.execute(() -> readLogsNow(call));
    }
    private void readLogsNow(PluginCall call) {
        JSArray segments = new JSArray();
        for (LogSegment segment : logSegments(getContext())) {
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

    /**
     * 一段日志的首行 / 尾行时间，转成 ISO（带设备偏移）；解析不出返回 null。
     *
     * 只读首行与尾行：页面要的是范围，不是正文。格式覆盖本次统一的
     * `2026-12-07 00:25:27.448+08:00`、客户端的 `[2026-12-06T16:25:27.448Z]`、PG 的 `... CST`。
     */
    private static String[] readSegmentEdges(File file) {
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            return new String[] { edgeToIso(firstLine(raf)), edgeToIso(lastLine(raf)) };
        } catch (Exception ignored) {
            return new String[] { null, null };
        }
    }

    private static String edgeToIso(String line) {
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
    private static String deviceOffset() {
        int minutes = java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60000;
        int abs = Math.abs(minutes);
        return String.format(java.util.Locale.US, "%s%02d:%02d", minutes >= 0 ? "+" : "-", abs / 60, abs % 60);
    }

    /**
     * 预览：9 段，每段最近 50 行。读不到的段带 error，页面照常显示其余段。
     */
    @PluginMethod
    public void readLogPreview(PluginCall call) {
        workers.execute(() -> readLogPreviewNow(call));
    }
    private void readLogPreviewNow(PluginCall call) {
        JSArray segments = new JSArray();
        for (LogSegment segment : logSegments(getContext())) {
            boolean exists = segment.file != null && segment.file.isFile();
            JSObject item = new JSObject();
            item.put("key", segment.key);
            item.put("title", segment.title);
            item.put("missing", !exists);
            item.put("bytes", exists ? segment.file.length() : 0);
            item.put("truncated", exists && segment.file.length() > SEGMENT_CAP_BYTES);
            if (!exists) {
                item.put("shownBytes", 0);
                item.put("omitted", false);
                item.put("text", "");
            } else {
                try {
                    PreviewWindow window = readPreviewWindow(segment.file);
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

    /**
     * 客户端日志的首/尾时间：文件名由 JS 按自己的轮转规则选出，原生只读首行 / 尾行。
     */
    @PluginMethod
    public void readLogEdgeLines(PluginCall call) {
        JSArray files = call.getArray("files");
        String[] names = null;
        try {
            if (files != null && files.length() > 0) {
                names = new String[files.length()];
                for (int i = 0; i < files.length(); i++) {
                    names[i] = files.getString(i);
                }
            }
        } catch (Exception ignored) {
            // 文件名参数异常时按没有时间范围返回，不影响页面。
        }
        final String[] selected = names;
        workers.execute(() -> readLogEdgeLinesNow(call, selected));
    }
    private void readLogEdgeLinesNow(PluginCall call, String[] names) {
        String oldest = null;
        String newest = null;
        try {
            if (names != null && names.length > 0) {
                File dir = new File(getContext().getFilesDir(), CLIENT_LOG_DIR);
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

    private static String readEdgeTimestamp(File file, boolean first) {
        if (!file.isFile() || !file.canRead()) return null;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            String line = first ? firstLine(raf) : lastLine(raf);
            if (line == null) return null;
            int open = line.indexOf('[');
            int close = open >= 0 ? line.indexOf(']', open + 1) : -1;
            return open >= 0 && close > open ? line.substring(open + 1, close) : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String firstLine(java.io.RandomAccessFile raf) throws IOException {
        int cap = (int) Math.min(raf.length(), 4096);
        if (cap == 0) return null;
        byte[] buffer = new byte[cap];
        raf.seek(0);
        raf.readFully(buffer);
        String text = new String(buffer, StandardCharsets.UTF_8);
        int end = text.indexOf('\n');
        return end >= 0 ? text.substring(0, end) : text;
    }

    private static String lastLine(java.io.RandomAccessFile raf) throws IOException {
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

    private static PreviewWindow readPreviewWindow(File file) throws IOException {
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

    private static LogWindow readWindow(File file) throws IOException {
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            long length = raf.length();
            if (length <= SEGMENT_CAP_BYTES) {
                byte[] all = new byte[(int) length];
                raf.readFully(all);
                return new LogWindow(new String(all, StandardCharsets.UTF_8), length, false);
            }
            long headEnd = headEnd(raf, SEGMENT_HEAD_BYTES, length);
            byte[] head = new byte[(int) headEnd];
            raf.seek(0);
            raf.readFully(head);
            long tailStart = tailStart(raf, length - (SEGMENT_CAP_BYTES - SEGMENT_HEAD_BYTES), length);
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

    private static String describeError(Throwable error) {
        String message = error.getMessage();
        return message == null || message.isEmpty() ? error.getClass().getSimpleName() : message;
    }

    /**
     * 导出诊断日志：客户端段由 JS 传入，本机服务 9 段在这里读，打成 zip 存进系统「下载」。
     *
     * 为什么打 zip：一次要带 10 份文件，逐个下载不现实；zip 是唯一能一次交付的形态。
     * 大文件不进内存：每段写 zip 时按窗口读，写完再从缓存文件流进 MediaStore。
     * 没有日志 / 单段读不到也照常导出：每段保留 entry 与 README，错误写进内容。
     */
    @PluginMethod
    public void exportLogArchive(PluginCall call) {
        // 参数适配留在主线程；压缩/写公共下载目录是秒级 IO，进 worker。
        String clientText = call.getString("clientText", "");
        // JS 过桥的数字是 Double，getLong 会拿不到；按 double 读再转 long。
        Double clientBytesValue = call.getDouble("clientBytes");
        long clientBytes = clientBytesValue == null ? 0L : clientBytesValue.longValue();
        Double clientShownValue = call.getDouble("clientShownBytes");
        long clientShownBytes = clientShownValue == null
                ? clientText.getBytes(StandardCharsets.UTF_8).length
                : clientShownValue.longValue();
        boolean clientTruncated = Boolean.TRUE.equals(call.getBoolean("clientTruncated"));
        String clientError = call.getString("clientError");
        workers.execute(() -> exportLogArchiveNow(
                call, clientText, clientBytes, clientShownBytes, clientTruncated, clientError));
    }
    private void exportLogArchiveNow(PluginCall call, String clientText, long clientBytes,
            long clientShownBytes, boolean clientTruncated, String clientError) {
        java.util.List<LogSegment> segments = logSegments(getContext());
        String stamp = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US)
                .format(new java.util.Date());
        String filename = "diagnostics-" + com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID + "-" + stamp + ".zip";
        File zipFile = new File(getContext().getCacheDir(), filename);
        try {
            writeArchive(zipFile, clientText, clientBytes, clientShownBytes, clientTruncated,
                    clientError, segments);
            com.beecodeai.app.DownloadsSaver.Saved saved = com.beecodeai.app.DownloadsSaver
                    .saveFile(getContext(), filename, "application/zip", zipFile);
            JSObject result = new JSObject();
            result.put("status", "saved");
            result.put("uri", saved.uri);
            result.put("filename", saved.filename);
            result.put("bytes", zipFile.length());
            result.put("format", "zip");
            call.resolve(result);
        } catch (Exception error) {
            call.reject("导出日志失败：" + describeError(error), "ExportLogArchiveFailed");
        } finally {
            if (zipFile.exists() && !zipFile.delete()) {
                Log.w(TAG, "log archive cache not deleted");
            }
        }
    }

    private void writeArchive(File target, String clientText, long clientBytes, long clientShownBytes,
            boolean clientTruncated, String clientError, java.util.List<LogSegment> segments)
            throws IOException {
        java.util.List<String> states = new java.util.ArrayList<>();
        for (LogSegment segment : segments) {
            if (segment.file == null || !segment.file.isFile()) {
                states.add("缺失");
            } else if (!segment.file.canRead()) {
                states.add("读取失败：Permission denied");
            } else {
                try {
                    LogWindow window = readWindow(segment.file);
                    states.add(window.truncated
                            ? "原始 " + segment.file.length() + " 字节，导出 " + window.shownBytes + " 字节（已截断）"
                            : "原始 " + segment.file.length() + " 字节");
                } catch (Exception error) {
                    states.add("读取失败：" + describeError(error));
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
                LogSegment segment = segments.get(position);
                String name = String.format(java.util.Locale.US, "%02d-%s.log", index++, segment.key);
                zip.putNextEntry(new java.util.zip.ZipEntry(name));
                if (segment.file == null || !segment.file.isFile()) {
                    zip.write("（没有这个文件）\n".getBytes(StandardCharsets.UTF_8));
                } else if (!segment.file.canRead()) {
                    zip.write("（读取失败：Permission denied）\n".getBytes(StandardCharsets.UTF_8));
                } else {
                    try {
                        zip.write(readWindow(segment.file).text.getBytes(StandardCharsets.UTF_8));
                    } catch (Exception error) {
                        zip.write(("（读取失败：" + describeError(error) + "）\n")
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
            String clientError, java.util.List<String> states, java.util.List<LogSegment> segments) {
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
            LogSegment segment = segments.get(position);
            text.append(String.format(java.util.Locale.US, "%02d-%s.log  %s  %s  %s  时间格式：%s\n",
                    position + 2, segment.key, segment.title,
                    segment.file == null ? "-" : segment.file.getName(), states.get(position),
                    timeFormatFor(segment.key)));
        }
        return text.toString();
    }
}

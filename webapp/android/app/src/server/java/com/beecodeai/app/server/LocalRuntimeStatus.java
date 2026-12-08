package com.beecodeai.app.server;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 本机页命令在 {@code :server} 进程内的实现。
 *
 * <p>为什么这些逻辑要放在这里、而不是留在插件里：它们读的全是
 * {@link ServerRuntimeService} / {@link AdbController} / {@link ScreenController} 的静态状态，
 * 而这些类在服务声明 {@code android:process=":server"} 之后只存在于这个进程。UI 进程直接读会
 * 拿到各自的默认值（{@code unknown} / null），本机页就会显示假状态——这正是要根治的问题。
 *
 * <p>这里只做「组装数据 / 调原生能力」，不碰 Capacitor 的 {@code PluginCall}：权限申请、
 * 系统设置跳转、{@code notifyListeners} 这些必须发生在 UI 进程，留在 {@link LocalRuntimePlugin}。
 */
final class LocalRuntimeStatus {
    private static final String TAG = "BeeLocalRuntimeStatus";

    /** 刚拉起接入器的宽限期：本地状态还没发布时按「接入中」显示，不误报未接入。 */
    private static final long CONNECT_GRACE_MS = 45_000L;
    /** 画面 RPC 的短超时：页面等不起，超时按不可用 / 空态返回，不留 pending 的调用。 */
    private static final long VIEWER_STATUS_TIMEOUT_MS = 1_500L;
    private static final long VIEWER_CALL_TIMEOUT_MS = 2_000L;
    private static final String SOURCE_SCREEN = "screen";
    private static final String SOURCE_BROWSER = "browser";
    private static final String PLATFORM_HUAWEI = "huawei";
    private static final String PLATFORM_DEFAULT = "default";
    private static final String HUAWEI_MANAGER_PACKAGE = "com.huawei.systemmanager";
    private static final String HUAWEI_MANAGER_ACTION = "huawei.intent.action.PHONE_MANAGER";

    /** 最近一次接入器自读结果：getStatus 只读缓存，网络只在 refreshComputerInfo 里做。 */
    private static volatile String lastComputerName = null;
    private static volatile String lastLink = null;
    private static volatile String lastLinkDetail = null;

    /** 备份进度事件的消费者；插件绑定后注册，把事件转成 notifyListeners。 */
    interface BackupEvents {
        void onBackup(String name, JSONObject payload);
    }

    private static volatile BackupEvents backupEvents;

    private LocalRuntimeStatus() {}

    static void setBackupEvents(BackupEvents events) {
        backupEvents = events;
    }

    /** 本机页整页状态。字段与改造前完全一致，前端不用改。 */
    static JSONObject getStatus(Context context) throws Exception {
        RuntimePorts.load(new File(context.getFilesDir(), "data"));
        JSONObject result = new JSONObject();

        JSONObject server = new JSONObject();
        server.put("state", ServerRuntimeService.state);
        server.put("installed", runtimeInstalled(context));
        server.put("detail", ServerRuntimeService.detail == null ? "" : ServerRuntimeService.detail);
        server.put("loopbackUrl", "http://127.0.0.1:" + RuntimePorts.current().server);
        server.put("port", RuntimePorts.current().server);
        server.put("preferredPort", RuntimePorts.preferred(com.beecodeai.app.BuildConfig.DEPLOYMENT).server);
        server.put("addresses", addresses(context));
        server.put("bootstrapCode", ServerRuntimeService.bootstrapCode);
        server.put("search", ServerRuntimeService.searchDown() ? "degraded" : "ok");
        server.put("database", ServerRuntimeService.databaseState());
        server.put("databaseExitCode", ServerRuntimeService.databaseExitCode());
        result.put("server", server);

        String daemonState = ServerRuntimeService.daemonState;
        int daemonComputerId = ServerRuntimeService.daemonComputerId;
        if (ServerRuntimeService.DAEMON_UNCONFIGURED.equals(daemonState)) {
            int configured = configuredComputerId(context);
            if (configured > 0) {
                daemonState = ServerRuntimeService.DAEMON_STOPPED;
                daemonComputerId = configured;
            }
        }
        JSONObject daemon = new JSONObject();
        daemon.put("state", daemonState);
        daemon.put("detail", ServerRuntimeService.daemonDetail == null ? "" : ServerRuntimeService.daemonDetail);
        daemon.put("computerId", daemonComputerId > 0 ? daemonComputerId : JSONObject.NULL);
        daemon.put("serverUrl", configuredServerUrl(context));
        daemon.put("computerName", lastComputerName);
        daemon.put("link", lastLink);
        daemon.put("linkDetail", lastLinkDetail);
        result.put("daemon", daemon);

        AdbController adb = AdbController.get(context);
        boolean runtimeRunning = ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)
                || ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState);
        if (!runtimeRunning) adb.onRuntimeStopped();
        JSONObject adbStatus = new JSONObject();
        adbStatus.put("available", adb.available());
        adbStatus.put("state", runtimeRunning ? AdbController.state : AdbController.STATE_NOT_READY);
        adbStatus.put("detail", runtimeRunning && adb.detail() != null ? adb.detail() : "");
        adbStatus.put("paired", adb.paired());
        result.put("adb", adbStatus);

        PowerManager power = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        JSONObject battery = new JSONObject();
        battery.put("ignoring", power.isIgnoringBatteryOptimizations(context.getPackageName()));
        JSONObject phantomGuard = new JSONObject();
        phantomGuard.put("enabled", phantomGuardEnabled(context));
        phantomGuard.put("writable", runtimeRunning && "connected".equals(AdbController.state));
        result.put("phantomGuard", phantomGuard);
        result.put("battery", battery);

        JSONObject storage = new JSONObject();
        storage.put("state", storageState(context));
        result.put("storage", storage);

        result.put("mode", HostMode.read(context));
        result.put("autoStart", AutoStart.enabled(context));
        result.put("autoStartPlatform", autoStartPlatform(context));
        result.put("version", com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID);
        return result;
    }

    private static String storageState(Context context) {
        int read = context.checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE);
        int write = context.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE);
        if (read == PackageManager.PERMISSION_GRANTED && write == PackageManager.PERMISSION_GRANTED) {
            return "granted";
        }
        // 主机版 target 28，系统不再弹框时只能去设置；这里与改造前的 PermissionState 口径一致。
        return "prompt";
    }

    private static String autoStartPlatform(Context context) {
        if ("HUAWEI".equalsIgnoreCase(Build.MANUFACTURER)) {
            Intent intent = new Intent(HUAWEI_MANAGER_ACTION)
                    .setPackage(HUAWEI_MANAGER_PACKAGE)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (intent.resolveActivity(context.getPackageManager()) != null) return PLATFORM_HUAWEI;
        }
        return PLATFORM_DEFAULT;
    }

    private static JSONArray addresses(Context context) throws Exception {
        JSONArray result = new JSONArray();
        if (!ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)) return result;
        for (LocalAddresses.Address address :
                LocalAddresses.list(context, RuntimePorts.current().server)) {
            JSONObject item = new JSONObject();
            item.put("url", address.url);
            item.put("type", address.type);
            result.put(item);
        }
        return result;
    }

    private static boolean runtimeInstalled(Context context) {
        File root = RuntimeInstaller.runtimeDir(context);
        return new File(root, ".installed").isFile() && new File(root, "usr/bin/node").isFile();
    }

    private static int configuredComputerId(Context context) {
        JSONObject json = readJson(new File(context.getFilesDir(), "data/daemon/daemon-config.json"));
        return json == null ? -1 : json.optInt("computerId", -1);
    }

    private static String configuredServerUrl(Context context) {
        JSONObject json = readJson(new File(context.getFilesDir(), "data/daemon/daemon-config.json"));
        return json == null ? null : json.optString("serverUrl", null);
    }

    private static JSONObject readJson(File file) {
        if (!file.isFile()) return null;
        try {
            return new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            return null;
        }
    }

    private static boolean phantomGuardEnabled(Context context) {
        try {
            String value = Settings.Global.getString(
                    context.getContentResolver(), AdbController.PHANTOM_GUARD_KEY);
            return "false".equals(value);
        } catch (Exception error) {
            Log.w(TAG, "read phantom guard failed", error);
            return false;
        }
    }

    /** 查看器状态：读不到按空态返回，设备控制仍取第一行的真源。 */
    static JSONObject viewerStatus(Context context) throws Exception {
        // 查看器依赖虚拟屏幕与控制端口：只有真正要看画面时才初始化，绑定命令通道不触发。
        ServerRuntimeService.ensureInfrastructure();
        ScreenController.Snapshot snapshot;
        try {
            snapshot = ScreenController.get().snapshot();
        } catch (Exception error) {
            Log.w(TAG, "read screen status failed", error);
            return unavailableViewerStatus();
        }
        if (snapshot == null) return unavailableViewerStatus();
        JSONObject result = new JSONObject();
        result.put("deviceState", snapshot.deviceState);
        result.put("screenState", snapshot.screenState);
        result.put("browserState", snapshot.browserState);
        return result;
    }

    private static JSONObject unavailableViewerStatus() throws Exception {
        JSONObject result = new JSONObject();
        result.put("deviceState", AdbController.state);
        result.put("screenState", "off");
        result.put("browserState", "unavailable");
        return result;
    }

    static JSONObject setPhantomGuard(Context context, boolean enabled) throws Exception {
        String output = AdbController.get(context).setPhantomGuard(enabled);
        if (output == null) throw new RuntimeIpc.IpcException("PhantomGuardFailed", "无线调试未连接");
        boolean applied = phantomGuardEnabled(context) == enabled;
        if (!applied) throw new RuntimeIpc.IpcException("PhantomGuardFailed", "未能修改，请重试");
        JSONObject result = new JSONObject();
        result.put("enabled", enabled);
        return result;
    }

    static JSONObject startViewer(Context context, String source) throws Exception {
        if (!isViewerSource(source)) throw new RuntimeIpc.IpcException("InvalidSource", "source 必须是 screen 或 browser");
        ServerRuntimeService.ensureInfrastructure();
        String streamUrl;
        try {
            streamUrl = ScreenController.get().startViewer(source);
        } catch (Exception error) {
            Log.w(TAG, "start viewer failed: " + source, error);
            throw new RuntimeIpc.IpcException("ViewerFailed", "读取画面失败，请重试。");
        }
        JSONObject result = new JSONObject();
        result.put("streamUrl", streamUrl == null ? JSONObject.NULL : streamUrl);
        return result;
    }

    static JSONObject stopViewer(Context context, String source) throws Exception {
        if (!isViewerSource(source)) throw new RuntimeIpc.IpcException("InvalidSource", "source 必须是 screen 或 browser");
        try {
            ScreenController.get().stopViewer(source);
        } catch (Exception error) {
            Log.w(TAG, "stop viewer failed: " + source, error);
        }
        return new JSONObject();
    }

    private static boolean isViewerSource(String source) {
        return SOURCE_SCREEN.equals(source) || SOURCE_BROWSER.equals(source);
    }

    static JSONObject connectDaemon(Context context, JSONObject args) throws Exception {
        String raw = args.optString("code", "");
        String code = raw == null ? "" : raw.trim();
        String host = args.optString("host", "daemon");
        DaemonConnection.Config config;
        String name;
        String token;
        try {
            config = DaemonConnection.decode(code);
            DaemonConnection.Prepared prepared = DaemonConnection.prepare(config, code);
            config = prepared.config;
            name = prepared.name;
            token = DaemonConnection.enroll(config);
        } catch (DaemonConnection.Failure failure) {
            throw new RuntimeIpc.IpcException("EnrollFailed", failure.getMessage());
        }
        String error = ServerRuntimeService.connectDaemon(
                context, config.serverUrl, config.computerId, token, !"server".equals(host));
        if (error != null) throw new RuntimeIpc.IpcException("ConnectFailed", error);
        lastComputerName = name;
        lastLink = null;
        lastLinkDetail = null;
        JSONObject result = new JSONObject();
        result.put("computerId", config.computerId);
        if (name != null) result.put("name", name);
        return result;
    }

    static JSONObject refreshComputerInfo(Context context) throws Exception {
        JSONObject config = readJson(new File(context.getFilesDir(), "data/daemon/daemon-config.json"));
        if (config == null) throw new RuntimeIpc.IpcException("NotConfigured", "还没有接入服务器");
        String serverUrl = config.optString("serverUrl", "");
        String token = config.optString("computerToken", "");
        int computerId = config.optInt("computerId", -1);
        String link;
        String detail = null;
        boolean checked = false;
        try {
            DaemonConnection.Response response = DaemonConnection.postJson(
                    serverUrl + "/api/daemon/computer/info", "{}", "Computer " + token);
            if (response.status == 200) {
                checked = true;
                try {
                    JSONObject body = new JSONObject(response.body);
                    String name = body.optString("name", "");
                    if (!name.isEmpty()) lastComputerName = name;
                    link = body.optBoolean("online", false) ? "online" : localLink(context);
                } catch (org.json.JSONException parseError) {
                    link = localLink(context);
                }
            } else {
                checked = true;
                String code = DaemonConnection.codeOf(response.body);
                if ("ComputerDeleted".equals(code)) {
                    link = "deleted";
                } else if ("ComputerTokenInvalid".equals(code) || "ComputerTokenMissing".equals(code)) {
                    link = "credential";
                } else if ("MethodNotFound".equals(code)) {
                    link = "unknown";
                } else {
                    link = localLink(context);
                    detail = "接入没有成功（HTTP " + response.status + "）。";
                }
            }
        } catch (Exception error) {
            link = localLink(context);
        }
        if ("deleted".equals(link)) detail = "这台电脑已在服务器上删除，退出后重新添加接入。";
        else if ("credential".equals(link)) detail = "接入凭证已失效，退出后重新接入。";
        else if ("superseded".equals(link)) detail = "接入器没有接管成功，停止后再启动即可恢复。";
        else if ("blocked".equals(link) && detail == null) detail = "接入器被服务器拒绝，退出后重新接入。";
        lastLink = link;
        lastLinkDetail = detail;
        JSONObject result = new JSONObject();
        result.put("computerId", computerId);
        result.put("name", lastComputerName == null ? "" : lastComputerName);
        result.put("link", link);
        result.put("checked", checked);
        if (detail != null) result.put("detail", detail);
        return result;
    }

    private static String localRegisterState(Context context) {
        if (!ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState)) return null;
        JSONObject state = readJson(new File(context.getFilesDir(), "data/daemon/daemon.runtime.json"));
        if (state == null) return null;
        int port = state.optInt("port", -1);
        if (port <= 0) return null;
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + port + "/api/daemon/status").openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(800);
            connection.setReadTimeout(800);
            if (connection.getResponseCode() != 200) return null;
            StringBuilder body = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) body.append(line);
            }
            JSONObject control = new JSONObject(body.toString()).optJSONObject("computerControl");
            JSONObject register = control == null ? null : control.optJSONObject("register");
            return register == null ? null : register.optString("state", null);
        } catch (Exception error) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String localLink(Context context) {
        String register = localRegisterState(context);
        if ("deleted".equals(register)) return "deleted";
        if ("superseded".equals(register)) return "superseded";
        if ("blocked".equals(register) || "configuration_error".equals(register)) return "blocked";
        long startedAt = ServerRuntimeService.daemonStartedAt;
        if (ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState)
                && startedAt > 0 && System.currentTimeMillis() - startedAt < CONNECT_GRACE_MS)
            return "connecting";
        if ("registered".equals(register) || "registering".equals(register)) return "connecting";
        return "offline";
    }

    static JSONObject refreshAdb(Context context) throws Exception {
        AdbController adb = AdbController.get(context);
        adb.startDiscovery();
        adb.refresh(true);
        return new JSONObject();
    }

    static JSONObject pairAdb(Context context, JSONObject args) throws Exception {
        String code = args.optString("code", null);
        if (code == null || !code.trim().matches("\\d{6}")) {
            throw new RuntimeIpc.IpcException("InvalidPairingCode", "配对码是 6 位数字");
        }
        // 配对要等无线调试握手：阻塞到完成再回复，插件那边的超时兜底仍然生效。
        final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
        AdbController.get(context).pair(code.trim(), done::countDown);
        done.await(10, java.util.concurrent.TimeUnit.SECONDS);
        return new JSONObject();
    }

    static JSONObject backupExport(Context context, JSONObject args, ServerRuntimeIpc.Reply reply) throws Exception {
        try {
            BackupJob.start(context, args.optString("password", null));
        } catch (BackupJob.Failure failure) {
            throw new RuntimeIpc.IpcException(failure.code, failure.getMessage());
        }
        return new JSONObject();
    }

    static JSONObject backupStatus(Context context) throws Exception {
        return toJs(BackupJob.status(context));
    }

    static JSONObject backupCancel(Context context) throws Exception {
        BackupJob.cancel();
        return new JSONObject();
    }

    /** 备份状态转前端结构：字段与改造前一致。 */
    static JSONObject toJs(JSONObject status) throws Exception {
        JSONObject result = new JSONObject();
        result.put("state", status.optString("state", "idle"));
        Object phase = status.opt("phase");
        result.put("phase", phase == JSONObject.NULL ? null : phase);
        JSONObject progress = status.optJSONObject("progress");
        JSONObject ratio = new JSONObject();
        ratio.put("processed", progress == null ? 0 : progress.optLong("processed"));
        ratio.put("total", progress == null ? 0 : progress.optLong("total"));
        result.put("progress", ratio);
        Object displayPath = status.opt("displayPath");
        result.put("displayPath", displayPath == JSONObject.NULL ? null : displayPath);
        Object error = status.opt("error");
        result.put("error", error == JSONObject.NULL ? null : error);
        Object lastResult = status.opt("lastResult");
        result.put("lastResult", lastResult == JSONObject.NULL ? null : lastResult);
        return result;
    }

    /** 备份进度/结果事件：BackupJob 在 :server 里回调，转给插件推给页面。 */
    static void emitBackupEvent(boolean terminal, JSONObject status) {
        BackupEvents events = backupEvents;
        if (events == null) return;
        try {
            events.onBackup(terminal ? "backupResult" : "backupProgress", toJs(status));
        } catch (Exception error) {
            Log.w(TAG, "emit backup event failed", error);
        }
    }
}

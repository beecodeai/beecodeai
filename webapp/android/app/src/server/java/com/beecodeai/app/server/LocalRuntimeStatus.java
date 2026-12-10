package com.beecodeai.app.server;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;

/**
 * 本机页整页状态快照：字段与改造前完全一致，前端不用改。
 *
 * <p>它只读状态、不持状态：运行状态来自 {@link RuntimeState}，配置来自 {@link DaemonConfig}，
 * 设备控制来自 {@link AdbController}。所有写入都在监护人进程内完成，这里不推断。
 */
final class LocalRuntimeStatus {
    private static final String TAG = "BeeLocalStatus";
    private static final String PLATFORM_HUAWEI = "huawei";
    private static final String PLATFORM_DEFAULT = "default";
    private static final String HUAWEI_MANAGER_PACKAGE = "com.huawei.systemmanager";
    private static final String HUAWEI_MANAGER_ACTION = "huawei.intent.action.PHONE_MANAGER";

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
    static JSONObject getStatus(RuntimeSupervisorService service) throws Exception {
        Context context = service;
        RuntimePorts.load(RuntimeExec.dataRoot(context));
        JSONObject result = new JSONObject();

        JSONObject server = new JSONObject();
        server.put("state", RuntimeState.serverState());
        server.put("installed", runtimeInstalled(context));
        server.put("detail", RuntimeState.serverDetail());
        server.put("loopbackUrl", "http://127.0.0.1:" + RuntimePorts.current().server);
        server.put("port", RuntimePorts.current().server);
        server.put("preferredPort", RuntimePorts.preferred(com.beecodeai.app.BuildConfig.DEPLOYMENT).server);
        server.put("addresses", addresses(context));
        server.put("bootstrapCode", RuntimeState.bootstrapCode);
        server.put("search", RuntimeState.searchDown() ? "degraded" : "ok");
        server.put("database", RuntimeState.databaseState());
        server.put("databaseExitCode", RuntimeState.databaseExitCode());
        result.put("server", server);

        DaemonConfig.Config configured = DaemonConfig.read(context);
        boolean configuredMode = configured != null;
        String daemonState = RuntimeState.daemonState();
        int daemonComputerId = RuntimeState.daemonComputerId();
        if (RuntimeState.DAEMON_UNCONFIGURED.equals(daemonState) && configuredMode) {
            daemonState = RuntimeState.DAEMON_STOPPED;
            daemonComputerId = configured.computerId;
        }
        JSONObject daemon = new JSONObject();
        daemon.put("state", daemonState);
        daemon.put("detail", RuntimeState.daemonDetail());
        daemon.put("computerId", daemonComputerId > 0 ? daemonComputerId : JSONObject.NULL);
        daemon.put("serverUrl", configuredMode ? configured.serverUrl : null);
        daemon.put("computerName", service.daemon().computerName());
        daemon.put("link", service.daemon().link());
        daemon.put("linkDetail", service.daemon().linkDetail());
        result.put("daemon", daemon);

        AdbController adb = AdbController.get(context);
        boolean runtimeRunning = RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())
                || RuntimeState.DAEMON_RUNNING.equals(RuntimeState.daemonState());
        if (!runtimeRunning) adb.onRuntimeStopped();
        JSONObject adbStatus = new JSONObject();
        adbStatus.put("available", adb.available());
        adbStatus.put("state", runtimeRunning ? AdbController.state : AdbController.STATE_NOT_READY);
        adbStatus.put("detail", runtimeRunning && adb.detail() != null ? adb.detail() : "");
        adbStatus.put("paired", adb.paired());
        result.put("adb", adbStatus);
        // 无障碍服务状态：同进程静态实例 + 系统设置，不依赖 adb。
        result.put("accessibility", ScreenAccessibilityService.status(context));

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
        if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) return result;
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

    /** 备份状态转前端结构：字段与改造前一致。 */
    static JSONObject toJs(JSONObject status) throws Exception {
        JSONObject result = new JSONObject();
        result.put("state", status.optString("state", "idle"));
        // 可空字段显式给 null：JSONObject.put(key, null) 会删键，页面拿到的是「没这个字段」
        // 而不是约定的 null（phase 的语义就是「只在导出中有值，其它时候是 null」）。
        result.put("phase", nullable(status.opt("phase")));
        JSONObject progress = status.optJSONObject("progress");
        JSONObject ratio = new JSONObject();
        ratio.put("processed", progress == null ? 0 : progress.optLong("processed"));
        ratio.put("total", progress == null ? 0 : progress.optLong("total"));
        result.put("progress", ratio);
        result.put("displayPath", nullable(status.opt("displayPath")));
        result.put("error", nullable(status.opt("error")));
        result.put("lastResult", nullable(status.opt("lastResult")));
        return result;
    }

    private static Object nullable(Object value) {
        return value == null || value == JSONObject.NULL ? JSONObject.NULL : value;
    }

    /** 备份进度/结果事件：BackupJob 在监护人进程里回调，转给插件推给页面。 */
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

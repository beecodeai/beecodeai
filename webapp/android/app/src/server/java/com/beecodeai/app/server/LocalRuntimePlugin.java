package com.beecodeai.app.server;

import android.content.Intent;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 手机服务端版的控制面桥：WebView 里的「本机」页通过它读取/操作本机服务端与守护进程。
 *
 * 只在 server flavor 里编译；MainActivity 用 Class.forName 反射注册，标准版没有这个类，
 * WebView 用 Capacitor.isPluginAvailable('LocalRuntime') 判断能力，不靠平台猜测。
 *
 * 状态不做整页轮询：本机页只在进入 / 操作后 / 回到前台读一次，「启动中」才按秒读；
 * 设备控制的配对对话框自己做受控短轮询。这样既不丢状态变化，也不会一直唤醒页面。
 */
@CapacitorPlugin(name = "LocalRuntime")
public class LocalRuntimePlugin extends Plugin {
    private static final String TAG = "BeeLocalRuntime";
    private static final int HOST_LOG_CAP_BYTES = 5 * 1024 * 1024;

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject result = new JSObject();

        JSObject server = new JSObject();
        server.put("state", ServerRuntimeService.state);
        server.put("installed", runtimeInstalled());
        server.put("detail", ServerRuntimeService.detail == null ? "" : ServerRuntimeService.detail);
        server.put("addresses", addresses());
        server.put("bootstrapCode", ServerRuntimeService.bootstrapCode);
        server.put("search", ServerRuntimeService.searchDown() ? "degraded" : "ok");
        result.put("server", server);

        // 服务进程重启后静态状态会回到「未配置」；已有 daemon 配置时按「已停止」返回，
        // 不能把配置过的守护进程说成没配置过。
        String daemonState = ServerRuntimeService.daemonState;
        int daemonComputerId = ServerRuntimeService.daemonComputerId;
        if (ServerRuntimeService.DAEMON_UNCONFIGURED.equals(daemonState)) {
            int configured = configuredComputerId();
            if (configured > 0) {
                daemonState = ServerRuntimeService.DAEMON_STOPPED;
                daemonComputerId = configured;
            }
        }
        JSObject daemon = new JSObject();
        daemon.put("state", daemonState);
        daemon.put("detail", ServerRuntimeService.daemonDetail == null ? "" : ServerRuntimeService.daemonDetail);
        daemon.put("computerId", daemonComputerId > 0 ? daemonComputerId : null);
        daemon.put("serverUrl", configuredServerUrl());
        result.put("daemon", daemon);

        AdbController adb = AdbController.get(getContext());
        if (ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state) && adb.available()) {
            adb.startDiscovery();
            adb.refresh(false);
        }
        JSObject adbStatus = new JSObject();
        adbStatus.put("available", adb.available());
        adbStatus.put("state", AdbController.state);
        adbStatus.put("detail", adb.detail() == null ? "" : adb.detail());
        adbStatus.put("paired", adb.paired());
        result.put("adb", adbStatus);

        // 电池优化白名单：引导卡「已设置」的唯一判据。
        PowerManager power = getContext().getSystemService(PowerManager.class);
        JSObject battery = new JSObject();
        battery.put("ignoring", power.isIgnoringBatteryOptimizations(getContext().getPackageName()));
        result.put("battery", battery);

        result.put("version", com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID);

        call.resolve(result);
    }

    @PluginMethod
    public void startServer(PluginCall call) {
        ServerRuntimeService.start(getContext());
        call.resolve();
    }

    @PluginMethod
    public void stopServer(PluginCall call) {
        // 「停止」是停整个本机服务：先停守护进程，再停 PG / Server。
        // stopRuntime 的 killChildren 明确把守护进程排除在外（它是独立进程），
        // 不先停就会留下一份还在跑、还连着已停服务的守护进程。
        ServerRuntimeService.stopDaemon();
        ServerRuntimeService.stopRuntime();
        getContext().stopService(new Intent(getContext(), ServerRuntimeService.class));
        call.resolve();
    }

    /** 粘贴安装配置码：先落盘，运行中的服务立即接守护进程，否则下次启动时接。 */
    @PluginMethod
    public void connectDaemon(PluginCall call) {
        String code = call.getString("code");
        if (code == null || !code.trim().startsWith("beecodeai_")) {
            call.reject("配置码应以 beecodeai_ 开头", "InvalidCode");
            return;
        }
        ServerRuntimeService.connectDaemon(getContext(), code);
        call.resolve();
    }

    /** 启动已配置的守护进程；服务器可以没在跑。 */
    @PluginMethod
    public void startDaemon(PluginCall call) {
        ServerRuntimeService.startDaemonOnly(getContext());
        call.resolve();
    }

    /** 只停守护进程，本机服务器不动。 */
    @PluginMethod
    public void stopDaemon(PluginCall call) {
        ServerRuntimeService.stopDaemon();
        call.resolve();
    }

    /** 退出服务器：停守护进程并删掉配置码 / 守护进程配置，下次不会按旧码连回。 */
    @PluginMethod
    public void uninstallDaemon(PluginCall call) {
        ServerRuntimeService.uninstallDaemon(getContext());
        call.resolve();
    }

    @PluginMethod
    public void refreshAdb(PluginCall call) {
        AdbController.get(getContext()).refresh(true);
        call.resolve();
    }

    @PluginMethod
    public void openDeveloperSettings(PluginCall call) {
        AdbController.get(getContext()).openDeveloperSettings();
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

    /** 重新开启设备控制：允许自动重连。 */
    @PluginMethod
    public void enableAdb(PluginCall call) {
        AdbController.get(getContext()).enable();
        call.resolve();
    }

    /** 关闭设备控制：断开当前连接，重启后也不自动连。 */
    @PluginMethod
    public void disableAdb(PluginCall call) {
        AdbController.get(getContext()).disable();
        call.resolve();
    }

    @PluginMethod
    public void pairAdb(PluginCall call) {
        String code = call.getString("code");
        if (code == null || !code.trim().matches("\\d{6}")) {
            call.reject("配对码是 6 位数字", "InvalidPairingCode");
            return;
        }
        AdbController.get(getContext()).pair(code.trim(),
                () -> getActivity().runOnUiThread(call::resolve));
    }

    /** 完整运行日志（上限 5MB；超出保留最近 5MB，最新错误在尾部）；预览 / 复制 / 导出共用同一份。 */
    @PluginMethod
    public void readLog(PluginCall call) {
        File file = new File(getContext().getFilesDir(), "runtime-spike.log");
        JSObject result = new JSObject();
        if (!file.isFile()) {
            result.put("text", "暂无日志");
            result.put("truncated", false);
            call.resolve(result);
            return;
        }
        String text;
        boolean truncated;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            long length = raf.length();
            long start = Math.max(0, length - HOST_LOG_CAP_BYTES);
            truncated = start > 0;
            raf.seek(start);
            byte[] buffer = new byte[64 * 1024];
            java.io.ByteArrayOutputStream tail = new java.io.ByteArrayOutputStream();
            int n;
            while ((n = raf.read(buffer)) > 0) tail.write(buffer, 0, n);
            text = new String(tail.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception error) {
            Log.w(TAG, "read log failed", error);
            call.reject("读取日志失败：" + error, "ReadLogFailed");
            return;
        }
        result.put("text", text);
        result.put("truncated", truncated);
        call.resolve(result);
    }

    /** 读 data/daemon/daemon-config.json 里的电脑编号；没有配置返回 -1。 */
    private int configuredComputerId() {
        File config = new File(getContext().getFilesDir(), "data/daemon/daemon-config.json");
        if (!config.isFile()) return -1;
        try {
            JSONObject json = new JSONObject(new String(
                    Files.readAllBytes(config.toPath()), StandardCharsets.UTF_8));
            return json.optInt("computerId", -1);
        } catch (Exception ignored) {
            return -1;
        }
    }

    /** 运行环境是否已安装（标记文件 + node 可执行文件）。 */
    private boolean runtimeInstalled() {
        File root = RuntimeInstaller.runtimeDir(getContext());
        return new File(root, ".installed").isFile() && new File(root, "usr/bin/node").isFile();
    }

    /** 已配置守护进程的 serverUrl；没有配置返回 null。 */
    private String configuredServerUrl() {
        File config = new File(getContext().getFilesDir(), "data/daemon/daemon-config.json");
        if (!config.isFile()) return null;
        try {
            JSONObject json = new JSONObject(new String(
                    Files.readAllBytes(config.toPath()), StandardCharsets.UTF_8));
            return json.optString("serverUrl", null);
        } catch (Exception ignored) {
            return null;
        }
    }

    /** 可被其他设备访问的地址；空数组表示「仅本机」（界面不显示回环地址）。 */
    private JSArray addresses() {
        JSArray result = new JSArray();
        if (!ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)) return result;
        for (LocalAddresses.Address address : LocalAddresses.list(getContext())) {
            JSObject item = new JSObject();
            item.put("url", address.url);
            item.put("type", address.type);
            result.put(item);
        }
        return result;
    }
}
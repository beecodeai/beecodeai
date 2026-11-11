package com.beecodeai.app.server;

import android.content.Intent;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.nio.file.Files;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;

/**
 * 手机服务端版的控制面桥：WebView 里的「本机」页通过它读取/操作本机服务端与守护进程。
 *
 * 只在 server flavor 里编译；MainActivity 用 Class.forName 反射注册，标准版没有这个类，
 * WebView 用 Capacitor.isPluginAvailable('LocalRuntime') 判断能力，不靠平台猜测。
 *
 * 状态读取是轮询（页面可见时 1s 一次），与改造前的原生控制面同频；不做事件推送，
 * 避免 WebView 生命周期暂停后的事件堆积。
 */
@CapacitorPlugin(name = "LocalRuntime")
public class LocalRuntimePlugin extends Plugin {
    private static final String TAG = "BeeLocalRuntime";
    private static final int LOG_TAIL_LINES = 300;

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject result = new JSObject();

        JSObject server = new JSObject();
        server.put("state", ServerRuntimeService.state);
        server.put("installed", runtimeInstalled());
        server.put("detail", ServerRuntimeService.detail == null ? "" : ServerRuntimeService.detail);
        server.put("address", address());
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
        ServerRuntimeService.stopRuntime();
        // 守护进程还配着就不要销毁服务：服务是它的宿主，停了会留下没有句柄的孤儿进程。
        if (!ServerRuntimeService.hasDaemon()) {
            getContext().stopService(new Intent(getContext(), ServerRuntimeService.class));
        }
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

    /** 运行日志尾部；只读最后 300 行，和改造前原生控制面一致。 */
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
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[16 * 1024];
            int n;
            StringBuilder all = new StringBuilder();
            while ((n = in.read(buffer)) > 0) all.append(new String(buffer, 0, n, StandardCharsets.UTF_8));
            text = all.toString();
        } catch (Exception error) {
            Log.w(TAG, "read log failed", error);
            call.reject("读取日志失败：" + error, "ReadLogFailed");
            return;
        }
        String[] lines = text.split("\n");
        boolean truncated = lines.length > LOG_TAIL_LINES;
        int from = Math.max(0, lines.length - LOG_TAIL_LINES);
        StringBuilder tail = new StringBuilder();
        for (int i = from; i < lines.length; i++) tail.append(lines[i]).append('\n');
        result.put("text", tail.toString());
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

    /** 局域网 IPv4；取不到为 null（界面显示「仅本机」）。 */
    private String address() {
        if (!ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)) return null;
        try {
            List<NetworkInterface> interfaces = Collections.list(NetworkInterface.getNetworkInterfaces());
            for (NetworkInterface network : interfaces) {
                if (network.isLoopback() || !network.isUp()) continue;
                for (InetAddress inet : Collections.list(network.getInetAddresses())) {
                    if (inet instanceof Inet4Address && !inet.isLoopbackAddress() && inet.isSiteLocalAddress()) {
                        return "http://" + inet.getHostAddress() + ":9630";
                    }
                }
            }
        } catch (Exception ignored) {
        }
        // 拿不到局域网 IPv4 时返回 null：界面显示「仅本机」，
        // 不能把回环地址当成「其他设备用」。
        return null;
    }
}
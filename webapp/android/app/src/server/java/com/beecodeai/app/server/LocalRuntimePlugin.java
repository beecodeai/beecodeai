package com.beecodeai.app.server;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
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

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * 手机服务端版的控制面桥：WebView 里的「本机」页通过它读取/操作本机服务端与接入器。
 *
 * 只在 server flavor 里编译；MainActivity 用 Class.forName 反射注册，标准版没有这个类，
 * WebView 用 Capacitor.isPluginAvailable('LocalRuntime') 判断能力，不靠平台猜测。
 *
 * 状态不做整页轮询：本机页只在进入 / 操作后 / 回到前台读一次，「启动中」才按秒读；
 * 设备控制的配对对话框自己做受控短轮询。这样既不丢状态变化，也不会一直唤醒页面。
 */
@CapacitorPlugin(
        name = "LocalRuntime",
        permissions = {
            // 共享存储的运行时权限：备份导出（Android 8/9 写下载目录）和智能体读写手机文件都走这一个别名，
            // 状态也只有一份，避免两个功能各建一套权限判断。
            @Permission(
                    alias = "storage",
                    strings = {
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE
                    })
        })
public class LocalRuntimePlugin extends Plugin {
    private static final String TAG = "BeeLocalRuntime";
    private static final int HOST_LOG_CAP_BYTES = 5 * 1024 * 1024;
    /** 刚拉起接入器的宽限期：本地状态还没发布时按「接入中」显示，不误报未接入。 */
    /**
     * 刚拉起接入器后的宽限期：服务端上一条隧道要等超时才会让位，重连可能失败一两次；
     * 这段时间一律显示「接入中」，不把还在连误报成连不上。
     */
    private static final long CONNECT_GRACE_MS = 45_000;
    /** 画面 RPC 的短超时：页面等不起，超时按不可用 / 空态返回，不留 pending 的调用。 */
    private static final long VIEWER_STATUS_TIMEOUT_MS = 1_500;
    private static final long VIEWER_CALL_TIMEOUT_MS = 2_000;
    private static final String SOURCE_SCREEN = "screen";
    private static final String SOURCE_BROWSER = "browser";
    /** 系统「自启动」引导的平台：只有确认华为手机管家可用才走厂商入口。 */
    private static final String PLATFORM_HUAWEI = "huawei";
    private static final String PLATFORM_DEFAULT = "default";
    private static final String HUAWEI_MANAGER_PACKAGE = "com.huawei.systemmanager";
    private static final String HUAWEI_MANAGER_ACTION = "huawei.intent.action.PHONE_MANAGER";

    /** 最近一次接入器自读结果：getStatus 只读缓存，网络只在 refreshComputerInfo 里做。 */
    private static volatile String lastComputerName = null;
    private static volatile String lastLink = null;
    private static volatile String lastLinkDetail = null;

    /**
     * 画面状态和查看器操作各用后台线程：Capacitor 的插件线程不是 UI 线程，
     * 这里再用超时兜住原生调用。查看器的 start / stop 串行，超时后的收尾才能排在 start 后面。
     */
    private final ExecutorService statusExecutor =
            Executors.newFixedThreadPool(2, daemonThreads("screen-status"));
    private final ExecutorService viewerExecutor =
            Executors.newSingleThreadExecutor(daemonThreads("screen-viewer"));

    private static ThreadFactory daemonThreads(String name) {
        return runnable -> {
            Thread thread = new Thread(runnable, "BeeLocalRuntime-" + name);
            thread.setDaemon(true);
            return thread;
        };
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        // 先把上一轮遗留的接入器接上：App 被强停后子进程还在，不接管会报「已停止」，
        // 退出/重配也杀不掉它，手机会继续替旧服务器干活。
        ServerRuntimeService.adoptExisting(getContext());
        // 服务没在跑时也要按上次使用的端口段显示回环地址，不能回落到首选段。
        RuntimePorts.load(new File(getContext().getFilesDir(), "data"));
        JSObject result = new JSObject();

        JSObject server = new JSObject();
        server.put("state", ServerRuntimeService.state);
        server.put("installed", runtimeInstalled());
        server.put("detail", ServerRuntimeService.detail == null ? "" : ServerRuntimeService.detail);
        server.put("loopbackUrl", "http://127.0.0.1:" + RuntimePorts.current().server);
        server.put("port", RuntimePorts.current().server);
        server.put("preferredPort", RuntimePorts.preferred(com.beecodeai.app.BuildConfig.DEPLOYMENT).server);
        server.put("addresses", addresses());
        server.put("bootstrapCode", ServerRuntimeService.bootstrapCode);
        server.put("search", ServerRuntimeService.searchDown() ? "degraded" : "ok");
        result.put("server", server);

        // 服务进程重启后静态状态会回到「未配置」；已有 daemon 配置时按「已停止」返回，
        // 不能把配置过的接入器说成没配置过。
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
        daemon.put("computerName", lastComputerName);
        // online / connecting / offline / deleted / credential / unknown；null = 还没查过。
        daemon.put("link", lastLink);
        daemon.put("linkDetail", lastLinkDetail);
        result.put("daemon", daemon);

        AdbController adb = AdbController.get(getContext());
        // 设备控制跟运行环境走：本机服务或接入器有一个在跑就可用。
        if ((ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)
                || ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState))
                && adb.available()) {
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

        JSObject storage = new JSObject();
        storage.put("state", storageState());
        result.put("storage", storage);

        result.put("mode", HostMode.read(getContext()));
        result.put("autoStart", AutoStart.enabled(getContext()));
        result.put("autoStartPlatform", autoStartPlatform());
        result.put("version", com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID);

        call.resolve(result);
    }

    /**
     * 虚拟屏幕 / 浏览器的状态。和 getStatus 分开：页面只在能显示两个入口时才调它，
     * 读 ScreenController 的同一份内存状态，不把 holder / 端口 / token 下发页面。
     */
    @PluginMethod
    public void status(PluginCall call) {
        ScreenController.Snapshot snapshot = null;
        try {
            snapshot = statusExecutor
                    .submit(() -> ScreenController.get().snapshot())
                    .get(VIEWER_STATUS_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException timeout) {
            Log.w(TAG, "read screen status timed out");
        } catch (Exception error) {
            Log.w(TAG, "read screen status failed", error);
        }
        if (snapshot == null) {
            call.resolve(unavailableViewerStatus());
            return;
        }
        JSObject result = new JSObject();
        result.put("deviceState", snapshot.deviceState);
        result.put("screenState", snapshot.screenState);
        result.put("browserState", snapshot.browserState);
        call.resolve(result);
    }

    /**
     * 打开查看器：只读，没画面就返回 null，不创建屏幕、不启动浏览器。
     * 超时按空态返回；如果 start 在超时后才完成，排在同一个线程里的收尾会立刻把流停掉。
     */
    @PluginMethod
    public void startViewer(PluginCall call) {
        String source = call.getString("source");
        if (!isViewerSource(source)) {
            call.reject("source 必须是 screen 或 browser", "InvalidSource");
            return;
        }
        Future<String> future = viewerExecutor.submit(() -> ScreenController.get().startViewer(source));
        String streamUrl;
        try {
            streamUrl = future.get(VIEWER_CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException timeout) {
            future.cancel(true);
            // start 可能还在原生侧跑：等它结束后立刻收尾，别让编码器一直开着。
            viewerExecutor.execute(() -> {
                try {
                    ScreenController.get().stopViewer(source);
                } catch (Exception error) {
                    Log.w(TAG, "stop viewer after timeout failed", error);
                }
            });
            Log.w(TAG, "start viewer timed out: " + source);
            call.resolve(streamResult(null));
            return;
        } catch (Exception error) {
            Log.w(TAG, "start viewer failed: " + source, error);
            call.reject("读取画面失败，请重试。", "ViewerFailed", error);
            return;
        }
        call.resolve(streamResult(streamUrl));
    }

    /** 关闭查看器：停编码、释放浏览器查看标志；幂等，页面关闭时不因为失败卡住。 */
    @PluginMethod
    public void stopViewer(PluginCall call) {
        String source = call.getString("source");
        if (!isViewerSource(source)) {
            call.reject("source 必须是 screen 或 browser", "InvalidSource");
            return;
        }
        Future<?> future = viewerExecutor.submit(() -> ScreenController.get().stopViewer(source));
        try {
            future.get(VIEWER_CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException timeout) {
            future.cancel(true);
            Log.w(TAG, "stop viewer timed out: " + source);
        } catch (Exception error) {
            Log.w(TAG, "stop viewer failed: " + source, error);
        }
        call.resolve();
    }

    private boolean isViewerSource(String source) {
        return SOURCE_SCREEN.equals(source) || SOURCE_BROWSER.equals(source);
    }

    /** 显式 null：JSONObject.put(key, null) 会删掉键，页面就分不清「没有流」和「没返回」。 */
    private JSObject streamResult(String streamUrl) {
        JSObject result = new JSObject();
        result.put("streamUrl", streamUrl == null ? JSONObject.NULL : streamUrl);
        return result;
    }

    /** 状态读不到时按空态返回：设备控制仍取第一行的真源，屏幕未打开、浏览器不可用。 */
    private JSObject unavailableViewerStatus() {
        JSObject result = new JSObject();
        result.put("deviceState", AdbController.state);
        result.put("screenState", "off");
        result.put("browserState", "unavailable");
        return result;
    }

    @PluginMethod
    public void startServer(PluginCall call) {
        // 用户点了「启动服务」：从接入用法切回单独使用（接入失败留下的标记不能挡住启动）。
        HostMode.clear(getContext());
        ServerRuntimeService.start(getContext());
        call.resolve();
    }

    @PluginMethod
    public void stopServer(PluginCall call) {
        // 「停止」是停整个本机服务：先停接入器，再停 PG / Server。
        // stopRuntime 的 killChildren 明确把接入器排除在外（它是独立进程），
        // 不先停就会留下一份还在跑、还连着已停服务的接入器。
        ServerRuntimeService.stopDaemon();
        ServerRuntimeService.stopRuntime();
        getContext().stopService(new Intent(getContext(), ServerRuntimeService.class));
        call.resolve();
    }

    /**
     * 接入已有服务器：预校验 + enroll 都在这里同步做完，失败直接让这次点击失败、界面就地给原因；
     * 成功才写配置、切接入模式、拉起接入器（运行环境由服务端路径按需安装）。
     */
    @PluginMethod
    public void connectDaemon(PluginCall call) {
        String raw = call.getString("code");
        String code = raw == null ? "" : raw.trim();
        // 只有用户主动接入（接入配置页）才切接入模式；本机服务器给自己的接入器写配置时
        // 传 host=server，不能把手机切成接入模式。
        String host = call.getString("host", "daemon");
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
            call.reject(failure.getMessage());
            return;
        }
        String error = ServerRuntimeService.connectDaemon(
                getContext(), config.serverUrl, config.computerId, token,
                !"server".equals(host));
        if (error != null) {
            call.reject(error);
            return;
        }
        lastComputerName = name;
        lastLink = null;
        lastLinkDetail = null;
        JSObject result = new JSObject();
        result.put("computerId", config.computerId);
        if (name != null) result.put("name", name);
        call.resolve(result);
    }

    /**
     * 刷新接入器健康与电脑名称：服务端自读给名称和在线结论，服务端不可达时用接入器
     * 自己发布的注册状态区分「还在连」和「连不上」。只读，不改任何配置。
     */
    @PluginMethod
    public void refreshComputerInfo(PluginCall call) {
        JSONObject config = readJson(new File(getContext().getFilesDir(), "data/daemon/daemon-config.json"));
        if (config == null) {
            call.reject("还没有接入服务器", "NotConfigured");
            return;
        }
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
                    link = body.optBoolean("online", false) ? "online" : localLink();
                } catch (org.json.JSONException parseError) {
                    // 响应不是预期结构：按查不到处理，不谎称已接入。
                    link = localLink();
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
                    link = localLink();
                    detail = "接入没有成功（HTTP " + response.status + "）。";
                }
            }
        } catch (IOException error) {
            link = localLink();
        }
        if ("deleted".equals(link)) detail = "这台电脑已在服务器上删除，退出后重新添加接入。";
        else if ("credential".equals(link)) detail = "接入凭证已失效，退出后重新接入。";
        else if ("superseded".equals(link)) detail = "接入器没有接管成功，停止后再启动即可恢复。";
        else if ("blocked".equals(link) && detail == null) detail = "接入器被服务器拒绝，请退出后重新接入。";
        lastLink = link;
        lastLinkDetail = detail;
        JSObject result = new JSObject();
        result.put("computerId", computerId);
        result.put("name", lastComputerName == null ? "" : lastComputerName);
        result.put("link", link);
        result.put("checked", checked);
        if (detail != null) result.put("detail", detail);
        call.resolve(result);
    }

    /** 读接入器自己发布的注册状态；进程没在跑、文件缺失或端口不通都返回 null。 */
    private String localRegisterState() {
        if (!ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState)) return null;
        JSONObject state = readJson(new File(getContext().getFilesDir(), "data/daemon/daemon.runtime.json"));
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

    /**
     * 没有服务端在线结论时的本地判断：registering 是还在连，retrying 是上次失败、等下次
     * 重试（按未接入展示），blocked 是被拒；刚拉起接入器的宽限期内按接入中显示，不把
     * 「还没连上」误报成「连不上」。
     */
    private String localLink() {
        String register = localRegisterState();
        if ("deleted".equals(register)) return "deleted";
        if ("superseded".equals(register)) return "superseded";
        if ("blocked".equals(register) || "configuration_error".equals(register)) return "blocked";
        // 刚拉起接入器的一小段时间内，无论注册处于哪一步都按接入中显示：
        // 第一次注册可能因为上一条隧道还没超时而失败一次，那不是「连不上」。
        long startedAt = ServerRuntimeService.daemonStartedAt;
        if (ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState)
                && startedAt > 0 && System.currentTimeMillis() - startedAt < CONNECT_GRACE_MS)
            return "connecting";
        if ("registered".equals(register) || "registering".equals(register)) return "connecting";
        // retrying = 上次失败、在退避等待：用户要看到「未接入」，否则服务器不可达时永远在转圈。
        return "offline";
    }

    private static JSONObject readJson(File file) {
        if (!file.isFile()) return null;
        try {
            return new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            return null;
        }
    }

    /** 启动已配置的接入器；服务器可以没在跑。 */
    @PluginMethod
    public void startDaemon(PluginCall call) {
        // 先置状态再递启动意图：界面在这之后会立刻重读一次状态，读到旧值就不会再自动复查。
        ServerRuntimeService.markDaemonStarting();
        // 链接结论也置成过渡态：上一次的「未接入」是停止前的旧结论，留着会让页面按 30 秒
        // 节拍等下一次复查，启动后先显示半分钟「未连上服务器」。
        lastLink = "connecting";
        lastLinkDetail = null;
        ServerRuntimeService.startDaemonOnly(getContext());
        call.resolve();
    }

    /** 只停接入器，本机服务器不动。 */
    @PluginMethod
    public void stopDaemon(PluginCall call) {
        ServerRuntimeService.stopDaemon();
        call.resolve();
    }

    /** 退出服务器：停接入器并删掉配置码 / 接入器配置，下次不会按旧码连回。 */
    @PluginMethod
    public void uninstallDaemon(PluginCall call) {
        ServerRuntimeService.uninstallDaemon(getContext());
        lastComputerName = null;
        lastLink = null;
        lastLinkDetail = null;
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

    /**
     * 一键导出加密备份。
     *
     * 写入公共下载目录在 Android 8/9 需要存储权限：先在停服务之前申请，
     * 拒绝就直接回错误，服务保持运行（见提案 3.5）。
     */
    @PluginMethod
    public void backupExport(PluginCall call) {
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
        try {
            BackupJob.start(getContext(), call.getString("password"));
            call.resolve();
        } catch (BackupJob.Failure failure) {
            call.reject(failure.getMessage(), failure.code);
        }
    }

    /** 导出状态唯一真源；进程被杀后由 BackupJob 读持久化 phase 给出结果。 */
    @PluginMethod
    public void backupStatus(PluginCall call) {
        call.resolve(toJs(BackupJob.status(getContext())));
    }

    @PluginMethod
    public void backupCancel(PluginCall call) {
        BackupJob.cancel();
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
        return PLATFORM_DEFAULT;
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

    @Override
    public void load() {
        BackupJob.setListener((status, terminal) -> {
            if (getActivity() == null) return;
            getActivity().runOnUiThread(() -> notifyListeners(
                    terminal ? "backupResult" : "backupProgress", toJs(status)));
        });
    }

    @Override
    protected void handleOnDestroy() {
        BackupJob.setListener(null);
        // 桥销毁后这些线程不再有人用；留着会跟着 WebView 重建一次次累积。
        statusExecutor.shutdownNow();
        viewerExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private JSObject toJs(org.json.JSONObject status) {
        JSObject result = new JSObject();
        result.put("state", status.optString("state", "idle"));
        Object phase = status.opt("phase");
        result.put("phase", phase == org.json.JSONObject.NULL ? null : phase);
        org.json.JSONObject progress = status.optJSONObject("progress");
        JSObject ratio = new JSObject();
        ratio.put("processed", progress == null ? 0 : progress.optLong("processed"));
        ratio.put("total", progress == null ? 0 : progress.optLong("total"));
        result.put("progress", ratio);
        Object displayPath = status.opt("displayPath");
        result.put("displayPath", displayPath == org.json.JSONObject.NULL ? null : displayPath);
        Object error = status.opt("error");
        result.put("error", error == org.json.JSONObject.NULL ? null : error);
        Object lastResult = status.opt("lastResult");
        result.put("lastResult", lastResult == org.json.JSONObject.NULL ? null : lastResult);
        return result;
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

    /** 已配置接入器的 serverUrl；没有配置返回 null。 */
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
        for (LocalAddresses.Address address :
                LocalAddresses.list(getContext(), RuntimePorts.current().server)) {
            JSObject item = new JSObject();
            item.put("url", address.url);
            item.put("type", address.type);
            result.put(item);
        }
        return result;
    }
}

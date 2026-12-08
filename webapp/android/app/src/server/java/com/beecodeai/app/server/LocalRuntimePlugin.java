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
import java.io.FileOutputStream;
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
        // 数据库的进程级事实：服务端自己可能还没察觉数据库已经退出，界面需要这个不依赖 Server 的信号。
        server.put("database", ServerRuntimeService.databaseState());
        server.put("databaseExitCode", ServerRuntimeService.databaseExitCode());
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
        // getStatus 只读：连接由 AdbController 的看护/事件驱动，页面轮询不能顺带 startDiscovery/checkState。
        boolean runtimeRunning = ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)
                || ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState);
        if (!runtimeRunning) adb.onRuntimeStopped();
        JSObject adbStatus = new JSObject();
        adbStatus.put("available", adb.available());
        adbStatus.put("state", runtimeRunning ? AdbController.state : AdbController.STATE_NOT_READY);
        adbStatus.put("detail", runtimeRunning && adb.detail() != null ? adb.detail() : "");
        adbStatus.put("paired", adb.paired());
        result.put("adb", adbStatus);

        // 电池优化白名单：引导卡「已设置」的唯一判据。
        PowerManager power = getContext().getSystemService(PowerManager.class);
        JSObject battery = new JSObject();
        battery.put("ignoring", power.isIgnoringBatteryOptimizations(getContext().getPackageName()));
        // 系统对 App 子进程的数量清理是否已解除：状态直接读系统设置，不依赖无线调试；
        // writable 只表示「现在能不能直接改」，不能改时页面仍可点（点了走配对/开无线调试）。
        JSObject phantomGuard = new JSObject();
        phantomGuard.put("enabled", phantomGuardEnabled());
        phantomGuard.put("writable", runtimeRunning && "connected".equals(AdbController.state));
        result.put("phantomGuard", phantomGuard);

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
     * 解除 / 恢复系统对 App 子进程的数量清理。
     *
     * <p>写系统设置必须借 shell 身份，走后端已配对的无线调试连接；写成功后回读系统值返回，
     * 页面用回读值更新开关，不用点击值。失败把 adb 原始输出带回页面。
     */
    @PluginMethod
    public void setPhantomGuard(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("enabled 必填", "InvalidParams");
            return;
        }
        String output = AdbController.get(getContext()).setPhantomGuard(enabled);
        if (output == null) {
            call.reject("无线调试未连接", "PhantomGuardFailed");
            return;
        }
        // 成败只看回读的系统值：settings 命令无论成败都可能打印内容（成功删 key 会打印 Deleted N rows）。
        boolean applied = phantomGuardEnabled() == enabled;
        if (!applied) {
            // adb 原始输出已由 AdbController 写进 adb-control 日志；界面只给一句用户能读的话。
            call.reject("未能修改，请重试", "PhantomGuardFailed");
            return;
        }
        JSObject result = new JSObject();
        result.put("enabled", enabled);
        call.resolve(result);
    }

    /** 系统「幽灵进程清理」是否已被解除：值为 false 表示解除；未设置表示系统默认（限制生效）。 */
    private boolean phantomGuardEnabled() {
        try {
            String value = Settings.Global.getString(
                    getContext().getContentResolver(), AdbController.PHANTOM_GUARD_KEY);
            return "false".equals(value);
        } catch (Exception error) {
            // 极少数 ROM 会拦读取：按「未解除」显示，写入仍会走通道并回读真实值。
            Log.w(TAG, "read phantom guard failed", error);
            return false;
        }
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
        AdbController adb = AdbController.get(getContext());
        // 显式用户动作：发现器可能被系统停掉/置空，先确保发现启动，再发起一次有明确触发的尝试。
        adb.startDiscovery();
        adb.refresh(true);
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
        segments.add(new LogSegment("pg", "数据库日志", new File(dataRoot, "pg.log")));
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
        String oldest = null;
        String newest = null;
        try {
            if (files != null && files.length() > 0) {
                File dir = new File(getContext().getFilesDir(), CLIENT_LOG_DIR);
                oldest = readEdgeTimestamp(new File(dir, new File(files.getString(0)).getName()), true);
                newest = readEdgeTimestamp(
                        new File(dir, new File(files.getString(files.length() - 1)).getName()), false);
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


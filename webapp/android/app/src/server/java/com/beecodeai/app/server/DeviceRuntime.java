package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 设备控制与运行基础设施：唤醒锁、控制端口、虚拟屏幕、隐藏浏览器、adb 控制。
 *
 * <p>为什么留在监护人进程：控制面需要前台优先级；拆出去要多一条 binder 生命周期，而监护进程
 * 被杀时它也没有继续存在的理由。
 *
 * <p>唤醒锁/控制端口懒加载：插件 {@code bindService(BIND_AUTO_CREATE)} 会创建服务实例，
 * 若在 onCreate 里持锁，用户只是打开 App 就会一直持有唤醒锁并占用控制端口。
 */
final class DeviceRuntime {
    private static final String TAG = "BeeDeviceRuntime";
    private static final String SOURCE_SCREEN = "screen";
    private static final String SOURCE_BROWSER = "browser";

    private final Context context;
    private final Runnable onStateChanged;
    private final ManagedProcess browserProcess;
    private final ScriptRuntime script;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private ScreenController screenController;
    /** 只在这里构造一次：绑定事实写进这个实例，画面状态也从它读，不能有第二个副本。 */
    private final BrowserCoordinator browserCoordinator;
    private LocalControlServer localControlServer;
    private volatile boolean pairInFlight;

    DeviceRuntime(Context context, Runnable onStateChanged, ScriptRuntime script) {
        this.context = context;
        this.onStateChanged = onStateChanged;
        this.script = script;
        // 协调者只持有绑定事实，构造时就要在：接入器模式的绑定早于 ensureInfrastructure()，
        // 晚建会让 onConnected 落在空引用上，页面从此停在「未运行」。
        this.browserCoordinator = new BrowserCoordinator(context);
        this.browserProcess = new ManagedProcess(context, "browser", new ManagedProcess.Listener() {
            @Override
            public void onConnected(ManagedProcess source, IBinder binder) {
                Log.i(TAG, "browser service connected");
                browserCoordinator.setBound(true, false);
            }

            @Override
            public void onDisconnected(ManagedProcess source) {
                Log.w(TAG, "browser service disconnected");
                browserCoordinator.setBound(false, false);
            }

            @Override
            public void onLost(ManagedProcess source) {
                source.unbind();
                browserCoordinator.setBound(false, true);
            }
        });
    }

    static boolean isViewerSource(String source) {
        return SOURCE_SCREEN.equals(source) || SOURCE_BROWSER.equals(source);
    }

    /**
     * 运行基础设施：CPU/WiFi 唤醒锁、虚拟屏幕、控制端口。幂等；只有真正启动运行时或需要
     * 查看器时才初始化。
     */
    synchronized void ensureInfrastructure() {
        if (wakeLock != null) return;
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BeeCodeAI:ServerRuntime");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
        // WiFi 锁和 Termux 对齐：Android 14+ 会被系统降级成 LOW_LATENCY（仅亮屏 + 前台生效），
        // 锁屏场景靠上面的 CPU 唤醒锁，不把 WiFi 锁当保活依据。
        WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
        wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "BeeCodeAI:ServerWifi");
        wifiLock.setReferenceCounted(false);
        wifiLock.acquire();
        // 环境里只看到一个控制端口：screen 和 browser 命令都打到这里。
        File runtimeRoot = RuntimeInstaller.runtimeDir(context);
        File dataRoot = RuntimeExec.dataRoot(context);
        ScreenController.init(context, new File(runtimeRoot, "usr/bin/adb"), runtimeRoot, dataRoot);
        screenController = ScreenController.get();
        screenController.setBrowserCoordinator(browserCoordinator);
        localControlServer = new LocalControlServer(context, screenController, browserCoordinator, script);
        localControlServer.start();
        script.ensureStarted();
        // 上次进程被系统直接杀掉时没走 onDestroy：清掉 shell 侧的虚拟屏幕服务和 jar，别让旧屏一直活着。
        Thread cleanup = new Thread(screenController::cleanupStale, "screen-stale-cleanup");
        cleanup.setDaemon(true);
        cleanup.start();
    }

    /** 绑定隐藏浏览器服务（幂等）。失败只记日志：浏览器是附加能力，不能挡住服务器启动。 */
    void ensureBrowserBound() {
        if (browserProcess.isBound() || browserProcess.isAlive()) return;
        Intent intent = new Intent(context, AgentBrowserService.class);
        browserProcess.bind(intent);
        browserCoordinator.setBound(browserProcess.isBound(), !browserProcess.isBound());
    }

    /**
     * 设备控制收口：浏览器 + adb。运行时真的停了才调用（用户停止、启动失败、服务丢失、服务销毁），
     * 备份导出这种「暂停后恢复」不在此列。
     */
    void stopDeviceControl() {
        stopBrowser();
        onRuntimeStopped();
    }

    /** 解绑并停掉 :browser，连同它拉起的 WebView 一起收口。 */
    void stopBrowser() {
        browserProcess.stop();
        try {
            context.stopService(new Intent(context, AgentBrowserService.class));
        } catch (Throwable error) {
            Log.w(TAG, "stop browser service failed", error);
        }
        browserCoordinator.setBound(false, false);
    }

    JSONObject viewerStatus() throws Exception {
        // 查看器依赖虚拟屏幕与控制端口：只有真正要看画面时才初始化，绑定命令通道不触发。
        ensureInfrastructure();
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

    JSONObject startViewer(String source) throws RuntimeContract.IpcException {
        ensureInfrastructure();
        String streamUrl;
        try {
            streamUrl = ScreenController.get().startViewer(source);
        } catch (Exception error) {
            Log.w(TAG, "start viewer failed: " + source, error);
            throw new RuntimeContract.IpcException(RuntimeContract.FAILED, "读取画面失败，请重试。");
        }
        JSONObject result = new JSONObject();
        try {
            result.put("streamUrl", streamUrl == null ? JSONObject.NULL : streamUrl);
        } catch (Exception ignored) {
            // 字符串不会序列化失败。
        }
        return result;
    }

    JSONObject stopViewer(String source) throws RuntimeContract.IpcException {
        try {
            ScreenController.get().stopViewer(source);
        } catch (Exception error) {
            Log.w(TAG, "stop viewer failed: " + source, error);
        }
        return new JSONObject();
    }

    JSONObject setPhantomGuard(boolean enabled) throws RuntimeContract.IpcException {
        String output = AdbController.get(context).setPhantomGuard(enabled);
        if (output == null) {
            throw new RuntimeContract.IpcException(RuntimeContract.FAILED, "无线调试未连接");
        }
        boolean applied = phantomGuardEnabled() == enabled;
        if (!applied) {
            throw new RuntimeContract.IpcException(RuntimeContract.FAILED, "未能修改，请重试");
        }
        JSONObject result = new JSONObject();
        try {
            result.put("enabled", enabled);
        } catch (Exception ignored) {
            // 布尔值不会序列化失败。
        }
        return result;
    }

    private boolean phantomGuardEnabled() {
        try {
            String value = Settings.Global.getString(
                    context.getContentResolver(), AdbController.PHANTOM_GUARD_KEY);
            return "false".equals(value);
        } catch (Exception error) {
            Log.w(TAG, "read phantom guard failed", error);
            return false;
        }
    }

    /** 只触发：实际发现/连接在 AdbController 自己的 worker，命令立即返回。 */
    void refreshAdb() {
        Thread worker = new Thread(() -> {
            AdbController adb = AdbController.get(context);
            adb.startDiscovery();
            adb.refresh(true);
        }, "bee-adb-refresh");
        worker.setDaemon(true);
        worker.start();
    }

    void enableAdb() {
        AdbController.get(context).enable();
    }

    void disableAdb() {
        AdbController.get(context).disable();
    }

    /** 配对要等无线调试握手：阻塞到完成再回复，插件那边的超时兜底仍然生效。 */
    JSONObject pairAdb(String code) throws RuntimeContract.IpcException {
        synchronized (this) {
            if (pairInFlight) {
                throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "正在配对，请稍候");
            }
            pairInFlight = true;
        }
        try {
            CountDownLatch done = new CountDownLatch(1);
            AdbController.get(context).pair(code, done::countDown);
            done.await(10, TimeUnit.SECONDS);
            return new JSONObject();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return new JSONObject();
        } finally {
            pairInFlight = false;
        }
    }

    void onRuntimeStopped() {
        AdbController.get(context).onRuntimeStopped();
    }

    void shutdown() {
        if (script != null) script.shutdown();
        if (localControlServer != null) localControlServer.stop();
        if (screenController != null) {
            Thread cleanup = new Thread(screenController::shutdown, "screen-shutdown");
            cleanup.start();
        }
        // 屏幕清理要读 adb-target 定位设备，所以浏览器与 adb 的收口放在它后面；
        // 与运行时停止共用同一个实现，不留两套写法。
        stopDeviceControl();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
    }
}

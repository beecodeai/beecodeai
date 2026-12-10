package com.beecodeai.app.server;

import android.content.Context;
import android.content.SharedPreferences;
import android.database.ContentObserver;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * 通过系统「无线调试」控制本机 adb：mDNS 发现随机端口、过滤本机地址、配对、连接、看护。
 *
 * <p>端口每次开无线调试都会变；mDNS 还会给出本机旧端口和同一局域网里别的设备的端口。
 * 所以这里不假设「当前端口」：每次把本机候选端口挨个试，失败按「端口过期 / 配对失效」分型；
 * 连接由服务内的看护（系统开关变化、网络变化、mDNS 回调）驱动，页面只读状态。
 */
final class AdbController {
    static final String TAG = "BeeAdb";

    static final String STATE_NOT_READY = "not_ready";
    static final String STATE_OFF = "off";
    static final String STATE_WAITING_PAIR = "waiting_pair";
    static final String STATE_CONNECTED = "connected";
    static final String STATE_DISCONNECTED = "disconnected";
    static final String STATE_DISABLED = "disabled";
    /** 有明确触发的一次连接尝试；后台兜底重试不进入这个状态。 */
    static final String STATE_SEARCHING = "searching";
    /** 端口可达但 adb 认证失败：配对失效。 */
    static final String STATE_NEEDS_PAIR = "needs_pair";

    static final String PAIRING_SERVICE = "_adb-tls-pairing._tcp";
    static final String CONNECT_SERVICE = "_adb-tls-connect._tcp";
    static final String WIFI_SETTING = "adb_wifi_enabled";
    /**
     * 系统按数量结束 App 子进程的开关（幽灵进程清理）。
     * 写它必须借 shell 身份，读它不需要权限：这个 key 没有定义在 Settings.* 类里，
     * SettingsProvider 只对已定义的 key 做可读性检查。
     */
    static final String PHANTOM_GUARD_KEY = "settings_enable_monitor_phantom_procs";
    static final long WATCHDOG_CONNECTED_MS = 60_000L;
    static final long WATCHDOG_DISCONNECTED_MS = 30_000L;
    static final long WATCHDOG_OFF_MS = 60_000L;
    static final int MAX_CANDIDATES = 4;
    static final int MAX_FOLLOW_UP = 2;

    private static AdbController instance;

    static synchronized AdbController get(Context context) {
        if (instance == null) instance = new AdbController(context.getApplicationContext());
        return instance;
    }

    final Context context;
    final File runtimeRoot;
    final File dataRoot;
    final File adbBinary;
    /** 技能脚本和 vision 读这个文件拿当前 adb 目标；只由 AdbController 写。 */
    final File adbTargetFile;
    final NsdManager nsdManager;
    final SharedPreferences prefs;
    final AdbControlLog controlLog;
    final AdbCandidates connectCandidates = new AdbCandidates(8);
    final AdbCandidates pairingCandidates = new AdbCandidates(4, 5 * 60_000L);
    final java.util.concurrent.ExecutorService worker = Executors.newSingleThreadExecutor();
    final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();

    // 发现器会在主线程回调和 worker 重启之间交叉读写，volatile 保证过期回调能看到新实例。
    volatile AdbDiscovery.DiscoveryListener pairingListener;
    volatile AdbDiscovery.DiscoveryListener connectListener;
    volatile String connectedTarget;
    String publishedTarget;
    volatile String lastError = "";
    volatile boolean connected;
    /** 用户主动关闭：断连且不自动重连，状态持久化。 */
    volatile boolean disabled;
    volatile boolean busy;
    volatile boolean watchdogRunning;
    volatile ScheduledFuture<?> scheduledTick;
    volatile ContentObserver wirelessObserver;
    volatile ConnectivityManager.NetworkCallback networkCallback;
    volatile int failedCycles;
    final java.util.concurrent.atomic.AtomicLong candidateGeneration =
            new java.util.concurrent.atomic.AtomicLong();
    final Object connectRequestLock = new Object();
    volatile ScheduledFuture<?> connectRequestFuture;
    volatile long lastStateCheck;
    volatile long localCacheAt;
    volatile Set<String> localCache = Collections.emptySet();

    static volatile String state = STATE_OFF;

    /** 发现 / 连接 / 系统信号三个实现；状态仍全部在本类。 */
    AdbDiscovery discovery;
    AdbConnector connector;
    AdbSystemSignals signals;

    private AdbController(Context context) {
        this.context = context;
        this.runtimeRoot = RuntimeInstaller.runtimeDir(context);
        this.dataRoot = new File(context.getFilesDir(), "data");
        this.adbBinary = new File(runtimeRoot, "usr/bin/adb");
        this.nsdManager = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
        this.prefs = context.getSharedPreferences("beecodeai_adb", Context.MODE_PRIVATE);
        this.disabled = prefs.getBoolean("disabled", false);
        this.adbTargetFile = new File(new File(dataRoot, "home/.beecodeai"), "adb-target");
        this.controlLog = new AdbControlLog(new File(dataRoot, "adb-control.log"));
        this.discovery = new AdbDiscovery(this);
        this.connector = new AdbConnector(this);
        this.signals = new AdbSystemSignals(this);
        // 进程重启后旧目标可能已经失效，先清掉；真正连上后再写。
        connector.syncTarget();
        controlLog.write("controller created disabled=" + disabled);
    }

    boolean available() {
        return adbBinary.isFile();
    }

    String detail() {
        return lastError;
    }

    boolean paired() {
        return prefs.getBoolean("paired", false);
    }

    /**
     * 解除 / 恢复系统对 App 子进程的数量清理。
     *
     * <p>只执行这两条固定命令：入参是布尔，不接受任意 key 或值；写系统设置必须借 shell 身份，
     * 所以走已配对的无线调试连接。返回 adb 的原始输出，**不靠输出判断成败**：`settings delete`
     * 成功时会打印 `Deleted 1 rows`，拿非空输出当失败会误报，成败由调用方回读系统值判断。
     *
     * @return adb 输出；没连上通道返回 null
     */
    String setPhantomGuard(boolean enabled) {
        String target = connected ? connectedTarget : null;
        if (target == null) return null;
        String output = enabled
                ? connector.exec(20, "-s", target, "shell", "settings", "put", "global", PHANTOM_GUARD_KEY, "false")
                : connector.exec(20, "-s", target, "shell", "settings", "delete", "global", PHANTOM_GUARD_KEY);
        String detail = output == null ? "" : output.trim();
        // 原始输出只进设备控制日志（运行日志里的 adb-control 段），不直接给用户看。
        controlLog.write("phantom-guard enabled=" + enabled + " out=" + detail);
        return detail;
    }

    /** 打开系统开发者选项；系统没有「无线调试」的公开深链，只能带用户到这里。 */
    void openDeveloperSettings() {
        android.content.Intent intent = new android.content.Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS);
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (Exception error) {
            android.content.Intent fallback = new android.content.Intent(Settings.ACTION_SETTINGS);
            fallback.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(fallback);
            } catch (Exception ignored) {
                Log.w(TAG, "cannot open developer settings", error);
            }
        }
    }

    /** 服务启动完成时调用：注册系统开关/网络回调和稀疏兜底。 */
    void startWatchdog() {
        if (watchdogRunning) return;
        watchdogRunning = true;
        signals.registerWirelessObserver();
        signals.registerNetworkCallback();
        // 服务停止再启动时，发现器可能已经被停掉；看护起来时必须重新开始发现，
        // 不能只等 tick 里碰巧补，否则新端口要等下一轮 30 秒才会被看到。
        discovery.startDiscovery();
        controlLog.write("watchdog start");
        connector.scheduleTick(0);
    }

    /** 本机服务与接入器都停了：清连接目标并删 adb-target，看护停下。 */
    void onRuntimeStopped() {
        connected = false;
        connectedTarget = null;
        state = STATE_NOT_READY;
        lastError = "";
        connectCandidates.clear();
        pairingCandidates.clear();
        failedCycles = 0;
        candidateGeneration.incrementAndGet();
        connector.syncTarget();
        stopWatchdog();
    }

    void stopWatchdog() {
        if (!watchdogRunning && wirelessObserver == null && networkCallback == null) return;
        watchdogRunning = false;
        ScheduledFuture<?> tick = scheduledTick;
        if (tick != null) tick.cancel(false);
        scheduledTick = null;
        discovery.stopDiscovery();
        signals.unregisterWirelessObserver();
        signals.unregisterNetworkCallback();
        controlLog.write("watchdog stop");
    }

    /** 停看护时把 NSD 监听一并停掉，否则下次 startDiscovery 看到非空监听会直接跳过，服务重启后永远收不到新端口。 */


    /** 由界面/插件调用：force=true 是用户动作，立即发起一次有明确触发的尝试。 */
    /** 起停发现与配对：外部调用面不变，实现已搬到 AdbDiscovery / AdbConnector。 */
    void startDiscovery() {
        discovery.startDiscovery();
    }

    void stopDiscovery() {
        discovery.stopDiscovery();
    }

    void pair(String code, Runnable onDone) {
        connector.pair(code, onDone);
    }

    void refresh(boolean force) {
        if (!available()) {
            setState(STATE_NOT_READY, "adb binary missing");
            lastError = "";
            return;
        }
        if (disabled) {
            setState(STATE_DISABLED, "disabled");
            lastError = "";
            return;
        }
        if (!signals.wirelessDebuggingEnabled()) {
            connector.markOff("refresh: wireless off");
            return;
        }
        if (!force) {
            checkState();
            return;
        }
        setState(STATE_SEARCHING, "user refresh");
        lastError = "";
        discovery.startDiscovery();
        connector.connectCycle(true);
    }

    /** 用户关闭设备控制：断开当前连接，停止自动重连，并记住关闭状态。 */
    void disable() {
        final String target = connectedTarget;
        disabled = true;
        prefs.edit().putBoolean("disabled", true).apply();
        connectCandidates.clear();
        pairingCandidates.clear();
        connected = false;
        connectedTarget = null;
        setState(STATE_DISABLED, "user disable");
        lastError = "";
        connector.syncTarget();
        if (target != null) {
            busy = true;
            worker.execute(() -> {
                try {
                    connector.exec(2, "disconnect", target);
                } finally {
                    busy = false;
                }
            });
        }
    }

    /** 用户重新开启设备控制：允许自动重连；配对密钥还在，通常不用重新配对。 */
    void enable() {
        disabled = false;
        prefs.edit().putBoolean("disabled", false).apply();
        lastStateCheck = 0;
        failedCycles = 0;
        discovery.startDiscovery();
        refresh(true);
        connector.scheduleTick(0);
    }


    /** 任何一条 adb 命令都会拉起 server，重连和配对之后都要回读真实状态，不能靠标志位。 */
    void checkState() {
        if (busy) return;
        long now = System.currentTimeMillis();
        if (now - lastStateCheck < 3000L) return;
        lastStateCheck = now;
        busy = true;
        worker.execute(() -> {
            boolean wasConnected = connected;
            try {
                if (disabled) {
                    connected = false;
                    connectedTarget = null;
                    return;
                }
                String target = connectedTarget;
                boolean ok = target != null && connector.isDevice(target);
                if (ok) {
                    connected = true;
                    lastError = "";
                    prefs.edit().putBoolean("paired", true).apply();
                } else {
                    connected = false;
                    connectedTarget = null;
                    if (wasConnected) {
                        setState(STATE_SEARCHING, "health check lost");
                    }
                }
            } catch (Exception error) {
                lastError = String.valueOf(error);
                controlLog.write("checkState threw " + error);
            } finally {
                connector.syncTarget();
                busy = false;
                if (wasConnected && !connected) connector.connectCycle(true);
            }
        });
    }

    /**
     * 一次连接尝试：把本机候选端口挨个试（最多 4 个），成功即停。
     *
     * <p>explicit=true 只用于「用户动作 / 开关或网络事件 / 健康检查失败」：
     * 这时显示「连接中」；后台 30/60 秒兜底用 explicit=false，状态词不变。
     */







    /** 发现/启动失败时不要立刻重试，交给 30 秒看护，避免 NSD 持续失败时形成 2 秒循环。 */

    /** 解析到新端口后 100ms 去抖合并，避免同一轮发现把候选冲掉；忙时由 cycle 结束的 generation 检查补一轮。 */






    void setState(String next, String reason) {
        String previous = state;
        state = next;
        if (!next.equals(previous)) {
            controlLog.write("state " + previous + " -> " + next + " (" + reason + ")");
        }
    }

    /**
     * 只接受本机地址的 mDNS 服务。
     *
     * <p>本机地址枚举为空/抛错（自检能力不可用）时才走兜底；枚举到了本机地址、
     * 只是没等到自己的服务，就拒绝别的设备，保持等待。
     */



    /**
     * 把当前 adb 目标投影到运行时文件：技能脚本和 vision 只认这个文件，不猜 adb devices
     * 的第一台。文件只由这里写；断开、关闭、启动时清掉，避免 Skill 连到旧目标。
     */

    /** 只认这一个传输的「device」态：adb server 里可能同时留着旧端口的连接。 */


    /** 读线程先启动，主线程只等 waitFor；adb 不退出时不会先卡在 readAll。 */

    /** 每条 mDNS 服务一个发现器；解析出来的 host/port 过滤成本机后进候选集合。 */
}
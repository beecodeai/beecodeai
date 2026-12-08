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
    private static final String TAG = "BeeAdb";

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

    private static final String PAIRING_SERVICE = "_adb-tls-pairing._tcp";
    private static final String CONNECT_SERVICE = "_adb-tls-connect._tcp";
    private static final String WIFI_SETTING = "adb_wifi_enabled";
    /**
     * 系统按数量结束 App 子进程的开关（幽灵进程清理）。
     * 写它必须借 shell 身份，读它不需要权限：这个 key 没有定义在 Settings.* 类里，
     * SettingsProvider 只对已定义的 key 做可读性检查。
     */
    static final String PHANTOM_GUARD_KEY = "settings_enable_monitor_phantom_procs";
    private static final long WATCHDOG_CONNECTED_MS = 60_000L;
    private static final long WATCHDOG_DISCONNECTED_MS = 30_000L;
    private static final long WATCHDOG_OFF_MS = 60_000L;
    private static final int MAX_CANDIDATES = 4;
    private static final int MAX_FOLLOW_UP = 2;

    private static AdbController instance;

    static synchronized AdbController get(Context context) {
        if (instance == null) instance = new AdbController(context.getApplicationContext());
        return instance;
    }

    private final Context context;
    private final File runtimeRoot;
    private final File dataRoot;
    private final File adbBinary;
    /** 技能脚本和 vision 读这个文件拿当前 adb 目标；只由 AdbController 写。 */
    private final File adbTargetFile;
    private final NsdManager nsdManager;
    private final SharedPreferences prefs;
    private final AdbControlLog controlLog;
    private final AdbCandidates connectCandidates = new AdbCandidates(8);
    private final AdbCandidates pairingCandidates = new AdbCandidates(4, 5 * 60_000L);
    private final java.util.concurrent.ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();

    // 发现器会在主线程回调和 worker 重启之间交叉读写，volatile 保证过期回调能看到新实例。
    private volatile DiscoveryListener pairingListener;
    private volatile DiscoveryListener connectListener;
    private volatile String connectedTarget;
    private String publishedTarget;
    private volatile String lastError = "";
    private volatile boolean connected;
    /** 用户主动关闭：断连且不自动重连，状态持久化。 */
    private volatile boolean disabled;
    private volatile boolean busy;
    private volatile boolean watchdogRunning;
    private volatile ScheduledFuture<?> scheduledTick;
    private volatile ContentObserver wirelessObserver;
    private volatile ConnectivityManager.NetworkCallback networkCallback;
    private volatile int failedCycles;
    private final java.util.concurrent.atomic.AtomicLong candidateGeneration =
            new java.util.concurrent.atomic.AtomicLong();
    private final Object connectRequestLock = new Object();
    private volatile ScheduledFuture<?> connectRequestFuture;
    private volatile long lastStateCheck;
    private volatile long localCacheAt;
    private volatile Set<String> localCache = Collections.emptySet();

    static volatile String state = STATE_OFF;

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
        // 进程重启后旧目标可能已经失效，先清掉；真正连上后再写。
        syncTarget();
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
                ? exec(20, "-s", target, "shell", "settings", "put", "global", PHANTOM_GUARD_KEY, "false")
                : exec(20, "-s", target, "shell", "settings", "delete", "global", PHANTOM_GUARD_KEY);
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
        registerWirelessObserver();
        registerNetworkCallback();
        // 服务停止再启动时，发现器可能已经被停掉；看护起来时必须重新开始发现，
        // 不能只等 tick 里碰巧补，否则新端口要等下一轮 30 秒才会被看到。
        startDiscovery();
        controlLog.write("watchdog start");
        scheduleTick(0);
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
        syncTarget();
        stopWatchdog();
    }

    void stopWatchdog() {
        if (!watchdogRunning && wirelessObserver == null && networkCallback == null) return;
        watchdogRunning = false;
        ScheduledFuture<?> tick = scheduledTick;
        if (tick != null) tick.cancel(false);
        scheduledTick = null;
        stopDiscovery();
        unregisterWirelessObserver();
        unregisterNetworkCallback();
        controlLog.write("watchdog stop");
    }

    /** 停看护时把 NSD 监听一并停掉，否则下次 startDiscovery 看到非空监听会直接跳过，服务重启后永远收不到新端口。 */
    private void stopDiscovery() {
        if (nsdManager == null) {
            pairingListener = null;
            connectListener = null;
            return;
        }
        NsdManager.DiscoveryListener pairing = pairingListener;
        pairingListener = null;
        if (pairing != null) {
            try {
                nsdManager.stopServiceDiscovery(pairing);
            } catch (Exception error) {
                controlLog.write("pairing discovery stop failed " + error);
            }
        }
        NsdManager.DiscoveryListener connect = connectListener;
        connectListener = null;
        if (connect != null) {
            try {
                nsdManager.stopServiceDiscovery(connect);
            } catch (Exception error) {
                controlLog.write("connect discovery stop failed " + error);
            }
        }
    }

    void startDiscovery() {
        if (!available() || nsdManager == null || disabled) return;
        if (pairingListener == null) {
            pairingListener = new DiscoveryListener(PAIRING_SERVICE, true);
            try {
                nsdManager.discoverServices(PAIRING_SERVICE, NsdManager.PROTOCOL_DNS_SD, pairingListener);
            } catch (Exception error) {
                Log.w(TAG, "pairing discovery failed", error);
                pairingListener = null;
                controlLog.write("pairing discovery failed " + error);
            }
        }
        if (connectListener == null) {
            connectListener = new DiscoveryListener(CONNECT_SERVICE, false);
            try {
                nsdManager.discoverServices(CONNECT_SERVICE, NsdManager.PROTOCOL_DNS_SD, connectListener);
            } catch (Exception error) {
                Log.w(TAG, "connect discovery failed", error);
                connectListener = null;
                controlLog.write("connect discovery failed " + error);
            }
        }
    }

    /** 由界面/插件调用：force=true 是用户动作，立即发起一次有明确触发的尝试。 */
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
        if (!wirelessDebuggingEnabled()) {
            markOff("refresh: wireless off");
            return;
        }
        if (!force) {
            checkState();
            return;
        }
        setState(STATE_SEARCHING, "user refresh");
        lastError = "";
        startDiscovery();
        connectCycle(true);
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
        syncTarget();
        if (target != null) {
            busy = true;
            worker.execute(() -> {
                try {
                    exec(2, "disconnect", target);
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
        startDiscovery();
        refresh(true);
        scheduleTick(0);
    }

    private boolean wirelessDebuggingEnabled() {
        try {
            return Settings.Global.getInt(context.getContentResolver(), WIFI_SETTING, 0) == 1;
        } catch (Exception error) {
            // 读不到按未开启处理（现状），但要留日志。
            controlLog.write("read " + WIFI_SETTING + " failed " + error);
            return false;
        }
    }

    /** 任何一条 adb 命令都会拉起 server，重连和配对之后都要回读真实状态，不能靠标志位。 */
    private void checkState() {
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
                boolean ok = target != null && isDevice(target);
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
                syncTarget();
                busy = false;
                if (wasConnected && !connected) connectCycle(true);
            }
        });
    }

    /**
     * 一次连接尝试：把本机候选端口挨个试（最多 4 个），成功即停。
     *
     * <p>explicit=true 只用于「用户动作 / 开关或网络事件 / 健康检查失败」：
     * 这时显示「连接中」；后台 30/60 秒兜底用 explicit=false，状态词不变。
     */
    private void connectCycle(boolean explicit) {
        connectCycle(explicit, 0);
    }

    private void connectCycle(boolean explicit, int followUps) {
        if (!available() || disabled) return;
        if (!runtimeActive()) return;
        if (busy) {
            // 用户刷新/事件在连接轮询进行中到达：排队补一轮，不能直接丢掉后把状态留在 searching。
            requestConnect();
            return;
        }
        if (!wirelessDebuggingEnabled()) {
            markOff("connectCycle: wireless off");
            return;
        }
        if (connected) return;
        busy = true;
        if (explicit) {
            setState(STATE_SEARCHING, "connect cycle");
            lastError = "";
        }
        worker.execute(() -> {
            long generation = candidateGeneration.get();
            long deadline = System.currentTimeMillis() + 8000L;
            boolean authFailure = false;
            boolean wasNeedsPair = STATE_NEEDS_PAIR.equals(state);
            try {
                long now = System.currentTimeMillis();
                List<AdbCandidates.Candidate> candidates = connectCandidates.ordered(now);
                int tried = 0;
                for (AdbCandidates.Candidate candidate : candidates) {
                    if (tried >= MAX_CANDIDATES) break;
                    if (System.currentTimeMillis() > deadline) {
                        controlLog.write("connect round deadline reached");
                        break;
                    }
                    if (now - candidate.failedAt < 3000L) continue;
                    tried++;
                    String target = "127.0.0.1:" + candidate.port;
                    String output = exec(2, "connect", target);
                    if (isDevice(target)) {
                        if (disabled || STATE_NOT_READY.equals(state)) return;
                        connected = true;
                        connectedTarget = target;
                        failedCycles = 0;
                        setState(STATE_CONNECTED, "connected " + candidate.port);
                        lastError = "";
                        prefs.edit().putBoolean("paired", true).apply();
                        connectCandidates.retainOnly(candidate.port);
                        controlLog.write("connected " + candidate.port);
                        return;
                    }
                    boolean reachable = tcpReachable(candidate.port);
                    AdbFailure.Kind kind = AdbFailure.classify(output, reachable);
                    if (kind == AdbFailure.Kind.AUTH) authFailure = true;
                    connectCandidates.failed(candidate.port, now);
                    controlLog.write("connect " + candidate.port + " kind=" + kind
                            + " reachable=" + reachable + " out=" + oneLine(output));
                    if (System.currentTimeMillis() > deadline) {
                        controlLog.write("connect round deadline reached");
                        break;
                    }
                }
                if (disabled || STATE_NOT_READY.equals(state)) return;
                if (!pairingCandidates.isEmpty()) {
                    // 配对弹窗还在：这个状态对用户最可操作，先不要被上一次认证失败覆盖。
                    setState(STATE_WAITING_PAIR, "pairing service present");
                    lastError = "";
                } else if (authFailure || wasNeedsPair) {
                    setState(STATE_NEEDS_PAIR, "auth failure");
                    lastError = "配对已失效，重新配对后才能操作这台手机。";
                } else {
                    setState(STATE_DISCONNECTED, "no candidate connected");
                    lastError = "没找到无线调试端口。正在自动重试；一直连不上可以重新配对。";
                }
            } catch (Exception error) {
                Log.w(TAG, "connect cycle threw", error);
                controlLog.write("connect cycle threw " + error);
                lastError = "连接失败，正在自动重试…";
                setState(STATE_DISCONNECTED, "connect cycle threw");
            } finally {
                busy = false;
                syncTarget();
                if (candidateGeneration.get() != generation && followUps < MAX_FOLLOW_UP) {
                    connectCycle(false, followUps + 1);
                }
                if (connectListener == null || pairingListener == null) {
                    startDiscovery();
                }
            }
        });
    }

    void pair(String code, Runnable onDone) {
        if (disabled) return;
        long now = System.currentTimeMillis();
        List<AdbCandidates.Candidate> candidates = pairingCandidates.ordered(now);
        if (candidates.isEmpty()) {
            lastError = "没发现配对服务，先点「使用配对码配对设备」";
            if (onDone != null) onDone.run();
            return;
        }
        busy = true;
        worker.execute(() -> {
            boolean succeeded = false;
            try {
                String lastOutput = "";
                for (AdbCandidates.Candidate candidate : candidates) {
                    String target = "127.0.0.1:" + candidate.port;
                    String output = exec(10, "pair", target, code);
                    lastOutput = output;
                    if (output.contains("Successfully paired")) {
                        succeeded = true;
                        prefs.edit().putBoolean("paired", true).apply();
                        pairingCandidates.clear();
                        lastError = "配对成功，正在连接…";
                        controlLog.write("paired " + candidate.port);
                        break;
                    }
                    controlLog.write("pair " + candidate.port + " failed out=" + oneLine(output));
                }
                if (!succeeded) {
                    pairingCandidates.clear();
                    lastError = "配对失败：配对码可能已过期，请重新打开配对弹窗";
                    setState(STATE_NEEDS_PAIR, "pair failed");
                    controlLog.write("pair failed last=" + oneLine(lastOutput));
                }
            } catch (Exception error) {
                lastError = String.valueOf(error);
                controlLog.write("pair threw " + error);
            } finally {
                busy = false;
                syncTarget();
                if (succeeded) {
                    connectCandidates.resetFailures();
                    startDiscovery();
                    connectCycle(true);
                }
                if (onDone != null) onDone.run();
            }
        });
    }

    private void markOff(String reason) {
        boolean wasConnected = connected;
        connected = false;
        connectedTarget = null;
        connectCandidates.clear();
        pairingCandidates.clear();
        failedCycles = 0;
        if (!disabled) setState(STATE_OFF, reason);
        lastError = "";
        syncTarget();
        if (wasConnected) controlLog.write("mark off: " + reason);
    }

    private void tick() {
        long delay = WATCHDOG_OFF_MS;
        try {
            if (!watchdogRunning) return;
            if (!runtimeActive()) return;
            if (disabled) {
                setState(STATE_DISABLED, "watchdog: disabled");
                return;
            }
            if (!wirelessDebuggingEnabled()) {
                markOff("watchdog: wireless off");
                return;
            }
            if (connected) {
                checkState();
                return;
            }
            if (STATE_OFF.equals(state) || STATE_DISABLED.equals(state)) {
                setState(STATE_SEARCHING, "watchdog: wireless on");
            }
            if (connectListener == null || pairingListener == null) startDiscovery();
            connectCycle(false);
            failedCycles++;
            delay = failedCycles >= 3 ? WATCHDOG_CONNECTED_MS : WATCHDOG_DISCONNECTED_MS;
        } catch (Throwable error) {
            Log.w(TAG, "watchdog tick failed", error);
            controlLog.write("watchdog tick failed " + error);
        } finally {
            scheduleTick(delay);
        }
    }

    private void scheduleTick(long delayMs) {
        if (!watchdogRunning) return;
        synchronized (this) {
            if (!watchdogRunning) return;
            if (scheduledTick != null) scheduledTick.cancel(false);
            scheduledTick = scheduler.schedule(this::tick, Math.max(0, delayMs), TimeUnit.MILLISECONDS);
        }
    }

    private void wake() {
        if (watchdogRunning) scheduleTick(0);
    }

    /** 发现/启动失败时不要立刻重试，交给 30 秒看护，避免 NSD 持续失败时形成 2 秒循环。 */
    private void wakeAfter(long delayMs) {
        if (watchdogRunning) scheduleTick(delayMs);
    }

    /** 解析到新端口后 100ms 去抖合并，避免同一轮发现把候选冲掉；忙时由 cycle 结束的 generation 检查补一轮。 */
    private void requestConnect() {
        synchronized (connectRequestLock) {
            if (connectRequestFuture != null) connectRequestFuture.cancel(false);
            connectRequestFuture = scheduler.schedule(() -> {
                synchronized (connectRequestLock) {
                    connectRequestFuture = null;
                }
                connectCycle(false);
            }, 100, TimeUnit.MILLISECONDS);
        }
    }

    private boolean runtimeActive() {
        return ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)
                || ServerRuntimeService.DAEMON_RUNNING.equals(ServerRuntimeService.daemonState);
    }

    private void registerWirelessObserver() {
        if (wirelessObserver != null) return;
        try {
            ContentObserver observer = new ContentObserver(new Handler(Looper.getMainLooper())) {
                @Override
                public void onChange(boolean selfChange) {
                    controlLog.write("wireless setting changed");
                    wake();
                }
            };
            context.getContentResolver().registerContentObserver(
                    Settings.Global.getUriFor(WIFI_SETTING), false, observer);
            wirelessObserver = observer;
        } catch (Exception error) {
            Log.w(TAG, "register wireless observer failed", error);
            controlLog.write("register wireless observer failed " + error);
        }
    }

    private void unregisterWirelessObserver() {
        ContentObserver observer = wirelessObserver;
        wirelessObserver = null;
        if (observer == null) return;
        try {
            context.getContentResolver().unregisterContentObserver(observer);
        } catch (Exception ignored) {
        }
    }

    private void registerNetworkCallback() {
        if (networkCallback != null) return;
        ConnectivityManager manager =
                (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (manager == null) return;
        try {
            ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    controlLog.write("network available");
                    wake();
                }

                @Override
                public void onLost(Network network) {
                    controlLog.write("network lost");
                    wake();
                }
            };
            manager.registerDefaultNetworkCallback(callback);
            networkCallback = callback;
        } catch (Exception error) {
            Log.w(TAG, "register network callback failed", error);
            controlLog.write("register network callback failed " + error);
        }
    }

    private void unregisterNetworkCallback() {
        ConnectivityManager.NetworkCallback callback = networkCallback;
        networkCallback = null;
        if (callback == null) return;
        try {
            ConnectivityManager manager =
                    (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager != null) manager.unregisterNetworkCallback(callback);
        } catch (Exception ignored) {
        }
    }

    private void setState(String next, String reason) {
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
    private boolean isSelfService(NsdServiceInfo info) {
        InetAddress address = info.getHost();
        if (address == null) return false;
        String host = AdbAddressFilter.normalize(address.getHostAddress());
        Set<String> locals = localAddresses();
        if (!locals.isEmpty()) {
            boolean self = AdbAddressFilter.isSelf(host, locals);
            if (!self) controlLog.write("reject service " + info.getServiceName() + " " + host);
            return self;
        }
        // 自检能力不可用：优先按序列号匹配服务名，再退回旧行为。
        try {
            String serial = Build.SERIAL;
            if (serial != null && !serial.isEmpty() && !"unknown".equals(serial)
                    && info.getServiceName().startsWith("adb-" + serial + "-")) {
                controlLog.write("filter fallback serial " + info.getServiceName());
                return true;
            }
        } catch (Throwable ignored) {
        }
        controlLog.write("filter fallback accept " + info.getServiceName() + " " + host);
        return true;
    }

    private Set<String> localAddresses() {
        long now = System.currentTimeMillis();
        if (now - localCacheAt < 5000L) return localCache;
        Set<String> values = new HashSet<>();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                NetworkInterface networkInterface = interfaces.nextElement();
                if (!networkInterface.isUp()) continue;
                for (InterfaceAddress address : networkInterface.getInterfaceAddresses()) {
                    if (address.getAddress() != null) {
                        values.add(AdbAddressFilter.normalize(address.getAddress().getHostAddress()));
                    }
                }
            }
        } catch (Exception error) {
            controlLog.write("local addresses failed " + error);
            values.clear();
        }
        localCache = values;
        localCacheAt = now;
        return values;
    }

    private boolean tcpReachable(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 300);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private String oneLine(String output) {
        if (output == null) return "";
        return output.replace('\n', ' ').replace('\r', ' ').trim();
    }

    /**
     * 把当前 adb 目标投影到运行时文件：技能脚本和 vision 只认这个文件，不猜 adb devices
     * 的第一台。文件只由这里写；断开、关闭、启动时清掉，避免 Skill 连到旧目标。
     */
    private synchronized void syncTarget() {
        String target = connected ? connectedTarget : null;
        if (target == null || target.isEmpty()) {
            if (publishedTarget != null || adbTargetFile.exists()) {
                if (adbTargetFile.exists() && !adbTargetFile.delete()) {
                    Log.w(TAG, "cannot delete adb target file");
                }
            }
            publishedTarget = null;
            return;
        }
        if (target.equals(publishedTarget) && adbTargetFile.isFile()) return;
        File directory = adbTargetFile.getParentFile();
        if (directory != null && !directory.isDirectory() && !directory.mkdirs() && !directory.isDirectory()) {
            Log.w(TAG, "cannot create adb target directory");
            return;
        }
        File temporary = new File(adbTargetFile.getPath() + ".tmp");
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(target.getBytes(StandardCharsets.UTF_8));
        } catch (IOException error) {
            Log.w(TAG, "cannot write adb target", error);
            temporary.delete();
            return;
        }
        if (!temporary.renameTo(adbTargetFile)) {
            adbTargetFile.delete();
            if (!temporary.renameTo(adbTargetFile)) {
                Log.w(TAG, "cannot replace adb target");
                temporary.delete();
                return;
            }
        }
        publishedTarget = target;
    }

    /** 只认这一个传输的「device」态：adb server 里可能同时留着旧端口的连接。 */
    private boolean isDevice(String target) {
        return "device".equals(exec(2, "-s", target, "get-state").trim());
    }

    private String exec(String... args) {
        return exec(20, args);
    }

    /** 读线程先启动，主线程只等 waitFor；adb 不退出时不会先卡在 readAll。 */
    private String exec(long timeoutSeconds, String... args) {
        String[] command = new String[args.length + 1];
        command[0] = adbBinary.getAbsolutePath();
        System.arraycopy(args, 0, command, 1, args.length);
        Process process = null;
        try {
            ProcessBuilder builder = new ProcessBuilder(command);
            builder.directory(runtimeRoot);
            builder.redirectErrorStream(true);
            Map<String, String> env = builder.environment();
            env.putAll(ServerRuntimeService.runtimeEnvironment(runtimeRoot, dataRoot));
            process = builder.start();
            final Process running = process;
            final ByteArrayOutputStream output = new ByteArrayOutputStream();
            Thread reader = new Thread(() -> {
                try (InputStream in = running.getInputStream()) {
                    byte[] buffer = new byte[8 * 1024];
                    int n;
                    while ((n = in.read(buffer)) > 0) {
                        synchronized (output) {
                            output.write(buffer, 0, n);
                            if (output.size() > 16 * 1024) break;
                        }
                    }
                } catch (Exception ignored) {
                }
            }, "bee-adb-reader");
            reader.setDaemon(true);
            reader.start();
            if (!process.waitFor(Math.max(1, timeoutSeconds), TimeUnit.SECONDS)) {
                process.destroy();
                reader.join(500);
                controlLog.write("adb timeout " + String.join(" ", args));
                return "adb 命令超时";
            }
            reader.join(1000);
            synchronized (output) {
                return output.toString("UTF-8");
            }
        } catch (Exception error) {
            if (process != null) process.destroy();
            return String.valueOf(error);
        }
    }

    /** 每条 mDNS 服务一个发现器；解析出来的 host/port 过滤成本机后进候选集合。 */
    private final class DiscoveryListener implements NsdManager.DiscoveryListener {
        private final String serviceType;
        private final boolean pairing;

        DiscoveryListener(String serviceType, boolean pairing) {
            this.serviceType = serviceType;
            this.pairing = pairing;
        }

        @Override
        public void onDiscoveryStarted(String type) {
            controlLog.write("discovery started " + type);
        }

        @Override
        public void onServiceFound(NsdServiceInfo info) {
            try {
                nsdManager.resolveService(info, new NsdManager.ResolveListener() {
                    @Override
                    public void onResolveFailed(NsdServiceInfo failed, int errorCode) {
                        controlLog.write("resolve failed " + failed.getServiceName() + " code=" + errorCode);
                    }

                    @Override
                    public void onServiceResolved(NsdServiceInfo resolved) {
                        // 被重启掉的旧发现器仍可能回调，别拿过期结果覆盖。
                        if (!pairing && connectListener != DiscoveryListener.this) return;
                        if (pairing && pairingListener != DiscoveryListener.this) return;
                        if (disabled) return;
                        InetAddress address = resolved.getHost();
                        if (address == null) return;
                        String host = address.getHostAddress();
                        int port = resolved.getPort();
                        if (!isSelfService(resolved)) return;
                        long now = System.currentTimeMillis();
                        if (pairing) {
                            pairingCandidates.add(port, now);
                            if (!connected) {
                                setState(STATE_WAITING_PAIR, "pairing service " + port);
                                lastError = "";
                            }
                            controlLog.write("resolved pairing " + host + ":" + port);
                        } else {
                            connectCandidates.add(port, now);
                            controlLog.write("resolved connect " + host + ":" + port);
                            if (!connected) {
                                candidateGeneration.incrementAndGet();
                                if (STATE_OFF.equals(state)) {
                                    setState(STATE_SEARCHING, "connect service resolved");
                                }
                                requestConnect();
                            }
                        }
                    }
                });
            } catch (Exception error) {
                Log.w(TAG, "resolve threw", error);
                controlLog.write("resolve threw " + error);
            }
        }

        @Override
        public void onServiceLost(NsdServiceInfo info) {
            // 配对弹窗被切走时服务会消失，但端口可能还开着；保留候选到 TTL。
        }

        @Override
        public void onDiscoveryStopped(String type) {
        }

        @Override
        public void onStartDiscoveryFailed(String type, int errorCode) {
            controlLog.write("start discovery failed " + type + " code=" + errorCode);
            if (pairing) pairingListener = null;
            else if (connectListener == this) connectListener = null;
            wakeAfter(30_000);
        }

        @Override
        public void onStopDiscoveryFailed(String type, int errorCode) {
        }
    }
}
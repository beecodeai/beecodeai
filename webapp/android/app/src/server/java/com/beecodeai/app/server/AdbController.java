package com.beecodeai.app.server;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.provider.Settings;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * 通过系统「无线调试」控制本机 adb：mDNS 发现随机端口、配对、连接、状态。
 *
 * 端口每次开启无线调试都会变，所以不让用户抄端口；配对密钥落在运行时 HOME，
 * 配对一次之后重启只需重新打开无线调试。
 */
final class AdbController {
    private static final String TAG = "BeeAdb";

    static final String STATE_NOT_READY = "not_ready";
    static final String STATE_OFF = "off";
    static final String STATE_WAITING_PAIR = "waiting_pair";
    static final String STATE_CONNECTED = "connected";
    static final String STATE_DISCONNECTED = "disconnected";
    /** 用户在本机页主动关闭设备控制；重启后保持关闭，直到用户再开启。 */
    static final String STATE_DISABLED = "disabled";

    private static final String PAIRING_SERVICE = "_adb-tls-pairing._tcp";
    private static final String CONNECT_SERVICE = "_adb-tls-connect._tcp";
    private static final long RETRY_INTERVAL_MS = 30_000L;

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
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    // 发现器会在主线程回调和 worker 重启之间交叉读写，volatile 保证过期回调能看到新实例。
    private volatile DiscoveryListener pairingListener;
    private volatile DiscoveryListener connectListener;
    private volatile String pairHost;
    private volatile int pairPort;
    private volatile long pairSeenAt;
    private volatile String connectHost;
    private volatile int connectPort;
    private volatile long lastConnectAttempt;
    private volatile long lastStateCheck;
    private volatile long lastDiscoveryRestart;
    private volatile String lastError = "";
    private volatile boolean connected;
    /** 用户主动关闭：断连且不自动重连，状态持久化。 */
    private volatile boolean disabled;
    /** 已确认连上的目标（127.0.0.1:端口）。无线调试重开后 adb server 里会残留旧连接，
     *  不带 -s 的 get-state 会因多个设备失败，所以状态检查要认准这一个目标。 */
    private volatile String connectedTarget;
    /** 已经写进 adbTargetFile 的目标；和 connectedTarget 不同才落盘。 */
    private String publishedTarget;
    private volatile boolean busy;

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
        // 进程重启后旧目标可能已经失效，先清掉；真正连上后再写。
        syncTarget();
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

    void startDiscovery() {
        if (!available() || nsdManager == null || disabled) return;
        if (pairingListener == null) {
            pairingListener = new DiscoveryListener(PAIRING_SERVICE, true);
            try {
                nsdManager.discoverServices(PAIRING_SERVICE, NsdManager.PROTOCOL_DNS_SD, pairingListener);
            } catch (Exception error) {
                Log.w(TAG, "pairing discovery failed", error);
                pairingListener = null;
            }
        }
        if (connectListener == null) {
            connectListener = new DiscoveryListener(CONNECT_SERVICE, false);
            try {
                nsdManager.discoverServices(CONNECT_SERVICE, NsdManager.PROTOCOL_DNS_SD, connectListener);
            } catch (Exception error) {
                Log.w(TAG, "connect discovery failed", error);
                connectListener = null;
            }
        }
    }

    /** 由界面每秒调用；force=true 时立即尝试连接。 */
    void refresh(boolean force) {
        refreshState(force);
        syncTarget();
    }

    private void refreshState(boolean force) {
        if (!available()) {
            state = STATE_NOT_READY;
            lastError = "";
            return;
        }
        if (disabled) {
            state = STATE_DISABLED;
            lastError = "";
            return;
        }
        if (pairPort > 0 && System.currentTimeMillis() - pairSeenAt > 300_000L) {
            pairPort = 0;
            pairHost = null;
        }
        boolean wireless = wirelessDebuggingEnabled();
        if (!wireless) {
            state = STATE_OFF;
            lastError = "";
            connected = false;
            connectedTarget = null;
            return;
        }
        if (!connected) checkState(force);
        if (connected) {
            state = STATE_CONNECTED;
            lastError = "";
            return;
        }
        if (pairPort > 0) {
            state = STATE_WAITING_PAIR;
            return;
        }
        state = STATE_DISCONNECTED;
        connectIfPossible(force);
    }

    /** 用户关闭设备控制：断开当前连接，停止自动重连，并记住关闭状态。 */
    void disable() {
        final String target = connectedTarget;
        disabled = true;
        prefs.edit().putBoolean("disabled", true).apply();
        pairPort = 0;
        pairHost = null;
        connected = false;
        connectedTarget = null;
        state = STATE_DISABLED;
        lastError = "";
        syncTarget();
        if (target != null) {
            busy = true;
            worker.execute(() -> {
                try {
                    exec("disconnect", target);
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
        lastConnectAttempt = 0;
        startDiscovery();
        refresh(true);
    }

    private boolean wirelessDebuggingEnabled() {
        try {
            return Settings.Global.getInt(context.getContentResolver(), "adb_wifi_enabled", 0) == 1;
        } catch (Exception error) {
            return false;
        }
    }

    /** 任何一条 adb 命令都会拉起 server，重连和配对之后都要回读真实状态，不能靠我们自己的标志位。 */
    private void checkState(boolean force) {
        if (busy) return;
        long now = System.currentTimeMillis();
        if (!force && now - lastStateCheck < 3000L) return;
        lastStateCheck = now;
        busy = true;
        worker.execute(() -> {
            try {
                String target = connectedTarget;
                boolean ok = target != null ? isDevice(target) : "device".equals(exec("get-state").trim());
                connected = ok;
                if (!ok) connectedTarget = null;
                if (ok) {
                    if (connectedTarget == null) {
                        // 有时只有 get-state 能查到 device、没有记录 target；补一次 serial，
                        // 否则技能拿不到 -s 参数。带空格的错误输出不当作 serial。
                        String serial = exec("get-serialno").trim();
                        if (!serial.isEmpty() && serial.indexOf(' ') < 0 && !"unknown".equals(serial)) {
                            connectedTarget = serial;
                        }
                    }
                    lastError = "";
                    prefs.edit().putBoolean("paired", true).apply();
                }
            } catch (Exception error) {
                lastError = String.valueOf(error);
            } finally {
                syncTarget();
                busy = false;
            }
        });
    }

    private void connectIfPossible(boolean force) {
        if (disabled || connectPort <= 0 || connectHost == null || busy) return;
        long now = System.currentTimeMillis();
        if (!force && now - lastConnectAttempt < RETRY_INTERVAL_MS) return;
        lastConnectAttempt = now;
        busy = true;
        final String target = "127.0.0.1:" + connectPort;
        worker.execute(() -> {
            try {
                String connectOutput = exec("connect", target);
                if (isDevice(target)) {
                    connected = true;
                    connectedTarget = target;
                    AdbController.state = STATE_CONNECTED;
                    lastError = "";
                } else {
                    connected = false;
                    connectedTarget = null;
                    // 原始 adb 输出只进日志；界面看到的应该是能行动的状态。
                    Log.w(TAG, "connect failed: " + connectOutput.trim());
                    lastError = "连接服务未就绪，正在重试…";
                    restartConnectDiscovery();
                }
            } catch (Exception error) {
                Log.w(TAG, "connect threw", error);
                lastError = "连接服务未就绪，正在重试…";
                restartConnectDiscovery();
            } finally {
                syncTarget();
                busy = false;
            }
        });
    }

    /**
     * 无线调试重新打开后端口会变，而 NsdManager 可能还拿着上一轮的解析结果。
     * 连接失败时丢掉旧端口、重启一次发现，避免一直拿过期端口重试。
     */
    private void restartConnectDiscovery() {
        long now = System.currentTimeMillis();
        if (nsdManager == null || now - lastDiscoveryRestart < 3000L) return;
        lastDiscoveryRestart = now;
        DiscoveryListener previous = connectListener;
        connectListener = null;
        connectHost = null;
        connectPort = 0;
        if (previous != null) {
            try {
                nsdManager.stopServiceDiscovery(previous);
            } catch (Exception error) {
                Log.w(TAG, "stop connect discovery failed", error);
            }
        }
        DiscoveryListener next = new DiscoveryListener(CONNECT_SERVICE, false);
        connectListener = next;
        try {
            nsdManager.discoverServices(CONNECT_SERVICE, NsdManager.PROTOCOL_DNS_SD, next);
        } catch (Exception error) {
            Log.w(TAG, "restart connect discovery failed", error);
            if (connectListener == next) connectListener = null;
        }
    }

    void pair(String code, Runnable onDone) {
        if (disabled) return;
        final String host = "127.0.0.1";
        final int port = pairPort;
        if (host == null || port <= 0) {
            lastError = "没发现配对服务，先点「使用配对码配对设备」";
            if (onDone != null) onDone.run();
            return;
        }
        busy = true;
        worker.execute(() -> {
            try {
                String pairOutput = exec("pair", host + ":" + port, code);
                if (pairOutput.contains("Successfully paired")) {
                    prefs.edit().putBoolean("paired", true).apply();
                    pairPort = 0;
                    pairHost = null;
                    lastError = "配对成功，正在连接…";
                    // 配对握手成功后还要连上调试端口：旧解析结果可能已被无线调试重开作废，
                    // 这里重新发现一次，再等解析到新端口后立刻连接。
                    restartConnectDiscovery();
                    for (int i = 0; i < 12 && !connected; i++) {
                        int connectPortNow = connectPort;
                        if (connectPortNow > 0) {
                            String target = "127.0.0.1:" + connectPortNow;
                            String connectOutput = exec("connect", target);
                            if (isDevice(target)) {
                                connected = true;
                                connectedTarget = target;
                                AdbController.state = STATE_CONNECTED;
                                lastError = "";
                                break;
                            }
                            Log.w(TAG, "connect after pair failed: " + connectOutput.trim());
                            restartConnectDiscovery();
                        }
                        try {
                            Thread.sleep(300);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    }
                    if (!connected) lastError = "配对成功，连接服务未就绪，正在重试…";
                } else {
                    Log.w(TAG, "pair failed: " + pairOutput.trim());
                    lastError = "配对失败：配对码可能已过期，请重新打开配对弹窗";
                    // 这一轮的配对端口已经消费掉，别让下一次重试拿着旧端口再失败一次；
                    // 清掉后重试会等 mDNS 重新发现新弹窗的端口。
                    pairPort = 0;
                    pairHost = null;
                }
            } catch (Exception error) {
                lastError = String.valueOf(error);
            } finally {
                syncTarget();
                busy = false;
                if (onDone != null) onDone.run();
            }
        });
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
            // renameTo 对已存在的目标不一定覆盖；删掉再试一次，失败就保留旧目标不动。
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
        return "device".equals(exec("-s", target, "get-state").trim());
    }

    /** 读线程先启动，主线程只等 waitFor；adb 不退出时不会先卡在 readAll。 */
    private String exec(String... args) {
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
            if (!process.waitFor(20, TimeUnit.SECONDS)) {
                process.destroy();
                reader.join(500);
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


    /** 每条 mDNS 服务一个发现器；解析出来的 host/port 按服务类型存。 */
    private final class DiscoveryListener implements NsdManager.DiscoveryListener {
        private final String serviceType;
        private final boolean pairing;

        DiscoveryListener(String serviceType, boolean pairing) {
            this.serviceType = serviceType;
            this.pairing = pairing;
        }

        @Override
        public void onDiscoveryStarted(String type) {
            Log.i(TAG, "discovery started: " + type);
        }

        @Override
        public void onServiceFound(NsdServiceInfo info) {
            try {
                nsdManager.resolveService(info, new NsdManager.ResolveListener() {
                    @Override
                    public void onResolveFailed(NsdServiceInfo failed, int errorCode) {
                        Log.w(TAG, "resolve failed " + failed.getServiceName() + " code=" + errorCode);
                    }

                    @Override
                    public void onServiceResolved(NsdServiceInfo resolved) {
                        // 被重启掉的旧发现器仍可能回调，别拿过期结果覆盖新端口。
                        if (!pairing && connectListener != DiscoveryListener.this) return;
                        if (disabled) return;
                        InetAddress address = resolved.getHost();
                        if (address == null) return;
                        String actualHost = address.getHostAddress();
                        String host = "127.0.0.1";
                        int port = resolved.getPort();
                        if (pairing) {
                            pairHost = host;
                            pairPort = port;
                            pairSeenAt = System.currentTimeMillis();
                            lastError = "";
                            state = STATE_WAITING_PAIR;
                        } else {
                            connectHost = host;
                            connectPort = port;
                            connectIfPossible(true);
                        }
                        Log.i(TAG, "resolved " + serviceType + " " + actualHost + ":" + port);
                    }
                });
            } catch (Exception error) {
                Log.w(TAG, "resolve threw", error);
            }
        }

        @Override
        public void onServiceLost(NsdServiceInfo info) {
            // 配对弹窗被切走时服务会消失，但端口可能还开着；保留 5 分钟再过期。
        }

        @Override
        public void onDiscoveryStopped(String type) {
        }

        @Override
        public void onStartDiscoveryFailed(String type, int errorCode) {
            Log.w(TAG, "start discovery failed " + type + " code=" + errorCode);
            if (pairing) pairingListener = null;
            else if (connectListener == this) connectListener = null;
        }

        @Override
        public void onStopDiscoveryFailed(String type, int errorCode) {
        }
    }
}

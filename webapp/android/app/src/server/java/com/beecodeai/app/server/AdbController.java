package com.beecodeai.app.server;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.net.InetAddress;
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

    static final int NOTIFICATION_ID = 44527;
    private static final String CHANNEL_ID = "beecodeai-adb";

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
    private final NsdManager nsdManager;
    private final SharedPreferences prefs;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    private DiscoveryListener pairingListener;
    private DiscoveryListener connectListener;
    private volatile String pairHost;
    private volatile int pairPort;
    private volatile long pairSeenAt;
    private volatile String connectHost;
    private volatile int connectPort;
    private volatile long lastConnectAttempt;
    private volatile long lastStateCheck;
    private volatile String lastError = "";
    private volatile boolean connected;
    private volatile boolean busy;
    private volatile boolean pairingNotified;

    static volatile String state = STATE_OFF;

    private AdbController(Context context) {
        this.context = context;
        this.runtimeRoot = RuntimeInstaller.runtimeDir(context);
        this.dataRoot = new File(context.getFilesDir(), "data");
        this.adbBinary = new File(runtimeRoot, "usr/bin/adb");
        this.nsdManager = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
        this.prefs = context.getSharedPreferences("beecodeai_adb", Context.MODE_PRIVATE);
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
        if (!available() || nsdManager == null) return;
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
        if (!available()) {
            state = STATE_NOT_READY;
            lastError = "";
            hidePairCodeNotification();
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
            hidePairCodeNotification();
            return;
        }
        if (!connected) checkState(force);
        if (connected) {
            state = STATE_CONNECTED;
            lastError = "";
            hidePairCodeNotification();
            return;
        }
        if (pairPort > 0) {
            state = STATE_WAITING_PAIR;
            return;
        }
        state = STATE_DISCONNECTED;
        hidePairCodeNotification();
        connectIfPossible(force);
    }

    /** 配对弹窗一失焦端口就关，所以配对码只能从通知的分支回复填，不能切回本应用。 */
    private void showPairCodeNotification() {
        if (Build.VERSION.SDK_INT >= 33
                && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        manager.createNotificationChannel(new NotificationChannel(
                CHANNEL_ID, "设备控制", NotificationManager.IMPORTANCE_HIGH));
        Intent intent = new Intent(context, PairCodeActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION);
        PendingIntent pendingIntent = PendingIntent.getActivity(context, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setContentTitle("输入配对码")
                .setContentText("点这里填写「无线调试」里的 6 位数字")
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .build();
        manager.notify(NOTIFICATION_ID, notification);
        pairingNotified = true;
    }

    private void hidePairCodeNotification() {
        if (!pairingNotified) return;
        pairingNotified = false;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) manager.cancel(NOTIFICATION_ID);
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
                boolean ok = "device".equals(exec("get-state").trim());
                connected = ok;
                if (ok) {
                    lastError = "";
                    prefs.edit().putBoolean("paired", true).apply();
                }
            } catch (Exception error) {
                lastError = String.valueOf(error);
            } finally {
                busy = false;
            }
        });
    }

    private void connectIfPossible(boolean force) {
        if (connectPort <= 0 || connectHost == null || busy) return;
        long now = System.currentTimeMillis();
        if (!force && now - lastConnectAttempt < RETRY_INTERVAL_MS) return;
        lastConnectAttempt = now;
        busy = true;
        final String target = connectHost + ":" + connectPort;
        worker.execute(() -> {
            try {
                String connectOutput = exec("connect", target);
                if ("device".equals(exec("get-state").trim())) {
                    connected = true;
                    AdbController.state = STATE_CONNECTED;
                    lastError = "";
                } else {
                    connected = false;
                    lastError = connectOutput.trim();
                }
            } catch (Exception error) {
                lastError = String.valueOf(error);
            } finally {
                busy = false;
            }
        });
    }

    void pair(String code, Runnable onDone) {
        final String host = pairHost;
        final int port = pairPort;
        if (host == null || port <= 0) {
            lastError = "没发现配对服务，请在无线调试里点「使用配对码配对设备」";
            if (onDone != null) onDone.run();
            return;
        }
        busy = true;
        worker.execute(() -> {
            try {
                String pairOutput = exec("pair", host + ":" + port, code);
                if (pairOutput.contains("Successfully paired")) {
                    prefs.edit().putBoolean("paired", true).apply();
                    lastError = "";
                    pairPort = 0;
                    pairHost = null;
                    String connectOutput = exec("connect", connectHost + ":" + connectPort);
                    connected = "device".equals(exec("get-state").trim());
                    lastError = connected ? "" : connectOutput.trim();
                } else {
                    Log.w(TAG, "pair failed: " + pairOutput.trim());
                    lastError = "配对失败：配对码可能已过期，请重新打开配对弹窗";
                }
            } catch (Exception error) {
                lastError = String.valueOf(error);
            } finally {
                busy = false;
                if (onDone != null) onDone.run();
            }
        });
    }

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
            String output = readAll(process.getInputStream());
            if (!process.waitFor(20, TimeUnit.SECONDS)) {
                process.destroy();
                return "adb 命令超时";
            }
            return output;
        } catch (Exception error) {
            if (process != null) process.destroy();
            return String.valueOf(error);
        }
    }

    private static String readAll(InputStream input) {
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8 * 1024];
            int n;
            while ((n = in.read(buffer)) > 0) {
                out.write(buffer, 0, n);
                if (out.size() > 16 * 1024) break;
            }
            return out.toString("UTF-8");
        } catch (Exception error) {
            return "";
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
                        InetAddress address = resolved.getHost();
                        if (address == null) return;
                        String host = address.getHostAddress();
                        int port = resolved.getPort();
                        if (pairing) {
                            pairHost = host;
                            pairPort = port;
                            pairSeenAt = System.currentTimeMillis();
                            lastError = "";
                            state = STATE_WAITING_PAIR;
                            showPairCodeNotification();
                        } else {
                            connectHost = host;
                            connectPort = port;
                            connectIfPossible(true);
                        }
                        Log.i(TAG, "resolved " + serviceType + " " + host + ":" + port);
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
            else connectListener = null;
        }

        @Override
        public void onStopDiscoveryFailed(String type, int errorCode) {
        }
    }
}

package com.beecodeai.app.server;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.TimeUnit;

/** Foreground supervisor for the bundled phone server runtime. */
public class ServerRuntimeService extends Service {
    private static final String TAG = "BeeServerRuntime";
    private static final String CHANNEL_ID = "beecodeai-server";
    private static final int NOTIFICATION_ID = 44509;
    private static final String ACTION_START = "com.beecodeai.app.server.START";

    public static final String STATE_IDLE = "idle";
    public static final String STATE_INSTALLING = "installing";
    public static final String STATE_READY = "ready";
    public static final String STATE_RUNNING = "running";
    public static final String STATE_FAILED = "failed";

    /** 控制面读取的运行状态；只在主进程内使用。 */
    public static volatile String state = STATE_IDLE;
    public static volatile String detail = "";

    public static void setFailure(String message) {
        state = STATE_FAILED;
        detail = message;
    }

    public static void markStopped() {
        state = STATE_IDLE;
        detail = "";
    }

    /** 停止运行环境：先杀掉本服务启动的进程，避免 PG/Server 变成占端口的孤儿。 */
    public static void stopRuntime() {
        cancelled = true;
        killChildren();
        markStopped();
    }

    private static final Set<Process> CHILDREN = Collections.synchronizedSet(new HashSet<>());
    /** 用户停止后，正在跑的自检/初始化不再把状态改回就绪。 */
    private static volatile boolean cancelled;

    private static void killChildren() {
        List<Process> children;
        synchronized (CHILDREN) {
            children = new ArrayList<>(CHILDREN);
            CHILDREN.clear();
        }
        for (Process child : children) {
            child.destroyForcibly();
        }
    }

    private PowerManager.WakeLock wakeLock;
    private Thread worker;

    public static void start(Context context) {
        Intent intent = new Intent(context, ServerRuntimeService.class);
        intent.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "手机服务端", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("保持手机服务端运行");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BeeCodeAI:ServerRuntime");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(NOTIFICATION_ID, notification("正在准备运行环境…"));
        cancelled = false;
        if (worker == null) {
            worker = new Thread(this::runRuntime, "bee-server-runtime");
            worker.start();
        }
        return START_STICKY;
    }

    private Notification notification(String text) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        return builder
                .setContentTitle("艺爪编程·手机服务端")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setOngoing(true)
                .build();
    }

    private void updateNotification(String text) {
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        manager.notify(NOTIFICATION_ID, notification(text));
    }

    private void runRuntime() {
        state = STATE_INSTALLING;
        detail = "正在准备运行环境…";
        File logFile = new File(getFilesDir(), "runtime-spike.log");
        try (FileOutputStream log = new FileOutputStream(logFile, true)) {
            writeLog(log, "\n===== start " + now() + " =====");
            File root = RuntimeInstaller.ensureInstalled(this);
            File dataRoot = new File(getFilesDir(), "data");
            File home = new File(dataRoot, "home");
            File tmp = new File(dataRoot, "tmp");
            home.mkdirs(); tmp.mkdirs();
            home.setReadable(true, true); home.setWritable(true, true); home.setExecutable(true, true);
            tmp.setReadable(true, true); tmp.setWritable(true, true); tmp.setExecutable(true, true);
            writeLog(log, "runtime=" + root.getAbsolutePath());
            updateNotification("运行环境已就绪，正在自检…");

            // 自检命令用相对 runtime 根的短路径，日志里只出现一次完整路径。
            String[][] checks = {
                    {"usr/bin/node", "-v"},
                    {"usr/bin/bun", "--version"},
                    {"usr/bin/postgres", "--version"},
                    {"usr/bin/bash", "-c", "echo \"bash $BASH_VERSION\""},
                    {"usr/bin/git", "--version"},
            };
            for (String[] check : checks) {
                writeLog(log, "\n$ " + String.join(" ", check));
                int code = run(check, root, log);
                writeLog(log, "exit=" + code);
            }
            File pgData = new File(dataRoot, "home/pgdata");
            if (!new File(pgData, "PG_VERSION").isFile()) {
                String[] initdb = {
                        new File(root, "usr/bin/initdb").getAbsolutePath(),
                        "-D", pgData.getAbsolutePath(), "-U", "bee", "--auth=trust",
                        "-L", new File(root, "usr/share/postgresql").getAbsolutePath(),
                        "--no-locale", "--no-sync"
                };
                writeLog(log, "\n$ " + String.join(" ", initdb));
                int code = run(initdb, root, log);
                writeLog(log, "initdb exit=" + code);
                if (cancelled) return;
                if (code != 0) {
                    setFailure("数据库初始化失败（PostgreSQL 在 Android 上无法启动）");
                    updateNotification("数据库启动失败");
                    return;
                }
            }
            if (cancelled) return;
            state = STATE_READY;
            detail = "Node、Bun、PostgreSQL、Git 已安装";
            writeLog(log, "done " + now());
            updateNotification("运行环境已就绪");
        } catch (Throwable error) {
            if (cancelled) return;
            Log.e(TAG, "runtime failed", error);
            setFailure(String.valueOf(error));
            try (FileOutputStream log = new FileOutputStream(logFile, true)) {
                writeLog(log, "FATAL " + error);
            } catch (Exception ignored) {
            }
            updateNotification("运行环境启动失败，请查看日志");
        } finally {
            worker = null;
        }
    }

    private int run(String[] command, File root, FileOutputStream log) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.redirectErrorStream(true);
        builder.directory(root);
        builder.environment().putAll(runtimeEnvironment(root, new File(getFilesDir(), "data")));
        Process process = builder.start();
        CHILDREN.add(process);
        Thread readerThread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) writeLog(log, line);
            } catch (Exception ignored) {
            }
        }, "bee-runtime-output");
        readerThread.setDaemon(true);
        readerThread.start();
        try {
            if (!process.waitFor(90, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                writeLog(log, "TIMEOUT");
                return 124;
            }
            return process.exitValue();
        } finally {
            CHILDREN.remove(process);
        }
    }

    /**
     * 运行时进程统一环境：self-check / PG / Server / daemon 共用，避免各自漏设。
     * Android 没有系统 CA 目录，Node（SSL_CERT_FILE）、curl（CURL_CA_BUNDLE）、
     * git（GIT_SSL_CAINFO）都要显式指向运行时自带的证书，否则 HTTPS 全部握手失败。
     */
    private java.util.Map<String, String> runtimeEnvironment(File root, File dataRoot) {
        String prefix = new File(root, "usr").getAbsolutePath();
        String cert = new File(root, "usr/etc/tls/cert.pem").getAbsolutePath();
        java.util.Map<String, String> env = new java.util.HashMap<>();
        env.put("HOME", new File(dataRoot, "home").getAbsolutePath());
        env.put("PREFIX", prefix);
        env.put("PATH", prefix + "/bin:/system/bin");
        env.put("LD_LIBRARY_PATH", prefix + "/lib");
        env.put("TMPDIR", new File(dataRoot, "tmp").getAbsolutePath());
        env.put("PGDATA", new File(dataRoot, "home/pgdata").getAbsolutePath());
        env.put("SSL_CERT_FILE", cert);
        env.put("CURL_CA_BUNDLE", cert);
        env.put("GIT_SSL_CAINFO", cert);
        return env;
    }

    private static void writeLog(FileOutputStream log, String line) {
        try {
            log.write((line + "\n").getBytes(StandardCharsets.UTF_8));
            log.flush();
        } catch (Exception ignored) {
        }
    }

    private static String now() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
    }

    @Override
    public void onDestroy() {
        killChildren();
        worker = null;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
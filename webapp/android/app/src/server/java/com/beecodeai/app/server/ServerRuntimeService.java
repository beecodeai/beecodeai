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
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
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
            updateNotification("正在启动数据库…");
            detail = "正在启动数据库…";
            startPostgres(root, dataRoot, log);
            if (!waitForPort("127.0.0.1", 5432, 60_000)) {
                setFailure("数据库未能在 60 秒内就绪，请查看日志");
                updateNotification("数据库启动超时");
                return;
            }
            if (cancelled) return;
            writeLog(log, "postgres ready on 127.0.0.1:5432");

            updateNotification("正在启动服务…");
            detail = "正在启动服务…";
            String bootstrapCode = bootstrapCode(dataRoot);
            startServer(root, dataRoot, bootstrapCode, log);
            if (!waitForHealth(9630, 90_000)) {
                setFailure("服务未能在 90 秒内就绪，请查看日志");
                updateNotification("服务启动超时");
                return;
            }
            if (cancelled) return;
            state = STATE_RUNNING;
            detail = "服务已启动 · 首次登录码 " + bootstrapCode;
            writeLog(log, "server ready on 127.0.0.1:9630, bootstrap code " + bootstrapCode);
            updateNotification("服务已启动");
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

    /** 启动 PostgreSQL；进程常驻，日志写入 data/pg.log。 */
    private void startPostgres(File root, File dataRoot, FileOutputStream log) throws Exception {
        File pgData = new File(dataRoot, "home/pgdata");
        ProcessBuilder builder = new ProcessBuilder(
                new File(root, "usr/bin/postgres").getAbsolutePath(),
                "-D", pgData.getAbsolutePath(),
                "-p", "5432",
                "-c", "listen_addresses=127.0.0.1",
                "-c", "unix_socket_directories=");
        builder.directory(root);
        builder.redirectErrorStream(true);
        builder.redirectOutput(ProcessBuilder.Redirect.appendTo(new File(dataRoot, "pg.log")));
        builder.environment().putAll(runtimeEnvironment(root, dataRoot));
        Process process = builder.start();
        CHILDREN.add(process);
        writeLog(log, "postgres started");
    }

    /** 启动 Server；日志写入 data/server.log，常驻。 */
    private void startServer(File root, File dataRoot, String bootstrapCode, FileOutputStream log)
            throws Exception {
        File secretFile = new File(dataRoot, "server-secret");
        String secret = readOrCreateSecret(secretFile);
        File attachments = new File(dataRoot, "attachments");
        attachments.mkdirs();
        ProcessBuilder builder = new ProcessBuilder(
                new File(root, "usr/bin/node").getAbsolutePath(),
                new File(root, "server/dist/index.js").getAbsolutePath());
        builder.directory(root);
        builder.redirectErrorStream(true);
        builder.redirectOutput(ProcessBuilder.Redirect.appendTo(new File(dataRoot, "server.log")));
        java.util.Map<String, String> env = runtimeEnvironment(root, dataRoot);
        env.put("BEECODEAI_SERVER_DATABASE_URL", "postgresql://bee@127.0.0.1:5432/postgres");
        env.put("BEECODEAI_SERVER_HOST", "0.0.0.0");
        env.put("BEECODEAI_SERVER_PORT", "9630");
        env.put("BEECODEAI_SERVER_PUBLIC_URL", "http://127.0.0.1:9630");
        env.put("BEECODEAI_SERVER_INTERNAL_URL", "http://127.0.0.1:9630");
        env.put("BEECODEAI_SERVER_WEB_ROOT", new File(root, "web").getAbsolutePath());
        env.put("BEECODEAI_SERVER_SECRET_KEY", secret);
        env.put("BEECODEAI_SERVER_ATTACHMENT_DIR", attachments.getAbsolutePath());
        env.put("BEECODEAI_SERVER_BOOTSTRAP_CODE", bootstrapCode);
        env.put("BEECODEAI_SERVER_ENV", "prod");
        builder.environment().putAll(env);
        Process process = builder.start();
        CHILDREN.add(process);
        writeLog(log, "server started");
    }

    /** 首次登录码：生成一次后落盘，后续启动复用。 */
    private String bootstrapCode(File dataRoot) throws Exception {
        File file = new File(dataRoot, "bootstrap-code");
        if (file.isFile()) {
            String existing = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            if (existing.length() == 8) return existing;
        }
        String alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        StringBuilder code = new StringBuilder();
        java.security.SecureRandom random = new java.security.SecureRandom();
        for (int i = 0; i < 8; i++) code.append(alphabet.charAt(random.nextInt(alphabet.length())));
        java.nio.file.Files.write(file.toPath(), code.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return code.toString();
    }

    private String readOrCreateSecret(File file) throws Exception {
        if (file.isFile()) {
            String existing = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            if (existing.length() >= 32) return existing;
        }
        byte[] bytes = new byte[32];
        new java.security.SecureRandom().nextBytes(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : bytes) hex.append(String.format(Locale.US, "%02x", b));
        java.nio.file.Files.write(file.toPath(), hex.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return hex.toString();
    }

    private boolean waitForPort(String host, int port, long timeoutMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (cancelled) return false;
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress(host, port), 1000);
                return true;
            } catch (Exception ignored) {
                Thread.sleep(500);
            }
        }
        return false;
    }

    private boolean waitForHealth(int port, long timeoutMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (cancelled) return false;
            try {
                HttpURLConnection connection = (HttpURLConnection) new URL(
                        "http://127.0.0.1:" + port + "/api/server/health").openConnection();
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setConnectTimeout(2000);
                connection.setReadTimeout(3000);
                connection.setRequestProperty("content-type", "application/json");
                try (OutputStream body = connection.getOutputStream()) {
                    body.write("{}".getBytes(StandardCharsets.UTF_8));
                }
                if (connection.getResponseCode() == 200) return true;
            } catch (Exception ignored) {
            }
            Thread.sleep(1000);
        }
        return false;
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
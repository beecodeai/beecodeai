package com.beecodeai.prodcore;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * The one foreground service (:server). It starts and binds :db with BIND_IMPORTANT, waits
 * for the bridge, then starts the Server VM in this process.
 *
 * Lifecycle contract:
 *  - START is idempotent: a second START logs and does nothing (NativeHost also refuses a
 *    second VM with EEXIST, so neither layer can report a false success).
 *  - :db death -> exponential backoff restart (1s..30s); 5 consecutive failures stop and
 *    leave the reason in status.json.
 *  - :server VM unexpected exit -> STICKY restart, counted in runtime/server-failures;
 *    5 consecutive failures stop and report instead of looping forever.
 */
public class ServerService extends Service {
    private static final String TAG = "ProdCore";
    private static final String CHANNEL_ID = "prodcore";
    private static final int NOTIFICATION_ID = 44520;

    public static final String ACTION_START = "com.beecodeai.prodcore.START";
    public static final String ACTION_STOP = "com.beecodeai.prodcore.STOP";
    public static final String ACTION_STATUS = "com.beecodeai.prodcore.STATUS";
    public static final String ACTION_BACKUP = "com.beecodeai.prodcore.BACKUP";
    public static final String ACTION_RESTORE = "com.beecodeai.prodcore.RESTORE";
    public static final String ACTION_CRASH_SERVER = "com.beecodeai.prodcore.CRASH_SERVER";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean started;
    private boolean dbBound;
    private boolean binding;
    private boolean serverStarted;
    private boolean stopping;
    private int dbFailures;
    private String state = "idle";
    private String detail = "";
    private String lastAction = "";
    /** Last health result; only background threads may perform network I/O. */
    private volatile int lastHealth = 0;
    private ServiceConnection dbConnection;

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "本机服务", NotificationManager.IMPORTANCE_LOW);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
        startForeground(NOTIFICATION_ID, notification("服务启动中"));
        Log.i(TAG, "server service onCreate pid=" + Process.myPid());
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // A sticky restart arrives with a null Intent: that means relaunch, not "status".
        if (intent == null) {
            if (!started) {
                started = true;
                launch();
            }
            return START_STICKY;
        }
        String action = String.valueOf(intent.getAction());
        Log.i(TAG, "onStartCommand " + action + " pid=" + Process.myPid());
        if (ACTION_START.equals(action)) {
            if (started) {
                Log.i(TAG, "duplicate START ignored state=" + state);
                lastAction = "duplicate-start-ignored";
                new Thread(this::refreshStatus, "status").start();
                return START_STICKY;
            }
            started = true;
            launch();
        } else if (ACTION_STOP.equals(action)) {
            shutdown();
        } else if (ACTION_STATUS.equals(action)) {
            new Thread(this::refreshStatus, "status").start();
        } else if (ACTION_BACKUP.equals(action)) {
            final String path = intent.getStringExtra("path");
            new Thread(() -> backup(path), "backup").start();
        } else if (ACTION_RESTORE.equals(action)) {
            final String path = intent.getStringExtra("path");
            new Thread(() -> restore(path), "restore").start();
        } else if (ACTION_CRASH_SERVER.equals(action)) {
            Log.w(TAG, "debug crash: killing :server pid=" + Process.myPid());
            Process.killProcess(Process.myPid());
        }
        return START_STICKY;
    }

    private void launch() {
        state = "starting";
        detail = "";
        updateNotification("服务启动中");
        try {
            new File(AssetInstaller.appRoot(this), "runtime/stopping").delete();
            AssetInstaller.ensure(this);
        } catch (Exception e) {
            fail("资源解包失败：" + e.getMessage());
            return;
        }
        startDb();
    }

    private void startDb() {
        if (stopping) return;
        Intent intent = new Intent(this, DbService.class).setAction(DbService.ACTION_START);
        startService(intent);
        if (dbBound || binding) return;
        if (dbConnection == null) {
            dbConnection = new ServiceConnection() {
                @Override
                public void onServiceConnected(ComponentName name, IBinder binder) {
                    binding = false;
                    dbBound = true;
                    Log.i(TAG, "db connected");
                    handler.post(ServerService.this::awaitDb);
                }
                @Override
                public void onServiceDisconnected(ComponentName name) {
                    binding = false;
                    dbBound = false;
                    Log.w(TAG, "db disconnected");
                    handler.post(ServerService.this::onDbLost);
                }
            };
        }
        binding = bindService(intent, dbConnection, Context.BIND_IMPORTANT);
        if (!binding) Log.w(TAG, "bindService(:db) returned false");
    }

    private void awaitDb() {
        new Thread(() -> {
            File bridge = new File(AssetInstaller.appRoot(this), "runtime/db.json");
            long deadline = System.currentTimeMillis() + 30000;
            while (System.currentTimeMillis() < deadline && !stopping) {
                JSONObject b = readBridge(bridge);
                if (b != null) {
                    try {
                        int code = get("http://127.0.0.1:" + b.getInt("port") + "/ready", b.getString("token"));
                        if (code == 200) {
                            dbFailures = 0;
                            startServer();
                            writeStatus();
                            return;
                        }
                    } catch (Exception ignored) {
                    }
                }
                sleep(200);
            }
            if (!stopping) fail("数据库进程 30s 内未就绪");
        }, "db-ready").start();
    }

    private void startServer() {
        if (serverStarted || stopping) return;
        File app = AssetInstaller.appRoot(this);
        new File(app, "logs").mkdirs();
        String[] argv = { "bun", "run", new File(app, "bin/server-main.js").getAbsolutePath() };
        int rc = NativeHost.start(argv, new File(app, "logs/server.log").getAbsolutePath());
        Log.i(TAG, "server NativeHost.start rc=" + rc);
        if (rc == -17) {
            lastAction = "duplicate-start-ignored";
            writeStatus();
            return;
        }
        if (rc != 0) {
            fail("Server 启动失败 rc=" + rc);
            return;
        }
        serverStarted = true;
        state = "running";
        updateNotification("服务运行中");
        new Thread(() -> {
            long deadline = System.currentTimeMillis() + 30000;
            while (System.currentTimeMillis() < deadline && !stopping) {
                lastHealth = health();
                if (lastHealth == 200) {
                    detail = "服务就绪";
                    resetServerFailures();
                    Log.i(TAG, "server ready");
                    writeStatus();
                    break;
                }
                sleep(300);
            }
            if (!stopping && lastHealth != 200) fail("Server 30s 内健康检查未通过");
            watchServer();
        }, "server-health").start();
    }

    /** Detect an unexpected VM exit; sticky-restart the process, bounded to 5 in a row. */
    private void watchServer() {
        while (started && !stopping) {
            sleep(2000);
            int st = NativeHost.status();
            if (st == NativeHost.STATE_EXITED || st == NativeHost.STATE_FAILED) {
                if (stopping) return;
                Log.w(TAG, "server VM exited unexpectedly, state=" + NativeHost.stateName(st));
                int failures = bumpServerFailures();
                if (failures >= 5) {
                    fail("Server 连续 " + failures + " 次异常退出：" + NativeHost.lastError());
                } else {
                    Process.killProcess(Process.myPid());
                }
                return;
            }
        }
    }

    private void onDbLost() {
        if (!started || stopping) return;
        dbFailures++;
        if (dbFailures > 5) {
            fail("数据库进程连续 " + dbFailures + " 次异常退出");
            return;
        }
        int delay = Math.min(30000, 1000 << Math.min(dbFailures - 1, 4));
        state = "restarting";
        detail = "数据库进程重启中";
        updateNotification("数据库进程重启中");
        Log.w(TAG, "db lost, restarting in " + delay + "ms (failures=" + dbFailures + ")");
        handler.postDelayed(this::startDb, delay);
    }

    private void backup(String path) {
        try {
            File app = AssetInstaller.appRoot(this);
            File dir = new File(app, "backups");
            dir.mkdirs();
            File out = path != null && !path.isEmpty() ? new File(path)
                    : new File(dir, "backup-" + System.currentTimeMillis() + ".tar");
            JSONObject b = requireBridge();
            JSONObject body = new JSONObject().put("path", out.getAbsolutePath());
            JSONObject res = new JSONObject(postJson("http://127.0.0.1:" + b.getInt("port") + "/backup",
                    b.getString("token"), body.toString()));
            lastAction = "backup " + res.toString();
            detail = lastAction;
            lastHealth = health();
        } catch (Exception e) {
            lastAction = "backup failed: " + e;
            detail = lastAction;
            Log.e(TAG, "backup failed", e);
        }
        writeStatus();
    }

    private void restore(String path) {
        try {
            if (path == null || path.isEmpty()) throw new IOException("path extra is required");
            JSONObject b = requireBridge();
            JSONObject body = new JSONObject().put("path", path);
            JSONObject res = new JSONObject(postJson("http://127.0.0.1:" + b.getInt("port") + "/restore",
                    b.getString("token"), body.toString()));
            lastAction = "restore " + res.toString();
            detail = "已暂存还原包，重启数据库进程后生效";
            lastHealth = health();
        } catch (Exception e) {
            lastAction = "restore failed: " + e;
            detail = lastAction;
            Log.e(TAG, "restore failed", e);
        }
        writeStatus();
    }

    private JSONObject requireBridge() throws Exception {
        JSONObject b = readBridge(new File(AssetInstaller.appRoot(this), "runtime/db.json"));
        if (b == null) throw new IOException("db bridge not ready");
        return b;
    }

    private static JSONObject readBridge(File f) {
        try {
            return new JSONObject(AssetInstaller.readText(f));
        } catch (Exception e) {
            return null;
        }
    }

    private int health() {
        try {
            return get("http://127.0.0.1:9630/api/server/health", null);
        } catch (Exception e) {
            return 0;
        }
    }

    private static int get(String url, String token) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(1000);
        c.setReadTimeout(1000);
        if (token != null) c.setRequestProperty("authorization", "Bearer " + token);
        int code = c.getResponseCode();
        drain(code >= 400 ? c.getErrorStream() : c.getInputStream());
        return code;
    }

    private static String postJson(String url, String token, String body) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("POST");
        c.setConnectTimeout(3000);
        c.setReadTimeout(120000);
        c.setDoOutput(true);
        c.setRequestProperty("content-type", "application/json");
        c.setRequestProperty("authorization", "Bearer " + token);
        try (OutputStream os = c.getOutputStream()) {
            os.write(body.getBytes(StandardCharsets.UTF_8));
        }
        int code = c.getResponseCode();
        String text = read(code >= 400 ? c.getErrorStream() : c.getInputStream());
        if (code >= 400) throw new IOException("HTTP " + code + " " + text);
        return text;
    }

    private static String read(InputStream in) throws IOException {
        if (in == null) return "";
        try (InputStream stream = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = stream.read(buf)) > 0) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static void drain(InputStream in) {
        try {
            read(in);
        } catch (Exception ignored) {
        }
    }

    private void refreshStatus() {
        lastHealth = health();
        writeStatus();
    }

    private void writeStatus() {
        try {
            File app = AssetInstaller.appRoot(this);
            JSONObject o = new JSONObject();
            o.put("state", state);
            o.put("detail", detail);
            o.put("pid", Process.myPid());
            o.put("nativeState", NativeHost.stateName(NativeHost.status()));
            o.put("nativeError", NativeHost.lastError());
            o.put("started", started);
            o.put("serverStarted", serverStarted);
            o.put("dbFailures", dbFailures);
            o.put("lastAction", lastAction);
            o.put("health", lastHealth);
            JSONObject b = readBridge(new File(app, "runtime/db.json"));
            if (b != null) {
                o.put("dbPid", b.optInt("pid"));
                o.put("dbPort", b.optInt("port"));
                o.put("dbWasmMiB", b.optInt("wasmMiB"));
            }
            File status = new File(app, "status.json");
            AssetInstaller.writeText(status, o.toString(2));
        } catch (Exception e) {
            Log.e(TAG, "writeStatus failed", e);
        }
    }

    private int bumpServerFailures() {
        File f = new File(AssetInstaller.appRoot(this), "runtime/server-failures");
        int n = 0;
        try {
            n = Integer.parseInt(AssetInstaller.readText(f).trim());
        } catch (Exception ignored) {
        }
        n++;
        try {
            AssetInstaller.writeText(f, String.valueOf(n));
        } catch (Exception ignored) {
        }
        return n;
    }

    private void resetServerFailures() {
        try {
            AssetInstaller.writeText(new File(AssetInstaller.appRoot(this), "runtime/server-failures"), "0");
        } catch (Exception ignored) {
        }
    }

    private void fail(String message) {
        state = "failed";
        detail = message;
        Log.e(TAG, "FAILED: " + message);
        updateNotification("服务失败：" + message);
        writeStatus();
        if (serverStarted) NativeHost.stop(0);
        try { stopService(new Intent(this, DbService.class)); } catch (Exception ignored) {}
        stopping = true;
        stopSelf();
    }

    private void shutdown() {
        try {
            File dir = new File(AssetInstaller.appRoot(this), "runtime");
            dir.mkdirs();
            AssetInstaller.writeText(new File(dir, "stopping"), String.valueOf(System.currentTimeMillis()));
        } catch (Exception ignored) {
        }
        stopping = true;
        started = false;
        NativeHost.stop(0);
        if (dbBound) {
            try {
                unbindService(dbConnection);
            } catch (Exception ignored) {
            }
            dbBound = false;
        }
        stopService(new Intent(this, DbService.class));
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private Notification notification(String text) {
        return new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("艺爪编程本机服务")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .build();
    }

    private void updateNotification(String text) {
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(text));
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    @Override
    public void onDestroy() {
        Log.i(TAG, "server service onDestroy");
        if (serverStarted) NativeHost.stop(0);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}

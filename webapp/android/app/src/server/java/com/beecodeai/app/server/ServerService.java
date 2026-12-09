package com.beecodeai.app.server;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 在独立受管进程 {@code :server-vm} 里用 libbun 跑 Server bundle。
 *
 * <p>为什么必须单独一个进程：libbun 一个进程只能起一次 VM，而且停止 VM 会结束整个进程
 * （真机实测：请求退出后进程 exit(0)）。放进 :server 会把前台服务、PG、备份、接入器绑定
 * 一起带走，备份导出「停服务 → 导出 → 恢复服务」也起不来第二个 VM。
 *
 * <p>为什么由 {@link ServerRuntimeService} bind：绑定方是前台服务，{@code :server-vm} 进程
 * 随之获得前台优先级；进程被杀/崩溃时绑定方立刻收到 onServiceDisconnected，可以按
 * 「只重拉一次」处理，与 :daemon / :search / :browser 同一条规则。
 *
 * <p>argv/env 由绑定方算好传进来：端口、PUBLIC_URL、数据库地址都以 :server 的
 * {@code RuntimePorts.current()} 为准，在 VM 进程里重算会拿到首选值。
 */
public class ServerService extends Service {
    public static final String EXTRA_ARGV = "argv";
    public static final String EXTRA_ENVP = "envp";
    public static final String EXTRA_LOG = "log";
    public static final String EXTRA_CWD = "cwd";
    /** 要 System.load 的宿主库（libbunhost.so）。 */
    public static final String EXTRA_HOST = "host";
    /** 宿主 dlopen 的运行时（libbun.so）。两个库不能混：宿主只导出 JNI，运行时才有 bun_embed_*。 */
    public static final String EXTRA_LIB = "lib";

    private static final String TAG = "BeeServerVm";
    /** 主动停止时给 Server 的 drain 预算；超时再兜底强制退出。 */
    private static final long STOP_TIMEOUT_MS = 3_000L;
    /** VM 起不来的判定窗口：够 dlopen + Bun 初始化，又不至于让界面一直停在「启动中」。 */
    private static final long START_TIMEOUT_MS = 15_000L;

    private final IBinder binder = new LocalBinder();
    private volatile boolean started;
    private volatile boolean loaded;
    private volatile String logPath;

    /** 只有本进程自己用（绑定方只监听连接状态）。 */
    public final class LocalBinder extends Binder {
        public ServerService service() {
            return ServerService.this;
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        startFromIntent(intent);
        return binder;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startFromIntent(intent);
        // 进程被系统回收后不要自动重建：重建出来没有 argv/env，只会起一个空壳。
        return START_NOT_STICKY;
    }

    private void startFromIntent(Intent intent) {
        if (started) return;
        started = true;
        if (intent == null) {
            fail("server: intent 缺失，无法启动", false);
            return;
        }
        String[] argv = intent.getStringArrayExtra(EXTRA_ARGV);
        String[] envp = intent.getStringArrayExtra(EXTRA_ENVP);
        String log = intent.getStringExtra(EXTRA_LOG);
        String cwd = intent.getStringExtra(EXTRA_CWD);
        String host = intent.getStringExtra(EXTRA_HOST);
        String lib = intent.getStringExtra(EXTRA_LIB);
        logPath = log;
        if (argv == null || argv.length == 0 || envp == null || log == null || cwd == null
                || host == null || lib == null) {
            fail("server: intent 缺少 argv/envp/log/cwd/host/lib，无法启动", false);
            return;
        }
        File hostLibrary = new File(host);
        File bunLibrary = new File(lib);
        if (!hostLibrary.isFile()) {
            fail("server: 缺少宿主库 " + hostLibrary, true);
            return;
        }
        if (!bunLibrary.isFile()) {
            fail("server: 缺少运行时 " + bunLibrary, true);
            return;
        }
        try {
            System.load(hostLibrary.getAbsolutePath());
            loaded = true;
        } catch (Throwable error) {
            fail("server: 加载宿主库失败：" + error, true);
            return;
        }
        int code = BunHost.nativeStart(argv, envp, log, cwd, lib);
        if (code != 0) {
            fail("server: nativeStart 失败 code=" + code + " " + BunHost.nativeLastError(), true);
            return;
        }
        watchStartup();
    }

    /** VM 起不来时结束自己：绑定方走「断开 → 重拉一次 → 停止」，界面不会停在假的「启动中」。 */
    private void watchStartup() {
        Thread watcher = new Thread(() -> {
            long deadline = System.currentTimeMillis() + START_TIMEOUT_MS;
            while (System.currentTimeMillis() < deadline) {
                if (BunHost.nativeStatus() == BunHost.STATE_FAILED) {
                    fail("server: VM 启动失败 " + BunHost.nativeLastError(), true);
                    return;
                }
                sleep(100);
            }
        }, "bee-server-start-watch");
        watcher.setDaemon(true);
        watcher.start();
    }

    @Override
    public void onDestroy() {
        if (loaded) {
            // 自己在独立进程里，SIGTERM 是安全的：Server 走自己的停机、写日志，再退出。
            BunHost.nativeStop();
            long deadline = System.currentTimeMillis() + STOP_TIMEOUT_MS;
            while (System.currentTimeMillis() < deadline) {
                if (BunHost.nativeStatus() != BunHost.STATE_RUNNING) break;
                sleep(50);
            }
            if (BunHost.nativeStatus() == BunHost.STATE_RUNNING) {
                appendLog("server stop timeout, force exit");
                BunHost.nativeForceExit(0);
            }
        }
        super.onDestroy();
    }

    /** 起不来就结束这个进程：绑定方要能收到断开，而不是一个永远「启动中」的假状态。 */
    private void fail(String reason, boolean exit) {
        appendLog(reason);
        stopSelf();
        if (exit) android.os.Process.killProcess(android.os.Process.myPid());
    }

    private void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /** 启动期的原生错误要落到用户看得到的 server.log，否则只剩一句「服务已停止」。 */
    private void appendLog(String line) {
        Log.i(TAG, line);
        if (logPath == null) return;
        try (FileOutputStream out = new FileOutputStream(new File(logPath), true)) {
            out.write((LogTimestamp.now() + " [server-service] " + line + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            // 写不进日志不能影响启动判断：同一行已经在 logcat 里。
        }
    }
}

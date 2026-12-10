package com.beecodeai.app.server;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;
import android.os.Parcel;
import android.os.RemoteException;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 在独立受管进程里用 libbun 跑一个 Bun bundle 的服务基类。
 *
 * <p>为什么必须单独一个进程：libbun 一个进程只能起一次 VM，而且停止 VM 会结束整个进程
 * （真机实测：请求退出后进程 exit(0)）。所以每个 bundle 一个声明进程，由 :supervisor（前台服务）
 * bind；绑定方是前台服务，被绑进程随之获得前台优先级；进程崩溃/被杀时绑定方收到
 * onServiceDisconnected，按「只重拉一次」处理。
 *
 * <p>argv/env 由绑定方算好传进来：端口、数据库地址都以 :supervisor 的 {@code RuntimePorts.current()}
 * 为准，在 VM 进程里重算会拿到首选值。
 */
abstract class LibbunVmService extends Service {
    static final String EXTRA_ARGV = "argv";
    static final String EXTRA_ENVP = "envp";
    static final String EXTRA_LOG = "log";
    static final String EXTRA_CWD = "cwd";
    /** 要 System.load 的宿主库（libbunhost.so）。 */
    static final String EXTRA_HOST = "host";
    /** 宿主 dlopen 的运行时（libbun.so）。两个库不能混：宿主只导出 JNI，运行时才有 bun_embed_*。 */
    static final String EXTRA_LIB = "lib";

    /** VM 起不来的判定窗口：够 dlopen + Bun 初始化，又不至于让界面一直停在「启动中」。 */
    private static final long START_TIMEOUT_MS = 15_000L;

    private final IBinder binder = new LocalBinder();
    private volatile boolean started;
    private volatile boolean loaded;
    private volatile String logPath;

    /** 子类只需要提供日志里的进程名（server / db）。 */
    abstract String processLabel();

    abstract String logTag();

    /**
     * 主动停止时给 Bun 的 drain 预算；超时再兜底强制退出。
     *
     * <p>Daemon 需要在 onDestroy 里同步等完（1.5s），否则进程被 stopService 后 AMS 会很快
     * 杀掉整个进程，连 shutdown 日志都来不及写；Server / Database 用默认 3s。
     */
    long stopTimeoutMs() {
        return 3_000L;
    }

    /** 绑定方读取本进程 pid 的交易码；只传一个 int，不引入 AIDL。 */
    static final int TRANSACTION_PID = 0x0db1d;

    /**
     * 只有本进程自己用（绑定方只监听连接状态）。
     *
     * <p>pid 必须能跨进程拿到：心跳文件是 Bun 起来后才写的，启动段卡死时文件不存在，
     * 看护只能靠这里的 pid 才能杀掉重拉。
     */
    final class LocalBinder extends Binder {
        LibbunVmService service() {
            return LibbunVmService.this;
        }

        @Override
        protected boolean onTransact(int code, Parcel data, Parcel reply, int flags)
                throws RemoteException {
            if (code == TRANSACTION_PID) {
                reply.writeInt(android.os.Process.myPid());
                return true;
            }
            return super.onTransact(code, data, reply, flags);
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
        String label = processLabel();
        if (intent == null) {
            fail(label + ": intent 缺失，无法启动", false);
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
            fail(label + ": intent 缺少 argv/envp/log/cwd/host/lib，无法启动", false);
            return;
        }
        File hostLibrary = new File(host);
        File bunLibrary = new File(lib);
        if (!hostLibrary.isFile()) {
            fail(label + ": 缺少宿主库 " + hostLibrary, true);
            return;
        }
        if (!bunLibrary.isFile()) {
            fail(label + ": 缺少运行时 " + bunLibrary, true);
            return;
        }
        try {
            System.load(hostLibrary.getAbsolutePath());
            loaded = true;
        } catch (Throwable error) {
            fail(label + ": 加载宿主库失败：" + error, true);
            return;
        }
        int code = BunHost.nativeStart(argv, envp, log, cwd, lib);
        if (code != 0) {
            fail(label + ": nativeStart 失败 code=" + code + " " + BunHost.nativeLastError(), true);
            return;
        }
        watchStartup(label);
    }

    /** VM 起不来时结束自己：绑定方走「断开 → 重拉一次 → 停止」，界面不会停在假的「启动中」。 */
    private void watchStartup(String label) {
        Thread watcher = new Thread(() -> {
            long deadline = System.currentTimeMillis() + START_TIMEOUT_MS;
            while (System.currentTimeMillis() < deadline) {
                if (BunHost.nativeStatus() == BunHost.STATE_FAILED) {
                    fail(label + ": VM 启动失败 " + BunHost.nativeLastError(), true);
                    return;
                }
                sleep(100);
            }
        }, "bee-" + processLabel() + "-start-watch");
        watcher.setDaemon(true);
        watcher.start();
    }

    @Override
    public void onDestroy() {
        if (loaded) {
            // 自己在独立进程里，SIGTERM 是安全的：Bun 走自己的停机、写日志，再退出。
            BunHost.nativeStop();
            long deadline = System.currentTimeMillis() + stopTimeoutMs();
            while (System.currentTimeMillis() < deadline) {
                if (BunHost.nativeStatus() != BunHost.STATE_RUNNING) break;
                sleep(50);
            }
            if (BunHost.nativeStatus() == BunHost.STATE_RUNNING) {
                appendLog("stop timeout, force exit");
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

    /** 启动期的原生错误要落到用户看得到的日志，否则只剩一句「服务已停止」。 */
    private void appendLog(String line) {
        Log.i(logTag(), line);
        if (logPath == null) return;
        try (FileOutputStream out = new FileOutputStream(new File(logPath), true)) {
            out.write((LogTimestamp.now() + " [" + processLabel() + "-service] " + line + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            // 写不进日志不能影响启动判断：同一行已经在 logcat 里。
        }
    }
}

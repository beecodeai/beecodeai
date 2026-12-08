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
 * 在独立受管进程 {@code :daemon} 里用 libbun 跑 daemon bundle。
 *
 * <p>为什么单独一个进程：Android 12+ 的幽灵进程清理只杀 App 拉起的原生子进程；声明进程由 AMS
 * 管理，不计入幽灵进程。Bun 运行时（libbun.so）在这个进程里 dlopen，daemon 因此没有可被清理的
 * 原生父进程。
 *
 * <p>为什么由 {@link ServerRuntimeService} bind：绑定方是前台服务，{@code :daemon} 进程随之获得
 * 前台优先级；进程被杀/崩溃时绑定方立刻收到 onServiceDisconnected，可以按「只重拉一次」处理。
 *
 * <p>为什么 argv/env 由绑定方算好传进来：{@code runtimeEnvironment()} 在 {@code :main} 里才有
 * 权威端口（{@code RuntimePorts.current()}），在 {@code :daemon} 里算会拿到首选值、端口被占时
 * 连错 adb server。这里只消费，不重复推导。
 */
public class DaemonService extends Service {
    public static final String EXTRA_ARGV = "argv";
    public static final String EXTRA_ENVP = "envp";
    public static final String EXTRA_LOG = "log";
    public static final String EXTRA_CWD = "cwd";
    public static final String EXTRA_LIB = "lib";

    private static final String TAG = "BeeDaemon";
    /** 主动停止时给 daemon 的 drain 时长；超时再兜底强制退出。 */
    private static final long STOP_TIMEOUT_MS = 10_000L;
    /** VM 起不来的判定窗口：够 dlopen + Bun 初始化，又不至于让界面一直停在「启动中」。 */
    private static final long START_TIMEOUT_MS = 15_000L;

    private final IBinder binder = new LocalBinder();
    private volatile boolean started;
    private volatile boolean loaded;
    private volatile String logPath;

    /** 只有本进程自己用（跨进程调用本 Binder 不可行，绑定方只监听连接状态）。 */
    public final class LocalBinder extends Binder {
        public DaemonService service() {
            return DaemonService.this;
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
        // 进程被系统回收后不要自动重建：重建出来没有 argv/env，只能起一个空进程。
        return START_NOT_STICKY;
    }

    private void startFromIntent(Intent intent) {
        if (started) return;
        started = true;
        if (intent == null) {
            Log.w(TAG, "missing intent; cannot start daemon");
            stopSelf();
            return;
        }
        String[] argv = intent.getStringArrayExtra(EXTRA_ARGV);
        String[] envp = intent.getStringArrayExtra(EXTRA_ENVP);
        String log = intent.getStringExtra(EXTRA_LOG);
        String cwd = intent.getStringExtra(EXTRA_CWD);
        String lib = intent.getStringExtra(EXTRA_LIB);
        if (argv == null || argv.length == 0 || envp == null || log == null || cwd == null || lib == null) {
            appendLog(log, "daemon: intent 缺少 argv/envp/log/cwd/lib，无法启动");
            stopSelf();
            return;
        }
        logPath = log;
        File library = new File(lib);
        if (!library.isFile()) {
            appendLog(log, "daemon: 缺少共享库 " + library);
            stopSelf();
            return;
        }
        try {
            System.load(library.getAbsolutePath());
            loaded = true;
        } catch (Throwable error) {
            appendLog(log, "daemon: 加载共享库失败：" + error);
            stopSelf();
            return;
        }
        int code = BunHost.nativeStart(argv, envp, log, cwd, lib);
        if (code != 0) {
            appendLog(log, "daemon: nativeStart 失败 code=" + code + " " + BunHost.nativeLastError());
            stopSelf();
            return;
        }
        watchStartup(log);
    }

    /**
     * VM 起不来时让服务自己收掉：进程没了，绑定方就会走「断开 → 重拉一次 → 停止」，
     * 用户看到的是「接入器异常退出」而不是一个永远「启动中」的假状态。
     */
    private void watchStartup(String log) {
        Thread watcher = new Thread(() -> {
            long deadline = System.currentTimeMillis() + START_TIMEOUT_MS;
            while (System.currentTimeMillis() < deadline) {
                if (BunHost.nativeStatus() == BunHost.STATE_FAILED) {
                    appendLog(log, "daemon: VM 启动失败 " + BunHost.nativeLastError());
                    stopSelf();
                    return;
                }
                sleep(100);
            }
        }, "bee-daemon-start-watch");
        watcher.setDaemon(true);
        watcher.start();
    }

    @Override
    public void onDestroy() {
        if (loaded) {
            // 先优雅停：SIGTERM 会让 daemon 走自己的 process.on('SIGTERM') → drainRuntimes → exit(0)。
            BunHost.nativeStop();
            Thread watchdog = new Thread(() -> {
                long deadline = System.currentTimeMillis() + STOP_TIMEOUT_MS;
                while (System.currentTimeMillis() < deadline) {
                    if (BunHost.nativeStatus() != BunHost.STATE_RUNNING) return;
                    sleep(100);
                }
                // 兜底一旦触发就必须留痕：这是「停止没有 drain」的唯一证据。
                appendLog(logPath, "daemon stop timeout, force exit");
                BunHost.nativeForceExit(0);
            }, "bee-daemon-stop-watch");
            watchdog.setDaemon(true);
            watchdog.start();
        }
        super.onDestroy();
    }

    private void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /** 启动期的原生错误要落到用户能看到的 daemon.log（本机页日志），否则只剩一句「接入器已停止」。 */
    private void appendLog(String path, String line) {
        Log.i(TAG, line);
        if (path == null) return;
        try {
            File log = new File(path);
            File parent = log.getParentFile();
            if (parent != null) parent.mkdirs();
            try (FileOutputStream out = new FileOutputStream(log, true)) {
                out.write((LogTimestamp.now() + " [daemon-service] " + line + "\n").getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {
            // 写不进日志不能影响启动判断：同一行已经在 logcat 里。
        }
    }
}

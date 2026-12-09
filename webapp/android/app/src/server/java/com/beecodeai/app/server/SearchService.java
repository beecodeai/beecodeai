package com.beecodeai.app.server;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 在独立受管进程 {@code :search} 里跑 Meilisearch。
 *
 * <p>为什么单独一个进程：Android 12+ 的幽灵进程清理只杀 App 拉起的原生子进程；声明进程由 AMS
 * 管理，不计入幽灵进程。搜索整条 server 编成 .so 在这个进程里 {@link System#load(String)}，
 * 因此没有可被清理的原生子进程。
 *
 * <p>为什么由 {@code ServerRuntimeService} bind 而不是 startService：绑定方是前台服务，
 * {@code :search} 进程随之获得前台优先级；客户端断开（进程被杀/崩溃）也能立刻感知并做一次重绑。
 */
public class SearchService extends Service {
    public static final String EXTRA_ROOT = "root";
    public static final String EXTRA_DATA_ROOT = "dataRoot";
    public static final String EXTRA_PORT = "port";
    private static final String TAG = "BeeSearch";
    private static final String LOG_NAME = "meilisearch.log";

    private final IBinder binder = new LocalBinder();
    private volatile boolean started = false;
    /** 由 Intent 传入的 data 目录；日志写这里，和本机页「搜索日志」同一份。 */
    private volatile File dataRoot;

    public final class LocalBinder extends Binder {
        public SearchService service() {
            return SearchService.this;
        }
    }

    private static native String nativeStart(String dataRoot, String httpAddr, String masterKey);

    private static native void nativeStop();

    @Override
    public IBinder onBind(Intent intent) {
        startFromIntent(intent);
        return binder;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startFromIntent(intent);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        try {
            nativeStop();
        } catch (Throwable error) {
            Log.w(TAG, "nativeStop failed", error);
        }
        super.onDestroy();
        // 这个进程只服务 Meilisearch，而内嵌的全局环境在一个进程里只能打开一次：
        // 服务销毁后进程被系统留着复用，下一次 nativeStart 会报
        // "environment already open in this program"（停止服务后再启动、备份导出恢复服务都会命中）。
        // 让进程随服务一起退出，下次启动拿到的是干净环境；索引在磁盘上，重启照常可读。
        android.os.Process.killProcess(android.os.Process.myPid());
    }

    private void startFromIntent(Intent intent) {
        if (started) return;
        if (intent == null) {
            Log.w(TAG, "missing intent; cannot start search");
            return;
        }
        started = true;
        String rootPath = intent.getStringExtra(EXTRA_ROOT);
        String dataPath = intent.getStringExtra(EXTRA_DATA_ROOT);
        int port = intent.getIntExtra(EXTRA_PORT, 0);
        if (rootPath == null || dataPath == null || port <= 0) {
            appendLog("search: intent 缺少 root/dataRoot/port，无法启动");
            return;
        }
        File root = new File(rootPath);
        File dataRoot = new File(dataPath);
        this.dataRoot = dataRoot;
        new Thread(() -> start(root, dataRoot, port), "search-start").start();
    }

    private void start(File root, File dataRoot, int port) {
        File library = new File(root, "usr/lib/libmeilisearch.so");
        if (!library.isFile()) {
            appendLog("search: 缺少共享库 " + library);
            return;
        }
        String secret;
        try {
            secret = new String(
                    Files.readAllBytes(new File(dataRoot, "server-secret").toPath()),
                    StandardCharsets.UTF_8).trim();
        } catch (Exception error) {
            appendLog("search: 读取 server-secret 失败：" + error);
            return;
        }
        try {
            System.load(library.getAbsolutePath());
        } catch (Throwable error) {
            appendLog("search: 加载共享库失败：" + error);
            return;
        }
        appendLog("search: 启动内嵌 Meilisearch，端口 " + port);
        String result;
        try {
            result = nativeStart(dataRoot.getAbsolutePath(), "127.0.0.1:" + port, secret);
        } catch (Throwable error) {
            appendLog("search: nativeStart 抛异常：" + error);
            return;
        }
        appendLog("search: " + result);
    }

    /** 启动期的原生错误必须落到本机页的「搜索日志」里，否则用户只看到「搜索不可用」。 */
    private void appendLog(String line) {
        Log.i(TAG, line);
        File data = dataRoot != null ? dataRoot : new File(getFilesDir(), "data");
        try {
            File log = new File(data, LOG_NAME);
            //noinspection ResultOfMethodCallIgnored
            log.getParentFile().mkdirs();
            try (FileOutputStream out = new FileOutputStream(log, true)) {
                out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {
            // 日志写不进去不能影响启动；错误同时已经进了 logcat。
        }
    }
}

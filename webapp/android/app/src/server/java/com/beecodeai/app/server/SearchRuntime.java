package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.os.IBinder;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 搜索子进程（{@code :search}）：进程内 System.load 整个 Meilisearch。
 *
 * <p>为什么独立进程：Android 12+ 的幽灵进程清理只杀 App 拉起的原生子进程；声明进程由 AMS
 * 管理，不计入幽灵进程。内嵌的全局环境在一个进程里只能打开一次，服务销毁后进程必须退出。
 *
 * <p>搜索是可选能力：断开后只重绑一次，再断就只把搜索标成降级，不阻断 Server、不停接入器。
 */
final class SearchRuntime {
    private static final long READY_TIMEOUT_MS = 30_000L;

    private final Context context;
    private final Runnable onStateChanged;
    private final ManagedProcess process;

    SearchRuntime(Context context, Runnable onStateChanged) {
        this.context = context;
        this.onStateChanged = onStateChanged;
        this.process = new ManagedProcess(context, "search", new ManagedProcess.Listener() {
            @Override
            public void onConnected(ManagedProcess source, IBinder binder) {
                RuntimeLog.append(context, "search service connected");
                verifyReadyAsync();
            }

            @Override
            public void onDisconnected(ManagedProcess source) {
                RuntimeState.setSearchDown(true);
                RuntimeLog.append(context, "search service disconnected");
                if (RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) {
                    RuntimeState.markSearchUnavailable();
                    if (onStateChanged != null) onStateChanged.run();
                }
            }

            @Override
            public void onLost(ManagedProcess source) {
                source.unbind();
                RuntimeState.markSearchUnavailable();
                RuntimeLog.append(context, "search unavailable after rebind");
                if (onStateChanged != null) onStateChanged.run();
            }
        });
    }

    /** 绑定 :search 并等端口就绪；失败只记日志并返回 false，由调用方把搜索标成降级。 */
    boolean start(File root, File dataRoot, FileOutputStream log) {
        // 同数据库：上一轮进程可能还在，先收掉再按本次端口重新绑定。
        if (process.isAlive() || process.isBound()) process.stop();
        File library = new File(root, "usr/lib/libmeilisearch.so");
        if (!library.isFile()) {
            RuntimeLog.write(log, "search library missing: " + library);
            return false;
        }
        // :search 启动时要读 server-secret 当 master key；这个文件原先是在起 Meilisearch
        // 子进程时顺手创建的，改成绑定后调用点没了。
        try {
            readOrCreateSecret(new File(dataRoot, "server-secret"));
        } catch (Exception error) {
            RuntimeLog.write(log, "search secret unavailable: " + error);
            return false;
        }
        RuntimeState.setSearchDown(false);
        Intent intent = new Intent(context, SearchService.class)
                .putExtra(SearchService.EXTRA_ROOT, root.getAbsolutePath())
                .putExtra(SearchService.EXTRA_DATA_ROOT, dataRoot.getAbsolutePath())
                .putExtra(SearchService.EXTRA_PORT, RuntimePorts.current().search);
        boolean bound = process.bind(intent);
        RuntimeLog.write(log, "search service bound");
        if (!bound) return false;
        boolean ready = RuntimeExec.waitForPort("127.0.0.1", RuntimePorts.current().search,
                READY_TIMEOUT_MS, null);
        if (!ready) {
            RuntimeLog.write(log, "search not ready on 127.0.0.1:" + RuntimePorts.current().search
                    + " within 30s");
            return false;
        }
        RuntimeLog.write(log, "search ready on 127.0.0.1:" + RuntimePorts.current().search);
        return true;
    }

    /** 重绑成功后确认端口：VM 才起来时可能还没监听，确认后再把降级状态清掉。 */
    private void verifyReadyAsync() {
        Thread worker = new Thread(() -> {
            if (!RuntimeExec.waitForPort("127.0.0.1", RuntimePorts.current().search, 20_000, null)) {
                RuntimeState.markSearchUnavailable();
                if (onStateChanged != null) onStateChanged.run();
                return;
            }
            if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) return;
            if (RuntimeState.searchDown()) {
                RuntimeState.setSearchDown(false);
                RuntimeState.setServerDetail(RuntimeState.runningDetail());
                RuntimeLog.append(context, "search service recovered after rebind");
                if (onStateChanged != null) onStateChanged.run();
            }
        }, "search-rebind-wait");
        worker.setDaemon(true);
        worker.start();
    }

    void stop() {
        process.stop();
    }

    boolean isAlive() {
        return process.isAlive();
    }

    private static String readOrCreateSecret(File file) throws Exception {
        if (file.isFile()) {
            String existing = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            if (existing.length() >= 32) return existing;
        }
        byte[] bytes = new byte[32];
        new java.security.SecureRandom().nextBytes(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : bytes) hex.append(String.format(java.util.Locale.US, "%02x", b));
        Files.write(file.toPath(), hex.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return hex.toString();
    }
}

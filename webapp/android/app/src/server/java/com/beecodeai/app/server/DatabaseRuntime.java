package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.os.IBinder;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 数据库子进程（{@code :database}）：PGlite + 官方 PG wire，只监听 127.0.0.1。
 *
 * <p>为什么独立进程：PGlite 的查询在 WASM 里同步执行，跑在 Server 线程上会把 HTTP/WS/心跳
 * 一起冻住；放到独立进程后慢查询只占自己的线程，卡死由心跳看护杀掉重拉。
 *
 * <p>失败语义：第二次断开只把数据库标成不可用（down），Server 仍是运行中、接入器不动。
 * 改造前这里会把整体状态置成 failed，数据库掉了连服务状态一起吞掉。
 */
final class DatabaseRuntime {
    private static final String TAG = "BeeDatabase";
    private static final long HEARTBEAT_STALL_MS = 60_000L;
    private static final long START_GRACE_MS = 60_000L;

    interface Events {
        /** 数据库不可用（重拉预算用完）：改组件状态与通知。 */
        void onUnavailable(DatabaseRuntime runtime);

        /** 重连成功：状态回到 up。 */
        void onRecovered(DatabaseRuntime runtime);
    }

    private final Context context;
    private final File dataRoot;
    private final Events events;
    private final ManagedProcess process;
    private volatile int pid = -1;
    private volatile long startedAt;
    private volatile boolean watchdogStarted;
    private volatile boolean heartbeatEnabled;

    DatabaseRuntime(Context context, Events events) {
        this.context = context;
        this.dataRoot = RuntimeExec.dataRoot(context);
        this.events = events;
        this.process = new ManagedProcess(context, "database", new ManagedProcess.Listener() {
            @Override
            public void onConnected(ManagedProcess source, IBinder binder) {
                pid = ManagedProcess.readPid(binder);
                RuntimeState.setDatabase(RuntimeState.DATABASE_UP);
                RuntimeState.setDatabaseExitCode(-1);
                RuntimeLog.append(context, "db connected pid=" + pid);
                if (events != null) events.onRecovered(DatabaseRuntime.this);
            }

            @Override
            public void onDisconnected(ManagedProcess source) {
                pid = -1;
                RuntimeState.setDatabase(RuntimeState.DATABASE_DOWN);
                RuntimeLog.append(context, "db exited uptime="
                        + Math.max(0, (System.currentTimeMillis() - source.startedAt()) / 1000) + "s");
            }

            @Override
            public void onLost(ManagedProcess source) {
                // 只重拉一次，再断就停：与 Server / Daemon 同一条规则。
                source.unbind();
                if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) return;
                if (events != null) events.onUnavailable(DatabaseRuntime.this);
            }
        });
    }

    /** 启动主数据库；heartbeat=false 时用于备份（不写心跳，不污染主看护）。 */
    boolean start(File root, boolean heartbeat, FileOutputStream log) throws IOException {
        // 上一轮组件可能还活着（Server 失败时按设计保留数据库进程）：先收掉再绑，
        // 否则旧进程继续占着旧端口，而本次 resolve 已经选了新端口，waitForPort 会一直等不到。
        if (process.isAlive() || process.isBound()) stop();
        File dataDir = new File(dataRoot, "home/pglite");
        ensureSeeded(root, dataDir);
        File heartbeatFile = heartbeatFile();
        if (heartbeat) {
            //noinspection ResultOfMethodCallIgnored
            heartbeatFile.delete();
        }
        heartbeatEnabled = heartbeat;
        startedAt = System.currentTimeMillis();
        pid = -1;
        Map<String, String> env = RuntimeEnvironment.build(root, dataRoot);
        env.put("BEECODEAI_DB_DATA_DIR", dataDir.getAbsolutePath());
        env.put("BEECODEAI_DATABASE_PORT", String.valueOf(RuntimePorts.current().database));
        if (heartbeat) {
            env.put("BEECODEAI_DB_HEARTBEAT", heartbeatFile.getAbsolutePath());
        }
        File bun = new File(root, "usr/bin/bun");
        File entry = new File(root, "db/pglite-server.js");
        Intent intent = new Intent(context, DatabaseService.class)
                .putExtra(LibbunVmService.EXTRA_ARGV,
                        new String[]{bun.getAbsolutePath(), "--no-env-file", entry.getAbsolutePath()})
                .putExtra(LibbunVmService.EXTRA_ENVP, RuntimeEnvironment.toArray(env))
                .putExtra(LibbunVmService.EXTRA_LOG, new File(dataRoot, "pglite.log").getAbsolutePath())
                .putExtra(LibbunVmService.EXTRA_CWD, root.getAbsolutePath())
                .putExtra(LibbunVmService.EXTRA_HOST,
                        new File(root, "usr/lib/libbunhost.so").getAbsolutePath())
                .putExtra(LibbunVmService.EXTRA_LIB, new File(root, "usr/lib/libbun.so").getAbsolutePath());
        RuntimeState.setDatabase(RuntimeState.DATABASE_UP);
        RuntimeState.setDatabaseExitCode(-1);
        boolean bound = process.bind(intent);
        if (!bound) RuntimeState.setDatabase(RuntimeState.DATABASE_DOWN);
        RuntimeLog.write(log, "pglite started (libbun), data=" + dataDir.getAbsolutePath());
        return bound;
    }

    /** 停止数据库：stopService 是异步的，先记 pid，等进程真的退出再返回（备份要等端口真空）。 */
    void stop() {
        int known = pid > 0 ? pid : readHeartbeatPid(heartbeatFile());
        process.stop();
        pid = -1;
        RuntimeState.setDatabase(RuntimeState.DATABASE_UNKNOWN);
        RuntimeExec.waitForProcessExit(known, 5_000);
    }

    boolean isAlive() {
        return process.isAlive();
    }

    int pid() {
        return pid;
    }

    /** 心跳看护：每 5s 读一次 mtime；停滞超过 60s 只做一件事——kill，随后由断开触发重拉。 */
    void startWatchdog() {
        if (watchdogStarted) return;
        watchdogStarted = true;
        Thread watchdog = new Thread(() -> {
            while (true) {
                try {
                    Thread.sleep(5_000);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
                checkHeartbeat();
            }
        }, "pglite-heartbeat-watch");
        watchdog.setDaemon(true);
        watchdog.start();
    }

    private void checkHeartbeat() {
        if (RuntimeState.backupActive) return;
        if (!heartbeatEnabled || !process.isAlive()) return;
        File heartbeat = heartbeatFile();
        boolean exists = heartbeat.isFile();
        long mtime = exists ? heartbeat.lastModified() : 0L;
        long start = startedAt;
        // 上一次进程留下的旧写入落在启动时刻之前，不算停滞。
        if (exists && mtime > 0 && mtime <= start) return;
        long reference = exists ? mtime : start;
        if (System.currentTimeMillis() - reference <= (exists ? HEARTBEAT_STALL_MS : START_GRACE_MS)) {
            return;
        }
        int known = readHeartbeatPid(heartbeat);
        if (known <= 0) known = pid;
        if (known <= 0) {
            RuntimeLog.append(context, "db heartbeat stalled but pid unknown");
            return;
        }
        RuntimeLog.append(context, "db heartbeat stalled, killing pid=" + known);
        pid = -1;
        RuntimeState.setDatabase(RuntimeState.DATABASE_DOWN);
        android.os.Process.killProcess(known);
    }

    private File heartbeatFile() {
        return new File(dataRoot, "tmp/pglite.heartbeat");
    }

    private static int readHeartbeatPid(File heartbeat) {
        if (!heartbeat.isFile()) return -1;
        try {
            String text = new String(java.nio.file.Files.readAllBytes(heartbeat.toPath()),
                    StandardCharsets.UTF_8);
            return new JSONObject(text).optInt("pid", -1);
        } catch (Exception error) {
            return -1;
        }
    }

    /**
     * 首启把 db/seed.zip 解到 home/pglite：zip 的目录条目保证空目录齐全，不用旁路清单；
     * 解完先校验再原子 rename，坏包不会变成「每次启动重解包又打不开」的循环。
     */
    void ensureSeeded(File root, File dataDir) throws IOException {
        if (new File(dataDir, "PG_VERSION").isFile()) return;
        File archive = new File(root, "db/seed.zip");
        if (!archive.isFile()) throw new IOException("数据库种子缺失：" + archive);
        File parent = dataDir.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new IOException("无法创建目录：" + parent);
        }
        cleanStaleSeedDirs(parent, dataDir.getName());
        File staging = new File(parent, dataDir.getName() + ".seed-" + System.currentTimeMillis());
        long started = System.currentTimeMillis();
        try {
            if (!staging.mkdirs() && !staging.isDirectory()) throw new IOException("无法创建目录：" + staging);
            String stagingPrefix = staging.getCanonicalPath() + File.separator;
            try (ZipInputStream zip = new ZipInputStream(
                    new BufferedInputStream(new FileInputStream(archive)))) {
                for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
                    String name = entry.getName();
                    if (name.isEmpty()) {
                        zip.closeEntry();
                        continue;
                    }
                    File target = new File(staging, name);
                    if (!target.getCanonicalPath().startsWith(stagingPrefix)) {
                        throw new IOException("种子包含越界路径：" + name);
                    }
                    if (name.endsWith("/")) {
                        if (!target.isDirectory() && !target.mkdirs()) {
                            throw new IOException("无法创建目录：" + target);
                        }
                        zip.closeEntry();
                        continue;
                    }
                    File dir = target.getParentFile();
                    if (dir != null && !dir.isDirectory() && !dir.mkdirs()) {
                        throw new IOException("无法创建目录：" + dir);
                    }
                    try (OutputStream out = new FileOutputStream(target)) {
                        // InputStream.transferTo 是 Java 9/Android 33+；Android 10 没有，手写拷贝。
                        byte[] buffer = new byte[64 * 1024];
                        int read;
                        while ((read = zip.read(buffer)) >= 0) {
                            out.write(buffer, 0, read);
                        }
                    }
                    zip.closeEntry();
                }
            }
            // 校验放 rename 之前：坏包只留错误，不留半成品数据目录。
            String version = readTrimmed(new File(staging, "PG_VERSION"));
            if (!"18".equals(version)) {
                throw new IOException("种子不完整：PG_VERSION=" + version);
            }
            File control = new File(staging, "global/pg_control");
            if (!control.isFile() || control.length() < 8192) {
                throw new IOException("种子不完整：global/pg_control 缺失或过小");
            }
            deleteRecursively(dataDir);
            if (!staging.renameTo(dataDir)) throw new IOException("无法启用数据目录：" + dataDir);
            RuntimeLog.append(context, "db seeded from seed.zip in "
                    + (System.currentTimeMillis() - started) + "ms");
        } catch (IOException error) {
            deleteRecursively(staging);
            throw error;
        }
    }

    /** 清掉上次启动留下的孤儿临时目录（进程被杀时 rename 没来得及做）。 */
    private static void cleanStaleSeedDirs(File parent, String dataName) {
        File[] children = parent == null ? null : parent.listFiles();
        if (children == null) return;
        for (File child : children) {
            String name = child.getName();
            if (name.startsWith(dataName + ".seed-") || name.startsWith(dataName + ".tmp-")) {
                deleteRecursively(child);
            }
        }
    }

    private static String readTrimmed(File file) throws IOException {
        if (!file.isFile()) return "";
        return new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
    }

    private static void deleteRecursively(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteRecursively(child);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}

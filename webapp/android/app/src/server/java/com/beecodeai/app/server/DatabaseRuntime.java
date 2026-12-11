package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.os.IBinder;

import com.github.luben.zstd.ZstdInputStream;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;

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
    /**
     * 看护自己的检查间隔（5s）。两次检查相隔超过它，说明看护线程自己也被挂起过
     * （App 被系统冻结 / 设备休眠）——这段空窗不能归因给数据库，否则会拿冻结前的
     * 旧心跳误杀一个健康的库。
     */
    private static final long WATCHDOG_PAUSE_MS = 30_000L;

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
    /** 看护线程上一次检查的时刻；用来识别“看护自己也被挂起过”。 */
    private volatile long lastCheckAt;

    DatabaseRuntime(Context context, Events events) {
        this.context = context;
        this.dataRoot = RuntimeExec.dataRoot(context);
        this.events = events;
        this.process = new ManagedProcess(context, "database", new ManagedProcess.Listener() {
            @Override
            public void onConnected(ManagedProcess source, IBinder binder) {
                pid = ManagedProcess.readPid(binder);
                // 本次进程的起点：重绑后按新进程重新计启动宽限，不拿上一轮的基线判死。
                startedAt = System.currentTimeMillis();
                RuntimeState.setDatabase(RuntimeState.DATABASE_UP);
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

    /** 绑定还在（含正在重拉）：重启时用它判断「进程是不是真的起不来了」。 */
    boolean isBound() {
        return process.isBound();
    }

    /** 正在等系统重连：这段时间进程暂时不在，但不是失败。 */
    boolean isRebinding() {
        return process.isRebinding();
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
        lastCheckAt = System.currentTimeMillis();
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
        long now = System.currentTimeMillis();
        long sinceLastCheck = now - lastCheckAt;
        lastCheckAt = now;
        if (RuntimeState.backupActive) return;
        if (!heartbeatEnabled || !process.isAlive()) return;
        File heartbeat = heartbeatFile();
        long mtime = heartbeat.isFile() ? heartbeat.lastModified() : 0L;
        if (watchdogPaused(sinceLastCheck)) {
            // 看护自己也被挂起过：冻结/休眠期间的心跳空窗不能算数据库停滞。
            // 从醒来的这一刻重新计，否则会拿冻结前的旧心跳杀掉一个健康的库。
            long lastActivity = Math.max(startedAt, mtime);
            startedAt = now;
            RuntimeLog.append(context, "db heartbeat check skipped: watchdog paused "
                    + (sinceLastCheck / 1000) + "s, last heartbeat "
                    + (now - lastActivity) / 1000 + "s ago");
            return;
        }
        // 只认本次 :database 进程写的心跳；更早的 mtime 是上一轮进程留下的。
        long reference = Math.max(startedAt, mtime);
        long budget = mtime > startedAt ? HEARTBEAT_STALL_MS : START_GRACE_MS;
        if (now - reference <= budget) return;
        // Binder 拿到的当前 pid 优先；心跳文件的 pid 只兜底。重启窗口里旧文件可能还在，
        // 按旧 pid 杀会误伤一个被复用了 pid 的其他 App 进程。
        int known = pid > 0 ? pid : readHeartbeatPid(heartbeat);
        if (known <= 0) {
            RuntimeLog.append(context, "db heartbeat stalled but pid unknown");
            return;
        }
        RuntimeLog.append(context, "db heartbeat stalled, killing pid=" + known);
        pid = -1;
        RuntimeState.setDatabase(RuntimeState.DATABASE_DOWN);
        android.os.Process.killProcess(known);
    }

    /** 看护两次检查的间隔超过阈值：它自己也被挂起过，不能据此判数据库。 */
    static boolean watchdogPaused(long sinceLastCheckMs) {
        return sinceLastCheckMs > WATCHDOG_PAUSE_MS;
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
     * 首启把 db/seed.tar.zst 解到 home/pglite：tar 的目录条目保证空目录齐全，不用旁路清单；
     * 解完先校验再原子 rename，坏包不会变成「每次启动重解包又打不开」的循环。
     *
     * 种子跟运行树一样是「tar 套 zstd」：复用 RuntimeInstaller 的现成解包（含 ./ 归一化、
     * 越界路径与软链处理），磁盘上只存压缩后的一份，不再解压出一整份 zip。
     */
    void ensureSeeded(File root, File dataDir) throws IOException {
        if (new File(dataDir, "PG_VERSION").isFile()) return;
        File archive = new File(root, "db/seed.tar.zst");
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
            try (TarArchiveInputStream seed = new TarArchiveInputStream(new BufferedInputStream(
                    new ZstdInputStream(new FileInputStream(archive)), 128 * 1024))) {
                // 与运行树同一套解包：目录补建、软链重建、文件带可执行位；越界路径直接失败。
                RuntimeInstaller.installArchive(seed, staging, null, null);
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
            RuntimeLog.append(context, "db seeded from seed.tar.zst in "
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

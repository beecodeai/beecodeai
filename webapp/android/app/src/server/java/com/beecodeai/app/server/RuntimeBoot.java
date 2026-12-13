package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

/**
 * 本机服务启动流水线：准备运行环境 → 自检 → Database → Search → Server → 接入器。
 *
 * <p>为什么单独一个类：启动顺序和失败收口是独立职责，不该和「期望状态收敛」混在控制器里。
 * 每一步之前检查取消信号；用户停止后不再把「未启动」改写成失败。失败时收掉本轮拉起的组件，
 * desired 由控制器保留/清除，等待重试。
 */
final class RuntimeBoot {
    /**
     * 重启路径上等数据库就绪的上限。
     *
     * <p>比启动流水线的 90 秒短，是因为这条路径要给用户一个**组件级**的结论：命令侧只等
     * 45 秒（{@code T_RESTART_COMPONENT - 5s}），就绪等待必须留在预算内、先结束，
     * 否则用户收到的是笼统的「重启超时」，而组件可能随后自己起来——提示与事实不符。
     * 停旧进程 + 端口真空最多 10 秒，25 + 10 仍在预算内；实测冷启 1～2 秒，25 秒是安全网。
     */
    private static final long RESTART_DATABASE_READY_MS = 25_000L;
    interface Callbacks {
        void onStateChanged();

        /** 取消收口：控制器清 desired 并决定是否结束前台服务。 */
        void onStopped();

        /** 失败收口：控制器清 desired。 */
        void onFailed();
    }

    private final Context context;
    private final RuntimeProvisioner provisioner;
    private final DatabaseRuntime database;
    private final SearchRuntime search;
    private final ServerRuntime server;
    private final DaemonRuntime daemon;
    private final DeviceRuntime device;
    private final Callbacks callbacks;

    RuntimeBoot(Context context, RuntimeProvisioner provisioner, DatabaseRuntime database,
                SearchRuntime search, ServerRuntime server, DaemonRuntime daemon,
                DeviceRuntime device, Callbacks callbacks) {
        this.context = context;
        this.provisioner = provisioner;
        this.database = database;
        this.search = search;
        this.server = server;
        this.daemon = daemon;
        this.device = device;
        this.callbacks = callbacks;
    }

    /** 跑完整条流水线；返回 false 表示取消或失败，状态已写好。 */
    boolean start(RuntimeExec.Cancel cancel) {
        RuntimeState.setServer(RuntimeState.SERVER_INSTALLING, "正在准备运行环境…");
        callbacks.onStateChanged();
        // CPU/WiFi 唤醒锁：这是运行时保活的产品语义，只在真正启动本机服务时获取。
        device.ensureInfrastructure();
        String phase = "runtime";
        FileOutputStream log = null;
        try {
            log = RuntimeLog.open(context);
            RuntimeLog.write(log, "\n===== start " + RuntimeLog.now() + " =====");
            File root = provisioner.prepare(cancel, true, log);
            RuntimeProvisioner.Failed portFailure = provisioner.checkPorts(server);
            if (portFailure != null) throw portFailure;
            if (cancelled(cancel)) return abort();
            // 自检命令用相对 runtime 根的短路径，日志里只出现一次完整路径。
            RuntimeState.setServer(RuntimeState.SERVER_INSTALLING, "运行环境已就绪，正在自检…");
            callbacks.onStateChanged();
            RuntimeSelfCheck.run(context, root, log);
            if (cancelled(cancel)) return abort();

            File dataRoot = RuntimeExec.dataRoot(context);
            phase = "database";
            RuntimeState.setServerDetail("正在启动数据库…");
            callbacks.onStateChanged();
            // 90s：心跳看护在 60s 判启动卡死并杀进程重拉一次，留 30s 给新进程起来。
            startDatabase(root, dataRoot, log, cancel, false, 90_000L);
            if (cancelled(cancel)) return abort();

            phase = "search";
            RuntimeState.setServerDetail("正在启动搜索…");
            callbacks.onStateChanged();
            startSearch(root, dataRoot, log);
            if (cancelled(cancel)) return abort();

            phase = "server";
            RuntimeState.setServerDetail("正在启动服务…");
            callbacks.onStateChanged();
            RuntimeState.bootstrapCode = ensureBootstrapCode(dataRoot);
            server.start(root, dataRoot, RuntimeState.bootstrapCode,
                    InstallReporter.ensureServerId(dataRoot), log);
            if (!server.waitForHealth(RuntimePorts.current().server, 90_000, cancel)) {
                if (cancelled(cancel)) return abort();
                boolean alive = server.isAlive();
                throw new RuntimeProvisioner.Failed(
                        alive ? "server.ready_timeout" : "server.start_failed",
                        alive ? "服务启动超时" : "服务启动后退出",
                        alive ? "服务启动超时" : "服务进程已退出");
            }
            if (cancelled(cancel)) return abort();
            // HTTP 已经能答：先让本机页看到「运行中」和五星卡，再去等数据库/初始化就绪。
            RuntimeState.setServer(RuntimeState.SERVER_RUNNING, "服务启动中");
            callbacks.onStateChanged();
            // 端口段可能从首选段切到后备段：host=server 模式下 daemon 配置的 serverUrl 要跟着
            // 当前 PUBLIC_URL 走，否则接入器连的是旧端口。
            daemon.syncServerUrl(dataRoot, log);
            String health = server.waitForReady(RuntimePorts.current().server, 30_000, cancel);
            if (cancelled(cancel)) return abort();
            boolean ready = ServerRuntime.isReady(health);
            // 接入器是附加连接：它起不来只影响接入器状态，不能把已经起来的 Server 判成失败。
            if (daemon != null) {
                try {
                    if (daemon.ensureConfigured(dataRoot, log, true)) {
                        RuntimeState.setDaemon(RuntimeState.DAEMON_STARTING, "正在接入服务器…");
                        callbacks.onStateChanged();
                        daemon.launch(root, dataRoot, log);
                    }
                } catch (Exception daemonError) {
                    RuntimeLog.write(log, "daemon start failed: " + daemonError);
                    RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED,
                            "启动失败：" + daemonError);
                    callbacks.onStateChanged();
                }
            }
            BackupJob.onServerRunning();
            RuntimeState.setServer(RuntimeState.SERVER_RUNNING, RuntimeState.runningDetail());
            RuntimeLog.write(log, "server ready on 127.0.0.1:" + RuntimePorts.current().server
                    + " (ready=" + ready + "), bootstrap code " + RuntimeState.bootstrapCode);
            callbacks.onStateChanged();
            if (ready) {
                provisioner.reportSuccess();
            } else {
                provisioner.reportNotReady(health);
            }
            // adb 随运行时一起解压，运行环境就绪后才可能可用。
            AdbController adb = AdbController.get(context);
            adb.startDiscovery();
            adb.refresh(true);
            adb.startWatchdog();
            return true;
        } catch (RuntimeProvisioner.Cancelled cancelled) {
            return abort();
        } catch (RuntimeProvisioner.Failed failure) {
            fail(failure);
            return false;
        } catch (Throwable error) {
            if (cancelled(cancel)) return abort();
            Log.e("BeeRuntimeBoot", "runtime failed", error);
            RuntimeLog.append(context, "FATAL 启动时出现异常 " + error);
            fail(new RuntimeProvisioner.Failed(RuntimeProvisioner.phaseCode(phase),
                    "启动时出现异常", "运行环境启动失败，请查看日志"));
            return false;
        } finally {
            closeQuietly(log);
        }
    }

    /** 起数据库并等端口就绪；启动流水线与「只重启数据库」共用这一份。 */
    private void startDatabase(File root, File dataRoot, FileOutputStream log,
                               RuntimeExec.Cancel cancel, boolean failWhenGone, long readyBudgetMs)
            throws RuntimeProvisioner.Failed, RuntimeProvisioner.Cancelled {
        try {
            database.start(root, true, log);
        } catch (IOException seedError) {
            // 种子缺失/不完整：说清是哪一种，别落到通用的「启动时出现异常」。
            String reason = String.valueOf(seedError.getMessage());
            throw new RuntimeProvisioner.Failed("database.start_failed", reason, reason);
        }
        database.startWatchdog();
        if (!awaitDatabaseReady(readyBudgetMs, cancel, failWhenGone)) {
            if (cancelled(cancel)) throw new RuntimeProvisioner.Cancelled();
            // 重启路径：进程每次都立刻退出（心跳重拉预算用完），再等端口不会有结果，直接给原因。
            if (gone()) {
                throw new RuntimeProvisioner.Failed("database.start_failed",
                        "数据库没有启动起来，请查看运行日志", "数据库没有启动起来");
            }
            throw new RuntimeProvisioner.Failed("database.ready_timeout",
                    "数据库启动超时", "数据库启动超时");
        }
        RuntimeLog.write(log, "database ready on 127.0.0.1:" + RuntimePorts.current().database);
    }

    /**
     * 等数据库端口就绪。
     *
     * @param failWhenGone 进程已经彻底走了（没绑定、也不在等重连）就立刻判失败：重启时不能白等 90 秒
     */
    private boolean awaitDatabaseReady(long timeoutMs, RuntimeExec.Cancel cancel, boolean failWhenGone) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (RuntimeExec.waitForPort("127.0.0.1", RuntimePorts.current().database, 500, cancel)) {
                return true;
            }
            if (cancelled(cancel)) return false;
            if (failWhenGone && gone()) return false;
        }
        return false;
    }

    /** 数据库进程真的不在了：没绑定、也不在等系统重连。 */
    private boolean gone() {
        return !database.isBound() && !database.isRebinding();
    }

    /** 起搜索并等端口就绪；搜索是可选能力，起不来只降级，不阻断 Server。 */
    private boolean startSearch(File root, File dataRoot, FileOutputStream log) {
        if (search.start(root, dataRoot, log)) return true;
        RuntimeState.markSearchUnavailable();
        RuntimeLog.write(log, "meilisearch unavailable, search degraded");
        return false;
    }

    /**
     * 只重启数据库：停旧进程、等端口真空、按当前运行环境重起。
     *
     * <p>不动 Server、不动搜索与接入器。返回给用户看的失败原因，成功返回 null。
     * 等端口真空是必须的：旧进程还握着端口时新进程会 EADDRINUSE，表现为「启动超时」。
     */
    String restartDatabase(RuntimeExec.Cancel cancel) {
        FileOutputStream log = null;
        try {
            log = RuntimeLog.open(context);
            RuntimeLog.write(log, "\n===== restart database " + RuntimeLog.now() + " =====");
            File root = RuntimeInstaller.runtimeDir(context);
            File dataRoot = RuntimeExec.dataRoot(context);
            database.stop();
            RuntimeExec.waitForPortClosed(RuntimePorts.current().database, 10_000);
            startDatabase(root, dataRoot, log, cancel, true, RESTART_DATABASE_READY_MS);
            RuntimeState.setServerDetail(RuntimeState.runningDetail());
            RuntimeLog.write(log, "database restarted");
            return null;
        } catch (RuntimeProvisioner.Cancelled cancelled) {
            RuntimeLog.append(context, "restart database cancelled");
            return "数据库重启被取消";
        } catch (RuntimeProvisioner.Failed failure) {
            RuntimeState.markDatabaseUnavailable();
            RuntimeLog.append(context, "restart database failed: " + failure.getMessage());
            return failure.getMessage();
        } catch (Throwable error) {
            RuntimeState.markDatabaseUnavailable();
            RuntimeLog.append(context, "restart database failed: " + error);
            return "数据库没有启动，请查看运行日志";
        } finally {
            closeQuietly(log);
        }
    }

    /** 只重启搜索：停旧进程、等端口真空、重绑。失败返回给用户看的原因，成功返回 null。 */
    String restartSearch(RuntimeExec.Cancel cancel) {
        FileOutputStream log = null;
        try {
            log = RuntimeLog.open(context);
            RuntimeLog.write(log, "\n===== restart search " + RuntimeLog.now() + " =====");
            File root = RuntimeInstaller.runtimeDir(context);
            search.stop();
            RuntimeExec.waitForPortClosed(RuntimePorts.current().search, 10_000);
            boolean started = startSearch(root, RuntimeExec.dataRoot(context), log);
            RuntimeState.setServerDetail(RuntimeState.runningDetail());
            RuntimeLog.write(log, "search restarted: " + started);
            return started ? null : "搜索没有启动，请查看运行日志";
        } catch (Throwable error) {
            RuntimeState.markSearchUnavailable();
            RuntimeLog.append(context, "restart search failed: " + error);
            return "搜索没有启动，请查看运行日志";
        } finally {
            closeQuietly(log);
        }
    }

    private boolean cancelled(RuntimeExec.Cancel cancel) {
        return cancel.cancelled() || provisioner.isAborted();
    }

    private boolean abort() {
        if (!provisioner.isAborted()) {
            provisioner.reportInterrupted();
            RuntimeState.markServerStopped();
        }
        stopStartedComponents();
        callbacks.onStopped();
        return false;
    }

    private void fail(RuntimeProvisioner.Failed failure) {
        RuntimeLog.append(context, "FATAL " + failure.getMessage());
        RuntimeState.setServer(RuntimeState.SERVER_FAILED, failure.getMessage());
        provisioner.reportFailure(failure.code);
        stopStartedComponents();
        callbacks.onFailed();
    }

    /** 失败/取消都收掉本轮拉起（或已在跑）的组件：不留半启动的运行时。 */
    private void stopStartedComponents() {
        if (server.isAlive() || server.isBound()) server.stop();
        if (search.isAlive()) search.stop();
        if (database.isAlive()) database.stop();
        if (device != null) device.stopDeviceControl();
        if (daemon != null && (daemon.isAlive() || daemon.isBound())) daemon.stopForReconcile();
        RuntimeExec.killChildren();
    }

    /** 首次登录码：生成一次后落盘，后续启动复用。 */
    private static String ensureBootstrapCode(File dataRoot) throws Exception {
        File file = new File(dataRoot, "bootstrap-code");
        if (file.isFile()) {
            String existing = new String(java.nio.file.Files.readAllBytes(file.toPath()),
                    StandardCharsets.UTF_8).trim();
            if (existing.length() == 8) return existing;
        }
        String alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        StringBuilder code = new StringBuilder();
        SecureRandom random = new SecureRandom();
        for (int i = 0; i < 8; i++) code.append(alphabet.charAt(random.nextInt(alphabet.length())));
        java.nio.file.Files.write(file.toPath(), code.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return code.toString();
    }

    private static void closeQuietly(FileOutputStream log) {
        if (log == null) return;
        try {
            log.close();
        } catch (Exception ignored) {
        }
    }
}

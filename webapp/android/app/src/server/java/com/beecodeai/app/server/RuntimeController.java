package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

/**
 * 运行时控制器：一个期望状态 + 一条串行 reconcile 线。
 *
 * <p>为什么不再用四条命令式启动入口：startRuntime / startDaemonOnly / startDaemon / reconnect
 * 每一个都要判断「要不要装运行环境、要不要停本机组件、runtime 过期没有」，组合一多就变成补丁。
 * 现在命令只改期望状态（mode / server / daemon），由唯一的 reconcile 线程按依赖顺序收敛：
 * 停 desired 之外的组件，再按 Database → Search → Server → Daemon 启动。
 *
 * <p>组件状态独立：数据库失败不改 Server 状态；Server 失败才停接入器。启动流水线在
 * {@link RuntimeBoot}，接入器启动在 {@link DaemonBoot}。
 */
final class RuntimeController {
    private static final String TAG = "BeeRuntimeController";

    private final RuntimeSupervisorService service;
    private final Context context;
    private final Runnable onStateChanged;
    private final RuntimeProvisioner provisioner;
    private final DatabaseRuntime database;
    private final SearchRuntime search;
    private final ServerRuntime server;
    private RuntimeBoot boot;
    private DaemonBoot daemonBoot;
    private DaemonRuntime daemon;
    private DeviceRuntime device;
    private RuntimeTeardown teardown;

    private final Object lock = new Object();
    private int generation;
    private int settled;
    private Thread worker;
    private volatile boolean destroyed;
    private volatile boolean desiredServer;
    private volatile boolean desiredDaemon;
    private volatile boolean restartDaemon;
    private volatile boolean connectInFlight;

    RuntimeController(RuntimeSupervisorService service) {
        this.service = service;
        this.context = service;
        this.onStateChanged = service::updateNotification;
        this.provisioner = new RuntimeProvisioner(context, onStateChanged);
        this.database = new DatabaseRuntime(context, new DatabaseRuntime.Events() {
            @Override
            public void onUnavailable(DatabaseRuntime runtime) {
                RuntimeState.markDatabaseUnavailable();
                onStateChanged.run();
            }

            @Override
            public void onRecovered(DatabaseRuntime runtime) {
                if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) return;
                RuntimeState.setServerDetail(RuntimeState.runningDetail());
                onStateChanged.run();
            }
        });
        this.search = new SearchRuntime(context, onStateChanged);
        this.server = new ServerRuntime(context, runtime -> onServerLost());
        startWorker();
    }

    void attach(DaemonRuntime daemon, DeviceRuntime device) {
        this.daemon = daemon;
        this.device = device;
        this.boot = new RuntimeBoot(context, provisioner, database, search, server, daemon, device,
                new RuntimeBoot.Callbacks() {
                    @Override
                    public void onStateChanged() {
                        onStateChanged.run();
                    }

                    @Override
                    public void onStopped() {
                        desiredServer = false;
                        desiredDaemon = false;
                        onStateChanged.run();
                        maybeStopSupervisor();
                    }

                    @Override
                    public void onFailed() {
                        desiredServer = false;
                        desiredDaemon = false;
                        onStateChanged.run();
                    }
                });
        this.daemonBoot = new DaemonBoot(context, provisioner, daemon, onStateChanged);
        this.teardown = new RuntimeTeardown(database, search, server, daemon, device,
                onStateChanged);
    }

    RuntimeProvisioner provisioner() {
        return provisioner;
    }

    DatabaseRuntime database() {
        return database;
    }

    SearchRuntime search() {
        return search;
    }

    ServerRuntime server() {
        return server;
    }

    boolean desiredServer() {
        return desiredServer;
    }

    boolean desiredDaemon() {
        return desiredDaemon;
    }

    boolean isConnectInFlight() {
        return connectInFlight;
    }

    /**
     * 启动本机运行时：从接入用法切回单独使用（接入失败留下的标记不能挡住启动）。
     * 受理即返回，进度看状态。
     */
    void startRuntime() throws RuntimeContract.IpcException {
        if (connectInFlight) {
            throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "正在接入，请稍候");
        }
        HostMode.write(context, HostMode.SERVER);
        desiredServer = true;
        desiredDaemon = true;
        post();
    }

    /** 停止本机运行时：先回复，再由 reconcile 按依赖顺序停五个子进程并撤通知。 */
    void stopRuntime() throws RuntimeContract.IpcException {
        if (connectInFlight) {
            throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "正在接入，请稍候");
        }
        desiredServer = false;
        desiredDaemon = false;
        post();
    }

    /**
     * 只启动接入器：SERVER 模式且本机服务没跑时，先把本机服务拉起来（本机 connector 依赖它）；
     * DAEMON 模式只起接入器；从不主动停本机组件。
     */
    void startDaemon() throws RuntimeContract.IpcException {
        if (connectInFlight) {
            throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "正在接入，请稍候");
        }
        String mode = HostMode.read(context);
        boolean serverUp = HostMode.SERVER.equals(mode) && isServerUp();
        if (HostMode.SERVER.equals(mode) && !serverUp) {
            desiredServer = true;
        }
        if (RuntimeState.DAEMON_STOPPED.equals(RuntimeState.daemonState())
                || RuntimeState.DAEMON_UNCONFIGURED.equals(RuntimeState.daemonState())) {
            RuntimeState.setDaemon(RuntimeState.DAEMON_STARTING, "正在准备运行环境…");
        }
        desiredDaemon = true;
        post();
    }

    void stopDaemon() throws RuntimeContract.IpcException {
        if (connectInFlight) {
            throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "正在接入，请稍候");
        }
        desiredDaemon = false;
        post();
    }

    /** 卸载配置时使用：配置事务在飞也必须能停。 */
    void forceStopDaemon() {
        desiredDaemon = false;
        post();
    }

    void restoreDesired(boolean server, boolean daemon) {
        desiredServer = server;
        desiredDaemon = daemon;
        post();
    }

    /** connect 配置事务：在飞时组件命令与导出都返回 Busy，避免事务提交覆盖用户操作。 */
    boolean beginConnect() {
        synchronized (lock) {
            if (connectInFlight) return false;
            if (RuntimeState.backupActive || BackupJob.isRunning()) return false;
            connectInFlight = true;
            return true;
        }
    }

    void endConnect() {
        synchronized (lock) {
            connectInFlight = false;
        }
    }

    /** host=daemon 切换：先停本机组件并等真的停下来；失败时调用方回滚旧用法。 */
    boolean stopServerStackForModeSwitch(long timeoutMs) {
        desiredServer = false;
        desiredDaemon = false;
        post();
        awaitSettled(timeoutMs);
        return !server.isAlive() && !database.isAlive() && !search.isAlive() && !daemon.isAlive();
    }

    void applyDaemonMode() {
        HostMode.write(context, HostMode.DAEMON);
        // 接入器模式也要设备控制能力：connect 不经过 onStartCommand，这里补一次绑定（幂等）。
        if (device != null) device.ensureBrowserBound();
        desiredServer = false;
        desiredDaemon = true;
        post();
    }

    void applyServerConnect() {
        HostMode.write(context, HostMode.SERVER);
        if (device != null) device.ensureBrowserBound();
        desiredDaemon = true;
        if (isServerUp()) {
            restartDaemon = true;
        } else {
            desiredServer = true;
        }
        post();
    }

    /** 导出把组件按下来的收口：状态按「未运行」展示，通知不残留。 */
    void markBackupStopped() {
        RuntimeState.markServerStopped();
        if (!RuntimeState.DAEMON_UNCONFIGURED.equals(RuntimeState.daemonState())) {
            RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "");
        }
        onStateChanged.run();
    }

    boolean awaitSettled(long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        synchronized (lock) {
            while (settled != generation) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) return false;
                try {
                    lock.wait(remaining);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return false;
                }
            }
            return true;
        }
    }

    /** 没有要跑的组件时，撤掉前台通知并结束 started 状态；服务仍可作为空闲命令端点被 UI 绑着。 */
    void maybeStopSupervisor() {
        if (desiredServer || desiredDaemon) return;
        if (isServerUp() || RuntimeState.hasDaemon()) return;
        service.stopForegroundWhenIdle();
    }

    void onDaemonStateChanged() {
        onStateChanged.run();
    }

    /** 外部（备份）改完状态后唤醒 reconcile。 */
    void wake() {
        post();
    }

    void shutdown() {
        destroyed = true;
        synchronized (lock) {
            lock.notifyAll();
        }
        teardown.shutdown();
        provisioner.shutdown();
        RuntimeState.markServerStopped();
        if (RuntimeState.hasDaemon()) {
            RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "");
        }
    }

    private void onServerLost() {
        RuntimeLog.append(context, "server lost, stopping daemon");
        RuntimeState.setServer(RuntimeState.SERVER_FAILED, "服务启动后退出");
        provisioner.reportFailure("server.start_failed");
        desiredServer = false;
        desiredDaemon = false;
        if (daemon.isAlive() || daemon.isBound()) daemon.stopForReconcile();
        onStateChanged.run();
    }

    private boolean isServerUp() {
        return RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState()) && server.isAlive();
    }

    private void post() {
        synchronized (lock) {
            generation++;
            lock.notifyAll();
        }
    }

    private void startWorker() {
        worker = new Thread(this::runLoop, "bee-runtime-reconcile");
        worker.setDaemon(true);
        worker.start();
    }

    private void runLoop() {
        while (true) {
            int gen;
            synchronized (lock) {
                while (!destroyed && settled == generation) {
                    try {
                        lock.wait();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                if (destroyed) return;
                gen = generation;
            }
            try {
                reconcile();
            } catch (Throwable error) {
                Log.e(TAG, "reconcile failed", error);
            } finally {
                synchronized (lock) {
                    settled = gen;
                    lock.notifyAll();
                }
            }
        }
    }

    private void reconcile() {
        if (destroyed) return;
        if (RuntimeState.backupActive) {
            if (RuntimeState.backupHold) {
                teardown.stopDaemonIfNeeded();
                teardown.stopServerIfNeeded();
                markBackupStopped();
            }
            return;
        }
        String mode = HostMode.read(context);
        boolean wantServer = HostMode.SERVER.equals(mode) && desiredServer;
        boolean wantDaemon = desiredDaemon;

        if (!wantDaemon) teardown.stopDaemonIfNeeded();
        if (!wantServer) teardown.stopServerIfNeeded();

        if (!wantServer && !wantDaemon) {
            maybeStopSupervisor();
            return;
        }
        if (wantServer && !isServerUp()) {
            RuntimeExec.Cancel cancel = () -> destroyed || !desiredServer
                    || !HostMode.SERVER.equals(HostMode.read(context));
            if (!boot.start(cancel)) return;
        }
        if (wantDaemon) startDaemonFlow(wantServer);
    }

    /** 本机服务起来后拉起接入器；DAEMON 模式先准备运行环境，不启停本机组件。 */
    private void startDaemonFlow(boolean serverJustStarted) {
        if (destroyed || RuntimeState.backupActive || daemon == null) return;
        if (restartDaemon) {
            restartDaemon = false;
            daemon.stopForReconcile();
        }
        if (RuntimeState.DAEMON_RUNNING.equals(RuntimeState.daemonState()) && daemon.isAlive()) return;
        if (daemon.isBound() || daemon.isRebinding()) return;
        daemonBoot.start(serverJustStarted, () -> destroyed || !desiredDaemon);
    }
}
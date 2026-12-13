package com.beecodeai.app.server;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

/**
 * 启动前的运行环境准备：安装/当前版本检查、自检、环境（home/tmp/Termux/DNS/技能）、
 * 清理上一轮进程、解析端口。
 *
 * <p>幂等，不启停组件：Server 和接入器两条启动路径共用这一段，不再各写一份。
 * 用户在准备过程中点停止时，通过 {@link Cancel} 在检查点退出，不留下半装环境或旧进程。
 */
final class RuntimeProvisioner {
    /** 安装阶段「连续多久没有任何新文件」才判卡死：不是总时长，慢机不会被误杀。 */
    private static final long INSTALL_STALL_TIMEOUT_MS = 5 * 60_000L;

    static final class Cancelled extends Exception {
    }

    /** 准备失败：code 给安装上报，message/notification 给界面。 */
    static final class Failed extends Exception {
        final String code;
        final String notification;

        Failed(String code, String message, String notification) {
            super(message);
            this.code = code;
            this.notification = notification;
        }
    }

    private final Context context;
    private final Runnable onStateChanged;
    private volatile int generation;
    private volatile long lastProgressAt;
    private volatile boolean abort;
    private volatile boolean destroyed;
    private volatile InstallReporter.Attempt attempt;
    private RuntimeDns runtimeDns;

    RuntimeProvisioner(Context context, Runnable onStateChanged) {
        this.context = context;
        this.onStateChanged = onStateChanged;
    }

    /**
     * 准备运行环境并返回 runtime 根目录。
     *
     * @param cancel 用户取消/期望状态改变的检测点
     * @param log    本次启动的日志流（阶段行与旧版保持同一顺序）
     */
    File prepare(RuntimeExec.Cancel cancel, boolean reportInstall, FileOutputStream log)
            throws Cancelled, Failed {
        abort = false;
        File dataRoot = RuntimeExec.dataRoot(context);
        File runtimeRoot = RuntimeInstaller.runtimeDir(context);
        if (reportInstall && !RuntimeInstaller.isCurrent(runtimeRoot)) {
            try {
                attempt = InstallReporter.begin(context, InstallReporter.ensureServerId(dataRoot),
                        RuntimeInstaller.installedBuildId(runtimeRoot));
            } catch (IOException serverIdError) {
                throw new Failed("runtime.install_failed", "运行环境安装失败", "运行环境安装失败");
            }
        }
        int gen = ++generation;
        if (reportInstall) startInstallWatchdog(gen, cancel);
        File root;
        try {
            root = RuntimeInstaller.ensureInstalled(context, gen,
                    done -> lastProgressAt = System.currentTimeMillis(),
                    () -> cancel.cancelled() || abort);
        } catch (RuntimeInstaller.CancelledException ignored) {
            throw new Cancelled();
        } catch (IOException installError) {
            if (cancelled(cancel)) throw new Cancelled();
            throw new Failed("runtime.install_failed", "运行环境安装失败", "运行环境安装失败");
        } finally {
            // 安装结束（成功 / 取消 / 异常）看门狗就下岗，后面是数据库与服务阶段。
            lastProgressAt = 0;
        }
        // 启动自愈：只校验/恢复启动必需集（bun/meilisearch/PGlite+库+server/daemon 资产+server/drizzle 迁移）。
        // 失败必须显式报错：不能带着坏文件继续起服务。
        try {
            RuntimeIntegrity.ensureIntact(context, root, line -> RuntimeLog.write(log, line));
        } catch (IOException integrityError) {
            RuntimeLog.write(log, "integrity failed: " + integrityError);
            throw new Failed("runtime.corrupted", "运行环境损坏且无法自动修复",
                    "运行环境损坏，请升级或重装 App");
        }
        // npm/pip 的镜像与全局安装落点跟着运行时走：升级 APK 后仍然生效，且不依赖 shell 环境。
        RuntimeEnvironment.ensurePackageConfig(root, dataRoot, log);
        File home = new File(dataRoot, "home");
        File tmp = new File(dataRoot, "tmp");
        home.mkdirs();
        tmp.mkdirs();
        home.setReadable(true, true);
        home.setWritable(true, true);
        home.setExecutable(true, true);
        tmp.setReadable(true, true);
        tmp.setWritable(true, true);
        tmp.setExecutable(true, true);
        File termuxPrefix = ensureTermuxBootstrap(dataRoot, root, log);
        startDns(root, dataRoot, termuxPrefix, log, cancel);
        RuntimeLog.write(log, "runtime=" + root.getAbsolutePath());
        // 内置技能是辅助资产：复制失败只记日志，不阻断服务启动。
        try {
            RuntimeInstaller.copySkills(root, home);
            RuntimeLog.write(log, "skills copied");
        } catch (Throwable skillsError) {
            RuntimeLog.write(log, "skills copy failed: " + skillsError);
        }
        if (cancelled(cancel)) throw new Cancelled();
        // App 进程被系统回收后，上一轮的运行环境进程不会跟着退出：不清掉的话，遗留 server
        // 会替我们应答 health，新进程明明死于 EADDRINUSE，界面却报「服务已启动 · 运行中」。
        if (!RuntimeExec.reclaim(context, dataRoot, log)) {
            if (cancelled(cancel)) throw new Cancelled();
            throw new Failed("runtime.stale_processes", "上一轮服务没有退出",
                    "上一轮服务没有退出，请稍后重试");
        }
        if (cancelled(cancel)) throw new Cancelled();
        try {
            RuntimePorts.resolve(dataRoot);
        } catch (Throwable error) {
            RuntimeLog.write(log, "ports resolve failed: " + error);
            throw new Failed("server.start_failed", "没有可用的本机端口段",
                    "服务启动失败：端口不可用");
        }
        RuntimePorts ports = RuntimePorts.current();
        RuntimeLog.write(log, "ports: server=" + ports.server + " database=" + ports.database
                + " search=" + ports.search + " adb=" + ports.adb
                + " uid=" + android.os.Process.myUid());
        return root;
    }

    /** 启动前确认端口真空：首选段被占时 resolve 已跳过，这里拦住解析后到 bind 前的竞态。 */
    Failed checkPorts(ServerRuntime server) {
        RuntimePorts ports = RuntimePorts.current();
        if (RuntimeExec.isPortOpen(ports.server)) {
            String existingServerId = server.probeServerId(ports.server);
            return existingServerId == null
                    ? new Failed("server.start_failed", "端口 " + ports.server + " 被其它应用占用",
                    "服务启动失败：端口被占用")
                    : new Failed("server.start_failed", "另一个艺爪编程版本正在使用本机服务",
                    "服务启动失败：另一个艺爪编程版本正在使用本机服务，先停掉它再试");
        }
        for (int port : new int[]{ports.database, ports.search}) {
            if (RuntimeExec.isPortOpen(port)) {
                return new Failed("server.start_failed", "端口 " + port + " 被其它应用占用",
                        "服务启动失败：端口被占用");
            }
        }
        return null;
    }

    /** 安装成功：先摘下 Attempt，再发结束，避免随后 watcher 的失败把成功覆盖成失败。 */
    void reportSuccess() {
        InstallReporter.Attempt current = attempt;
        attempt = null;
        if (current != null) current.success();
    }

    /**
     * 服务起来了但 30 秒内没就绪：界面保持「服务已启动，数据库不可用」，安装上报按失败处理。
     * message 用 health 的 state/error——固定码说不清是库连不上、初始化失败还是没响应。
     */
    void reportNotReady(String health) {
        InstallReporter.Attempt current = attempt;
        attempt = null;
        if (current != null) current.fail("server.ready_timeout", ServerRuntime.healthSummary(health));
    }

    void reportFailure(String code) {
        InstallReporter.Attempt current = attempt;
        attempt = null;
        if (current != null) current.fail(code, null);
    }

    /** 用户取消或走到 finally 仍未结束的安装：补一条中断；已结束的 Attempt 是 no-op。 */
    void reportInterrupted() {
        InstallReporter.Attempt current = attempt;
        attempt = null;
        if (current != null) current.fail("internal.interrupted", "用户取消");
    }

    boolean isAborted() {
        return abort;
    }

    /** 销毁：置位并停 DNS；之后再走到启动路径的 worker 不会创建实例。 */
    synchronized void shutdown() {
        destroyed = true;
        abort = true;
        if (runtimeDns != null) {
            runtimeDns.stop();
            runtimeDns = null;
        }
    }

    static String phaseCode(String phase) {
        switch (phase) {
            case "database":
                return "database.start_failed";
            case "search":
                return "search.start_failed";
            case "server":
                return "server.start_failed";
            default:
                return "runtime.install_failed";
        }
    }

    private boolean cancelled(RuntimeExec.Cancel cancel) {
        return abort || cancel.cancelled();
    }

    private void startInstallWatchdog(int gen, RuntimeExec.Cancel cancel) {
        lastProgressAt = System.currentTimeMillis();
        Thread watchdog = new Thread(() -> {
            while (true) {
                try {
                    Thread.sleep(5_000);
                } catch (InterruptedException ignored) {
                    return;
                }
                long last = lastProgressAt;
                if (last == 0 || gen != generation || cancel.cancelled()) return;
                if (System.currentTimeMillis() - last <= INSTALL_STALL_TIMEOUT_MS) continue;
                abort = true;
                RuntimeState.setServer(RuntimeState.SERVER_FAILED, "运行环境准备超时");
                onStateChanged.run();
                reportFailure("runtime.install_timeout");
                RuntimeLog.append(context, "FATAL 运行环境准备超时");
                return;
            }
        }, "bee-install-watchdog");
        watchdog.setDaemon(true);
        watchdog.start();
    }

    private File ensureTermuxBootstrap(File dataRoot, File root, FileOutputStream log) {
        try {
            return TermuxBootstrap.ensureInstalled(context, dataRoot, root,
                    line -> RuntimeLog.write(log, line));
        } catch (Throwable error) {
            RuntimeLog.write(log, "termux bootstrap failed: " + error);
            return null;
        }
    }

    /**
     * 启动 DNS 状态服务：一个 service 实例最多一个对象。
     *
     * <p>创建与销毁在同一把锁里：服务已销毁（或本机服务已取消）时一律不创建，避免在
     * 已销毁的 service 上留下没人 stop 的实例（固定名字会被它占住，下次 bind 报 EADDRINUSE）。
     */
    private synchronized void startDns(File root, File dataRoot, File userPrefix,
                                       FileOutputStream log, RuntimeExec.Cancel cancel) {
        if (destroyed || cancel.cancelled()) {
            RuntimeLog.write(log, "dns: 服务已销毁或已取消，跳过启动");
            return;
        }
        if (runtimeDns != null) return;
        RuntimeDns dns = new RuntimeDns(context.getApplicationContext(), root, dataRoot, userPrefix,
                TermuxBootstrap.rootfsDir(dataRoot), line -> RuntimeLog.append(context, line));
        if (!dns.start()) {
            // 失败实例立即收口并丢弃，下次启动创建新对象；不复用半成品。
            dns.stop();
            return;
        }
        runtimeDns = dns;
    }

}

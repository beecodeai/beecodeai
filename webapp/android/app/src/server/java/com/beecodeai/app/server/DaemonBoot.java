package com.beecodeai.app.server;

import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;

/**
 * 接入器启动流水线：运行环境（DAEMON 模式需要）→ 配置（已有配置 / 一次性配置码 / 登录码换配置）
 * → 绑定 {@code :daemon}。
 *
 * <p>和 {@link RuntimeBoot} 共用 {@link RuntimeProvisioner}，不另写一份安装/自检/环境准备。
 * 只负责接入器本身，不启停本机组件——SERVER 模式先起本机服务是为了让本机 connector 有服务可用。
 */
final class DaemonBoot {
    private final android.content.Context context;
    private final RuntimeProvisioner provisioner;
    private final DaemonRuntime daemon;
    private final Runnable onStateChanged;

    DaemonBoot(android.content.Context context, RuntimeProvisioner provisioner,
               DaemonRuntime daemon, Runnable onStateChanged) {
        this.context = context;
        this.provisioner = provisioner;
        this.daemon = daemon;
        this.onStateChanged = onStateChanged;
    }

    /** @param serverJustStarted 本机服务刚起来（运行环境已就绪、允许用登录码换配置） */
    void start(boolean serverJustStarted, RuntimeExec.Cancel cancel) {
        FileOutputStream log = null;
        try {
            log = RuntimeLog.open(context);
            File root = RuntimeInstaller.runtimeDir(context);
            if (!serverJustStarted) {
                RuntimeLog.write(log, "\n===== start daemon only " + RuntimeLog.now() + " =====");
                RuntimeState.setDaemon(RuntimeState.DAEMON_STARTING, "正在准备运行环境…");
                onStateChanged.run();
                try {
                    root = provisioner.prepare(cancel, false, log);
                } catch (RuntimeProvisioner.Cancelled cancelled) {
                    provisioner.reportInterrupted();
                    if (cancel.cancelled()) {
                        RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "");
                        onStateChanged.run();
                    }
                    return;
                } catch (RuntimeProvisioner.Failed failure) {
                    RuntimeLog.write(log, "daemon-only prepare failed: " + failure.getMessage());
                    RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, failure.notification);
                    onStateChanged.run();
                    return;
                }
                if (cancel.cancelled()) return;
            }
            File dataRoot = RuntimeExec.dataRoot(context);
            if (!daemon.ensureConfigured(dataRoot, log, serverJustStarted)) return;
            RuntimeState.setDaemon(RuntimeState.DAEMON_STARTING, "正在接入服务器…");
            onStateChanged.run();
            daemon.launch(root, dataRoot, log);
        } catch (Exception error) {
            Log.w("BeeDaemonBoot", "daemon start failed", error);
            RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "接入器启动失败：" + error);
            onStateChanged.run();
        } finally {
            if (log != null) {
                try {
                    log.close();
                } catch (Exception ignored) {
                }
            }
        }
    }
}

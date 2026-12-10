package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

/**
 * 备份与运行时的接缝：导出期间按下运行时、起独立备份库、结束时按最新期望状态恢复。
 *
 * <p>BackupJob 只负责导出流水线，不再直接调用监护服务的静态方法；两边通过这里解耦，
 * 数据库的起停也只有一套（备份库是另一个 {@link DatabaseRuntime} 实例，不污染主看护）。
 */
final class BackupHost {
    private static final String TAG = "BeeBackupHost";
    private static volatile BackupHost current;

    private final Context context;
    private final RuntimeSupervisorService service;
    private final RuntimeController controller;
    private final DatabaseRuntime backupDatabase;

    BackupHost(RuntimeSupervisorService service) {
        this.service = service;
        this.context = service;
        this.controller = service.controller();
        this.backupDatabase = new DatabaseRuntime(context, null);
    }

    static void install(BackupHost host) {
        current = host;
    }

    static BackupHost get() {
        return current;
    }

    JSONObject exportBackup(String password) throws RuntimeContract.IpcException {
        if (controller.isConnectInFlight()) {
            throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "正在接入，请稍候");
        }
        if (BackupJob.isRunning()) {
            throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "已经有一个导出在进行");
        }
        if (password == null || password.length() < 8) {
            throw new RuntimeContract.IpcException(RuntimeContract.INVALID_PARAMS, "备份密码至少 8 位");
        }
        if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) {
            throw new RuntimeContract.IpcException(RuntimeContract.NOT_RUNNING, "本机服务没有运行，无法导出");
        }
        try {
            BackupJob.start(context, password);
        } catch (BackupJob.Failure failure) {
            throw new RuntimeContract.IpcException(RuntimeContract.FAILED, failure.getMessage());
        }
        return new JSONObject();
    }

    JSONObject status() throws Exception {
        return LocalRuntimeStatus.toJs(BackupJob.status());
    }

    /** 取消回执：cancelled=false 表示没有导出在跑，或文件已写完不能再取消。 */
    JSONObject cancel() {
        JSONObject result = new JSONObject();
        try {
            result.put("cancelled", BackupJob.cancel());
        } catch (Exception ignored) {
        }
        return result;
    }

    // ---- BackupJob 使用的静态接缝 ----

    /** 导出第一步：按下运行时并按依赖顺序停组件，保留监护人进程与前台通知。 */
    static void prepareForBackup() {
        BackupHost host = current;
        if (host == null) return;
        RuntimeState.backupActive = true;
        RuntimeState.backupHold = true;
        host.controller.wake();
        host.controller.awaitSettled(30_000);
        host.setNotification("正在导出备份 · 停止服务");
    }

    /** 备份结束：恢复心跳看护与 reconcile，按最新期望状态收敛（用户导出中点停止就以停止为准）。 */
    static void endBackup() {
        BackupHost host = current;
        if (host == null) return;
        RuntimeState.backupActive = false;
        RuntimeState.backupHold = false;
        host.controller.wake();
    }

    /** 导出期间起一个全新的 :database：导出不污染主进程会话（prepared statement / search_path）。 */
    static void startDatabaseForBackup() throws Exception {
        BackupHost host = current;
        if (host == null) throw new IllegalStateException("本机服务没有运行");
        host.startBackupDatabase();
    }

    static void stopDatabaseForBackup() {
        BackupHost host = current;
        if (host != null) host.stopBackupDatabase();
    }

    /** 导出中把前台通知换成导出文案；渠道和 ID 与正常运行时相同。 */
    static void setNotification(String text) {
        BackupHost host = current;
        if (host == null) return;
        host.service.showForeground(text);
    }

    static void setRestoring(boolean restoring) {
        RuntimeState.backupRestoring = restoring;
    }

    /** 导出结束后要恢复的常规通知文案；null 表示没有可显示的运行状态。 */
    static String normalNotificationText() {
        return RuntimeState.normalNotificationText();
    }

    static boolean isServiceAlive() {
        return RuntimeSupervisorService.instance() != null;
    }

    static void startService(Context context) {
        // 导出结束要恢复运行时：先放开备份暂停，否则 reconcile 仍被 backupActive 挡住，
        // 启动请求会一直排队，restoreServer 永远等不到 running。
        RuntimeState.backupActive = false;
        RuntimeState.backupHold = false;
        if (current != null) current.controller.wake();
        RuntimeSupervisorService.start(context);
    }

    private void startBackupDatabase() throws Exception {
        // prepareForBackup 已经停过服务；这里只需确保端口真空出来再起新进程。
        RuntimeExec.waitForPortClosed(RuntimePorts.current().database, 10_000);
        File root = RuntimeInstaller.runtimeDir(context);
        File dataRoot = RuntimeExec.dataRoot(context);
        try (FileOutputStream log = new FileOutputStream(new File(dataRoot, "backup.log"), true)) {
            RuntimeLog.write(log, "$ pglite for backup");
            // 备份进程不写心跳：不能污染主看护。
            backupDatabase.start(root, false, log);
        }
        if (!RuntimeExec.waitForPort("127.0.0.1", RuntimePorts.current().database, 60_000, null)) {
            throw new IOException("数据库启动超时");
        }
    }

    private void stopBackupDatabase() {
        backupDatabase.stop();
        RuntimeExec.waitForPortClosed(RuntimePorts.current().database, 10_000);
    }
}

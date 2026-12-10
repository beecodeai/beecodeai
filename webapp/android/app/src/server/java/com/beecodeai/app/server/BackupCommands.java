package com.beecodeai.app.server;

/**
 * 备份域：导出、状态、取消（3 条）。
 *
 * <p>处理器归 {@link BackupHost}：导出期间运行时暂停，结束按最新期望状态收敛；
 * 导出是异步的，受理即返回，进度走事件通道、状态走 getBackupStatus。
 */
final class BackupCommands {
    static final String EXPORT_BACKUP = "exportBackup";
    static final String GET_BACKUP_STATUS = "getBackupStatus";
    static final String CANCEL_BACKUP = "cancelBackup";

    static final long T_EXPORT_BACKUP = 10_000L;
    static final long T_GET_BACKUP_STATUS = 5_000L;
    static final long T_CANCEL_BACKUP = 3_000L;

    private BackupCommands() {}

    static void register(RuntimeContract.Registry registry, RuntimeSupervisorService service) {
        BackupHost backup = service.backup();
        registry.register(EXPORT_BACKUP, T_EXPORT_BACKUP,
                params -> backup.exportBackup(params.optString("password", null)));
        registry.register(GET_BACKUP_STATUS, T_GET_BACKUP_STATUS, params -> backup.status());
        registry.register(CANCEL_BACKUP, T_CANCEL_BACKUP, params -> backup.cancel());
    }
}

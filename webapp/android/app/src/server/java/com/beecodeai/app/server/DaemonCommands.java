package com.beecodeai.app.server;

import org.json.JSONObject;

/**
 * 接入器域：接入配置、刷新电脑信息、启动/停止、卸载配置（5 条）。
 *
 * <p>处理器归 {@link DaemonRuntime} 与 {@link RuntimeController}：配置事务是独占的，
 * 在飞时组件命令返回 Busy；启动/停止只改期望状态，由 reconcile 收敛。
 */
final class DaemonCommands {
    static final String CONNECT_DAEMON = "connectDaemon";
    static final String REFRESH_DAEMON_INFO = "refreshDaemonInfo";
    static final String START_DAEMON = "startDaemon";
    static final String STOP_DAEMON = "stopDaemon";
    static final String UNINSTALL_DAEMON = "uninstallDaemon";

    /** prepare 与 enroll 各 10s 连接 + 20s 读，host=daemon 还要等最多 30s 停服务；预算覆盖最坏 90s。 */
    static final long T_CONNECT_DAEMON = 100_000L;
    static final long T_REFRESH_DAEMON_INFO = 40_000L;
    static final long T_START_DAEMON = 5_000L;
    static final long T_STOP_DAEMON = 10_000L;
    static final long T_UNINSTALL_DAEMON = 10_000L;

    private DaemonCommands() {}

    static void register(RuntimeContract.Registry registry, RuntimeSupervisorService service) {
        DaemonRuntime daemon = service.daemon();
        registry.register(CONNECT_DAEMON, T_CONNECT_DAEMON, params -> {
            String host = "server".equals(params.optString("host", "")) ? "server" : "daemon";
            return daemon.connect(params.optString("code", ""), host);
        });
        registry.register(REFRESH_DAEMON_INFO, T_REFRESH_DAEMON_INFO, params -> daemon.refreshInfo());
        registry.register(START_DAEMON, T_START_DAEMON, params -> {
            RuntimeSupervisorService.startDaemonOnly(service);
            return new JSONObject();
        });
        registry.register(STOP_DAEMON, T_STOP_DAEMON, params -> {
            service.controller().stopDaemon();
            return new JSONObject();
        });
        registry.register(UNINSTALL_DAEMON, T_UNINSTALL_DAEMON, params -> {
            daemon.uninstall();
            return new JSONObject();
        });
    }
}

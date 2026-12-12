package com.beecodeai.app.server;

import org.json.JSONObject;

/**
 * 运行时域：状态快照、启动、停止、重启单个组件、开机自启开关（5 条）。
 *
 * <p>前四个动作由 {@link RuntimeController} 收口：命令只改期望状态或置一个一次性意图，
 * 进度看状态；启动/停止是幂等的，重复点击不会并行装第二份运行环境。开机自启开关只写一个
 * 本地偏好，不经过控制器。
 */
final class RuntimeCommands {
    static final String GET_RUNTIME_STATUS = "getRuntimeStatus";
    static final String START_RUNTIME = "startRuntime";
    static final String STOP_RUNTIME = "stopRuntime";
    static final String RESTART_COMPONENT = "restartComponent";
    /** 开机自启开关：写偏好这一步归监护人进程，和读状态、开机广播共用同一份缓存。 */
    static final String SET_AUTO_START = "setAutoStart";

    static final long T_GET_RUNTIME_STATUS = 5_000L;
    static final long T_START_RUNTIME = 3_000L;
    static final long T_STOP_RUNTIME = 3_000L;
    /**
     * 客户端预算：组件重启要等它真的回来再回执。
     *
     * <p>命令侧等 45 秒（{@code T_RESTART_COMPONENT - 5s}）。重启路径上的就绪等待都收在它之内：
     * 数据库停旧进程 + 端口真空最多 10 秒、就绪 25 秒；搜索就绪 30 秒。这样超出预算时
     * 用户拿到的是组件级原因（例如「数据库没有启动起来」），不是笼统的「重启超时」。
     */
    static final long T_RESTART_COMPONENT = 50_000L;
    /** 只写一个布尔偏好，不启停任何进程。 */
    static final long T_SET_AUTO_START = 5_000L;

    /** 能单独重启的组件：只有为本机服务而存在的子进程。 */
    static final String COMPONENT_DATABASE = "database";
    static final String COMPONENT_SEARCH = "search";
    static final String COMPONENT_DAEMON = "daemon";

    private RuntimeCommands() {}

    static void register(RuntimeContract.Registry registry, RuntimeSupervisorService service) {
        registry.register(GET_RUNTIME_STATUS, T_GET_RUNTIME_STATUS,
                params -> LocalRuntimeStatus.getStatus(service));
        registry.register(START_RUNTIME, T_START_RUNTIME, params -> {
            RuntimeSupervisorService.start(service);
            return new JSONObject();
        });
        registry.register(STOP_RUNTIME, T_STOP_RUNTIME, params -> {
            service.controller().stopRuntime();
            return new JSONObject();
        });
        registry.register(RESTART_COMPONENT, T_RESTART_COMPONENT, params -> {
            service.controller().restartComponent(params.optString("component", ""));
            return new JSONObject();
        });
        registry.register(SET_AUTO_START, T_SET_AUTO_START, params -> {
            if (!params.has("enabled") || params.isNull("enabled")) {
                throw new RuntimeContract.IpcException(RuntimeContract.INVALID_PARAMS, "enabled 必填");
            }
            boolean enabled = params.optBoolean("enabled", false);
            if (!AutoStart.setEnabled(service, enabled)) {
                throw new RuntimeContract.IpcException(RuntimeContract.FAILED,
                        "开机自启设置没有保存成功，请重试。");
            }
            return new JSONObject().put("enabled", enabled);
        });
    }
}

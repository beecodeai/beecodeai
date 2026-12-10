package com.beecodeai.app.server;

import org.json.JSONObject;

/**
 * 运行时域：状态快照、启动、停止（3 条）。
 *
 * <p>这三个动作都由 {@link RuntimeController} 收口：命令只改期望状态，进度看状态；
 * 启动/停止是幂等的，重复点击不会并行装第二份运行环境。
 */
final class RuntimeCommands {
    static final String GET_RUNTIME_STATUS = "getRuntimeStatus";
    static final String START_RUNTIME = "startRuntime";
    static final String STOP_RUNTIME = "stopRuntime";

    static final long T_GET_RUNTIME_STATUS = 5_000L;
    static final long T_START_RUNTIME = 3_000L;
    static final long T_STOP_RUNTIME = 3_000L;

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
    }
}

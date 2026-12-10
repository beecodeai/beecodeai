package com.beecodeai.app.server;

import org.json.JSONObject;

/**
 * 设备控制域：幽灵进程守卫、重新发现无线调试、开关 adb、配对（5 条）。
 *
 * <p>处理器归 {@link DeviceRuntime}；配对与刷新互不阻塞（刷新只触发即返回）。
 */
final class DeviceCommands {
    static final String SET_PHANTOM_GUARD = "setPhantomGuard";
    static final String REFRESH_ADB = "refreshAdb";
    static final String ENABLE_ADB = "enableAdb";
    static final String DISABLE_ADB = "disableAdb";
    static final String PAIR_ADB = "pairAdb";

    static final long T_SET_PHANTOM_GUARD = 30_000L;
    static final long T_REFRESH_ADB = 5_000L;
    static final long T_ENABLE_ADB = 25_000L;
    static final long T_DISABLE_ADB = 25_000L;
    static final long T_PAIR_ADB = 20_000L;

    private DeviceCommands() {}

    static void register(RuntimeContract.Registry registry, RuntimeSupervisorService service) {
        DeviceRuntime device = service.device();
        registry.register(SET_PHANTOM_GUARD, T_SET_PHANTOM_GUARD, params -> {
            if (!params.has("enabled") || params.isNull("enabled")) {
                throw new RuntimeContract.IpcException(RuntimeContract.INVALID_PARAMS, "enabled 必填");
            }
            return device.setPhantomGuard(params.optBoolean("enabled", false));
        });
        registry.register(REFRESH_ADB, T_REFRESH_ADB, params -> {
            device.refreshAdb();
            return new JSONObject();
        });
        registry.register(ENABLE_ADB, T_ENABLE_ADB, params -> {
            device.enableAdb();
            return new JSONObject();
        });
        registry.register(DISABLE_ADB, T_DISABLE_ADB, params -> {
            device.disableAdb();
            return new JSONObject();
        });
        registry.register(PAIR_ADB, T_PAIR_ADB, params -> {
            String code = params.optString("code", "").trim();
            if (!code.matches("\\d{6}")) {
                throw new RuntimeContract.IpcException(RuntimeContract.INVALID_PARAMS, "配对码是 6 位数字");
            }
            return device.pairAdb(code);
        });
    }
}

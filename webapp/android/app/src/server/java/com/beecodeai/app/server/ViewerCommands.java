package com.beecodeai.app.server;

import org.json.JSONObject;

/**
 * 查看器域：设备/屏幕/浏览器状态、打开与关闭查看器（3 条）。
 *
 * <p>处理器归 {@link DeviceRuntime}：屏幕、浏览器与控制端口都只存在于监护进程，
 * 参数校验也只在这里做一次。
 */
final class ViewerCommands {
    static final String GET_VIEWER_STATUS = "getViewerStatus";
    static final String START_VIEWER = "startViewer";
    static final String STOP_VIEWER = "stopViewer";

    static final long T_GET_VIEWER_STATUS = 3_000L;
    static final long T_START_VIEWER = 25_000L;
    static final long T_STOP_VIEWER = 5_000L;

    private ViewerCommands() {}

    static void register(RuntimeContract.Registry registry, RuntimeSupervisorService service) {
        DeviceRuntime device = service.device();
        registry.register(GET_VIEWER_STATUS, T_GET_VIEWER_STATUS,
                params -> device.viewerStatus());
        registry.register(START_VIEWER, T_START_VIEWER, params -> {
            String source = params.optString("source", "");
            if (!DeviceRuntime.isViewerSource(source)) {
                throw new RuntimeContract.IpcException(RuntimeContract.INVALID_PARAMS,
                        "source 必须是 screen 或 browser");
            }
            return device.startViewer(source);
        });
        registry.register(STOP_VIEWER, T_STOP_VIEWER, params -> {
            String source = params.optString("source", "");
            if (!DeviceRuntime.isViewerSource(source)) {
                throw new RuntimeContract.IpcException(RuntimeContract.INVALID_PARAMS,
                        "source 必须是 screen 或 browser");
            }
            return device.stopViewer(source);
        });
    }
}

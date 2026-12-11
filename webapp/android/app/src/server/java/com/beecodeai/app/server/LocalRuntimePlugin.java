package com.beecodeai.app.server;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 手机服务端版的控制面桥：WebView 里的「本机」页通过它读取/操作本机服务端与接入器。
 *
 * <p>它自己<b>不再是</b>本机状态的持有者：监护服务声明在 {@code :supervisor} 进程后，服务状态、
 * 接入器状态、adb/查看器状态都只存在于那个进程。这里的读与写统一经 {@link RuntimeIpc} 转到
 * {@code :supervisor}，本进程只保留「必须发生在 UI 进程」的动作：
 * 权限申请、系统设置跳转、{@code notifyListeners}、日志文件读取与导出。
 *
 * <p>参数只在宿主校验（{@link RuntimeContract}），这里只做 Capacitor 参数到 JSON 的适配，
 * 不重复校验、不解释结果。
 */
@CapacitorPlugin(
        name = "LocalRuntime",
        permissions = {
            @Permission(
                    alias = "storage",
                    strings = {
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE
                    })
        })
public class LocalRuntimePlugin extends Plugin {
    static final String TAG = "BeeLocalRuntime";

    /** 到 {@code :supervisor} 的命令通道；本进程不持有任何服务状态。 */
    private RuntimeIpc ipc;
    /**
     * 插件方法在 UI 主线程被调用；IPC 等待不能占主线程，否则 refresh/connect 这类长命令
     * 会把 WebView 冻住，后面的停止命令也发不出去。每条命令一个短命 worker。
     */
    private final ExecutorService workers = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "BeeLocalRuntimeCall");
        thread.setDaemon(true);
        return thread;
    });

    @Override
    public void load() {
        ipc = new RuntimeIpc(getContext());
        ipc.setListener((name, payload) -> {
            if (getActivity() == null) return;
            JSObject status = new JSObject();
            java.util.Iterator<String> names = payload.keys();
            while (names.hasNext()) {
                String key = names.next();
                // 显式 null 要保留成 null：put(key, null) 会删键，页面就看不出「字段存在且为空」。
                status.put(key, payload.isNull(key) ? JSONObject.NULL : payload.opt(key));
            }
            if (!payload.has("progress")) status.put("progress", new JSObject());
            getActivity().runOnUiThread(() -> notifyListeners(name, status));
        });
        ipc.bind();
    }

    @Override
    protected void handleOnDestroy() {
        workers.shutdownNow();
        ipc.setListener(null);
        ipc.unbind();
        super.handleOnDestroy();
    }

    /** 把宿主返回的 JSON 解成页面要的对象；数值/布尔原样透传。 */
    private void resolve(PluginCall call, JSONObject result) {
        JSObject out = new JSObject();
        java.util.Iterator<String> names = result.keys();
        while (names.hasNext()) {
            String key = names.next();
            // 显式 null 要保留成 null：put(key, null) 会删键，页面就看不出「字段存在且为空」。
            out.put(key, result.isNull(key) ? JSONObject.NULL : result.opt(key));
        }
        call.resolve(out);
    }

    /**
     * 转一条命令到 {@code :supervisor}。失败按宿主的 code/message 回给页面：
     * 「服务未运行」这类失败要能被页面区分，不能都压成一句通用错误。
     */
    private void forward(PluginCall call, String method, JSONObject params) {
        workers.execute(() -> {
            try {
                resolve(call, ipc.call(method, params));
            } catch (RuntimeContract.IpcException error) {
                // 命令失败要能在日志里定位是哪一条，但不按秒刷屏：「启动中」时页面会轮询状态。
                Log.w(TAG, "command " + method + " failed: " + error.code + " " + error.getMessage());
                call.reject(error.getMessage(), error.code);
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "操作失败" : error.getMessage(), "Failed");
            }
        });
    }

    private static JSONObject params() {
        return new JSONObject();
    }

    @PluginMethod
    public void getRuntimeStatus(PluginCall call) {
        forward(call, RuntimeCommands.GET_RUNTIME_STATUS, params());
    }

    @PluginMethod
    public void startRuntime(PluginCall call) {
        forward(call, RuntimeCommands.START_RUNTIME, params());
    }

    @PluginMethod
    public void stopRuntime(PluginCall call) {
        // 停止顺序在监护人进程里完成：先回复，再停接入器/PG/Server 并撤通知。
        // 服务可能在回复送达前退出：这种情况说明「已经停了」，按成功返回。
        workers.execute(() -> {
            try {
                resolve(call, ipc.call(RuntimeCommands.STOP_RUNTIME, params()));
            } catch (RuntimeContract.IpcException error) {
                if (RuntimeContract.SERVICE_UNAVAILABLE.equals(error.code)) {
                    call.resolve(new JSObject());
                    return;
                }
                Log.w(TAG, "command stopRuntime failed: " + error.code + " " + error.getMessage());
                call.reject(error.getMessage(), error.code);
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "操作失败" : error.getMessage(), "Failed");
            }
        });
    }

    @PluginMethod
    public void getViewerStatus(PluginCall call) {
        forward(call, ViewerCommands.GET_VIEWER_STATUS, params());
    }

    @PluginMethod
    public void startViewer(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("source", call.getString("source"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, ViewerCommands.START_VIEWER, payload);
    }

    @PluginMethod
    public void stopViewer(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("source", call.getString("source"));
        } catch (Exception ignored) {
            // 同上。
        }
        forward(call, ViewerCommands.STOP_VIEWER, payload);
    }

    @PluginMethod
    public void setPhantomGuard(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("enabled", call.getBoolean("enabled"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, DeviceCommands.SET_PHANTOM_GUARD, payload);
    }

    @PluginMethod
    public void refreshAdb(PluginCall call) {
        forward(call, DeviceCommands.REFRESH_ADB, params());
    }

    @PluginMethod
    public void enableAdb(PluginCall call) {
        forward(call, DeviceCommands.ENABLE_ADB, params());
    }

    @PluginMethod
    public void disableAdb(PluginCall call) {
        forward(call, DeviceCommands.DISABLE_ADB, params());
    }

    @PluginMethod
    public void pairAdb(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("code", call.getString("code"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, DeviceCommands.PAIR_ADB, payload);
    }

    @PluginMethod
    public void connectDaemon(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("code", call.getString("code"));
            payload.put("host", call.getString("host"));
        } catch (Exception ignored) {
            // 字符串不会序列化失败。
        }
        forward(call, DaemonCommands.CONNECT_DAEMON, payload);
    }

    @PluginMethod
    public void refreshDaemonInfo(PluginCall call) {
        forward(call, DaemonCommands.REFRESH_DAEMON_INFO, params());
    }

    @PluginMethod
    public void startDaemon(PluginCall call) {
        forward(call, DaemonCommands.START_DAEMON, params());
    }

    @PluginMethod
    public void stopDaemon(PluginCall call) {
        forward(call, DaemonCommands.STOP_DAEMON, params());
    }

    @PluginMethod
    public void uninstallDaemon(PluginCall call) {
        forward(call, DaemonCommands.UNINSTALL_DAEMON, params());
    }

    /**
     * 一键导出加密备份。
     *
     * <p>写入公共下载目录在 Android 8/9 需要存储权限：先在停服务之前申请，
     * 拒绝就直接回错误，服务保持运行。
     */
    @PluginMethod
    public void exportBackup(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "backupStoragePermission");
            return;
        }
        startBackup(call);
    }

    @PermissionCallback
    private void backupStoragePermission(PluginCall call) {
        if (getPermissionState("storage") != PermissionState.GRANTED) {
            call.reject("没有存储权限，无法保存备份。请允许「存储」权限后重试。",
                    "BACKUP_PERMISSION_DENIED");
            return;
        }
        startBackup(call);
    }

    private void startBackup(PluginCall call) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("password", call.getString("password"));
        } catch (Exception ignored) {
            // 参数缺失由宿主按 InvalidParams 返回。
        }
        forward(call, BackupCommands.EXPORT_BACKUP, payload);
    }

    @PluginMethod
    public void getBackupStatus(PluginCall call) {
        forward(call, BackupCommands.GET_BACKUP_STATUS, params());
    }

    @PluginMethod
    public void cancelBackup(PluginCall call) {
        forward(call, BackupCommands.CANCEL_BACKUP, params());
    }

    /**
     * 打开系统「开发者选项」。
     *
     * <p>直接 startActivity：这个页面是本进程能自行打开的，不需要 adb 通道；
     * 走 {@link AdbController} 会在这个进程里再建一个单例，和服务进程抢同一个无线调试端口。
     */
    @PluginMethod
    public void openDeveloperSettings(PluginCall call) {
        try {
            getContext().startActivity(LocalSettingsIntents.developerOptions());
            call.resolve();
        } catch (Exception error) {
            Log.w(TAG, "open developer settings failed", error);
            call.reject("打不开开发者选项，请手动到系统设置里打开。", "OpenSettingsFailed");
        }
    }

    /** 打开系统「无障碍」设置；首次开启要用户自己点，App 不代开。 */
    @PluginMethod
    public void openAccessibilitySettings(PluginCall call) {
        try {
            getContext().startActivity(LocalSettingsIntents.accessibilitySettings());
            call.resolve();
        } catch (Exception error) {
            Log.w(TAG, "open accessibility settings failed", error);
            call.reject("打不开无障碍设置，请手动到系统设置里打开。", "OpenSettingsFailed");
        }
    }

    /**
     * 共享存储的授权状态：granted = 读写都已授予；prompt = 还能再弹授权框；
     * denied = 系统不再弹框（拒绝过两次或选择不再询问），只能去系统设置。
     */
    private String storageState() {
        PermissionState state = getPermissionState("storage");
        if (state == PermissionState.GRANTED) return "granted";
        if (state == PermissionState.DENIED) return "denied";
        return "prompt";
    }

    /**
     * 申请共享存储权限（读 + 写）。主机版 target 28，一次弹窗同时拿到读写；
     * 返回时系统弹窗已经关闭，页面重读 getStatus 拿结果，这里不猜。
     */
    @PluginMethod
    public void requestFileAccess(PluginCall call) {
        requestPermissionForAlias("storage", call, "storagePermissionResult");
    }

    @PermissionCallback
    private void storagePermissionResult(PluginCall call) {
        call.resolve();
    }

    /** 打开本应用的电池优化设置页；MIUI 落在「电量详情 → 省电策略」。 */
    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        getContext().startActivity(LocalSettingsIntents.batteryOptimization(getContext()));
        call.resolve();
    }

    /**
     * 开机自启开关：只写用户偏好，不在这次调用里启停服务。
     * 失败必须显式回错误，不能静默保存失败让开关看起来生效。
     */
    @PluginMethod
    public void setAutoStart(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("缺少 enabled 参数", "InvalidParams");
            return;
        }
        if (!AutoStart.setEnabled(getContext(), enabled)) {
            call.reject("开机自启设置没有保存成功，请重试。", "SaveFailed");
            return;
        }
        call.resolve();
    }


    /**
     * 打开系统「自启动」设置：华为落到手机管家首页（应用启动管理入口），其他落到应用信息页。
     * 没有参数，平台由原生自己判断；华为入口打不开时退回应用信息页，不把用户停在打不开的页面。
     */
    @PluginMethod
    public void openAutoStartSettings(PluginCall call) {
        if (LocalSettingsIntents.PLATFORM_HUAWEI.equals(LocalSettingsIntents.autoStartPlatform(getContext()))) {
            try {
                getContext().startActivity(LocalSettingsIntents.huaweiManagerIntent());
                call.resolve();
                return;
            } catch (ActivityNotFoundException | SecurityException error) {
                Log.w(TAG, "open huawei phone manager failed", error);
            }
        }
        try {
            getContext().startActivity(LocalSettingsIntents.appInfoIntent(getContext()));
            call.resolve();
        } catch (Exception error) {
            Log.w(TAG, "open app info failed", error);
            call.reject("打不开系统设置，请手动到系统设置里允许本应用自启动。", "OpenSettingsFailed");
        }
    }

    /** 权限被永久拒绝时，只能去系统设置里打开；这里打开本应用详情页。 */
    @PluginMethod
    public void openAppSettings(PluginCall call) {
        getContext().startActivity(LocalSettingsIntents.appInfoIntent(getContext()));
        call.resolve();
    }




    /**
     * 进页面只取元信息：9 段的长度、是否截断、是否读不到。不搬正文。
     */
    @PluginMethod
    public void readLogs(PluginCall call) {
        workers.execute(() -> readLogsNow(call));
    }
    private void readLogsNow(PluginCall call) {
        DiagnosticsLogSegments.read(call, getContext());
    }

    /**

    /**
     * 预览：9 段，每段最近 50 行。读不到的段带 error，页面照常显示其余段。
     */
    @PluginMethod
    public void readLogPreview(PluginCall call) {
        workers.execute(() -> readLogPreviewNow(call));
    }
    private void readLogPreviewNow(PluginCall call) {
        DiagnosticsLogWindows.preview(call, getContext());
    }

    /**
     * 客户端日志的首/尾时间：文件名由 JS 按自己的轮转规则选出，原生只读首行 / 尾行。
     */
    @PluginMethod
    public void readLogEdgeLines(PluginCall call) {
        JSArray files = call.getArray("files");
        String[] names = null;
        try {
            if (files != null && files.length() > 0) {
                names = new String[files.length()];
                for (int i = 0; i < files.length(); i++) {
                    names[i] = files.getString(i);
                }
            }
        } catch (Exception ignored) {
            // 文件名参数异常时按没有时间范围返回，不影响页面。
        }
        final String[] selected = names;
        workers.execute(() -> readLogEdgeLinesNow(call, selected));
    }
    private void readLogEdgeLinesNow(PluginCall call, String[] names) {
        DiagnosticsLogWindows.edgeLines(call, names, getContext());
    }




    /**
     * 导出诊断日志：客户端段由 JS 传入，本机服务 9 段在这里读，打成 zip 存进系统「下载」。
     *
     * 为什么打 zip：一次要带 10 份文件，逐个下载不现实；zip 是唯一能一次交付的形态。
     * 大文件不进内存：每段写 zip 时按窗口读，写完再从缓存文件流进 MediaStore。
     * 没有日志 / 单段读不到也照常导出：每段保留 entry 与 README，错误写进内容。
     */
    @PluginMethod
    public void exportLogArchive(PluginCall call) {
        // 参数适配留在主线程；压缩/写公共下载目录是秒级 IO，进 worker。
        String clientText = call.getString("clientText", "");
        // JS 过桥的数字是 Double，getLong 会拿不到；按 double 读再转 long。
        Double clientBytesValue = call.getDouble("clientBytes");
        long clientBytes = clientBytesValue == null ? 0L : clientBytesValue.longValue();
        Double clientShownValue = call.getDouble("clientShownBytes");
        long clientShownBytes = clientShownValue == null
                ? clientText.getBytes(StandardCharsets.UTF_8).length
                : clientShownValue.longValue();
        boolean clientTruncated = Boolean.TRUE.equals(call.getBoolean("clientTruncated"));
        String clientError = call.getString("clientError");
        workers.execute(() -> exportLogArchiveNow(
                call, clientText, clientBytes, clientShownBytes, clientTruncated, clientError));
    }
    private void exportLogArchiveNow(PluginCall call, String clientText, long clientBytes,
            long clientShownBytes, boolean clientTruncated, String clientError) {
        DiagnosticsLogArchive.export(call, getContext(), clientText, clientBytes, clientShownBytes,
                clientTruncated, clientError);
    }

}

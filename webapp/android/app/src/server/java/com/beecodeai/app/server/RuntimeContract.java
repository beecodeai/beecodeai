package com.beecodeai.app.server;

import org.json.JSONObject;

import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;

/**
 * UI ↔ 监护服务的命令合同：消息种类、JSON 信封、错误码、处理器接口与注册表。
 *
 * <p>为什么要有它：改造前的命令集合没有单一定义（常量、switch、插件方法、TS 接口各写一份），
 * 超时按方法名特判，错误码是散落的字符串、风格还不统一。现在 21 条命令的名字与预算由 5 个
 * 业务域命令集各自声明，这里只做「信封 + 错误码 + 注册表 + 预算表」，两端引用同一份常量。
 *
 * <p>不设 version 字段：UI 与监护服务同 APK、一起升级，没有需要兼容的旧版本。
 */
final class RuntimeContract {
    /** Messenger 的 what：只有 4 种，消息体里放一个 JSON 字符串，Bundle 只当信封。 */
    static final int MSG_CALL = 1;
    static final int MSG_REPLY = 2;
    static final int MSG_EVENT = 3;
    /** 客户端连上后先报到，把自己的事件出口交给宿主；之后事件不再借用命令的回复通道。 */
    static final int MSG_HELLO = 4;

    static final String KEY_PAYLOAD = "payload";

    static final String KEY_ID = "id";
    static final String KEY_METHOD = "method";
    static final String KEY_PARAMS = "params";
    static final String KEY_OK = "ok";
    static final String KEY_RESULT = "result";
    static final String KEY_ERROR = "error";
    static final String KEY_CODE = "code";
    static final String KEY_MESSAGE = "message";
    static final String KEY_EVENT = "event";

    static final String SERVICE_UNAVAILABLE = "ServiceUnavailable";
    static final String TIMEOUT = "Timeout";
    static final String PROTOCOL_ERROR = "ProtocolError";
    static final String UNKNOWN_COMMAND = "UnknownCommand";
    static final String INVALID_PARAMS = "InvalidParams";
    static final String NOT_CONFIGURED = "NotConfigured";
    static final String NOT_RUNNING = "NotRunning";
    static final String BUSY = "Busy";
    static final String FAILED = "Failed";

    static final long DEFAULT_TIMEOUT_MS = 5_000L;

    /** 21 条命令的客户端预算：数字在各自命令集里声明，这里只做汇总，两端共用。 */
    private static final Map<String, Long> BUDGETS;
    /** 合同声明的全部方法名；单测用它核对处理器与插件方法集。 */
    static final Set<String> METHODS;

    static {
        Map<String, Long> budgets = new HashMap<>();
        budgets.put(RuntimeCommands.GET_RUNTIME_STATUS, RuntimeCommands.T_GET_RUNTIME_STATUS);
        budgets.put(RuntimeCommands.START_RUNTIME, RuntimeCommands.T_START_RUNTIME);
        budgets.put(RuntimeCommands.STOP_RUNTIME, RuntimeCommands.T_STOP_RUNTIME);
        budgets.put(RuntimeCommands.RESTART_COMPONENT, RuntimeCommands.T_RESTART_COMPONENT);
        budgets.put(RuntimeCommands.SET_AUTO_START, RuntimeCommands.T_SET_AUTO_START);
        budgets.put(ViewerCommands.GET_VIEWER_STATUS, ViewerCommands.T_GET_VIEWER_STATUS);
        budgets.put(ViewerCommands.START_VIEWER, ViewerCommands.T_START_VIEWER);
        budgets.put(ViewerCommands.STOP_VIEWER, ViewerCommands.T_STOP_VIEWER);
        budgets.put(DeviceCommands.SET_PHANTOM_GUARD, DeviceCommands.T_SET_PHANTOM_GUARD);
        budgets.put(DeviceCommands.REFRESH_ADB, DeviceCommands.T_REFRESH_ADB);
        budgets.put(DeviceCommands.ENABLE_ADB, DeviceCommands.T_ENABLE_ADB);
        budgets.put(DeviceCommands.DISABLE_ADB, DeviceCommands.T_DISABLE_ADB);
        budgets.put(DeviceCommands.PAIR_ADB, DeviceCommands.T_PAIR_ADB);
        budgets.put(DaemonCommands.CONNECT_DAEMON, DaemonCommands.T_CONNECT_DAEMON);
        budgets.put(DaemonCommands.REFRESH_DAEMON_INFO, DaemonCommands.T_REFRESH_DAEMON_INFO);
        budgets.put(DaemonCommands.START_DAEMON, DaemonCommands.T_START_DAEMON);
        budgets.put(DaemonCommands.STOP_DAEMON, DaemonCommands.T_STOP_DAEMON);
        budgets.put(DaemonCommands.UNINSTALL_DAEMON, DaemonCommands.T_UNINSTALL_DAEMON);
        budgets.put(BackupCommands.EXPORT_BACKUP, BackupCommands.T_EXPORT_BACKUP);
        budgets.put(BackupCommands.GET_BACKUP_STATUS, BackupCommands.T_GET_BACKUP_STATUS);
        budgets.put(BackupCommands.CANCEL_BACKUP, BackupCommands.T_CANCEL_BACKUP);
        BUDGETS = Collections.unmodifiableMap(budgets);
        METHODS = Collections.unmodifiableSet(budgets.keySet());
    }

    private RuntimeContract() {}

    /** 客户端预算；未声明的命令不给默认值以外的承诺（UnknownCommand 会先于等待发生）。 */
    static long timeoutFor(String method) {
        Long budget = BUDGETS.get(method);
        return budget == null ? DEFAULT_TIMEOUT_MS : budget;
    }

    /** 命令失败：{@code code} 给前端做逻辑分支，{@code message} 直接给用户看。 */
    static final class IpcException extends Exception {
        final String code;

        IpcException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    /** 命令处理器：拿到参数，返回结果对象；失败抛 {@link IpcException}。 */
    interface Handler {
        JSONObject handle(JSONObject params) throws Exception;
    }

    /** 命令注册表：一个传输、一份注册表；各域命令集往这里注册自己的处理器。 */
    static final class Registry {
        private final Map<String, Entry> entries = new HashMap<>();

        void register(String method, long timeoutMs, Handler handler) {
            entries.put(method, new Entry(timeoutMs, handler));
        }

        Entry require(String method) throws IpcException {
            Entry entry = entries.get(method);
            if (entry == null) {
                throw new IpcException(UNKNOWN_COMMAND, "未知命令：" + method);
            }
            return entry;
        }

        Set<String> methods() {
            return Collections.unmodifiableSet(entries.keySet());
        }

        boolean has(String method) {
            return entries.containsKey(method);
        }
    }

    static final class Entry {
        final long timeoutMs;
        final Handler handler;

        Entry(long timeoutMs, Handler handler) {
            this.timeoutMs = timeoutMs;
            this.handler = handler;
        }
    }

    /** 解析请求报文；格式不对按协议错误处理，不能当成参数错误。 */
    static JSONObject parse(String raw) throws IpcException {
        if (raw == null || raw.isEmpty()) return new JSONObject();
        try {
            return new JSONObject(raw);
        } catch (Exception error) {
            throw new IpcException(PROTOCOL_ERROR, "报文格式不对");
        }
    }
}

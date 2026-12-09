package com.beecodeai.app.server;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;
import android.util.Log;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * UI 进程到 {@code :server} 受管进程的命令通道。
 *
 * <p>为什么要有它：{@code ServerRuntimeService} 声明在 {@code :server} 进程后，它和
 * {@link AdbController}、{@link ScreenController} 的静态状态都只存在于那个进程；UI 进程直接读
 * 会拿到各自的默认值（{@code unknown} / null），本机页就会显示假状态。所以所有读写都从这里走，
 * 原生侧只保留「构造 Intent 起服务」这类不携带状态的调用。
 *
 * <p>为什么用 Messenger 而不是 AIDL：命令是一条条 JSON，事件只有两种，AIDL 要额外维护一套接口
 * 定义与 stub，收益不抵成本。
 *
 * <p>绑定不启动运行时：{@code bindService} 只建立查询/命令通道，服务是否在跑仍由 start/stop
 * 命令决定，与改造前「插件只读状态、启动由用户点」的语义一致。
 */
final class RuntimeIpc {
    private static final String TAG = "BeeRuntimeIpc";

    /** 命令：请求体与回复体的字段名，两端共用。 */
    static final String KEY_ID = "id";
    static final String KEY_METHOD = "method";
    static final String KEY_ARGS = "args";
    static final String KEY_OK = "ok";
    static final String KEY_RESULT = "result";
    static final String KEY_ERROR = "error";
    static final String KEY_CODE = "code";

    /** 命令名。前端调用的 19 个方法逐一对应，新增命令两端一起加。 */
    static final String M_GET_STATUS = "getStatus";
    static final String M_STATUS = "status";
    static final String M_SET_PHANTOM_GUARD = "setPhantomGuard";
    static final String M_START_VIEWER = "startViewer";
    static final String M_STOP_VIEWER = "stopViewer";
    static final String M_START_SERVER = "startServer";
    static final String M_STOP_SERVER = "stopServer";
    static final String M_CONNECT_DAEMON = "connectDaemon";
    static final String M_REFRESH_COMPUTER_INFO = "refreshComputerInfo";
    static final String M_START_DAEMON = "startDaemon";
    static final String M_STOP_DAEMON = "stopDaemon";
    static final String M_UNINSTALL_DAEMON = "uninstallDaemon";
    static final String M_REFRESH_ADB = "refreshAdb";
    static final String M_ENABLE_ADB = "enableAdb";
    static final String M_DISABLE_ADB = "disableAdb";
    static final String M_PAIR_ADB = "pairAdb";
    static final String M_BACKUP_EXPORT = "backupExport";
    static final String M_BACKUP_STATUS = "backupStatus";
    static final String M_BACKUP_CANCEL = "backupCancel";

    /** 事件：备份进度与结果由 :server 侧推回 UI 进程，插件再 notifyListeners。 */
    static final String M_EVENT = "event";
    static final String KEY_EVENT_NAME = "eventName";
    static final String KEY_EVENT_PAYLOAD = "eventPayload";

    /** 等绑定就绪的上限：bindService 是异步的，刚 load 完立刻发命令会拿到 null。 */
    private static final long CONNECT_WAIT_MS = 2_000L;
    /** 单条命令的默认超时。备份导出会主动 cancel、启动服务走通知，都不靠这一步等结果。 */
    private static final long DEFAULT_TIMEOUT_MS = 5_000L;
    /** 备份状态查询要读文件，给宽一点；仍远小于页面可等待的时长。 */
    private static final long BACKUP_TIMEOUT_MS = 10_000L;

    private final Context context;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger nextId = new AtomicInteger(1);
    private final Map<Integer, Pending> pending = new HashMap<>();

    private Messenger toServer;
    private Messenger replyMessenger;
    private boolean bound;
    private boolean binding;
    /** 服务端主动推来的事件（备份进度/结果），由插件注册的消费者处理。 */
    private volatile Listener listener;

    interface Listener {
        void onEvent(String name, JSONObject payload);
    }

    RuntimeIpc(Context context) {
        this.context = context.getApplicationContext();
    }

    void setListener(Listener listener) {
        this.listener = listener;
    }

    /** 绑定到 :server。已在绑定中或已连上时直接返回，不重复 bind。 */
    void bind() {
        if (bound || binding) return;
        Intent intent = new Intent(context, ServerRuntimeService.class);
        binding = true;
        try {
            bound = context.bindService(intent, connection, Context.BIND_AUTO_CREATE);
        } catch (Throwable error) {
            bound = false;
            Log.w(TAG, "bind :server failed", error);
        } finally {
            binding = false;
        }
        if (!bound) Log.w(TAG, "bind :server returned false");
    }

    void unbind() {
        if (!bound) return;
        try {
            context.unbindService(connection);
        } catch (Throwable error) {
            Log.w(TAG, "unbind :server failed", error);
        }
        bound = false;
        toServer = null;
    }

    /**
     * 发一条命令并等回复。{@code :server} 没连上时按「服务未运行」显式失败，
     * 不回落到读本进程的静态状态——那正是改造前显示假状态的来源。
     */
    JSONObject call(String method, JSONObject args) throws Exception {
        return call(method, args, timeoutFor(method));
    }

    JSONObject call(String method, JSONObject args, long timeoutMs) throws Exception {
        bind();
        Messenger target = awaitConnection();
        if (target == null) throw new IpcException("ServiceUnavailable", "服务未运行");

        int id = nextId.getAndIncrement();
        Pending slot = new Pending();
        synchronized (pending) {
            pending.put(id, slot);
        }
        try {
            Bundle data = new Bundle();
            data.putInt(KEY_ID, id);
            data.putString(KEY_METHOD, method);
            data.putString(KEY_ARGS, args == null ? "{}" : args.toString());
            Message message = Message.obtain(null, ServerRuntimeIpc.MSG_CALL);
            message.replyTo = replyMessenger;
            message.setData(data);
            target.send(message);
        } catch (RemoteException error) {
            synchronized (pending) {
                pending.remove(id);
            }
            toServer = null;
            throw new IpcException("ServiceUnavailable", "服务未运行");
        }

        boolean done = slot.latch.await(timeoutMs, TimeUnit.MILLISECONDS);
        synchronized (pending) {
            pending.remove(id);
        }
        if (!done) throw new IpcException("Timeout", "服务没有响应，请重试");
        if (slot.error != null) throw slot.error;
        return slot.result == null ? new JSONObject() : slot.result;
    }

    /**
     * 等绑定就绪。{@code bindService} 是异步的：刚 {@code load()} 完立刻发命令时
     * {@code onServiceConnected} 还没跑，直接判失败会把「正常启动中」误报成「服务未运行」。
     */
    private Messenger awaitConnection() {
        long deadline = System.currentTimeMillis() + CONNECT_WAIT_MS;
        synchronized (this) {
            while (toServer == null) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) return null;
                try {
                    wait(remaining);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
            return toServer;
        }
    }

    private static long timeoutFor(String method) {
        if (M_BACKUP_STATUS.equals(method) || M_BACKUP_EXPORT.equals(method)) return BACKUP_TIMEOUT_MS;
        return DEFAULT_TIMEOUT_MS;
    }

    private final ServiceConnection connection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            synchronized (RuntimeIpc.this) {
                toServer = new Messenger(binder);
                if (replyMessenger == null) replyMessenger = new Messenger(new IncomingHandler());
                RuntimeIpc.this.notifyAll();
            }
            Log.i(TAG, ":server connected");
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            synchronized (RuntimeIpc.this) {
                toServer = null;
                // 服务被 stopService 之后这条绑定已经失效：不清 bound，下一次 call() 会在
                // bind() 里被 bound 挡住、拿不到新进程，所有命令都报「服务未运行」。
                bound = false;
            }
            failAllPending();
            Log.w(TAG, ":server disconnected");
        }
    };

    private void failAllPending() {
        Map<Integer, Pending> copy;
        synchronized (pending) {
            copy = new HashMap<>(pending);
            pending.clear();
        }
        for (Pending slot : copy.values()) {
            slot.error = new IpcException("ServiceUnavailable", "服务已停止");
            slot.latch.countDown();
        }
    }

    private final class IncomingHandler extends Handler {
        IncomingHandler() {
            super(Looper.getMainLooper());
        }

        @Override
        public void handleMessage(Message message) {
            Bundle data = message.getData();
            if (message.what == ServerRuntimeIpc.MSG_REPLY) {
                int id = data.getInt(KEY_ID);
                Pending slot;
                synchronized (pending) {
                    slot = pending.get(id);
                }
                if (slot == null) return;
                boolean ok = data.getBoolean(KEY_OK, false);
                if (ok) {
                    try {
                        String result = data.getString(KEY_RESULT);
                        slot.result = result == null ? new JSONObject() : new JSONObject(result);
                    } catch (Throwable error) {
                        slot.error = new IpcException("BadReply", "服务返回了无法解析的结果");
                    }
                } else {
                    String code = data.getString(KEY_CODE, "Failed");
                    String text = data.getString(KEY_ERROR, "操作失败");
                    slot.error = new IpcException(code, text);
                }
                slot.latch.countDown();
                return;
            }
            if (message.what == ServerRuntimeIpc.MSG_EVENT) {
                String eventName = data.getString(KEY_EVENT_NAME);
                Listener current = listener;
                if (eventName == null || current == null) return;
                JSONObject payload = null;
                try {
                    String raw = data.getString(KEY_EVENT_PAYLOAD);
                    payload = raw == null ? new JSONObject() : new JSONObject(raw);
                } catch (Throwable ignored) {
                    payload = new JSONObject();
                }
                current.onEvent(eventName, payload);
            }
        }
    }

    /** 命令失败：{@code code} 给前端区分「服务没跑」与「操作失败」，{@code message} 直接展示。 */
    static final class IpcException extends Exception {
        final String code;

        IpcException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    private static final class Pending {
        final CountDownLatch latch = new CountDownLatch(1);
        volatile JSONObject result;
        volatile Exception error;
    }
}

package com.beecodeai.app.server;

import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;
import android.util.Log;

import org.json.JSONObject;

/**
 * 监护进程内的命令宿主：把 UI 发来的 JSON 命令分派给各域处理器，把事件推回 UI。
 *
 * <p>主线程只做解析和分发；每条命令起一个短命 worker。命令彼此独立、页面最多每 2 秒轮询一次，
 * 所以不需要队列/分道——排队只会把等待藏进客户端预算，最后表现成 Timeout。
 *
 * <p>事件只走 {@code HELLO} 交给宿主的事件出口，不再借用「最近一条命令的回复通道”。
 */
final class RuntimeIpcHost {
    private static final String TAG = "BeeRuntimeIpcHost";

    private final RuntimeContract.Registry registry = new RuntimeContract.Registry();
    private final Handler handler;
    private final Messenger messenger;
    /** 客户端的事件出口；没有绑定方时事件丢弃（页面重连后会自己对齐状态）。 */
    private volatile Messenger events;

    RuntimeIpcHost(RuntimeSupervisorService service) {
        RuntimeCommands.register(registry, service);
        ViewerCommands.register(registry, service);
        DeviceCommands.register(registry, service);
        DaemonCommands.register(registry, service);
        BackupCommands.register(registry, service);
        handler = new Handler(Looper.getMainLooper(), this::handleMessage);
        messenger = new Messenger(handler);
    }

    IBinder binder() {
        return messenger.getBinder();
    }

    /** 推一条事件给当前绑定方（备份进度/结果）。best-effort：发不出去就丢弃。 */
    void emitEvent(String name, JSONObject payload) {
        Messenger target = events;
        if (target == null) return;
        JSONObject event = new JSONObject();
        try {
            event.put(RuntimeContract.KEY_EVENT, name);
            event.put(RuntimeContract.KEY_PAYLOAD, payload == null ? new JSONObject() : payload);
        } catch (Exception ignored) {
            return;
        }
        Bundle data = new Bundle();
        data.putString(RuntimeContract.KEY_PAYLOAD, event.toString());
        Message message = Message.obtain(null, RuntimeContract.MSG_EVENT);
        message.setData(data);
        try {
            target.send(message);
        } catch (RemoteException ignored) {
            // UI 进程没了就没人收；备份本身仍按原逻辑落盘。
        }
    }

    private boolean handleMessage(Message message) {
        if (message.what == RuntimeContract.MSG_HELLO) {
            events = message.replyTo;
            return true;
        }
        if (message.what != RuntimeContract.MSG_CALL) return false;
        Bundle data = message.getData();
        String raw = data == null ? null : data.getString(RuntimeContract.KEY_PAYLOAD);
        Messenger replyTo = message.replyTo;
        if (replyTo == null) return true;
        JSONObject request;
        try {
            request = RuntimeContract.parse(raw);
        } catch (RuntimeContract.IpcException error) {
            reply(replyTo, 0, null, error);
            return true;
        }
        int id = request.optInt(RuntimeContract.KEY_ID, 0);
        String method = request.optString(RuntimeContract.KEY_METHOD, "");
        JSONObject rawParams = request.optJSONObject(RuntimeContract.KEY_PARAMS);
        final JSONObject params = rawParams == null ? new JSONObject() : rawParams;

        Thread worker = new Thread(() -> {
            long startedAt = System.currentTimeMillis();
            RuntimeContract.Entry entry;
            try {
                entry = registry.require(method);
                JSONObject result = entry.handler.handle(params);
                reply(replyTo, id, result == null ? new JSONObject() : result, null);
                Log.i(TAG, "command " + method + " ok in "
                        + (System.currentTimeMillis() - startedAt) + "ms");
            } catch (RuntimeContract.IpcException error) {
                reply(replyTo, id, null, error);
                Log.i(TAG, "command " + method + " " + error.code + " in "
                        + (System.currentTimeMillis() - startedAt) + "ms");
            } catch (Throwable error) {
                reply(replyTo, id, null,
                        new RuntimeContract.IpcException(RuntimeContract.FAILED, messageOf(error)));
                Log.w(TAG, "command " + method + " failed in "
                        + (System.currentTimeMillis() - startedAt) + "ms", error);
            }
        }, "BeeRuntimeCommand-" + method);
        worker.setDaemon(true);
        worker.start();
        return true;
    }

    private static String messageOf(Throwable error) {
        String text = error.getMessage();
        return text == null || text.isEmpty() ? "操作失败" : text;
    }

    private static void reply(Messenger target, int id, JSONObject result,
                              RuntimeContract.IpcException error) {
        JSONObject envelope = new JSONObject();
        try {
            envelope.put(RuntimeContract.KEY_ID, id);
            envelope.put(RuntimeContract.KEY_OK, error == null);
            if (error == null) {
                envelope.put(RuntimeContract.KEY_RESULT, result == null ? new JSONObject() : result);
            } else {
                JSONObject detail = new JSONObject();
                detail.put(RuntimeContract.KEY_CODE, error.code);
                detail.put(RuntimeContract.KEY_MESSAGE, error.getMessage());
                envelope.put(RuntimeContract.KEY_ERROR, detail);
            }
        } catch (Exception ignored) {
            return;
        }
        Bundle data = new Bundle();
        data.putString(RuntimeContract.KEY_PAYLOAD, envelope.toString());
        Message message = Message.obtain(null, RuntimeContract.MSG_REPLY);
        message.setData(data);
        try {
            target.send(message);
        } catch (RemoteException ignored) {
            // UI 进程没了就没人收，命令结果自然丢弃。
        }
    }
}

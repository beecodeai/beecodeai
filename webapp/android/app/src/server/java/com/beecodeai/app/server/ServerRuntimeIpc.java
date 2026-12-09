package com.beecodeai.app.server;

import android.app.Service;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * {@code :server} 进程内的命令处理端：把 {@link RuntimeIpc} 发来的命令转成对
 * {@link ServerRuntimeService} / {@link AdbController} / {@link ScreenController} / {@link BackupJob}
 * 的直接调用。
 *
 * <p>它和那些类是同一个进程，所以这里读到的静态状态就是权威状态；UI 进程不再持有这些字段，
 * 也就不会出现「两个进程各有一份、界面显示假状态」的问题。
 *
 * <p>为什么命令在后台线程执行：原生侧不少命令会等网络、等端口、等进程（启动服务、接接入器、
 * 备份导出），放到主线程会卡住 Messenger 的回复。事件回传（备份进度）走同一个 reply 通道，
 * 由 UI 进程的 {@link RuntimeIpc} 分发。
 */
final class ServerRuntimeIpc {
    private static final String TAG = "BeeRuntimeIpcServer";

    /** Message what：UI -> :server 的命令、:server -> UI 的回复与事件。 */
    static final int MSG_CALL = 1;
    static final int MSG_REPLY = 2;
    static final int MSG_EVENT = 3;

    /** 命令的执行体：拿到参数与 reply 通道，返回结果或抛错。 */
    interface Command {
        JSONObject run(JSONObject args, Reply reply) throws Exception;
    }

    private final Service service;
    private final Handler handler;
    private final Messenger messenger;
    /** 最近一次命令的回复通道：事件（备份进度）沿这条通道推回 UI 进程。 */
    private volatile Messenger replyTo;

    ServerRuntimeIpc(Service service) {
        this.service = service;
        this.handler = new Handler(Looper.getMainLooper(), this::handleMessage);
        this.messenger = new Messenger(handler);
    }

    Messenger messenger() {
        return messenger;
    }

    /** 广播一条事件给当前绑定方（备份进度/结果）。没有绑定方时丢弃。 */
    void emitEvent(String name, JSONObject payload) {
        Bundle data = new Bundle();
        data.putString(RuntimeIpc.KEY_EVENT_NAME, name);
        data.putString(RuntimeIpc.KEY_EVENT_PAYLOAD, payload == null ? "{}" : payload.toString());
        Message message = Message.obtain(null, MSG_EVENT);
        message.setData(data);
        try {
            if (replyTo != null) replyTo.send(message);
        } catch (RemoteException ignored) {
            // UI 进程没了就没人收；备份本身仍按原逻辑落盘。
        }
    }

    private boolean handleMessage(Message message) {
        if (message.what != MSG_CALL) return false;
        Bundle data = message.getData();
        int id = data.getInt(RuntimeIpc.KEY_ID);
        String method = data.getString(RuntimeIpc.KEY_METHOD);
        String rawArgs = data.getString(RuntimeIpc.KEY_ARGS);
        Messenger replyTo = message.replyTo;
        if (method == null || replyTo == null) return true;
        this.replyTo = replyTo;

        JSONObject args;
        try {
            args = rawArgs == null ? new JSONObject() : new JSONObject(rawArgs);
        } catch (Throwable error) {
            reply(replyTo, id, null, new IllegalArgumentException("参数无法解析"));
            return true;
        }

        Reply reply = new Reply(replyTo, id);
        Thread worker = new Thread(() -> {
            try {
                JSONObject result = dispatch(method, args, reply);
                reply.ok(result == null ? new JSONObject() : result);
            } catch (RuntimeIpc.IpcException error) {
                reply.fail(error.code, error.getMessage());
            } catch (Throwable error) {
                Log.w(TAG, "command " + method + " failed", error);
                reply.fail("Failed", messageOf(error));
            }
        }, "BeeRuntimeIpc-" + method);
        worker.setDaemon(true);
        worker.start();
        return true;
    }

    private static String messageOf(Throwable error) {
        String text = error.getMessage();
        return text == null || text.isEmpty() ? error.getClass().getSimpleName() : text;
    }

    private JSONObject dispatch(String method, JSONObject args, Reply reply) throws Exception {
        switch (method) {
            case RuntimeIpc.M_GET_STATUS:
                return LocalRuntimeStatus.getStatus(service);
            case RuntimeIpc.M_STATUS:
                return LocalRuntimeStatus.viewerStatus(service);
            case RuntimeIpc.M_SET_PHANTOM_GUARD:
                return LocalRuntimeStatus.setPhantomGuard(service, args.optBoolean("enabled", false));
            case RuntimeIpc.M_START_VIEWER:
                return LocalRuntimeStatus.startViewer(service, args.optString("source", "screen"));
            case RuntimeIpc.M_STOP_VIEWER:
                return LocalRuntimeStatus.stopViewer(service, args.optString("source", "screen"));
            case RuntimeIpc.M_START_SERVER:
                ServerRuntimeService.start(service);
                return new JSONObject();
            case RuntimeIpc.M_STOP_SERVER:
                ServerRuntimeService.stopRuntime();
                service.stopService(new android.content.Intent(service, ServerRuntimeService.class));
                return new JSONObject();
            case RuntimeIpc.M_CONNECT_DAEMON:
                return LocalRuntimeStatus.connectDaemon(service, args);
            case RuntimeIpc.M_REFRESH_COMPUTER_INFO:
                return LocalRuntimeStatus.refreshComputerInfo(service);
            case RuntimeIpc.M_START_DAEMON:
                ServerRuntimeService.markDaemonStarting();
                ServerRuntimeService.startDaemonOnly(service);
                return new JSONObject();
            case RuntimeIpc.M_STOP_DAEMON:
                ServerRuntimeService.stopDaemon();
                return new JSONObject();
            case RuntimeIpc.M_UNINSTALL_DAEMON:
                ServerRuntimeService.uninstallDaemon(service);
                return new JSONObject();
            case RuntimeIpc.M_REFRESH_ADB:
                return LocalRuntimeStatus.refreshAdb(service);
            case RuntimeIpc.M_ENABLE_ADB:
                AdbController.get(service).enable();
                return new JSONObject();
            case RuntimeIpc.M_DISABLE_ADB:
                AdbController.get(service).disable();
                return new JSONObject();
            case RuntimeIpc.M_PAIR_ADB:
                return LocalRuntimeStatus.pairAdb(service, args);
            case RuntimeIpc.M_BACKUP_EXPORT:
                return LocalRuntimeStatus.backupExport(service, args, reply);
            case RuntimeIpc.M_BACKUP_STATUS:
                return LocalRuntimeStatus.backupStatus(service);
            case RuntimeIpc.M_BACKUP_CANCEL:
                return LocalRuntimeStatus.backupCancel(service);
            default:
                throw new RuntimeIpc.IpcException("UnknownCommand", "未知命令：" + method);
        }
    }

    private static void reply(Messenger target, int id, JSONObject result, Throwable error) {
        Bundle data = new Bundle();
        data.putInt(RuntimeIpc.KEY_ID, id);
        data.putBoolean(RuntimeIpc.KEY_OK, error == null);
        if (error == null) {
            data.putString(RuntimeIpc.KEY_RESULT, result == null ? "{}" : result.toString());
        } else {
            data.putString(RuntimeIpc.KEY_CODE, "Failed");
            data.putString(RuntimeIpc.KEY_ERROR, messageOf(error));
        }
        Message message = Message.obtain(null, MSG_REPLY);
        message.setData(data);
        try {
            target.send(message);
        } catch (RemoteException ignored) {
            // UI 进程没了就没人收，命令结果自然丢弃。
        }
    }

    /** 一次命令的回复通道；事件也可以先于回复推给 UI（备份进度）。 */
    static final class Reply {
        private final Messenger target;
        private final int id;

        Reply(Messenger target, int id) {
            this.target = target;
            this.id = id;
        }

        void ok(JSONObject result) {
            reply(target, id, result, null);
        }

        void fail(String code, String text) {
            Bundle data = new Bundle();
            data.putInt(RuntimeIpc.KEY_ID, id);
            data.putBoolean(RuntimeIpc.KEY_OK, false);
            data.putString(RuntimeIpc.KEY_CODE, code == null ? "Failed" : code);
            data.putString(RuntimeIpc.KEY_ERROR, text == null ? "操作失败" : text);
            Message message = Message.obtain(null, MSG_REPLY);
            message.setData(data);
            try {
                target.send(message);
            } catch (RemoteException ignored) {
                // 同上。
            }
        }

        /** 推一条事件给 UI：备份进度、备份结果。 */
        void event(String name, JSONObject payload) {
            Bundle data = new Bundle();
            data.putString(RuntimeIpc.KEY_EVENT_NAME, name);
            data.putString(RuntimeIpc.KEY_EVENT_PAYLOAD, payload == null ? "{}" : payload.toString());
            Message message = Message.obtain(null, MSG_EVENT);
            message.setData(data);
            try {
                target.send(message);
            } catch (RemoteException ignored) {
                // UI 进程没了，事件丢弃；备份本身仍按原逻辑落盘。
            }
        }
    }
}

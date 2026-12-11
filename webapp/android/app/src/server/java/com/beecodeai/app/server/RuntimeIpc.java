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
 * UI 进程到 {@code :supervisor} 的命令通道。
 *
 * <p>为什么要有它：监护服务声明在独立进程后，它的运行时状态只存在于那个进程；UI 进程直接读
 * 静态字段会拿到默认值（unknown / null），本机页就会显示假状态。所以所有读取和操作都从这里走。
 *
 * <p>为什么用 Messenger + JSON 而不是 AIDL：20 条低频命令，AIDL 的编译期类型安全换不来对应的
 * 收益，混乱来自合同本身而不是传输。信封格式见 {@link RuntimeContract}。
 *
 * <p>绑定不启动运行时：{@code BIND_AUTO_CREATE} 只创建命令端点，服务是否在跑仍由 start/stop
 * 命令决定。断开时所有 pending 命令以 ServiceUnavailable 失败，下一次调用重新绑定并重发 HELLO。
 */
final class RuntimeIpc {
    private static final String TAG = "BeeRuntimeIpc";

    /** 等绑定就绪的上限：bindService 是异步的，刚 load 完立刻发命令会拿到 null。 */
    private static final long CONNECT_WAIT_MS = 2_000L;

    private final Context context;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger nextId = new AtomicInteger(1);
    private final Map<Integer, Pending> pending = new HashMap<>();

    private Messenger toService;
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

    /** 绑定到监护服务。已在绑定中或已连上时直接返回，不重复 bind。 */
    void bind() {
        if (bound || binding) return;
        Intent intent = new Intent(context, RuntimeSupervisorService.class);
        binding = true;
        try {
            bound = context.bindService(intent, connection, Context.BIND_AUTO_CREATE);
        } catch (Throwable error) {
            bound = false;
            Log.w(TAG, "bind :supervisor failed", error);
        } finally {
            binding = false;
        }
        if (!bound) Log.w(TAG, "bind :supervisor returned false");
    }

    void unbind() {
        if (!bound) return;
        try {
            context.unbindService(connection);
        } catch (Throwable error) {
            Log.w(TAG, "unbind :supervisor failed", error);
        }
        bound = false;
        toService = null;
    }

    /** 发一条命令并等回复；超时取 {@link RuntimeContract#timeoutFor(String)}。 */
    JSONObject call(String method, JSONObject params) throws Exception {
        bind();
        Messenger target = awaitConnection();
        if (target == null) {
            throw new RuntimeContract.IpcException(RuntimeContract.SERVICE_UNAVAILABLE, "服务未运行");
        }

        int id = nextId.getAndIncrement();
        Pending slot = new Pending();
        synchronized (pending) {
            pending.put(id, slot);
        }
        try {
            JSONObject request = new JSONObject();
            request.put(RuntimeContract.KEY_ID, id);
            request.put(RuntimeContract.KEY_METHOD, method);
            request.put(RuntimeContract.KEY_PARAMS, params == null ? new JSONObject() : params);
            Bundle data = new Bundle();
            data.putString(RuntimeContract.KEY_PAYLOAD, request.toString());
            Message message = Message.obtain(null, RuntimeContract.MSG_CALL);
            message.replyTo = replyMessenger;
            message.setData(data);
            target.send(message);
        } catch (RemoteException error) {
            synchronized (pending) {
                pending.remove(id);
            }
            toService = null;
            throw new RuntimeContract.IpcException(RuntimeContract.SERVICE_UNAVAILABLE, "服务未运行");
        } catch (Exception error) {
            synchronized (pending) {
                pending.remove(id);
            }
            throw error;
        }

        boolean done = slot.latch.await(RuntimeContract.timeoutFor(method), TimeUnit.MILLISECONDS);
        synchronized (pending) {
            pending.remove(id);
        }
        if (!done) {
            throw new RuntimeContract.IpcException(RuntimeContract.TIMEOUT, "服务没有响应，请重试");
        }
        if (slot.error != null) throw slot.error;
        return slot.result == null ? new JSONObject() : slot.result;
    }

    /**
     * 等绑定就绪。bindService 是异步的：刚 load 完立刻发命令时 onServiceConnected 还没跑，
     * 直接判失败会把「正常启动中」误报成「服务未运行」。
     */
    private Messenger awaitConnection() {
        long deadline = System.currentTimeMillis() + CONNECT_WAIT_MS;
        synchronized (this) {
            while (toService == null) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) return null;
                try {
                    wait(remaining);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
            return toService;
        }
    }

    private final ServiceConnection connection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            Messenger reply;
            synchronized (RuntimeIpc.this) {
                toService = new Messenger(binder);
                if (replyMessenger == null) replyMessenger = new Messenger(new IncomingHandler());
                reply = replyMessenger;
                RuntimeIpc.this.notifyAll();
            }
            // 先报到：把事件出口交给宿主，之后事件不再借用命令的回复通道。
            try {
                Message hello = Message.obtain(null, RuntimeContract.MSG_HELLO);
                hello.replyTo = reply;
                toService.send(hello);
            } catch (RemoteException error) {
                Log.w(TAG, "hello :supervisor failed", error);
            }
            Log.i(TAG, ":supervisor connected");
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            synchronized (RuntimeIpc.this) {
                toService = null;
                // 服务被 stopService 之后这条绑定已经失效：不清 bound，下一次 call() 会在
                // bind() 里被 bound 挡住、拿不到新进程，所有命令都报「服务未运行」。
                bound = false;
            }
            failAllPending();
            Log.w(TAG, ":supervisor disconnected");
        }
    };

    private void failAllPending() {
        Map<Integer, Pending> copy;
        synchronized (pending) {
            copy = new HashMap<>(pending);
            pending.clear();
        }
        for (Pending slot : copy.values()) {
            slot.error = new RuntimeContract.IpcException(
                    RuntimeContract.SERVICE_UNAVAILABLE, "服务已停止");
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
            String raw = data == null ? null : data.getString(RuntimeContract.KEY_PAYLOAD);
            if (message.what == RuntimeContract.MSG_REPLY) {
                JSONObject envelope;
                try {
                    envelope = RuntimeContract.parse(raw);
                } catch (RuntimeContract.IpcException error) {
                    return;
                }
                int id = envelope.optInt(RuntimeContract.KEY_ID, 0);
                Pending slot;
                synchronized (pending) {
                    slot = pending.get(id);
                }
                if (slot == null) return;
                if (envelope.optBoolean(RuntimeContract.KEY_OK, false)) {
                    slot.result = envelope.optJSONObject(RuntimeContract.KEY_RESULT);
                    if (slot.result == null) slot.result = new JSONObject();
                } else {
                    JSONObject error = envelope.optJSONObject(RuntimeContract.KEY_ERROR);
                    String code = error == null
                            ? RuntimeContract.FAILED
                            : error.optString(RuntimeContract.KEY_CODE, RuntimeContract.FAILED);
                    String text = error == null
                            ? "操作失败"
                            : error.optString(RuntimeContract.KEY_MESSAGE, "操作失败");
                    slot.error = new RuntimeContract.IpcException(code, text);
                }
                slot.latch.countDown();
                return;
            }
            if (message.what == RuntimeContract.MSG_EVENT) {
                Listener current = listener;
                if (current == null) return;
                JSONObject event;
                try {
                    event = RuntimeContract.parse(raw);
                } catch (RuntimeContract.IpcException error) {
                    return;
                }
                String name = event.optString(RuntimeContract.KEY_EVENT, null);
                if (name == null) return;
                JSONObject payload = event.optJSONObject(RuntimeContract.KEY_PAYLOAD);
                current.onEvent(name, payload == null ? new JSONObject() : payload);
            }
        }
    }

    private static final class Pending {
        final CountDownLatch latch = new CountDownLatch(1);
        volatile JSONObject result;
        volatile Exception error;
    }
}

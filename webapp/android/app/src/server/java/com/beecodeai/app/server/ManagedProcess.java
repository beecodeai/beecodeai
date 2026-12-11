package com.beecodeai.app.server;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import android.util.Log;

/**
 * 一个受管子进程的绑定：bind / 断开 / 只重拉一次 / 主动停止。
 *
 * <p>为什么要有它：改造前五个子进程各写一套 ServiceConnection，重拉条件和守卫逐渐漂移
 * （数据库多一个备份守卫、接入器断开后解绑、浏览器走 onBindingDied）。现在连接语义只在这里
 * 实现一次，各 Runtime 只声明「连上之后做什么、彻底丢失之后怎么报」。
 *
 * <p>只 bind 不 start：绑定方是前台服务，子进程拿到前台优先级；绑定本身也是生命周期边——
 * 监护进程被杀时子进程一起销毁，不会留下没人看护的孤儿。
 */
final class ManagedProcess {
    private static final String TAG = "BeeManagedProcess";
    private static final long REBIND_DELAY_MS = 1_000L;
    /** 绑定方读取子进程 pid 的交易码（libbun 服务实现）；只传一个 int，不引入 AIDL。 */
    private static final int TRANSACTION_PID = 0x0db1d;

    interface Listener {
        /** 子进程连上（VM 就绪）。 */
        void onConnected(ManagedProcess process, IBinder binder);

        /** 非预期断开：第一次断开后会自动重拉一次，这里只更新界面状态。 */
        void onDisconnected(ManagedProcess process);

        /** 重拉预算用完仍然断开：组件彻底丢失，调用方按各自语义置失败/降级。 */
        void onLost(ManagedProcess process);
    }

    private final Context context;
    private final String name;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Intent intent;
    private boolean bound;
    /** bindService 拿到的绑定是否还在；unbind 用它做幂等，避免同一次断开重复 unbindService。 */
    private boolean bindingActive;
    private boolean alive;
    private boolean intentionalStop;
    private boolean destroyed;
    private volatile boolean rebinding;
    private boolean disconnectHandled;
    private int rebinds;
    private long startedAt;

    ManagedProcess(Context context, String name, Listener listener) {
        this.context = context;
        this.name = name;
        this.listener = listener;
    }

    /** 绑定子进程；Intent 记住用于断开重拉与停止。 */
    boolean bind(Intent next) {
        cancelPendingRebind();
        this.intent = next;
        intentionalStop = false;
        destroyed = false;
        disconnectHandled = false;
        rebinds = 0;
        return bindInternal();
    }

    /** 取消排队中的重绑并清掉「等待重连」标记；显式 bind/stop 都走这一条。 */
    private void cancelPendingRebind() {
        mainHandler.removeCallbacksAndMessages(null);
        rebinding = false;
    }

    private boolean bindInternal() {
        if (intent == null || destroyed || intentionalStop) return false;
        try {
            bound = context.bindService(intent, connection,
                    Context.BIND_AUTO_CREATE | Context.BIND_ABOVE_CLIENT);
            bindingActive = bound;
        } catch (Throwable error) {
            bound = false;
            bindingActive = false;
            rebinding = false;
            Log.w(TAG, "bind " + name + " failed", error);
        }
        return bound;
    }

    /** 主动停止：解绑并 stopService；断开是预期内的，不重拉、不报失败。 */
    void stop() {
        cancelPendingRebind();
        intentionalStop = true;
        alive = false;
        unbind();
        if (intent == null) return;
        try {
            context.stopService(intent);
        } catch (Throwable error) {
            Log.w(TAG, "stop " + name + " failed", error);
        }
    }

    /** 服务销毁时的最终收口。 */
    void destroy() {
        destroyed = true;
        stop();
    }

    /**
     * 解绑是幂等的：同一次断开可能先后走 onServiceDisconnected / onBindingDied，
     * onLost 里也会再调一次；已经解绑过就不要再 unbindService，否则会打一条假的 failed。
     */
    void unbind() {
        if (!bindingActive) return;
        bindingActive = false;
        bound = false;
        if (connection == null) return;
        try {
            context.unbindService(connection);
        } catch (Throwable error) {
            Log.w(TAG, "unbind " + name + " failed", error);
        }
    }

    boolean isAlive() {
        return alive;
    }

    boolean isBound() {
        return bound;
    }

    long startedAt() {
        return startedAt;
    }

    String name() {
        return name;
    }

    /** 从子进程 Binder 取 pid；拿不到返回 -1。 */
    static int readPid(IBinder binder) {
        if (binder == null) return -1;
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            if (binder.transact(TRANSACTION_PID, data, reply, 0)) {
                int pid = reply.readInt();
                return pid > 0 ? pid : -1;
            }
        } catch (Throwable ignored) {
        } finally {
            reply.recycle();
            data.recycle();
        }
        return -1;
    }

    private final ServiceConnection connection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName component, IBinder binder) {
            bound = true;
            alive = true;
            rebinding = false;
            disconnectHandled = false;
            startedAt = System.currentTimeMillis();
            listener.onConnected(ManagedProcess.this, binder);
        }

        @Override
        public void onServiceDisconnected(ComponentName component) {
            alive = false;
            bound = false;
            if (intentionalStop || destroyed) return;
            // 进程被杀时框架可能先后回调 onServiceDisconnected 与 onBindingDied；
            // 同一次断开只处理一次，否则会把“只重拉一次”的预算一次耗光。
            if (disconnectHandled) return;
            disconnectHandled = true;
            unbind();
            listener.onDisconnected(ManagedProcess.this);
            if (rebinds >= 1) {
                RuntimeLog.append(context, name + ": rebind budget exhausted, not restarting");
                listener.onLost(ManagedProcess.this);
                return;
            }
            rebinds += 1;
            rebinding = true;
            RuntimeLog.append(context, name + ": disconnected, rebind in 1s");
            mainHandler.postDelayed(() -> {
                if (intentionalStop || destroyed || alive) {
                    rebinding = false;
                    return;
                }
                if (!bindInternal()) {
                    rebinding = false;
                    RuntimeLog.append(context, name + ": rebind failed");
                    listener.onLost(ManagedProcess.this);
                }
            }, REBIND_DELAY_MS);
        }

        /**
         * 绑定本身死了（进程被强杀等）：框架要求先解绑再重新绑定。
         * 走与断开相同的「只重拉一次」预算，避免无限重连。
         */
        @Override
        public void onBindingDied(ComponentName component) {
            alive = false;
            if (intentionalStop || destroyed) return;
            if (disconnectHandled) return;
            disconnectHandled = true;
            unbind();
            if (rebinds >= 1) {
                RuntimeLog.append(context, name + ": rebind budget exhausted, not restarting");
                listener.onLost(ManagedProcess.this);
                return;
            }
            rebinds += 1;
            rebinding = true;
            RuntimeLog.append(context, name + ": binding died, rebind in 1s");
            mainHandler.postDelayed(() -> {
                if (intentionalStop || destroyed || alive) {
                    rebinding = false;
                    return;
                }
                if (!bindInternal()) {
                    rebinding = false;
                    RuntimeLog.append(context, name + ": rebind failed");
                    listener.onLost(ManagedProcess.this);
                }
            }, REBIND_DELAY_MS);
        }
    };

    /** 正在等系统重连：调用方不要在这段时间重复 bind 或重新准备环境。 */
    boolean isRebinding() {
        return rebinding;
    }

    /** 子进程已经成功连上：把「只重拉一次」的预算还回去；脚本引擎每次超时重启需要一次新预算。 */
    void resetRebindBudget() {
        rebinds = 0;
    }
}

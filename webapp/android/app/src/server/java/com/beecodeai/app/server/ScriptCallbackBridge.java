package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import com.android.dx.stock.ProxyBuilder;

import java.io.File;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * 方案 B：用 DexMaker 运行时生成抽象类子类，回调只入队，脚本线程 poll。
 *
 * <p>BeanShell 不能实现 abstract class；这里让生成的子类把方法调用交给 InvocationHandler，
 * 由它把事件放进队列。脚本用 callbacks.create(...) 拿到代理，用 callbacks.poll(...) 取事件，
 * 从不在 BLE 回调线程直接调 Interpreter。
 */
public final class ScriptCallbackBridge {
    private static final String TAG = "BeeScriptCallbacks";
    private static final int QUEUE_CAPACITY = 1024;
    private static final Object GENERATION_LOCK = new Object();

    private final File dexCache;
    private final LinkedBlockingQueue<CallbackEvent> queue = new LinkedBlockingQueue<>(QUEUE_CAPACITY);

    public ScriptCallbackBridge(Context context) {
        this.dexCache = new File(context.getCodeCacheDir(), "script-dex");
        if (!dexCache.isDirectory() && !dexCache.mkdirs()) {
            Log.w(TAG, "cannot create dex cache " + dexCache);
        }
    }

    /** 生成一个抽象类的子类实例；tag 用于事件归属。 */
    public Object create(Class<?> type, String tag) {
        if (type == null) throw new IllegalArgumentException("type == null");
        final String eventTag = tag == null || tag.isEmpty() ? type.getSimpleName() : tag;
        requireNoArgConstructor(type);
        InvocationHandler handler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) {
                if (method.getDeclaringClass() == Object.class) {
                    if ("toString".equals(method.getName())) return "proxy:" + eventTag;
                    if ("hashCode".equals(method.getName())) return System.identityHashCode(proxy);
                    if ("equals".equals(method.getName())) return proxy == (args == null ? null : args[0]);
                }
                CallbackEvent event = new CallbackEvent(eventTag, method.getName(), args);
                if (!queue.offer(event)) {
                    queue.poll();
                    queue.offer(event);
                    Log.w(TAG, "callback queue full; dropped oldest event");
                }
                return defaultValue(method.getReturnType());
            }
        };
        synchronized (GENERATION_LOCK) {
            try {
                long startedAt = System.currentTimeMillis();
                Log.i(TAG, "create proxy for " + type.getName() + " tag=" + eventTag);
                Object proxy = ProxyBuilder.forClass(type)
                        .handler(handler)
                        .dexCache(dexCache)
                        .build();
                Log.i(TAG, "created proxy for " + type.getName() + " in "
                        + (System.currentTimeMillis() - startedAt) + "ms");
                return proxy;
            } catch (Throwable error) {
                throw new IllegalStateException("cannot create callback proxy for " + type.getName(), error);
            }
        }
    }

    /** 脚本线程取一条事件；超时返回 null。 */
    public CallbackEvent poll(long timeoutMs) throws InterruptedException {
        return queue.poll(Math.max(0L, timeoutMs), TimeUnit.MILLISECONDS);
    }

    public int size() {
        return queue.size();
    }

    public void close() {
        queue.clear();
    }

    /**
     * 生成前校验无参构造：ProxyBuilder.build() 先写 dex 并把类形状记进进程缓存，
     * 取构造器失败时类已经留在常驻的 :script 里，后面同一类的 raw 生成只能沿用这个形状。
     */
    static void requireNoArgConstructor(Class<?> type) {
        Constructor<?> constructor;
        try {
            constructor = type.getDeclaredConstructor();
        } catch (NoSuchMethodException missing) {
            throw new IllegalArgumentException("类型 " + type.getName()
                    + " 没有无参构造，callbacks.create 只能生成无参构造的类；需要构造参数时改用 ProxyBuilder", missing);
        }
        int modifiers = constructor.getModifiers();
        if (!Modifier.isPublic(modifiers) && !Modifier.isProtected(modifiers)) {
            throw new IllegalArgumentException("类型 " + type.getName()
                    + " 的无参构造不是 public/protected，生成的子类无法调用；改用宿主封装或换可继承的类型");
        }
    }

    private static Object defaultValue(Class<?> type) {
        if (type == boolean.class) return false;
        if (type == int.class) return 0;
        if (type == long.class) return 0L;
        if (type == float.class) return 0f;
        if (type == double.class) return 0d;
        if (type == short.class) return (short) 0;
        if (type == byte.class) return (byte) 0;
        if (type == char.class) return (char) 0;
        return null;
    }
}

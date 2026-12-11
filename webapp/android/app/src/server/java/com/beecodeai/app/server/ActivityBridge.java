package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ResultReceiver;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * :script 宿主的 Activity 结果桥：把 ResultReceiver 放进 Intent，同步等 Activity 的 STARTED/RESULT。
 *
 * <p>BeanShell 不能定义 ResultReceiver；这个类在 Java 宿主实现回调，脚本只拿 Bundle。
 * 不写结果文件、不轮询。
 */
public final class ActivityBridge {
    public static final String EXTRA_RECEIVER = "com.beecodeai.app.extra.RESULT_RECEIVER";
    public static final int RESULT_STARTED = 1;
    public static final int RESULT_RESULT = 2;
    public static final int RESULT_ERROR = 3;

    private static final long START_TIMEOUT_MS = 3_000L;

    private final Context context;

    public ActivityBridge(Context context) {
        this.context = context.getApplicationContext();
    }

    /**
     * 启动 Activity 并等待结果。返回的 Bundle 至少带 state：ok/foreground-required/timeout/error。
     * 必须在非主线程调用；Activity 的回调在主线程投递。
     */
    public Bundle startForResult(Intent intent, long timeoutMs) {
        if (intent == null) throw new IllegalArgumentException("intent == null");
        final long budget = timeoutMs <= 0 ? 30_000L : timeoutMs;
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch finished = new CountDownLatch(1);
        final AtomicReference<Bundle> result = new AtomicReference<>();
        ResultReceiver receiver = new ResultReceiver(new Handler(Looper.getMainLooper())) {
            @Override protected void onReceiveResult(int resultCode, Bundle resultData) {
                if (resultCode == RESULT_STARTED) {
                    started.countDown();
                } else {
                    result.set(resultData);
                    finished.countDown();
                }
            }
        };
        intent.putExtra(EXTRA_RECEIVER, receiver);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (Throwable error) {
            return state("error", message(error));
        }
        try {
            if (!started.await(START_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                return state("foreground-required", "App 不在前台，Activity 没有启动");
            }
            long remaining = Math.max(1L, budget - START_TIMEOUT_MS);
            if (!finished.await(remaining, TimeUnit.MILLISECONDS)) {
                return state("timeout", "用户没有在超时内完成操作");
            }
            Bundle data = result.get();
            return data == null ? state("error", "Activity 没有返回结果") : data;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return state("error", "等待 Activity 结果被中断");
        }
    }

    private static Bundle state(String state, String message) {
        Bundle bundle = new Bundle();
        bundle.putString("state", state);
        if (message != null) bundle.putString("message", message);
        return bundle;
    }

    private static String message(Throwable error) {
        String value = error == null ? null : error.getMessage();
        return value == null || value.isEmpty() ? String.valueOf(error) : value;
    }
}

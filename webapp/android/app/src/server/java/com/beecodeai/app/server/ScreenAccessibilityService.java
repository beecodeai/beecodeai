package com.beecodeai.app.server;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.content.ComponentName;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import androidx.annotation.RequiresApi;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 无障碍服务：给 Agent 读物理屏的截屏和元素树。
 *
 * <p>放在 :supervisor，和 {@link LocalControlServer} 同进程；静态实例由控制面直接调用，
 * 也由 {@link AccessibilityBridgeService} 通过 AIDL 暴露给 :script。服务不能被自己开启：
 * 用户必须在系统设置里打开本应用的无障碍开关。
 *
 * <p>截图受系统限制：两次至少 333ms；安全窗口和息屏可能返回一张全黑图而不是错误。
 * 这些限制由 CLI 和文档说明，这里不试图检测黑图。
 */
public final class ScreenAccessibilityService extends AccessibilityService {
    private static final String TAG = "BeeAccessibility";
    /** 系统两次截图至少间隔 333ms；留一点余量，避免边界请求撞到 INTERVAL_TIME_SHORT。 */
    private static final long MIN_CAPTURE_INTERVAL_MS = 350;
    private static final long CAPTURE_TIMEOUT_MS = 10_000;
    private static final Object CAPTURE_LOCK = new Object();
    private static final ExecutorService CAPTURE_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "accessibility-capture");
        thread.setDaemon(true);
        return thread;
    });

    private static volatile ScreenAccessibilityService instance;
    private static long lastCaptureAt;

    static ScreenAccessibilityService instance() {
        return instance;
    }

    static boolean isSupported() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;
    }

    /** 系统无障碍列表里是否有本服务，并且无障碍总开关是开的。 */
    static boolean isEnabled(Context context) {
        try {
            String service = new ComponentName(context, ScreenAccessibilityService.class).flattenToString();
            String enabled = Settings.Secure.getString(
                    context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            if (enabled == null || enabled.isEmpty()) return false;
            boolean listed = false;
            for (String item : enabled.split(":")) {
                if (service.equalsIgnoreCase(item)) {
                    listed = true;
                    break;
                }
            }
            if (!listed) return false;
            int master = Settings.Secure.getInt(
                    context.getContentResolver(), Settings.Secure.ACCESSIBILITY_ENABLED, 0);
            return master == 1;
        } catch (Throwable error) {
            Log.w(TAG, "read accessibility enabled state failed", error);
            return false;
        }
    }

    /** 页面状态：supported / enabled / connected + 屏幕尺寸。 */
    static JSONObject status(Context context) throws Exception {
        JSONObject result = new JSONObject();
        boolean supported = isSupported();
        result.put("supported", supported);
        result.put("enabled", supported && isEnabled(context));
        result.put("connected", supported && instance != null);
        AccessibilityServiceInfo info = instance == null ? null : instance.getServiceInfo();
        result.put("gestures", info != null
                && (info.getCapabilities() & AccessibilityServiceInfo.CAPABILITY_CAN_PERFORM_GESTURES) != 0);
        int[] size = displaySize(context);
        result.put("width", size[0] > 0 ? size[0] : JSONObject.NULL);
        result.put("height", size[1] > 0 ? size[1] : JSONObject.NULL);
        return result;
    }

    private static int[] displaySize(Context context) {
        try {
            WindowManager manager = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
            if (manager == null) return new int[]{0, 0};
            Display display = manager.getDefaultDisplay();
            DisplayMetrics metrics = new DisplayMetrics();
            display.getRealMetrics(metrics);
            return new int[]{metrics.widthPixels, metrics.heightPixels};
        } catch (Throwable error) {
            Log.w(TAG, "read display size failed", error);
            return new int[]{0, 0};
        }
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        AccessibilityServiceInfo info = getServiceInfo();
        if (info != null) {
            info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            setServiceInfo(info);
        }
        Log.i(TAG, "accessibility service connected");
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // 只在请求时读屏；不订阅事件，不缓存画面。
    }

    @Override
    public void onInterrupt() {
        // 没有持续反馈，不需要中断处理。
    }

    @Override
    public boolean onUnbind(android.content.Intent intent) {
        instance = null;
        Log.i(TAG, "accessibility service unbound");
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        instance = null;
        super.onDestroy();
    }

    /**
     * 截取默认屏（物理屏）的 PNG。
     *
     * <p>串行 + 350ms 间隔；系统返回 INTERVAL_TIME_SHORT 时再等 400ms 重试一次。
     * 调用方是 HTTP 请求线程，可以阻塞等待回调。
     */
    static byte[] capture(Context context) throws CaptureError {
        if (!isSupported()) {
            throw new CaptureError("ScreenUnsupported", "这台手机的系统版本不支持无障碍截屏（需要 Android 11 及以上）", 0);
        }
        // 用户关掉系统开关后，进程里的实例可能还在；必须每次按系统状态判断，
        // 否则关掉无障碍仍能截屏，违背用户授权。
        if (!isEnabled(context)) {
            throw new CaptureError("ScreenAccessDisabled", "无障碍服务没有开启：请在系统设置的「无障碍」里打开「" + appName(context) + "」", 0);
        }
        ScreenAccessibilityService service = instance;
        if (service == null) {
            throw new CaptureError("ScreenAccessDisabled", "无障碍服务没有开启：请在系统设置的「无障碍」里打开「" + appName(context) + "」", 0);
        }
        synchronized (CAPTURE_LOCK) {
            for (int attempt = 0; attempt < 2; attempt++) {
                long wait = MIN_CAPTURE_INTERVAL_MS - (SystemClock.uptimeMillis() - lastCaptureAt);
                if (wait > 0) sleep(wait);
                try {
                    byte[] png = captureOnce(service);
                    lastCaptureAt = SystemClock.uptimeMillis();
                    return png;
                } catch (CaptureError error) {
                    if (error.systemCode != AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT
                            || attempt > 0) {
                        throw error;
                    }
                    sleep(400);
                }
            }
        }
        throw new CaptureError("ScreenCaptureFailed", "截屏失败", 0);
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private static byte[] captureOnce(ScreenAccessibilityService service) throws CaptureError {
        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<byte[]> png = new AtomicReference<>();
        final AtomicReference<CaptureError> failure = new AtomicReference<>();
        final AtomicInteger errorCode = new AtomicInteger();
        try {
            service.takeScreenshot(Display.DEFAULT_DISPLAY, CAPTURE_EXECUTOR,
                    new AccessibilityService.TakeScreenshotCallback() {
                        @Override
                        public void onSuccess(AccessibilityService.ScreenshotResult screenshot) {
                            try {
                                png.set(toPng(screenshot));
                            } catch (Throwable error) {
                                failure.set(new CaptureError(
                                        "ScreenCaptureFailed",
                                        "截屏失败：" + message(error),
                                        0));
                            } finally {
                                latch.countDown();
                            }
                        }

                        @Override
                        public void onFailure(int code) {
                            errorCode.set(code);
                            latch.countDown();
                        }
                    });
        } catch (Throwable error) {
            throw new CaptureError("ScreenCaptureFailed", "截屏失败：" + message(error), 0);
        }
        try {
            if (!latch.await(CAPTURE_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                throw new CaptureError("ScreenCaptureTimeout", "截屏超时，请重试", 0);
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new CaptureError("ScreenCaptureTimeout", "截屏被中断", 0);
        }
        if (failure.get() != null) throw failure.get();
        if (errorCode.get() != 0) throw errorFor(errorCode.get());
        byte[] bytes = png.get();
        if (bytes == null || bytes.length == 0) {
            throw new CaptureError("ScreenCaptureFailed", "截屏没有返回画面", 0);
        }
        return bytes;
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private static byte[] toPng(AccessibilityService.ScreenshotResult screenshot) throws Exception {
        HardwareBuffer buffer = screenshot.getHardwareBuffer();
        if (buffer == null) throw new IllegalStateException("没有 HardwareBuffer");
        try {
            ColorSpace colorSpace = screenshot.getColorSpace();
            if (colorSpace == null) colorSpace = ColorSpace.get(ColorSpace.Named.SRGB);
            Bitmap bitmap = Bitmap.wrapHardwareBuffer(buffer, colorSpace);
            if (bitmap == null) throw new IllegalStateException("无法读取截屏位图");
            Bitmap copy = bitmap.copy(Bitmap.Config.ARGB_8888, false);
            if (copy == null) throw new IllegalStateException("无法复制截屏位图");
            try {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                if (!copy.compress(Bitmap.CompressFormat.PNG, 100, out)) {
                    throw new IllegalStateException("PNG 编码失败");
                }
                return out.toByteArray();
            } finally {
                copy.recycle();
            }
        } finally {
            buffer.close();
        }
    }

    private static CaptureError errorFor(int code) {
        if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS) {
            return new CaptureError("ScreenAccessDisabled", "无障碍服务没有连接，请在系统设置里重新打开", code);
        }
        if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_SECURE_WINDOW) {
            return new CaptureError("ScreenSecureWindow", "当前画面含安全内容，系统不允许截屏", code);
        }
        if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_INVALID_DISPLAY) {
            return new CaptureError("ScreenCaptureFailed", "系统没有返回可截取的屏幕", code);
        }
        if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) {
            return new CaptureError("ScreenCaptureFailed", "截屏太频繁，请稍后重试", code);
        }
        return new CaptureError("ScreenCaptureFailed", "截屏失败（系统错误码 " + code + "）", code);
    }

    /**
     * 当前物理屏的元素树，字段与 vision tree 一致：
     * text / desc / cls / bounds / clickable / scrollable。
     *
     * <p>优先 active window；active root 为空时遍历交互窗口（锁屏、系统弹层等）。
     */
    static JSONArray tree(Context context) throws CaptureError {
        if (!isSupported()) {
            throw new CaptureError("ScreenUnsupported", "这台手机的系统版本不支持无障碍元素树（需要 Android 11 及以上）", 0);
        }
        if (!isEnabled(context)) {
            throw new CaptureError("ScreenAccessDisabled", "无障碍服务没有开启：请在系统设置的「无障碍」里打开「" + appName(context) + "」", 0);
        }
        ScreenAccessibilityService service = instance;
        if (service == null) {
            throw new CaptureError("ScreenAccessDisabled", "无障碍服务没有开启：请在系统设置的「无障碍」里打开「" + appName(context) + "」", 0);
        }
        try {
            List<NodeData> nodes = new ArrayList<>();
            // 只取物理屏（DEFAULT_DISPLAY）：产品长期有虚拟屏，active root 可能属于第二块屏。
            // 优先物理屏里处于 active 的窗口；没有时退到第一个物理屏窗口。
            AccessibilityWindowInfo activePhysical = null;
            AccessibilityWindowInfo firstPhysical = null;
            for (AccessibilityWindowInfo window : service.getWindows()) {
                if (window.getDisplayId() != Display.DEFAULT_DISPLAY) continue;
                if (firstPhysical == null) firstPhysical = window;
                if (window.isActive()) activePhysical = window;
            }
            AccessibilityWindowInfo target = activePhysical != null ? activePhysical : firstPhysical;
            if (target != null) {
                AccessibilityNodeInfo root = target.getRoot();
                if (root != null) collect(root, nodes);
            } else {
                // 系统没有给出窗口列表时退回 active root；正常手机上不会走到这里。
                AccessibilityNodeInfo active = service.getRootInActiveWindow();
                if (active != null) collect(active, nodes);
            }
            Collections.sort(nodes, NODE_ORDER);
            JSONArray result = new JSONArray();
            for (NodeData node : nodes) {
                JSONObject item = new JSONObject();
                item.put("text", node.text);
                item.put("desc", node.desc);
                item.put("cls", node.cls);
                JSONArray bounds = new JSONArray();
                for (int value : node.bounds) bounds.put(value);
                item.put("bounds", bounds);
                item.put("clickable", node.clickable);
                item.put("scrollable", node.scrollable);
                result.put(item);
            }
            return result;
        } catch (Throwable error) {
            throw new CaptureError("ScreenCaptureFailed", "读取元素树失败：" + message(error), 0);
        }
    }

    private static void collect(AccessibilityNodeInfo node, List<NodeData> out) {
        if (node == null) return;
        String text = text(node.getText());
        String desc = text(node.getContentDescription());
        boolean clickable = node.isClickable();
        boolean scrollable = node.isScrollable();
        if (!text.isEmpty() || !desc.isEmpty() || clickable || scrollable) {
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            out.add(new NodeData(
                    text,
                    desc,
                    text(node.getClassName()),
                    new int[]{bounds.left, bounds.top, bounds.right, bounds.bottom},
                    clickable,
                    scrollable));
        }
        int count = node.getChildCount();
        for (int index = 0; index < count; index++) {
            collect(node.getChild(index), out);
        }
    }

    private static String text(CharSequence value) {
        return value == null ? "" : value.toString();
    }

    private static String appName(Context context) {
        try {
            return context.getString(com.beecodeai.app.R.string.app_name);
        } catch (Throwable error) {
            return "本应用";
        }
    }

    private static String message(Throwable error) {
        String value = error.getMessage();
        return value == null || value.isEmpty() ? error.getClass().getSimpleName() : value;
    }

    private static void sleep(long millis) throws CaptureError {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new CaptureError("ScreenCaptureTimeout", "截屏被中断", 0);
        }
    }

    private static final Comparator<NodeData> NODE_ORDER = (left, right) -> {
        if (left.bounds[1] != right.bounds[1]) return Integer.compare(left.bounds[1], right.bounds[1]);
        return Integer.compare(left.bounds[0], right.bounds[0]);
    };

    private static final class NodeData {
        final String text;
        final String desc;
        final String cls;
        final int[] bounds;
        final boolean clickable;
        final boolean scrollable;

        NodeData(String text, String desc, String cls, int[] bounds, boolean clickable, boolean scrollable) {
            this.text = text;
            this.desc = desc;
            this.cls = cls;
            this.bounds = bounds;
            this.clickable = clickable;
            this.scrollable = scrollable;
        }
    }

    /** 控制面可直接转成 HTTP 错误；systemCode 用于内部判断 INTERVAL_TIME_SHORT。 */
    static final class CaptureError extends Exception {
        final String code;
        final int systemCode;

        CaptureError(String code, String message, int systemCode) {
            super(message);
            this.code = code;
            this.systemCode = systemCode;
        }
    }
}
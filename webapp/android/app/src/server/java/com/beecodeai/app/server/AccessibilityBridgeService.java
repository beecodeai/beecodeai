package com.beecodeai.app.server;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * :supervisor 里的无障碍 Binder 桥；只把调用转给 {@link ScreenAccessibilityService}。
 *
 * <p>不做动作名/目标解析/错误码：参数和返回值都是 Android 原语，脚本自己找节点、构造手势。
 */
public final class AccessibilityBridgeService extends Service {
    private final IAccessibilityBridge.Stub binder = new IAccessibilityBridge.Stub() {
        @Override public AccessibilityServiceInfo getServiceInfo() {
            ScreenAccessibilityService service = service();
            return service == null ? null : service.getServiceInfo();
        }

        @Override public List<AccessibilityWindowInfo> getWindows() {
            ScreenAccessibilityService service = service();
            return service == null ? Collections.<AccessibilityWindowInfo>emptyList() : service.getWindows();
        }

        @Override public AccessibilityNodeInfo getRootInActiveWindow() {
            ScreenAccessibilityService service = service();
            return service == null ? null : service.getRootInActiveWindow();
        }

        @Override public AccessibilityNodeInfo getParent(AccessibilityNodeInfo node) {
            return node == null ? null : node.getParent();
        }

        @Override public AccessibilityNodeInfo getChild(AccessibilityNodeInfo node, int index) {
            return node == null ? null : node.getChild(index);
        }

        @Override public List<AccessibilityNodeInfo> findAccessibilityNodeInfosByText(
                AccessibilityNodeInfo root, String text) {
            return root == null ? Collections.<AccessibilityNodeInfo>emptyList()
                    : root.findAccessibilityNodeInfosByText(text);
        }

        @Override public List<AccessibilityNodeInfo> findAccessibilityNodeInfosByViewId(
                AccessibilityNodeInfo root, String viewId) {
            return root == null ? Collections.<AccessibilityNodeInfo>emptyList()
                    : root.findAccessibilityNodeInfosByViewId(viewId);
        }

        @Override public boolean refresh(AccessibilityNodeInfo node) {
            return node != null && node.refresh();
        }

        @Override public boolean performAction(AccessibilityNodeInfo node, int action, Bundle arguments) {
            return node != null && node.performAction(action, arguments);
        }

        @Override public boolean performGlobalAction(int action) {
            ScreenAccessibilityService service = service();
            return service != null && service.performGlobalAction(action);
        }

        @Override public boolean dispatchGesture(Bundle gesture) {
            ScreenAccessibilityService service = service();
            if (service == null || gesture == null) return false;
            ArrayList<Bundle> strokes = gesture.getParcelableArrayList("strokes");
            if (strokes == null || strokes.isEmpty()) return false;
            try {
                GestureDescription.Builder builder = new GestureDescription.Builder();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    builder.setDisplayId(gesture.getInt("displayId", 0));
                }
                for (Bundle item : strokes) {
                    if (item == null) continue;
                    float[] points = item.getFloatArray("points");
                    if (points == null || points.length < 2) continue;
                    Path path = new Path();
                    path.moveTo(points[0], points[1]);
                    for (int index = 2; index + 1 < points.length; index += 2) {
                        path.lineTo(points[index], points[index + 1]);
                    }
                    long start = Math.max(0L, item.getLong("start", 0L));
                    long duration = Math.max(1L, item.getLong("duration", 1L));
                    builder.addStroke(new GestureDescription.StrokeDescription(
                            path, start, duration, item.getBoolean("continue", false)));
                }
                return service.dispatchGesture(builder.build(), null, null);
            } catch (Throwable error) {
                return false;
            }
        }

        @Override public byte[] takeScreenshot() {
            try {
                return ScreenAccessibilityService.capture(AccessibilityBridgeService.this);
            } catch (ScreenAccessibilityService.CaptureError error) {
                throw new IllegalStateException(error.getMessage(), error);
            }
        }

        @Override public AccessibilityNodeInfo getRootInWindow(AccessibilityWindowInfo window) {
            return window == null ? null : window.getRoot();
        }

        @Override public AccessibilityWindowInfo getChildWindow(AccessibilityWindowInfo window, int index) {
            return window == null ? null : window.getChild(index);
        }

        @Override public AccessibilityWindowInfo getParentWindow(AccessibilityWindowInfo window) {
            return window == null ? null : window.getParent();
        }
    };

    private static ScreenAccessibilityService service() {
        return ScreenAccessibilityService.instance();
    }

    @Override public IBinder onBind(Intent intent) {
        return binder;
    }
}

package com.beecodeai.app.server;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.os.Build;
import android.os.Bundle;
import android.os.RemoteException;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.util.ArrayList;
import java.util.List;

/**
 * :script 里给 BeanShell 的无障碍门面：方法仍是 Android 原语。
 *
 * <p>{@link GestureDescription} 不是 Parcelable，不能直接过 AIDL；这里在宿主把 stroke 的
 * Path 采样成点、连同 start/duration 放进 Bundle，服务端再重建 GestureDescription。
 * 脚本侧仍然构造原生 GestureDescription，看不到这层转换。
 */
public final class AccessibilityFacade {
    private final IAccessibilityBridge bridge;

    AccessibilityFacade(IAccessibilityBridge bridge) {
        this.bridge = bridge;
    }

    public AccessibilityServiceInfo getServiceInfo() throws RemoteException { return bridge.getServiceInfo(); }
    public List<AccessibilityWindowInfo> getWindows() throws RemoteException { return bridge.getWindows(); }
    public AccessibilityNodeInfo getRootInActiveWindow() throws RemoteException { return bridge.getRootInActiveWindow(); }
    public AccessibilityNodeInfo getParent(AccessibilityNodeInfo node) throws RemoteException { return bridge.getParent(node); }
    public AccessibilityNodeInfo getChild(AccessibilityNodeInfo node, int index) throws RemoteException { return bridge.getChild(node, index); }
    public List<AccessibilityNodeInfo> findAccessibilityNodeInfosByText(AccessibilityNodeInfo root, String text) throws RemoteException {
        return bridge.findAccessibilityNodeInfosByText(root, text);
    }
    public List<AccessibilityNodeInfo> findAccessibilityNodeInfosByViewId(AccessibilityNodeInfo root, String viewId) throws RemoteException {
        return bridge.findAccessibilityNodeInfosByViewId(root, viewId);
    }
    public boolean refresh(AccessibilityNodeInfo node) throws RemoteException { return bridge.refresh(node); }
    public boolean performAction(AccessibilityNodeInfo node, int action, Bundle arguments) throws RemoteException {
        return bridge.performAction(node, action, arguments);
    }
    public boolean performGlobalAction(int action) throws RemoteException { return bridge.performGlobalAction(action); }
    public byte[] takeScreenshot() throws RemoteException { return bridge.takeScreenshot(); }
    public AccessibilityNodeInfo getRootInWindow(AccessibilityWindowInfo window) throws RemoteException { return bridge.getRootInWindow(window); }
    public AccessibilityWindowInfo getChildWindow(AccessibilityWindowInfo window, int index) throws RemoteException { return bridge.getChildWindow(window, index); }
    public AccessibilityWindowInfo getParentWindow(AccessibilityWindowInfo window) throws RemoteException { return bridge.getParentWindow(window); }

    /** 原生 GestureDescription 入口；内部转成 Binder 可传的 stroke 几何。 */
    public boolean dispatchGesture(GestureDescription gesture) throws RemoteException {
        if (gesture == null) return false;
        ArrayList<Bundle> strokes = new ArrayList<>();
        for (int index = 0; index < gesture.getStrokeCount(); index++) {
            GestureDescription.StrokeDescription stroke = gesture.getStroke(index);
            if (stroke == null) continue;
            // 续笔要靠 dispatchGesture 的 onCompleted 回调接下一段，这条链路没有回调入口；
            // 静默按单段执行会让脚本以为长动作跑完了，所以直接失败。
            if (stroke.willContinue()) {
                throw new IllegalArgumentException(
                        "不支持手势续笔（willContinue）：一次 dispatchGesture 只能派发一段，"
                                + "单段最长 " + GestureDescription.getMaxGestureDuration() + "ms；长动作请拆成多次调用");
            }
            float[] points = sample(stroke.getPath());
            if (points == null || points.length < 2) continue;
            Bundle item = new Bundle();
            item.putFloatArray("points", points);
            item.putLong("start", stroke.getStartTime());
            item.putLong("duration", stroke.getDuration());
            item.putBoolean("continue", stroke.willContinue());
            strokes.add(item);
        }
        if (strokes.isEmpty()) return false;
        Bundle wire = new Bundle();
        wire.putParcelableArrayList("strokes", strokes);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            wire.putInt("displayId", gesture.getDisplayId());
        }
        return bridge.dispatchGesture(wire);
    }

    private static float[] sample(Path path) {
        if (path == null) return null;
        try {
            // 0.5px 误差把曲线采成折线。approximate 每 3 个 float 是一组 (路径长度比例, x, y)：
            // 第一列是沿整条路径比例、不是 contour 序号；单 contour 由 StrokeDescription 构造器保证。
            float[] approximate = path.approximate(0.5f);
            if (approximate == null || approximate.length < 3) return null;
            int count = approximate.length / 3;
            float[] points = new float[count * 2];
            for (int index = 0; index < count; index++) {
                points[index * 2] = approximate[index * 3 + 1];
                points[index * 2 + 1] = approximate[index * 3 + 2];
            }
            return points;
        } catch (Throwable error) {
            return null;
        }
    }
}

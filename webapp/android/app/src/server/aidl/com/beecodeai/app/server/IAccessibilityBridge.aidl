package com.beecodeai.app.server;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.os.Bundle;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

/**
 * :script 到 :supervisor 的无障碍透传接口。
 *
 * <p>方法名和参数尽量保持 Android 原语：节点、窗口、Bundle、GestureDescription 直接过 Binder，
 * 不做动作名/目标解析/自定义错误码。
 */
interface IAccessibilityBridge {
    AccessibilityServiceInfo getServiceInfo();
    List<AccessibilityWindowInfo> getWindows();
    AccessibilityNodeInfo getRootInActiveWindow();
    AccessibilityNodeInfo getParent(in AccessibilityNodeInfo node);
    AccessibilityNodeInfo getChild(in AccessibilityNodeInfo node, int index);
    List<AccessibilityNodeInfo> findAccessibilityNodeInfosByText(in AccessibilityNodeInfo root, String text);
    List<AccessibilityNodeInfo> findAccessibilityNodeInfosByViewId(in AccessibilityNodeInfo root, String viewId);
    boolean refresh(in AccessibilityNodeInfo node);
    boolean performAction(in AccessibilityNodeInfo node, int action, in Bundle arguments);
    boolean performGlobalAction(int action);
    boolean dispatchGesture(in Bundle gesture);
    byte[] takeScreenshot();

    AccessibilityNodeInfo getRootInWindow(in AccessibilityWindowInfo window);
    AccessibilityWindowInfo getChildWindow(in AccessibilityWindowInfo window, int index);
    AccessibilityWindowInfo getParentWindow(in AccessibilityWindowInfo window);
}

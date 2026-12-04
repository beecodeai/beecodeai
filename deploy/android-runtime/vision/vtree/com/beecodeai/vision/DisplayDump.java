package com.beecodeai.vision;

import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import android.util.SparseArray;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import com.android.uiautomator.testrunner.UiAutomatorTestCase;

import java.io.FileOutputStream;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.util.List;

/** 把指定 display 的 accessibility 窗口树导成 uiautomator 同款 XML。 */
public class DisplayDump extends UiAutomatorTestCase {
    public void testDump() throws Exception {
        Bundle params = getParams();
        int displayId = Integer.parseInt(params.getString("displayId", "-1"));
        String out = params.getString("out", "/data/local/tmp/vision-tree.xml");
        // UiAutomatorTestCase 没有暴露 UiAutomation：从 UiDevice 的私有 bridge 字段反射拿。
        Object device = getUiDevice();
        Field deviceField = device.getClass().getDeclaredField("mUiAutomationBridge");
        deviceField.setAccessible(true);
        Object bridge = deviceField.get(device);
        Class<?> type = bridge.getClass();
        Field field = null;
        while (type != null && field == null) {
            try {
                field = type.getDeclaredField("mUiAutomation");
            } catch (NoSuchFieldException missing) {
                type = type.getSuperclass();
            }
        }
        if (field == null) throw new NoSuchFieldException("mUiAutomation");
        field.setAccessible(true);
        UiAutomation automation = (UiAutomation) field.get(bridge);
        // 不打开这个 flag 时 getWindowsOnAllDisplays() 永远是空表（dump 走的是 active window，不需要它）。
        android.accessibilityservice.AccessibilityServiceInfo info = automation.getServiceInfo();
        if (info != null) {
            info.flags |= android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            automation.setServiceInfo(info);
        }
        // 窗口列表由 accessibility 连接异步填充：连上后要等它出现，不能只取一次。
        SparseArray<List<AccessibilityWindowInfo>> windows = automation.getWindowsOnAllDisplays();
        for (int attempt = 0; attempt < 60; attempt++) {
            java.util.List<AccessibilityWindowInfo> target = windows.get(displayId);
            if (target != null && !target.isEmpty()) break;
            try {
                Thread.sleep(50);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
            windows = automation.getWindowsOnAllDisplays();
        }
        AccessibilityNodeInfo active = automation.getRootInActiveWindow();
        Rect activeBounds = new Rect();
        if (active != null) active.getBoundsInScreen(activeBounds);
        List<AccessibilityWindowInfo> targets = displayId < 0 ? null : windows.get(displayId);
        StringBuilder xml = new StringBuilder();
        xml.append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">");
        if (targets != null) {
            for (AccessibilityWindowInfo window : targets) {
                AccessibilityNodeInfo root = window.getRoot();
                if (root != null) append(xml, root, 0);
            }
        } else {
            for (int i = 0; i < windows.size(); i++) {
                List<AccessibilityWindowInfo> list = windows.valueAt(i);
                if (list == null) continue;
                for (AccessibilityWindowInfo window : list) {
                    AccessibilityNodeInfo root = window.getRoot();
                    if (root != null) append(xml, root, 0);
                }
            }
        }
        xml.append("</hierarchy>");
        try (FileOutputStream stream = new FileOutputStream(out)) {
            stream.write(xml.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    private boolean isEmpty(SparseArray<List<AccessibilityWindowInfo>> windows) {
        for (int i = 0; i < windows.size(); i++) {
            List<AccessibilityWindowInfo> list = windows.valueAt(i);
            if (list != null && !list.isEmpty()) return false;
        }
        return true;
    }

    private void append(StringBuilder xml, AccessibilityNodeInfo node, int depth) {
        if (depth > 40) return;
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        xml.append("<node");
        attr(xml, "index", String.valueOf(depth));
        attr(xml, "text", node.getText() == null ? "" : node.getText().toString());
        attr(xml, "resource-id", node.getViewIdResourceName() == null ? "" : node.getViewIdResourceName());
        attr(xml, "class", node.getClassName() == null ? "" : node.getClassName().toString());
        attr(xml, "package", node.getPackageName() == null ? "" : node.getPackageName().toString());
        attr(xml, "content-desc", node.getContentDescription() == null ? "" : node.getContentDescription().toString());
        attr(xml, "checkable", String.valueOf(node.isCheckable()));
        attr(xml, "checked", String.valueOf(node.isChecked()));
        attr(xml, "clickable", String.valueOf(node.isClickable()));
        attr(xml, "enabled", String.valueOf(node.isEnabled()));
        attr(xml, "focusable", String.valueOf(node.isFocusable()));
        attr(xml, "focused", String.valueOf(node.isFocused()));
        attr(xml, "scrollable", String.valueOf(node.isScrollable()));
        attr(xml, "selected", String.valueOf(node.isSelected()));
        attr(xml, "password", String.valueOf(node.isPassword()));
        attr(xml, "bounds", "[" + bounds.left + "," + bounds.top + "][" + bounds.right + "," + bounds.bottom + "]");
        xml.append(">");
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            append(xml, child, depth + 1);
        }
        xml.append("</node>");
    }

    private void attr(StringBuilder xml, String name, String value) {
        xml.append(' ').append(name).append("=\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '&') xml.append("&amp;");
            else if (c == '<') xml.append("&lt;");
            else if (c == '>') xml.append("&gt;");
            else if (c == '\"') xml.append("&quot;");
            else if (c == '\n') xml.append("&#10;");
            else if (c == '\r') xml.append("&#13;");
            else if (c == '\t') xml.append("&#9;");
            else xml.append(c);
        }
        xml.append('\"');
    }
}

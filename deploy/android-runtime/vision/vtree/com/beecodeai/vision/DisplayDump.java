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
        boolean found = false;
        for (int attempt = 0; attempt < 60; attempt++) {
            java.util.List<AccessibilityWindowInfo> target = windows.get(displayId);
            if (target != null && !target.isEmpty()) {
                found = true;
                break;
            }
            try {
                Thread.sleep(50);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
            windows = automation.getWindowsOnAllDisplays();
        }
        if (found && displayId == 0) {
            // 物理屏同时有状态栏、导航栏和应用窗口，连接建立后列表还会继续补齐；只等“出现第一个窗口”
            // 会漏掉后到的应用窗口（实测：先到状态栏，约 100ms 后才到桌面）。再等 200ms 重读一次。
            try {
                Thread.sleep(200);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            windows = automation.getWindowsOnAllDisplays();
        }
        List<AccessibilityWindowInfo> targets = displayId < 0 ? null : windows.get(displayId);
        if (displayId >= 0 && (targets == null || targets.isEmpty())) {
            // 目标屏没有可读窗口：只报标记，不写文件。不能落到下面“所有屏”的分支，
            // 否则调用方会静默拿到另一块屏的树（虚拟屏存在时尤其危险）。
            System.out.println("VTREE_NO_WINDOWS=" + displayId);
            System.out.flush();
            return;
        }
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

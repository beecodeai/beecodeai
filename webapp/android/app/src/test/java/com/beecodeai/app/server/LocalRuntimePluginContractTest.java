package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.PluginMethod;

import org.junit.Test;

import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * 插件方法集与合同方法集的对照：加/改一条命令时，两处不一致会在单测红。
 *
 * <p>白名单是必须留在 UI 进程的本地动作：权限、系统设置、开机自启偏好、日志读取/导出。
 * 它们不走 IPC，也不属于运行时合同。
 */
public class LocalRuntimePluginContractTest {
    private static final Set<String> LOCAL_ACTIONS = new HashSet<>(Arrays.asList(
            "openDeveloperSettings", "openAccessibilitySettings", "requestFileAccess", "openBatterySettings",
            "setAutoStart", "openAutoStartSettings", "openAppSettings",
            "readLogs", "readLogPreview", "readLogEdgeLines", "exportLogArchive"));

    @Test
    public void pluginMethodsMatchContractPlusLocalActions() {
        Set<String> plugin = new HashSet<>();
        for (Method method : LocalRuntimePlugin.class.getDeclaredMethods()) {
            if (method.getAnnotation(PluginMethod.class) != null) plugin.add(method.getName());
        }

        Set<String> forwarded = new HashSet<>(plugin);
        forwarded.removeAll(LOCAL_ACTIONS);

        assertEquals("插件里出现了未登记的方法：" + difference(plugin, LOCAL_ACTIONS,
                        RuntimeContract.METHODS),
                RuntimeContract.METHODS, forwarded);
        assertEquals("白名单里的本地动作在插件里不存在：" + difference(LOCAL_ACTIONS, plugin),
                11, LOCAL_ACTIONS.size());
        for (String action : LOCAL_ACTIONS) {
            assertTrue("missing local action " + action, plugin.contains(action));
        }
    }

    private static Set<String> difference(Set<String> source, Set<String>... subtract) {
        Set<String> left = new HashSet<>(source);
        for (Set<String> set : subtract) left.removeAll(set);
        return left;
    }
}

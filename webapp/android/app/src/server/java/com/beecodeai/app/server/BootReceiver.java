package com.beecodeai.app.server;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * 开机/应用更新后把服务拉回来。
 *
 * 只做一件事：按用户开关和用法标记调用现有启动入口，不在广播里做安装或自检。
 * BOOT_COMPLETED 在用户解锁后才投递（应用不是 direct-boot aware），这是系统边界；
 * 强行停止后系统不再投递，直到用户再次打开 App。
 */
public class BootReceiver extends BroadcastReceiver {
    private static final String TAG = "BeeBoot";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }
        if (!AutoStart.enabled(context)) return;
        try {
            if (HostMode.DAEMON.equals(HostMode.read(context))) {
                // 接入模式没有可用配置时不要拉起一个马上停掉的前台服务。
                if (!RuntimeSupervisorService.hasUsableDaemonConfig(context)) return;
                RuntimeSupervisorService.startDaemonOnly(context);
                return;
            }
            RuntimeSupervisorService.start(context);
        } catch (Throwable error) {
            Log.w(TAG, "start on " + action + " failed", error);
        }
    }
}

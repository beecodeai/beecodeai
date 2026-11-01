package com.beecodeai.app.server;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** Starts the local server after device boot. */
public class BootReceiver extends BroadcastReceiver {
    private static final String TAG = "BeeBootReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        try {
            // 开机时用户还没打开过 App，POST_NOTIFICATIONS 通常未授予；服务仍然能起，
            // 只是系统不会显示常驻通知。用户首次打开控制面时会再次请求通知权限。
            ServerRuntimeService.start(context);
        } catch (Throwable error) {
            Log.w(TAG, "boot start failed", error);
        }
    }
}

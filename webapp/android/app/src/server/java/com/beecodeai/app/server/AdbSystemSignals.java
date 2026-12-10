package com.beecodeai.app.server;

import android.content.Context;
import android.database.ContentObserver;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;

/**
 * 系统信号：无线调试开关的 ContentObserver、网络变化回调。
 *
 * <p>只把系统事件转成一次 refresh/connect 请求，判断仍在 AdbController 里。
 */
final class AdbSystemSignals {
    private final AdbController owner;

    AdbSystemSignals(AdbController owner) {
        this.owner = owner;
    }

    boolean wirelessDebuggingEnabled() {
        try {
            return Settings.Global.getInt(owner.context.getContentResolver(), AdbController.WIFI_SETTING, 0) == 1;
        } catch (Exception error) {
            // 读不到按未开启处理（现状），但要留日志。
            owner.controlLog.write("read " + AdbController.WIFI_SETTING + " failed " + error);
            return false;
        }
    }

    void registerWirelessObserver() {
        if (owner.wirelessObserver != null) return;
        try {
            ContentObserver observer = new ContentObserver(new Handler(Looper.getMainLooper())) {
                @Override
                public void onChange(boolean selfChange) {
                    owner.controlLog.write("wireless setting changed");
                    owner.connector.wake();
                }
            };
            owner.context.getContentResolver().registerContentObserver(
                    Settings.Global.getUriFor(AdbController.WIFI_SETTING), false, observer);
            owner.wirelessObserver = observer;
        } catch (Exception error) {
            Log.w(AdbController.TAG, "register wireless observer failed", error);
            owner.controlLog.write("register wireless observer failed " + error);
        }
    }

    void unregisterWirelessObserver() {
        ContentObserver observer = owner.wirelessObserver;
        owner.wirelessObserver = null;
        if (observer == null) return;
        try {
            owner.context.getContentResolver().unregisterContentObserver(observer);
        } catch (Exception ignored) {
        }
    }

    void registerNetworkCallback() {
        if (owner.networkCallback != null) return;
        ConnectivityManager manager =
                (ConnectivityManager) owner.context.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (manager == null) return;
        try {
            ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    owner.controlLog.write("network available");
                    owner.connector.wake();
                }

                @Override
                public void onLost(Network network) {
                    owner.controlLog.write("network lost");
                    owner.connector.wake();
                }
            };
            manager.registerDefaultNetworkCallback(callback);
            owner.networkCallback = callback;
        } catch (Exception error) {
            Log.w(AdbController.TAG, "register network callback failed", error);
            owner.controlLog.write("register network callback failed " + error);
        }
    }

    void unregisterNetworkCallback() {
        ConnectivityManager.NetworkCallback callback = owner.networkCallback;
        owner.networkCallback = null;
        if (callback == null) return;
        try {
            ConnectivityManager manager =
                    (ConnectivityManager) owner.context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager != null) manager.unregisterNetworkCallback(callback);
        } catch (Exception ignored) {
        }
    }
}

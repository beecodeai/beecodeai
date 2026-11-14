package com.beecodeai.app;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;

public class MainActivity extends BridgeActivity {
    private static final int NOTIFICATION_PERMISSION_REQUEST = 1001;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Register custom plugins BEFORE super.onCreate()
        registerPlugin(FileDownloadPlugin.class);
        registerPlugin(ScreenshotCapturePlugin.class);
        registerServerPlugins();

        super.onCreate(savedInstanceState);

        // Enable edge-to-edge mode (Google recommended API)
        // Used by @capacitor-community/safe-area to handle safe area insets
        EdgeToEdge.enable(this);

        // 常驻：App 活着就挂着前台服务，让 WebSocket 活过后台（进程不被冻结/回收）。
        requestNotificationPermission();
        setKeepAliveService(true);
    }

    @Override
    public void onResume() {
        super.onResume();
        refreshServerNotification();
    }

    @Override
    public void onDestroy() {
        setKeepAliveService(false);
        super.onDestroy();
    }

    /**
     * 通知权限可能是服务起来之后才给（系统设置里打开，或权限弹窗发生在启动之后）：
     * 那时前台通知已经被压掉了，回到 App 时让主机版服务把通知重新发一次。
     * 服务类只在 server flavor 有，反射调用，标准版什么也不做。
     */
    private void refreshServerNotification() {
        if (!BuildConfig.SERVER_EDITION) return;
        try {
            Class.forName("com.beecodeai.app.server.ServerRuntimeService")
                    .getMethod("refreshNotification")
                    .invoke(null);
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        // 通知权限是启动之后才给的：服务已经在跑，但通知被压掉了；再 start 一次把通知补出来。
        if (requestCode == NOTIFICATION_PERMISSION_REQUEST
                && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            setKeepAliveService(true);
        }
    }

    /**
     * 挂/撤前台服务。服务类只在 standard flavor 里编译，这里用反射取（与 registerServerPlugins 同一套做法），
     * 主机版有自己的常驻服务，直接跳过。
     */
    private void setKeepAliveService(boolean on) {
        if (BuildConfig.SERVER_EDITION) return;
        try {
            Class<?> service = Class.forName("com.beecodeai.app.keepalive.KeepAliveService");
            Intent intent = new Intent(this, service);
            if (on) startForegroundService(intent);
            else stopService(intent);
        } catch (ClassNotFoundException error) {
            Log.w("BeeKeepAlive", "keep-alive service missing", error);
        }
    }

    /**
     * Android 13+ 发通知要用户授权；拒绝了也不影响服务，只是看不到常驻通知。
     * 主机版的前台通知在 ServerRuntimeService 里发，同样需要这个权限，所以两个版本都要请求。
     */
    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_PERMISSION_REQUEST);
    }

    /**
     * 本机控制面插件只在 server flavor 存在。
     *
     * 用 Class.forName 反射注册：main 不能编译期依赖 server 的类，否则标准版起不来。
     * 找不到就什么都不做，网页侧用 Capacitor.isPluginAvailable('LocalRuntime') 判能力。
     */
    private void registerServerPlugins() {
        if (!BuildConfig.SERVER_EDITION) return;
        try {
            Class<?> plugin = Class.forName("com.beecodeai.app.server.LocalRuntimePlugin");
            registerPlugin(plugin.asSubclass(Plugin.class));
        } catch (Exception error) {
            Log.w("BeeLocalRuntime", "local runtime plugin not available", error);
        }
    }
}

package com.beecodeai.app;

import android.Manifest;
import android.app.NotificationManager;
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
    private static final String LEGACY_KEEPALIVE_CHANNEL = "beecodeai-keepalive";

    /** 分享插件实例；冷启动时 intent 先到、插件后加载，用 pendingShareIntent 补一次。 */
    private ShareTargetPlugin shareTargetPlugin;
    private Intent pendingShareIntent;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Register custom plugins BEFORE super.onCreate()
        registerPlugin(FileDownloadPlugin.class);
        registerPlugin(ScreenshotCapturePlugin.class);
        registerPlugin(ShareTargetPlugin.class);
        registerServerPlugins();

        pendingShareIntent = getIntent();

        super.onCreate(savedInstanceState);

        // 画面查看器用 muted + autoplay 播 fMP4；WebView 默认要用户手势才允许播放，
        // 会让查看器卡在首帧、显示一个播放按钮，打开就应该直接出画面。
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);
        }

        // 插件在 super.onCreate 里实例化；这里是冷启动拿到分享的第一个可投递点。
        deliverPendingShare();

        // Enable edge-to-edge mode (Google recommended API)
        // Used by @capacitor-community/safe-area to handle safe area insets
        EdgeToEdge.enable(this);

        // 标准版是纯客户端：后台没有要持续执行的工作，不挂前台服务。
        // 进程可能被冻结、WebSocket 断开；回到前台由 Web 侧 resume ->
        // reconnectNow('foreground') 重连（services/app-lifecycle.ts、agent-client.ts）。
        // 主机版的内置服务器有自己的前台服务，需要通知权限。
        if (BuildConfig.SERVER_EDITION) {
            requestNotificationPermission();
        } else {
            removeLegacyKeepAliveChannel();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // singleTask：App 已在运行时分享进来走这里，不重建 Activity。
        setIntent(intent);
        pendingShareIntent = intent;
        deliverPendingShare();
    }

    /** ShareTargetPlugin.load() 调用：插件就绪后再投递一次，覆盖冷启动的时序差。 */
    public void setShareTargetPlugin(ShareTargetPlugin plugin) {
        shareTargetPlugin = plugin;
        deliverPendingShare();
    }

    private void deliverPendingShare() {
        if (shareTargetPlugin == null || pendingShareIntent == null) return;
        Intent intent = pendingShareIntent;
        pendingShareIntent = null;
        shareTargetPlugin.handleIntent(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        refreshServerNotification();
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

    /** 标准版旧版本用这个渠道发常驻通知；新版不再常驻，启动时删掉，避免设置里留空渠道。 */
    private void removeLegacyKeepAliveChannel() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.deleteNotificationChannel(LEGACY_KEEPALIVE_CHANNEL);
    }

    /**
     * 主机版的前台服务需要通知权限；标准版是纯客户端，不申请。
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

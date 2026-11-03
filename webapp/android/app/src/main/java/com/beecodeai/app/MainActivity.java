package com.beecodeai.app;

import android.os.Bundle;
import android.util.Log;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Register custom plugins BEFORE super.onCreate()
        registerPlugin(FileDownloadPlugin.class);
        registerServerPlugins();

        super.onCreate(savedInstanceState);

        // Enable edge-to-edge mode (Google recommended API)
        // Used by @capacitor-community/safe-area to handle safe area insets
        EdgeToEdge.enable(this);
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

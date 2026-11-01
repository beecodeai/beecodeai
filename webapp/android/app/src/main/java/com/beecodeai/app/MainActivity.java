package com.beecodeai.app;

import android.os.Bundle;
import android.util.Log;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Register custom plugins BEFORE super.onCreate()
        registerPlugin(FileDownloadPlugin.class);

        super.onCreate(savedInstanceState);

        // Enable edge-to-edge mode (Google recommended API)
        // Used by @capacitor-community/safe-area to handle safe area insets
        EdgeToEdge.enable(this);

        if (BuildConfig.SERVER_EDITION) {
            try {
                Class.forName("com.beecodeai.app.server.ServerRuntimeService")
                        .getMethod("start", android.content.Context.class)
                        .invoke(null, this);
            } catch (Exception error) {
                Log.w("BeeServerRuntime", "server service start failed", error);
            }
            if (!getIntent().getBooleanExtra("skip_control", false)) {
                // 手机服务端版先进极简控制面；管理界面由控制面里的"打开管理界面"进入。
                android.content.Intent control = new android.content.Intent();
                control.setClassName(this, "com.beecodeai.app.server.ServerControlActivity");
                startActivity(control);
                finish();
                return;
            }
            final WebView webView = getBridge().getWebView();
            webView.postDelayed(() -> webView.evaluateJavascript(
                    "(function(){var k='beecodeai_server_url',v='http://127.0.0.1:9630';" +
                    "if(localStorage.getItem(k)!==v){localStorage.setItem(k,v);location.reload();}})()",
                    null), 1200);
        }
    }
}

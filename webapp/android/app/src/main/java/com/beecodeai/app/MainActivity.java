package com.beecodeai.app;

import android.os.Bundle;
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
    }
}

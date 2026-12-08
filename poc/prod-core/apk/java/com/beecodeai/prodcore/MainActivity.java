package com.beecodeai.prodcore;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.widget.TextView;

public class MainActivity extends Activity {
    private static final String TAG = "ProdCore";
    private final Handler handler = new Handler(Looper.getMainLooper());
    private TextView text;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        text = new TextView(this);
        text.setPadding(32, 32, 32, 32);
        text.setTextSize(16);
        setContentView(text);
        Log.i(TAG, "MainActivity pid=" + android.os.Process.myPid());
        startForegroundService(new Intent(this, ServerService.class).setAction(ServerService.ACTION_START));
        handler.post(refresh);
    }

    private final Runnable refresh = new Runnable() {
        @Override
        public void run() {
            try {
                String status = AssetInstaller.readText(new java.io.File(AssetInstaller.appRoot(MainActivity.this), "status.json"));
                text.setText("ProdCore\n\n" + status);
            } catch (Exception e) {
                text.setText("ProdCore\n\n等待服务状态…");
            }
            handler.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(refresh);
        super.onDestroy();
    }
}

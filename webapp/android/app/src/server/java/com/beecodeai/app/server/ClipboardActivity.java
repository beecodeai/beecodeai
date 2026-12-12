package com.beecodeai.app.server;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ResultReceiver;

/** 一次性透明 Activity：等窗口焦点后读剪贴板，把结果 send 回 :script 宿主。 */
public final class ClipboardActivity extends Activity {
    private static final long FOCUS_TIMEOUT_MS = 2_000L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private ResultReceiver receiver;
    private boolean sent;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        receiver = getIntent().getParcelableExtra(ActivityBridge.EXTRA_RECEIVER);
        if (receiver == null) {
            finish();
            return;
        }
        receiver.send(ActivityBridge.RESULT_STARTED, null);
        handler.postDelayed(() -> send("focus", null), FOCUS_TIMEOUT_MS);
    }

    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) readClipboard();
    }

    private void readClipboard() {
        if (sent) return;
        try {
            ClipboardManager manager = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            ClipData clip = manager == null ? null : manager.getPrimaryClip();
            String text = "";
            if (clip != null && clip.getItemCount() > 0) {
                CharSequence value = clip.getItemAt(0).coerceToText(this);
                if (value != null) text = value.toString();
            }
            send("ok", text);
        } catch (Throwable error) {
            Bundle data = new Bundle();
            data.putString("state", "error");
            data.putString("message", error.getMessage());
            send(data);
        }
    }

    private void send(String state, String text) {
        if (sent) return;
        sent = true;
        handler.removeCallbacksAndMessages(null);
        Bundle data = new Bundle();
        data.putString("state", state);
        if (text != null) data.putString("text", text);
        receiver.send(ActivityBridge.RESULT_RESULT, data);
        finish();
    }

    private void send(Bundle data) {
        if (sent) return;
        sent = true;
        handler.removeCallbacksAndMessages(null);
        receiver.send(ActivityBridge.RESULT_ERROR, data);
        finish();
    }
}

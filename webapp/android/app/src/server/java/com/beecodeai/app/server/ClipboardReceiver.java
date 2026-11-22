package com.beecodeai.app.server;

import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.util.Base64;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * Agent 通过 `adb shell am broadcast -p <应用包名>` 触发，把文字写进系统剪贴板。
 *
 * 契约（技能 scripts/type-text.sh 使用同一份）：action 为 {@link #ACTION}，extra `b64`
 * 是 UTF-8 文字的 base64。Android 15 的 `am broadcast` 没有 ordered/result 选项，
 * 所以写成功/失败落在 `~/.beecodeai/clipboard-result`（ok/error），脚本读文件判断，
 * 不依赖广播 result code。
 *
 * 这个 receiver 在 server flavor 才有；需要 App 的前台服务在跑，Android 15 的
 * WRITE_CLIPBOARD appop 才会把前台服务算作前台。日志只记长度，不记内容。
 */
public final class ClipboardReceiver extends BroadcastReceiver {
    static final String ACTION = "com.beecodeai.app.action.SET_CLIPBOARD";
    private static final String TAG = "BeeClipboard";
    private static final String RESULT_FILE = "clipboard-result";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION.equals(intent.getAction())) return;

        String encoded = intent.getStringExtra("b64");
        if (encoded == null || encoded.isEmpty()) {
            writeResult(context, "error empty");
            return;
        }

        String text;
        try {
            text = new String(Base64.decode(encoded, Base64.NO_WRAP), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException error) {
            Log.w(TAG, "clipboard payload is not valid base64");
            writeResult(context, "error invalid");
            return;
        }
        if (text.isEmpty()) {
            writeResult(context, "error empty");
            return;
        }

        try {
            ClipboardManager manager = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
            if (manager == null) throw new IllegalStateException("clipboard service unavailable");
            manager.setPrimaryClip(ClipData.newPlainText("", text));
            writeResult(context, "ok " + text.length());
            Log.i(TAG, "clipboard updated, length=" + text.length());
        } catch (Exception error) {
            Log.w(TAG, "clipboard write failed", error);
            writeResult(context, "error " + error.getClass().getSimpleName());
        }
    }

    /** 脚本在广播前删掉这个文件，广播后读；写失败/没收到会读不到，脚本按未确认报错。 */
    private static void writeResult(Context context, String value) {
        File file = new File(new File(context.getFilesDir(), "data/home/.beecodeai"), RESULT_FILE);
        File directory = file.getParentFile();
        if (directory != null && !directory.isDirectory() && !directory.mkdirs() && !directory.isDirectory()) {
            Log.w(TAG, "cannot create clipboard result directory");
            return;
        }
        File temporary = new File(file.getPath() + ".tmp");
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(value.getBytes(StandardCharsets.UTF_8));
        } catch (IOException error) {
            Log.w(TAG, "cannot write clipboard result", error);
            temporary.delete();
            return;
        }
        if (!temporary.renameTo(file)) {
            file.delete();
            if (!temporary.renameTo(file)) {
                Log.w(TAG, "cannot replace clipboard result");
                temporary.delete();
            }
        }
    }
}

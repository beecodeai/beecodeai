package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * App 内部通道文件：browser-internal.json（控制面端口 + controlToken）的写/删，以及旧发现文件的清理。
 *
 * <p>不是发现文件：环境里的 CLI 不读它，只有同 UID 的 App 进程读；0600 是这条授权的边界。
 */
final class BrowserInternalFile {

    private BrowserInternalFile() {}

    static File internalFile(Context context) {
        return new File(context.getFilesDir(), "browser-internal.json");
    }

    /** 写内部通道文件：端口 + token，结构不变（{version, controlPort, controlToken}）。 */
    static void writeInternalFile(Context context, int port, String token) throws IOException {
        File file = internalFile(context);
        JSONObject json = new JSONObject();
        try {
            json.put("version", 1);
            json.put("controlPort", port);
            json.put("controlToken", token);
        } catch (org.json.JSONException error) {
            throw new IOException("内部通道文件内容无法序列化", error);
        }
        File temp = new File(file.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(json.toString().getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        }
        if (!temp.renameTo(file)) {
            // 极少数文件系统上 rename 失败：直接覆盖写，不把服务卡死。
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write(json.toString().getBytes(StandardCharsets.UTF_8));
            }
            temp.delete();
        }
        // 只有同一个 App UID 的进程读得到；0600 是这条授权的边界。
        file.setReadable(false, false);
        file.setReadable(true, true);
        file.setWritable(false, false);
        file.setWritable(true, true);
    }

    static void deleteInternalFile(Context context) {
        File file = internalFile(context);
        if (file.exists() && !file.delete()) Log.w(AgentBrowserService.TAG, "delete internal file failed");
    }

    /**
     * 旧版本把控制面的端口和 token 写在环境 HOME 下的 ~/.beecodeai/browser.json（发现文件）。
     * 现在不再写，但升级上来的设备上还留着那份旧 token：启动时清掉，避免环境里的程序还能拿到它。
     */
    static void deleteLegacyDiscoveryFile(Context context) {
        File legacy = new File(new File(new File(context.getFilesDir(), "data"), "home/.beecodeai"), "browser.json");
        if (legacy.isFile() && !legacy.delete()) Log.w(AgentBrowserService.TAG, "delete legacy discovery file failed");
    }
}

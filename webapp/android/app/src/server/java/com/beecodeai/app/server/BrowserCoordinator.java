package com.beecodeai.app.server;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import com.beecodeai.vision.StreamServer;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * 浏览器控制面的 App 侧协调者：把环境 CLI 的 browser 命令转发给 :browser 的内部通道。
 *
 * <p>:browser 的控制面只监听 127.0.0.1，token 在 getFilesDir()/browser-internal.json，
 * 不是发现文件，CLI 不读它。
 */
public final class BrowserCoordinator {
    private static final String TAG = "BrowserCoordinator";

    private final Context context;
    private volatile boolean bound;
    private volatile boolean bindFailed;

    public BrowserCoordinator(Context context) {
        this.context = context;
    }

    public void setBound(boolean bound, boolean failed) {
        this.bound = bound;
        this.bindFailed = failed;
    }

    /** 状态：unsupported / unavailable / starting / idle / running。 */
    public String state() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return "unsupported";
        if (bindFailed && !bound) return "unavailable";
        String body = tryForward("GET", "/api/browser/status", null);
        if (body == null) return "starting";
        String status = json(body, "state");
        if (status == null) return "starting";
        return status;
    }

    /** 转发一条 browser 命令（start/acquire/release/close）。 */
    public String forward(String method, String path, String body) throws ScreenController.ScreenException {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            throw new ScreenController.ScreenException("BrowserUnsupported", "需要 Android 9 及以上");
        }
        String response = tryForward(method, path, body);
        if (response == null) {
            throw new ScreenController.ScreenException("BrowserUnavailable",
                    "浏览器没有启动。智能体使用时会自动启动。");
        }
        return response;
    }

    /** 打开浏览器查看器：返回带票据的流地址。 */
    public String startViewer() throws ScreenController.ScreenException {
        String body = forward("POST", "/api/browser/viewer/on", "{}");
        String ticket = json(body, "ticket");
        String port = json(body, "port");
        String token = json(body, "token");
        if (ticket == null || port == null || token == null) return null;
        return "http://127.0.0.1:" + port + "/api/browser/stream?ticket=" + ticket + "&token=" + token;
    }

    public void stopViewer() {
        tryForward("POST", "/api/browser/viewer/off", "{}");
    }

    private String tryForward(String method, String path, String body) {
        File file = new File(context.getFilesDir(), "browser-internal.json");
        if (!file.isFile()) return null;
        try {
            String json = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
            int port = Integer.parseInt(json(json, "controlPort"));
            String token = json(json, "controlToken");
            HttpURLConnection connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + port + path).openConnection();
            connection.setRequestMethod(method);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setConnectTimeout(1500);
            connection.setReadTimeout(3000);
            if (body != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            try (InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                if (status >= 400) return null;
                return in == null ? "" : new String(readAll(in), StandardCharsets.UTF_8);
            }
        } catch (Throwable error) {
            Log.w(TAG, "forward failed " + path, error);
            return null;
        }
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        return out.toByteArray();
    }

    private static String json(String body, String key) {
        if (body == null) return null;
        String needle = "\"" + key + "\":";
        int index = body.indexOf(needle);
        if (index < 0) return null;
        int start = index + needle.length();
        while (start < body.length() && body.charAt(start) == ' ') start++;
        if (start < body.length() && body.charAt(start) == '"') {
            int end = body.indexOf('"', start + 1);
            return end > start ? body.substring(start + 1, end) : null;
        }
        int end = start;
        while (end < body.length() && (Character.isDigit(body.charAt(end)) || body.charAt(end) == '-')) end++;
        return end > start ? body.substring(start, end) : null;
    }
}

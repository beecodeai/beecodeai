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

import org.json.JSONException;
import org.json.JSONObject;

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
        return stateFor(bound, bindFailed, forwardState());
    }

    /**
     * 绑定事实 → 页面状态。
     *
     * <p>没绑定就是没在跑（idle，页面显示「未运行」）；绑定失败才是不可用；已绑定但控制通道
     * 还没就绪是正在启动；通道可用就按服务自己报的状态。抽成纯函数是为了能直接断言，
     * 也避免「读不到通道」被一律说成正在启动。
     */
    static String stateFor(boolean bound, boolean bindFailed, String channelState) {
        if (!bound) return bindFailed ? "unavailable" : "idle";
        if (channelState == null) return "starting";
        return channelState;
    }

    /** 控制通道报的状态；读不到（文件没写、端口失效、服务没起）返回 null。 */
    private String forwardState() {
        Forward forward = tryForward("GET", "/api/browser/status", null);
        if (forward == null || forward.status >= 400) return null;
        return json(forward.body, "state");
    }

    /** 转发一条 browser 命令（start/acquire/release/close）。 */
    public String forward(String method, String path, String body) throws ScreenController.ScreenException {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            throw new ScreenController.ScreenException("BrowserUnsupported", "需要 Android 9 及以上");
        }
        Forward response = tryForward(method, path, body);
        if (response == null) {
            throw new ScreenController.ScreenException("BrowserUnavailable",
                    "浏览器没有启动。智能体使用时会自动启动。");
        }
        // 4xx 的 code / message 原样带给 CLI：占用要退出码 2，不支持要 3，别统一成「不可用」。
        if (response.status >= 400) {
            String code = json(response.body, "code");
            String message = json(response.body, "message");
            throw new ScreenController.ScreenException(
                    code == null || code.isEmpty() ? "BrowserUnavailable" : code,
                    message == null || message.isEmpty() ? "浏览器命令失败（HTTP " + response.status + "）" : message);
        }
        return response.body;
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

    /** 转发的原始结果：4xx 也要带回 status 和 body，调用方才能按 code 映射退出码。 */
    private static final class Forward {
        final int status;
        final String body;

        Forward(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private Forward tryForward(String method, String path, String body) {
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
            // status / 查看器是页面在等的短操作；start / acquire 要建 WebView，最多十几秒，
            // 用 3 秒会把它当成不可用（退出码 6），实例却在后台建好了。
            connection.setReadTimeout(readTimeoutMs(path));
            // 空串不是 body：GET 写成 setDoOutput(true) 会被 HttpURLConnection 改成 POST，
            // 控制面的 GET /api/browser/status 就会收到「只支持 GET」。
            if (body != null && !body.isEmpty()) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            try (InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                String text = in == null ? "" : new String(readAll(in), StandardCharsets.UTF_8);
                return new Forward(status, text);
            }
        } catch (Throwable error) {
            Log.w(TAG, "forward failed " + path, error);
            return null;
        }
    }

    private static int readTimeoutMs(String path) {
        if (path.endsWith("/status")) return 1500;
        if (path.contains("/viewer/")) return 2000;
        return 20_000;
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        return out.toByteArray();
    }

    /** 按 JSON 解析取字段：手写截取不反转义，holder 里的 "/" 会显示成 "\/"。 */
    private static String json(String body, String key) {
        if (body == null || body.isEmpty()) return null;
        try {
            JSONObject object = new JSONObject(body);
            if (!object.has(key) || object.isNull(key)) return null;
            return String.valueOf(object.get(key));
        } catch (JSONException error) {
            return null;
        }
    }
}

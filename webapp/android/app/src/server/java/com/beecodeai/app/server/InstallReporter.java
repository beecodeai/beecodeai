package com.beecodeai.app.server;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 安卓主机版的安装上报。
 *
 * 只在"需要解压/替换运行时"（首装、APK 升级、失败重试）时由 ServerRuntimeService 调用：
 * 开始一条 /api/install/start，结束时一条 /api/install/end。协议与安装器一致（44818/44839）：
 * 13 个开始字段、成功 code=success、失败用 阶段.原因，10 秒单次请求预算、不重试。
 *
 * 不在上报里抢启动时间：所有请求都在后台单线程里按提交顺序发，失败只写 logcat。
 */
final class InstallReporter {
    private static final String TAG = "BeeServerRuntime";
    private static final String START_PATH = "/api/install/start";
    private static final String END_PATH = "/api/install/end";
    private static final int TIMEOUT_MS = 10_000;
    private static final int MAX_MESSAGE_LENGTH = 300;
    private static final String ORIGIN = com.beecodeai.app.BuildConfig.INSTALL_API_ORIGIN;

    /** 开始和结束必须按顺序发；一个 daemon 线程足够，失败也不会拖住启动。 */
    private static final ExecutorService REPORTER = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "bee-install-report");
        thread.setDaemon(true);
        return thread;
    });

    private InstallReporter() {}

    /**
     * 读/生成 serverId：32 位小写十六进制，存 APP 私有 data 目录，和 server-secret 同级。
     * 首次启动生成后复用；卸载或清应用数据后重新生成。
     */
    static String ensureServerId(File dataRoot) throws IOException {
        File file = new File(dataRoot, "server-id");
        if (file.isFile()) {
            String existing = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            if (existing.matches("[0-9a-f]{32}")) return existing;
        }
        if (!dataRoot.isDirectory() && !dataRoot.mkdirs()) {
            throw new IOException("cannot create " + dataRoot);
        }
        byte[] bytes = new byte[16];
        new SecureRandom().nextBytes(bytes);
        StringBuilder hex = new StringBuilder(32);
        for (byte b : bytes) hex.append(String.format(Locale.US, "%02x", b));
        String id = hex.toString();
        Files.write(file.toPath(), id.getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return id;
    }

    /** 开始一次安装上报；origin 为空（非 prod 构建）时返回一个不上网的 Attempt。 */
    static Attempt begin(Context context, String serverId, String previousBuildId) {
        Attempt attempt = new Attempt(serverId);
        if (ORIGIN.isEmpty()) return attempt;
        try {
            post(START_PATH, startBody(context, serverId, previousBuildId));
        } catch (Exception error) {
            Log.w(TAG, "install report: cannot build start body", error);
        }
        return attempt;
    }

    private static JSONObject startBody(Context context, String serverId, String previousBuildId)
            throws Exception {
        JSONObject body = new JSONObject();
        body.put("serverId", serverId);
        body.put("previousBuildId", previousBuildId == null || previousBuildId.isEmpty()
                ? JSONObject.NULL : previousBuildId);
        body.put("platform", "android");
        body.put("arch", "arm64");
        body.put("buildId", com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID);
        String release = Build.VERSION.RELEASE;
        body.put("os", "android-" + (release == null || release.isEmpty() ? "unknown" : release));
        // 安卓没有 OS 用户，也没有 Docker；这些字段按 44818 v30 / 44820 安卓契约取 null。
        body.put("installPrivilege", JSONObject.NULL);
        body.put("containerEngine", JSONObject.NULL);
        body.put("containerEngineVersion", JSONObject.NULL);
        body.put("containerComposeVersion", JSONObject.NULL);
        body.put("containerEngineUsable", false);
        body.put("diskFreeGb", JSONObject.NULL);
        body.put("publicUrlSource", publicUrlSource(context));
        return body;
    }

    private static String publicUrlSource(Context context) {
        try {
            return LocalAddresses.primary(context, RuntimePorts.current().server) == null
                    ? "localhost" : "route";
        } catch (Exception error) {
            Log.w(TAG, "install report: cannot detect public url source", error);
            return "unknown";
        }
    }

    private static void post(String path, JSONObject body) {
        final String url = ORIGIN + path;
        final String payload = body.toString();
        REPORTER.execute(() -> send(url, payload));
    }

    /**
     * 单次请求 10 秒总预算：与安装器 post_report 的 curl --max-time 10 对齐。
     * HttpURLConnection 的 connect/read 各 10 秒只是兜底；Future.get 到点会 disconnect，
     * 超时的请求线程是 daemon，不会拖住后续上报，更不会拖住 APP 启动。
     */
    private static void send(String url, String payload) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setDoOutput(true);
            connection.setUseCaches(false);
            connection.setRequestProperty("content-type", "application/json");
            byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);

            final HttpURLConnection request = connection;
            FutureTask<Integer> task = new FutureTask<>(() -> {
                try (OutputStream out = request.getOutputStream()) {
                    out.write(bytes);
                }
                return request.getResponseCode();
            });
            Thread thread = new Thread(task, "bee-install-report-http");
            thread.setDaemon(true);
            thread.start();
            try {
                int status = task.get(TIMEOUT_MS, TimeUnit.MILLISECONDS);
                if (status < 200 || status >= 300) {
                    Log.w(TAG, "install report " + url + " http " + status);
                }
            } catch (TimeoutException error) {
                task.cancel(true);
                Log.w(TAG, "install report " + url + " timeout");
            } catch (ExecutionException error) {
                Log.w(TAG, "install report " + url + " failed", error.getCause());
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            }
        } catch (Exception error) {
            Log.w(TAG, "install report " + url + " failed", error);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** 一次安装尝试的结束句柄；AtomicBoolean 保证成功/失败只发一条。 */
    static final class Attempt {
        private final String serverId;
        private final AtomicBoolean ended = new AtomicBoolean(false);

        private Attempt(String serverId) {
            this.serverId = serverId;
        }

        void success() {
            end("success", null);
        }

        /**
         * 失败上报。message 是 install/end 的 detail：internal.* 放原始错误，server.ready_timeout
         * 放 health 摘要（state=... / state=unreachable）；固定码没有可解释的原因时由调用方传 null。
         */
        void fail(String code, String message) {
            end(code, message);
        }

        private void end(String code, String message) {
            if (!ended.compareAndSet(false, true)) return;
            if (ORIGIN.isEmpty()) return;
            try {
                JSONObject body = new JSONObject();
                body.put("serverId", serverId);
                body.put("code", code);
                if (message != null && !message.isEmpty()) {
                    body.put("message", message.length() > MAX_MESSAGE_LENGTH
                            ? message.substring(0, MAX_MESSAGE_LENGTH) : message);
                }
                post(END_PATH, body);
            } catch (Exception error) {
                Log.w(TAG, "install report: cannot build end body", error);
            }
        }
    }
}

package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.os.IBinder;

import com.beecodeai.app.BuildConfig;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;

/**
 * Server 子进程（{@code :server}）：libbun 跑 Server bundle，只暴露 HTTP。
 *
 * <p>{@code RUNNING} 只表示 HTTP liveness 起来，不要求 Database/Search ready——数据库慢或没起来时
 * 服务端仍然是活的，本机页可以先看到运行中。只有 Server 进程第二次断开才置 failed 并停接入器。
 */
final class ServerRuntime {
    private static final String TAG = "BeeServerRuntime";
    /** health 没响应时的上报值：不在 health 的 6 个状态里，是客户端观测值（与安装器同一口径）。 */
    static final String HEALTH_UNREACHABLE = "state=unreachable";

    interface Events {
        /** Server 进程第二次断开：服务失败，由控制器停接入器。 */
        void onLost(ServerRuntime runtime);
    }

    private final Context context;
    private final Events events;
    private final ManagedProcess process;

    ServerRuntime(Context context, Events events) {
        this.context = context;
        this.events = events;
        this.process = new ManagedProcess(context, "server", new ManagedProcess.Listener() {
            @Override
            public void onConnected(ManagedProcess source, IBinder binder) {
                RuntimeLog.append(context, "server vm connected");
            }

            @Override
            public void onDisconnected(ManagedProcess source) {
                RuntimeLog.append(context, "server vm exited uptime="
                        + Math.max(0, (System.currentTimeMillis() - source.startedAt()) / 1000) + "s");
            }

            @Override
            public void onLost(ManagedProcess source) {
                source.unbind();
                if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) return;
                if (events != null) events.onLost(ServerRuntime.this);
            }
        });
    }

    /** 启动 Server VM（libbun）；日志写入 data/server.log，常驻。 */
    void start(File root, File dataRoot, String bootstrapCode, String serverId,
               FileOutputStream log) throws Exception {
        File secretFile = new File(dataRoot, "server-secret");
        String secret = readOrCreateSecret(secretFile);
        File attachments = new File(dataRoot, "attachments");
        attachments.mkdirs();
        // 44518 之后 Server 跑在 Bun 上（Bun.password、bun build 产物），入口是 dist/bin/index.js。
        Map<String, String> env = RuntimeEnvironment.build(root, dataRoot);
        // PGlite 的 socket 无认证，用户名只是协议字段；单连接由 :database 的 MAX_CONNECTIONS 钉死。
        env.put("BEECODEAI_SERVER_DATABASE_URL",
                "postgresql://postgres@127.0.0.1:" + RuntimePorts.current().database + "/postgres");
        env.put("BEECODEAI_SERVER_DATABASE_POOL_MAX", "1");
        env.put("BEECODEAI_SERVER_HOST", "0.0.0.0");
        env.put("BEECODEAI_SERVER_PORT", String.valueOf(RuntimePorts.current().server));
        env.put("BEECODEAI_SERVER_PUBLIC_URL", publicUrl());
        env.put("BEECODEAI_SERVER_INTERNAL_URL", "http://127.0.0.1:" + RuntimePorts.current().server);
        env.put("BEECODEAI_SERVER_WEB_ROOT", new File(root, "web").getAbsolutePath());
        env.put("BEECODEAI_SERVER_SECRET_KEY", secret);
        env.put("BEECODEAI_SERVER_ATTACHMENT_DIR", attachments.getAbsolutePath());
        env.put("BEECODEAI_SERVER_BOOTSTRAP_CODE", bootstrapCode);
        env.put("BEECODEAI_SERVER_ID", serverId);
        env.put("BEECODEAI_SERVER_ENV", "prod");
        // 部署代号与制品来源：APK 里带的是本 build 的 metadata.json（没有二进制），
        // 安装包/接入器按需从 CDN 拉进 artifacts-cache，缓存要持久化（不是临时目录）。
        env.put("BEECODEAI_SERVER_DEPLOYMENT", BuildConfig.DEPLOYMENT);
        // 与 Docker 镜像保持一致：Server 的 buildId 走统一读取，自动升级用它定位本 build 的制品清单。
        env.put("BEECODEAI_BUILD_ID", BuildConfig.RUNTIME_BUILD_ID);
        env.put("BEECODEAI_SERVER_ARTIFACTS_DIR", new File(root, "server-artifacts").getAbsolutePath());
        env.put("BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR",
                new File(dataRoot, "artifacts-cache").getAbsolutePath());
        // 内置 Meilisearch：始终注入，进程没起来时 Server 自己把搜索标成不可用，不影响主流程。
        env.put("BEECODEAI_SERVER_MEILISEARCH_URL",
                "http://127.0.0.1:" + RuntimePorts.current().search);
        env.put("BEECODEAI_SERVER_MEILISEARCH_API_KEY", secret);
        env.put("BEECODEAI_SERVER_MEILISEARCH_INDEX", "tasks");
        File bun = new File(root, "usr/bin/bun");
        File entry = new File(root, "server/dist/bin/index.js");
        Intent intent = new Intent(context, ServerService.class)
                .putExtra(ServerService.EXTRA_ARGV,
                        new String[]{bun.getAbsolutePath(), "--no-env-file", entry.getAbsolutePath()})
                .putExtra(ServerService.EXTRA_ENVP, RuntimeEnvironment.toArray(env))
                .putExtra(ServerService.EXTRA_LOG, new File(dataRoot, "server.log").getAbsolutePath())
                .putExtra(ServerService.EXTRA_CWD, root.getAbsolutePath())
                .putExtra(ServerService.EXTRA_HOST,
                        new File(root, "usr/lib/libbunhost.so").getAbsolutePath())
                .putExtra(ServerService.EXTRA_LIB, new File(root, "usr/lib/libbun.so").getAbsolutePath());
        process.bind(intent);
        RuntimeLog.write(log, "server started (libbun), server id=" + serverId);
    }

    /** 停掉 Server 进程；停止/备份/销毁都经过这里。 */
    void stop() {
        process.stop();
    }

    boolean isAlive() {
        return process.isAlive();
    }

    boolean isBound() {
        return process.isBound();
    }

    /** 局域网地址写进 PUBLIC_URL，避免笔记本打开页面后跳回手机自己的 127.0.0.1。 */
    String publicUrl() {
        String url = LocalAddresses.primary(context, RuntimePorts.current().server);
        return url == null ? "http://127.0.0.1:" + RuntimePorts.current().server : url;
    }

    /** 等「HTTP 起来了」。只判 200，不判 ready：liveness 不查库，数据库慢也能回答。 */
    boolean waitForHealth(int port, long timeoutMs, RuntimeExec.Cancel cancel) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        long startedAt = System.currentTimeMillis();
        while (System.currentTimeMillis() < deadline) {
            if (cancel != null && cancel.cancelled()) return false;
            // bind 是异步的：刚发出绑定请求时 onServiceConnected 还没回来，isAlive 仍是 false。
            // 只有「绑定也已经消失」才说明进程真的没起来；给 3 秒宽限，慢机不会被误判。
            if (stoppedTooEarly(startedAt)) return false;
            if (livenessStatusCode(port, 2000, 3000) == 200) return true;
            sleep(1000);
        }
        return false;
    }

    /** 绑定已经消失、且过了启动宽限：进程没起来或起后立刻退出。 */
    private boolean stoppedTooEarly(long startedAt) {
        return System.currentTimeMillis() - startedAt > 3_000
                && !process.isAlive() && !process.isBound();
    }

    /**
     * 原生等「机器侧就绪」：500ms 一次、单次读超时 10 秒（服务端数据库预算 5 秒 + 余量）、上限 30 秒。
     * 超时不阻断接入器——接入器照样要起来，界面显示「服务已启动，数据库不可用」；
     * 但安装上报要按失败处理，所以把最后一次 health 响应带回去说明「为什么没就绪」。
     */
    String waitForReady(int port, long timeoutMs, RuntimeExec.Cancel cancel) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        long startedAt = System.currentTimeMillis();
        String last = null;
        while (System.currentTimeMillis() < deadline) {
            if (cancel != null && cancel.cancelled()) return last;
            if (!process.isAlive() && !process.isBound()
                    && System.currentTimeMillis() - startedAt > 3_000) return last;
            String body = readHealthBody(port, "{}", 2000, 10_000);
            if (body != null) last = body;
            if (isReady(body)) return body;
            sleep(500);
        }
        return last;
    }

    /** ready 是 health 的派生值；只认真正的 true。 */
    static boolean isReady(String body) {
        return body != null && body.contains("\"ready\":true");
    }

    /**
     * health 的「为什么没就绪」：只取 state/error，整份 body 里的延迟、search、gitea 对站点是噪声，
     * 也不上传 serverId / buildId。拿不到有效响应写 state=unreachable——它和 database_unavailable
     * 回答的是不同问题。旧 Server 没有 state 字段：返回 null，固定码本身仍然成立。
     */
    static String healthSummary(String body) {
        if (body == null || body.isEmpty()) return HEALTH_UNREACHABLE;
        try {
            JSONObject health = new JSONObject(body);
            Object state = health.opt("state");
            if (!(state instanceof String) || ((String) state).isEmpty()) return null;
            Object error = health.opt("error");
            return error instanceof String && !((String) error).isEmpty()
                    ? "state=" + state + " error=" + error
                    : "state=" + state;
        } catch (Exception ignored) {
            return HEALTH_UNREACHABLE;
        }
    }

    /** 读已有服务的 serverId；拿不到返回 null，不能把「有响应」当成「自己的服务」。 */
    String probeServerId(int port) {
        // 只读身份：liveness 不查库，1.5 秒足够；读得到 serverId 才说明是本产品的服务。
        HttpURLConnection connection = null;
        try {
            connection = openLiveness(port, 1500, 1500);
            if (connection.getResponseCode() != 200) return null;
            JSONObject json = new JSONObject(readBody(connection));
            String id = json.optString("serverId", "");
            return id.isEmpty() ? null : id;
        } catch (Exception error) {
            android.util.Log.w(TAG, "probe existing server failed", error);
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private int livenessStatusCode(int port, int connectTimeoutMs, int readTimeoutMs) {
        HttpURLConnection connection = null;
        try {
            connection = openLiveness(port, connectTimeoutMs, readTimeoutMs);
            return connection.getResponseCode();
        } catch (Exception error) {
            return -1;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private String readHealthBody(int port, String payload, int connectTimeoutMs, int readTimeoutMs) {
        HttpURLConnection connection = null;
        try {
            connection = openHealth(port, payload, connectTimeoutMs, readTimeoutMs);
            if (connection.getResponseCode() != 200) return null;
            return readBody(connection);
        } catch (Exception error) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** liveness 的 GET 请求：只读进程身份，不带 body。 */
    private static HttpURLConnection openLiveness(int port, int connectTimeoutMs, int readTimeoutMs)
            throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(
                "http://127.0.0.1:" + port + "/api/server/liveness").openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(connectTimeoutMs);
        connection.setReadTimeout(readTimeoutMs);
        return connection;
    }

    /** 完整 health 的 POST 请求（读 ready / initialized 用），body 发空对象即可。 */
    private static HttpURLConnection openHealth(int port, String payload, int connectTimeoutMs,
                                                int readTimeoutMs) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(
                "http://127.0.0.1:" + port + "/api/server/health").openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(connectTimeoutMs);
        connection.setReadTimeout(readTimeoutMs);
        connection.setDoOutput(true);
        connection.setRequestProperty("content-type", "application/json");
        try (OutputStream out = connection.getOutputStream()) {
            out.write(payload.getBytes(StandardCharsets.UTF_8));
        }
        return connection;
    }

    private static String readBody(HttpURLConnection connection) throws Exception {
        StringBuilder body = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                body.append(line);
                if (body.length() > 64 * 1024) break;
            }
        }
        return body.toString();
    }

    private static String readOrCreateSecret(File file) throws Exception {
        if (file.isFile()) {
            String existing = new String(java.nio.file.Files.readAllBytes(file.toPath()),
                    StandardCharsets.UTF_8).trim();
            if (existing.length() >= 32) return existing;
        }
        byte[] bytes = new byte[32];
        new java.security.SecureRandom().nextBytes(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : bytes) hex.append(String.format(Locale.US, "%02x", b));
        java.nio.file.Files.write(file.toPath(), hex.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return hex.toString();
    }

    private static void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }
}

package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import com.beecodeai.vision.StreamServer;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

import org.json.JSONObject;

/**
 * 环境里唯一可见的控制端口（App 主进程）：screen 和 browser 命令都打到这里。
 *
 * <p>发现文件 ~/.beecodeai/local-control.json（controlPort / controlToken）。一个端口、一个 token；
 * 页面不走这里（页面走 Capacitor RPC）。
 */
public final class LocalControlServer {
    private static final String TAG = "LocalControlServer";

    private final Context context;
    private final ScreenController screen;
    private final BrowserCoordinator browser;
    private final ScriptRuntime script;
    private final String token = StreamServer.randomToken();
    private ServerSocket server;

    public LocalControlServer(Context context, ScreenController screen, BrowserCoordinator browser,
                              ScriptRuntime script) {
        this.context = context;
        this.screen = screen;
        this.browser = browser;
        this.script = script;
    }

    public void start() {
        Thread thread = new Thread(this::serve, "local-control");
        thread.setDaemon(true);
        thread.start();
    }

    private void serve() {
        try {
            server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            writeDiscovery(server.getLocalPort());
            Log.i(TAG, "local control listening on " + server.getLocalPort());
            while (!server.isClosed()) {
                Socket socket = server.accept();
                new Thread(() -> handle(socket)).start();
            }
        } catch (Throwable error) {
            Log.e(TAG, "local control server failed", error);
        }
    }

    private void writeDiscovery(int port) throws Exception {
        File dir = new File(new File(context.getFilesDir(), "data/home"), ".beecodeai");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IllegalStateException("cannot create " + dir);
        File file = new File(dir, "local-control.json");
        String json = "{\"controlPort\":" + port + ",\"controlToken\":\"" + token + "\"}\n";
        java.nio.file.Files.write(file.toPath(), json.getBytes(StandardCharsets.UTF_8));
    }

    /** 服务停止：关掉 accept 线程、删发现文件，别让环境里的 CLI 还能连到旧端口。 */
    public void stop() {
        try {
            if (server != null) server.close();
        } catch (Throwable error) {
            Log.w(TAG, "close local control failed", error);
        }
        File file = new File(new File(new File(context.getFilesDir(), "data/home"), ".beecodeai"), "local-control.json");
        if (file.isFile() && !file.delete()) Log.w(TAG, "cannot delete " + file);
    }

    private void handle(Socket socket) {
        try (Socket client = socket) {
            InputStream in = client.getInputStream();
            byte[] buffer = new byte[8192];
            int read = in.read(buffer);
            String request = read > 0 ? new String(buffer, 0, read, StandardCharsets.UTF_8) : "";
            String[] parts = request.split(" ");
            String method = parts.length > 0 ? parts[0] : "GET";
            String path = parts.length > 1 ? parts[1] : "/";
            String query = "";
            int mark = path.indexOf('?');
            if (mark >= 0) {
                query = path.substring(mark + 1);
                path = path.substring(0, mark);
            }
            if (!authorized(request, query)) {
                StreamServer.respondJson(client, "401 Unauthorized",
                        "{\"code\":\"AuthenticationRequired\",\"message\":\"controlToken 不匹配\"}");
                return;
            }
            String body = StreamServer.readBody(in, request, buffer);
            route(client, method, path, query, body);
        } catch (Throwable error) {
            Log.w(TAG, "request failed", error);
        }
    }

    private void route(Socket socket, String method, String path, String query, String body) throws Exception {
        if (path.startsWith("/api/screen/")) {
            routeScreen(socket, method, path, query, body);
            return;
        }
        if (path.startsWith("/api/script/")) {
            routeScript(socket, method, path, body);
            return;
        }
        if (path.startsWith("/api/browser/")) {
            try {
                String response = browser.forward(method, path, body);
                StreamServer.respondJson(socket, "200 OK", response);
            } catch (ScreenController.ScreenException error) {
                StreamServer.respondJson(socket, "400 Bad Request",
                        "{\"code\":\"" + error.code + "\",\"message\":\"" + escape(error.getMessage()) + "\"}");
            }
            return;
        }
        StreamServer.respondJson(socket, "404 Not Found",
                "{\"code\":\"InvalidParams\",\"message\":\"unknown path\"}");
    }

    private void routeScript(Socket socket, String method, String path, String body) throws Exception {
        if (!"/api/script/run".equals(path) || !"POST".equalsIgnoreCase(method)) {
            StreamServer.respondJson(socket, "404 Not Found",
                    "{\"code\":\"InvalidParams\",\"message\":\"unknown script path\"}");
            return;
        }
        try {
            JSONObject request = new JSONObject(body == null || body.isEmpty() ? "{}" : body);
            String code = request.optString("code", null);
            String cwd = request.optString("cwd", "");
            long timeoutMs = request.optLong("timeoutMs", 0L);
            if (code == null || code.isEmpty()) {
                StreamServer.respondJson(socket, "400 Bad Request",
                        "{\"code\":\"InvalidParams\",\"message\":\"code 不能为空\"}");
                return;
            }
            JSONObject result = script.run(code, cwd, timeoutMs);
            StreamServer.respondJson(socket, "200 OK", result.toString());
        } catch (ScriptRuntime.ScriptException error) {
            String status = error.status == 501 ? "501 Not Implemented"
                    : error.status == 503 ? "503 Service Unavailable" : "400 Bad Request";
            StreamServer.respondJson(socket, status,
                    "{\"code\":\"" + escape(error.code) + "\",\"message\":\""
                            + escape(error.getMessage()) + "\"}");
        } catch (Exception error) {
            Log.w(TAG, "script request failed", error);
            StreamServer.respondJson(socket, "500 Internal Server Error",
                    "{\"code\":\"ScriptUnavailable\",\"message\":\"脚本引擎不可用\"}");
        }
    }

    private void routeScreen(Socket socket, String method, String path, String query, String body) throws Exception {
        try {
            if (path.startsWith("/api/screen/acquire")) {
                String who = json(body, "holder");
                long timeout = longField(body, "timeoutMs");
                boolean force = body != null && body.contains("\"force\":true");
                int displayId = screen.acquire(who, timeout, force);
                StreamServer.respondJson(socket, "200 OK",
                        "{\"displayId\":" + displayId + ",\"width\":" + screen.width()
                                + ",\"height\":" + screen.height() + ",\"holder\":\"" + screen.holder()
                                + "\",\"expiresAt\":" + screen.expiresAt() + "}");
                return;
            }
            if (path.startsWith("/api/screen/release")) {
                boolean released = screen.release(json(body, "holder"));
                StreamServer.respondJson(socket, "200 OK",
                        "{\"released\":" + released + ",\"holder\":" + quote(screen.holder())
                                + ",\"expiresAt\":" + screen.expiresAt() + "}");
                return;
            }
            if (path.startsWith("/api/screen/close")) {
                screen.close(json(body, "holder"));
                StreamServer.respondJson(socket, "200 OK", "{\"closed\":true}");
                return;
            }
            if (path.startsWith("/api/screen/display-id")) {
                String displayId = screen.isOpen() ? String.valueOf(screen.displayId()) : "null";
                StreamServer.respondJson(socket, "200 OK",
                        "{\"displayId\":" + displayId + ",\"holder\":" + quote(screen.holder())
                                + ",\"workDir\":\"" + screen.workDir() + "\"}");
                return;
            }
            if (path.startsWith("/api/screen/frame")) {
                if (!screen.isOpen()) {
                    StreamServer.respondJson(socket, "409 Conflict",
                            "{\"code\":\"ScreenNotOpen\",\"message\":\"虚拟屏幕没有打开，先运行 screen acquire\"}");
                    return;
                }
                byte[] png = screen.frame(StreamServer.param(query, "holder"));
                if (png == null) {
                    StreamServer.respondJson(socket, "503 Service Unavailable",
                            "{\"code\":\"ScreenStartFailed\",\"message\":\"取不到画面\"}");
                } else {
                    StreamServer.respondBytes(socket, "200 OK", "image/png", png);
                }
                return;
            }
            StreamServer.respondJson(socket, "404 Not Found",
                    "{\"code\":\"InvalidParams\",\"message\":\"unknown screen path\"}");
        } catch (ScreenController.ScreenException error) {
            StreamServer.respondJson(socket, "400 Bad Request",
                    "{\"code\":\"" + error.code + "\",\"message\":\"" + escape(error.getMessage()) + "\"}");
        }
    }

    private boolean authorized(String request, String query) {
        String provided = StreamServer.param(query, "token");
        if (provided.isEmpty()) {
            int header = request.indexOf("Authorization: Bearer ");
            if (header >= 0) provided = request.substring(header + 22).split("\r?\n")[0].trim();
        }
        return token.equals(provided);
    }

    private static String quote(String value) {
        return value == null ? "null" : "\"" + escape(value) + "\"";
    }

    private static String escape(String value) {
        return value == null ? "" : value.replace("\\", "\\\\").replace("\"", "\\\"");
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

    private static long longField(String body, String key) {
        String value = json(body, key);
        if (value == null) return 0;
        try {
            return Long.parseLong(value);
        } catch (Throwable ignored) {
            return 0;
        }
    }
}

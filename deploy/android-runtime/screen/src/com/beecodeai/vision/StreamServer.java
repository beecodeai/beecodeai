package com.beecodeai.vision;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * 极简本机 HTTP 服务 + fMP4 分片广播。
 *
 * <p>虚拟屏幕服务和隐藏浏览器各起一个实例：同一个协议，两条流。
 * /stream 走 chunked；新客户端接入时先补发 init 和最近一个分片，再接实时帧。
 */
public final class StreamServer {
    private static final int MAX_BACKLOG_BYTES = 8 * 1024 * 1024;

    /** 每条请求的路由：自己解析 path，用本类的 respond 系列回包。 */
    public interface Router {
        void route(Socket socket, String method, String path, String query, String request, InputStream in)
                throws Exception;
    }

    private final Router router;
    private final List<Client> clients = new ArrayList<>();
    private ServerSocket server;
    private String token = "";
    private volatile String ticket;
    private volatile Runnable onStreamClosed;
    private byte[] init;
    private byte[] lastFragment;

    public StreamServer(Router router) {
        this.router = router;
    }

    public int start(int port, String token) throws IOException {
        this.token = token;
        server = new ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"));
        Thread thread = new Thread(() -> {
            while (!server.isClosed()) {
                try {
                    Socket socket = server.accept();
                    new Thread(() -> dispatch(socket)).start();
                } catch (Throwable ignored) {
                    return;
                }
            }
        }, "stream-http");
        thread.setDaemon(true);
        thread.start();
        return server.getLocalPort();
    }

    public void setToken(String token) {
        this.token = token;
    }

    public void setTicket(String ticket) {
        this.ticket = ticket;
    }

    public void setOnStreamClosed(Runnable callback) {
        this.onStreamClosed = callback;
    }

    private void dispatch(Socket socket) {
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
            router.route(client, method, path, query, request, in);
        } catch (Throwable error) {
            System.out.println("STREAM_HTTP_ERROR=" + error);
        }
    }

    public boolean authorized(String request, String query) {
        String provided = param(query, "token");
        if (provided.isEmpty()) {
            int header = request.indexOf("Authorization: Bearer ");
            if (header >= 0) provided = request.substring(header + 22).split("\r?\n")[0].trim();
        }
        return token == null || token.isEmpty() || token.equals(provided);
    }

    /** 校验票据后持续推 fMP4；断开时回调 onStreamClosed（服务自己收尾）。 */
    public void serveStream(Socket socket, String query) throws IOException {
        String wanted = param(query, "ticket");
        String current = ticket;
        if (current == null || !current.equals(wanted)) {
            respondJson(socket, "403 Forbidden", "{\"code\":\"InvalidParams\",\"message\":\"bad ticket\"}");
            return;
        }
        OutputStream out = socket.getOutputStream();
        // 页面用 fetch + MSE 播 fMP4，跨源（localhost → 127.0.0.1）需要 CORS。
        out.write(("HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nTransfer-Encoding: chunked\r\n"
                + "Access-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.UTF_8));
        Client client = new Client(out);
        synchronized (this) {
            if (init != null) client.offer(init);
            if (lastFragment != null) client.offer(lastFragment);
            clients.add(client);
        }
        try {
            while (!client.closed) {
                byte[] data = client.take();
                if (data == null) break;
                out.write((Integer.toHexString(data.length) + "\r\n").getBytes(StandardCharsets.UTF_8));
                out.write(data);
                out.write("\r\n".getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
        } catch (Throwable ignored) {
            // 客户端断开
        } finally {
            synchronized (this) {
                clients.remove(client);
                boolean last = clients.isEmpty();
                if (last) {
                    init = null;
                    lastFragment = null;
                }
                client.close();
                if (last) {
                    ticket = null;
                    Runnable callback = onStreamClosed;
                    if (callback != null) callback.run();
                }
            }
        }
    }

    public synchronized void publishInit(byte[] bytes) {
        this.init = bytes;
        // 已经接入的客户端也要拿到 init（否则只有分片、没有 moov）。
        for (Client client : new ArrayList<>(clients)) {
            if (!client.offer(bytes)) {
                client.close();
                clients.remove(client);
            }
        }
    }

    public synchronized void publishFragment(byte[] fragment) {
        lastFragment = fragment;
        for (Client client : new ArrayList<>(clients)) {
            if (!client.offer(fragment)) {
                client.close();
                clients.remove(client);
            }
        }
    }

    public synchronized void closeClients() {
        for (Client client : new ArrayList<>(clients)) client.close();
        clients.clear();
        init = null;
        lastFragment = null;
        ticket = null;
    }

    public static String randomToken() {
        byte[] bytes = new byte[16];
        new SecureRandom().nextBytes(bytes);
        StringBuilder builder = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) builder.append(String.format("%02x", value));
        return builder.toString();
    }

    public static String readBody(InputStream in, String request, byte[] buffer) throws IOException {
        int headerEnd = request.indexOf("\r\n\r\n");
        String head = headerEnd >= 0 ? request.substring(0, headerEnd) : request;
        String body = headerEnd >= 0 ? request.substring(headerEnd + 4) : "";
        int length = 0;
        for (String line : head.split("\r\n")) {
            if (line.toLowerCase().startsWith("content-length:")) {
                length = Integer.parseInt(line.substring(15).trim());
            }
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(body.getBytes(StandardCharsets.UTF_8));
        while (out.size() < length) {
            int read = in.read(buffer);
            if (read <= 0) break;
            out.write(buffer, 0, read);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    public static String param(String query, String key) {
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0 && key.equals(pair.substring(0, eq))) return pair.substring(eq + 1);
        }
        return "";
    }

    public static int intField(String json, String key) {
        String needle = "\"" + key + "\":";
        int index = json.indexOf(needle);
        if (index < 0) return 0;
        int start = index + needle.length();
        int end = start;
        while (end < json.length() && (Character.isDigit(json.charAt(end)) || json.charAt(end) == '-')) end++;
        try {
            return Integer.parseInt(json.substring(start, end));
        } catch (Throwable ignored) {
            return 0;
        }
    }

    public static void respondJson(Socket socket, String status, String body) throws IOException {
        respondBytes(socket, status, "application/json", body.getBytes(StandardCharsets.UTF_8));
    }

    public static void respondBytes(Socket socket, String status, String type, byte[] body) throws IOException {
        OutputStream out = socket.getOutputStream();
        out.write(("HTTP/1.1 " + status + "\r\nContent-Type: " + type + "\r\nContent-Length: " + body.length
                + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private static final class Client {
        private final OutputStream out;
        private final ArrayDeque<byte[]> queue = new ArrayDeque<>();
        private long queued;
        private volatile boolean closed;

        Client(OutputStream out) {
            this.out = out;
        }

        synchronized boolean offer(byte[] data) {
            if (closed) return false;
            if (queued + data.length > MAX_BACKLOG_BYTES) return false;
            queue.add(data);
            queued += data.length;
            notifyAll();
            return true;
        }

        synchronized byte[] take() {
            while (queue.isEmpty() && !closed) {
                try {
                    wait(2000);
                } catch (InterruptedException ignored) {
                }
            }
            byte[] data = queue.poll();
            if (data != null) queued -= data.length;
            return data;
        }

        void close() {
            closed = true;
            synchronized (this) {
                notifyAll();
            }
        }
    }
}

package com.beecodeai.app.server;

import android.app.Presentation;
import android.app.Service;
import android.content.Context;
import android.graphics.Point;
import android.hardware.display.VirtualDisplay;
import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.util.Log;
import android.view.Surface;
import android.view.WindowManager;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.net.InetAddress;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import java.security.MessageDigest;

/**
 * 本机回环端口 → WebView devtools 抽象 socket 的裸 TCP 透传。状态与锁仍在 AgentBrowserService
 * （本类持 owner 引用），拆分前后同一把 stateLock、同一个 manager 线程。
 *
 * <p>只读 token：从首个 HTTP 请求的 query 或 Authorization 头里取出并校验，
 * 之后字节原样转发（不剥 query、不改写响应、不实现任何 CDP 方法）。
 */
final class BrowserCdpBridge {
        private final AgentBrowserService owner;
        private final ServerSocket server;
        private final ExecutorService workers = Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "bee-browser-cdp");
            thread.setDaemon(true);
            return thread;
        });
        private final AtomicBoolean closed = new AtomicBoolean(false);

        BrowserCdpBridge(AgentBrowserService owner) throws IOException {
            this.owner = owner;
            this.server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        }

        int port() {
            return server.getLocalPort();
        }

        void start() {
            Thread thread = new Thread(() -> {
                while (!closed.get()) {
                    try {
                        Socket client = server.accept();
                        workers.execute(() -> pipe(client));
                    } catch (IOException error) {
                        if (closed.get()) break;
                        Log.w(AgentBrowserService.TAG, "cdp accept failed", error);
                        if (!owner.instance.pauseQuietly(AgentBrowserService.ACCEPT_BACKOFF_MS)) break;
                    }
                }
            }, "bee-browser-cdp-accept");
            thread.setDaemon(true);
            thread.start();
        }

        void close() {
            if (!closed.compareAndSet(false, true)) return;
            try {
                server.close();
            } catch (IOException ignored) {
            }
            workers.shutdownNow();
        }

        void pipe(Socket client) {
            LocalSocket local = new LocalSocket();
            try (Socket socket = client) {
                socket.setSoTimeout(10_000);
                byte[] header = BrowserControlProtocol.readHeader(socket.getInputStream());
                if (header == null) return;
                String requestLine = BrowserControlProtocol.firstLine(header);
                String token = BrowserControlProtocol.queryParam(requestLine, "token");
                if (token == null) token = BrowserControlProtocol.bearer(header);
                String expected;
                String socketName;
                synchronized (owner.stateLock) {
                    expected = owner.instanceToken;
                    socketName = owner.devtoolsSocket;
                }
                if (expected == null || socketName == null || token == null
                        || !MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8),
                        expected.getBytes(StandardCharsets.UTF_8))) {
                    BrowserControlProtocol.writeHttp(socket.getOutputStream(), 401, "{\"code\":\"AuthenticationRequired\",\"message\":\"instance token 不匹配\"}");
                    return;
                }
                owner.touchTraffic();
                local.connect(new LocalSocketAddress(socketName, LocalSocketAddress.Namespace.ABSTRACT));
                OutputStream localOut = local.getOutputStream();
                localOut.write(header);
                localOut.flush();
                socket.setSoTimeout(0);
                local.setSoTimeout(0);
                Thread up = new Thread(() -> copy(socket, local), "bee-browser-cdp-up");
                Thread down = new Thread(() -> copy(local, socket), "bee-browser-cdp-down");
                up.setDaemon(true);
                down.setDaemon(true);
                up.start();
                down.start();
                up.join();
                down.join();
            } catch (Throwable error) {
                if (!closed.get()) Log.w(AgentBrowserService.TAG, "cdp pipe failed", error);
            } finally {
                try {
                    local.close();
                } catch (IOException ignored) {
                }
            }
        }

        void copy(java.io.Closeable from, java.io.Closeable to) {
            byte[] buffer = new byte[16 * 1024];
            try {
                InputStream in = from instanceof Socket
                        ? ((Socket) from).getInputStream()
                        : ((LocalSocket) from).getInputStream();
                OutputStream out = to instanceof Socket
                        ? ((Socket) to).getOutputStream()
                        : ((LocalSocket) to).getOutputStream();
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    out.flush();
                    owner.touchTraffic();
                }
            } catch (IOException ignored) {
            } finally {
                closeQuietly(from);
                closeQuietly(to);
            }
        }

        private static void closeQuietly(java.io.Closeable closeable) {
            try {
                closeable.close();
            } catch (IOException ignored) {
            }
        }
}

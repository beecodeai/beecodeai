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
import android.os.SystemClock;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import android.util.Log;
import java.security.MessageDigest;
import com.beecodeai.vision.StreamServer;

/**
 * 浏览器 控制面服务端 的实现。状态与锁仍在 AgentBrowserService（本类持 owner 引用），
 * 拆分前后同一把 stateLock、同一个 manager 线程。
 */
final class BrowserControlServer {
    private final AgentBrowserService owner;

    private final ServerSocket server;
    private final ExecutorService workers = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "bee-browser-control");
        thread.setDaemon(true);
        return thread;
    });

    BrowserControlServer(AgentBrowserService owner) throws IOException {
        this.owner = owner;
        server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
    }

    void start() throws IOException {
        BrowserInternalFile.writeInternalFile(owner, server.getLocalPort(), owner.controlToken);
        Thread thread = new Thread(() -> {
            while (!server.isClosed()) {
                try {
                    Socket client = server.accept();
                    workers.execute(() -> handleClient(client));
                } catch (IOException error) {
                    // 描述符耗尽时 accept 会立刻抛错：不退避就会 100% 占一个核刷日志。
                    if (server.isClosed()) break;
                    Log.w(AgentBrowserService.TAG, "control accept failed", error);
                    if (!owner.instance.pauseQuietly(AgentBrowserService.ACCEPT_BACKOFF_MS)) break;
                }
            }
        }, "bee-browser-control-accept");
        thread.setDaemon(true);
        thread.start();
    }

    void close() {
        try {
            server.close();
        } catch (IOException ignored) {
        }
    }

    /** 控制端口：页面 video 直连同端口的 /api/browser/stream，App 不代理画面。 */
    int port() {
        return server.getLocalPort();
    }

    void handleClient(Socket client) {
        try (Socket socket = client) {
            socket.setSoTimeout(10_000);
            BrowserControlProtocol.Request request = BrowserControlProtocol.Request.read(socket.getInputStream(), AgentBrowserService.MAX_BODY_BYTES);
            if (request == null) {
                BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("InvalidParams", "无法解析请求"));
                return;
            }
            // 画面流只认查看器票据、不验 owner.controlToken：页面里的 <video> 发不出 Authorization 头。
            if ("/api/browser/stream".equals(request.path)) {
                handleStream(socket, request);
                return;
            }
            String provided = request.bearerToken();
            if (provided == null || provided.isEmpty()) {
                BrowserControlProtocol.respond(socket, 401, BrowserControlProtocol.errorBody("AuthenticationRequired", "缺少 controlToken"));
                return;
            }
            if (!MessageDigest.isEqual(provided.getBytes(StandardCharsets.UTF_8),
                    owner.controlToken.getBytes(StandardCharsets.UTF_8))) {
                BrowserControlProtocol.respond(socket, 401, BrowserControlProtocol.errorBody("AuthenticationRequired", "controlToken 不匹配"));
                return;
            }
            // 状态在 owner.manager 队列外读 volatile：建 WebView 要 15 秒，排队读状态会让页面超时白屏。
            if ("/api/browser/status".equals(request.path)) {
                handleStatus(socket, request);
                return;
            }
            // 实例没就绪就别排队：排在 15 秒的建 WebView 后面，只会让页面的 2 秒 RPC 超时白屏。
            if ("/api/browser/viewer/on".equals(request.path)) {
                if (!AgentBrowserService.STATE_RUNNING.equals(owner.browserState)) {
                    BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("BrowserUnavailable", "浏览器实例没有就绪"));
                    return;
                }
                // 和 dispatch 一样先把空闲计时刷新掉：否则排在队列里的空闲关闭可能先把实例关掉，
                // 这个请求就会在实例刚好被关的瞬间失败。
                owner.markTraffic();
            }
            JSONObject result;
            try {
                result = owner.manager.submit(() -> owner.commands.dispatch(request)).get(30, TimeUnit.SECONDS);
            } catch (java.util.concurrent.ExecutionException error) {
                Throwable cause = error.getCause();
                if (cause instanceof BrowserControlProtocol.ApiException) {
                    BrowserControlProtocol.ApiException api = (BrowserControlProtocol.ApiException) cause;
                    BrowserControlProtocol.respond(socket, api.status, api.body());
                    return;
                }
                BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("BrowserUnavailable", "控制面处理失败：" + BrowserControlProtocol.describe(cause)));
                return;
            } catch (Exception error) {
                // 超时也走这里：owner.manager 队列被慢请求占住时给稳定文案，不把 null 抛给调用方。
                BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("BrowserUnavailable", "控制面处理超时或失败：" + BrowserControlProtocol.describe(error)));
                return;
            }
            BrowserControlProtocol.respond(socket, 200, result.toString());
        } catch (Throwable error) {
            Log.w(AgentBrowserService.TAG, "control request failed", error);
        }
    }

    /**
     * 实时画面：校验只读票据后把 socket 交给 {@link StreamServer} 推 fMP4（chunked）。
     *
     * <p>票据只对这条流有效，断开即作废；断开时的收尾由 {@link #onViewerStreamClosed} 做，
     * 不依赖页面调 viewer/off（页面崩溃调不到）。
     */
    void handleStream(Socket socket, BrowserControlProtocol.Request request) throws IOException {
        if (!"GET".equals(request.method)) {
            BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("InvalidParams", "只支持 GET"));
            return;
        }
        if (!owner.supported) {
            BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("BrowserUnsupported", "当前系统版本不支持隐藏浏览器（需要 Android 9+）"));
            return;
        }
        String provided = StreamServer.param(request.query, "ticket");
        String expected = owner.viewerTicket;
        if (expected == null || !MessageDigest.isEqual(provided.getBytes(StandardCharsets.UTF_8),
                expected.getBytes(StandardCharsets.UTF_8))) {
            BrowserControlProtocol.respond(socket, 403, BrowserControlProtocol.errorBody("InvalidParams", "查看器票据无效或已失效"));
            return;
        }
        // serveStream 自己再校验一次票据，并在最后一个客户端断开时清缓存、回调 onViewerStreamClosed。
        owner.streamServer.serveStream(socket, request.query);
    }

    /**
     * 实例状态：只读 volatile，不进 manager 队列——正在建 WebView 时也要秒回 starting。
     *
     * <p>状态读不刷新空闲计时：页面开着但没人操作，实例仍然该按 5 分钟空闲关闭。
     */
    void handleStatus(Socket socket, BrowserControlProtocol.Request request) throws IOException {
        if (!"GET".equals(request.method)) {
            BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("InvalidParams", "只支持 GET"));
            return;
        }
        if (!owner.supported) {
            BrowserControlProtocol.respond(socket, 400, BrowserControlProtocol.errorBody("BrowserUnsupported", "当前系统版本不支持隐藏浏览器（需要 Android 9+）"));
            return;
        }
        JSONObject result = new JSONObject();
        try {
            result.put("state", owner.browserState);
        } catch (org.json.JSONException ignored) {
        }
        BrowserControlProtocol.respond(socket, 200, result.toString());
    }
}

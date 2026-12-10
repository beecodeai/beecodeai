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
import android.hardware.display.DisplayManager;
import android.os.SystemClock;
import android.net.LocalSocket;
import android.view.ViewGroup;
import android.view.View;
import java.security.MessageDigest;
import android.net.LocalSocketAddress;
import android.graphics.PixelFormat;
import android.webkit.WebSettings;
import android.view.Display;
import android.graphics.Color;
import android.webkit.WebViewClient;
import android.os.Looper;
import android.webkit.RenderProcessGoneDetail;
import java.util.concurrent.FutureTask;

/**
 * 浏览器 WebView 实例 的实现。状态与锁仍在 AgentBrowserService（本类持 owner 引用），
 * 拆分前后同一把 stateLock、同一个 manager 线程。
 */
final class BrowserInstance {
    private final AgentBrowserService owner;

    BrowserInstance(AgentBrowserService owner) {
        this.owner = owner;
    }

    boolean instanceUsable() {
        String socket;
        synchronized (owner.stateLock) {
            if (owner.webView == null || owner.bridge == null || owner.instanceToken == null || owner.instanceDead) return false;
            socket = owner.devtoolsSocket;
        }
        if (socket == null) return false;
        // 连续两次都应答不了才判失效：单次超时可能只是系统正忙，不该据此毁掉正常页面。
        return devtoolsAlive(socket) || (pauseQuietly(AgentBrowserService.PROBE_RETRY_MS) && devtoolsAlive(socket));
    }

    boolean pauseQuietly(long millis) {
        try {
            Thread.sleep(millis);
            return true;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    boolean devtoolsAlive(String socketName) {
        if (socketName == null) return false;
        LocalSocket socket = new LocalSocket();
        try {
            socket.connect(new LocalSocketAddress(socketName, LocalSocketAddress.Namespace.ABSTRACT));
            socket.setSoTimeout((int) AgentBrowserService.PROBE_TIMEOUT_MS);
            OutputStream out = socket.getOutputStream();
            // devtools 的 http_server 只认 HTTP/1.1（收到 1.0 直接报错断开），探活必须同版本。
            out.write(("GET /json/version HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
                    .getBytes(StandardCharsets.UTF_8));
            out.flush();
            InputStream in = socket.getInputStream();
            byte[] buffer = new byte[64];
            return in.read(buffer) > 0;
        } catch (Throwable error) {
            return false;
        } finally {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    void createInstance(BrowserViewport target) throws BrowserControlProtocol.ApiException {
        // 建新实例前必须先停查看器：旧虚拟屏/ImageReader 马上要被销毁，编码器不能还挂在上面。
        owner.viewer.stopViewer();
        // 上一次销毁可能因为主线程卡住没做成、引用还占着：先重试，成功前不建新的，
        // 否则 buildInstance 会直接覆盖引用，把那一整代 WebView / 虚拟屏漏掉。
        if (!destroyWidgetsQuietly()) {
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "上一个浏览器实例还没释放完，稍后再试", null);
        }
        owner.browserState = AgentBrowserService.STATE_STARTING;
        // 先定视口：buildInstance 和编码器都读它。
        owner.viewport = target;
        try {
            callOnMain(() -> {
                buildInstance();
                return null;
            }, AgentBrowserService.BUILD_TIMEOUT_MS);
        } catch (Exception error) {
            owner.instance.closeInstance();
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "创建隐藏浏览器失败：" + BrowserControlProtocol.describe(error), null);
        }
        // WebView 创建后 devtools 抽象 socket 需要一点时间才出现；这里同步等它能应答，
        // 拿不到就不给客户端一个连不上的 URL。
        String socket = discoverDevtoolsSocket(3_000L);
        if (socket == null || !devtoolsAlive(socket)) {
            owner.instance.closeInstance();
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "WebView 调试通道没有就绪", null);
        }
        BrowserCdpBridge created = null;
        try {
            created = new BrowserCdpBridge(owner);
            created.start();
        } catch (IOException error) {
            if (created != null) created.close();
            owner.instance.closeInstance();
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "CDP 桥启动失败", null);
        }
        // 桥和 token 都建好了才登记为可用：登记早于这一步会让失败的实例看起来还活着，
        // 之后每次取用都只能撞 500，直到空闲关闭。
        synchronized (owner.stateLock) {
            owner.devtoolsSocket = socket;
            owner.bridge = created;
            owner.instanceToken = owner.randomToken(32);
            owner.instanceDead = false;
            clearHolderLocked();
            owner.lastTrafficAt = SystemClock.elapsedRealtime();
            // 桥和 token 都登记好了才算就绪：登记早于这一步会让失败的实例看起来还活着。
            owner.browserState = AgentBrowserService.STATE_RUNNING;
        }
    }

    void buildInstance() {
        WebSettings settings;
        DisplayManager manager = (DisplayManager) owner.getSystemService(Context.DISPLAY_SERVICE);
        BrowserViewport current = owner.viewport;
        if (current == null) throw new IllegalStateException("视口没有定就建实例");
        owner.imageReader = ImageReader.newInstance(current.physicalWidth(), current.physicalHeight(), PixelFormat.RGBA_8888, 2);
        owner.virtualDisplay = ((android.hardware.display.DisplayManager) owner.getSystemService(android.content.Context.DISPLAY_SERVICE)).createVirtualDisplay("agent-browser", current.physicalWidth(), current.physicalHeight(),
                AgentBrowserService.VIEWPORT_DPI, owner.imageReader.getSurface(), DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY);
        Context displayContext = owner.createDisplayContext(owner.virtualDisplay.getDisplay());
        owner.presentation = new Presentation(displayContext, owner.virtualDisplay.getDisplay());
        owner.webView = new WebView(displayContext);
        settings = owner.webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        owner.webView.setBackgroundColor(Color.WHITE);
        // 隐藏浏览器不落盘、不弹系统下载：页面触发的下载一律丢弃（SKILL 和文档都这么承诺）。
        owner.webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                Log.i(AgentBrowserService.TAG, "download ignored: " + mimeType));
        owner.webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                Log.w(AgentBrowserService.TAG, "renderer gone, didCrash=" + (detail != null && detail.didCrash()));
                owner.instance.markDead();
                return true;
            }
        });
        owner.presentation.setContentView(owner.webView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        owner.presentation.show();
        owner.webView.loadUrl("about:blank");
    }

    void markDead() {
        synchronized (owner.stateLock) {
            owner.instanceDead = true;
            // 渲染进程没了，实例已经不可用：下次 start/acquire 会重建，状态先说事实。
            owner.browserState = AgentBrowserService.STATE_IDLE;
        }
    }

    void closeInstance() {
        // 编码器持有虚拟屏的输入面：必须先停编码，再释放虚拟屏和 ImageReader，否则漏一整套编解码组件。
        owner.viewer.stopViewer();
        BrowserCdpBridge currentBridge;
        synchronized (owner.stateLock) {
            owner.browserState = AgentBrowserService.STATE_IDLE;
            owner.viewport = null;
            currentBridge = owner.bridge;
            owner.bridge = null;
            owner.instanceToken = null;
            owner.devtoolsSocket = null;
            clearHolderLocked();
            owner.instanceDead = false;
        }
        if (currentBridge != null) currentBridge.close();
        destroyWidgetsQuietly();
    }

    void clearHolderLocked() {
        owner.holder = null;
        owner.holderExpiresAt = 0;
        owner.holderExpiresAtEpoch = 0;
    }

    boolean destroyWidgetsQuietly() {
        synchronized (owner.stateLock) {
            if (owner.webView == null && owner.presentation == null && owner.virtualDisplay == null && owner.imageReader == null) {
                return true;
            }
        }
        try {
            return Boolean.TRUE.equals(callOnMain(() -> {
                destroyWidgets();
                return Boolean.TRUE;
            }, AgentBrowserService.DESTROY_TIMEOUT_MS));
        } catch (Exception error) {
            Log.w(AgentBrowserService.TAG, "destroy widgets failed", error);
            return false;
        }
    }

    void destroyWidgets() {
        WebView view;
        Presentation sheet;
        VirtualDisplay display;
        ImageReader reader;
        synchronized (owner.stateLock) {
            view = owner.webView;
            sheet = owner.presentation;
            display = owner.virtualDisplay;
            reader = owner.imageReader;
        }
        // 先撤展示层：WebView 还挂在窗口上时 destroy() 会被 Chromium 记成异常路径（并留下悬挂引用）。
        if (sheet != null) {
            try {
                sheet.dismiss();
            } catch (Throwable error) {
                Log.w(AgentBrowserService.TAG, "dismiss owner.presentation failed", error);
            }
        }
        if (view != null) {
            try {
                view.stopLoading();
                Object parent = view.getParent();
                if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(view);
                view.destroy();
            } catch (Throwable error) {
                Log.w(AgentBrowserService.TAG, "destroy webview failed", error);
            }
        }
        if (display != null) {
            try {
                display.release();
            } catch (Throwable error) {
                Log.w(AgentBrowserService.TAG, "release virtual display failed", error);
            }
        }
        if (reader != null) {
            try {
                reader.close();
            } catch (Throwable error) {
                Log.w(AgentBrowserService.TAG, "close image reader failed", error);
            }
        }
        // 只在没有新实例顶替时清空引用：新实例已经在用这些字段时不能把它抹掉。
        synchronized (owner.stateLock) {
            if (owner.webView == view) owner.webView = null;
            if (owner.presentation == sheet) owner.presentation = null;
            if (owner.virtualDisplay == display) owner.virtualDisplay = null;
            if (owner.imageReader == reader) owner.imageReader = null;
        }
    }

    private <T> T callOnMain(Callable<T> task, long timeoutMs) throws Exception {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return task.call();
        }
        FutureTask<T> future = new FutureTask<>(task);
        owner.mainHandler.post(future);
        return future.get(timeoutMs, TimeUnit.MILLISECONDS);
    }

    String discoverDevtoolsSocket(long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        String pid = String.valueOf(android.os.Process.myPid());
        String suffix = "_devtools_remote_" + pid;
        String fallback = "webview_devtools_remote_" + pid;
        while (System.currentTimeMillis() < deadline) {
            String found = scanUnixSockets(suffix);
            if (found != null) return found;
            try {
                Thread.sleep(100L);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                return null;
            }
        }
        return fallback;
    }

    private static String scanUnixSockets(String suffix) {
        File file = new File("/proc/net/unix");
        if (!file.isFile()) return null;
        try (InputStream in = new java.io.FileInputStream(file)) {
            String text = BrowserControlProtocol.readAll(in, 256 * 1024);
            for (String line : text.split("\n")) {
                String trimmed = line.trim();
                if (trimmed.endsWith(suffix)) {
                    int space = trimmed.lastIndexOf(' ');
                    String name = space >= 0 ? trimmed.substring(space + 1) : trimmed;
                    if (name.startsWith("@")) name = name.substring(1);
                    if (name.endsWith(suffix) && !name.contains(" ")) return name;
                }
            }
        } catch (Throwable error) {
            Log.w(AgentBrowserService.TAG, "scan unix sockets failed", error);
        }
        return null;
    }
}

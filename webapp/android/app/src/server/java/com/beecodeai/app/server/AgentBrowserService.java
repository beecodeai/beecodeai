package com.beecodeai.app.server;

import android.app.Presentation;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.ImageReader;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 隐藏浏览器：在独立 {@code :browser} 进程里用系统 WebView 跑一个不出现在屏幕上的页面，
 * 通过本机回环端口把标准 CDP 透传给 App 环境里的程序。
 *
 * <p>为什么是独立进程：WebView 的 devtools 调试是进程级开关，和 App UI 同进程会把界面也暴露给 CDP
 * （任务 44722 的边界）。{@code :browser} 用 {@link WebView#setDataDirectorySuffix} 和数据目录隔离，
 * 由 {@link ServerRuntimeService} 用 {@code BIND_ABOVE_CLIENT} 绑定，拿到前台服务优先级。
 *
 * <p>控制 API 和 CDP 桥都只监听 127.0.0.1：控制 API 用发现文件里的 controlToken 鉴权，
 * CDP 用 per-instance token；两者都不绑定 Agent 身份。
 */
public class AgentBrowserService extends Service {
    private static final String TAG = "BeeAgentBrowser";
    /** 空闲关闭：没有 holder、也没有 CDP 流量，持续 5 分钟就销毁实例（只关 WebView，进程保留控制面）。 */
    private static final long IDLE_CLOSE_MS = 5 * 60_000L;
    private static final long DEFAULT_TIMEOUT_MS = 5 * 60_000L;
    /** devtools 通道探活超时；连续两次失败才判实例失效。 */
    private static final long PROBE_TIMEOUT_MS = 2_000L;
    private static final long PROBE_RETRY_MS = 200L;
    /** 建实例 / 拆实例各自的预算；两者都超时说明主线程卡住，宁可报错也不留半套组件。 */
    private static final long BUILD_TIMEOUT_MS = 15_000L;
    private static final long DESTROY_TIMEOUT_MS = 5_000L;
    private static final long ACCEPT_BACKOFF_MS = 1_000L;
    private static final int MAX_HEADER_BYTES = 64 * 1024;
    private static final int MAX_BODY_BYTES = 64 * 1024;
    /**
     * 390×844 CSS @2x（物理 780×1688，density 320）：和主流手机的逻辑分辨率一致，
     * 移动 UA 配移动视口才自洽——否则站点按 UA 给移动版、却被摊到桌面宽度。
     * 视口固定、不跟随设备屏幕：跟随会让不同机型拿到不同宽度，Agent 行为不可复现。
     */
    private static final int VIEWPORT_WIDTH = 780;
    private static final int VIEWPORT_HEIGHT = 1688;
    private static final int VIEWPORT_DPI = 320;
    private static final String DATA_DIR_SUFFIX = "agent-browser";

    private final Object stateLock = new Object();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    /**
     * 所有实例生命周期操作串行在这一个线程上：HTTP 控制面、watchdog、销毁都排同一个队，
     * 避免两个请求同时建 WebView，也避免主线程等待管理任务时互相卡死。
     */
    private final ExecutorService manager = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "bee-browser-manager");
        thread.setDaemon(true);
        return thread;
    });
    private final SecureRandom random = new SecureRandom();
    /**
     * {@link WebView#setDataDirectorySuffix} 每个进程只能调一次：进程被系统缓存后再次
     * bindService 复用同一进程启动服务时，第二次调用会抛 IllegalStateException 把 {@code :browser} 打崩。
     */
    private static volatile boolean dataDirConfigured;

    private ControlServer controlServer;
    private CdpBridge bridge;

    private boolean supported;
    private volatile boolean destroyed;
    private String controlToken;

    private WebView webView;
    private Presentation presentation;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private String instanceToken;
    private String devtoolsSocket;
    private volatile boolean instanceDead;

    private String holder;
    /** 内部过期判断用单调时钟（不受系统改时间影响）。 */
    private long holderExpiresAt;
    /** 对外输出用 epoch 毫秒，和 Server API 的 createdAt 同一量纲。 */
    private long holderExpiresAtEpoch;
    private long holderTimeoutMs = DEFAULT_TIMEOUT_MS;
    private long lastTrafficAt;

    @Override
    public void onCreate() {
        super.onCreate();
        // API 28 才有 setDataDirectorySuffix：低于这个版本无法把隐藏浏览器和 App UI 的 WebView 分进程共存。
        supported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P;
        if (supported) {
            if (!dataDirConfigured) {
                WebView.setDataDirectorySuffix(DATA_DIR_SUFFIX);
                dataDirConfigured = true;
            }
            WebView.setWebContentsDebuggingEnabled(true);
        }
        controlToken = randomToken(32);
        try {
            controlServer = new ControlServer();
            controlServer.start();
        } catch (IOException error) {
            Log.e(TAG, "control server failed", error);
        }
        mainHandler.postDelayed(this::watchdog, 30_000L);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // 进程被杀后由 ServerRuntimeService 的 ServiceConnection 重新拉起；这里不主动重建实例，
        // 实例按需创建（start/acquire 才建），空转只占控制面。
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        // 绑定只为了让主进程用 BIND_ABOVE_CLIENT 把前台服务优先级传给本进程；控制面走 HTTP，不走 Binder。
        return new Binder();
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        mainHandler.removeCallbacksAndMessages(null);
        if (controlServer != null) controlServer.close();
        // 销毁不能阻塞主线程（管理线程可能正在等主线程建/拆 WebView），排队后立即关线程池。
        try {
            manager.execute(this::closeInstance);
        } catch (Throwable error) {
            Log.w(TAG, "queue close instance failed", error);
        }
        manager.shutdown();
        deleteDiscoveryFile();
        super.onDestroy();
    }

    // ---------------------------------------------------------------- 控制 API

    private final class ControlServer {
        private final ServerSocket server;
        private final ExecutorService workers = Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "bee-browser-control");
            thread.setDaemon(true);
            return thread;
        });

        ControlServer() throws IOException {
            server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        }

        void start() throws IOException {
            writeDiscoveryFile(server.getLocalPort(), controlToken);
            Thread thread = new Thread(() -> {
                while (!server.isClosed()) {
                    try {
                        Socket client = server.accept();
                        workers.execute(() -> handleClient(client));
                    } catch (IOException error) {
                        // 描述符耗尽时 accept 会立刻抛错：不退避就会 100% 占一个核刷日志。
                        if (server.isClosed()) break;
                        Log.w(TAG, "control accept failed", error);
                        if (!pauseQuietly(ACCEPT_BACKOFF_MS)) break;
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
    }

    private void handleClient(Socket client) {
        try (Socket socket = client) {
            socket.setSoTimeout(10_000);
            Request request = Request.read(socket.getInputStream(), MAX_BODY_BYTES);
            if (request == null) {
                respond(socket, 400, errorBody("InvalidParams", "无法解析请求"));
                return;
            }
            String provided = request.bearerToken();
            if (provided == null || provided.isEmpty()) {
                respond(socket, 401, errorBody("AuthenticationRequired", "缺少 controlToken"));
                return;
            }
            if (!MessageDigest.isEqual(provided.getBytes(StandardCharsets.UTF_8),
                    controlToken.getBytes(StandardCharsets.UTF_8))) {
                respond(socket, 401, errorBody("AuthenticationRequired", "controlToken 不匹配"));
                return;
            }
            JSONObject result;
            try {
                result = manager.submit(() -> dispatch(request)).get(30, TimeUnit.SECONDS);
            } catch (java.util.concurrent.ExecutionException error) {
                Throwable cause = error.getCause();
                if (cause instanceof ApiException) {
                    ApiException api = (ApiException) cause;
                    respond(socket, api.status, api.body());
                    return;
                }
                respond(socket, 400, errorBody("BrowserUnavailable", "控制面处理失败：" + describe(cause)));
                return;
            } catch (Exception error) {
                // 超时也走这里：manager 队列被慢请求占住时给稳定文案，不把 null 抛给调用方。
                respond(socket, 400, errorBody("BrowserUnavailable", "控制面处理超时或失败：" + describe(error)));
                return;
            }
            respond(socket, 200, result.toString());
        } catch (Throwable error) {
            Log.w(TAG, "control request failed", error);
        }
    }

    private JSONObject dispatch(Request request) throws ApiException, org.json.JSONException {
        if (request.path == null) {
            throw new ApiException(400, "InvalidParams", "无效的请求路径", null);
        }
        if (!supported) {
            throw new ApiException(400, "BrowserUnsupported",
                    "当前系统版本不支持隐藏浏览器（需要 Android 9+）", null);
        }
        // 任何控制面请求都算「马上要用」：先把空闲计时刷新掉，再让排队中的空闲关闭自行放弃。
        markTraffic();
        switch (request.path) {
            case "/api/browser/start": {
                request.requireOnly();
                ensureUsableInstance();
                return startResult();
            }
            case "/api/browser/acquire": {
                request.requireOnly("holder", "timeoutMs");
                String caller = request.requireNonEmptyString("holder");
                long timeout = request.optionalPositiveLong("timeoutMs", DEFAULT_TIMEOUT_MS);
                ensureUsableInstance();
                return acquireResult(caller, timeout);
            }
            case "/api/browser/release": {
                request.requireOnly("holder", "close");
                String caller = request.requireNonEmptyString("holder");
                boolean close = request.optionalBoolean("close", false);
                return releaseResult(caller, close);
            }
            case "/api/browser/close": {
                request.requireOnly();
                closeInstance();
                JSONObject result = new JSONObject();
                result.put("closed", true);
                return result;
            }
            default:
                throw new ApiException(400, "InvalidParams", "未知接口：" + request.path, null);
        }
    }

    private JSONObject startResult() throws ApiException, org.json.JSONException {
        synchronized (stateLock) {
            JSONObject result = new JSONObject();
            result.put("url", currentUrlLocked());
            result.put("holder", holder == null ? JSONObject.NULL : holder);
            return result;
        }
    }

    private JSONObject acquireResult(String caller, long timeout) throws ApiException, org.json.JSONException {
        long now = SystemClock.elapsedRealtime();
        synchronized (stateLock) {
            boolean heldByOther = holder != null && !holder.equals(caller) && now < holderExpiresAt;
            if (heldByOther) {
                JSONObject data = new JSONObject();
                data.put("holder", holder);
                data.put("expiresAt", holderExpiresAtEpoch);
                throw new ApiException(400, "BrowserBusy", "实例已被占用：" + holder, data);
            }
            holder = caller;
            holderTimeoutMs = timeout;
            holderExpiresAt = now + timeout;
            holderExpiresAtEpoch = System.currentTimeMillis() + timeout;
            lastTrafficAt = now;
            JSONObject result = new JSONObject();
            result.put("url", currentUrlLocked());
            result.put("holder", holder);
            result.put("expiresAt", holderExpiresAtEpoch);
            return result;
        }
    }

    private JSONObject releaseResult(String caller, boolean close) throws org.json.JSONException {
        if (close) {
            closeInstance();
            JSONObject result = new JSONObject();
            result.put("released", true);
            result.put("closed", true);
            result.put("holder", JSONObject.NULL);
            result.put("expiresAt", JSONObject.NULL);
            return result;
        }
        synchronized (stateLock) {
            boolean released = holder != null && holder.equals(caller);
            JSONObject result = new JSONObject();
            if (released) {
                holder = null;
                holderExpiresAt = 0;
                holderExpiresAtEpoch = 0;
                // 从释放这一刻开始算空闲：不能拿很久以前的流量时间立刻判空闲关闭。
                lastTrafficAt = SystemClock.elapsedRealtime();
                result.put("holder", JSONObject.NULL);
                result.put("expiresAt", JSONObject.NULL);
            } else {
                result.put("holder", holder == null ? JSONObject.NULL : holder);
                result.put("expiresAt", holder == null ? JSONObject.NULL : holderExpiresAtEpoch);
            }
            result.put("released", released);
            result.put("closed", false);
            return result;
        }
    }

    private String currentUrlLocked() throws ApiException, org.json.JSONException {
        if (bridge == null || instanceToken == null) {
            throw new ApiException(400, "BrowserUnavailable", "浏览器实例没有就绪", null);
        }
        return "ws://127.0.0.1:" + bridge.port() + "/devtools/browser?token=" + instanceToken;
    }

    // ---------------------------------------------------------------- 实例

    /** 有实例就取用，没有才创建；调用方不要持锁，且必须在 manager 线程上。 */
    private void ensureUsableInstance() throws ApiException {
        if (instanceUsable()) return;
        closeInstance();
        createInstance();
    }

    /**
     * 存活判断只看控制面自己维护的事实：组件还在、桥和 token 都建好了、devtools 通道还能应答。
     *
     * <p>不用页面 JS 探活：页面在跑长脚本时主线程回调会迟到，那种假阴性会把正在使用的实例拆掉、
     * 连带清掉别人的 holder。真死了的实例由下一次取用重建，不在正常请求里无谓地销毁。
     */
    private boolean instanceUsable() {
        String socket;
        synchronized (stateLock) {
            if (webView == null || bridge == null || instanceToken == null || instanceDead) return false;
            socket = devtoolsSocket;
        }
        if (socket == null) return false;
        // 连续两次都应答不了才判失效：单次超时可能只是系统正忙，不该据此毁掉正常页面。
        return devtoolsAlive(socket) || (pauseQuietly(PROBE_RETRY_MS) && devtoolsAlive(socket));
    }

    private static boolean pauseQuietly(long millis) {
        try {
            Thread.sleep(millis);
            return true;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private boolean devtoolsAlive(String socketName) {
        if (socketName == null) return false;
        LocalSocket socket = new LocalSocket();
        try {
            socket.connect(new LocalSocketAddress(socketName, LocalSocketAddress.Namespace.ABSTRACT));
            socket.setSoTimeout((int) PROBE_TIMEOUT_MS);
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

    private void createInstance() throws ApiException {
        // 上一次销毁可能因为主线程卡住没做成、引用还占着：先重试，成功前不建新的，
        // 否则 buildInstance 会直接覆盖引用，把那一整代 WebView / 虚拟屏漏掉。
        if (!destroyWidgetsQuietly()) {
            throw new ApiException(400, "BrowserUnavailable", "上一个浏览器实例还没释放完，稍后再试", null);
        }
        try {
            callOnMain(() -> {
                buildInstance();
                return null;
            }, BUILD_TIMEOUT_MS);
        } catch (Exception error) {
            closeInstance();
            throw new ApiException(400, "BrowserUnavailable", "创建隐藏浏览器失败：" + describe(error), null);
        }
        // WebView 创建后 devtools 抽象 socket 需要一点时间才出现；这里同步等它能应答，
        // 拿不到就不给客户端一个连不上的 URL。
        String socket = discoverDevtoolsSocket(3_000L);
        if (socket == null || !devtoolsAlive(socket)) {
            closeInstance();
            throw new ApiException(400, "BrowserUnavailable", "WebView 调试通道没有就绪", null);
        }
        CdpBridge created = null;
        try {
            created = new CdpBridge(this);
            created.start();
        } catch (IOException error) {
            if (created != null) created.close();
            closeInstance();
            throw new ApiException(400, "BrowserUnavailable", "CDP 桥启动失败", null);
        }
        // 桥和 token 都建好了才登记为可用：登记早于这一步会让失败的实例看起来还活着，
        // 之后每次取用都只能撞 500，直到空闲关闭。
        synchronized (stateLock) {
            devtoolsSocket = socket;
            bridge = created;
            instanceToken = randomToken(32);
            instanceDead = false;
            clearHolderLocked();
            lastTrafficAt = SystemClock.elapsedRealtime();
        }
    }

    /** 必须在主线程：WebView / Presentation / VirtualDisplay 都只能在有 Looper 的线程上建。 */
    private void buildInstance() {
        WebSettings settings;
        DisplayManager manager = (DisplayManager) getSystemService(DISPLAY_SERVICE);
        imageReader = ImageReader.newInstance(VIEWPORT_WIDTH, VIEWPORT_HEIGHT, PixelFormat.RGBA_8888, 2);
        virtualDisplay = manager.createVirtualDisplay("agent-browser", VIEWPORT_WIDTH, VIEWPORT_HEIGHT,
                VIEWPORT_DPI, imageReader.getSurface(), DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY);
        Context displayContext = createDisplayContext(virtualDisplay.getDisplay());
        presentation = new Presentation(displayContext, virtualDisplay.getDisplay());
        webView = new WebView(displayContext);
        settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        webView.setBackgroundColor(Color.WHITE);
        // 隐藏浏览器不落盘、不弹系统下载：页面触发的下载一律丢弃（SKILL 和文档都这么承诺）。
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                Log.i(TAG, "download ignored: " + mimeType));
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                Log.w(TAG, "renderer gone, didCrash=" + (detail != null && detail.didCrash()));
                markDead();
                return true;
            }
        });
        presentation.setContentView(webView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        presentation.show();
        webView.loadUrl("about:blank");
    }

    private void markDead() {
        synchronized (stateLock) {
            instanceDead = true;
        }
    }

    /** 关实例：销毁页面和 CDP 桥，清 holder；控制面保留（下次 start/acquire 重建）。 */
    private void closeInstance() {
        CdpBridge currentBridge;
        synchronized (stateLock) {
            currentBridge = bridge;
            bridge = null;
            instanceToken = null;
            devtoolsSocket = null;
            clearHolderLocked();
            instanceDead = false;
        }
        if (currentBridge != null) currentBridge.close();
        destroyWidgetsQuietly();
    }

    private void clearHolderLocked() {
        holder = null;
        holderExpiresAt = 0;
        holderExpiresAtEpoch = 0;
    }

    /**
     * 销毁当前这一代组件，失败时保留引用留给下次重试。
     *
     * <p>不能先清引用再销毁：主线程卡过超时时间时，清空的引用会让旧的一整套
     * WebView + 虚拟屏 + ImageReader 永远回收不了（一次约 80MB）。
     */
    private boolean destroyWidgetsQuietly() {
        synchronized (stateLock) {
            if (webView == null && presentation == null && virtualDisplay == null && imageReader == null) {
                return true;
            }
        }
        try {
            return Boolean.TRUE.equals(callOnMain(() -> {
                destroyWidgets();
                return Boolean.TRUE;
            }, DESTROY_TIMEOUT_MS));
        } catch (Exception error) {
            Log.w(TAG, "destroy widgets failed", error);
            return false;
        }
    }

    /** 每个组件单独收，坏掉的渲染进程不会连带把后面的清理拦下。 */
    private void destroyWidgets() {
        WebView view;
        Presentation sheet;
        VirtualDisplay display;
        ImageReader reader;
        synchronized (stateLock) {
            view = webView;
            sheet = presentation;
            display = virtualDisplay;
            reader = imageReader;
        }
        // 先撤展示层：WebView 还挂在窗口上时 destroy() 会被 Chromium 记成异常路径（并留下悬挂引用）。
        if (sheet != null) {
            try {
                sheet.dismiss();
            } catch (Throwable error) {
                Log.w(TAG, "dismiss presentation failed", error);
            }
        }
        if (view != null) {
            try {
                view.stopLoading();
                Object parent = view.getParent();
                if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(view);
                view.destroy();
            } catch (Throwable error) {
                Log.w(TAG, "destroy webview failed", error);
            }
        }
        if (display != null) {
            try {
                display.release();
            } catch (Throwable error) {
                Log.w(TAG, "release virtual display failed", error);
            }
        }
        if (reader != null) {
            try {
                reader.close();
            } catch (Throwable error) {
                Log.w(TAG, "close image reader failed", error);
            }
        }
        // 只在没有新实例顶替时清空引用：新实例已经在用这些字段时不能把它抹掉。
        synchronized (stateLock) {
            if (webView == view) webView = null;
            if (presentation == sheet) presentation = null;
            if (virtualDisplay == display) virtualDisplay = null;
            if (imageReader == reader) imageReader = null;
        }
    }

    /**
     * 在主线程执行并等结果；已经在主线程就直接跑，避免自己 post 给自己再等死锁
     * （watchdog 就在主线程上调 closeInstance）。
     */
    private <T> T callOnMain(Callable<T> task, long timeoutMs) throws Exception {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return task.call();
        }
        FutureTask<T> future = new FutureTask<>(task);
        mainHandler.post(future);
        return future.get(timeoutMs, TimeUnit.MILLISECONDS);
    }

    private String discoverDevtoolsSocket(long timeoutMs) {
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

    /** 从 /proc/net/unix 里找这个进程的 devtools 抽象 socket；不同 ROM 前缀不一样，只按后缀匹配。 */
    private static String scanUnixSockets(String suffix) {
        File file = new File("/proc/net/unix");
        if (!file.isFile()) return null;
        try (InputStream in = new java.io.FileInputStream(file)) {
            String text = readAll(in, 256 * 1024);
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
            Log.w(TAG, "scan unix sockets failed", error);
        }
        return null;
    }

    private void watchdog() {
        if (destroyed) return;
        long now = SystemClock.elapsedRealtime();
        boolean expired = false;
        boolean idle = false;
        synchronized (stateLock) {
            if (holder != null && now >= holderExpiresAt) {
                clearHolderLocked();
                expired = true;
            }
            idle = webView != null && holder == null && now - lastTrafficAt >= IDLE_CLOSE_MS;
        }
        if (expired) Log.i(TAG, "holder expired");
        if (idle) {
            try {
                manager.execute(this::closeIfIdle);
            } catch (Throwable error) {
                Log.w(TAG, "queue idle close failed", error);
            }
        }
        mainHandler.postDelayed(this::watchdog, 30_000L);
    }

    /**
     * 空闲关闭必须排队后复核：上面的判断在主线程做，任务却在 manager 队列里等；
     * 期间排在前面的 start / acquire 可能刚把实例交给调用方，那时关掉就是把它手上的 URL 立刻作废。
     */
    private void closeIfIdle() {
        long now = SystemClock.elapsedRealtime();
        synchronized (stateLock) {
            if (webView == null || holder != null || now - lastTrafficAt < IDLE_CLOSE_MS) return;
        }
        Log.i(TAG, "idle close instance");
        closeInstance();
    }

    /** 控制面请求和 CDP 流量都算「马上要用」：刷新空闲计时，占用中的 holder 顺延过期时间。 */
    private void touchTraffic() {
        long now = SystemClock.elapsedRealtime();
        synchronized (stateLock) {
            lastTrafficAt = now;
            if (holder != null) {
                holderExpiresAt = now + holderTimeoutMs;
                holderExpiresAtEpoch = System.currentTimeMillis() + holderTimeoutMs;
            }
        }
    }

    /** start 也刷新空闲计时：刚交出去的地址不能被随即排队进来的空闲关闭作废。 */
    private void markTraffic() {
        synchronized (stateLock) {
            lastTrafficAt = SystemClock.elapsedRealtime();
        }
    }

    // ---------------------------------------------------------------- CDP 桥

    /**
     * 本机回环端口 → WebView devtools 抽象 socket 的裸 TCP 透传。
     *
     * <p>只读 token：从首个 HTTP 请求的 query 或 Authorization 头里取出并校验，
     * 之后字节原样转发（不剥 query、不改写响应、不实现任何 CDP 方法）。
     */
    private static final class CdpBridge {
        private final AgentBrowserService owner;
        private final ServerSocket server;
        private final ExecutorService workers = Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "bee-browser-cdp");
            thread.setDaemon(true);
            return thread;
        });
        private final AtomicBoolean closed = new AtomicBoolean(false);

        CdpBridge(AgentBrowserService owner) throws IOException {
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
                        Log.w(TAG, "cdp accept failed", error);
                        if (!pauseQuietly(ACCEPT_BACKOFF_MS)) break;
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

        private void pipe(Socket client) {
            LocalSocket local = new LocalSocket();
            try (Socket socket = client) {
                socket.setSoTimeout(10_000);
                byte[] header = readHeader(socket.getInputStream());
                if (header == null) return;
                String requestLine = firstLine(header);
                String token = queryParam(requestLine, "token");
                if (token == null) token = bearer(header);
                String expected;
                String socketName;
                synchronized (owner.stateLock) {
                    expected = owner.instanceToken;
                    socketName = owner.devtoolsSocket;
                }
                if (expected == null || socketName == null || token == null
                        || !MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8),
                        expected.getBytes(StandardCharsets.UTF_8))) {
                    writeHttp(socket.getOutputStream(), 401, "{\"code\":\"AuthenticationRequired\",\"message\":\"instance token 不匹配\"}");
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
                if (!closed.get()) Log.w(TAG, "cdp pipe failed", error);
            } finally {
                try {
                    local.close();
                } catch (IOException ignored) {
                }
            }
        }

        private void copy(java.io.Closeable from, java.io.Closeable to) {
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

    // ---------------------------------------------------------------- 发现文件

    private File discoveryFile() {
        File dataRoot = new File(getFilesDir(), "data");
        return new File(new File(dataRoot, "home/.beecodeai"), "browser.json");
    }

    private void writeDiscoveryFile(int port, String token) throws IOException {
        File file = discoveryFile();
        File dir = file.getParentFile();
        if (dir != null && !dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("无法创建发现文件目录：" + dir);
        }
        JSONObject json = new JSONObject();
        try {
            json.put("version", 1);
            json.put("controlPort", port);
            json.put("controlToken", token);
        } catch (org.json.JSONException error) {
            throw new IOException("发现文件内容无法序列化", error);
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

    private void deleteDiscoveryFile() {
        File file = discoveryFile();
        if (file.exists() && !file.delete()) Log.w(TAG, "delete discovery file failed");
    }

    // ---------------------------------------------------------------- 工具

    private String randomToken(int bytes) {
        byte[] buffer = new byte[bytes];
        random.nextBytes(buffer);
        return Base64.encodeToString(buffer, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static byte[] readHeader(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        int matched = 0;
        while (buffer.size() < MAX_HEADER_BYTES) {
            int value = in.read();
            if (value == -1) return null;
            buffer.write(value);
            if ((matched == 0 || matched == 2) && value == '\r') {
                matched++;
            } else if ((matched == 1 || matched == 3) && value == '\n') {
                matched++;
                if (matched == 4) return buffer.toByteArray();
            } else {
                matched = value == '\r' ? 1 : 0;
            }
        }
        return null;
    }

    private static String firstLine(byte[] header) {
        String text = new String(header, StandardCharsets.ISO_8859_1);
        int index = text.indexOf("\r\n");
        return index >= 0 ? text.substring(0, index) : text;
    }

    private static String queryParam(String requestLine, String name) {
        int question = requestLine.indexOf('?');
        if (question < 0) return null;
        String[] parts = requestLine.substring(question + 1).split(" ");
        String query = parts.length > 0 ? parts[0] : "";
        for (String pair : query.split("&")) {
            int equals = pair.indexOf('=');
            if (equals > 0 && pair.substring(0, equals).equals(name)) {
                return pair.substring(equals + 1);
            }
        }
        return null;
    }

    private static String bearer(byte[] header) {
        String text = new String(header, StandardCharsets.ISO_8859_1);
        for (String line : text.split("\r\n")) {
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            if (!line.substring(0, colon).trim().equalsIgnoreCase("Authorization")) continue;
            String value = line.substring(colon + 1).trim();
            if (value.regionMatches(true, 0, "Bearer ", 0, 7)) return value.substring(7).trim();
        }
        return null;
    }

    private static String readAll(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8 * 1024];
        int read;
        while (buffer.size() < limit && (read = in.read(chunk)) != -1) {
            buffer.write(chunk, 0, read);
        }
        return buffer.toString(StandardCharsets.UTF_8.name());
    }

    private static String statusText(int status) {
        switch (status) {
            case 200:
                return "OK";
            case 400:
                return "Bad Request";
            case 401:
                return "Unauthorized";
            case 500:
                return "Internal Server Error";
            default:
                return "Error";
        }
    }

    private static void writeHttp(OutputStream out, int status, String body) throws IOException {
        byte[] payload = body.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " " + statusText(status) + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + payload.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(payload);
        out.flush();
    }

    private static void respond(Socket socket, int status, String body) throws IOException {
        writeHttp(socket.getOutputStream(), status, body);
        try {
            socket.shutdownOutput();
        } catch (IOException ignored) {
        }
    }

    private static String describe(Throwable error) {
        String message = error == null ? null : error.getMessage();
        if (message == null || message.isEmpty()) return error == null ? "未知错误" : error.getClass().getSimpleName();
        return message;
    }

    private static String errorBody(String code, String message) {
        JSONObject json = new JSONObject();
        try {
            json.put("code", code);
            json.put("message", message);
        } catch (Exception ignored) {
        }
        return json.toString();
    }

    /** 业务错误：status 只承载传输层语义，客户端按稳定的 code 分支。 */
    private static final class ApiException extends Exception {
        final int status;
        final String code;
        final JSONObject data;

        ApiException(int status, String code, String message, JSONObject data) {
            super(message);
            this.status = status;
            this.code = code;
            this.data = data;
        }

        String body() {
            JSONObject json = new JSONObject();
            try {
                json.put("code", code);
                json.put("message", getMessage());
                if (data != null) json.put("data", data);
            } catch (Exception ignored) {
            }
            return json.toString();
        }
    }

    /** 最小 HTTP/1.1 请求：只支持 POST + JSON body，够控制面用。 */
    private static final class Request {
        final String method;
        final String path;
        private final String headerText;
        private final JSONObject body;

        private Request(String method, String path, String headerText, JSONObject body) {
            this.method = method;
            this.path = path;
            this.headerText = headerText;
            this.body = body;
        }

        static Request read(InputStream in, int maxBody) throws IOException {
            byte[] header = readHeader(in);
            if (header == null) return null;
            String text = new String(header, StandardCharsets.ISO_8859_1);
            String[] lines = text.split("\r\n");
            if (lines.length == 0) return null;
            String[] requestLine = lines[0].split(" ");
            if (requestLine.length < 2) return null;
            String method = requestLine[0];
            String target = requestLine[1];
            int question = target.indexOf('?');
            String path = question >= 0 ? target.substring(0, question) : target;
            int length = 0;
            for (int index = 1; index < lines.length; index++) {
                int colon = lines[index].indexOf(':');
                if (colon <= 0) continue;
                if (lines[index].substring(0, colon).trim().equalsIgnoreCase("Content-Length")) {
                    try {
                        length = Integer.parseInt(lines[index].substring(colon + 1).trim());
                    } catch (NumberFormatException error) {
                        // 非法长度按无效请求处理，让调用方拿到 400 而不是连接被重置。
                        return null;
                    }
                }
            }
            if (length < 0 || length > maxBody) return null;
            JSONObject body = new JSONObject();
            if (length > 0) {
                byte[] payload = new byte[length];
                int offset = 0;
                while (offset < length) {
                    int read = in.read(payload, offset, length - offset);
                    if (read == -1) return null;
                    offset += read;
                }
                try {
                    body = new JSONObject(new String(payload, StandardCharsets.UTF_8));
                } catch (Exception error) {
                    return null;
                }
            }
            return new Request(method, path, text, body);
        }

        String bearerToken() {
            String token = bearer(headerText.getBytes(StandardCharsets.ISO_8859_1));
            return token;
        }

        void requireOnly(String... allowed) throws ApiException {
            Set<String> allow = new HashSet<>(Arrays.asList(allowed));
            Iterator<String> keys = body.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (!allow.contains(key)) {
                    throw new ApiException(400, "InvalidParams", "未知字段：" + key, null);
                }
            }
            if (!"POST".equals(method)) {
                throw new ApiException(400, "InvalidParams", "只支持 POST", null);
            }
        }

        String requireNonEmptyString(String name) throws ApiException {
            Object value = body.opt(name);
            if (!(value instanceof String) || ((String) value).trim().isEmpty()) {
                throw new ApiException(400, "InvalidParams", name + " 必须是非空字符串", null);
            }
            return ((String) value).trim();
        }

        long optionalPositiveLong(String name, long fallback) throws ApiException {
            if (!body.has(name) || body.isNull(name)) return fallback;
            Object value = body.opt(name);
            if (!(value instanceof Number)) {
                throw new ApiException(400, "InvalidParams", name + " 必须是正整数毫秒", null);
            }
            long parsed = ((Number) value).longValue();
            if (parsed <= 0) {
                throw new ApiException(400, "InvalidParams", name + " 必须是正整数毫秒", null);
            }
            return parsed;
        }

        boolean optionalBoolean(String name, boolean fallback) throws ApiException {
            if (!body.has(name) || body.isNull(name)) return fallback;
            Object value = body.opt(name);
            if (!(value instanceof Boolean)) {
                throw new ApiException(400, "InvalidParams", name + " 必须是布尔值", null);
            }
            return (Boolean) value;
        }
    }
}

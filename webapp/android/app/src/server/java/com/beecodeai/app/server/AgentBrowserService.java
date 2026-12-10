package com.beecodeai.app.server;

import android.app.Presentation;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.view.Display;
import android.hardware.display.VirtualDisplay;
import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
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
import android.view.Surface;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.beecodeai.vision.Fmp4Muxer;
import com.beecodeai.vision.StreamServer;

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
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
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
 * 由 {@link DeviceRuntime} 用 {@code BIND_ABOVE_CLIENT} 绑定，拿到前台服务优先级。
 *
 * <p>控制 API 和 CDP 桥都只监听 127.0.0.1：控制 API 用 App 内部文件
 * {@code getFilesDir()/browser-internal.json} 里的 controlToken 鉴权（不是发现文件，环境里的 CLI 不读它，
 * 只由 App 主进程的 BrowserCoordinator 转发），CDP 用 per-instance token；两者都不绑定 Agent 身份。
 *
 * <p>除 App 转发的控制命令外，控制面上还有三条 App 内部路径：{@code GET /api/browser/status}
 * （在 manager 队列外读 volatile 状态）、{@code POST /api/browser/viewer/on|off}（虚拟屏接/断 H.264 编码器）、
 * {@code GET /api/browser/stream?ticket=}（页面 {@code <video>} 直连的 fMP4 实时画面，只认票据）。
 */
public class AgentBrowserService extends Service {
    static final String TAG = "BeeAgentBrowser";
    /**
     * 空闲关闭：没有 holder、没有查看器、也没有 CDP 流量，持续 5 分钟就销毁实例（只关 WebView，进程保留控制面）。
     * 查看器开着时不算空闲：用户可能盯着一个静态页面看很久。
     */
    static final long IDLE_CLOSE_MS = 5 * 60_000L;
    static final long DEFAULT_TIMEOUT_MS = 5 * 60_000L;
    /** devtools 通道探活超时；连续两次失败才判实例失效。 */
    static final long PROBE_TIMEOUT_MS = 2_000L;
    static final long PROBE_RETRY_MS = 200L;
    /** 建实例 / 拆实例各自的预算；两者都超时说明主线程卡住，宁可报错也不留半套组件。 */
    static final long BUILD_TIMEOUT_MS = 15_000L;
    static final long DESTROY_TIMEOUT_MS = 5_000L;
    static final long ACCEPT_BACKOFF_MS = 1_000L;
    static final int MAX_BODY_BYTES = 64 * 1024;
    /**
     * 视口的密度固定：CSS 视口 × 2 = 物理表面，截图就是物理尺寸。
     * 宽高是实例属性（{@link #viewport}），默认取手机屏幕物理分辨率；显式传了 --width/--height 才按请求。
     */
    static final int VIEWPORT_DPI = BrowserViewport.DPI;
    static final String DATA_DIR_SUFFIX = "agent-browser";
    /** 查看器画面参数：和虚拟屏幕服务同一套（30fps / 2Mbps / 1 秒一个关键帧）。 */
    static final int VIEWER_FPS = 30;
    static final int VIEWER_BITRATE = 2_000_000;
    static final int VIEWER_I_FRAME_SECONDS = 1;
    /** 停编码时等 drain 线程的上限；超时就继续释放编码器，线程会拿到 IllegalStateException 自行退出。 */
    static final long ENCODER_JOIN_MS = 500L;
    /**
     * viewer/on 里等编码器出 SPS/PPS 的上限：StreamServer 只在客户端接入时补发缓存的 init，
     * 票据在 init 之前交出去，页面 {@code <video>} 会先收到只有分片没有 moov 的流，直接播不了。
     */
    static final long VIEWER_INIT_WAIT_MS = 700L;
    /** 对 App 暴露的实例状态：starting = 正在建 WebView，idle = 没有实例，running = 实例就绪。 */
    static final String STATE_STARTING = "starting";
    static final String STATE_IDLE = "idle";
    static final String STATE_RUNNING = "running";

    final Object stateLock = new Object();
    final Handler mainHandler = new Handler(Looper.getMainLooper());
    /**
     * 所有实例生命周期操作串行在这一个线程上：HTTP 控制面、watchdog、销毁都排同一个队，
     * 避免两个请求同时建 WebView，也避免主线程等待管理任务时互相卡死。
     */
    final ExecutorService manager = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "bee-browser-manager");
        thread.setDaemon(true);
        return thread;
    });
    final SecureRandom random = new SecureRandom();
    /**
     * {@link WebView#setDataDirectorySuffix} 每个进程只能调一次：进程被系统缓存后再次
     * bindService 复用同一进程启动服务时，第二次调用会抛 IllegalStateException 把 {@code :browser} 打崩。
     */
    private static volatile boolean dataDirConfigured;

    BrowserControlServer controlServer;
    final BrowserCommands commands = new BrowserCommands(this);
    final BrowserInstance instance = new BrowserInstance(this);
    final BrowserViewer viewer = new BrowserViewer(this);
    BrowserCdpBridge bridge;
    /**
     * 只借用它的分片广播和 {@link StreamServer#serveStream}：HTTP 入口仍是本服务的
     * {@link ControlServer}（画面流和状态不排队），所以 {@code start()} 不调、Router 也不会被调用。
     */
    final StreamServer streamServer = new StreamServer(
            (socket, method, path, query, request, in) -> {
            });

    boolean supported;
    volatile boolean destroyed;
    String controlToken;
    /** 状态请求在 manager 队列外读这个字段：建实例的 15 秒不能挡住 /api/browser/status。 */
    volatile String browserState = STATE_IDLE;

    WebView webView;
    /** 当前实例的视口；没有实例时是 null。建实例时定，换尺寸只能重建。 */
    volatile BrowserViewport viewport;
    Presentation presentation;
    VirtualDisplay virtualDisplay;
    ImageReader imageReader;
    String instanceToken;
    String devtoolsSocket;
    volatile boolean instanceDead;

    /** 查看器开关：置位期间 watchdog 不按空闲关闭实例（用户可能盯着静态页面看）。 */
    volatile boolean viewerOn;
    /** 只对 /api/browser/stream 有效的只读票据；viewer/off 或流断开即作废。 */
    volatile String viewerTicket;
    /** 编码器和 drain 线程只在 manager 线程上建/拆，和实例生命周期同一个串行队列。 */
    MediaCodec encoder;
    Surface encoderSurface;
    Thread encoderThread;

    String holder;
    /** 内部过期判断用单调时钟（不受系统改时间影响）。 */
    long holderExpiresAt;
    /** 对外输出用 epoch 毫秒，和 Server API 的 createdAt 同一量纲。 */
    long holderExpiresAtEpoch;
    long holderTimeoutMs = DEFAULT_TIMEOUT_MS;
    long lastTrafficAt;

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
        // 页面崩溃 / 关页面不会调 viewer/off：流断开由这个回调收尾。
        streamServer.setOnStreamClosed(viewer::onViewerStreamClosed);
        controlToken = randomToken(32);
        try {
            controlServer = new BrowserControlServer(this);
            controlServer.start();
        } catch (IOException error) {
            Log.e(TAG, "control server failed", error);
        }
        BrowserInternalFile.deleteLegacyDiscoveryFile(this);
        mainHandler.postDelayed(this::watchdog, 30_000L);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // 进程被杀后由 DeviceRuntime 的受管连接重新拉起；这里不主动重建实例，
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
            manager.execute(instance::closeInstance);
        } catch (Throwable error) {
            Log.w(TAG, "queue close instance failed", error);
        }
        manager.shutdown();
        BrowserInternalFile.deleteInternalFile(this);
        // 服务销毁后这个进程没有存在价值：Android 会留一个空进程复用，但控制面/WebView 已关，
        // 留在 ps 里会让「停止服务」看起来没停干净。延迟一点等 closeInstance 收尾再退出。
        Thread exit = new Thread(() -> {
            try {
                Thread.sleep(300);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            android.os.Process.killProcess(android.os.Process.myPid());
        }, "bee-browser-exit");
        exit.setDaemon(false);
        exit.start();
        super.onDestroy();
    }

    // ---------------------------------------------------------------- 控制 API



    /**
     * 实时画面：校验只读票据后把 socket 交给 {@link StreamServer} 推 fMP4（chunked）。
     *
     * <p>票据只对这条流有效，断开即作废；断开时的收尾由 {@link #onViewerStreamClosed} 做，
     * 不依赖页面调 viewer/off（页面崩溃调不到）。
     */

    /**
     * 实例状态：只读 volatile，不进 manager 队列——正在建 WebView 时也要秒回 starting。
     *
     * <p>状态读不刷新空闲计时：页面开着但没人操作，实例仍然该按 5 分钟空闲关闭。
     */



    /** 响应带实例的实际视口（CSS）：只带一边时另一边是沿用的，调用方得知道最终值。 */




    // ---------------------------------------------------------------- 实例

    /**
     * 确保实例存在、且视口是这次要的尺寸；尺寸不同就重建。
     *
     * <p>先算目标视口再动手：请求超限要在拆实例之前报错，不能为一个非法请求把正在用的实例拆掉。
     * 调用方不要持锁，且必须在 manager 线程上。
     */

    /** acquire 的协作检查：别人占着（还没过期）就报占用。start / close 是显式动作，不走这里。 */

    /** 手机屏幕的物理分辨率 → 默认视口（CSS = 物理 ÷ 2）。不跟随系统的显示尺寸 Override。 */

    /** 编码器边界：策略是纯函数（每次问都新建 codec 试编），不缓存结果。 */

    /**
     * 编码器能不能编这个尺寸：用和 {@link #startEncoder} 完全相同的 codec 与 MediaFormat 试一次
     * （create → configure → createInputSurface → start → 释放），不接画面也不出帧。
     *
     * <p>不能用 {@code VideoCapabilities} 的声明范围当边界：这台机声明高度上限 2160，
     * 实测 2240、3376 都能编，声明值会把用户本来能用的画布拒掉。
     */

    /**
     * 存活判断只看控制面自己维护的事实：组件还在、桥和 token 都建好了、devtools 通道还能应答。
     *
     * <p>不用页面 JS 探活：页面在跑长脚本时主线程回调会迟到，那种假阴性会把正在使用的实例拆掉、
     * 连带清掉别人的 holder。真死了的实例由下一次取用重建，不在正常请求里无谓地销毁。
     */




    /** 必须在主线程：WebView / Presentation / VirtualDisplay 都只能在有 Looper 的线程上建。 */


    /** 关实例：先停查看器，再销毁页面和 CDP 桥，清 holder；控制面保留（下次 start/acquire 重建）。 */


    /**
     * 销毁当前这一代组件，失败时保留引用留给下次重试。
     *
     * <p>不能先清引用再销毁：主线程卡过超时时间时，清空的引用会让旧的一整套
     * WebView + 虚拟屏 + ImageReader 永远回收不了（一次约 80MB）。
     */

    /** 每个组件单独收，坏掉的渲染进程不会连带把后面的清理拦下。 */

    /**
     * 在主线程执行并等结果；已经在主线程就直接跑，避免自己 post 给自己再等死锁
     * （watchdog 就在主线程上调 closeInstance）。
     */


    /** 从 /proc/net/unix 里找这个进程的 devtools 抽象 socket；不同 ROM 前缀不一样，只按后缀匹配。 */

    void watchdog() {
        if (destroyed) return;
        long now = SystemClock.elapsedRealtime();
        boolean expired = false;
        boolean idle = false;
        synchronized (stateLock) {
            if (holder != null && now >= holderExpiresAt) {
                instance.clearHolderLocked();
                expired = true;
            }
            // 查看器开着不算空闲：画面停在一帧不代表实例没人用。
            idle = webView != null && holder == null && !viewerOn && now - lastTrafficAt >= IDLE_CLOSE_MS;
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
    void closeIfIdle() {
        long now = SystemClock.elapsedRealtime();
        synchronized (stateLock) {
            if (webView == null || holder != null || viewerOn || now - lastTrafficAt < IDLE_CLOSE_MS) return;
        }
        Log.i(TAG, "idle close instance");
        instance.closeInstance();
    }

    /** 控制面请求和 CDP 流量都算「马上要用」：刷新空闲计时，占用中的 holder 顺延过期时间。 */
    void touchTraffic() {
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
    void markTraffic() {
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

    // ---------------------------------------------------------------- 查看器

    /**
     * 给当前实例的虚拟屏接上 H.264 编码器，返回页面拉流用的票据。
     *
     * <p>只给已就绪的实例开画面：查看器是「看一眼」，没实例就报错让页面进空态，不顺手建 WebView。
     */

    /**
     * 建编码器 + drain 线程，把虚拟屏的显示面切到编码器输入面。
     *
     * <p>编码器一建出来就登记到字段上：中间任何一步失败，{@link #viewer.stopViewer()} 都能把它释放掉，
     * 不留半套编码器 / 输入面。必须在 manager 线程上调用。
     */

    /**
     * 停查看器：停编码器、虚拟屏 surface 切回 ImageReader、清 viewer 标志、作废票据。
     *
     * <p>必须在 manager 线程上调用；viewer/off、流断开、实例关闭都走这里，重复调用无害。
     */

    /**
     * 流断开（页面崩溃 / 关页面）后的收尾：页面调不到 viewer/off，必须由源端自己停。
     *
     * <p>回调在 StreamServer 的锁里跑，这里不能等 manager 线程（viewer 收尾要拿同一把锁），
     * 只能把收尾排进队列。
     */

    /** 编码器输出 → fMP4 分片：CODEC_CONFIG 作 init，其余按真实 PTS 交给 muxer。 */

    // ---------------------------------------------------------------- 内部通道文件

    /** App 内部通道文件：不是发现文件，环境里的 CLI 不读它，只有同 UID 的 App 进程读。 */

    // ---------------------------------------------------------------- 工具

    String randomToken(int bytes) {
        byte[] buffer = new byte[bytes];
        random.nextBytes(buffer);
        return Base64.encodeToString(buffer, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }


    /** 最小 HTTP/1.1 请求：命令是 POST + JSON body，状态和画面流是 GET + query，够控制面用。 */
}

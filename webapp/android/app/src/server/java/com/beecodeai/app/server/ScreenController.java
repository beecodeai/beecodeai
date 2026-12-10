package com.beecodeai.app.server;

import android.content.Context;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;

import com.beecodeai.vision.StreamServer;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * 虚拟屏幕的唯一状态与生命周期归属（App 主进程内存）。
 *
 * <p>状态只有一份：displayId / holder / expiresAt / 服务端口与 token。CLI 通过 LocalControlServer
 * 打进来，这里负责占用语义（超时、--force、被接管报占用）和虚拟屏幕服务的起停。
 */
public final class ScreenController {
    static final String TAG = "ScreenController";
    private static final long DEFAULT_TIMEOUT_MS = 30 * 60 * 1000L;

    final Context context;
    final File adbBinary;
    final File runtimeRoot;
    final File dataRoot;
    final String applicationId;

    private static volatile ScreenController instance;

    final Object lock = new Object();
    private int displayId = -1;
    private int width;
    private int height;
    private String holder;
    private long expiresAt;
    int servicePort;
    String serviceToken;
    Process serviceProcess;
    String workDir;
    private BrowserCoordinator browserCoordinator;

    /** 服务进程与 HTTP 控制面的实现；状态仍在本类。 */
    private final ScreenServiceClient service = new ScreenServiceClient(this);

    public void setBrowserCoordinator(BrowserCoordinator coordinator) {
        this.browserCoordinator = coordinator;
    }

    public int width() {
        synchronized (lock) {
            return width;
        }
    }

    public int height() {
        synchronized (lock) {
            return height;
        }
    }

    /** 全局唯一：DeviceRuntime 初始化，插件和 CLI 都读这一份。 */
    public static void init(Context context, File adbBinary, File runtimeRoot, File dataRoot) {
        if (instance == null) {
            synchronized (ScreenController.class) {
                if (instance == null) instance = new ScreenController(context, adbBinary, runtimeRoot, dataRoot);
            }
        }
    }

    public static ScreenController get() {
        return instance;
    }

    /** 页面只读的状态快照：不把 holder / 端口 / token 发到页面。 */
    public static final class Snapshot {
        public final String deviceState;
        public final String screenState;
        public final String browserState;

        Snapshot(String deviceState, String screenState, String browserState) {
            this.deviceState = deviceState;
            this.screenState = screenState;
            this.browserState = browserState;
        }
    }

    public Snapshot snapshot() {
        String screenState;
        if (android.os.Build.VERSION.SDK_INT < 33) {
            screenState = "unsupported";
        } else {
            screenState = isOpen() ? "on" : "off";
        }
        String deviceState = AdbController.state == null ? "disconnected" : AdbController.state;
        String browserState = browserCoordinator == null ? "unavailable" : browserCoordinator.state();
        return new Snapshot(deviceState, screenState, browserState);
    }

    /** 打开查看器：source=screen 走虚拟屏，source=browser 走 :browser。 */
    public String startViewer(String source) throws ScreenException {
        if ("browser".equals(source)) {
            return browserCoordinator == null ? null : browserCoordinator.startViewer();
        }
        return openScreenViewer(holderForViewer());
    }

    public void stopViewer(String source) {
        if ("browser".equals(source)) {
            if (browserCoordinator != null) browserCoordinator.stopViewer();
            return;
        }
        stopScreenViewer();
    }

    private String holderForViewer() {
        synchronized (lock) {
            return holder;
        }
    }

    public ScreenController(Context context, File adbBinary, File runtimeRoot, File dataRoot) {
        this.context = context;
        this.adbBinary = adbBinary;
        this.runtimeRoot = runtimeRoot;
        this.dataRoot = dataRoot;
        this.applicationId = context.getPackageName();
        this.workDir = "/data/local/tmp/beecodeai/" + applicationId;
        this.browserCoordinator = null;
    }

    public String workDir() {
        synchronized (lock) {
            return workDir;
        }
    }

    /**
     * 有没有虚拟屏（用于 display-id 返回 null）。
     *
     * 屏归服务进程所有：服务被系统杀了，屏也就没了。这里顺手把残留收掉，不让页面和 CLI
     * 拿到一个已经失效的 displayId（否则查看器一直报「画面没有连上」，包装器把命令发到不存在的屏）。
     */
    public boolean isOpen() {
        synchronized (lock) {
            if (displayId <= 0) return false;
            if (serviceProcess == null || !serviceProcess.isAlive()) {
                displayId = -1;
                holder = null;
                expiresAt = 0;
                servicePort = 0;
                serviceToken = null;
                return false;
            }
            return true;
        }
    }

    public String holder() {
        synchronized (lock) {
            return holder;
        }
    }

    public int displayId() {
        synchronized (lock) {
            return displayId;
        }
    }

    public long expiresAt() {
        synchronized (lock) {
            return expiresAt;
        }
    }

    /** acquire：没屏就建、有屏复用；同会话续期；别人占用要 --force。 */
    public int acquire(String who, long timeoutMs, boolean force) throws ScreenException {
        // 公共 + TRUSTED 屏要 Android 13；更低版本建出来也不是可信屏，第三方 App 会被弹回主屏，
        // 所以直接报不支持，让 Agent 改用物理屏，而不是起一个错的屏。
        if (android.os.Build.VERSION.SDK_INT < 33) {
            throw new ScreenException("ScreenUnsupported", "虚拟屏幕需要 Android 13 及以上");
        }
        // 没开设备控制时 adb 里没有这台设备；报「稍后重试」只会让 Agent 空转。
        if (!"connected".equals(AdbController.state)) {
            throw new ScreenException("DeviceNotConnected", "设备控制还没有连接");
        }
        synchronized (lock) {
            // 服务被系统杀了 → 屏也没了：清状态，下面重建（只探一次，不是每条命令都探）。
            if (displayId > 0 && !service.probe(servicePort)) {
                displayId = -1;
                holder = null;
                expiresAt = 0;
            }
            if (displayId > 0 && holder != null && !holder.equals(who)
                    && expiresAt > System.currentTimeMillis() && !force) {
                throw new ScreenException("ScreenBusy", "屏幕已被 " + holder + " 占用，剩余 "
                        + Math.max(0, expiresAt - System.currentTimeMillis()) / 1000 + " 秒");
            }
            if (displayId <= 0) {
                service.openService();
                displayId = callAcquire();
            }
            holder = who;
            expiresAt = System.currentTimeMillis() + (timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
            return displayId;
        }
    }

    /** release：只释放占用，屏留给下一个 Agent。非持有者返回 released=false，不报错。 */
    public boolean release(String who) {
        synchronized (lock) {
            if (holder == null || !holder.equals(who)) return false;
            holder = null;
            expiresAt = 0;
            return true;
        }
    }

    /** close：销毁屏并退出服务；非持有者报占用。 */
    public void close(String who) throws ScreenException {
        synchronized (lock) {
            if (displayId > 0 && holder != null && !holder.equals(who)) {
                throw new ScreenException("ScreenBusy", "屏幕已被 " + holder + " 占用");
            }
            if (displayId > 0) {
                try {
                    service.post("POST", "/api/screen/close", "{\"holder\":\"" + who + "\"}");
                } catch (Throwable error) {
                    Log.w(TAG, "close failed", error);
                }
            }
            displayId = -1;
            holder = null;
            expiresAt = 0;
            service.resetService();
        }
    }

    /** 当前帧 PNG；没有屏返回 null。 */
    public byte[] frame(String who) throws ScreenException {
        int port;
        String token;
        synchronized (lock) {
            if (displayId <= 0) return null;
            port = servicePort;
            token = serviceToken;
        }
        byte[] body = service.getBytes(port, "/api/screen/frame?token=" + token);
        return body;
    }

    /** 打开虚拟屏查看器：返回带票据的流地址（页面 video 直连）。 */
    private String openScreenViewer(String who) throws ScreenException {
        int port;
        String token;
        synchronized (lock) {
            if (displayId <= 0) return null;
            port = servicePort;
            token = serviceToken;
        }
        String body = service.post("POST", "/api/screen/viewer", "{\"holder\":\"" + who + "\"}");
        String ticket = service.json(body, "ticket");
        if (ticket == null) return null;
        return "http://127.0.0.1:" + port + "/api/screen/stream?ticket=" + ticket + "&token=" + token;
    }

    private void stopScreenViewer() {
        try {
            service.post("DELETE", "/api/screen/viewer", "{}");
        } catch (Throwable error) {
            Log.w(TAG, "stopViewer failed", error);
        }
    }

    private int callAcquire() throws ScreenException {
        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager manager = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
        manager.getDefaultDisplay().getRealMetrics(metrics);
        width = metrics.widthPixels;
        height = metrics.heightPixels;
        String body = service.post("POST", "/api/screen/acquire",
                "{\"width\":" + metrics.widthPixels + ",\"height\":" + metrics.heightPixels
                        + ",\"densityDpi\":" + metrics.densityDpi + "}");
        int id = StreamServer.intField(body, "displayId");
        if (id <= 0) throw new ScreenException("ScreenStartFailed", "虚拟屏幕没有建起来");
        return id;
    }

    /** 起服务：连不上就清本包残留、重拉、读端口和 token。只做一次重试。 */


    /** 本机服务停止：把屏、shell 侧的屏幕服务进程和推进去的 jar 一起收掉，状态回到没开过。 */
    public void shutdown() {
        synchronized (lock) {
            displayId = -1;
            holder = null;
            expiresAt = 0;
            service.resetService();
        }
        service.killStaleService();
    }

    /** 启动时清一次上次没走 onDestroy 的残留（App 进程被系统直接杀掉）。 */
    public void cleanupStale() {
        service.killStaleService();
    }

    /** 按包名锚定，只清本构建的进程和目录；另一个构建的屏不受影响。 */


    /** 所有 adb 调用都带运行时环境（HOME/PATH 等），否则 adb 会去建 termux 家目录并崩。 */










    /** 控制面业务错误：code 直接映射 CLI 退出码。 */
    public static final class ScreenException extends Exception {
        public final String code;

        public ScreenException(String code, String message) {
            super(message);
            this.code = code;
        }
    }
}

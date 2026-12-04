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
    private static final String TAG = "ScreenController";
    private static final long DEFAULT_TIMEOUT_MS = 30 * 60 * 1000L;

    private final Context context;
    private final File adbBinary;
    private final File runtimeRoot;
    private final File dataRoot;
    private final String applicationId;

    private static volatile ScreenController instance;

    private final Object lock = new Object();
    private int displayId = -1;
    private int width;
    private int height;
    private String holder;
    private long expiresAt;
    private int servicePort;
    private String serviceToken;
    private Process serviceProcess;
    private String workDir;
    private BrowserCoordinator browserCoordinator;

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

    /** 全局唯一：ServerRuntimeService.onCreate 初始化，插件和 CLI 都读这一份。 */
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
            if (displayId > 0 && !probe(servicePort)) {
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
                openService();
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
                    post("POST", "/api/screen/close", "{\"holder\":\"" + who + "\"}");
                } catch (Throwable error) {
                    Log.w(TAG, "close failed", error);
                }
            }
            displayId = -1;
            holder = null;
            expiresAt = 0;
            servicePort = 0;
            serviceToken = null;
            if (serviceProcess != null) {
                serviceProcess.destroy();
                serviceProcess = null;
            }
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
        byte[] body = getBytes(port, "/api/screen/frame?token=" + token);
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
        String body = post("POST", "/api/screen/viewer", "{\"holder\":\"" + who + "\"}");
        String ticket = json(body, "ticket");
        if (ticket == null) return null;
        return "http://127.0.0.1:" + port + "/api/screen/stream?ticket=" + ticket + "&token=" + token;
    }

    private void stopScreenViewer() {
        try {
            post("DELETE", "/api/screen/viewer", "{}");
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
        String body = post("POST", "/api/screen/acquire",
                "{\"width\":" + metrics.widthPixels + ",\"height\":" + metrics.heightPixels
                        + ",\"densityDpi\":" + metrics.densityDpi + "}");
        int id = StreamServer.intField(body, "displayId");
        if (id <= 0) throw new ScreenException("ScreenStartFailed", "虚拟屏幕没有建起来");
        return id;
    }

    /** 起服务：连不上就清本包残留、重拉、读端口和 token。只做一次重试。 */
    private void openService() throws ScreenException {
        if (servicePort > 0 && probe(servicePort)) return;
        cleanupService();
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                startService();
                return;
            } catch (Throwable error) {
                Log.w(TAG, "start service failed attempt=" + attempt, error);
                cleanupService();
            }
        }
        throw new ScreenException("ScreenStartFailed", "虚拟屏幕服务起不来");
    }

    private void cleanupService() {
        servicePort = 0;
        serviceToken = null;
        if (serviceProcess != null) {
            serviceProcess.destroy();
            serviceProcess = null;
        }
        killStaleService();
    }

    /** 本机服务停止：把屏、shell 侧的屏幕服务进程和推进去的 jar 一起收掉，状态回到没开过。 */
    public void shutdown() {
        synchronized (lock) {
            displayId = -1;
            holder = null;
            expiresAt = 0;
            servicePort = 0;
            serviceToken = null;
            if (serviceProcess != null) {
                serviceProcess.destroy();
                serviceProcess = null;
            }
        }
        killStaleService();
    }

    /** 启动时清一次上次没走 onDestroy 的残留（App 进程被系统直接杀掉）。 */
    public void cleanupStale() {
        killStaleService();
    }

    /** 按包名锚定，只清本构建的进程和目录；另一个构建的屏不受影响。 */
    private void killStaleService() {
        String target = readAdbTarget();
        runShell(target, "pkill -f 'screen-service-" + applicationId + "$'");
        runShell(target, "rm -rf /data/local/tmp/beecodeai/" + applicationId);
    }

    private void runShell(String target, String command) {
        try {
            List<String> args = new ArrayList<>();
            args.add(adbBinary.getAbsolutePath());
            if (target != null) {
                args.add("-s");
                args.add(target);
            }
            args.add("shell");
            args.add(command);
            Process process = adb(args);
            if (!process.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)) process.destroyForcibly();
        } catch (Throwable error) {
            Log.w(TAG, "adb shell failed: " + command, error);
        }
    }

    /** 所有 adb 调用都带运行时环境（HOME/PATH 等），否则 adb 会去建 termux 家目录并崩。 */
    private Process adb(List<String> args) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(args);
        builder.redirectErrorStream(true);
        builder.environment().putAll(ServerRuntimeService.runtimeEnvironment(runtimeRoot, dataRoot));
        return builder.start();
    }

    private String readAdbTarget() {
        File file = new File(new File(dataRoot, "home/.beecodeai"), "adb-target");
        if (!file.isFile()) return null;
        try {
            String text = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            return text.isEmpty() ? null : text;
        } catch (Throwable error) {
            return null;
        }
    }

    private void startService() throws Exception {
        pushJar();
        List<String> command = new ArrayList<>();
        command.add(adbBinary.getAbsolutePath());
        String target = readAdbTarget();
        if (target != null) {
            command.add("-s");
            command.add(target);
        }
        command.add("shell");
        command.add("CLASSPATH=" + workDir + "/screen-service.jar app_process /system/bin "
                + "com.beecodeai.vision.ScreenService --port 0 --name screen-service-" + applicationId);
        Process process = adb(command);
        BufferedReader reader = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
        long deadline = SystemClock.elapsedRealtime() + 15_000;
        int port = 0;
        String token = null;
        while (SystemClock.elapsedRealtime() < deadline) {
            String line = reader.readLine();
            if (line == null) break;
            Log.i(TAG, "service: " + line);
            int portAt = line.indexOf("SCREEN_SERVICE_PORT=");
            if (portAt >= 0) port = Integer.parseInt(line.substring(portAt + "SCREEN_SERVICE_PORT=".length()).trim());
            int tokenAt = line.indexOf("SCREEN_SERVICE_TOKEN=");
            if (tokenAt >= 0) token = line.substring(tokenAt + "SCREEN_SERVICE_TOKEN=".length()).trim();
            if (port > 0 && token != null) break;
        }
        if (port <= 0 || token == null) {
            process.destroy();
            throw new IllegalStateException("service did not print port/token");
        }
        serviceProcess = process;
        servicePort = port;
        serviceToken = token;
        // 拿到端口和 token 后继续把服务的 stdout 读到日志里：出片帧数、异常都从这里出来，
        // 不读的话管道写满后服务会被阻塞，也看不到任何诊断信息。
        final BufferedReader tail = reader;
        Thread pump = new Thread(() -> {
            try {
                String line;
                while ((line = tail.readLine()) != null) Log.i(TAG, "service: " + line);
            } catch (Throwable ignored) {
                // 服务退出，管道关闭
            }
        }, "screen-service-log");
        pump.setDaemon(true);
        pump.start();
    }

    private void pushJar() throws Exception {
        File cache = new File(context.getCacheDir(), "screen-service.jar");
        try (InputStream in = context.getAssets().open("android/screen-service.jar");
                OutputStream out = new FileOutputStream(cache)) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        }
        List<String> command = new ArrayList<>();
        command.add(adbBinary.getAbsolutePath());
        String target = readAdbTarget();
        if (target != null) {
            command.add("-s");
            command.add(target);
        }
        command.add("shell");
        command.add("mkdir -p " + workDir + " && echo ok");
        adb(command).waitFor();
        List<String> push = new ArrayList<>();
        push.add(adbBinary.getAbsolutePath());
        if (target != null) {
            push.add("-s");
            push.add(target);
        }
        push.add("push");
        push.add(cache.getAbsolutePath());
        push.add(workDir + "/screen-service.jar");
        adb(push).waitFor();
    }

    private boolean probe(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 500);
            return true;
        } catch (Throwable error) {
            return false;
        }
    }

    private String post(String method, String path, String body) throws ScreenException {
        int port;
        String token;
        synchronized (lock) {
            port = servicePort;
            token = serviceToken;
        }
        if (port <= 0) throw new ScreenException("ScreenStartFailed", "虚拟屏幕服务没有启动");
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + port + path).openConnection();
            connection.setRequestMethod(method);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(5000);
            if (body != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            String text = readAll(in);
            if (status >= 400) {
                String code = json(text, "code");
                String message = json(text, "message");
                throw new ScreenException(code != null ? code : "ScreenStartFailed",
                        message != null ? message : "控制面返回 " + status);
            }
            return text;
        } catch (ScreenException error) {
            throw error;
        } catch (Throwable error) {
            throw new ScreenException("ScreenStartFailed", "连不上虚拟屏幕服务：" + error);
        }
    }

    private byte[] getBytes(int port, String path) throws ScreenException {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + port + path).openConnection();
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(5000);
            int status = connection.getResponseCode();
            try (InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                if (status >= 400) throw new ScreenException("ScreenStartFailed", "取帧失败：" + status);
                return readAllBytes(in);
            }
        } catch (ScreenException error) {
            throw error;
        } catch (Throwable error) {
            throw new ScreenException("ScreenStartFailed", "取帧失败：" + error);
        }
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        return new String(readAllBytes(in), StandardCharsets.UTF_8);
    }

    private static byte[] readAllBytes(InputStream in) throws Exception {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        return out.toByteArray();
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

    /** 控制面业务错误：code 直接映射 CLI 退出码。 */
    public static final class ScreenException extends Exception {
        public final String code;

        public ScreenException(String code, String message) {
            super(message);
            this.code = code;
        }
    }
}

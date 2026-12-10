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
import android.view.Display;
import android.graphics.PixelFormat;

/**
 * 浏览器 控制面命令语义 的实现。状态与锁仍在 AgentBrowserService（本类持 owner 引用），
 * 拆分前后同一把 stateLock、同一个 manager 线程。
 */
final class BrowserCommands {
    private final AgentBrowserService owner;

    BrowserCommands(AgentBrowserService owner) {
        this.owner = owner;
    }

    JSONObject dispatch(BrowserControlProtocol.Request request) throws BrowserControlProtocol.ApiException, org.json.JSONException {
        if (request.path == null) {
            throw new BrowserControlProtocol.ApiException(400, "InvalidParams", "无效的请求路径", null);
        }
        if (!owner.supported) {
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnsupported",
                    "当前系统版本不支持隐藏浏览器（需要 Android 9+）", null);
        }
        // 任何控制面请求都算「马上要用」：先把空闲计时刷新掉，再让排队中的空闲关闭自行放弃。
        owner.markTraffic();
        switch (request.path) {
            case "/api/browser/start": {
                request.requireOnly("width", "height");
                // 不带 = 不要求尺寸：有实例就复用，没有才按屏幕建。start 是显式动作，不查 owner.holder。
                ensureViewport(request.optionalPositiveInt("width"), request.optionalPositiveInt("height"));
                return startResult();
            }
            case "/api/browser/acquire": {
                request.requireOnly("holder", "timeoutMs", "force", "width", "height");
                String caller = request.requireNonEmptyString("holder");
                long timeout = request.optionalPositiveLong("timeoutMs", AgentBrowserService.DEFAULT_TIMEOUT_MS);
                boolean force = request.optionalBoolean("force", false);
                Integer width = request.optionalPositiveInt("width");
                Integer height = request.optionalPositiveInt("height");
                // 先把占用判掉：别人占着就直接报错，不能为了换尺寸把别人的实例拆了。
                ensureFreeForAcquire(caller, force);
                ensureViewport(width, height);
                return acquireResult(caller, timeout, force);
            }
            case "/api/browser/release": {
                request.requireOnly("holder", "close");
                String caller = request.requireNonEmptyString("holder");
                boolean close = request.optionalBoolean("close", false);
                return releaseResult(caller, close);
            }
            case "/api/browser/close": {
                request.requireOnly();
                owner.instance.closeInstance();
                JSONObject result = new JSONObject();
                result.put("closed", true);
                return result;
            }
            case "/api/browser/viewer/on": {
                // 给当前实例的虚拟屏接编码器；页面拿 ticket + 控制端口直连 /api/browser/stream。
                request.requireOnly();
                return owner.viewer.startViewer();
            }
            case "/api/browser/viewer/off": {
                request.requireOnly();
                owner.viewer.stopViewer();
                JSONObject result = new JSONObject();
                result.put("viewer", "off");
                return result;
            }
            default:
                throw new BrowserControlProtocol.ApiException(400, "InvalidParams", "未知接口：" + request.path, null);
        }
    }

    JSONObject startResult() throws BrowserControlProtocol.ApiException, org.json.JSONException {
        synchronized (owner.stateLock) {
            JSONObject result = new JSONObject();
            result.put("url", currentUrlLocked());
            result.put("holder", owner.holder == null ? JSONObject.NULL : owner.holder);
            putViewportLocked(result);
            return result;
        }
    }

    /** 响应带实例的实际视口（CSS）：只带一边时另一边是沿用的，调用方得知道最终值。 */
    void putViewportLocked(JSONObject result) throws org.json.JSONException {
        BrowserViewport current = owner.viewport;
        result.put("width", current == null ? JSONObject.NULL : current.cssWidth);
        result.put("height", current == null ? JSONObject.NULL : current.cssHeight);
    }

    JSONObject acquireResult(String caller, long timeout, boolean force) throws BrowserControlProtocol.ApiException, org.json.JSONException {
        long now = SystemClock.elapsedRealtime();
        synchronized (owner.stateLock) {
            // --force 是「确认对方不用了」的显式接管，和 screen 的语义一致。
            boolean heldByOther = !force && owner.holder != null && !owner.holder.equals(caller) && now < owner.holderExpiresAt;
            if (heldByOther) {
                JSONObject data = new JSONObject();
                data.put("holder", owner.holder);
                data.put("expiresAt", owner.holderExpiresAtEpoch);
                throw new BrowserControlProtocol.ApiException(400, "BrowserBusy", "实例已被占用：" + owner.holder, data);
            }
            owner.holder = caller;
            owner.holderTimeoutMs = timeout;
            owner.holderExpiresAt = now + timeout;
            owner.holderExpiresAtEpoch = System.currentTimeMillis() + timeout;
            owner.lastTrafficAt = now;
            JSONObject result = new JSONObject();
            result.put("url", currentUrlLocked());
            result.put("holder", owner.holder);
            result.put("expiresAt", owner.holderExpiresAtEpoch);
            putViewportLocked(result);
            return result;
        }
    }

    JSONObject releaseResult(String caller, boolean close) throws org.json.JSONException {
        if (close) {
            owner.instance.closeInstance();
            JSONObject result = new JSONObject();
            result.put("released", true);
            result.put("closed", true);
            result.put("holder", JSONObject.NULL);
            result.put("expiresAt", JSONObject.NULL);
            return result;
        }
        synchronized (owner.stateLock) {
            boolean released = owner.holder != null && owner.holder.equals(caller);
            JSONObject result = new JSONObject();
            if (released) {
                owner.holder = null;
                owner.holderExpiresAt = 0;
                owner.holderExpiresAtEpoch = 0;
                // 从释放这一刻开始算空闲：不能拿很久以前的流量时间立刻判空闲关闭。
                owner.lastTrafficAt = SystemClock.elapsedRealtime();
                result.put("holder", JSONObject.NULL);
                result.put("expiresAt", JSONObject.NULL);
            } else {
                result.put("holder", owner.holder == null ? JSONObject.NULL : owner.holder);
                result.put("expiresAt", owner.holder == null ? JSONObject.NULL : owner.holderExpiresAtEpoch);
            }
            result.put("released", released);
            result.put("closed", false);
            return result;
        }
    }

    String currentUrlLocked() throws BrowserControlProtocol.ApiException, org.json.JSONException {
        if (owner.bridge == null || owner.instanceToken == null) {
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "浏览器实例没有就绪", null);
        }
        return "ws://127.0.0.1:" + owner.bridge.port() + "/devtools/browser?token=" + owner.instanceToken;
    }

    /**
     * 确保实例存在、且视口是这次要的尺寸；尺寸不同就重建。
     *
     * <p>先算目标视口再动手：请求超限要在拆实例之前报错，不能为一个非法请求把正在用的实例拆掉。
     * 调用方不要持锁，且必须在 manager 线程上。
     */
    void ensureViewport(Integer requestCssWidth, Integer requestCssHeight) throws BrowserControlProtocol.ApiException {
        BrowserViewport.EncoderProbe probe = BrowserEncoderProbe.probe();
        BrowserViewport current = owner.instance.instanceUsable() ? owner.viewport : null;
        BrowserViewport target = BrowserViewport.resolve(
                current, requestCssWidth, requestCssHeight, screenViewport(), probe, AgentBrowserService.VIEWER_FPS);
        if (current != null && target.sameSize(current)) return;
        BrowserViewport.ProbeResult result = probe.probe(target.physicalWidth(), target.physicalHeight(), AgentBrowserService.VIEWER_FPS);
        if (!BrowserViewport.allowed(result)) {
            // 尺寸是用户显式给的才对不上：此时不建实例，原实例（如果有）保持不动。
            throw new BrowserControlProtocol.ApiException(400, "InvalidParams", target.describeLimit(AgentBrowserService.VIEWER_FPS), null);
        }
        if (result == BrowserViewport.ProbeResult.PROBE_FAILED) {
            // 试编本身没跑起来（codec 忙 / 没有编码器）：放行，真编不出来由 viewer/on 报。
            Log.w(AgentBrowserService.TAG, "viewport probe failed, allowing " + target + " (viewer/on 会给出真实结果)");
        }
        owner.instance.closeInstance();
        owner.instance.createInstance(target);
    }

    /** acquire 的协作检查：别人占着（还没过期）就报占用。start / close 是显式动作，不走这里。 */
    void ensureFreeForAcquire(String caller, boolean force) throws BrowserControlProtocol.ApiException, org.json.JSONException {
        if (force) return;
        String other;
        long expiresAt;
        synchronized (owner.stateLock) {
            boolean heldByOther = owner.holder != null && !owner.holder.equals(caller) && SystemClock.elapsedRealtime() < owner.holderExpiresAt;
            other = heldByOther ? owner.holder : null;
            expiresAt = owner.holderExpiresAtEpoch;
        }
        if (other == null) return;
        JSONObject data = new JSONObject();
        data.put("holder", other);
        data.put("expiresAt", expiresAt);
        throw new BrowserControlProtocol.ApiException(400, "BrowserBusy", "实例已被占用：" + other, data);
    }

    /** 手机屏幕的物理分辨率 → 默认视口（CSS = 物理 ÷ 2）。不跟随系统的显示尺寸 Override。 */
    private BrowserViewport screenViewport() {
        DisplayManager manager = (DisplayManager) owner.getSystemService(Context.DISPLAY_SERVICE);
        Display display = manager == null ? null : manager.getDisplay(Display.DEFAULT_DISPLAY);
        Display.Mode mode = display == null ? null : display.getMode();
        if (mode == null) {
            Log.w(AgentBrowserService.TAG, "display mode unavailable, falling back to 390x844");
            return BrowserViewport.ofCss(390, 844);
        }
        return BrowserViewport.ofScreen(mode.getPhysicalWidth(), mode.getPhysicalHeight());
    }
}

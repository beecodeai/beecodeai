package com.beecodeai.app.server;

import android.app.Presentation;
import android.app.Service;
import android.content.Context;
import android.graphics.Point;
import android.hardware.display.VirtualDisplay;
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
import com.beecodeai.vision.Fmp4Muxer;
import java.util.concurrent.CountDownLatch;
import android.graphics.PixelFormat;
import com.beecodeai.vision.StreamServer;
import java.nio.ByteBuffer;
import android.media.MediaCodecInfo;

/**
 * 浏览器 H.264 查看器 的实现。状态与锁仍在 AgentBrowserService（本类持 owner 引用），
 * 拆分前后同一把 stateLock、同一个 manager 线程。
 */
final class BrowserViewer {
    private final AgentBrowserService owner;

    BrowserViewer(AgentBrowserService owner) {
        this.owner = owner;
    }

    /**
     * 给当前实例的虚拟屏接上 H.264 编码器，返回页面拉流用的票据。
     *
     * <p>只给已就绪的实例开画面：查看器是「看一眼」，没实例就报错让页面进空态，不顺手建 WebView。
     */
    JSONObject startViewer() throws BrowserControlProtocol.ApiException, org.json.JSONException {
        VirtualDisplay display;
        BrowserDisplayOutput output;
        boolean ready;
        synchronized (owner.stateLock) {
            display = owner.virtualDisplay;
            output = owner.displayOutput;
            ready = owner.webView != null && owner.bridge != null && owner.instanceToken != null && !owner.instanceDead;
        }
        if (!ready || display == null || output == null) {
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "浏览器实例没有就绪", null);
        }
        // 编码线程可能已经因为编码器异常退出了：这种情况别再发一条没有画面的流，先收干净重建。
        if (owner.viewerOn && (owner.encoderThread == null || !owner.encoderThread.isAlive())) owner.viewer.stopViewer();
        if (!owner.viewerOn) startEncoder();
        // 送帧已启动、手上至少有一帧才发票据；等不到就关流报错，让页面走「画面没有连上 + 重试」，
        // 而不是交出一条永远没有画面的流、页面停在「正在连接画面」。
        if (!output.awaitReady(AgentBrowserService.VIEWER_INIT_WAIT_MS)) {
            owner.viewer.stopViewer();
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "画面没有连上", null);
        }
        String ticket = StreamServer.randomToken();
        owner.viewerTicket = ticket;
        owner.streamServer.setTicket(ticket);
        JSONObject result = new JSONObject();
        result.put("ticket", ticket);
        result.put("port", owner.controlServer.port());
        result.put("token", owner.controlToken);
        return result;
    }

    /**
     * 建编码器 + drain 线程，并让画面输出开始往编码器输入面送帧。
     *
     * <p>编码器一建出来就登记到字段上：中间任何一步失败，{@link #stopViewer()} 都能把它释放掉，
     * 不留半套编码器 / 输入面。必须在 manager 线程上调用。
     */
    void startEncoder() throws BrowserControlProtocol.ApiException {
        MediaCodec codec = null;
        Surface surface = null;
        try {
            BrowserViewport current = owner.viewport;
            if (current == null) throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "浏览器实例没有就绪", null);
            MediaFormat format = BrowserEncoderProbe.encoderFormat(current.physicalWidth(), current.physicalHeight(), AgentBrowserService.VIEWER_FPS);
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
            owner.encoder = codec;
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            surface = codec.createInputSurface();
            owner.encoderSurface = surface;
            codec.start();
            // 新时间线从 0 开始：上一个查看器缓存的分片和票据都要丢掉，否则新客户端会先补发旧关键帧。
            owner.streamServer.closeClients();
            Fmp4Muxer muxer = new Fmp4Muxer(current.physicalWidth(), current.physicalHeight(), owner.streamServer);
            EncoderPipeline pipeline = new EncoderPipeline(codec, muxer);
            owner.encoderThread = pipeline;
            pipeline.start();
            // 不动虚拟屏的输出面（一直是 SurfaceTexture），由 GL 线程把最新一帧画到编码器输入面。
            owner.displayOutput.start(surface);
            owner.viewerOn = true;
            // 等 init 就绪再把票据交出去（见 AgentBrowserService.VIEWER_INIT_WAIT_MS）；等不到就照常返回，
            // 页面拿到的仍是同一条流，只是少了这层保护。
            if (!pipeline.awaitConfigured(AgentBrowserService.VIEWER_INIT_WAIT_MS)) {
                Log.w(AgentBrowserService.TAG, "encoder init not ready in " + AgentBrowserService.VIEWER_INIT_WAIT_MS + "ms");
            }
        } catch (Throwable error) {
            owner.viewer.stopViewer();
            throw new BrowserControlProtocol.ApiException(400, "BrowserUnavailable", "启动画面编码失败：" + BrowserControlProtocol.describe(error), null);
        }
    }

    /**
     * 停查看器：停送帧、停编码器、清 viewer 标志、作废票据。
     *
     * <p>必须在 manager 线程上调用；viewer/off、流断开、实例关闭都走这里，重复调用无害。
     */
    void stopViewer() {
        boolean wasOn = owner.viewerOn || owner.encoder != null || owner.encoderSurface != null || owner.encoderThread != null;
        owner.viewerOn = false;
        owner.viewerTicket = null;
        Thread thread = owner.encoderThread;
        owner.encoderThread = null;
        MediaCodec codec = owner.encoder;
        owner.encoder = null;
        Surface surface = owner.encoderSurface;
        owner.encoderSurface = null;
        // 先关客户端再停编码器：客户端线程在 serveStream 里等分片，不关会一直挂到超时。
        // closeClients 同时作废票据、丢掉缓存的 init / 分片。
        owner.streamServer.closeClients();
        // 再停送帧并等 GL 线程把窗口面拆掉，最后才释放编码器输入面：反过来的话 GL 线程可能还在往上画。
        BrowserDisplayOutput output = owner.displayOutput;
        if (output != null) output.stopAndWait(AgentBrowserService.ENCODER_JOIN_MS);
        if (thread != null) {
            thread.interrupt();
            try {
                thread.join(AgentBrowserService.ENCODER_JOIN_MS);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            }
        }
        if (codec != null) {
            try {
                codec.stop();
            } catch (Throwable error) {
                Log.w(AgentBrowserService.TAG, "stop encoder failed", error);
            }
            try {
                codec.release();
            } catch (Throwable error) {
                Log.w(AgentBrowserService.TAG, "release encoder failed", error);
            }
        }
        if (surface != null) {
            try {
                surface.release();
            } catch (Throwable error) {
                Log.w(AgentBrowserService.TAG, "release encoder surface failed", error);
            }
        }
        if (!wasOn) return;
        synchronized (owner.stateLock) {
            // 观看期间不算空闲：viewer/off 或流断开后从这一刻重新计 5 分钟。
            owner.lastTrafficAt = SystemClock.elapsedRealtime();
        }
    }

    /**
     * 流断开（页面崩溃 / 关页面）后的收尾：页面调不到 viewer/off，必须由源端自己停。
     *
     * <p>回调在 StreamServer 的锁里跑，这里不能等 manager 线程（viewer 收尾要拿同一把锁），
     * 只能把收尾排进队列。
     */
    void onViewerStreamClosed() {
        if (!owner.viewerOn) return;
        Log.i(AgentBrowserService.TAG, "viewer stream closed");
        try {
            owner.manager.execute(() -> {
                if (owner.viewerOn) owner.viewer.stopViewer();
            });
        } catch (Throwable error) {
            Log.w(AgentBrowserService.TAG, "queue viewer stop failed", error);
        }
    }

    /** 编码器输出 → fMP4 分片：CODEC_CONFIG 作 init，其余按真实 PTS 交给 muxer。 */
    private static final class EncoderPipeline extends Thread {
        private final MediaCodec codec;
        private final Fmp4Muxer muxer;
        /** init（SPS/PPS）已经交给 muxer：到这之后接入的客户端才能补发 moov。 */
        private final CountDownLatch configured = new CountDownLatch(1);

        EncoderPipeline(MediaCodec codec, Fmp4Muxer muxer) {
            super("bee-browser-encoder");
            this.codec = codec;
            this.muxer = muxer;
            setDaemon(true);
        }

        boolean awaitConfigured(long millis) {
            try {
                return configured.await(millis, TimeUnit.MILLISECONDS);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                return false;
            }
        }

        @Override
        public void run() {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            while (!isInterrupted()) {
                try {
                    int index = codec.dequeueOutputBuffer(info, 200_000L);
                    if (index < 0) continue;
                    ByteBuffer buffer = codec.getOutputBuffer(index);
                    if (buffer != null && info.size > 0) {
                        buffer.position(info.offset);
                        buffer.limit(info.offset + info.size);
                        byte[] data = new byte[info.size];
                        buffer.get(data);
                        boolean config = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                        if (config) {
                            muxer.setCodecConfig(data);
                            configured.countDown();
                        } else {
                            boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                            // 同虚拟屏：时间戳取单调时钟，不依赖编码器给的 PTS。
                            muxer.addSample(data, SystemClock.elapsedRealtimeNanos() / 1000L, key);
                            // 有的编码器把 SPS/PPS 内联在关键帧里，muxer 在这条样本里建 init。
                            if (key) configured.countDown();
                        }
                    }
                    codec.releaseOutputBuffer(index, false);
                } catch (IllegalStateException stopped) {
                    // 编码器已被 stop/release：正常收尾路径。
                    return;
                } catch (Throwable error) {
                    Log.w(AgentBrowserService.TAG, "encoder drain failed", error);
                    return;
                }
            }
        }
    }
}

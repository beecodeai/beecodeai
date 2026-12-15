package com.beecodeai.vision;

import android.content.Context;
import android.content.ContextWrapper;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Surface;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.net.Socket;

/**
 * 虚拟屏幕服务：以 shell 身份建一块 PUBLIC|TRUSTED 虚拟屏，提供取帧、实时 fMP4 流和查看器切换。
 *
 * <p>运行在独立 shell 进程里（App 用 bundled adb 拉起，参数 --port 0 --name screen-service-&lt;applicationId&gt;）。
 * 启动时自己生成 token 并在 stdout 打印端口和 token，App 读取。
 *
 * <p>命令面：POST /api/screen/acquire、POST /api/screen/close、GET /api/screen/frame、
 * POST /api/screen/viewer、DELETE /api/screen/viewer、GET /api/screen/stream?ticket=。
 * 没有 /status：App 连不上就清残留、重拉、重试一次。
 */
public final class ScreenService {
    /**
     * PUBLIC(1) | PRESENTATION(2) | OWN_CONTENT_ONLY(8) | DESTROY_CONTENT_ON_REMOVAL(256) | TRUSTED(1024)。
     *
     * 必须带 OWN_CONTENT_ONLY：只是去掉 AUTO_MIRROR 不够——Android 14 起这块标志位已经不起作用，
     * 没有自己内容的虚拟屏仍然会镜像默认屏，查看器里看到的是用户自己的手机（开在物理屏上还会镜像套镜像）。
     * 带上 OWN_CONTENT_ONLY 后，没有 App 落在这块屏上时可能收不到首帧，不会冒充用户的屏幕。
     */
    private static final int DISPLAY_FLAGS = 0x50B;
    private static final int FPS = 30;
    private static final int BITRATE = 2_000_000;

    private static final Object lock = new Object();
    private static DisplayManager manager;
    private static VirtualDisplay display;
    private static ImageReader raw;
    private static HandlerThread frameThread;
    private static volatile Bitmap lastFrame;
    private static volatile long lastFrameAt;
    private static volatile int displayId = -1;
    private static int width = 1220;
    private static int height = 2712;
    private static int densityDpi = 480;

    private static MediaCodec codec;
    private static Surface codecSurface;
    private static volatile boolean viewerOn;
    private static EncoderPipeline pipeline;
    private static String ticket;
    private static StreamServer stream;

    public static void main(String[] args) {
        Looper.prepareMainLooper();
        int port = 0;
        String name = "screen-service";
        for (int i = 0; i < args.length - 1; i++) {
            if ("--port".equals(args[i])) port = Integer.parseInt(args[i + 1]);
            if ("--name".equals(args[i])) name = args[i + 1];
        }
        try {
            manager = newDisplayManager();
            startFrameReader();
            String token = StreamServer.randomToken();
            stream = new StreamServer(ScreenService::route);
            stream.setOnStreamClosed(ScreenService::onStreamClosed);
            int bound = stream.start(port, token);
            System.out.println("SCREEN_SERVICE_NAME=" + name);
            System.out.println("SCREEN_SERVICE_PORT=" + bound);
            System.out.println("SCREEN_SERVICE_TOKEN=" + token);
            System.out.flush();
            Looper.loop();
        } catch (Throwable error) {
            System.out.println("SCREEN_SERVICE_FAILED=" + error);
            error.printStackTrace(System.out);
            System.out.flush();
            System.exit(1);
        }
    }

    private static DisplayManager newDisplayManager() throws Exception {
        Class<?> activityThread = Class.forName("android.app.ActivityThread");
        Method systemMain = activityThread.getDeclaredMethod("systemMain");
        Object thread = systemMain.invoke(null);
        Method getSystemContext = activityThread.getDeclaredMethod("getSystemContext");
        Context system = (Context) getSystemContext.invoke(thread);
        Context shell = new ContextWrapper(system) {
            @Override public String getPackageName() { return "com.android.shell"; }
            @Override public String getOpPackageName() { return "com.android.shell"; }
            @Override public Context getApplicationContext() { return this; }
        };
        Constructor<DisplayManager> constructor = DisplayManager.class.getDeclaredConstructor(Context.class);
        constructor.setAccessible(true);
        return constructor.newInstance(shell);
    }

    private static void startFrameReader() {
        frameThread = new HandlerThread("screen-frames");
        frameThread.start();
        raw = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
        raw.setOnImageAvailableListener(reader -> {
            Image image = null;
            try {
                image = reader.acquireLatestImage();
                if (image == null) return;
                lastFrame = toBitmap(image);
                lastFrameAt = SystemClock.elapsedRealtime();
            } catch (Throwable error) {
                System.out.println("SCREEN_FRAME_ERROR=" + error);
            } finally {
                if (image != null) image.close();
            }
        }, new Handler(frameThread.getLooper()));
    }

    private static void route(Socket socket, String method, String path, String query, String request,
            InputStream in) throws Exception {
        if (!stream.authorized(request, query)) {
            StreamServer.respondJson(socket, "401 Unauthorized",
                    "{\"code\":\"AuthenticationRequired\",\"message\":\"token mismatch\"}");
            return;
        }
        if (path.startsWith("/api/screen/acquire")) {
            String body = StreamServer.readBody(in, request, new byte[8192]);
            int id = acquire(StreamServer.intField(body, "width"), StreamServer.intField(body, "height"),
                    StreamServer.intField(body, "densityDpi"));
            StreamServer.respondJson(socket, "200 OK",
                    "{\"displayId\":" + id + ",\"width\":" + width + ",\"height\":" + height
                            + ",\"holder\":null,\"expiresAt\":0}");
            return;
        }
        if (path.startsWith("/api/screen/close")) {
            StreamServer.respondJson(socket, "200 OK", "{\"closed\":true}");
            new Thread(() -> {
                try { Thread.sleep(150); } catch (InterruptedException ignored) { }
                closeScreen();
                System.out.println("SCREEN_SERVICE_EXIT");
                System.out.flush();
                System.exit(0);
            }).start();
            return;
        }
        if (path.startsWith("/api/screen/frame")) {
            byte[] png = capturePng();
            if (png == null) {
                StreamServer.respondJson(socket, "503 Service Unavailable",
                        "{\"code\":\"ScreenNoFrame\",\"message\":\"尚未收到虚拟屏画面。如果还没打开应用，请先在虚拟屏上打开应用再截图\"}");
            } else {
                StreamServer.respondBytes(socket, "200 OK", "image/png", png);
            }
            return;
        }
        if (path.startsWith("/api/screen/viewer")) {
            if ("POST".equals(method)) {
                String newTicket = startViewer();
                StreamServer.respondJson(socket, "200 OK", "{\"ticket\":\"" + newTicket + "\"}");
            } else {
                synchronized (lock) { stopViewerLocked(); }
                StreamServer.respondJson(socket, "200 OK", "{\"viewer\":\"off\"}");
            }
            return;
        }
        if (path.startsWith("/api/screen/stream")) {
            stream.serveStream(socket, query);
            return;
        }
        StreamServer.respondJson(socket, "404 Not Found",
                "{\"code\":\"InvalidParams\",\"message\":\"unknown path\"}");
    }

    /** 建屏；已经有屏就返回同一块。 */
    private static synchronized int acquire(int w, int h, int dpi) throws Exception {
        if (display != null) return displayId;
        width = w > 0 ? w : width;
        height = h > 0 ? h : height;
        densityDpi = dpi > 0 ? dpi : densityDpi;
        if (raw == null || raw.getWidth() != width || raw.getHeight() != height) {
            if (raw != null) raw.close();
            startFrameReader();
        }
        display = manager.createVirtualDisplay("screen-service", width, height, densityDpi,
                raw.getSurface(), DISPLAY_FLAGS);
        displayId = display.getDisplay().getDisplayId();
        System.out.println("SCREEN_DISPLAY_ID=" + displayId + " size=" + width + "x" + height);
        System.out.flush();
        return displayId;
    }

    private static synchronized void closeScreen() {
        stopViewerLocked();
        if (display != null) {
            display.release();
            display = null;
        }
        displayId = -1;
        lastFrame = null;
    }

    /** 打开查看器：显示面切到编码器输入面，返回票据。 */
    private static synchronized String startViewer() throws Exception {
        if (display == null) throw new IllegalStateException("no display");
        if (!viewerOn) {
            // 奇数边可能让 AVC 编码器启动后无法出帧。只对齐视频尺寸，保留原屏的截图和操作坐标。
            int videoWidth = width - width % 2;
            int videoHeight = height - height % 2;
            MediaFormat format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, videoWidth, videoHeight);
            format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
            format.setInteger(MediaFormat.KEY_BIT_RATE, BITRATE);
            format.setInteger(MediaFormat.KEY_FRAME_RATE, FPS);
            format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            codecSurface = codec.createInputSurface();
            codec.start();
            pipeline = new EncoderPipeline(codec, videoWidth, videoHeight, stream);
            pipeline.start();
            display.setSurface(codecSurface);
            viewerOn = true;
            // 画面静止时 SurfaceFlinger 不会主动合成，编码器一帧都收不到。切到取帧面再切回来，
            // 逼一次合成，让查看器打开时立刻有首帧；之后界面变化会照常出帧。
            if (raw != null) {
                display.setSurface(raw.getSurface());
                try { Thread.sleep(60); } catch (InterruptedException ignored) { }
                display.setSurface(codecSurface);
            }
        }
        ticket = StreamServer.randomToken();
        stream.setTicket(ticket);
        return ticket;
    }

    private static synchronized void stopViewerLocked() {
        viewerOn = false;
        ticket = null;
        if (pipeline != null) {
            pipeline.shutdown();
            pipeline = null;
        }
        if (codec != null) {
            try { codec.stop(); } catch (Throwable ignored) { }
            try { codec.release(); } catch (Throwable ignored) { }
            codec = null;
        }
        if (codecSurface != null) {
            codecSurface.release();
            codecSurface = null;
        }
        if (display != null && raw != null) display.setSurface(raw.getSurface());
        stream.closeClients();
    }

    /** 查看器断开时自己收尾，不依赖页面调 stopViewer。 */
    private static void onStreamClosed() {
        synchronized (lock) {
            if (!viewerOn) return;
            stopViewerLocked();
            System.out.println("SCREEN_VIEWER_CLOSED_BY_STREAM");
            System.out.flush();
        }
    }

    /** 取一帧当前画面；查看器开着时临时切回取帧面，取完切回去。 */
    private static byte[] capturePng() {
        boolean wasViewer;
        synchronized (lock) {
            wasViewer = viewerOn;
            if (wasViewer && display != null && raw != null) display.setSurface(raw.getSurface());
        }
        long before = lastFrameAt;
        long started = SystemClock.elapsedRealtime();
        Bitmap bitmap = null;
        while (SystemClock.elapsedRealtime() - started < 1500) {
            if (lastFrame != null && lastFrameAt > before) {
                bitmap = lastFrame;
                break;
            }
            try { Thread.sleep(10); } catch (InterruptedException ignored) { }
        }
        if (bitmap == null) bitmap = lastFrame;
        byte[] png = null;
        if (bitmap != null) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out);
            png = out.toByteArray();
        }
        if (wasViewer) {
            synchronized (lock) {
                if (viewerOn && display != null && codecSurface != null) display.setSurface(codecSurface);
            }
        }
        return png;
    }

    private static Bitmap toBitmap(Image image) {
        Image.Plane plane = image.getPlanes()[0];
        ByteBuffer src = plane.getBuffer();
        int rowStride = plane.getRowStride();
        int pixelStride = plane.getPixelStride();
        Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        byte[] row = new byte[width * 4];
        ByteBuffer dst = ByteBuffer.allocate(width * height * 4);
        for (int y = 0; y < height; y++) {
            src.position(y * rowStride);
            src.get(row, 0, width * pixelStride);
            dst.put(row, 0, width * 4);
        }
        dst.rewind();
        bitmap.copyPixelsFromBuffer(dst);
        return bitmap;
    }

    /** 编码器输出 -> fMP4 分片。 */
    private static final class EncoderPipeline extends Thread {
        private final MediaCodec codec;
        private final Fmp4Muxer muxer;
        private volatile boolean running = true;

        EncoderPipeline(MediaCodec codec, int width, int height, StreamServer stream) {
            super("screen-encoder");
            this.codec = codec;
            this.muxer = new Fmp4Muxer(width, height, stream);
            setDaemon(true);
        }

        @Override
        public void run() {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            long windowStart = SystemClock.elapsedRealtime();
            int windowFrames = 0;
            while (running) {
                try {
                    int index = codec.dequeueOutputBuffer(info, 200_000);
                    if (index < 0) continue;
                    ByteBuffer buffer = codec.getOutputBuffer(index);
                    if (buffer != null && info.size > 0) {
                        buffer.position(info.offset);
                        buffer.limit(info.offset + info.size);
                        byte[] data = new byte[info.size];
                        buffer.get(data);
                        boolean config = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                        if (config) {
                            muxer.setCodecConfig(data);
                        } else {
                            // 用单调时钟当时间戳：虚拟屏的 Surface 输入不保证给编码器递增的 PTS，
                            // 拿它做分片时长会让播放器把整段画面挤成几帧。
                            muxer.addSample(data, SystemClock.elapsedRealtimeNanos() / 1000L, key);
                            // 每秒打一行编码器实际出片帧数：画面卡顿时用它区分「编码器没出片」和「播放端解码/追加跟不上」。
                            windowFrames++;
                            long now = SystemClock.elapsedRealtime();
                            if (now - windowStart >= 1000) {
                                System.out.println("SCREEN_ENCODER_FPS=" + windowFrames
                                        + " window=" + (now - windowStart) + "ms");
                                System.out.flush();
                                windowStart = now;
                                windowFrames = 0;
                            }
                        }
                    }
                    codec.releaseOutputBuffer(index, false);
                } catch (IllegalStateException stopped) {
                    return;
                } catch (Throwable error) {
                    System.out.println("SCREEN_ENCODER_ERROR=" + error);
                    return;
                }
            }
        }

        void shutdown() {
            running = false;
            interrupt();
        }
    }
}

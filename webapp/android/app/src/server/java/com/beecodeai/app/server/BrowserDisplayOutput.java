package com.beecodeai.app.server;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.SurfaceTexture;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.EGLExt;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.opengl.GLUtils;
import android.os.Handler;
import android.os.SystemClock;
import android.util.Log;
import android.view.Surface;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 隐藏浏览器的画面输出：虚拟屏输出面固定接 SurfaceTexture，由这条 GL 线程把最新一帧画到编码器输入面。
 *
 * <p>不再「切面」：点查看器时虚拟屏的输出面始终是这里，所以不存在切面那一刻图层是空的。
 * 查看器打开时按 40ms 把最新一帧画进编码器（静止页重复送最后一帧，保证 MSE 有连续帧），
 * 同时把这一帧的采集时间画在右下角。关闭时先停送帧再让调用方释放编码器输入面。
 */
final class BrowserDisplayOutput implements SurfaceTexture.OnFrameAvailableListener {
    private static final String TAG = "BrowserDisplay";
    /** 送帧间隔 40ms（约 25 样本/秒）：33ms 会和 Fmp4Muxer 的抽帧阈值打架，60fps 反而更差。 */
    private static final long PUMP_INTERVAL_MS = 40;
    /** 空闲时不送帧，只按这个间隔醒来检查有没有新帧（取帧本身不产生可测的 CPU 增量）。 */
    private static final long IDLE_INTERVAL_MS = 20;
    private static final int WATERMARK_MARGIN_PX = 6;
    private static final float WATERMARK_TEXT_RATIO = 0.025f;
    private static final long POLL_MS = 10;

    private final int width;
    private final int height;
    private final Thread glThread;
    private final Handler listenHandler;
    private final CountDownLatch glReady = new CountDownLatch(1);

    private volatile SurfaceTexture surfaceTexture;
    private volatile Surface surface;
    private volatile boolean frameAvailable;
    private volatile boolean released;
    /** 查看器打开时由服务线程交进来的编码器输入面；由 GL 线程自己取用。 */
    private volatile Surface pendingSurface;
    private volatile boolean stopRequested;
    // 供其它线程判断送帧状态（GL 线程写）。
    private volatile boolean pumping;
    private volatile boolean windowOpen;
    private volatile boolean hasFrame;

    // 以下只在 GL 线程访问
    private EGLDisplay eglDisplay = EGL14.EGL_NO_DISPLAY;
    private EGLContext eglContext = EGL14.EGL_NO_CONTEXT;
    private EGLConfig eglConfig;
    private EGLSurface pbufferSurface = EGL14.EGL_NO_SURFACE;
    private EGLSurface windowSurface = EGL14.EGL_NO_SURFACE;
    private int videoTexture;
    private int overlayTexture;
    private int videoProgram;
    private int overlayProgram;
    private int videoPosAttr;
    private int videoUvAttr;
    private int videoTexUniform;
    private int videoMatrixUniform;
    private int overlayPosAttr;
    private int overlayUvAttr;
    private int overlayTexUniform;
    private final float[] texMatrix = new float[16];
    private FloatBuffer videoQuad;
    private FloatBuffer overlayQuad;
    private Bitmap overlayBitmap;
    private Canvas overlayCanvas;
    private Paint overlayPaint;
    /** 送帧热路径：格式化和日期对象缓存复用，不每帧新建。 */
    private final SimpleDateFormat timeFormat = new SimpleDateFormat("HH:mm:ss", Locale.CHINA);
    private final Date timeValue = new Date();
    private String overlayText = "";
    private long contentWallTime;
    private long contentElapsed;
    private long pumpsInWindow;
    private long newFramesInWindow;
    private long lastLogAt;

    private BrowserDisplayOutput(int width, int height, Handler listenHandler) {
        this.width = width;
        this.height = height;
        this.listenHandler = listenHandler;
        this.glThread = new Thread(this::run, "bee-browser-gl");
        this.glThread.setDaemon(true);
    }

    /**
     * 建画面输出并等 GL 就绪；超时或初始化失败返回 null，由调用方当作实例建不起来。
     *
     * <p>在 manager 线程上调：EGL 初始化偶发卡住时不能把主线程一起拖住。
     */
    static BrowserDisplayOutput create(int width, int height, Handler listenHandler, long timeoutMs) {
        BrowserDisplayOutput output = new BrowserDisplayOutput(width, height, listenHandler);
        output.glThread.start();
        try {
            if (!output.glReady.await(timeoutMs, TimeUnit.MILLISECONDS)) {
                Log.w(TAG, "gl init timeout " + timeoutMs + "ms");
                output.release();
                return null;
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            output.release();
            return null;
        }
        if (output.surface == null) {
            output.release();
            return null;
        }
        return output;
    }

    /** 虚拟屏的输出面。 */
    Surface surface() {
        return surface;
    }

    private void run() {
        try {
            initGl();
        } catch (Throwable error) {
            Log.e(TAG, "gl init failed", error);
        } finally {
            glReady.countDown();
        }
        if (surface != null) loop();
        teardown();
    }

    private void initGl() {
        eglDisplay = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
        int[] version = new int[2];
        if (!EGL14.eglInitialize(eglDisplay, version, 0, version, 1)) {
            throw new IllegalStateException("eglInitialize failed");
        }
        int[] configAttrs = {
                EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8,
                EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8,
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT | EGL14.EGL_PBUFFER_BIT,
                EGL14.EGL_NONE,
        };
        EGLConfig[] configs = new EGLConfig[1];
        int[] count = new int[1];
        if (!EGL14.eglChooseConfig(eglDisplay, configAttrs, 0, configs, 0, 1, count, 0) || count[0] == 0) {
            throw new IllegalStateException("no egl config");
        }
        eglConfig = configs[0];
        int[] contextAttrs = {EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE};
        eglContext = EGL14.eglCreateContext(eglDisplay, eglConfig, EGL14.EGL_NO_CONTEXT, contextAttrs, 0);
        if (eglContext == EGL14.EGL_NO_CONTEXT) throw new IllegalStateException("no egl context");
        int[] pbufferAttrs = {EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE};
        pbufferSurface = EGL14.eglCreatePbufferSurface(eglDisplay, eglConfig, pbufferAttrs, 0);
        if (!EGL14.eglMakeCurrent(eglDisplay, pbufferSurface, pbufferSurface, eglContext)) {
            throw new IllegalStateException("eglMakeCurrent failed");
        }
        videoProgram = buildProgram(VIDEO_VERTEX, VIDEO_FRAGMENT);
        videoPosAttr = GLES20.glGetAttribLocation(videoProgram, "aPos");
        videoUvAttr = GLES20.glGetAttribLocation(videoProgram, "aUV");
        videoTexUniform = GLES20.glGetUniformLocation(videoProgram, "uTex");
        videoMatrixUniform = GLES20.glGetUniformLocation(videoProgram, "uMatrix");
        overlayProgram = buildProgram(OVERLAY_VERTEX, OVERLAY_FRAGMENT);
        overlayPosAttr = GLES20.glGetAttribLocation(overlayProgram, "aPos");
        overlayUvAttr = GLES20.glGetAttribLocation(overlayProgram, "aUV");
        overlayTexUniform = GLES20.glGetUniformLocation(overlayProgram, "uTex");
        int[] textures = new int[2];
        GLES20.glGenTextures(2, textures, 0);
        videoTexture = textures[0];
        overlayTexture = textures[1];
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, videoTexture);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
        surfaceTexture = new SurfaceTexture(videoTexture);
        surfaceTexture.setDefaultBufferSize(width, height);
        surfaceTexture.setOnFrameAvailableListener(this, listenHandler);
        surface = new Surface(surfaceTexture);
        videoQuad = directFloats(16);
        overlayQuad = directFloats(16);
        Log.i(TAG, "display output ready " + width + "x" + height + " interval=" + PUMP_INTERVAL_MS + "ms");
    }

    @Override
    public void onFrameAvailable(SurfaceTexture texture) {
        frameAvailable = true;
    }

    /** 查看器打开：把编码器输入面交给 GL 线程，由它建 EGL 窗口面并开始送帧。 */
    void start(Surface target) {
        pendingSurface = target;
    }

    /**
     * 等「送帧已启动 + 手上至少有一帧」。
     *
     * <p>查看器打开时用它决定要不要给客户端发票据：等不到就让调用方关流进错误态，
     * 而不是让页面停在「正在连接画面」。
     */
    boolean awaitReady(long timeoutMs) {
        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        while (SystemClock.uptimeMillis() < deadline) {
            if (pumping && hasFrame) return true;
            if (released) return false;
            SystemClock.sleep(POLL_MS);
        }
        return pumping && hasFrame;
    }

    /** 关查看器：停止送帧并等 GL 线程拆完窗口面，之后再释放编码器输入面。 */
    void stopAndWait(long timeoutMs) {
        stopRequested = true;
        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        while (SystemClock.uptimeMillis() < deadline) {
            if (!windowOpen) return;
            SystemClock.sleep(POLL_MS);
        }
        Log.w(TAG, "pump stop timeout " + timeoutMs + "ms");
    }

    void release() {
        released = true;
        try {
            glThread.join(500L);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
    }

    private void loop() {
        long nextAt = SystemClock.uptimeMillis();
        while (!released) {
            try {
                Surface wanted = pendingSurface;
                if (wanted != null) {
                    pendingSurface = null;
                    openWindow(wanted);
                }
                if (stopRequested) {
                    stopRequested = false;
                    closeWindow();
                }
                boolean render = pumping && windowSurface != EGL14.EGL_NO_SURFACE;
                if (frameAvailable) {
                    frameAvailable = false;
                    surfaceTexture.updateTexImage();
                    surfaceTexture.getTransformMatrix(texMatrix);
                    if (!hasFrame) Log.i(TAG, "first frame");
                    hasFrame = true;
                    contentWallTime = System.currentTimeMillis();
                    contentElapsed = SystemClock.elapsedRealtime();
                    newFramesInWindow++;
                }
                if (render && hasFrame) {
                    drawFrame();
                    pumpsInWindow++;
                    logPumpIfNeeded();
                } else if (!render) {
                    pumpsInWindow = 0;
                    newFramesInWindow = 0;
                }
                long interval = render ? PUMP_INTERVAL_MS : IDLE_INTERVAL_MS;
                nextAt += interval;
                long now = SystemClock.uptimeMillis();
                if (nextAt > now) SystemClock.sleep(nextAt - now);
                else nextAt = now;
            } catch (Throwable error) {
                Log.w(TAG, "loop error", error);
                SystemClock.sleep(50);
            }
        }
    }

    private void openWindow(Surface target) {
        try {
            closeWindow();
            int[] attrs = {EGL14.EGL_NONE};
            windowSurface = EGL14.eglCreateWindowSurface(eglDisplay, eglConfig, target, attrs, 0);
            if (windowSurface == EGL14.EGL_NO_SURFACE) {
                Log.e(TAG, "create window surface failed: 0x" + Integer.toHexString(EGL14.eglGetError()));
                return;
            }
            windowOpen = true;
            pumping = true;
            Log.i(TAG, "pump start hasFrame=" + hasFrame);
        } catch (Throwable error) {
            Log.e(TAG, "pump start failed", error);
        }
    }

    private void closeWindow() {
        pumping = false;
        try {
            EGL14.eglMakeCurrent(eglDisplay, pbufferSurface, pbufferSurface, eglContext);
        } catch (Throwable ignored) {
        }
        if (windowSurface != EGL14.EGL_NO_SURFACE) {
            EGL14.eglDestroySurface(eglDisplay, windowSurface);
            windowSurface = EGL14.EGL_NO_SURFACE;
        }
        if (windowOpen) Log.i(TAG, "pump stop");
        windowOpen = false;
    }

    private void teardown() {
        try {
            closeWindow();
            if (surface != null) surface.release();
            if (surfaceTexture != null) surfaceTexture.release();
            if (pbufferSurface != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(eglDisplay, pbufferSurface);
            EGL14.eglMakeCurrent(eglDisplay, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
            if (eglContext != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(eglDisplay, eglContext);
            EGL14.eglTerminate(eglDisplay);
        } catch (Throwable error) {
            Log.w(TAG, "teardown failed", error);
        }
    }

    private void logPumpIfNeeded() {
        long now = SystemClock.elapsedRealtime();
        if (lastLogAt == 0) lastLogAt = now;
        if (now - lastLogAt < 1000) return;
        long age = hasFrame ? now - contentElapsed : -1;
        Log.i(TAG, "pump=" + pumpsInWindow + "/s new=" + newFramesInWindow + "/s contentAge=" + age + "ms");
        lastLogAt = now;
        pumpsInWindow = 0;
        newFramesInWindow = 0;
    }

    private void drawFrame() {
        if (!EGL14.eglMakeCurrent(eglDisplay, windowSurface, windowSurface, eglContext)) {
            EGL14.eglMakeCurrent(eglDisplay, pbufferSurface, pbufferSurface, eglContext);
            return;
        }
        GLES20.glViewport(0, 0, width, height);
        GLES20.glClearColor(0f, 0f, 0f, 1f);
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
        drawVideo();
        drawOverlay();
        EGLExt.eglPresentationTimeANDROID(eglDisplay, windowSurface, SystemClock.elapsedRealtimeNanos());
        EGL14.eglSwapBuffers(eglDisplay, windowSurface);
    }

    private static FloatBuffer directFloats(int count) {
        return ByteBuffer.allocateDirect(count * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
    }

    private void drawVideo() {
        GLES20.glUseProgram(videoProgram);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, videoTexture);
        GLES20.glUniform1i(videoTexUniform, 0);
        GLES20.glUniformMatrix4fv(videoMatrixUniform, 1, false, texMatrix, 0);
        FloatBuffer quad = videoQuad;
        quad.clear();
        quad.put(new float[]{
                -1f, -1f, 0f, 0f,
                1f, -1f, 1f, 0f,
                -1f, 1f, 0f, 1f,
                1f, 1f, 1f, 1f,
        });
        quad.position(0);
        GLES20.glEnableVertexAttribArray(videoPosAttr);
        GLES20.glVertexAttribPointer(videoPosAttr, 2, GLES20.GL_FLOAT, false, 16, quad);
        quad.position(2);
        GLES20.glEnableVertexAttribArray(videoUvAttr);
        GLES20.glVertexAttribPointer(videoUvAttr, 2, GLES20.GL_FLOAT, false, 16, quad);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        GLES20.glDisableVertexAttribArray(videoPosAttr);
        GLES20.glDisableVertexAttribArray(videoUvAttr);
    }

    private void drawOverlay() {
        // 只显示这一帧的采集时间：页面不动时时间不跳，避免让人误以为画面在动。
        timeValue.setTime(contentWallTime);
        String text = timeFormat.format(timeValue);
        if (!text.equals(overlayText)) {
            overlayText = text;
            uploadOverlay(text);
        }
        if (overlayBitmap == null) return;
        int bw = overlayBitmap.getWidth();
        int bh = overlayBitmap.getHeight();
        // 右下角、贴紧边角；边距按像素算，保证整行字都在帧内。
        float marginX = 2f * WATERMARK_MARGIN_PX / width;
        float marginY = 2f * WATERMARK_MARGIN_PX / height;
        float spanX = 2f * bw / width;
        float spanY = 2f * bh / height;
        float x0 = 1f - marginX - spanX;
        float y0 = -1f + marginY;
        float x1 = x0 + spanX;
        float y1 = y0 + spanY;
        GLES20.glUseProgram(overlayProgram);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, overlayTexture);
        GLES20.glUniform1i(overlayTexUniform, 0);
        GLES20.glEnable(GLES20.GL_BLEND);
        GLES20.glBlendFunc(GLES20.GL_ONE, GLES20.GL_ONE_MINUS_SRC_ALPHA);
        FloatBuffer quad = overlayQuad;
        quad.clear();
        quad.put(new float[]{
                x0, y1, 0f, 0f,
                x1, y1, 1f, 0f,
                x0, y0, 0f, 1f,
                x1, y0, 1f, 1f,
        });
        quad.position(0);
        GLES20.glEnableVertexAttribArray(overlayPosAttr);
        GLES20.glVertexAttribPointer(overlayPosAttr, 2, GLES20.GL_FLOAT, false, 16, quad);
        quad.position(2);
        GLES20.glEnableVertexAttribArray(overlayUvAttr);
        GLES20.glVertexAttribPointer(overlayUvAttr, 2, GLES20.GL_FLOAT, false, 16, quad);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        GLES20.glDisableVertexAttribArray(overlayPosAttr);
        GLES20.glDisableVertexAttribArray(overlayUvAttr);
        GLES20.glDisable(GLES20.GL_BLEND);
    }

    private void uploadOverlay(String text) {
        float textSize = Math.max(16f, width * WATERMARK_TEXT_RATIO);
        if (overlayPaint == null) {
            overlayPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            overlayPaint.setTextSize(textSize);
        }
        Paint paint = overlayPaint;
        Paint.FontMetrics metrics = paint.getFontMetrics();
        // 底板按字形行高收：只留一点内边距，不做成一块比字高一倍的灰砖。
        int pad = Math.round(textSize * 0.15f);
        int lineHeight = Math.round(metrics.descent - metrics.ascent);
        int bw = (int) Math.ceil(paint.measureText(text)) + pad * 2;
        int bh = lineHeight + Math.round(textSize * 0.3f);
        if (overlayBitmap == null || overlayBitmap.getWidth() != bw || overlayBitmap.getHeight() != bh) {
            overlayBitmap = Bitmap.createBitmap(Math.max(1, bw), Math.max(1, bh), Bitmap.Config.ARGB_8888);
            overlayCanvas = new Canvas(overlayBitmap);
        } else {
            // 尺寸没变就复用同一块位图和画布：每秒换一块新 bitmap 只带来 GC 抖动。
            overlayCanvas.setBitmap(overlayBitmap);
        }
        Canvas canvas = overlayCanvas;
        // 基线按 FontMetrics 居中：用 bounds.height()/2 会把字形底部推出位图、被切平。
        float baseline = bh / 2f - (metrics.ascent + metrics.descent) / 2f;
        // 先清空再铺底：复用同一块位图时 SRC_OVER 的底色只会把上一秒的数字压暗，
        // 旧数字不会消失（宽度相同的两秒会叠字），底板也会一秒比一秒深。
        canvas.drawColor(0, PorterDuff.Mode.CLEAR);
        // 极淡底色（15%）+ 白字黑描边：纯白页面也能读，又不至于糊一块灰。
        canvas.drawColor(0x26000000);
        paint.setStyle(Paint.Style.STROKE);
        paint.setStrokeWidth(Math.max(2f, textSize * 0.12f));
        paint.setColor(Color.BLACK);
        canvas.drawText(text, pad, baseline, paint);
        paint.setStyle(Paint.Style.FILL);
        paint.setColor(Color.WHITE);
        canvas.drawText(text, pad, baseline, paint);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, overlayTexture);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, overlayBitmap, 0);
    }

    private static int buildProgram(String vertex, String fragment) {
        int vs = compileShader(GLES20.GL_VERTEX_SHADER, vertex);
        int fs = compileShader(GLES20.GL_FRAGMENT_SHADER, fragment);
        int program = GLES20.glCreateProgram();
        GLES20.glAttachShader(program, vs);
        GLES20.glAttachShader(program, fs);
        GLES20.glLinkProgram(program);
        int[] status = new int[1];
        GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, status, 0);
        if (status[0] == 0) throw new IllegalStateException("link failed " + GLES20.glGetProgramInfoLog(program));
        return program;
    }

    private static int compileShader(int type, String source) {
        int shader = GLES20.glCreateShader(type);
        GLES20.glShaderSource(shader, source);
        GLES20.glCompileShader(shader);
        int[] status = new int[1];
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, status, 0);
        if (status[0] == 0) throw new IllegalStateException("compile failed " + GLES20.glGetShaderInfoLog(shader));
        return shader;
    }

    private static final String VIDEO_VERTEX =
            "attribute vec4 aPos;\n"
            + "attribute vec2 aUV;\n"
            + "uniform mat4 uMatrix;\n"
            + "varying vec2 vUV;\n"
            + "void main() {\n"
            + "  vUV = (uMatrix * vec4(aUV, 0.0, 1.0)).xy;\n"
            + "  gl_Position = aPos;\n"
            + "}\n";

    private static final String VIDEO_FRAGMENT =
            "#extension GL_OES_EGL_image_external : require\n"
            + "precision mediump float;\n"
            + "varying vec2 vUV;\n"
            + "uniform samplerExternalOES uTex;\n"
            + "void main() { gl_FragColor = texture2D(uTex, vUV); }\n";

    private static final String OVERLAY_VERTEX =
            "attribute vec4 aPos;\n"
            + "attribute vec2 aUV;\n"
            + "varying vec2 vUV;\n"
            + "void main() { vUV = aUV; gl_Position = aPos; }\n";

    private static final String OVERLAY_FRAGMENT =
            "precision mediump float;\n"
            + "varying vec2 vUV;\n"
            + "uniform sampler2D uTex;\n"
            + "void main() { gl_FragColor = texture2D(uTex, vUV); }\n";
}

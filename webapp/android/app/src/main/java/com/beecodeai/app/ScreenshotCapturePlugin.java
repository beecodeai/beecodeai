package com.beecodeai.app;

import android.graphics.Bitmap;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.PixelCopy;
import android.view.View;
import android.webkit.WebView;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;

/**
 * 截当前窗口的指定区域，供「图片标注」使用。
 *
 * 用 PixelCopy 拿窗口合成后的画面：图片、iframe、带 transform 的预览层都在里面。
 * 常见实现是用 WebView.draw() 软件绘制，实测会漏掉硬件合成层——预览大图截出来是空白。
 *
 * 裁切 / 缩放 / 编码都在原生一次做完：交给 JS 的话要落一张整窗 q100 的中间图（10MB+），
 * JS 再解码、再编码，等于同一张图压两遍，还多一次大图进出。
 */
@CapacitorPlugin(name = "ScreenshotCapture")
public class ScreenshotCapturePlugin extends Plugin {

    /**
     * 与 webapp 的上传 / 标注压缩共用同一组参数（webapp/src/components/tasks/image-compress.ts：
     * IMAGE_COMPRESS_MAX_EDGE = 4096、IMAGE_COMPRESS_JPEG_QUALITY = 0.9），改一处要一起改。
     */
    private static final int MAX_EDGE = 4096;
    private static final int JPEG_QUALITY = 90;

    @PluginMethod
    public void take(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.reject("需要 Android 8.0 及以上版本");
            return;
        }
        if (getActivity() == null) {
            call.reject("当前没有可用窗口");
            return;
        }
        JSObject rect = call.getObject("rect");
        Double viewportWidth = call.getDouble("viewportWidth");
        if (rect == null || viewportWidth == null || viewportWidth <= 0) {
            call.reject("截图参数不可用");
            return;
        }
        final double x = rect.optDouble("x", 0);
        final double y = rect.optDouble("y", 0);
        final double w = rect.optDouble("w", 0);
        final double h = rect.optDouble("h", 0);
        if (w <= 0 || h <= 0) {
            call.reject("截图区域不可用");
            return;
        }

        getActivity().runOnUiThread(() -> {
            View decor = getActivity().getWindow().getDecorView();
            int width = decor.getWidth();
            int height = decor.getHeight();
            if (width <= 0 || height <= 0) {
                call.reject("窗口尺寸不可用");
                return;
            }
            Bitmap window = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
            PixelCopy.request(
                getActivity().getWindow(),
                window,
                result -> {
                    if (result != PixelCopy.SUCCESS) {
                        android.util.Log.w("ScreenshotCapture", "PixelCopy failed: " + result);
                        window.recycle();
                        call.reject("截图失败，请重试");
                        return;
                    }
                    // 坐标换算留在主线程：View 的尺寸和位置不是线程安全的，后台线程读可能拿到半截状态。
                    // 只有位图处理（裁切 / 缩放 / JPEG 编码，几百毫秒）才丢到后台。
                    int sx;
                    int sy;
                    int sw;
                    int sh;
                    try {
                        // 用 WebView 自己的像素宽度换算 CSS 矩形：原生手上就有一手尺寸，
                        // 不依赖 devicePixelRatio，JS 那边也不会算出和这里不一致的比例。
                        WebView webView = getBridge().getWebView();
                        int[] webOrigin = new int[2];
                        int[] decorOrigin = new int[2];
                        webView.getLocationOnScreen(webOrigin);
                        decor.getLocationOnScreen(decorOrigin);
                        float scale = webView.getWidth() / viewportWidth.floatValue();
                        // 钳到位图范围内：多出的那一两列没有像素，导出后就是图片右边那条黑线
                        sx = clamp(Math.round(x * scale) + (webOrigin[0] - decorOrigin[0]), 0, width - 1);
                        sy = clamp(Math.round(y * scale) + (webOrigin[1] - decorOrigin[1]), 0, height - 1);
                        sw = clamp(Math.round(w * scale), 1, width - sx);
                        sh = clamp(Math.round(h * scale), 1, height - sy);
                    } catch (Exception error) {
                        window.recycle();
                        call.reject("截图裁切失败", error);
                        return;
                    }
                    new Thread(() -> encode(window, sx, sy, sw, sh, call)).start();
                },
                new Handler(Looper.getMainLooper())
            );
        });
    }

    private void encode(Bitmap window, int sx, int sy, int sw, int sh, PluginCall call) {
        Bitmap cropped = null;
        Bitmap scaled = null;
        try {
            cropped = Bitmap.createBitmap(window, sx, sy, sw, sh);
            Bitmap out = cropped;
            int maxEdge = Math.max(sw, sh);
            if (maxEdge > MAX_EDGE) {
                float ratio = MAX_EDGE / (float) maxEdge;
                scaled = Bitmap.createScaledBitmap(
                    cropped,
                    Math.max(1, Math.round(sw * ratio)),
                    Math.max(1, Math.round(sh * ratio)),
                    true
                );
                out = scaled;
            }

            // 直接回 base64：不落临时文件，也就没有缓存清理和「读一半被下一次覆盖」的问题。
            // 100 KB 的图编成 base64 约 135 KB，过桥一次就够。
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            if (!out.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, bytes)) {
                call.reject("截图编码失败");
                return;
            }
            JSObject ret = new JSObject();
            ret.put("data", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP));
            // 裁切前的整窗尺寸：JS 只用它做一次「视口宽 × dpr 是否等于图宽」的断言
            ret.put("sourceWidth", window.getWidth());
            ret.put("sourceHeight", window.getHeight());
            call.resolve(ret);
        } catch (Exception error) {
            call.reject("截图编码失败", error);
        } finally {
            if (scaled != null && scaled != cropped) scaled.recycle();
            if (cropped != null && cropped != window) cropped.recycle();
            window.recycle();
        }
    }

    private static int clamp(long value, int min, int max) {
        return (int) Math.max(min, Math.min(value, max));
    }
}
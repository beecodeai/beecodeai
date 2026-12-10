package com.beecodeai.app.server;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PorterDuff;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 画面右下角的采集时间水印：把「这一帧是什么时候的样子」烧进位图。
 *
 * <p>只显示这一帧的采集时间，页面不动时时间不跳——不做「已静止 N 秒」这类推断文案。
 * 位图按文字尺寸重绘；尺寸没变时复用同一块位图和画布，避免每秒换新 bitmap 的 GC 抖动。
 */
final class BrowserWatermark {
    /** 字号占画面宽度的比例，随分辨率缩放而不是写死像素。 */
    private static final float TEXT_RATIO = 0.025f;

    private final int frameWidth;
    private final SimpleDateFormat timeFormat = new SimpleDateFormat("HH:mm:ss", Locale.CHINA);
    private final Date timeValue = new Date();

    private Paint paint;
    private Bitmap bitmap;
    private Canvas canvas;
    private String text = "";

    BrowserWatermark(int frameWidth) {
        this.frameWidth = frameWidth;
    }

    /** 当前要贴的水印位图；还没画过时为 null。 */
    Bitmap bitmap() {
        return bitmap;
    }

    /**
     * 按这一帧的采集时间更新水印。
     *
     * @return 时间变了、位图已重绘时返回新的位图（调用方需要重传纹理）；没变返回 null。
     */
    Bitmap refresh(long contentWallTime) {
        timeValue.setTime(contentWallTime);
        String next = timeFormat.format(timeValue);
        if (next.equals(text) && bitmap != null) return null;
        text = next;
        draw(next);
        return bitmap;
    }

    private void draw(String label) {
        float textSize = Math.max(16f, frameWidth * TEXT_RATIO);
        if (paint == null) {
            paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            paint.setTextSize(textSize);
        }
        Paint brush = paint;
        Paint.FontMetrics metrics = brush.getFontMetrics();
        // 底板按字形行高收：只留一点内边距，不做成一块比字高一倍的灰砖。
        int pad = Math.round(textSize * 0.15f);
        int lineHeight = Math.round(metrics.descent - metrics.ascent);
        int bw = Math.max(1, (int) Math.ceil(brush.measureText(label)) + pad * 2);
        int bh = Math.max(1, lineHeight + Math.round(textSize * 0.3f));
        if (bitmap == null || bitmap.getWidth() != bw || bitmap.getHeight() != bh) {
            bitmap = Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888);
            canvas = new Canvas(bitmap);
        } else {
            canvas.setBitmap(bitmap);
        }
        // 基线按 FontMetrics 居中：用 bounds.height()/2 会把字形底部推出位图、被切平。
        float baseline = bh / 2f - (metrics.ascent + metrics.descent) / 2f;
        // 先清空再铺底：复用同一块位图时 SRC_OVER 的底色只会把上一秒的数字压暗，
        // 旧数字不会消失（宽度相同的两秒会叠字），底板也会一秒比一秒深。
        canvas.drawColor(0, PorterDuff.Mode.CLEAR);
        // 极淡底色（15%）+ 白字黑描边：纯白页面也能读，又不至于糊一块灰。
        canvas.drawColor(0x26000000);
        brush.setStyle(Paint.Style.STROKE);
        brush.setStrokeWidth(Math.max(2f, textSize * 0.12f));
        brush.setColor(Color.BLACK);
        canvas.drawText(label, pad, baseline, brush);
        brush.setStyle(Paint.Style.FILL);
        brush.setColor(Color.WHITE);
        canvas.drawText(label, pad, baseline, brush);
    }
}

package com.beecodeai.app.server;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.util.Log;
import android.view.Surface;

/**
 * 编码器能力探测：用与真实编码完全相同的 codec 与 MediaFormat 试一次，判断这个尺寸能不能编。
 *
 * <p>不缓存结果（每次问都新建 codec 试编），也不把 VideoCapabilities 的声明范围当边界。
 */
final class BrowserEncoderProbe {

    private BrowserEncoderProbe() {}

    /** 查看器编码用的格式：探针和 startEncoder 都用这一份，判定和实际编码才是同一个口径。 */
    static MediaFormat encoderFormat(int physicalWidth, int physicalHeight, int fps) {
        MediaFormat format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, physicalWidth, physicalHeight);
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        format.setInteger(MediaFormat.KEY_BIT_RATE, AgentBrowserService.VIEWER_BITRATE);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, AgentBrowserService.VIEWER_I_FRAME_SECONDS);
        return format;
    }

    /**
     * 编码器能不能编这个尺寸：用和 {@link #startEncoder} 完全相同的 codec 与 MediaFormat 试一次
     * （create → configure → createInputSurface → start → 释放），不接画面也不出帧。
     *
     * <p>不能用 {@code VideoCapabilities} 的声明范围当边界：这台机声明高度上限 2160，
     * 实测 2240、3376 都能编，声明值会把用户本来能用的画布拒掉。
     */
    static BrowserViewport.ProbeResult probeEncoder(int physicalWidth, int physicalHeight, int fps) {
        MediaCodec codec;
        try {
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        } catch (Throwable error) {
            // 拿不到编码器（codec 忙 / 设备没有 AVC 编码器）：不加限制，由真实编码定论。
            Log.w(AgentBrowserService.TAG, "no avc encoder available for " + physicalWidth + "x" + physicalHeight
                    + ", viewport not limited: " + BrowserControlProtocol.describe(error));
            return BrowserViewport.ProbeResult.PROBE_FAILED;
        }
        Surface surface = null;
        try {
            MediaFormat format = encoderFormat(physicalWidth, physicalHeight, fps);
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            surface = codec.createInputSurface();
            codec.start();
            Log.i(AgentBrowserService.TAG, "viewport " + physicalWidth + "x" + physicalHeight + " accepted by "
                    + codec.getCodecInfo().getName());
            return BrowserViewport.ProbeResult.SUPPORTED;
        } catch (MediaCodec.CodecException error) {
            // codec 拿到了、但明确拒绝这个尺寸/帧率：确定性不支持。
            Log.i(AgentBrowserService.TAG, "viewport " + physicalWidth + "x" + physicalHeight + " rejected: " + BrowserControlProtocol.describe(error));
            return BrowserViewport.ProbeResult.UNSUPPORTED_SIZE;
        } catch (Throwable error) {
            // 其它异常（codec 状态、资源临时不足）不能当成"尺寸不支持"。
            Log.w(AgentBrowserService.TAG, "viewport probe for " + physicalWidth + "x" + physicalHeight
                    + " failed, not limited: " + BrowserControlProtocol.describe(error));
            return BrowserViewport.ProbeResult.PROBE_FAILED;
        } finally {
            try {
                if (codec != null) codec.stop();
            } catch (Throwable ignored) {
            }
            try {
                if (codec != null) codec.release();
            } catch (Throwable ignored) {
            }
            try {
                if (surface != null) surface.release();
            } catch (Throwable ignored) {
            }
        }
    }

    /** 编码器边界：策略是纯函数（每次问都新建 codec 试编），不缓存结果。 */
    static BrowserViewport.EncoderProbe probe() {
        return BrowserEncoderProbe::probeEncoder;
    }
}

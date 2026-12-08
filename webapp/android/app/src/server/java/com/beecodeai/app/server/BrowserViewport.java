package com.beecodeai.app.server;

/**
 * 隐藏浏览器的视口：CSS 尺寸（DPR 固定 2）和物理表面的换算，以及"请求尺寸 + 当前实例 + 屏幕默认"
 * 合并成目标视口的规则。
 *
 * <p>视口是实例属性：CDP 截图读的是 VirtualDisplay 的渲染表面，表面在创建时定死，
 * 所以尺寸变化只能重建实例。这里只做纯计算——屏幕尺寸和编码器能力都由调用方查好传进来，
 * 单测不需要真机。
 */
final class BrowserViewport {
    /** 物理 = CSS × 2（density 320）；截图就是物理尺寸。 */
    static final int DPR = 2;
    static final int DPI = 320;

    final int cssWidth;
    final int cssHeight;

    private BrowserViewport(int cssWidth, int cssHeight) {
        this.cssWidth = cssWidth;
        this.cssHeight = cssHeight;
    }

    static BrowserViewport ofCss(int cssWidth, int cssHeight) {
        if (cssWidth <= 0 || cssHeight <= 0) {
            throw new IllegalArgumentException("视口必须是正整数：" + cssWidth + "×" + cssHeight);
        }
        return new BrowserViewport(cssWidth, cssHeight);
    }

    /** 屏幕物理像素 → 默认视口（CSS 向下取整，保证物理表面是偶数、且不比屏幕大）。 */
    static BrowserViewport ofScreen(int physicalWidth, int physicalHeight) {
        return ofCss(Math.max(1, physicalWidth / DPR), Math.max(1, physicalHeight / DPR));
    }

    int physicalWidth() {
        return cssWidth * DPR;
    }

    int physicalHeight() {
        return cssHeight * DPR;
    }

    boolean sameSize(BrowserViewport other) {
        return other != null && other.cssWidth == cssWidth && other.cssHeight == cssHeight;
    }

    /**
     * 合并本次请求的尺寸：{@code null} 表示不要求。
     *
     * <p>只带一边时另一边沿用当前实例；没有实例时用屏幕那一维。什么都不带且没有实例时，
     * 按屏幕默认视口建——这时若屏幕超出编码器能力，按比例缩到范围内（用户没有指定尺寸，
     * 不该因为屏幕大就启动失败）；显式给了尺寸就照请求走，超限由调用方报错。
     */
    static BrowserViewport resolve(BrowserViewport current, Integer requestCssWidth, Integer requestCssHeight,
                                   BrowserViewport screen, EncoderProbe probe, int fps) {
        boolean explicit = requestCssWidth != null || requestCssHeight != null;
        int width = requestCssWidth != null ? requestCssWidth : (current != null ? current.cssWidth : screen.cssWidth);
        int height = requestCssHeight != null ? requestCssHeight : (current != null ? current.cssHeight : screen.cssHeight);
        BrowserViewport target = ofCss(width, height);
        if (current == null && !explicit) return target.fit(probe, fps);
        return target;
    }

    /**
     * 按比例缩到编码器能接受的范围内（保持长宽比）。
     *
     * <p>没有"最大尺寸"可查：编码器声明的 {@code VideoCapabilities} 范围比实际能力保守
     * （HUAWEI 声明高度上限 2160，实际 2240/3376 都能编），拿它当边界会拒掉本来能用的画布。
     * 所以逐级缩小再问编码器，缩到能接受为止；缩到底还不行就由调用方报错。
     */
    BrowserViewport fit(EncoderProbe probe, int fps) {
        if (probe.probe(physicalWidth(), physicalHeight(), fps) != ProbeResult.UNSUPPORTED_SIZE) return this;
        BrowserViewport current = this;
        for (int attempt = 0; attempt < FIT_ATTEMPTS; attempt++) {
            int width = Math.max(1, (int) Math.floor(current.cssWidth * FIT_STEP));
            int height = Math.max(1, (int) Math.floor(current.cssHeight * FIT_STEP));
            current = ofCss(width, height);
            // 缩到 codec 明确接受为止；试编没跑起来（PROBE_FAILED）也算可以停，由调用方放行。
            if (probe.probe(current.physicalWidth(), current.physicalHeight(), fps) != ProbeResult.UNSUPPORTED_SIZE) {
                return current;
            }
        }
        return current;
    }

    /** 超限文案：说清当前请求和下一步。编码器不给可靠的范围，就不编一个出来。 */
    String describeLimit(int fps) {
        return "视口超出这台手机的编码器能力：" + cssWidth + "×" + cssHeight + " CSS、" + fps
                + "fps（换更小的 --width/--height 再试）";
    }

    private static final double FIT_STEP = 0.9;
    private static final int FIT_ATTEMPTS = 10;

    @Override
    public String toString() {
        return cssWidth + "x" + cssHeight;
    }

    /** 试编的三种结果：codec 明确支持 / 明确不支持这个尺寸 / 试编本身没跑起来。 */
    enum ProbeResult { SUPPORTED, UNSUPPORTED_SIZE, PROBE_FAILED }

    /** 只有"codec 明确不支持"才拒绝；试编本身失败（codec 忙、没有编码器）放行，由真实编码定论。 */
    static boolean allowed(ProbeResult result) {
        return result != ProbeResult.UNSUPPORTED_SIZE;
    }

    /**
     * 设备 H.264 编码器"能不能编这个尺寸"的判定。实现必须和 {@code startEncoder} 走同一个 codec
     * （同一 {@code MediaCodec.createEncoderByType} 返回的实例、同一 MediaFormat），否则"问的是 A、编的是 B"。
     */
    interface EncoderProbe {
        ProbeResult probe(int physicalWidth, int physicalHeight, int fps);

        /** 读不到编码器时不加限制：没有编码器也就没有查看画面，截图仍然可用。 */
        EncoderProbe UNLIMITED = (physicalWidth, physicalHeight, fps) -> ProbeResult.SUPPORTED;
    }
}

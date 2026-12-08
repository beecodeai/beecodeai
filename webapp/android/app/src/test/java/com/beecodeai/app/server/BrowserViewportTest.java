package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** 视口换算与合并规则：纯计算，屏幕尺寸和编码器试编结果都由测试注入。 */
public class BrowserViewportTest {
    /** 跟真机同一形状：每边 4096 物理像素（HUAWEI 声明值比实际保守，这里是"实际能编"）。 */
    private static final BrowserViewport.EncoderProbe ENCODER =
            (physicalWidth, physicalHeight, fps) -> physicalWidth <= 4096 && physicalHeight <= 4096
                    ? BrowserViewport.ProbeResult.SUPPORTED
                    : BrowserViewport.ProbeResult.UNSUPPORTED_SIZE;

    /** 试编没跑起来：放行，不能当成尺寸不支持。 */
    private static final BrowserViewport.EncoderProbe PROBE_FAILED =
            (physicalWidth, physicalHeight, fps) -> BrowserViewport.ProbeResult.PROBE_FAILED;

    @Test
    public void screenPhysicalBecomesCssHalf() {
        BrowserViewport viewport = BrowserViewport.ofScreen(1080, 2240);
        assertEquals(540, viewport.cssWidth);
        assertEquals(1120, viewport.cssHeight);
        assertEquals(1080, viewport.physicalWidth());
        assertEquals(2240, viewport.physicalHeight());
    }

    @Test
    public void noRequestWithoutInstanceUsesScreen() {
        BrowserViewport target = BrowserViewport.resolve(null, null, null, BrowserViewport.ofScreen(1080, 2240),
                ENCODER, 30);
        assertTrue(target.sameSize(BrowserViewport.ofCss(540, 1120)));
    }

    @Test
    public void noRequestWithInstanceKeepsIt() {
        BrowserViewport current = BrowserViewport.ofCss(1200, 1688);
        BrowserViewport target = BrowserViewport.resolve(current, null, null, BrowserViewport.ofScreen(1080, 2240),
                ENCODER, 30);
        assertTrue(target.sameSize(current));
    }

    @Test
    public void oneSidedRequestKeepsOtherSideFromInstance() {
        BrowserViewport current = BrowserViewport.ofCss(1200, 1688);
        BrowserViewport target = BrowserViewport.resolve(current, 540, null, BrowserViewport.ofScreen(1080, 2240),
                ENCODER, 30);
        assertEquals(540, target.cssWidth);
        assertEquals(1688, target.cssHeight);
    }

    @Test
    public void oneSidedRequestWithoutInstanceUsesScreenForOtherSide() {
        BrowserViewport target = BrowserViewport.resolve(null, 720, null, BrowserViewport.ofScreen(1080, 2240),
                ENCODER, 30);
        assertEquals(720, target.cssWidth);
        assertEquals(1120, target.cssHeight);
    }

    @Test
    public void explicitRequestIsNotScaledEvenIfEncoderRejectsIt() {
        BrowserViewport target = BrowserViewport.resolve(null, 2400, 2400, BrowserViewport.ofScreen(1080, 2240),
                ENCODER, 30);
        // 显式请求照原样返回，超限由调用方报错——不能悄悄换掉用户要的尺寸。
        assertEquals(2400, target.cssWidth);
        assertEquals(2400, target.cssHeight);
        assertFalse(BrowserViewport.allowed(
                ENCODER.probe(target.physicalWidth(), target.physicalHeight(), 30)));
    }

    @Test
    public void screenDefaultIsScaledDownUntilEncoderAcceptsIt() {
        BrowserViewport target = BrowserViewport.resolve(null, null, null, BrowserViewport.ofScreen(1220, 6000),
                ENCODER, 30);
        assertTrue(BrowserViewport.allowed(
                ENCODER.probe(target.physicalWidth(), target.physicalHeight(), 30)));
        // 逐级缩到能编为止，保持长宽比；具体停在 90% 的哪一级由编码器判定决定。
        assertTrue(target.cssHeight < 3000);
        assertTrue(target.cssWidth < 610);
    }

    @Test
    public void probeFailureIsAllowedAndNotScaled() {
        // v11 3.3：试编本身失败（codec 忙 / 没有编码器）放行；默认视口不做缩放。
        BrowserViewport target = BrowserViewport.resolve(null, null, null, BrowserViewport.ofScreen(1080, 2240),
                PROBE_FAILED, 30);
        assertTrue(target.sameSize(BrowserViewport.ofCss(540, 1120)));
        assertTrue(BrowserViewport.allowed(BrowserViewport.ProbeResult.PROBE_FAILED));
        assertTrue(BrowserViewport.allowed(BrowserViewport.ProbeResult.SUPPORTED));
        assertFalse(BrowserViewport.allowed(BrowserViewport.ProbeResult.UNSUPPORTED_SIZE));
    }

    @Test
    public void screenDefaultStopsShrinkingAndCallerRejects() {
        BrowserViewport.EncoderProbe never =
                (physicalWidth, physicalHeight, fps) -> BrowserViewport.ProbeResult.UNSUPPORTED_SIZE;
        BrowserViewport target = BrowserViewport.resolve(null, null, null, BrowserViewport.ofScreen(1080, 2240),
                never, 30);
        // 缩到最小也不会无限缩：交给调用方的超限文案说明失败原因。
        assertTrue(target.cssWidth >= 1 && target.cssHeight >= 1);
        assertFalse(BrowserViewport.allowed(
                never.probe(target.physicalWidth(), target.physicalHeight(), 30)));
    }

    @Test
    public void limitMessageStatesRequestAndNextStep() {
        BrowserViewport target = BrowserViewport.ofCss(2400, 3400);
        assertEquals("视口超出这台手机的编码器能力：2400×3400 CSS、30fps（换更小的 --width/--height 再试）",
                target.describeLimit(30));
    }
}

package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/** 浏览器控制的状态分档：没绑定不能说成正在启动，绑定失败才是不可用。 */
public class BrowserCoordinatorTest {
    @Test
    public void unboundBrowserIsIdleUnlessBindingFailed() {
        assertEquals("idle", BrowserCoordinator.stateFor(false, false, null));
        assertEquals("unavailable", BrowserCoordinator.stateFor(false, true, null));
    }

    @Test
    public void boundButChannelNotReadyIsStarting() {
        assertEquals("starting", BrowserCoordinator.stateFor(true, false, null));
    }

    @Test
    public void boundWithChannelFollowsServiceState() {
        assertEquals("idle", BrowserCoordinator.stateFor(true, false, "idle"));
        assertEquals("running", BrowserCoordinator.stateFor(true, false, "running"));
    }

    /**
     * 接入器模式的真实次序：绑定回调先到（此时基础设施还没建、控制通道还没就绪），页面随后才读状态。
     * 事实到了就是「正在启动」，通道就绪后是「已打开」。
     */
    @Test
    public void bindingFactArrivesBeforeFirstRead() {
        assertEquals("starting", BrowserCoordinator.stateFor(true, false, null));
        assertEquals("running", BrowserCoordinator.stateFor(true, false, "running"));
    }

    /**
     * 反例：协调者没收到绑定事实时，即使控制通道已经在报 running，也会把在跑的浏览器说成「未运行」。
     * 这就是「绑定早于 ensureInfrastructure()」那一版的毛病——事实必须落在读状态的那个实例上。
     */
    @Test
    public void coordinatorWithoutBindingFactCannotSeeRunningBrowser() {
        assertEquals("idle", BrowserCoordinator.stateFor(false, false, "running"));
    }
}

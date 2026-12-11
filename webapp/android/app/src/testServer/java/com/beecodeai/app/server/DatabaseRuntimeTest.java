package com.beecodeai.app.server;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * 看护暂停判据的回归：看护线程自己停过（App 被系统冻结 / 设备休眠）时，不能把这段
 * 空窗当成数据库停滞——否则醒来会拿冻结前的旧心跳误杀一个健康的库。
 */
public class DatabaseRuntimeTest {
    @Test
    public void normalCheckIsNotPaused() {
        assertFalse(DatabaseRuntime.watchdogPaused(0L));
        assertFalse(DatabaseRuntime.watchdogPaused(5_000L));
        assertFalse(DatabaseRuntime.watchdogPaused(30_000L));
    }

    @Test
    public void missedChecksMeanWatcherWasPaused() {
        assertTrue(DatabaseRuntime.watchdogPaused(30_001L));
        assertTrue(DatabaseRuntime.watchdogPaused(1_004_000L));
    }
}

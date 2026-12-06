package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

/**
 * 停止原因记账规则：先到优先、进程不在不置、取完清空、默认 unexpected。
 */
public class StopReasonTest {
    @Test
    public void markOnlyWhenProcessExists() {
        assertEquals("backup", StopReason.mark(null, true, "backup"));
        assertNull("进程不在时不置标记，避免串到下一次意外退出", StopReason.mark(null, false, "backup"));
    }

    @Test
    public void firstReasonWins() {
        assertEquals("user-stop", StopReason.mark("user-stop", true, "service-destroy"));
        assertEquals("user-stop", StopReason.mark("user-stop", false, "backup"));
    }

    @Test
    public void takeDefaultsToUnexpected() {
        assertEquals("unexpected", StopReason.take(null));
        assertEquals("user-stop", StopReason.take("user-stop"));
    }
}

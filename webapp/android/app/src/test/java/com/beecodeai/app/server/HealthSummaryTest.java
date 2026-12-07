package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

/**
 * health 摘要：只取 state/error；拿不到有效响应写 state=unreachable；旧 Server 没有 state 时留空。
 * 与安装器（deploy/installer/report.sh 的 server_health_summary）同一口径。
 */
public class HealthSummaryTest {
    @Test
    public void includesStateAndError() {
        assertEquals("state=database_unavailable error=connection_refused",
                ServerRuntimeService.healthSummary(
                        "{\"state\":\"database_unavailable\",\"error\":\"connection_refused\",\"ready\":false}"));
    }

    @Test
    public void omitsNullError() {
        assertEquals("state=database_initializing",
                ServerRuntimeService.healthSummary(
                        "{\"state\":\"database_initializing\",\"error\":null,\"ready\":false}"));
    }

    @Test
    public void unreachableWhenNoUsableResponse() {
        assertEquals("state=unreachable", ServerRuntimeService.healthSummary(null));
        assertEquals("state=unreachable", ServerRuntimeService.healthSummary(""));
        assertEquals("state=unreachable", ServerRuntimeService.healthSummary("not json"));
    }

    @Test
    public void emptyWhenOldServerHasNoState() {
        assertNull(ServerRuntimeService.healthSummary("{\"ready\":true}"));
    }
}

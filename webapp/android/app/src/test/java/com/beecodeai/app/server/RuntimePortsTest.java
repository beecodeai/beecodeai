package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class RuntimePortsTest {
    @Test
    public void prodKeepsExistingPorts() {
        RuntimePorts ports = RuntimePorts.preferred("prod");
        assertEquals(9630, ports.server);
        assertEquals(5432, ports.postgres);
        assertEquals(7700, ports.meilisearch);
        assertEquals(5037, ports.adb);
        assertTrue(RuntimePorts.isFixed("prod"));
    }

    @Test
    public void qaUsesFixedBlock() {
        RuntimePorts ports = RuntimePorts.preferred("qa");
        assertEquals(9640, ports.server);
        assertEquals(9641, ports.postgres);
        assertEquals(9642, ports.meilisearch);
        assertEquals(9643, ports.adb);
        assertTrue(RuntimePorts.isFixed("qa"));
    }

    @Test
    public void deploymentHashIsStableAndInRange() {
        RuntimePorts first = RuntimePorts.preferred("t45412");
        RuntimePorts again = RuntimePorts.preferred("t45412");
        assertEquals(first.server, again.server);
        assertEquals(23104, first.server);
        assertEquals(23105, first.postgres);
        assertEquals(23106, first.meilisearch);
        assertEquals(23107, first.adb);
        assertTrue(first.server >= 12000);
        assertTrue(first.adb <= 31999);
        assertFalse(RuntimePorts.isFixed("t45412"));
    }

    @Test
    public void differentDeploymentsGetDifferentBlocks() {
        RuntimePorts a = RuntimePorts.preferred("t45412");
        RuntimePorts b = RuntimePorts.preferred("t45355");
        RuntimePorts c = RuntimePorts.preferred("t45366");
        assertNotEquals(a.server, b.server);
        assertNotEquals(a.server, c.server);
        assertNotEquals(b.server, c.server);
        assertEquals(19768, b.server);
        assertEquals(19896, c.server);
    }

    @Test
    public void slotIsAlwaysInRange() {
        // 负数 hashCode 也要落到 0..4999，端口段不能为负或越界。
        for (String deployment : new String[]{"a", "t45412", "zzzzzzzzzzzzzzzz"}) {
            int slot = RuntimePorts.slotOf(deployment);
            assertTrue(slot >= 0);
            assertTrue(slot < 5000);
            RuntimePorts ports = RuntimePorts.block(slot);
            assertTrue(ports.server >= 12000);
            assertTrue(ports.adb <= 31999);
        }
        assertEquals(12000, RuntimePorts.block(0).server);
        assertEquals(31996, RuntimePorts.block(4999).server);
    }
}

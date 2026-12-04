package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.net.InetAddress;
import java.net.ServerSocket;

public class RuntimePortsTest {
    @Test
    public void prodKeepsExistingPorts() {
        RuntimePorts ports = RuntimePorts.preferred("prod");
        assertEquals(9630, ports.server);
        assertEquals(5432, ports.postgres);
        assertEquals(7700, ports.meilisearch);
        assertEquals(5037, ports.adb);
        assertTrue(RuntimePorts.isFixed("prod"));
        assertTrue(RuntimePorts.isProd("prod"));
    }

    @Test
    public void qaServerStartsAtProdPlus100() {
        RuntimePorts ports = RuntimePorts.preferred("qa");
        assertEquals(9730, ports.server);
        assertEquals(5532, ports.postgres);
        assertEquals(7800, ports.meilisearch);
        assertEquals(5137, ports.adb);
        assertTrue(RuntimePorts.isFixed("qa"));
        assertFalse(RuntimePorts.isProd("qa"));
    }

    @Test
    public void deploymentHashIsStableAndInRange() {
        RuntimePorts first = RuntimePorts.preferred("t45412");
        RuntimePorts again = RuntimePorts.preferred("t45412");
        assertEquals(first.server, again.server);
        assertEquals(10606, first.server);
        assertEquals(5532, first.postgres);
        assertEquals(7800, first.meilisearch);
        assertEquals(5137, first.adb);
        assertTrue(first.server >= 9830);
        assertTrue(first.server <= 10829);
        assertFalse(RuntimePorts.isFixed("t45412"));
    }

    @Test
    public void differentDeploymentsGetDifferentServerPorts() {
        RuntimePorts a = RuntimePorts.preferred("t45412");
        RuntimePorts b = RuntimePorts.preferred("t45355");
        RuntimePorts c = RuntimePorts.preferred("t45366");
        assertNotEquals(a.server, b.server);
        assertNotEquals(a.server, c.server);
        assertNotEquals(b.server, c.server);
        assertEquals(10772, b.server);
        assertEquals(10804, c.server);
    }

    @Test
    public void slotIsAlwaysInRange() {
        // 负数 hashCode 也要落到 0..999，Server 不能为负或越界。
        for (String deployment : new String[]{"a", "t45412", "zzzzzzzzzzzzzzzz"}) {
            int slot = RuntimePorts.slotOf(deployment);
            assertTrue(slot >= 0);
            assertTrue(slot < 1000);
            int server = 9830 + slot;
            assertTrue(server >= 9830);
            assertTrue(server <= 10829);
        }
    }

    @Test
    public void loopbackOnlyListenerIsNotFreeForServer() throws Exception {
        try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            int port = socket.getLocalPort();
            assertFalse(RuntimePorts.portFree(port, true));
            assertFalse(RuntimePorts.portFree(port, false));
        }
    }

    @Test
    public void rangesAreDisjointAndBelowEphemeral() {
        int[] prodServer = RuntimePorts.serverRange("prod");
        int[] qaServer = RuntimePorts.serverRange("qa");
        int[] otherServer = RuntimePorts.serverRange("t45412");
        assertEquals(9630, prodServer[0]);
        assertEquals(9729, prodServer[1]);
        assertEquals(9730, qaServer[0]);
        assertEquals(9829, qaServer[1]);
        assertEquals(9830, otherServer[0]);
        assertEquals(10829, otherServer[1]);

        assertTrue(RuntimePorts.postgresRange("prod")[1] < RuntimePorts.postgresRange("qa")[0]);
        assertTrue(RuntimePorts.meilisearchRange("prod")[1] < RuntimePorts.meilisearchRange("qa")[0]);
        assertTrue(RuntimePorts.adbRange("prod")[1] < RuntimePorts.adbRange("qa")[0]);
        assertTrue(RuntimePorts.serverRange("t45412")[1] < 32768);
    }
}

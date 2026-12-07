package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

public class AdbAddressFilterTest {
    @Test
    public void ownIpv4Matches() {
        Set<String> local = new HashSet<>();
        local.add("192.0.2.10");
        local.add("198.51.100.20");
        assertTrue(AdbAddressFilter.isSelf("192.0.2.10", local));
        assertTrue(AdbAddressFilter.isSelf("198.51.100.20", local));
        assertFalse(AdbAddressFilter.isSelf("203.0.113.30", local));
    }

    @Test
    public void ipv6ScopeAndBracketsAreNormalized() {
        assertEquals("fe80::1", AdbAddressFilter.normalize("fe80::1%wlan0"));
        assertEquals("2001:db8::1", AdbAddressFilter.normalize("[2001:DB8::1]"));
        Set<String> local = Collections.singleton("fe80::1");
        assertTrue(AdbAddressFilter.isSelf("fe80::1%wlan0", local));
    }

    @Test
    public void emptyLocalSetDoesNotMatch() {
        assertFalse(AdbAddressFilter.isSelf("192.0.2.10", Collections.emptySet()));
    }
}

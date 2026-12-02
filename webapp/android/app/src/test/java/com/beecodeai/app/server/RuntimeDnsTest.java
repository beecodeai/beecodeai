package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** RuntimeDns 里与平台无关的判定：socket 名与「是否需要重写」。 */
public class RuntimeDnsTest {
    @Test
    public void socketNameIsStablePerPackageAndUser() {
        assertEquals("bee-dns.com.beecodeai.app.prod.server.0",
                RuntimeDns.socketName("com.beecodeai.app.prod.server", 0));
        assertEquals("bee-dns.com.beecodeai.app.prod.server.10",
                RuntimeDns.socketName("com.beecodeai.app.prod.server", 10));
    }

    @Test
    public void writesWhenContentChanges() {
        assertTrue(RuntimeDns.needsWrite("nameserver 1.1.1.1\n", "nameserver 8.8.8.8\n", false, false, false));
    }

    @Test
    public void writesWhenAnyFileIsMissingEvenIfContentIsSame() {
        String text = "nameserver 1.1.1.1\n";
        assertFalse(RuntimeDns.needsWrite(text, text, false, false, false));
        assertTrue(RuntimeDns.needsWrite(text, text, true, false, false));
        assertTrue(RuntimeDns.needsWrite(text, text, false, true, false));
        assertTrue(RuntimeDns.needsWrite(text, text, false, false, true));
    }
}

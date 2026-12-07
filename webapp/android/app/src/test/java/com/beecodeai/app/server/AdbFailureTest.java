package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class AdbFailureTest {
    @Test
    public void reachablePortIsAuthFailureEvenWithoutReason() {
        assertEquals(AdbFailure.Kind.AUTH,
                AdbFailure.classify("failed to connect to 127.0.0.1:42127", true));
    }

    @Test
    public void refusedPortIsStale() {
        assertEquals(AdbFailure.Kind.REFUSED,
                AdbFailure.classify("failed to connect to '127.0.0.1:42569': Connection refused", false));
    }

    @Test
    public void unknownWhenNothingSaysOtherwise() {
        assertEquals(AdbFailure.Kind.UNKNOWN, AdbFailure.classify("adb 命令超时", false));
        assertEquals(AdbFailure.Kind.UNKNOWN, AdbFailure.classify("", false));
    }
}

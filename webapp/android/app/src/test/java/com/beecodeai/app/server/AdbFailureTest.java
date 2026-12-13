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

    /** 冷启动后第一轮认证失败不判配对失效：再试一轮，别让用户白去重新配对。 */
    @Test
    public void firstAuthFailureRetriesBeforeAskingToPair() {
        assertEquals(false, AdbFailure.needsPairing(1, false));
        assertEquals(true, AdbFailure.needsPairing(2, false));
    }

    /** 已经是「需要配对」就保持：否则提示会在两轮之间来回跳。 */
    @Test
    public void alreadyNeedsPairStays() {
        assertEquals(true, AdbFailure.needsPairing(0, true));
        assertEquals(true, AdbFailure.needsPairing(1, true));
    }

    @Test
    public void unknownWhenNothingSaysOtherwise() {
        assertEquals(AdbFailure.Kind.UNKNOWN, AdbFailure.classify("adb 命令超时", false));
        assertEquals(AdbFailure.Kind.UNKNOWN, AdbFailure.classify("", false));
    }
}

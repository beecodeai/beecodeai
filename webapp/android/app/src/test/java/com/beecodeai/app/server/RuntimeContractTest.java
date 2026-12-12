package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.json.JSONObject;
import org.junit.Test;

import java.util.HashSet;
import java.util.Set;

/** 合同自检：21 条命令都有预算、处理器能注册、信封与错误码可用。 */
public class RuntimeContractTest {
    private static final String[] ALL = {
            RuntimeCommands.GET_RUNTIME_STATUS, RuntimeCommands.START_RUNTIME,
            RuntimeCommands.STOP_RUNTIME, RuntimeCommands.RESTART_COMPONENT,
            RuntimeCommands.SET_AUTO_START,
            ViewerCommands.GET_VIEWER_STATUS, ViewerCommands.START_VIEWER,
            ViewerCommands.STOP_VIEWER,
            DeviceCommands.SET_PHANTOM_GUARD, DeviceCommands.REFRESH_ADB,
            DeviceCommands.ENABLE_ADB, DeviceCommands.DISABLE_ADB, DeviceCommands.PAIR_ADB,
            DaemonCommands.CONNECT_DAEMON, DaemonCommands.REFRESH_DAEMON_INFO,
            DaemonCommands.START_DAEMON, DaemonCommands.STOP_DAEMON,
            DaemonCommands.UNINSTALL_DAEMON,
            BackupCommands.EXPORT_BACKUP, BackupCommands.GET_BACKUP_STATUS,
            BackupCommands.CANCEL_BACKUP,
    };

    @Test
    public void everyCommandHasBudget() {
        assertEquals(21, ALL.length);
        assertEquals(21, RuntimeContract.METHODS.size());
        for (String method : ALL) {
            assertTrue("missing " + method, RuntimeContract.METHODS.contains(method));
            long budget = RuntimeContract.timeoutFor(method);
            assertTrue(method + " budget", budget >= 3_000L);
        }
        // 预算按命令区分，不再按方法名默认值一刀切。
        assertTrue(RuntimeContract.timeoutFor(DaemonCommands.CONNECT_DAEMON)
                > RuntimeContract.timeoutFor(ViewerCommands.GET_VIEWER_STATUS));
    }

    @Test
    public void unknownCommandKeepsDefaultBudget() {
        assertEquals(RuntimeContract.DEFAULT_TIMEOUT_MS,
                RuntimeContract.timeoutFor("noSuchCommand"));
    }

    @Test
    public void registryRejectsUnknownAndReturnsRegistered() throws Exception {
        RuntimeContract.Registry registry = new RuntimeContract.Registry();
        for (String method : ALL) {
            registry.register(method, RuntimeContract.timeoutFor(method),
                    params -> new JSONObject().put("ok", true));
        }
        assertEquals(new HashSet<>(java.util.Arrays.asList(ALL)), registry.methods());
        assertNotNull(registry.require(RuntimeCommands.GET_RUNTIME_STATUS));
        try {
            registry.require("noSuchCommand");
            fail("expected UnknownCommand");
        } catch (RuntimeContract.IpcException error) {
            assertEquals(RuntimeContract.UNKNOWN_COMMAND, error.code);
        }
    }

    @Test
    public void methodsAreUnique() {
        Set<String> unique = new HashSet<>(java.util.Arrays.asList(ALL));
        assertEquals(ALL.length, unique.size());
    }

    @Test
    public void parseRejectsBrokenEnvelope() {
        try {
            RuntimeContract.parse("{not json");
            fail("expected ProtocolError");
        } catch (RuntimeContract.IpcException error) {
            assertEquals(RuntimeContract.PROTOCOL_ERROR, error.code);
        }
        try {
            assertEquals(0, RuntimeContract.parse("").length());
        } catch (RuntimeContract.IpcException error) {
            fail("empty payload should be an empty object");
        }
    }

    @Test
    public void errorCodesAreDistinct() {
        Set<String> codes = new HashSet<>(java.util.Arrays.asList(
                RuntimeContract.SERVICE_UNAVAILABLE, RuntimeContract.TIMEOUT,
                RuntimeContract.PROTOCOL_ERROR, RuntimeContract.UNKNOWN_COMMAND,
                RuntimeContract.INVALID_PARAMS, RuntimeContract.NOT_CONFIGURED,
                RuntimeContract.NOT_RUNNING, RuntimeContract.BUSY, RuntimeContract.FAILED));
        assertEquals(9, codes.size());
    }

    @Test
    public void noLegacyCommandNames() {
        assertFalse(RuntimeContract.METHODS.contains("getStatus"));
        assertFalse(RuntimeContract.METHODS.contains("status"));
        assertFalse(RuntimeContract.METHODS.contains("startServer"));
        assertFalse(RuntimeContract.METHODS.contains("stopServer"));
        assertFalse(RuntimeContract.METHODS.contains("refreshComputerInfo"));
        assertFalse(RuntimeContract.METHODS.contains("backupExport"));
    }
}

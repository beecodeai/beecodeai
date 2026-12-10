package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.After;
import org.junit.Test;

/** 状态派生：通知文案只从单一状态推导；组件失败不互相吞掉。 */
public class RuntimeStateTest {
    @After
    public void reset() {
        RuntimeState.resetForTest();
    }

    @Test
    public void idleHasNoNotification() {
        assertNull(RuntimeState.notificationText());
    }

    @Test
    public void serverAndDaemonTextFollowRealState() {
        RuntimeState.setServer(RuntimeState.SERVER_RUNNING, RuntimeState.runningDetail());
        assertEquals("服务已启动", RuntimeState.notificationText());

        RuntimeState.setDaemon(RuntimeState.DAEMON_STARTING, "接入器重启中…");
        assertEquals("本机服务器和接入器运行中", RuntimeState.notificationText());

        RuntimeState.markDaemonConnected();
        assertEquals("本机服务器和接入器运行中", RuntimeState.notificationText());

        // 只有接入器（接入器模式）：文案只提接入器。
        RuntimeState.markServerStopped();
        assertEquals("接入器运行中", RuntimeState.notificationText());
    }

    @Test
    public void databaseFailureDoesNotSwallowServerState() {
        RuntimeState.setServer(RuntimeState.SERVER_RUNNING, RuntimeState.runningDetail());
        RuntimeState.markDaemonConnected();
        RuntimeState.setDatabase(RuntimeState.DATABASE_UP);

        RuntimeState.markDatabaseUnavailable();

        assertEquals(RuntimeState.SERVER_RUNNING, RuntimeState.serverState());
        assertEquals(RuntimeState.DATABASE_DOWN, RuntimeState.databaseState());
        assertEquals("服务已启动，数据库不可用", RuntimeState.serverDetail());
        assertTrue(RuntimeState.hasDaemon());
    }

    @Test
    public void searchDegradeAppendsToRunningDetail() {
        RuntimeState.setServer(RuntimeState.SERVER_RUNNING, RuntimeState.runningDetail());
        RuntimeState.markSearchUnavailable();
        assertEquals("服务已启动 · 搜索不可用", RuntimeState.serverDetail());

        RuntimeState.setDatabase(RuntimeState.DATABASE_DOWN);
        RuntimeState.markDatabaseUnavailable();
        assertEquals("服务已启动，数据库不可用 · 搜索不可用", RuntimeState.serverDetail());
    }

    @Test
    public void stopResetsComponentFacts() {
        RuntimeState.setServer(RuntimeState.SERVER_RUNNING, "服务已启动");
        RuntimeState.setDatabase(RuntimeState.DATABASE_DOWN);
        RuntimeState.setDatabaseExitCode(137);
        RuntimeState.setSearchDown(true);

        RuntimeState.markServerStopped();

        assertEquals(RuntimeState.SERVER_IDLE, RuntimeState.serverState());
        assertEquals(RuntimeState.DATABASE_UNKNOWN, RuntimeState.databaseState());
        assertEquals(-1, RuntimeState.databaseExitCode());
        assertEquals(false, RuntimeState.searchDown());
    }

    @Test
    public void backupRestoringKeepsNotification() {
        RuntimeState.setServer(RuntimeState.SERVER_RUNNING, RuntimeState.runningDetail());
        RuntimeState.backupRestoring = true;
        assertEquals("正在导出备份 · 恢复服务", RuntimeState.notificationText());
        assertEquals("服务已启动", RuntimeState.normalNotificationText());
    }
}

package com.beecodeai.app.server;

/**
 * 运行时状态的唯一真源：Server / 接入器 / 数据库 / 搜索 / 备份。
 *
 * <p>为什么要把状态收拢到一个类：改造前这些字段散在监护服务里，通知、状态 JSON、备份、
 * 安装上报、看护线程各自读一份，出现了「启动失败 + 服务已启动」这种自相矛盾的组合。
 * 现在所有写入都经过这里，通知文案也只从这里派生，读的人不会看到两份状态。
 *
 * <p>字段取值就是本机页状态 JSON 的取值（idle / installing / running / failed 等），
 * 页面不用改。组件状态彼此独立：数据库失败不改 Server 状态，Server 失败才停接入器。
 */
final class RuntimeState {
    static final String SERVER_IDLE = "idle";
    static final String SERVER_INSTALLING = "installing";
    static final String SERVER_RUNNING = "running";
    static final String SERVER_FAILED = "failed";

    static final String DAEMON_UNCONFIGURED = "unconfigured";
    static final String DAEMON_STARTING = "starting";
    static final String DAEMON_RUNNING = "running";
    static final String DAEMON_STOPPED = "stopped";

    /** 本机页「数据库」行的取值：unknown = 本轮还没拉过，不假装它是正常的。 */
    static final String DATABASE_UNKNOWN = "unknown";
    static final String DATABASE_UP = "up";
    static final String DATABASE_DOWN = "down";

    private static volatile String serverState = SERVER_IDLE;
    private static volatile String serverDetail = "";
    private static volatile String daemonState = DAEMON_UNCONFIGURED;
    private static volatile String daemonDetail = "";
    private static volatile int daemonComputerId = -1;
    private static volatile long daemonStartedAt;
    private static volatile String databaseState = DATABASE_UNKNOWN;
    private static volatile int databaseExitCode = -1;
    private static volatile boolean searchDown;
    /** 部署引导码：只给 bootstrap 页自动填入，不在控制面常显。 */
    static volatile String bootstrapCode = null;
    /** 备份导出期间运行时被暂停：心跳看护与 reconcile 都跳过，不能被当成组件卡死。 */
    static volatile boolean backupActive;
    /** 导出收尾阶段：通知保持「正在导出备份 · 恢复服务」，不被启动过程覆盖。 */
    static volatile boolean backupRestoring;
    /** 导出期间运行时被按下：reconcile 停组件但不改期望状态，导出结束按最新期望状态收敛。 */
    static volatile boolean backupHold;

    private RuntimeState() {}

    static String serverState() {
        return serverState;
    }

    static String serverDetail() {
        return serverDetail;
    }

    static void setServer(String state, String detail) {
        serverState = state;
        serverDetail = detail == null ? "" : detail;
    }

    static void setServerDetail(String detail) {
        serverDetail = detail == null ? "" : detail;
    }

    /** 用户停止后，正在跑的自检/初始化不再把状态改回就绪。 */
    static void markServerStopped() {
        serverState = SERVER_IDLE;
        serverDetail = "";
        databaseState = DATABASE_UNKNOWN;
        databaseExitCode = -1;
        searchDown = false;
    }

    static String daemonState() {
        return daemonState;
    }

    static String daemonDetail() {
        return daemonDetail;
    }

    static void setDaemon(String state, String detail) {
        daemonState = state;
        daemonDetail = detail == null ? "" : detail;
    }

    static int daemonComputerId() {
        return daemonComputerId;
    }

    static void setDaemonComputerId(int id) {
        daemonComputerId = id;
    }

    static long daemonStartedAt() {
        return daemonStartedAt;
    }

    static void markDaemonConnected() {
        daemonState = DAEMON_RUNNING;
        daemonDetail = "";
        daemonStartedAt = System.currentTimeMillis();
    }

    static void daemonStartedAtReset() {
        daemonStartedAt = 0;
    }

    /** 接入器正在跑（或正在启动）：服务是它的宿主，不能随便销毁。 */
    static boolean hasDaemon() {
        return DAEMON_RUNNING.equals(daemonState)
                || DAEMON_STARTING.equals(daemonState);
    }

    static String databaseState() {
        return databaseState;
    }

    static void setDatabase(String state) {
        databaseState = state;
    }

    static int databaseExitCode() {
        return databaseExitCode;
    }

    static void setDatabaseExitCode(int code) {
        databaseExitCode = code;
    }

    static boolean searchDown() {
        return searchDown;
    }

    static void setSearchDown(boolean down) {
        searchDown = down;
    }

    /**
     * 数据库不可用：只改数据库组件和本机页说明，Server 仍是运行中，接入器不动。
     * 改造前这里会把整体状态置成 failed，数据库掉了连服务状态一起吞掉。
     */
    static void markDatabaseUnavailable() {
        databaseState = DATABASE_DOWN;
        if (!SERVER_RUNNING.equals(serverState)) return;
        serverDetail = runningDetail();
    }

    /** 搜索降级：只改运行说明，不把已停止/失败的状态改脏。 */
    static void markSearchUnavailable() {
        searchDown = true;
        if (!SERVER_RUNNING.equals(serverState)) return;
        serverDetail = runningDetail();
    }

    /** 运行中的说明：由组件状态推导，不在各个失败路径里手拼。 */
    static String runningDetail() {
        String text = DATABASE_DOWN.equals(databaseState) ? "服务已启动，数据库不可用" : "服务已启动";
        return searchDown ? text + " · 搜索不可用" : text;
    }

    /** 前台通知文案；null 表示没有可显示的运行状态（应收起通知）。 */
    static String notificationText() {
        if (backupRestoring) return "正在导出备份 · 恢复服务";
        return normalNotificationText();
    }

    /** 导出结束后要恢复的常规通知文案；null 表示没有可显示的运行状态。 */
    static String normalNotificationText() {
        if (SERVER_RUNNING.equals(serverState) && hasDaemon()) return "本机服务器和接入器运行中";
        if (hasDaemon() || DAEMON_STARTING.equals(daemonState)) return "接入器运行中";
        if (SERVER_RUNNING.equals(serverState)) return "服务已启动";
        if (SERVER_INSTALLING.equals(serverState)) {
            return serverDetail.isEmpty() ? "正在准备运行环境…" : serverDetail;
        }
        return null;
    }

    /** 测试用：把静态状态复位，避免用例互相污染。 */
    static void resetForTest() {
        serverState = SERVER_IDLE;
        serverDetail = "";
        daemonState = DAEMON_UNCONFIGURED;
        daemonDetail = "";
        daemonComputerId = -1;
        daemonStartedAt = 0;
        databaseState = DATABASE_UNKNOWN;
        databaseExitCode = -1;
        searchDown = false;
        bootstrapCode = null;
        backupActive = false;
        backupRestoring = false;
        backupHold = false;
    }
}

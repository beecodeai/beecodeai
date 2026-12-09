package com.beecodeai.app.server;

import com.beecodeai.app.BuildConfig;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.ServiceConnection;
import android.net.wifi.WifiManager;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import android.os.Parcel;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;

import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.TimeUnit;

/** Foreground supervisor for the bundled phone server runtime. */
public class ServerRuntimeService extends Service {
    private static final String TAG = "BeeServerRuntime";
    private static final String CHANNEL_ID = "beecodeai-server";
    private static final int NOTIFICATION_ID = 44509;
    private static final String ACTION_START = "com.beecodeai.app.server.START";
    /** 只起接入器，不启动 PG / Server。 */
    private static final String ACTION_START_DAEMON = "com.beecodeai.app.server.START_DAEMON";
    /** 国内镜像：npm 与多数引擎安装器用 npmmirror，Goose 用腾讯云 npm；pip 用阿里云。 */
    private static final String NPM_REGISTRY = "https://registry.npmmirror.com";
    private static final String PIP_INDEX_URL = "https://mirrors.aliyun.com/pypi/simple/";
    private static final String PIP_TRUSTED_HOST = "mirrors.aliyun.com";

    public static final String STATE_IDLE = "idle";
    public static final String STATE_INSTALLING = "installing";
    public static final String STATE_READY = "ready";
    public static final String STATE_RUNNING = "running";
    public static final String STATE_FAILED = "failed";

    /** 接入器状态：未配置 / 拉起中 / 运行中 / 已停止。 */
    public static final String DAEMON_UNCONFIGURED = "unconfigured";
    public static final String DAEMON_STARTING = "starting";
    public static final String DAEMON_RUNNING = "running";
    public static final String DAEMON_STOPPED = "stopped";

    /** 部署引导码：只给 bootstrap 页自动填入，不在控制面常显。 */
    public static volatile String bootstrapCode = null;
    public static volatile String daemonState = DAEMON_UNCONFIGURED;
    public static volatile String daemonDetail = "";
    /** 已连接的电脑；-1 表示没有。 */
    public static volatile int daemonComputerId = -1;

    /** 控制面读取的运行状态；只在主进程内使用。 */
    public static volatile String state = STATE_IDLE;
    private RuntimeDns runtimeDns;
    /** 本机服务日志轮转线程；随服务 onCreate 起、onDestroy 停。 */
    private ServiceLogRotation logRotation;
    /** 本次运行解析出的四端口段；prod/qa 固定，其它 deployment 优先/后备。 */
    private volatile RuntimePorts ports = RuntimePorts.current();
    public static volatile String detail = "";

    /** 安装阶段「连续多久没有任何新文件」才判卡死：不是总时长，慢机不会被误杀。 */
    private static final long INSTALL_STALL_TIMEOUT_MS = 5 * 60_000L;

    /** 每次启动递增，用作安装临时目录的代际：上一代的残留不会和这一代写同一棵树。 */
    private static volatile int generation;
    /** 取消后 worker 还没退出时又点了启动：等它退出后自动再起一轮，这次点击不能丢。 */
    private static volatile boolean pendingStart;
    /** 安装阶段最后一次新进度的时间；0 表示安装已结束，看门狗不再看。 */
    private static volatile long lastProgressAt;
    /** 看门狗已判超时：取消标记不是用户操作，不能把失败改回未运行。 */
    private static volatile boolean installTimedOut;

    public static void setFailure(String message) {
        state = STATE_FAILED;
        detail = message;
    }

    /**
     * 失败：状态 + 通知 + 日志一次写全。
     * updateNotification 是实例方法，所以它也是实例方法；watcher 没有日志句柄时传 null。
     */
    private void fail(FileOutputStream log, String code, String message, String notification) {
        fail(log, code, message, notification, null);
    }

    /**
     * 失败：界面文案（message / notification）和 install/end 的 detail 分开。
     * detail 只放「固定码说不了的原因」：internal.* 的原始错误、server.ready_timeout 的 health 摘要；
     * 其余传 null，站点靠 code 就能判断。
     */
    private void fail(FileOutputStream log, String code, String message, String notification,
                      String reportDetail) {
        setFailure(message);
        updateNotification(notification);
        if (log != null) writeLog(log, "FATAL " + message);
        InstallReporter.Attempt attempt = installAttempt;
        if (attempt != null) attempt.fail(code, reportDetail);
    }

    /** 没有日志句柄的调用点（catch 块里资源已出作用域、watcher 线程）单独开一次追加写。 */
    private void failWithLog(File logFile, String code, String message, String notification) {
        try (FileOutputStream log = new FileOutputStream(logFile, true)) {
            fail(log, code, message, notification);
        } catch (Exception ignored) {
        }
    }

    public static void markStopped() {
        state = STATE_IDLE;
        detail = "";
        // 进程都杀掉了：数据库状态回到「未知」，不要把上一轮的退出码一直挂在界面上。
        databaseStarted = false;
        databaseDown = false;
        databaseExitCode = -1;
        dbPid = -1;
    }

    /** 安装成功：先摘下 Attempt，再发结束，避免随后 watcher 的失败把成功覆盖成失败。 */
    private void reportInstallSuccess() {
        InstallReporter.Attempt attempt = installAttempt;
        installAttempt = null;
        if (attempt != null) attempt.success();
    }

    /**
     * 服务起来了但 30 秒内没就绪：界面保持「服务已启动，数据库不可用」，安装上报按失败处理。
     * message 用 health 的 state/error——固定码 server.ready_timeout 说不清是库连不上、初始化失败还是没响应。
     */
    private void reportInstallNotReady(String health) {
        InstallReporter.Attempt attempt = installAttempt;
        installAttempt = null;
        if (attempt != null) attempt.fail("server.ready_timeout", healthSummary(health));
    }

    /** 未归类异常按当前阶段给码，保留 stage；都归到 internal.crashed 会丢掉阶段信息。 */
    private static String phaseCode(String phase) {
        switch (phase) {
            case "database":
                return "database.start_failed";
            case "search":
                return "search.start_failed";
            case "server":
                return "server.start_failed";
            default:
                return "runtime.install_failed";
        }
    }

    /**
     * 接入已有服务器：写入接入器配置、写用法标记，然后只拉起接入器。
     *
     * 预校验与 enroll 已经在 {@link DaemonConnection} 里做完（失败直接回给界面），这里
     * 只落盘并启动。写入失败把原因返回给调用方，不留下半截配置。
     */
    public static String connectDaemon(
            Context context,
            String serverUrl,
            int computerId,
            String computerToken,
            boolean daemonMode) {
        stopDaemonRuntime(context);
        daemonCancelled = false;
        try {
            File dataRoot = new File(context.getFilesDir(), "data");
            File daemonDir = new File(dataRoot, "daemon");
            if (!daemonDir.isDirectory() && !daemonDir.mkdirs())
                return "接入配置没有保存成功：无法创建目录。";
            JSONObject config = new JSONObject();
            config.put("computerId", computerId);
            config.put("serverUrl", serverUrl);
            config.put("computerToken", computerToken);
            File configFile = new File(daemonDir, "daemon-config.json");
            java.nio.file.Files.write(
                    configFile.toPath(), config.toString().getBytes(StandardCharsets.UTF_8));
            configFile.setReadable(true, true);
            configFile.setWritable(true, true);
            // 一次性注册码已经用掉了：留着会在配置失效后被当成启动前提。
            java.nio.file.Files.deleteIfExists(new File(dataRoot, "daemon-code.txt").toPath());
            // 用法由调用方决定：接入页传 daemon；本机服务器给自己写配置时传 server。
            HostMode.write(context, daemonMode ? HostMode.DAEMON : HostMode.SERVER);
        } catch (Exception error) {
            Log.e(TAG, "daemon: save connect config failed", error);
            return "接入配置没有保存成功：" + error;
        }
        daemonComputerId = computerId;
        markDaemonStarting();
        // host=server：本机服务器自己给接入器写配置。服务器正在这个进程里跑时绝不能走
        // daemon-only——那条路会「清掉上一轮运行环境进程」，把当前正在服务的 PG / 搜索 /
        // Server 一起杀掉（真机实测：服务刚起来就 code=137 退出，界面只剩「接入器不可达」）。
        // 这里只重新绑定 :daemon，本机服务器不受影响。
        ServerRuntimeService current = instance;
        if (!daemonMode && current != null && current.isLocalServerLive()) {
            current.reconnectDaemonInProcess();
            return null;
        }
        startDaemonOnly(context);
        return null;
    }

    /** 本机服务器是否正在这个进程里服务（接入器重连不能把它停掉）。 */
    private boolean isLocalServerLive() {
        return STATE_RUNNING.equals(state) || STATE_INSTALLING.equals(state);
    }

    /** 服务器运行中重连接入器：只重绑 :daemon，不碰 PG / 搜索 / Server。 */
    private void reconnectDaemonInProcess() {
        Thread worker = new Thread(() -> {
            File dataRoot = new File(getFilesDir(), "data");
            File daemonDir = new File(dataRoot, "daemon");
            try (FileOutputStream log =
                         new FileOutputStream(new File(getFilesDir(), "runtime-spike.log"), true)) {
                writeLog(log, "daemon: reconnect on running server, rebind :daemon");
                stopDaemonRuntime(this);
                launchDaemon(RuntimeInstaller.runtimeDir(this), dataRoot, daemonDir, log);
            } catch (Throwable error) {
                daemonState = DAEMON_STOPPED;
                daemonDetail = "接入器启动失败：" + error;
                refreshNotification();
                appendRuntimeLog("daemon: reconnect failed " + error);
            }
        }, "bee-daemon-reconnect");
        worker.setDaemon(true);
        worker.start();
    }

    /** daemon-only 服务收到启动请求：服务器没在跑时只拉起接入器。 */
    private void startDaemonOnlyIfConfigured() {
        if (daemonAlive || daemonStarting) return;
        daemonStarting = true;
        try {
            startDaemonOnlyIfConfiguredInner();
        } finally {
            daemonStarting = false;
        }
    }

    /**
     * 只起接入器：运行环境（APK 内置的那份）+ home/tmp + 包镜像 + 内置技能，然后拉起 daemon。
     * 只跳过 PG / 搜索 / Server。APK 升级后 RUNTIME_BUILD_ID 变了，这里会重新解压，
     * 和启动本机服务共用同一套安装器，不另写一份。
     */
    private void startDaemonOnlyIfConfiguredInner() {
        if (daemonAlive) return;
        File dataRoot = new File(getFilesDir(), "data");
        File daemonDir = new File(dataRoot, "daemon");
        File configFile = new File(daemonDir, "daemon-config.json");
        if (!isDaemonConfigUsable(configFile)) {
            daemonState = DAEMON_UNCONFIGURED;
            daemonDetail = "";
            daemonComputerId = -1;
            return;
        }
        daemonCancelled = false;
        int gen = ++generation;
        daemonComputerId = readComputerId(configFile);
        File root = RuntimeInstaller.runtimeDir(this);
        try (FileOutputStream log = new FileOutputStream(new File(getFilesDir(), "runtime-spike.log"), true)) {
            writeLog(log, "\n===== start daemon only " + now() + " =====");
            daemonState = DAEMON_STARTING;
            daemonDetail = RuntimeInstaller.isCurrent(root) ? "正在接入服务器…" : "正在准备运行环境…";
            refreshNotification();
            try {
                root = RuntimeInstaller.ensureInstalled(
                        this, gen, (done, total) -> lastProgressAt = System.currentTimeMillis(),
                        () -> daemonCancelled);
            } catch (RuntimeInstaller.CancelledException ignored) {
                daemonState = DAEMON_STOPPED;
                daemonDetail = "";
                refreshNotification();
                return;
            } catch (IOException installError) {
                writeLog(log, "daemon-only runtime install failed: " + installError);
                daemonState = DAEMON_STOPPED;
                daemonDetail = "运行环境准备失败";
                refreshNotification();
                return;
            } finally {
                lastProgressAt = 0;
            }
            // 接入器单独启动时也要自愈核心必需集：用户只点「启动接入器」时 bun 坏了，
            // 没有这一步接入器直接起不来。
            try {
                RuntimeIntegrity.ensureIntact(this, root, line -> writeLog(log, line));
            } catch (IOException integrityError) {
                writeLog(log, "daemon-only integrity failed: " + integrityError);
                daemonState = DAEMON_STOPPED;
                daemonDetail = "运行环境损坏，请升级或重装 App";
                refreshNotification();
                return;
            }
            ensurePackageConfig(root, dataRoot, log);
            File home = new File(dataRoot, "home");
            File tmp = new File(dataRoot, "tmp");
            home.mkdirs();
            tmp.mkdirs();
            File termuxPrefix = ensureTermuxBootstrap(dataRoot, root, log);
            // 安装/解包期间用户可能已取消或服务已销毁：不为已取消的接入器创建 DNS。
            // 不看 cancelled：接入器与本机服务生命周期独立，停本机服务不拦接入器。
            if (daemonCancelled || serviceDestroyed) {
                stopDaemonStart();
                return;
            }
            startRuntimeDns(root, dataRoot, termuxPrefix, log, true);
            // 内置技能是辅助资产：复制失败只记日志，不阻断接入。
            try {
                RuntimeInstaller.copySkills(root, home);
            } catch (Throwable skillsError) {
                writeLog(log, "skills copy failed: " + skillsError);
            }
            // 接入器模式不跑本机服务组件：从本机服务切过来时，正在跑的 Server VM / PG / 搜索
            // 要一起停掉，否则这台手机在接入器模式下还对外提供着服务（端口被占、界面说不清模式）。
            if (STATE_RUNNING.equals(state) || STATE_INSTALLING.equals(state)) {
                markServerStopping("daemon-mode");
                cancelled = true;
                killChildren();
                markStopped();
                cancelled = false;
                writeLog(log, "daemon-only: local server stopped for daemon mode");
            }
            // 和本机服务启动一样先清掉上一轮的运行环境进程：不再有接管，统一「先清干净，再拉起」。
            reclaimRuntime(dataRoot, log);
            // 接入器模式不跑本机服务组件：上一次运行（切换用法前）可能还留着 :search 绑定。
            // 留着的话旧 Meilisearch 继续占端口，切回本机服务时新端口等不到、搜索降级。
            stopSearch();
            if (daemonCancelled) {
                // 用户在安装期间点了停止/退出：不要再拉起一个没人管的接入器。
                stopDaemonStart();
                return;
            }
            daemonDetail = "正在接入服务器…";
            refreshNotification();
            // 接入器模式也要固定本次使用的 adb server 端口；不启动 Server，但端口段仍要先解析，
            // 避免两次启动之间 adb 端口跟着 preferred 漂移。
            try {
                ports = RuntimePorts.resolve(dataRoot);
            } catch (Throwable error) {
                writeLog(log, "daemon-only ports resolve failed: " + error);
                daemonState = DAEMON_STOPPED;
                daemonDetail = "没有可用的本机端口段";
                refreshNotification();
                return;
            }
            // 已经有接入器配置：不再走「用配置码换令牌」那段（本机服务器没跑，接口不可达）。
            startDaemon(root, dataRoot, log, false);
        } catch (Throwable error) {
            Log.e(TAG, "daemon-only start failed", error);
            daemonState = DAEMON_STOPPED;
            daemonDetail = "启动失败：" + error;
            refreshNotification();
        }
    }

    /** 接入器现在跑在 :daemon 受管进程里（原先是 App 拉起的原生子进程），这里只留绑定状态。 */
    private static volatile boolean daemonBound;
    /** VM 已就绪（绑定成功）。界面上的「接入器运行中」按它判断。 */
    private static volatile boolean daemonAlive;
    /** :daemon 的连接；断开后按「只重拉一次」处理。 */
    private static ServiceConnection daemonConnection;
    /** 本轮已重拉次数：与 :search 的 searchRebinds 同一套语义。 */
    private int daemonRebinds;
    /** 接入器进程拉起时刻：界面用「刚启动」宽限期区分接入中与未接入。 */
    public static volatile long daemonStartedAt;
    /** 接入器取消标记：安装运行环境时用户点了停止/退出，installer 在下一个文件前退出。 */
    private static volatile boolean daemonCancelled;
    /** 接入器正在启动：避免连点两次起两个进程。 */
    private static volatile boolean daemonStarting;
    private static volatile ServerRuntimeService instance;
    /** 当前 Server VM（:server-vm 受管进程）；不再有原生子进程。 */
    private static volatile ServerVm serverVm;
    /** 最近一次启动 VM 的 Intent：断开重拉时复用（argv/env 不能重算，端口可能已经变）。 */
    private Intent serverIntent;
    private ServerConnection serverConnection;
    /** 本轮已重拉次数：与 :daemon / :search 同一条规则，只重拉一次。 */
    private int serverRebinds;
    /** 当前 :db 进程（PGlite + PG wire）；数据库不再是的原生子进程。 */
    private static volatile DbVm dbVm;
    /** 最近一次启动 :db 的 Intent：断开重拉时复用（端口不能重算）。 */
    private Intent dbIntent;
    private DbConnection dbConnection;
    /** 本轮 :db 重拉次数：与 :servervm 同一条规则，只重拉一次。 */
    private int dbRebinds;
    /** :db 的 pid 从心跳文件读（跨进程拿不到 Binder 以外的 pid）。 */
    private static volatile int dbPid = -1;
    /** 本次（重新）绑定 :db 的时刻：心跳残留判定用。 */
    private static volatile long dbStartedAt;
    /** 备份中：心跳看护整体跳过（不 kill、不重拉、不置失败）。 */
    private static volatile boolean backupActive;
    private static volatile boolean dbWatchdogStarted;
    /** 主动停止的原因；进程自己退出时保持 null，按 unexpected 记。 */
    private static volatile String serverStopReason;
    private static volatile String daemonStopReason;

    /** 停止本机服务器：只停 PG / Server，接入器的生命周期独立，不在这里动。 */
    public static void stopRuntime() {
        ServerRuntimeService service = instance;
        if (service != null) service.stopBrowser();
        markServerStopping("user-stop");
        cancelled = true;
        killChildren();
        if (STATE_INSTALLING.equals(state)) {
            // 还在解压 / 自检：先让用户看到「正在取消…」，worker 真正退出后再回未运行。
            detail = "正在取消…";
            refreshNotification();
            return;
        }
        markStopped();
        refreshNotification();
    }

    /**
     * 导出的第一步：停接入器和 Server，保留本服务与前台通知。
     *
     * 不能调 stopDaemon()：它在本机服务器已经 idle 时会 stopSelf，导出就没宿主了。
     * 也不调 stopRuntime() 之后依赖 refreshNotification——idle 时它不比原来更好。
     */
    static void prepareForBackup() {
        // 从这里到备份结束，心跳看护整体跳过：按计划停库不能被当成卡死。
        backupActive = true;
        markServerStopping("backup");
        markDaemonStopping("backup");
        cancelled = true;
        stopDaemonRuntime(instance);
        if (!DAEMON_UNCONFIGURED.equals(daemonState)) daemonState = DAEMON_STOPPED;
        killChildren();
        markStopped();
        // waitForPort 以 cancelled 作为中止信号；停完旧进程要复位，否则导出里的数据库启动会立刻被判超时。
        cancelled = false;
        setBackupNotification("正在导出备份 · 停止服务");
    }

    /** 备份结束：恢复心跳看护。由 BackupJob 的 finally 调用。 */
    static void endBackup() {
        backupActive = false;
    }

    /** 导出期间起一个全新的 :db：导出不污染主进程会话（prepared statement / search_path）。 */
    static void startDatabaseForBackup() throws Exception {
        ServerRuntimeService service = instance;
        if (service == null) throw new IllegalStateException("本机服务没有运行");
        // prepareForBackup 已经停过服务；这里只需确保端口真空出来再起新进程。
        service.waitForPortClosed(service.ports.postgres, 10_000);
        File root = RuntimeInstaller.runtimeDir(service);
        File dataRoot = new File(service.getFilesDir(), "data");
        try (FileOutputStream log = new FileOutputStream(new File(dataRoot, "backup.log"), true)) {
            writeLog(log, "$ pglite for backup");
            // 备份进程不写心跳：不能污染主看护。
            service.startDatabase(root, dataRoot, log, false);
        }
        if (!service.waitForPort("127.0.0.1", service.ports.postgres, 60_000)) {
            throw new java.io.IOException("数据库启动超时");
        }
    }

    static void stopDatabaseForBackup() {
        ServerRuntimeService service = instance;
        if (service != null) {
            service.stopDatabase();
            service.waitForPortClosed(service.ports.postgres, 10_000);
        }
    }

    /** 导出中把前台通知换成导出文案；渠道和 ID 与正常运行时相同。 */
    static void setBackupNotification(String text) {
        ServerRuntimeService service = instance;
        if (service == null) return;
        service.startForeground(NOTIFICATION_ID, service.notification(text));
    }

    static void setBackupRestoring(boolean restoring) {
        backupRestoring = restoring;
    }

    /** 导出结束后要恢复的常规通知文案；null 表示没有可显示的运行状态。 */
    static String normalNotificationText() {
        if (STATE_RUNNING.equals(state) && hasDaemon()) return "本机服务器和接入器运行中";
        if (hasDaemon() || DAEMON_STARTING.equals(daemonState)) return "接入器运行中";
        if (STATE_RUNNING.equals(state)) return "服务已启动";
        if (STATE_INSTALLING.equals(state)) {
            return detail == null || detail.isEmpty() ? "正在准备运行环境…" : detail;
        }
        return null;
    }

    static boolean isServiceAlive() {
        return instance != null;
    }

    /** 是否有接入器在跑（或正在启动）：服务是它的宿主，不能随便销毁。 */
    public static boolean hasDaemon() {
        return daemonAlive || daemonStarting;
    }

    /** 停掉接入器；服务器继续跑。服务器本来就没跑时把只有接入器的服务一并收掉。 */
    public static void stopDaemon() {
        // 先立取消标记：正在解压运行环境时也能在下一个文件前退出。
        markDaemonStopping("user-stop");
        daemonCancelled = true;
        stopDaemonRuntime(instance);
        if (!DAEMON_UNCONFIGURED.equals(daemonState)) {
            daemonState = DAEMON_STOPPED;
            // 用户主动停要能和「异常退出」区分：两者都是 stopped，只有这一句 detail 能说明是谁停的。
            daemonDetail = "接入器已停止";
        }
        ServerRuntimeService service = instance;
        refreshNotification();
        if (service != null && STATE_IDLE.equals(state)) service.stopSelf();
    }

    /** 退出服务器：停接入器 + 删配置码与 daemon-config.json；服务器继续跑。 */
    public static void uninstallDaemon(Context context) {
        markDaemonStopping("user-stop");
        daemonCancelled = true;
        stopDaemonRuntime(context);
        File dataRoot = new File(context.getFilesDir(), "data");
        File configFile = new File(dataRoot, "daemon/daemon-config.json");
        File codeFile = new File(dataRoot, "daemon-code.txt");
        if (configFile.isFile() && !configFile.delete()) {
            Log.e(TAG, "daemon: config not deleted");
        }
        if (codeFile.isFile() && !codeFile.delete()) {
            Log.e(TAG, "daemon: code not deleted");
        }
        HostMode.clear(context);
        daemonComputerId = -1;
        daemonState = DAEMON_UNCONFIGURED;
        daemonDetail = "";
        ServerRuntimeService service = instance;
        refreshNotification();
        if (service != null && STATE_IDLE.equals(state)) service.stopSelf();
    }

    /**
     * 停掉接入器：解绑 -> AMS 销毁 :daemon -> onDestroy 发 SIGTERM 让 daemon drainRuntimes，
     * 再 stopService 兜一次，最后清掉它发布的运行期文件（避免下次启动读到一个已经死掉的端口）。
     *
     * <p>不在这里做「等它退出」：停止是异步的，界面状态由 onServiceDisconnected 收口；
     * 真正的强制退出兜底在 :daemon 进程内（DaemonService.onDestroy 的 10s 看门狗）。
     */
    private static void stopDaemonRuntime(Context context) {
        markDaemonStopping("stop");
        daemonAlive = false;
        daemonBound = false;
        ServerRuntimeService service = instance;
        if (service != null && daemonConnection != null) {
            try {
                service.unbindService(daemonConnection);
            } catch (Throwable error) {
                service.appendRuntimeLog("unbind daemon service failed: " + error);
            }
        }
        if (context != null) {
            try {
                context.stopService(new Intent(context, DaemonService.class));
            } catch (Throwable error) {
                Log.w(TAG, "stop daemon service failed", error);
            }
            File runtime = new File(new File(context.getFilesDir(), "data/daemon"), "daemon.runtime.json");
            try {
                java.nio.file.Files.deleteIfExists(runtime.toPath());
            } catch (Exception ignored) {
            }
        }
        daemonStartedAt = 0;
    }

    /**
     * 用户要求启动接入器（点「启动」/ 新接入）：先把状态置成启动中，再拉起前台服务。
     *
     * 前台服务由系统异步创建，startDaemonOnly 返回时接入器还没起来；界面点完启动会立刻重读
     * 一次状态，不置位就会读回上一次的「已停止」。而停止态按设计不再复查，页面会一直停在停止，
     * 要手动刷新才看到真实状态。
     */
    public static void markDaemonStarting() {
        if (DAEMON_STOPPED.equals(daemonState) || DAEMON_UNCONFIGURED.equals(daemonState)) {
            daemonState = DAEMON_STARTING;
            daemonDetail = "正在准备运行环境…";
        }
    }

    /** 启动已配置的接入器（daemon-only）：服务不在就先拉起只跑接入器的前台服务。 */
    public static void startDaemonOnly(Context context) {
        Intent intent = new Intent(context, ServerRuntimeService.class);
        intent.setAction(ACTION_START_DAEMON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    private static final Set<Process> CHILDREN = Collections.synchronizedSet(new HashSet<>());
    /** 运行中 Meilisearch 退出后置 true；控制面详情与本机页的搜索状态据此显示「搜索不可用」。 */
    private static volatile boolean searchDown = false;

    /** 搜索是否降级；插件把它作为 server.search 返回给本机页。 */
    public static boolean searchDown() {
        return searchDown;
    }

    /** 绑定到 :search 进程的连接；进程被杀/崩溃时由 onServiceDisconnected 感知。 */
    private ServiceConnection searchConnection;
    private boolean searchBound = false;
    /** 本轮运行已重绑次数：按 D2 只重绑一次，再失败就只标降级。 */
    private int searchRebinds = 0;

    /** 数据库进程是否已退出；本机页的「数据库」行读它，不依赖 Server 是否还活着。 */
    private static volatile boolean databaseDown = false;
    /** 数据库进程的退出码；-1 = 没读到（还没启动，或不是本进程拉起的）。 */
    private static volatile int databaseExitCode = -1;
    /** 本轮是否拉过数据库进程：没拉过时「数据库」是未知，不是正常。 */
    private static volatile boolean databaseStarted = false;

    /** up / down / unknown：本机页的数据库行只认这个进程级事实。 */
    public static String databaseState() {
        if (!databaseStarted) return "unknown";
        return databaseDown ? "down" : "up";
    }

    public static int databaseExitCode() {
        return databaseExitCode;
    }
    /** 用户停止后，正在跑的自检/初始化不再把状态改回就绪。 */
    private static volatile boolean cancelled;
    /** 导出收尾阶段：通知保持「正在导出备份 · 恢复服务」，不被启动过程覆盖。 */
    private static volatile boolean backupRestoring;

    private static void killChildren() {
        // 搜索不再是子进程，而是 :search 受管进程：停止时必须解绑并 stopService。
        ServerRuntimeService service = instance;
        if (service != null) service.stopSearch();
        // Server / 数据库跑在受管进程里：子进程表里没有它们，必须单独停。
        if (service != null) service.stopServerVm();
        if (service != null) service.stopDatabase();
        List<Process> children;
        synchronized (CHILDREN) {
            // 接入器不在这里：它跑在 :daemon 受管进程里，停服务器不能把它一起停掉。
            children = new ArrayList<>(CHILDREN);
            CHILDREN.clear();
        }
        for (Process child : children) {
            child.destroyForcibly();
        }
    }

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private volatile Thread worker;
    /** 本轮安装上报；运行时已就绪或上报已结束时为 null。 */
    private volatile InstallReporter.Attempt installAttempt;
    /** 隐藏浏览器服务：绑定只为把前台服务优先级传给 :browser 进程（BIND_ABOVE_CLIENT）。 */
    private ServiceConnection browserConnection;
    private boolean browserBound;
    /** 环境里唯一的控制端口 + 虚拟屏幕状态（App 主进程内存，单一真源）。 */
    private ScreenController screenController;
    /** UI 进程的命令通道；只在 :server 进程里非空。 */
    private ServerRuntimeIpc ipc;
    private BrowserCoordinator browserCoordinator;
    private LocalControlServer localControlServer;
    private volatile boolean serviceDestroyed;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    public static void start(Context context) {
        Intent intent = new Intent(context, ServerRuntimeService.class);
        intent.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        // 日志轮转：服务启动 60 秒后首检，之后每 24 小时；CPU 唤醒锁保证线程定时等待不被休眠暂停。
        logRotation = ServiceLogRotation.startForService(getFilesDir());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, getString(com.beecodeai.app.R.string.app_name), NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("保持" + getString(com.beecodeai.app.R.string.app_name) + "运行");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
        // 注意：这里<b>不</b>获取唤醒锁、也不启动控制端口。绑定命令通道（onBind）会创建本服务实例，
        // 把这段放进 onCreate 会让「只是打开 App 看一眼本机页」就持锁并占用控制端口。
        // 真正需要时由 ensureRuntimeInfrastructure() 懒加载。
        // UI 进程的命令通道：本进程是这些静态状态的唯一持有者，插件只能经它读写。
        ipc = new ServerRuntimeIpc(this);
        // 备份进度/结果在 :server 里产生，推回 UI 进程由插件转成 notifyListeners。
        LocalRuntimeStatus.setBackupEvents((name, payload) -> {
            ServerRuntimeIpc current = ipc;
            if (current != null) current.emitEvent(name, payload);
        });
        BackupJob.setListener((status, terminal) -> {
            try {
                LocalRuntimeStatus.emitBackupEvent(terminal, status);
            } catch (Exception error) {
                Log.w(TAG, "forward backup event failed", error);
            }
        });
    }

    /**
     * 运行环境的基础设施：CPU/WiFi 唤醒锁、虚拟屏幕、控制端口。
     *
     * <p>懒加载而不是放在 {@link #onCreate()}：插件 {@code bindService(BIND_AUTO_CREATE)}
     * 会创建服务实例，若在 onCreate 里持锁，用户只是打开 App 就会一直持有唤醒锁并占用控制端口。
     * 只有真正启动运行时（或需要查看器）时才初始化。
     *
     * <p>幂等：重复调用直接返回。
     */
    synchronized void ensureRuntimeInfrastructure() {
        if (wakeLock != null) return;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BeeCodeAI:ServerRuntime");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
        // WiFi 锁和 Termux 对齐：Android 14+ 会被系统降级成 LOW_LATENCY（仅亮屏 + 前台生效），
        // 锁屏场景靠上面的 CPU 唤醒锁，不把 WiFi 锁当保活依据。
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "BeeCodeAI:ServerWifi");
        wifiLock.setReferenceCounted(false);
        wifiLock.acquire();
        // 环境里只看到一个控制端口：screen 和 browser 命令都打到这里。
        File runtimeRoot = RuntimeInstaller.runtimeDir(this);
        File dataRoot = new File(getFilesDir(), "data");
        ScreenController.init(this, new File(runtimeRoot, "usr/bin/adb"), runtimeRoot, dataRoot);
        screenController = ScreenController.get();
        browserCoordinator = new BrowserCoordinator(this);
        screenController.setBrowserCoordinator(browserCoordinator);
        localControlServer = new LocalControlServer(this, screenController, browserCoordinator);
        localControlServer.start();
        // 上次进程被系统直接杀掉时没走 onDestroy：清掉 shell 侧的虚拟屏幕服务和 jar，别让旧屏一直活着。
        Thread cleanup = new Thread(screenController::cleanupStale, "screen-stale-cleanup");
        cleanup.setDaemon(true);
        cleanup.start();
    }

    /** 让 UI 侧的命令（查看器、虚拟屏幕）在需要时初始化基础设施；服务还没创建时什么也不做。 */
    static void ensureInfrastructure() {
        ServerRuntimeService current = instance;
        if (current != null) current.ensureRuntimeInfrastructure();
    }

    /**
     * 绑定返回命令通道。
     *
     * <p>绑定只建立查询/命令通道，不启动运行时：服务是否在跑仍由 start/stop 命令决定，
     * 与改造前「插件只读状态、启动由用户点」的语义一致。
     */
    @Override
    public IBinder onBind(Intent intent) {
        if (ipc == null) ipc = new ServerRuntimeIpc(this);
        return ipc.messenger().getBinder();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // 系统因进程被杀重启前台服务时 intent 为空。上次导出没走完就先收口，
        // 不要让 START_STICKY 把服务器自动拉起来（和启动页「不自动拉起」的规则一致）。
        if (intent == null && BackupJob.onSystemRestart(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // 接入模式：这台手机只当接入器用，任何启动请求都不能把本机服务器拉起来。
        // 系统重启前台服务（intent 为空）也走这里；用户点过停止的服务已被 stopSelf 结束，不会被拉回。
        if (HostMode.DAEMON.equals(HostMode.read(this))) {
            File configFile = new File(new File(getFilesDir(), "data/daemon"), "daemon-config.json");
            if (!isDaemonConfigUsable(configFile)) {
                stopSelf();
                return START_NOT_STICKY;
            }
            startForeground(NOTIFICATION_ID, notification("正在启动接入器…"));
            cancelled = false;
            // 接入器模式也要浏览器控制能力（两种进入路径都绑定）。
            ensureBrowserBound();
            new Thread(this::startDaemonOnlyIfConfigured, "bee-daemon-only").start();
            return START_STICKY;
        }
        // 已在运行/安装中：重复 start 不重跑 runtime（只有用户点「启动服务」才调 start()），
        // 但前台通知要恢复成当前阶段，不能退回「正在准备运行环境…」。
        if (ACTION_START_DAEMON.equals(intent == null ? null : intent.getAction())) {
            // 只跑接入器：不启动 PG / Menu / Server，也不用等运行环境。
            startForeground(NOTIFICATION_ID, notification(
                    DAEMON_RUNNING.equals(daemonState) ? "接入器运行中" : "正在启动接入器…"));
            cancelled = false;
            // 接入器启动要 enroll（HTTP），不能在主线程做，否则 NetworkOnMainThreadException。
            ensureBrowserBound();
            new Thread(this::startDaemonOnlyIfConfigured, "bee-daemon-only").start();
            return START_STICKY;
        }
        // 服务端模式才需要隐藏浏览器；接入器模式不拉 WebView（能力由本机服务器提供）。
        ensureBrowserBound();
        boolean active = STATE_RUNNING.equals(state) || STATE_INSTALLING.equals(state);
        startForeground(NOTIFICATION_ID, notification(
                STATE_RUNNING.equals(state) ? "服务已启动"
                        : active && !detail.isEmpty() ? detail
                        : "正在准备运行环境…"));
        // 真的在跑（不是正在取消）才直接返回；取消中的那一轮等它退出后再起。
        if (active && !cancelled) return START_STICKY;
        if (worker != null) {
            pendingStart = true;
            return START_STICKY;
        }
        cancelled = false;
        startWorker();
        return START_STICKY;
    }

    /** 绑定隐藏浏览器服务（幂等）。失败只记日志：浏览器是附加能力，不能挡住服务器启动。 */
    private void ensureBrowserBound() {
        if (browserBound) return;
        if (browserConnection == null) {
            browserConnection = new ServiceConnection() {
                @Override
                public void onServiceConnected(ComponentName name, IBinder binder) {
                    Log.i(TAG, "browser service connected");
                }

                /**
                 * 进程被杀时系统仍保留这条绑定，进程回来后会自动回调 onServiceConnected；
                 * 这里再 bindService 一次会多出一条绑定，而停止服务只会解掉一条，
                 * :browser 会带着控制面和 WebView 一直活着。
                 */
                @Override
                public void onServiceDisconnected(ComponentName name) {
                    Log.w(TAG, "browser service disconnected");
                }

                /** 绑定本身死了（进程被强杀等）：框架要求先解绑再重新绑定。 */
                @Override
                public void onBindingDied(ComponentName name) {
                    Log.w(TAG, "browser service binding died");
                    // 框架要求先解绑再重绑；解绑放在 rebindBrowser 里做，保留 browserBound 才能真解掉。
                    mainHandler.postDelayed(ServerRuntimeService.this::rebindBrowser, 1_000L);
                }
            };
        }
        try {
            browserBound = bindService(new Intent(this, AgentBrowserService.class), browserConnection,
                    BIND_AUTO_CREATE | BIND_ABOVE_CLIENT);
        } catch (Throwable error) {
            Log.w(TAG, "bind browser service failed", error);
        }
        if (browserCoordinator != null) browserCoordinator.setBound(browserBound, !browserBound);
    }

    /**
     * 浏览器进程重建后重新绑定：控制面和 browser-internal.json 会随新进程重建。
     *
     * <p>检查放在任务执行时而不是安排时：这 1 秒内用户可能已经点了「停止服务」，
     * 那时再绑就把浏览器在已停止的状态下重新拉起来了。
     */
    private void rebindBrowser() {
        if (cancelled || serviceDestroyed) return;
        unbindBrowser();
        ensureBrowserBound();
    }

    private void unbindBrowser() {
        if (!browserBound) return;
        try {
            unbindService(browserConnection);
        } catch (Throwable error) {
            Log.w(TAG, "unbind browser service failed", error);
        }
        browserBound = false;
    }

    /** 解绑并停掉 :browser，连同它拉起的 WebView 一起收口。 */
    private void stopBrowser() {
        // 先撤掉待执行的重绑，否则停止服务后它还会把浏览器拉回来。
        mainHandler.removeCallbacksAndMessages(null);
        unbindBrowser();
        try {
            stopService(new Intent(this, AgentBrowserService.class));
        } catch (Throwable error) {
            Log.w(TAG, "stop browser service failed", error);
        }
    }

    /**
     * 按「服务器 + 接入器」两个真实状态刷新前台通知，别让通知说谎。
     * 也用于「通知权限是服务起来之后才给」的情况：权限到手后把被压掉的通知补出来。
     */
    public static void refreshNotification() {
        ServerRuntimeService service = instance;
        if (service != null) service.updateNotification();
    }

    private void updateNotification() {
        if (backupRestoring) {
            startForeground(NOTIFICATION_ID, notification("正在导出备份 · 恢复服务"));
            return;
        }
        String text;
        if (STATE_RUNNING.equals(state) && hasDaemon()) {
            text = "本机服务器和接入器运行中";
        } else if (hasDaemon() || DAEMON_STARTING.equals(daemonState)) {
            text = "接入器运行中";
        } else if (STATE_RUNNING.equals(state)) {
            text = "服务已启动";
        } else if (STATE_INSTALLING.equals(state)) {
            text = detail.isEmpty() ? "正在准备运行环境…" : detail;
        } else {
            return;
        }
        startForeground(NOTIFICATION_ID, notification(text));
    }

    private Notification notification(String text) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        // 点通知回到 App；不挂点击动作时点了没反应。
        Intent launch = new Intent(this, com.beecodeai.app.MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this, 0, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return builder
                .setContentTitle(getString(com.beecodeai.app.R.string.app_name))
                .setContentText(text)
                .setSmallIcon(com.beecodeai.app.R.drawable.ic_notification)
                .setContentIntent(contentIntent)
                .setOngoing(true)
                .build();
    }

    private void updateNotification(String text) {
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        manager.notify(NOTIFICATION_ID, notification(text));
    }

    /** 起一轮 runtime；代际号只用于安装临时目录，上一代被取消的残留不会和这一代写同一棵树。 */
    private void startWorker() {
        pendingStart = false;
        installTimedOut = false;
        generation++;
        int gen = generation;
        worker = new Thread(() -> runRuntime(gen), "bee-server-runtime");
        worker.start();
    }

    /**
     * 安装阶段的无进度看门狗：连续 {@link #INSTALL_STALL_TIMEOUT_MS} 没有任何新文件才判卡住。
     * 不是总时长——慢机只是慢，不该被误杀；真正卡住时用户也不必永远看着转圈。
     * 判超时后置 cancelled，installer 在下一个文件前退出（最多等一个文件复制完）。
     */
    private void startInstallWatchdog(int gen, File logFile) {
        lastProgressAt = System.currentTimeMillis();
        Thread watchdog = new Thread(() -> {
            while (true) {
                try {
                    Thread.sleep(5_000);
                } catch (InterruptedException ignored) {
                    return;
                }
                long last = lastProgressAt;
                if (last == 0 || gen != generation || cancelled) return;
                if (System.currentTimeMillis() - last <= INSTALL_STALL_TIMEOUT_MS) continue;
                installTimedOut = true;
                cancelled = true;
                failWithLog(logFile, "runtime.install_timeout", "运行环境准备超时", "运行环境准备超时");
                return;
            }
        }, "bee-install-watchdog");
        watchdog.setDaemon(true);
        watchdog.start();
    }

    private void runRuntime(int gen) {
        ensureRuntimeInfrastructure();
        state = STATE_INSTALLING;
        detail = "正在准备运行环境…";
        File logFile = new File(getFilesDir(), "runtime-spike.log");
        // 未归类异常按当前阶段落到 runtime/database/search/server，避免一律 internal.crashed。
        String phase = "runtime";
        try (FileOutputStream log = new FileOutputStream(logFile, true)) {
            writeLog(log, "\n===== start " + now() + " =====");
            File dataRoot = new File(getFilesDir(), "data");
            String serverId = InstallReporter.ensureServerId(dataRoot);
            File runtimeRoot = RuntimeInstaller.runtimeDir(this);
            // 只有真的要解压/替换运行时时才算一次安装；用户只是再点启动不发上报。
            if (!RuntimeInstaller.isCurrent(runtimeRoot)) {
                installAttempt = InstallReporter.begin(this, serverId,
                        RuntimeInstaller.installedBuildId(runtimeRoot));
            }
            startInstallWatchdog(gen, logFile);
            File root;
            try {
                root = RuntimeInstaller.ensureInstalled(this, gen,
                        (done, total) -> lastProgressAt = System.currentTimeMillis(),
                        () -> cancelled);
            } catch (RuntimeInstaller.CancelledException ignored) {
                // 用户取消 / 看门狗中止：状态已由 stopRuntime 或看门狗写好。
                return;
            } catch (IOException installError) {
                if (cancelled) return;
                Log.e(TAG, "runtime install failed", installError);
                fail(log, "runtime.install_failed", "运行环境安装失败", "运行环境安装失败");
                return;
            } finally {
                // 安装结束（成功 / 取消 / 异常）看门狗就下岗，后面是数据库与服务阶段。
                lastProgressAt = 0;
            }
            // 启动自愈：只校验/恢复启动必需集（bun/postgres/meilisearch+库+server/daemon 资产）。
            // 失败必须显式报错：不能带着坏文件继续起服务。
            try {
                RuntimeIntegrity.ensureIntact(this, root, line -> writeLog(log, line));
            } catch (IOException integrityError) {
                writeLog(log, "integrity failed: " + integrityError);
                fail(log, "runtime.corrupted", "运行环境损坏且无法自动修复", "运行环境损坏，请升级或重装 App");
                return;
            }
            // npm/pip 的镜像与全局安装落点跟着运行时走：升级 APK 后仍然生效，且不依赖 shell 环境。
            ensurePackageConfig(root, dataRoot, log);
            File home = new File(dataRoot, "home");
            File tmp = new File(dataRoot, "tmp");
            home.mkdirs(); tmp.mkdirs();
            home.setReadable(true, true); home.setWritable(true, true); home.setExecutable(true, true);
            tmp.setReadable(true, true); tmp.setWritable(true, true); tmp.setExecutable(true, true);
            File termuxPrefix = ensureTermuxBootstrap(dataRoot, root, log);
            startRuntimeDns(root, dataRoot, termuxPrefix, log, false);
            writeLog(log, "runtime=" + root.getAbsolutePath());
            // 内置技能是辅助资产：复制失败只记日志，不阻断服务启动。
            try {
                RuntimeInstaller.copySkills(root, home);
                writeLog(log, "skills copied");
            } catch (Throwable skillsError) {
                writeLog(log, "skills copy failed: " + skillsError);
            }
            // 安装阶段用户仍可以点停止：已取消就不要再把「未启动」改写成失败。
            if (cancelled) return;
            // App 进程被系统回收后，上一轮的运行环境进程不会跟着退出：不清掉的话，遗留 server
            // 会替我们应答 health，新进程明明死于 EADDRINUSE，界面却报「服务已启动 · 运行中」。
            if (!reclaimRuntime(dataRoot, log)) {
                // 上一轮的进程不肯退出时，新进程会在同一个端口/数据目录上起不来，
                // 只会在 60 秒后变成一句「数据库启动超时」。这里立刻说清楚。
                if (cancelled) return;
                fail(log, "runtime.stale_processes", "上一轮服务没有退出",
                        "上一轮服务没有退出，请稍后重试");
                return;
            }
            // 清理期间用户可能点停止：不要把「未启动」改写成失败。
            if (cancelled) return;

            try {
                ports = RuntimePorts.resolve(dataRoot);
            } catch (Throwable error) {
                writeLog(log, "ports resolve failed: " + error);
                fail(log, "server.start_failed", "没有可用的本机端口段", "服务启动失败：端口不可用");
                return;
            }
            writeLog(log, "ports: server=" + ports.server + " postgres=" + ports.postgres
                    + " meilisearch=" + ports.meilisearch + " adb=" + ports.adb
                    + " uid=" + android.os.Process.myUid());
            // 首选段被占时 resolve 已经跳过；这里再确认一遍，拦住解析后到 bind 前的竞态。
            if (isPortOpen(ports.server)) {
                String existingServerId = probeServerId(ports.server);
                if (existingServerId == null) {
                    fail(log, "server.start_failed", "端口 " + ports.server + " 被其它应用占用",
                            "服务启动失败：端口被占用");
                } else {
                    fail(log, "server.start_failed", "另一个艺爪编程版本正在使用本机服务",
                            "服务启动失败：另一个艺爪编程版本正在使用本机服务，先停掉它再试");
                }
                return;
            }
            for (int port : new int[]{ports.postgres, ports.meilisearch}) {
                if (isPortOpen(port)) {
                    fail(log, "server.start_failed", "端口 " + port + " 被其它应用占用",
                            "服务启动失败：端口被占用");
                    return;
                }
            }
            updateNotification("运行环境已就绪，正在自检…");

            // 自检命令用相对 runtime 根的短路径，日志里只出现一次完整路径。
            // 缺失的工具只记一行，不当成运行环境失败：某些构建（或回滚后的旧包）没有新工具，
            // 让用户先能起来、再在能力缺口的报错里看到具体少了什么。
            String[][] checks = {
                    {"usr/bin/node", "-v"},
                    {"usr/bin/bun", "--version"},
                    {"usr/bin/bash", "-c", "echo \"bash $BASH_VERSION\""},
                    {"usr/bin/git", "--version"},
                    // npm 是 symlink → lib/node_modules/npm/bin/npm-cli.js（#!/usr/bin/env node），
                    // 直接执行依赖 termux-exec 拦截，这里用 node 显式跑，只验包在不在。
                    {"usr/bin/node", "usr/lib/node_modules/npm/bin/npm-cli.js", "--version"},
                    {"usr/bin/python3", "-m", "pip", "--version"},
                    {"usr/bin/ssh", "-V"},
                    {"usr/bin/gh", "--version"},
                    {"usr/bin/dig", "-v"},
            };
            for (String[] check : checks) {
                if (!new File(root, check[0]).isFile()) {
                    writeLog(log, "\n$ " + String.join(" ", check) + "\nmissing=" + check[0]);
                    continue;
                }
                writeLog(log, "\n$ " + String.join(" ", check));
                int code = run(check, root, log);
                writeLog(log, "exit=" + code);
            }
            // 兼容层自检：跑一个真正的 glibc 程序（sysroot 里的 getent，离线读 sysroot 的 passwd），
            // 这样 proot / loader / sysroot / 状态 socket / fail-closed 任一坏了都会失败。
            // 只看退出码会把「没执行但 proot 返回 0」当成成功，所以必须校验输出标记。
            File linuxRun = new File(root, "usr/bin/linux-run");
            File selfCheckSource = new File(root, "usr/lib/bee-sysroot/usr/bin/bee-selfcheck");
            // 必须放到 $PREFIX 外：兼容层把 $PREFIX 视为内置程序，不会进 proot；自检就覆盖不到
            // proot / loader / sysroot / 状态 socket 这些要验证的东西。
            File selfCheck = new File(new File(getFilesDir(), "data"), "tmp/bee-selfcheck");
            boolean selfCheckReady = linuxRun.isFile() && selfCheckSource.isFile();
            if (selfCheckReady) {
                try {
                    File dir = selfCheck.getParentFile();
                    if (dir != null) dir.mkdirs();
                    Files.copy(selfCheckSource.toPath(), selfCheck.toPath(), StandardCopyOption.REPLACE_EXISTING);
                    selfCheck.setExecutable(true, false);
                } catch (Throwable error) {
                    selfCheckReady = false;
                    writeLog(log, "self-check copy failed: " + error);
                }
            }
            if (selfCheckReady) {
                String marker = "root:x:0:0";
                String[] command = {linuxRun.getAbsolutePath(), selfCheck.getAbsolutePath(), "passwd", "root"};
                writeLog(log, "\n$ usr/bin/linux-run data/tmp/bee-selfcheck passwd root");
                try {
                    String output = runCapture(command, root);
                    writeLog(log, output.trim());
                    writeLog(log, "marker=" + (output.contains(marker) ? "ok" : "missing"));
                } catch (Throwable error) {
                    writeLog(log, "marker=error " + error);
                }
            } else {
                writeLog(log, "marker=missing linux-run or bee-selfcheck");
            }
            phase = "database";
            if (cancelled) return;
            updateNotification("正在启动数据库…");
            detail = "正在启动数据库…";
            try {
                startDatabase(root, dataRoot, log);
            } catch (IOException seedError) {
                // 种子缺失/不完整：说清是哪一种，别落到通用的「启动时出现异常」。
                String reason = String.valueOf(seedError.getMessage());
                fail(log, "database.start_failed", reason, reason, reason);
                return;
            }
            // 90s：心跳看护在 60s 判启动卡死并杀进程重拉一次，留 30s 给新进程起来。
            // 正常启动 <5s，放宽只影响失败路径。
            if (!waitForPort("127.0.0.1", ports.postgres, 90_000)) {
                // 同一约定：停止会让 waitForPort 提前返回，别把「未启动」改写成超时失败。
                if (cancelled) return;
                fail(log, "database.ready_timeout", "数据库启动超时", "数据库启动超时");
                return;
            }
            if (cancelled) return;
            writeLog(log, "postgres ready on 127.0.0.1:" + ports.postgres);

            phase = "search";
            searchDown = false;
            updateNotification("正在启动搜索…");
            detail = "正在启动搜索…";
            // 搜索是可选能力：Meilisearch 起不来只降级，不阻断 Server。
            boolean searchReady = startMeilisearch(root, dataRoot, log);
            if (!searchReady) {
                // 首次就起不来也要标降级：插件用 searchDown() 回报 server.search，
                // 只靠运行中退出的 watcher 会让本机页显示「搜索可用」。
                searchDown = true;
                writeLog(log, "meilisearch unavailable, search degraded");
            }
            if (cancelled) return;

            phase = "server";
            updateNotification("正在启动服务…");
            detail = "正在启动服务…";
            bootstrapCode = bootstrapCode(dataRoot);
            ServerVm server = startServer(root, dataRoot, bootstrapCode, serverId, log);
            if (!waitForHealth(server, ports.server, 90_000)) {
                if (cancelled) return;
                boolean alive = server.isAlive();
                // 进程活着但 liveness 90 秒没响应：health 端点不可达，配置里写 state=unreachable。
                fail(log, alive ? "server.ready_timeout" : "server.start_failed",
                        alive ? "服务启动超时" : "服务启动后退出",
                        alive ? "服务启动超时" : "服务进程已退出",
                        alive ? HEALTH_UNREACHABLE : null);
                return;
            }
            if (cancelled || failIfServerExited(server)) return;
            // HTTP 已经能答：先让本机页看到「运行中」和五星卡，再去等数据库/初始化就绪。
            // 数据库挂着时服务端仍然是活的，这里不能等 ready 才显示运行中。
            state = STATE_RUNNING;
            detail = "服务启动中";
            updateNotification("服务启动中");
            // 端口段可能从首选段切到后备段（或旧版 9630 升级）：host=server 模式下
            // daemon 配置的 serverUrl 要跟着当前 PUBLIC_URL 走，否则接入器连的是旧端口。
            syncDaemonServerUrl(dataRoot, log);
            // 原生等机器侧就绪：不依赖 WebView 轮询，开机自启（没打开 App）也能把接入器拉起来。
            String health = waitForReady(server, ports.server);
            if (cancelled || failIfServerExited(server)) return;
            boolean ready = isReady(health);
            startDaemon(root, dataRoot, log, true);
            BackupJob.onServerRunning(this);
            detail = (ready ? "服务已启动" : "服务已启动，数据库不可用")
                    + (searchReady && !searchDown ? "" : " · 搜索不可用");
            writeLog(log, "server ready on 127.0.0.1:" + ports.server
                    + " (ready=" + ready + "), bootstrap code " + bootstrapCode);
            updateNotification("服务已启动");
            // 放在最后：server 若在此前退出，watcher 已把状态和 detail 改成失败，
            // 这里再判一次，避免出现「启动失败」+「服务已启动 · 首次登录码 X」的自相矛盾。
            if (cancelled || failIfServerExited(server)) return;
            // 安装上报按「服务是否真就绪」判定：HTTP 200 只说明进程起来了，库没就绪时不能报 success。
            if (ready) {
                reportInstallSuccess();
            } else {
                reportInstallNotReady(health);
            }
            // adb 随运行时一起解压，运行环境就绪后才可能可用。
            AdbController adb = AdbController.get(this);
            adb.startDiscovery();
            adb.refresh(true);
            adb.startWatchdog();
        } catch (Throwable error) {
            if (cancelled) return;
            Log.e(TAG, "runtime failed", error);
            failWithLog(logFile, phaseCode(phase), "启动时出现异常", "运行环境启动失败，请查看日志");
        } finally {
            if (gen == generation) {
                // 用户取消（或走到 finally 仍未结束的安装）：补一条中断；已结束的 Attempt 是 no-op。
                InstallReporter.Attempt attempt = installAttempt;
                installAttempt = null;
                if (attempt != null) attempt.fail("internal.interrupted", "用户取消");
                worker = null;
                lastProgressAt = 0;
                if (cancelled && !installTimedOut) markStopped();
                refreshNotification();
                if (pendingStart) {
                    pendingStart = false;
                    cancelled = false;
                    startWorker();
                }
            }
        }
    }

    /**
     * 启动数据库：绑定 :db 受管进程（libbun 跑 PGlite + 官方 PG wire）。
     *
     * <p>不在这里跑 initdb：首启由 :db 的入口从构建期种子复制数据目录
     * （真机 initdb 峰值 943MiB，会触发 LMK）。
     */
    private void startDatabase(File root, File dataRoot, FileOutputStream log) throws Exception {
        startDatabase(root, dataRoot, log, true);
    }

    private void startDatabase(File root, File dataRoot, FileOutputStream log, boolean heartbeat)
            throws Exception {
        File dataDir = new File(dataRoot, "home/pglite");
        // 解包放启动线程（run() 本来就在后台线程），不压主线程；首启约 1s。
        ensureDatabaseSeeded(root, dataDir);
        File heartbeatFile = heartbeatFile();
        if (heartbeat) {
            // 绑定前删掉上一次的心跳：看护只认 dbStartedAt 之后的写入。
            //noinspection ResultOfMethodCallIgnored
            heartbeatFile.delete();
        }
        dbStartedAt = System.currentTimeMillis();
        dbPid = -1;
        dbRebinds = 0;
        java.util.Map<String, String> env = runtimeEnvironment(root, dataRoot);
        env.put("BEECODEAI_DB_DATA_DIR", dataDir.getAbsolutePath());
        env.put("BEECODEAI_DB_PORT", String.valueOf(ports.postgres));
        if (heartbeat) {
            env.put("BEECODEAI_DB_HEARTBEAT", heartbeatFile.getAbsolutePath());
        }
        String[] envp = new String[env.size()];
        int index = 0;
        for (java.util.Map.Entry<String, String> item : env.entrySet()) {
            envp[index++] = item.getKey() + "=" + item.getValue();
        }
        File bun = new File(root, "usr/bin/bun");
        File entry = new File(root, "db/pglite-server.js");
        Intent intent = new Intent(this, DbService.class)
                .putExtra(LibbunVmService.EXTRA_ARGV,
                        new String[]{bun.getAbsolutePath(), "--no-env-file", entry.getAbsolutePath()})
                .putExtra(LibbunVmService.EXTRA_ENVP, envp)
                .putExtra(LibbunVmService.EXTRA_LOG, new File(dataRoot, "pglite.log").getAbsolutePath())
                .putExtra(LibbunVmService.EXTRA_CWD, root.getAbsolutePath())
                .putExtra(LibbunVmService.EXTRA_HOST,
                        new File(root, "usr/lib/libbunhost.so").getAbsolutePath())
                .putExtra(LibbunVmService.EXTRA_LIB, new File(root, "usr/lib/libbun.so").getAbsolutePath());
        DbVm vm = new DbVm();
        dbVm = vm;
        dbIntent = intent;
        databaseStarted = true;
        databaseDown = false;
        databaseExitCode = -1;
        bindDbVm(vm, intent);
        startDbWatchdog();
        writeLog(log, "pglite started (libbun), data=" + dataDir.getAbsolutePath());
    }

    /**
     * 首启把 `db/seed.zip` 解到 `home/pglite`：zip 的目录条目保证空目录齐全，
     * 不用旁路清单；解完先校验再原子 rename，坏包不会变成「每次启动重解包又打不开」的循环。
     */
    private void ensureDatabaseSeeded(File root, File dataDir) throws IOException {
        if (new File(dataDir, "PG_VERSION").isFile()) return;
        File archive = new File(root, "db/seed.zip");
        if (!archive.isFile()) throw new IOException("数据库种子缺失：" + archive);
        File parent = dataDir.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new IOException("无法创建目录：" + parent);
        }
        cleanStaleSeedDirs(parent, dataDir.getName());
        File staging = new File(parent, dataDir.getName() + ".seed-" + System.currentTimeMillis());
        long started = System.currentTimeMillis();
        try {
            if (!staging.mkdirs() && !staging.isDirectory()) throw new IOException("无法创建目录：" + staging);
            String stagingPrefix = staging.getCanonicalPath() + File.separator;
            try (ZipInputStream zip = new ZipInputStream(
                    new BufferedInputStream(new FileInputStream(archive)))) {
                for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
                    String name = entry.getName();
                    if (name.isEmpty()) {
                        zip.closeEntry();
                        continue;
                    }
                    File target = new File(staging, name);
                    if (!target.getCanonicalPath().startsWith(stagingPrefix)) {
                        throw new IOException("种子包含越界路径：" + name);
                    }
                    if (name.endsWith("/")) {
                        if (!target.isDirectory() && !target.mkdirs()) {
                            throw new IOException("无法创建目录：" + target);
                        }
                        zip.closeEntry();
                        continue;
                    }
                    File dir = target.getParentFile();
                    if (dir != null && !dir.isDirectory() && !dir.mkdirs()) {
                        throw new IOException("无法创建目录：" + dir);
                    }
                    try (OutputStream out = new FileOutputStream(target)) {
                        zip.transferTo(out);
                    }
                    zip.closeEntry();
                }
            }
            // 校验放 rename 之前：坏包只留错误，不留半成品数据目录。
            String version = readTrimmed(new File(staging, "PG_VERSION"));
            if (!"18".equals(version)) {
                throw new IOException("种子不完整：PG_VERSION=" + version);
            }
            File control = new File(staging, "global/pg_control");
            if (!control.isFile() || control.length() < 8192) {
                throw new IOException("种子不完整：global/pg_control 缺失或过小");
            }
            deleteRecursively(dataDir);
            if (!staging.renameTo(dataDir)) throw new IOException("无法启用数据目录：" + dataDir);
            appendRuntimeLog("db seeded from seed.zip in " + (System.currentTimeMillis() - started) + "ms");
        } catch (IOException error) {
            deleteRecursively(staging);
            throw error;
        }
    }

    /** 清掉上次启动留下的孤儿临时目录（进程被杀时 rename 没来得及做）。 */
    private static void cleanStaleSeedDirs(File parent, String dataName) {
        File[] children = parent == null ? null : parent.listFiles();
        if (children == null) return;
        for (File child : children) {
            String name = child.getName();
            if (name.startsWith(dataName + ".seed-") || name.startsWith(dataName + ".tmp-")) {
                deleteRecursively(child);
            }
        }
    }

    private static String readTrimmed(File file) throws IOException {
        if (!file.isFile()) return "";
        byte[] bytes = java.nio.file.Files.readAllBytes(file.toPath());
        return new String(bytes, StandardCharsets.UTF_8).trim();
    }

    private static void deleteRecursively(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteRecursively(child);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    /** 绑定 :db（只 bind，不 startService）：绑定方是前台服务，:db 获得前台优先级。 */
    private void bindDbVm(DbVm vm, Intent intent) {
        if (dbConnection == null) dbConnection = new DbConnection();
        try {
            bindService(intent, dbConnection, BIND_AUTO_CREATE | BIND_ABOVE_CLIENT);
        } catch (Throwable error) {
            vm.alive = false;
            appendRuntimeLog("db vm bind failed " + error);
        }
    }

    /** 停掉 :db；killChildren 是唯一入口（停止、备份、销毁都经过它）。 */
    private void stopDatabase() {
        DbVm vm = dbVm;
        dbVm = null;
        if (vm != null) vm.intentionalStop = true;
        // 先记下 pid：stopService 是异步的，马上 bind 可能拿回还没销毁的旧实例
        // （它的 started=true，不会再起 VM），备份等端口就会白等 60 秒。
        int pid = readHeartbeatPid(heartbeatFile());
        if (dbConnection != null) {
            try {
                unbindService(dbConnection);
            } catch (Throwable error) {
                appendRuntimeLog("unbind db vm failed: " + error);
            }
        }
        try {
            stopService(new Intent(this, DbService.class));
        } catch (Throwable error) {
            appendRuntimeLog("stop db vm failed: " + error);
        }
        dbPid = -1;
        waitForProcessExit(pid, 5_000);
    }

    /** 等同一个 UID 的进程真的退出；pid 未知时给一个固定的收敛时间。 */
    private void waitForProcessExit(int pid, long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        if (pid > 0) {
            while (System.currentTimeMillis() < deadline && new File("/proc/" + pid).exists()) {
                try {
                    Thread.sleep(100);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
            return;
        }
        try {
            Thread.sleep(Math.min(1_500, timeoutMs));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /** :db 的连接状态：绑定断开即视为数据库进程退出。 */
    private final class DbConnection implements ServiceConnection {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            databaseDown = false;
            // 绑定后立刻取 pid：启动段（Bun 还没写第一次心跳）也能被看护杀掉重拉。
            Parcel data = Parcel.obtain();
            Parcel reply = Parcel.obtain();
            try {
                if (binder.transact(LibbunVmService.TRANSACTION_PID, data, reply, 0)) {
                    int pid = reply.readInt();
                    if (pid > 0) dbPid = pid;
                }
            } catch (Throwable error) {
                appendRuntimeLog("db pid unavailable: " + error);
            } finally {
                reply.recycle();
                data.recycle();
            }
            appendRuntimeLog("db connected pid=" + dbPid);
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            DbVm vm = dbVm;
            if (vm == null) return;
            vm.alive = false;
            dbPid = -1;
            databaseDown = true;
            long uptime = Math.max(0, (System.currentTimeMillis() - vm.startedAt) / 1000);
            appendRuntimeLog("db exited uptime=" + uptime + "s");
            // 备份/停止/无绑定：看护整体跳过，断开也不重拉（备份用的 :db 由备份流程自己起停）。
            if (vm.intentionalStop || cancelled || serviceDestroyed || backupActive) return;
            if (dbRebinds >= 1) {
                // 只重拉一次，再断就停：与 :servervm / :daemon 同一条规则。
                if (!STATE_RUNNING.equals(state)) return;
                fail(null, "database.start_failed", "数据库进程退出", "数据库进程已退出");
                return;
            }
            dbRebinds += 1;
            final DbVm current = vm;
            final Intent retry = dbIntent;
            appendRuntimeLog("db rebind");
            mainHandler.postDelayed(() -> {
                if (cancelled || serviceDestroyed || dbVm != current || retry == null) return;
                // 旧心跳不能留给新进程，否则看护会把上一轮的 mtime 当成这次停滞。
                //noinspection ResultOfMethodCallIgnored
                heartbeatFile().delete();
                dbStartedAt = System.currentTimeMillis();
                current.alive = true;
                current.startedAt = System.currentTimeMillis();
                databaseDown = false;
                bindDbVm(current, retry);
            }, 1_000L);
        }
    }

    /** 心跳文件：Bun 每 2s 写一次 mtime + pid；:server 只 stat，不连库。 */
    private File heartbeatFile() {
        return new File(new File(getFilesDir(), "data"), "tmp/pglite.heartbeat");
    }

    /**
     * 心跳看护：每 5s 读一次 mtime。
     *
     * <p>只认 dbStartedAt 之后的写入；文件不存在时只给启动宽限 60s。停滞 >60s 只做一件事：
     * kill :db。随后由「绑定断开」触发同一条重拉分支，不新增第二套重启逻辑。
     */
    private void startDbWatchdog() {
        if (dbWatchdogStarted) return;
        dbWatchdogStarted = true;
        Thread watchdog = new Thread(() -> {
            while (!serviceDestroyed) {
                try {
                    Thread.sleep(5_000);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
                if (serviceDestroyed) return;
                checkDatabaseHeartbeat();
            }
        }, "pglite-heartbeat-watch");
        watchdog.setDaemon(true);
        watchdog.start();
    }

    private void checkDatabaseHeartbeat() {
        // 启动段也要看：Bun 第一次心跳之前卡死时，文件不存在，只能靠启动时刻 + Binder pid。
        if (backupActive || cancelled || serviceDestroyed) return;
        DbVm vm = dbVm;
        if (vm == null || !vm.isAlive()) return;
        File heartbeat = heartbeatFile();
        boolean exists = heartbeat.isFile();
        long mtime = exists ? heartbeat.lastModified() : 0L;
        long start = dbStartedAt;
        // 上一次进程留下的旧写入落在启动时刻之前，不算停滞。
        if (exists && mtime > 0 && mtime <= start) return;
        long reference = exists ? mtime : start;
        if (System.currentTimeMillis() - reference <= 60_000) return;
        int pid = readHeartbeatPid(heartbeat);
        if (pid <= 0) pid = dbPid;
        if (pid <= 0) {
            appendRuntimeLog("db heartbeat stalled but pid unknown");
            return;
        }
        appendRuntimeLog("db heartbeat stalled, killing pid=" + pid);
        dbPid = -1;
        databaseDown = true;
        android.os.Process.killProcess(pid);
    }

    private static int readHeartbeatPid(File heartbeat) {
        if (!heartbeat.isFile()) return -1;
        try {
            String text = new String(java.nio.file.Files.readAllBytes(heartbeat.toPath()), StandardCharsets.UTF_8);
            return new JSONObject(text).optInt("pid", -1);
        } catch (Exception error) {
            return -1;
        }
    }

    /**
     * 启动内嵌搜索：绑定 :search 受管进程（进程内 System.load 整个 Meilisearch），等端口就绪。
     * 失败只记日志并返回 false，由调用方把搜索标成降级。
     *
     * <p>不再用 ProcessBuilder 起原生二进制：那会变成幽灵进程清理的目标，杀掉后没人拉起。
     */
    private boolean startMeilisearch(File root, File dataRoot, FileOutputStream log) {
        File library = new File(root, "usr/lib/libmeilisearch.so");
        if (!library.isFile()) {
            writeLog(log, "search library missing: " + library);
            return false;
        }
        // 必须先确保 server-secret 存在：:search 进程启动时要读它当 master key，
        // 而这个文件原先是在起 Meilisearch 子进程时顺手创建的；改成绑定后调用点没了。
        try {
            readOrCreateSecret(new File(dataRoot, "server-secret"));
        } catch (Exception error) {
            writeLog(log, "search secret unavailable: " + error);
            return false;
        }
        // 每次「启动运行环境」重置重绑预算，重绑只用于覆盖这一次运行中的偶发崩溃。
        searchRebinds = 0;
        searchDown = false;
        bindSearch(root, dataRoot, log);
        writeLog(log, "search service bound");
        boolean ready;
        try {
            ready = waitForPort("127.0.0.1", ports.meilisearch, 30_000);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            writeLog(log, "search wait interrupted");
            return false;
        }
        if (!ready) {
            writeLog(log, "search not ready on 127.0.0.1:" + ports.meilisearch + " within 30s");
            return false;
        }
        writeLog(log, "search ready on 127.0.0.1:" + ports.meilisearch);
        return true;
    }

    /** 绑定 :search；绑定方是前台服务，因此该进程按前台优先级常驻。 */
    private void bindSearch(File root, File dataRoot, FileOutputStream log) {
        if (searchConnection == null) {
            searchConnection = new ServiceConnection() {
                @Override
                public void onServiceConnected(ComponentName name, IBinder binder) {
                    appendRuntimeLog("search service connected");
                }

                @Override
                public void onServiceDisconnected(ComponentName name) {
                    searchBound = false;
                    searchDown = true;
                    appendRuntimeLog("search service disconnected");
                    if (cancelled || serviceDestroyed) return;
                    if (searchRebinds >= 1) {
                        markSearchUnavailable();
                        return;
                    }
                    // 按 D2：断开后只重绑一次；再断就保持降级，不再拉起。
                    searchRebinds += 1;
                    mainHandler.postDelayed(() -> {
                        if (cancelled || serviceDestroyed) return;
                        unbindSearch();
                        bindSearch(RuntimeInstaller.runtimeDir(ServerRuntimeService.this),
                                new File(getFilesDir(), "data"), null);
                        new Thread(() -> {
                            try {
                                if (waitForPort("127.0.0.1", ports.meilisearch, 20_000)) {
                                    searchDown = false;
                                    appendRuntimeLog("search service recovered after rebind");
                                    refreshNotification();
                                    return;
                                }
                            } catch (InterruptedException interrupted) {
                                Thread.currentThread().interrupt();
                            }
                            markSearchUnavailable();
                        }, "search-rebind-wait").start();
                    }, 1_000L);
                }
            };
        }
        Intent intent = new Intent(this, SearchService.class)
                .putExtra(SearchService.EXTRA_ROOT, root.getAbsolutePath())
                .putExtra(SearchService.EXTRA_DATA_ROOT, dataRoot.getAbsolutePath())
                .putExtra(SearchService.EXTRA_PORT, ports.meilisearch);
        try {
            searchBound = bindService(intent, searchConnection, BIND_AUTO_CREATE | BIND_ABOVE_CLIENT);
        } catch (Throwable error) {
            searchBound = false;
            if (log != null) writeLog(log, "bind search service failed: " + error);
            else appendRuntimeLog("bind search service failed: " + error);
        }
    }

    /** 解绑并停掉 :search，连同它进程内的 Meilisearch。 */
    private void stopSearch() {
        // 不清空 mainHandler：备份流程也会走 killChildren，清空会把浏览器的重绑回调一起取消。
        unbindSearch();
        try {
            stopService(new Intent(this, SearchService.class));
        } catch (Throwable error) {
            appendRuntimeLog("stop search service failed: " + error);
        }
    }

    private void unbindSearch() {
        if (!searchBound) return;
        try {
            unbindService(searchConnection);
        } catch (Throwable error) {
            appendRuntimeLog("unbind search service failed: " + error);
        }
        searchBound = false;
    }

    /** 搜索不可用时的界面口径：运行中才往 detail 追加，避免把已停止的状态改脏。 */
    private void markSearchUnavailable() {
        searchDown = true;
        if (!cancelled && STATE_RUNNING.equals(state) && !detail.contains("搜索不可用")) {
            detail = detail + " · 搜索不可用";
        }
        refreshNotification();
    }

    /** 启动 Server VM（libbun）；日志写入 data/server.log，常驻。VM 退出即把状态置为失败。 */
    private ServerVm startServer(File root, File dataRoot, String bootstrapCode, String serverId,
                              FileOutputStream log) throws Exception {
        File secretFile = new File(dataRoot, "server-secret");
        String secret = readOrCreateSecret(secretFile);
        File attachments = new File(dataRoot, "attachments");
        attachments.mkdirs();
        // 44518 之后 Server 跑在 Bun 上（Bun.password、bun build 产物），入口是 dist/bin/index.js。
        java.util.Map<String, String> env = runtimeEnvironment(root, dataRoot);
        // PGlite 的 socket 无认证，用户名只是协议字段；单连接由 :db 的 MAX_CONNECTIONS 钉死。
        env.put("BEECODEAI_SERVER_DATABASE_URL", "postgresql://postgres@127.0.0.1:" + ports.postgres + "/postgres");
        env.put("BEECODEAI_SERVER_DATABASE_POOL_MAX", "1");
        env.put("BEECODEAI_SERVER_HOST", "0.0.0.0");
        env.put("BEECODEAI_SERVER_PORT", String.valueOf(ports.server));
        env.put("BEECODEAI_SERVER_PUBLIC_URL", publicUrl());
        env.put("BEECODEAI_SERVER_INTERNAL_URL", "http://127.0.0.1:" + ports.server);
        env.put("BEECODEAI_SERVER_WEB_ROOT", new File(root, "web").getAbsolutePath());
        env.put("BEECODEAI_SERVER_SECRET_KEY", secret);
        env.put("BEECODEAI_SERVER_ATTACHMENT_DIR", attachments.getAbsolutePath());
        env.put("BEECODEAI_SERVER_BOOTSTRAP_CODE", bootstrapCode);
        env.put("BEECODEAI_SERVER_ID", serverId);
        env.put("BEECODEAI_SERVER_ENV", "prod");
        // 部署代号与制品来源：APK 里带的是本 build 的 metadata.json（没有二进制），
        // 安装包/接入器按需从 CDN 拉进 artifacts-cache，缓存要持久化（不是临时目录）。
        env.put("BEECODEAI_SERVER_DEPLOYMENT", com.beecodeai.app.BuildConfig.DEPLOYMENT);
        // 与 Docker 镜像保持一致：Server 的 buildId 走统一读取（server/src/build-id.ts 的编译期常量），
        // 自动升级用它定位本 build 的制品清单 <artifacts>/<buildId>/metadata.json。
        env.put("BEECODEAI_BUILD_ID", com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID);
        env.put("BEECODEAI_SERVER_ARTIFACTS_DIR", new File(root, "server-artifacts").getAbsolutePath());
        env.put("BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR", new File(dataRoot, "artifacts-cache").getAbsolutePath());
        // 内置 Meilisearch：始终注入，进程没起来时 Server 自己把搜索标成不可用，不影响主流程。
        env.put("BEECODEAI_SERVER_MEILISEARCH_URL", "http://127.0.0.1:" + ports.meilisearch);
        env.put("BEECODEAI_SERVER_MEILISEARCH_API_KEY", secret);
        env.put("BEECODEAI_SERVER_MEILISEARCH_INDEX", "tasks");
        File bun = new File(root, "usr/bin/bun");
        File entry = new File(root, "server/dist/bin/index.js");
        String[] envp = new String[env.size()];
        int index = 0;
        for (java.util.Map.Entry<String, String> item : env.entrySet()) {
            envp[index++] = item.getKey() + "=" + item.getValue();
        }
        Intent intent = new Intent(this, ServerService.class)
                .putExtra(ServerService.EXTRA_ARGV,
                        new String[]{bun.getAbsolutePath(), "--no-env-file", entry.getAbsolutePath()})
                .putExtra(ServerService.EXTRA_ENVP, envp)
                .putExtra(ServerService.EXTRA_LOG, new File(dataRoot, "server.log").getAbsolutePath())
                .putExtra(ServerService.EXTRA_CWD, root.getAbsolutePath())
                .putExtra(ServerService.EXTRA_HOST,
                        new File(root, "usr/lib/libbunhost.so").getAbsolutePath())
                .putExtra(ServerService.EXTRA_LIB, new File(root, "usr/lib/libbun.so").getAbsolutePath());
        ServerVm vm = new ServerVm();
        serverVm = vm;
        serverIntent = intent;
        serverRebinds = 0;
        // 新 VM 从干净状态开始：上一次停止原因不能串到这一次。
        serverStopReason = null;
        bindServerVm(vm, intent);
        writeLog(log, "server started (libbun), server id=" + serverId);
        return vm;
    }

    /**
     * 绑定 :server-vm（只 bind，不 startService）。
     *
     * <p>绑定方是前台服务，:servervm 进程因此获得前台优先级；反过来，绑定也是生命周期边：
     * :server 被杀/崩溃时绑定消失，AMS 会把 :servervm 一起销毁，不会留下一个没人看护、
     * 却还在对外提供服务的孤儿 VM（DAEMON 那边必须反过来用 startService，因为它要在
     * :main 死后继续跑；Server 没有这个要求）。
     */
    private void bindServerVm(ServerVm vm, Intent intent) {
        if (serverConnection == null) serverConnection = new ServerConnection();
        try {
            bindService(intent, serverConnection, BIND_AUTO_CREATE | BIND_ABOVE_CLIENT);
        } catch (Throwable error) {
            vm.alive = false;
            appendRuntimeLog("server vm bind failed " + error);
        }
    }

    /** 停掉 :server-vm 进程；killChildren 是唯一入口（停止、备份、销毁都经过它）。 */
    private void stopServerVm() {
        ServerVm vm = serverVm;
        serverVm = null;
        if (vm != null) vm.intentionalStop = true;
        if (serverConnection != null) {
            try {
                unbindService(serverConnection);
            } catch (Throwable error) {
                appendRuntimeLog("unbind server vm failed: " + error);
            }
        }
        try {
            stopService(new Intent(this, ServerService.class));
        } catch (Throwable error) {
            appendRuntimeLog("stop server vm failed: " + error);
        }
    }

    /** :server-vm 的连接状态：绑定断开即视为 VM 退出。 */
    private final class ServerConnection implements ServiceConnection {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            appendRuntimeLog("server vm connected");
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            ServerVm vm = serverVm;
            if (vm == null) return;
            vm.alive = false;
            long uptime = Math.max(0, (System.currentTimeMillis() - vm.startedAt) / 1000);
            appendRuntimeLog("server vm exited uptime=" + uptime + "s reason=" + takeStopReason(true));
            if (vm.intentionalStop || cancelled || serviceDestroyed) return;
            if (serverRebinds >= 1) {
                // 只重拉一次，再断就停：与 :daemon / :search / :browser 同一条规则。
                if (!STATE_RUNNING.equals(state)) return;
                fail(null, "server.start_failed", "服务启动后退出", "服务进程已退出");
                return;
            }
            serverRebinds += 1;
            final ServerVm current = vm;
            final Intent retry = serverIntent;
            appendRuntimeLog("server vm rebind");
            mainHandler.postDelayed(() -> {
                if (cancelled || serviceDestroyed || serverVm != current || retry == null) return;
                current.alive = true;
                current.startedAt = System.currentTimeMillis();
                bindServerVm(current, retry);
            }, 1_000L);
        }
    }

    /**
     * host=server 模式下，把 daemon 配置的 serverUrl 对齐到当前 PUBLIC_URL。
     *
     * 只改 serverUrl，computerId / computerToken 原样保留；改完停掉旧接入器，
     * 让 startDaemon() 用新地址重新拉起。daemon 模式（接已有服务器）不碰配置。
     */
    private void syncDaemonServerUrl(File dataRoot, FileOutputStream log) {
        if (!HostMode.SERVER.equals(HostMode.read(this))) return;
        File configFile = new File(new File(dataRoot, "daemon"), "daemon-config.json");
        if (!isDaemonConfigUsable(configFile)) return;
        try {
            JSONObject config = new JSONObject(new String(
                    java.nio.file.Files.readAllBytes(configFile.toPath()), StandardCharsets.UTF_8));
            String current = config.optString("serverUrl", "");
            String expected = publicUrl();
            if (expected.equals(current)) return;
            config.put("serverUrl", expected);
            File temp = new File(configFile.getPath() + ".tmp");
            java.nio.file.Files.write(temp.toPath(), config.toString().getBytes(StandardCharsets.UTF_8));
            temp.setReadable(true, true);
            temp.setWritable(true, true);
            try {
                java.nio.file.Files.move(temp.toPath(), configFile.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                        java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            } catch (java.nio.file.AtomicMoveNotSupportedException unsupported) {
                java.nio.file.Files.move(temp.toPath(), configFile.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            }
            writeLog(log, "daemon: serverUrl " + current + " -> " + expected);
            stopDaemonRuntime(this);
        } catch (Throwable error) {
            writeLog(log, "daemon: sync serverUrl failed " + error);
        }
    }

    /** 读取控制面粘贴的配置码，换 computerToken 后拉起 daemon。失败只记日志，不阻断 Server。 */
    private void startDaemon(File root, File dataRoot, FileOutputStream log, boolean allowBootstrapFetch) {
        try {
            File daemonDir = new File(dataRoot, "daemon");
            File configFile = new File(daemonDir, "daemon-config.json");
            // 已有配置优先：一次 enroll 之后 code 文件会被删掉，不能再拿它当启动前提。
            if (isDaemonConfigUsable(configFile)) {
                writeLog(log, "daemon: existing config found, skipping enroll");
                daemonComputerId = readComputerId(configFile);
                daemonState = DAEMON_STARTING;
                daemonDetail = "";
                launchDaemon(root, dataRoot, daemonDir, log);
                return;
            }
            File codeFile = new File(dataRoot, "daemon-code.txt");
            if (!codeFile.isFile()) {
                // 首次启动：系统还没被认领时，用 8 位登录码向本机服务器（现有接口）
                // 换「管理员电脑」的安装配置，用户不需要从「我的 → 电脑」复制配置码。
                String fetched = allowBootstrapFetch ? fetchBootstrapInstallConfig(log) : null;
                if (fetched == null) {
                    writeLog(log, "daemon: no config and no install code, skipped");
                    daemonState = DAEMON_UNCONFIGURED;
                    daemonDetail = "";
                    return;
                }
                java.nio.file.Files.write(
                        codeFile.toPath(), fetched.getBytes(StandardCharsets.UTF_8));
            }
            String code = new String(java.nio.file.Files.readAllBytes(codeFile.toPath()), StandardCharsets.UTF_8).trim();
            if (!code.startsWith("beecodeai_")) {
                writeLog(log, "daemon: install code has unknown prefix");
                return;
            }
            String json = new String(android.util.Base64.decode(
                    code.substring("beecodeai_".length()),
                    android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING),
                    StandardCharsets.UTF_8);
            JSONObject config = new JSONObject(json);
            String serverUrl = config.getString("serverUrl");
            int computerId = config.getInt("computerId");
            String enrollmentCode = config.getString("enrollmentCode");
            writeLog(log, "daemon: enrolling computer " + computerId + " at " + serverUrl);

            HttpURLConnection connection = (HttpURLConnection) new URL(
                    serverUrl + "/api/daemon/computer/enroll").openConnection();
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(20_000);
            connection.setRequestProperty("content-type", "application/json");
            connection.setRequestProperty("authorization", "Bearer " + enrollmentCode);
            try (OutputStream body = connection.getOutputStream()) {
                body.write(("{\"computerId\":" + computerId + "}").getBytes(StandardCharsets.UTF_8));
            }
            if (connection.getResponseCode() != 200) {
                writeLog(log, "daemon: enroll failed http=" + connection.getResponseCode());
                return;
            }
            StringBuilder response = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) response.append(line);
            }
            String computerToken = new JSONObject(response.toString()).getString("computerToken");
            daemonDir.mkdirs();
            JSONObject local = new JSONObject();
            local.put("computerId", computerId);
            local.put("serverUrl", serverUrl);
            local.put("computerToken", computerToken);
            java.nio.file.Files.write(configFile.toPath(), local.toString().getBytes(StandardCharsets.UTF_8));
            configFile.setReadable(true, true);
            configFile.setWritable(true, true);
            // enrollment code 是一次性的，写进配置后删掉，重启走已有配置。
            java.nio.file.Files.deleteIfExists(codeFile.toPath());
            writeLog(log, "daemon: config written, starting");
            daemonComputerId = computerId;
            daemonState = DAEMON_STARTING;
            daemonDetail = "";

            launchDaemon(root, dataRoot, daemonDir, log);
        } catch (Throwable error) {
            writeLog(log, "daemon: failed " + error);
            daemonState = DAEMON_STOPPED;
            daemonDetail = "接入失败：" + error;
        }
    }

    /**
     * 首次启动时用 8 位登录码向本机服务器换「管理员电脑」的安装配置码。
     *
     * 接口是现成的（服务器一键安装器给本机装接入器用的同一个），只在「系统还没被认领」
     * 时有效；认领之后会返回 SystemAlreadyInitialized，这里只记日志并返回 null，
     * 界面回落到「未配置 + 粘贴框」，不阻断服务器启动。
     */
    private String fetchBootstrapInstallConfig(FileOutputStream log) {
        String code = bootstrapCode;
        if (code == null) return null;
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + ports.server + "/api/bootstrap/daemonInstallConfig").openConnection();
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setConnectTimeout(5_000);
            connection.setReadTimeout(5_000);
            connection.setRequestProperty("content-type", "application/json");
            try (OutputStream body = connection.getOutputStream()) {
                body.write(("{\"bootstrapCode\":" + JSONObject.quote(code) + "}")
                        .getBytes(StandardCharsets.UTF_8));
            }
            int status = connection.getResponseCode();
            if (status != 200) {
                writeLog(log, "daemon: bootstrap install config unavailable http=" + status);
                return null;
            }
            StringBuilder response = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) response.append(line);
            }
            String config = new JSONObject(response.toString()).optString("daemonInstallConfig", "");
            if (!config.startsWith("beecodeai_")) {
                writeLog(log, "daemon: bootstrap install config has unexpected shape");
                return null;
            }
            writeLog(log, "daemon: bootstrap install config fetched");
            return config;
        } catch (Throwable error) {
            writeLog(log, "daemon: bootstrap install config failed: " + error);
            return null;
        }
    }

    /** 从已有的 daemon 配置里读 computerId；读不到返回 -1。 */
    private static int readComputerId(File configFile) {
        try {
            JSONObject config = new JSONObject(new String(
                    java.nio.file.Files.readAllBytes(configFile.toPath()), StandardCharsets.UTF_8));
            return config.getInt("computerId");
        } catch (Exception ignored) {
            return -1;
        }
    }

    private static boolean isDaemonConfigUsable(File configFile) {
        try {
            if (!configFile.isFile()) return false;
            JSONObject config = new JSONObject(new String(
                    java.nio.file.Files.readAllBytes(configFile.toPath()), StandardCharsets.UTF_8));
            return config.has("computerId") && config.has("serverUrl")
                    && config.getString("computerToken").length() > 0;
        } catch (Exception ignored) {
            return false;
        }
    }

    /** 开机/更新广播判断接入配置是否可用；和启动路径共用同一个判据。 */
    public static boolean hasUsableDaemonConfig(Context context) {
        return isDaemonConfigUsable(
                new File(new File(context.getFilesDir(), "data"), "daemon/daemon-config.json"));
    }

    /**
     * 拉起接入器：绑定 :daemon 受管进程，由 libbun 在那边跑 daemon bundle。
     *
     * <p>为什么不再用 ProcessBuilder：Android 12+ 的幽灵进程清理会 SIGKILL App 拉起的原生子进程，
     * daemon 一死平台就掉线。声明进程由 AMS 管理，不计入幽灵名额。
     *
     * <p>为什么 env 在这里算：{@code runtimeEnvironment()} 的端口取自 {@code RuntimePorts.current()}，
     * 在 :main 里才是权威值（首选端口被占时会落到后备端口）。在 :daemon 里重算会拿到首选值，
     * daemon 就会连错 adb server。算好随 Intent 传过去，只有一处推导。
     */
    private void launchDaemon(File root, File dataRoot, File daemonDir, FileOutputStream log) throws Exception {
        // 接入器还连着（例如刚从接入器模式切回本机服务）：重复 bind 不会再来一次
        // onServiceConnected，状态会永远停在「接入中」。已经连上就直接回到运行中。
        if (daemonAlive && daemonBound) {
            daemonState = DAEMON_RUNNING;
            daemonDetail = "";
            daemonRebinds = 0;
            refreshNotification();
            writeLog(log, "daemon: already bound, keep running");
            return;
        }
        daemonStopReason = null;
        daemonRebinds = 0;
        daemonState = DAEMON_STARTING;
        daemonDetail = "";
        bindDaemon(root, dataRoot, daemonDir, log);
        writeLog(log, "daemon: bind :daemon service");
    }

    /** 绑定 :daemon；绑定方是前台服务，所以该进程按前台优先级常驻。 */
    private void bindDaemon(File root, File dataRoot, File daemonDir, FileOutputStream log) {
        File bun = new File(root, "usr/bin/bun");
        // 两个库分工不同：宿主由 System.load 载入（只导出 JNI），运行时由宿主 dlopen（才有 bun_embed_*）。
        File host = new File(root, "usr/lib/libbunhost.so");
        File runtime = new File(root, "usr/lib/libbun.so");
        File entry = new File(root, "daemon/index.js");
        java.util.Map<String, String> env = runtimeEnvironment(root, dataRoot);
        applyAgentExecShim(env, root, dataRoot);
        env.put("BEECODEAI_DIR", daemonDir.getAbsolutePath());
        // ART 里 process.execPath 是 app_process64；daemon 要 spawn 引擎 CLI 时必须回到 launcher，
        // 这个绝对路径只有 :main 确知。
        env.put("BEECODEAI_SELF_EXEC", bun.getAbsolutePath());
        String[] envp = new String[env.size()];
        int index = 0;
        for (java.util.Map.Entry<String, String> item : env.entrySet()) {
            envp[index++] = item.getKey() + "=" + item.getValue();
        }
        Intent intent = new Intent(this, DaemonService.class)
                .putExtra(DaemonService.EXTRA_ARGV, new String[]{
                        bun.getAbsolutePath(), entry.getAbsolutePath(), "daemon", "run"})
                .putExtra(DaemonService.EXTRA_ENVP, envp)
                .putExtra(DaemonService.EXTRA_LOG, new File(dataRoot, "daemon.log").getAbsolutePath())
                .putExtra(DaemonService.EXTRA_CWD, root.getAbsolutePath())
                .putExtra(DaemonService.EXTRA_HOST, host.getAbsolutePath())
                .putExtra(DaemonService.EXTRA_LIB, runtime.getAbsolutePath());
        if (daemonConnection == null) daemonConnection = new DaemonConnection();
        try {
            // 先 startService 再 bind：只绑定的话，:main 被 LMK 回收时绑定消失、AMS 会连 :daemon 一起销毁，
            // 平台照样掉线。启动态让接入器在 :main 死后继续跑；START_NOT_STICKY 保证它自己死后不被自动重建。
            startService(intent);
            daemonBound = bindService(intent, daemonConnection, BIND_AUTO_CREATE | BIND_ABOVE_CLIENT);
        } catch (Throwable error) {
            daemonBound = false;
            daemonState = DAEMON_STOPPED;
            daemonDetail = "接入器启动失败：" + error;
            if (log != null) writeLog(log, "daemon: bind failed " + error);
            else appendRuntimeLog("daemon: bind failed " + error);
            refreshNotification();
        }
    }

    private void unbindDaemon() {
        if (!daemonBound) return;
        try {
            unbindService(daemonConnection);
        } catch (Throwable error) {
            appendRuntimeLog("unbind daemon service failed: " + error);
        }
        daemonBound = false;
    }

    /**
     * :daemon 的连接状态。
     *
     * <p>断开后只重拉一次：按负责人 2026-12-09 的决策「重拉一次即可，不需要复杂的重启机制」，
     * 与已上线的 :search（searchRebinds）同一套语义——没有退避梯度、没有失败计数器。
     * 第二次断开就停下来并让原因在「本机」页可见，用户点「启动」才重置。
     */
    private final class DaemonConnection implements ServiceConnection {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            daemonBound = true;
            daemonAlive = true;
            daemonStartedAt = System.currentTimeMillis();
            daemonState = DAEMON_RUNNING;
            daemonDetail = "";
            refreshNotification();
            appendRuntimeLog("daemon service connected");
            AdbController adb = AdbController.get(ServerRuntimeService.this);
            adb.startDiscovery();
            adb.startWatchdog();
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            daemonBound = false;
            daemonAlive = false;
            long uptime = daemonStartedAt == 0
                    ? 0 : Math.max(0, (System.currentTimeMillis() - daemonStartedAt) / 1000);
            appendRuntimeLog("daemon service disconnected uptime=" + uptime + "s"
                    + " reason=" + takeStopReason(false));
            daemonStartedAt = 0;
            if (cancelled || serviceDestroyed) return;
            if (daemonRebinds >= 1) {
                daemonState = DAEMON_STOPPED;
                daemonDetail = "接入器异常退出";
                // 不再拉起：解绑掉，免得 AMS 按 BIND_AUTO_CREATE 继续重建这个服务。
                unbindDaemon();
                refreshNotification();
                return;
            }
            daemonRebinds += 1;
            daemonState = DAEMON_STARTING;
            daemonDetail = "接入器重启中…";
            refreshNotification();
            mainHandler.postDelayed(() -> {
                if (cancelled || serviceDestroyed) return;
                appendRuntimeLog("daemon service rebind");
                bindDaemon(RuntimeInstaller.runtimeDir(ServerRuntimeService.this),
                        new File(getFilesDir(), "data"), new File(getFilesDir(), "data/daemon"), null);
            }, 1_000L);
        }
    }

    /** 首次登录码：生成一次后落盘，后续启动复用。 */
    private String bootstrapCode(File dataRoot) throws Exception {
        File file = new File(dataRoot, "bootstrap-code");
        if (file.isFile()) {
            String existing = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            if (existing.length() == 8) return existing;
        }
        String alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        StringBuilder code = new StringBuilder();
        java.security.SecureRandom random = new java.security.SecureRandom();
        for (int i = 0; i < 8; i++) code.append(alphabet.charAt(random.nextInt(alphabet.length())));
        java.nio.file.Files.write(file.toPath(), code.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return code.toString();
    }

    private String readOrCreateSecret(File file) throws Exception {
        if (file.isFile()) {
            String existing = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            if (existing.length() >= 32) return existing;
        }
        byte[] bytes = new byte[32];
        new java.security.SecureRandom().nextBytes(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : bytes) hex.append(String.format(Locale.US, "%02x", b));
        java.nio.file.Files.write(file.toPath(), hex.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        return hex.toString();
    }

    /**
     * 局域网地址写进 PUBLIC_URL，避免笔记本打开页面后跳回手机自己的 127.0.0.1。
     * 和本机页的控制面共用 {@link LocalAddresses}：两处各选一个地址会选出不同结果。
     */
    private String publicUrl() {
        String url = LocalAddresses.primary(this, ports.server);
        return url == null ? "http://127.0.0.1:" + ports.server : url;
    }

    /** 等端口真正释放：destroyForcibly 返回时系统还要回收进程，立刻重起会撞端口。 */
    private void waitForPortClosed(int port, long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress("127.0.0.1", port), 300);
            } catch (Exception closed) {
                return;
            }
            try {
                Thread.sleep(200);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private boolean waitForPort(String host, int port, long timeoutMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (cancelled) return false;
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress(host, port), 1000);
                return true;
            } catch (Exception ignored) {
                Thread.sleep(500);
            }
        }
        return false;
    }

    /** 读已有服务的 serverId；拿不到返回 null，不能把「有响应」当成「自己的服务」。 */
    private String probeServerId(int port) {
        // 只读身份：liveness 不查库，1.5 秒足够；读得到 serverId 才说明是本产品的服务。
        HttpURLConnection connection = null;
        try {
            connection = openLiveness(port, 1500, 1500);
            if (connection.getResponseCode() != 200) return null;
            JSONObject json = new JSONObject(readBody(connection));
            String id = json.optString("serverId", "");
            return id.isEmpty() ? null : id;
        } catch (Exception error) {
            Log.w(TAG, "probe existing server failed", error);
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** liveness 的 GET 请求：只读进程身份，不带 body。 */
    private HttpURLConnection openLiveness(int port, int connectTimeoutMs, int readTimeoutMs)
            throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(
                "http://127.0.0.1:" + port + "/api/server/liveness").openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(connectTimeoutMs);
        connection.setReadTimeout(readTimeoutMs);
        return connection;
    }

    /** 完整 health 的 POST 请求（读 ready / initialized 用），body 发空对象即可。 */
    private HttpURLConnection openHealth(int port, String payload, int connectTimeoutMs, int readTimeoutMs)
            throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(
                "http://127.0.0.1:" + port + "/api/server/health").openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(connectTimeoutMs);
        connection.setReadTimeout(readTimeoutMs);
        connection.setDoOutput(true);
        connection.setRequestProperty("content-type", "application/json");
        try (OutputStream out = connection.getOutputStream()) {
            out.write(payload.getBytes(StandardCharsets.UTF_8));
        }
        return connection;
    }

    private static String readBody(HttpURLConnection connection) throws Exception {
        StringBuilder body = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                body.append(line);
                if (body.length() > 64 * 1024) break;
            }
        }
        return body.toString();
    }

    /**
     * 等「HTTP 起来了」。只判 200，不判 ready：liveness 不查库，数据库慢或没起来也能回答。
     */
    private boolean waitForHealth(ServerVm server, int port, long timeoutMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (cancelled || !server.isAlive()) return false;
            if (livenessStatusCode(port, 2000, 3000) == 200) return true;
            Thread.sleep(1000);
        }
        return false;
    }

    private int livenessStatusCode(int port, int connectTimeoutMs, int readTimeoutMs) {
        HttpURLConnection connection = null;
        try {
            connection = openLiveness(port, connectTimeoutMs, readTimeoutMs);
            return connection.getResponseCode();
        } catch (Exception error) {
            return -1;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** health 没响应时的上报值：不在 health 的 6 个状态里，是客户端观测值（与安装器同一口径）。 */
    static final String HEALTH_UNREACHABLE = "state=unreachable";

    /**
     * 原生等「机器侧就绪」：500ms 一次、单次读超时 10 秒（服务端数据库预算 5 秒 + 余量）、上限 30 秒。
     * 超时不阻断接入器——接入器照样要起来，界面显示「服务已启动，数据库不可用」；
     * 但安装上报要按失败处理，所以把最后一次 health 响应带回去说明「为什么没就绪」。
     */
    private String waitForReady(ServerVm server, int port) throws InterruptedException {
        long deadline = System.currentTimeMillis() + 30_000;
        String last = null;
        while (System.currentTimeMillis() < deadline) {
            if (cancelled || !server.isAlive()) return last;
            String body = readHealthBody(port, "{}", 2000, 10_000);
            if (body != null) last = body;
            if (isReady(body)) return body;
            Thread.sleep(500);
        }
        return last;
    }

    /** ready 是 health 的派生值；只认真正的 true，缺字段/旧 Server 的恒 true 不在这里判。 */
    private static boolean isReady(String body) {
        return body != null && body.contains("\"ready\":true");
    }

    /**
     * health 的「为什么没就绪」：只取 state/error，整份 body 里的延迟、search、gitea 对站点是噪声，
     * 也不上传 serverId / buildId。拿不到有效响应（null / 空 / 非法 JSON）写 state=unreachable——
     * 它和 database_unavailable（服务端活着、库探不通）回答的是不同问题。
     * 旧 Server 没有 state 字段：返回 null，固定码 server.ready_timeout 本身仍然成立。
     */
    static String healthSummary(String body) {
        if (body == null || body.isEmpty()) return HEALTH_UNREACHABLE;
        try {
            JSONObject health = new JSONObject(body);
            Object state = health.opt("state");
            if (!(state instanceof String) || ((String) state).isEmpty()) return null;
            Object error = health.opt("error");
            return error instanceof String && !((String) error).isEmpty()
                    ? "state=" + state + " error=" + error
                    : "state=" + state;
        } catch (Exception ignored) {
            return HEALTH_UNREACHABLE;
        }
    }

    private String readHealthBody(int port, String payload, int connectTimeoutMs, int readTimeoutMs) {
        HttpURLConnection connection = null;
        try {
            connection = openHealth(port, payload, connectTimeoutMs, readTimeoutMs);
            if (connection.getResponseCode() != 200) return null;
            return readBody(connection);
        } catch (Exception error) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** server 进程已退出时落失败态，返回是否已判失败。 */
    private boolean failIfServerExited(ServerVm server) {
        if (cancelled || server.isAlive()) return false;
        fail(null, "server.start_failed", "服务启动后退出", "服务进程已退出");
        return true;
    }

    /**
     * 清理上一轮记录下来的运行环境进程。App 看不到其它进程的 /proc（实测 /proc 里没有 PID 目录、
     * cmdline 也读不到），所以启动子进程时把 pid 记到 data/runtime.pids，下次启动按记录清理。
     * 只能杀到「上一次运行自己记下的 pid」：进程已退出时 kill 是空操作，pid 被别的 App 复用时
     * 内核会拒绝（不同 UID），同 UID 内被复用（例如 WebView 渲染进程）是这套记录的已知代价。
     */
    private boolean reclaimRuntime(File dataRoot, FileOutputStream log) {
        File file = pidFile(dataRoot);
        if (!file.isFile()) return true;
        String content;
        try {
            content = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
        } catch (Exception error) {
            return true;
        }
        // 先删记录再杀：本次启动若也失败，不要重复对同一批 pid 动手。
        //noinspection ResultOfMethodCallIgnored
        file.delete();
        List<Integer> stale = new ArrayList<>();
        for (String line : content.split("\n")) {
            try {
                int pid = Integer.parseInt(line.trim());
                if (pid > 0) stale.add(pid);
            } catch (NumberFormatException ignored) {
            }
        }
        if (stale.isEmpty()) return true;
        writeLog(log, "stale runtime processes: " + stale);
        // 记录文件长期保留上一轮 pid：pid 回绕后可能正好等于本进程，别把自己 SIGKILL 掉。
        int self = android.os.Process.myPid();
        for (int pid : stale) {
            if (pid == self) continue;
            android.os.Process.killProcess(pid);
        }
        // 只等 Server 端口不够：旧进程还活着时会握着数据库目录 / 端口，新进程起不来，
        // 表现是 60 秒后的「数据库启动超时」。所以先等被杀的进程真的退出，再看端口。
        int previous = RuntimePorts.savedServerPort(dataRoot);
        if (previous <= 0) previous = RuntimePorts.preferred(BuildConfig.DEPLOYMENT).server;
        long deadline = System.currentTimeMillis() + 10_000;
        while (System.currentTimeMillis() < deadline
                && (anyProcessAlive(stale) || isPortOpen(previous))) {
            try {
                Thread.sleep(100);
            } catch (InterruptedException ignored) {
                return false;
            }
        }
        boolean alive = anyProcessAlive(stale);
        boolean released = !alive && !isPortOpen(previous);
        // kill 是静默的（native 不看返回值）：日志放到等进程/端口之后，才不会骗人。
        writeLog(log, "stale runtime processes killed: " + stale
                + (released ? ", previous ports released"
                : ", previous runtime still busy:"
                + (alive ? " processes=" + stale : "")
                + (isPortOpen(previous) ? " server=" + previous : "")));
        return released;
    }

    /** 进程是否还活着：同 UID 的子进程 /proc 可见；pid 回绕只会让我们多等一会儿。 */
    private static boolean anyProcessAlive(List<Integer> pids) {
        for (int pid : pids) {
            if (pid <= 0) continue;
            if (new File("/proc/" + pid).exists()) return true;
        }
        return false;
    }

    /** 运行环境子进程的 pid 记录，供下一次启动清理遗留进程。 */
    private static File pidFile(File dataRoot) {
        return new File(dataRoot, "runtime.pids");
    }

    /** 环回端口上是否已有人在监听。 */
    private boolean isPortOpen(int port) {
        return RuntimePorts.portOpen(port);
    }

    private int run(String[] command, File root, FileOutputStream log) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.redirectErrorStream(true);
        builder.directory(root);
        builder.environment().putAll(runtimeEnvironment(root, new File(getFilesDir(), "data")));
        Process process = builder.start();
        CHILDREN.add(process);
        Thread readerThread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) writeLog(log, line);
            } catch (Exception ignored) {
            }
        }, "bee-runtime-output");
        readerThread.setDaemon(true);
        readerThread.start();
        try {
            if (!process.waitFor(90, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                writeLog(log, "TIMEOUT");
                return 124;
            }
            return process.exitValue();
        } finally {
            CHILDREN.remove(process);
        }
    }

    /**
     * 运行时进程统一环境：self-check / PG / Server / daemon 共用，避免各自漏设。
     * Android 没有系统 CA 目录，Node（SSL_CERT_FILE）、curl（CURL_CA_BUNDLE）、
     * git（GIT_SSL_CAINFO）都要显式指向运行时自带的证书，否则 HTTPS 全部握手失败。
     */
    static java.util.Map<String, String> runtimeEnvironment(File root, File dataRoot) {
        String prefix = new File(root, "usr").getAbsolutePath();
        String cert = new File(root, "usr/etc/tls/cert.pem").getAbsolutePath();
        java.util.Map<String, String> env = new java.util.HashMap<>();
        env.put("HOME", new File(dataRoot, "home").getAbsolutePath());
        env.put("USER", "beecodeai");
        env.put("LOGNAME", "beecodeai");
        env.put("PREFIX", prefix);
        env.put("PATH", prefix + "/bin:/system/bin");
        env.put("LD_LIBRARY_PATH", prefix + "/lib");
        // App 沙箱没有可写的 /tmp；不显式设 TMPDIR，子进程写临时文件会 Permission denied (os error 13)。
        // adb shell 自带 TMPDIR，所以只在 shell 里测是发现不了的（Meilisearch POC 实测踩到）。
        env.put("TMPDIR", new File(dataRoot, "tmp").getAbsolutePath());
        // 每个构建自己的 adb server 端口：App、daemon 和 Agent shell 共用同一个值，
        // 避免两个构建的 adb 都去连默认端口、互相重启 server。
        env.put("ANDROID_ADB_SERVER_PORT", String.valueOf(RuntimePorts.current().adb));
        // SysV shim 的 keyed segment 落盘目录；不设会退回 /tmp，App 沙箱里不存在。
        env.put("SYSVSHM_DIR", new File(dataRoot, "tmp").getAbsolutePath());
        env.put("SSL_CERT_FILE", cert);
        env.put("CURL_CA_BUNDLE", cert);
        env.put("GIT_SSL_CAINFO", cert);
        // Node 的 OpenSSL 在 Android 上把默认配置目录编译死成 Termux 私有路径；设备装过
        // com.termux 时该目录存在但 App 不可读，require('crypto') 直接退出 13（pi --version /
        // npm 全挂）。显式指向随包 openssl.cnf，别去读那个不可读的默认路径。
        env.put("OPENSSL_CONF", new File(prefix, "etc/tls/openssl.cnf").getAbsolutePath());
        // Android 只有 /system/usr/share/zoneinfo 的自有格式，没有 IANA 区域文件；ccusage 等
        // 按 IANA 名称解析 --timezone 的程序需要 TZDIR 指向随包解出的 zoneinfo。
        env.put("TZDIR", new File(prefix, "share/zoneinfo").getAbsolutePath());
        // 日志用设备本地时间：proot 里默认没有 TZ，Bun 会按 UTC 取 Date，daemon 日志会和 Server 差 8 小时。
        env.put("TZ", java.util.TimeZone.getDefault().getID());
        // git 的 exec-path 不再通过环境变量注入：`usr/bin/git` 是安装期生成的包装脚本，
        // 自己按核心前缀给 GIT_EXEC_PATH / GIT_TEMPLATE_DIR，谁执行都成立（原生面、兼容层、
        // 登录 shell 都不依赖调用方继承这两个值）。这里只兜「包装被清掉 / 安装没收尾」。
        RuntimeInstaller.ensureGitShim(new File(prefix, "bin"), prefix);
        // 镜像：文件配置见 ensurePackageConfig()，这里再给一份环境变量，
        // 覆盖用户改了 $HOME 下配置、或 shell 里直接调用包管理器的情况。
        env.put("npm_config_registry", NPM_REGISTRY);
        env.put("PIP_INDEX_URL", PIP_INDEX_URL);
        env.put("PIP_TRUSTED_HOST", PIP_TRUSTED_HOST);
        env.put("PIP_DISABLE_PIP_VERSION_CHECK", "1");
        // Termux 版 openssh 用 getpwuid() 取 home（写死 /data/data/com.termux/files/home），
        // 不看 HOME：不钉住落点，known_hosts / 私钥会被写到那个不存在的目录，git-over-ssh 不可用。
        // 这里把 ssh 的两个落点固定到 App 自己的 home，并保证目录存在（每次启动都可重入）。
        String sshDir = new File(dataRoot, "home/.ssh").getAbsolutePath();
        new File(sshDir).mkdirs();
        // 主机键、身份、非交互统一由这个包装脚本负责：Termux 的 git 执行 GIT_SSH_COMMAND
        // 前要先起编译期写死的 Termux shell（App 前缀里没有这个路径），带参数的命令必然
        // cannot exec；GIT_SSH 只接受程序路径，正好用来指向脚本。
        // 脚本 shebang 用绝对路径——Android 没有 /usr/bin/env，靠它反而会 bad interpreter。
        File sshWrapper = new File(prefix, "bin/ssh-git");
        writeText(sshWrapper, "#!/system/bin/sh\n"
                // known_hosts 是新建的空文件，非交互 git 第一次连新主机必须放行指纹，否则
                // 直接 Host key verification failed（Termux 的默认是 ask）。
                // BatchMode 关掉 ssh 自己的口令/密码提问：daemon 的 clone 没有 TTY，会等人。
                + "exec " + prefix + "/bin/ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes"
                + " -o UserKnownHostsFile=" + sshDir + "/known_hosts"
                + " -o IdentityFile=" + sshDir + "/id_ed25519"
                + " -o IdentityFile=" + sshDir + "/id_rsa \"$@\"\n");
        sshWrapper.setExecutable(true, false);
        env.put("GIT_SSH", sshWrapper.getAbsolutePath());
        return env;
    }

    /**
     * 写入 npm / pip 的国内镜像与「全局安装落点」，并封住核心前缀里的装包目录。
     *
     * Android 上 /etc 不可写，pip 的“全局”配置（/etc/pip.conf）写了也不会读。可行落点：
     * - npm：$PREFIX/etc/npmrc —— npm 的 globalconfig 由 node 安装位置推导；
     * - pip：$PREFIX/pip.conf —— site 级配置，sys.prefix 就是我们的 prefix。
     * 每次启动重写：升级 APK 后仍然是镜像源，不依赖任何一次性初始化。
     *
     * 全局安装要落到 $HOME/.local：npm 有「全局安装目录」这个配置，直接写 prefix 就行；
     * pip 没有等价配置（写 prefix/user 会和显式 --target/--user 打架），靠「核心 site-packages
     * 不可写 → pip 自己改装用户目录」这条它自带的规则达到同样的落点。
     * 封存只动这两个装包目录，etc/var/bin 必须保持可写：App 每次启动要写配置与运行时状态，
     * 启动自愈还要在 usr/bin 里「同目录临时文件 + rename」。
     */
    private static void ensurePackageConfig(File root, File dataRoot, FileOutputStream log) {
        String prefix = new File(root, "usr").getAbsolutePath();
        File etc = new File(prefix, "etc");
        if (!etc.isDirectory() && !etc.mkdirs()) {
            writeLog(log, "cannot create " + etc);
            return;
        }
        File userPrefix = new File(new File(dataRoot, "home"), ".local");
        writeText(new File(etc, "npmrc"),
                "registry=" + NPM_REGISTRY + "\nprefix=" + userPrefix.getAbsolutePath() + "\n");
        // resolv.conf 由 RuntimeDns 独占写入（系统当前 DNS + 搜索域），这里不能再写死，
        // 否则会把 App 刚写好的快照覆盖成固定公共 DNS（tailnet 名字就解析不了）。
        writeText(new File(prefix, "pip.conf"),
                "[global]\nindex-url = " + PIP_INDEX_URL + "\ntrusted-host = " + PIP_TRUSTED_HOST + "\n");
        int sealed = RuntimeInstaller.sealPackageDir(new File(prefix, "lib/node_modules"));
        File lib = new File(prefix, "lib");
        File[] versions = lib.listFiles();
        if (versions != null) {
            for (File version : versions) {
                if (!version.isDirectory() || !version.getName().startsWith("python")) continue;
                sealed += RuntimeInstaller.sealPackageDir(new File(version, "site-packages"));
            }
        }
        writeLog(log, "mirrors: npm=" + NPM_REGISTRY + " pip=" + PIP_INDEX_URL
                + "；全局安装落 " + userPrefix.getAbsolutePath()
                + (sealed > 0 ? "；封存 " + sealed + " 个路径" : "；装包目录已封存"));
    }

    /** 启动 DNS 快照服务：resolv.conf 的唯一写者 + 兼容层启动查询 socket（幂等）。 */
    /** 用户 Termux 环境是附加能力：失败只记日志，核心服务照常启动。 */
    private File ensureTermuxBootstrap(File dataRoot, File root, FileOutputStream log) {
        try {
            return TermuxBootstrap.ensureInstalled(this, dataRoot, root, line -> writeLog(log, line));
        } catch (Throwable error) {
            writeLog(log, "termux bootstrap failed: " + error);
            return null;
        }
    }

    /** 接入器启动收口：状态复位成「未接入」，避免界面停在「正在启动接入器…」。 */
    private void stopDaemonStart() {
        daemonState = DAEMON_STOPPED;
        daemonDetail = "";
        refreshNotification();
    }

    /**
     * 启动 DNS 状态服务：一个 service 实例最多一个对象。
     *
     * 创建与销毁在同一把锁里：服务已销毁（或本机服务已取消）时一律不创建，避免在
     * 已销毁的 service 上留下没人 stop 的实例（固定名字会被它占住，下次 bind 报
     * EADDRINUSE）。daemonOnly 路径不看 cancelled：接入器与本机服务生命周期独立。
     */
    private synchronized void startRuntimeDns(File root, File dataRoot, File userPrefix, FileOutputStream log, boolean daemonOnly) {
        if (serviceDestroyed || (!daemonOnly && cancelled)) {
            writeLog(log, "dns: 服务已销毁或已取消，跳过启动");
            return;
        }
        if (runtimeDns != null) return;
        RuntimeDns dns = new RuntimeDns(getApplicationContext(), root, dataRoot, userPrefix,
                TermuxBootstrap.rootfsDir(dataRoot), this::appendRuntimeLog);
        if (!dns.start()) {
            // 失败实例立即收口并丢弃，下次启动创建新对象；不复用半成品。
            dns.stop();
            return;
        }
        runtimeDns = dns;
    }

    /**
     * DNS 状态服务的日志出口。
     *
     * 启动流程用的是 try-with-resources 的日志流，服务进入运行态后它已经关闭；网络回调里
     * 的刷新日志不能写进关闭的流（会被吞掉），所以这里按行追加。
     */
    private void appendRuntimeLog(String line) {
        try (FileOutputStream log = new FileOutputStream(new File(getFilesDir(), "runtime-spike.log"), true)) {
            writeLog(log, line);
        } catch (Exception ignored) {
        }
    }

    /** 销毁路径：在同一把锁里置位并停止，与 startRuntimeDns 互斥。 */
    private synchronized void shutdownRuntimeDns() {
        serviceDestroyed = true;
        cancelled = true;
        daemonCancelled = true;
        if (runtimeDns != null) {
            runtimeDns.stop();
            runtimeDns = null;
        }
    }

    /** 跑命令并收集输出，用于需要校验输出标记的自检（退出码为 0 不等于真的执行了）。 */
    private String runCapture(String[] command, File root) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.redirectErrorStream(true);
        builder.directory(root);
        builder.environment().putAll(runtimeEnvironment(root, new File(getFilesDir(), "data")));
        Process process = builder.start();
        CHILDREN.add(process);
        StringBuilder output = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) output.append(line).append('\n');
        } finally {
            process.waitFor(30, TimeUnit.SECONDS);
            CHILDREN.remove(process);
        }
        return output.toString();
    }

    private static void writeText(File file, String content) {
        try (FileOutputStream out = new FileOutputStream(file, false)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        } catch (Exception error) {
            Log.w(TAG, "cannot write " + file, error);
        }
    }

    /**
     * 给 Agent 执行面注入 termux-exec。
     *
     * Android 没有 /usr/bin/env，而 npm 安装出来的 node_modules/.bin 脚本头行就是
     * #!/usr/bin/env node。运行时自带的 termux-exec 会拦截 execve 改写 shebang，
     * 只在被执行的程序位于 App 数据目录时生效；因此只给 daemon 及其子进程注入，
     * PG / Server / Meilisearch 不注入，避免影响常驻服务。
     */
    static void applyAgentExecShim(java.util.Map<String, String> env, File root, File dataRoot) {
        String prefix = new File(root, "usr").getAbsolutePath();
        File shim = new File(prefix, "lib/libtermux-exec-direct-ld-preload.so");
        if (!shim.isFile()) {
            Log.w(TAG, "termux-exec shim missing: " + shim);
            return;
        }
        env.put("LD_PRELOAD", shim.getAbsolutePath());
        env.put("TERMUX__PREFIX", prefix);
        // 上游 pkg 首次安装会测速改选镜像，真机选到不可达镜像会让 apt 卡十几分钟。
        // 镜像在 bootstrap 解包时已固定为国内源，这里禁止 pkg 再改选；镜像优化另议。
        env.put("TERMUX_PKG_NO_MIRROR_SELECT", "1");
        env.put("TERMUX_APP__DATA_DIR", dataRoot.getParentFile() == null
                ? dataRoot.getAbsolutePath() : dataRoot.getParentFile().getAbsolutePath());
        // 用户 Termux 前缀（pkg/apt 装的包）：PATH 排核心 bin 前，否则核心里的 pkg 脚本会
        // 先命中、再因为核心没有 apt 而失败。库路径不混：用户程序由 exec 入口按目标前缀切换，
        // 核心程序继续用自己的 $ORIGIN RUNPATH。
        File userPrefix = TermuxBootstrap.userPrefix(dataRoot);
        if (new File(userPrefix, "bin/bash").isFile()) {
            String userBin = new File(userPrefix, "bin").getAbsolutePath();
            String path = env.get("PATH");
            env.put("PATH", path == null || path.isEmpty() ? userBin : userBin + ":" + path);
            env.put("BEE_TERMUX_USER_PREFIX", userPrefix.getAbsolutePath());
            env.put("BEE_TERMUX_ROOTFS", TermuxBootstrap.rootfsDir(dataRoot).getAbsolutePath());
            env.put("BEE_TERMUX_HOME", new File(dataRoot, "home").getAbsolutePath());
        }
    }

    /** 阶段行统一带完整时间戳（本地日期 + 毫秒 + 偏移），可与 Server / daemon 日志直接对齐。 */
    private static String logTimestamp() {
        return LogTimestamp.now();
    }

    /** 取出并清空主动停止原因；没有就是意外退出。 */
    private static String takeStopReason(boolean server) {
        String reason = StopReason.take(server ? serverStopReason : daemonStopReason);
        if (server) {
            serverStopReason = null;
        } else {
            daemonStopReason = null;
        }
        return reason;
    }

    /** 只有进程真的存在时才记主动停止：否则标记会留到下一次意外退出，写成错误原因。 */
    private static void markServerStopping(String reason) {
        serverStopReason = StopReason.mark(
                serverStopReason, serverVm != null, reason);
    }

    private static void markDaemonStopping(String reason) {
        // 「进程存在」现在是「绑定还在」：没绑定时置标记会留到下一次意外退出、把原因写错。
        daemonStopReason = StopReason.mark(
                daemonStopReason, daemonAlive || daemonBound, reason);
    }

    private static void writeLog(FileOutputStream log, String line) {
        try {
            log.write((logTimestamp() + " " + line + "\n").getBytes(StandardCharsets.UTF_8));
            log.flush();
        } catch (Exception ignored) {
        }
    }
    private static String now() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
    }

    @Override
    public void onDestroy() {
        if (logRotation != null) {
            logRotation.stop();
            logRotation = null;
        }
        // 先在同一把锁里置销毁标志并停 DNS：之后再走到启动路径的 worker 不会创建实例。
        shutdownRuntimeDns();
        stopBrowser();
        // 控制面先关：不再接新命令；屏和 shell 侧的屏幕服务按包名一起收掉。
        if (localControlServer != null) localControlServer.stop();
        if (screenController != null) {
            Thread cleanup = new Thread(screenController::shutdown, "screen-shutdown");
            cleanup.start();
        }
        mainHandler.removeCallbacksAndMessages(null);
        AdbController.get(this).onRuntimeStopped();
        if (instance == this) instance = null;
        // 服务销毁时子进程随之被 killChildren 清掉；把 RUNNING 收回未启动，
        // 否则上面 onStartCommand 的守卫会挡住下一次启动，界面停在假的“运行中”。
        // 子进程是被主动清掉的，先置 cancelled，避免 server watcher 把它们记成「进程已退出」。
        markServerStopping("service-destroy");
        markDaemonStopping("service-destroy");
        if (STATE_RUNNING.equals(state)) markStopped();
        cancelled = true;
        killChildren();
        // 接入器是独立生命周期，但服务被真正销毁时不能只把绑定丢掉：
        // 那样 :daemon 进程还在跑、谁也叫不停它（离开服务器后仍在心跳就是这么来的）。
        if (daemonBound || daemonAlive) {
            stopDaemonRuntime(this);
            if (!DAEMON_UNCONFIGURED.equals(daemonState)) {
                daemonState = DAEMON_STOPPED;
                daemonDetail = "";
            }
        }
        daemonConnection = null;
        worker = null;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        super.onDestroy();
    }

    /**
     * 当前 Server VM 的句柄（:server-vm 受管进程）。
     *
     * <p>VM 只能整进程起停：libbun 一个进程一次运行，停止 VM 会结束整个进程
     * （真机实测 exit(0)）。所以句柄只表达「绑定还在」：断开即退出，重拉一次，再断就停，
     * 与 :daemon / :search / :browser 同一条规则。
     */
    private static final class DbVm {
        volatile boolean alive = true;
        /** 主动停止：断开是预期的，不重拉、不报失败。 */
        volatile boolean intentionalStop;
        volatile long startedAt = System.currentTimeMillis();

        boolean isAlive() {
            return alive;
        }
    }

    private static final class ServerVm {
        volatile boolean alive = true;
        /** 主动停止：断开是预期的，不重拉、不报失败。 */
        volatile boolean intentionalStop;
        volatile long startedAt = System.currentTimeMillis();

        boolean isAlive() {
            return alive;
        }
    }
}
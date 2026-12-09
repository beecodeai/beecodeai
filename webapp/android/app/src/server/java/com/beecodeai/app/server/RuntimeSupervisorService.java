package com.beecodeai.app.server;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

/**
 * 主机版的前台服务 / 监护进程（{@code :supervisor}）：运行时生命周期的唯一入口。
 *
 * <p>它不提供 Server，只监护运行时：前台通知、IPC 命令端点、五个受管子进程的启停顺序、
 * 备份编排。UI 在 {@code :main}，服务在独立进程；UI 被回收、锁屏都不影响运行时继续工作。
 *
 * <p>拆分后这里只剩 Service 职责：ACTION 与生命周期、通知渲染、命令宿主装配、销毁收口。
 * 状态在 {@link RuntimeState}，期望状态与收敛在 {@link RuntimeController}，
 * 设备控制在 {@link DeviceRuntime}，备份在 {@link BackupHost}。
 */
public class RuntimeSupervisorService extends Service {
    private static final String TAG = "BeeSupervisor";
    private static final String CHANNEL_ID = "beecodeai-server";
    private static final int NOTIFICATION_ID = 44509;
    private static final String ACTION_START = "com.beecodeai.app.server.START";
    /** 只起接入器，不启动本机 Server / Database / Search。 */
    private static final String ACTION_START_DAEMON = "com.beecodeai.app.server.START_DAEMON";

    private static volatile RuntimeSupervisorService instance;

    private RuntimeController controller;
    private DaemonRuntime daemon;
    private DeviceRuntime device;
    private BackupHost backup;
    private RuntimeIpcHost ipcHost;
    /** 本机服务日志轮转线程；随服务 onCreate 起、onDestroy 停。 */
    private ServiceLogRotation logRotation;

    static RuntimeSupervisorService instance() {
        return instance;
    }

    /** 启动本机运行时（含接入器）；由 UI、开机广播和备份恢复调用。 */
    public static void start(Context context) {
        Intent intent = new Intent(context, RuntimeSupervisorService.class);
        intent.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    /** 只启动接入器；按当前用法决定是否需要本机服务，不在这里判断配置。 */
    public static void startDaemonOnly(Context context) {
        Intent intent = new Intent(context, RuntimeSupervisorService.class);
        intent.setAction(ACTION_START_DAEMON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    /** 开机/更新广播判断接入配置是否可用；和启动路径共用同一个判据。 */
    public static boolean hasUsableDaemonConfig(Context context) {
        return DaemonConfig.usable(context);
    }

    RuntimeController controller() {
        return controller;
    }

    DeviceRuntime device() {
        return device;
    }

    DaemonRuntime daemon() {
        return daemon;
    }

    BackupHost backup() {
        return backup;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        // 日志轮转：服务启动 60 秒后首检，之后每 24 小时；CPU 唤醒锁保证线程定时等待不被休眠暂停。
        logRotation = ServiceLogRotation.startForService(getFilesDir());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, getString(com.beecodeai.app.R.string.app_name),
                    NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("保持" + getString(com.beecodeai.app.R.string.app_name) + "运行");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
        // 注意：这里<b>不</b>获取唤醒锁、也不启动控制端口。绑定命令通道（onBind）会创建本服务实例，
        // 把这段放进 onCreate 会让「只是打开 App 看一眼本机页」就持锁并占用控制端口。
        controller = new RuntimeController(this);
        device = new DeviceRuntime(this, this::updateNotification);
        daemon = new DaemonRuntime(this, controller, this::updateNotification);
        controller.attach(daemon, device);
        backup = new BackupHost(this);
        BackupHost.install(backup);
        ipcHost = new RuntimeIpcHost(this);
        // 备份进度/结果在监护人进程里产生，推回 UI 进程由插件转成 notifyListeners。
        LocalRuntimeStatus.setBackupEvents((name, payload) -> {
            RuntimeIpcHost current = ipcHost;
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
     * 绑定返回命令通道。
     *
     * <p>绑定只建立查询/命令通道，不启动运行时：服务是否在跑仍由 start/stop 命令决定。
     */
    @Override
    public IBinder onBind(Intent intent) {
        if (ipcHost == null) ipcHost = new RuntimeIpcHost(this);
        return ipcHost.binder();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            // 系统因进程被杀重启前台服务时 intent 为空。上次导出没走完就先收口，
            // 不要让 START_STICKY 把服务器自动拉起来（和启动页「不自动拉起」的规则一致）。
            if (BackupJob.onSystemRestart(this)) {
                stopSelf();
                return START_NOT_STICKY;
            }
            return HostMode.DAEMON.equals(HostMode.read(this))
                    ? startDaemonForeground() : startRuntimeForeground();
        }
        if (ACTION_START_DAEMON.equals(intent.getAction())) {
            return startDaemonForeground();
        }
        return startRuntimeForeground();
    }

    private int startRuntimeForeground() {
        // 已在运行/安装中：重复 start 不重跑流水线，但前台通知要恢复成当前阶段。
        String text = RuntimeState.notificationText();
        startForeground(NOTIFICATION_ID, notification(text == null ? "正在准备运行环境…" : text));
        device.ensureBrowserBound();
        try {
            controller.startRuntime();
        } catch (RuntimeContract.IpcException busy) {
            Log.w(TAG, "start runtime rejected: " + busy.getMessage());
        }
        return START_STICKY;
    }

    private int startDaemonForeground() {
        // 接入模式没有可用配置时不要拉起一个马上停掉的前台服务。
        if (HostMode.DAEMON.equals(HostMode.read(this)) && !DaemonConfig.usable(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        startForeground(NOTIFICATION_ID, notification(
                RuntimeState.DAEMON_RUNNING.equals(RuntimeState.daemonState())
                        ? "接入器运行中" : "正在启动接入器…"));
        device.ensureBrowserBound();
        try {
            controller.startDaemon();
        } catch (RuntimeContract.IpcException busy) {
            Log.w(TAG, "start daemon rejected: " + busy.getMessage());
        }
        return START_STICKY;
    }

    /**
     * 按当前真实状态刷新前台通知，别让通知说谎。
     * 没有可显示的状态时收起通知（服务仍可作为空闲命令端点被 UI 绑着）。
     */
    void updateNotification() {
        String text = RuntimeState.notificationText();
        if (text == null) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            return;
        }
        startForeground(NOTIFICATION_ID, notification(text));
    }

    /** 导出中把前台通知换成导出文案；渠道和 ID 与正常运行时相同。 */
    void showForeground(String text) {
        startForeground(NOTIFICATION_ID, notification(text));
    }

    /** 没有要跑的组件：撤通知并结束 started 状态；绑定还在时进程仍作为命令端点保留。 */
    void stopForegroundWhenIdle() {
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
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

    @Override
    public void onDestroy() {
        if (logRotation != null) {
            logRotation.stop();
            logRotation = null;
        }
        BackupJob.setListener(null);
        LocalRuntimeStatus.setBackupEvents(null);
        BackupHost.install(null);
        if (controller != null) controller.shutdown();
        if (instance == this) instance = null;
        super.onDestroy();
    }
}

package com.beecodeai.app.keepalive;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

import com.beecodeai.app.MainActivity;
import com.beecodeai.app.R;

/**
 * 标准版的前台服务：挂着常驻通知，让进程活过后台。
 *
 * 为什么需要它：Android 把退到后台的 App 当缓存进程，很快冻结/回收，WebSocket 随之被掐断，
 * 回到前台只能重新握手——网络还没醒时就会连续超时，表现为「重连中」十几秒。
 * 有了前台服务，进程在后台保持 adj=50 不冻结，连接不断，回前台直接可用。
 *
 * 生命周期由 MainActivity.onCreate / onDestroy 驱动；stopWithTask 让划掉任务时一起停。
 */
public class KeepAliveService extends Service {
    private static final String CHANNEL_ID = "beecodeai-keepalive";
    private static final int NOTIFICATION_ID = 1001;

    @Override
    public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "保持连接", NotificationManager.IMPORTANCE_DEFAULT);
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setDescription("保持与服务器的连接");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(NOTIFICATION_ID, notification());
        // 被系统杀掉就杀掉，不要自己复活：连接已经没了，复活只会留下一个空壳进程。
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private Notification notification() {
        Intent launch = new Intent(this, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this, 0, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        return builder
                .setContentTitle(getString(R.string.app_name))
                .setContentText("保持与服务器的连接")
                .setSmallIcon(R.drawable.ic_notification)
                .setContentIntent(contentIntent)
                .setOngoing(true)
                .build();
    }
}

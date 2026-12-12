package com.beecodeai.app.server;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * 开机自启开关的唯一存储：本机页的开关、开机广播、应用更新广播都读这一份。
 *
 * <p><b>只在监护人进程 {@code :supervisor} 访问</b>：状态读取（LocalRuntimeStatus）、
 * 开关写入（setAutoStart 命令）、开机/更新广播（BootReceiver 声明在该进程）都在这里。
 * 偏好是进程内缓存、不跨进程同步，从别的进程读写会拿到启动时的旧值。
 *
 * 默认关闭。用户点「停止」或「退出当前服务器」时由控制面写 false，
 * 避免重启后又把服务拉起来。用 commit 而不是 apply：用户可能刚打开开关
 * 就重启或覆盖安装，必须保证落盘。
 */
public final class AutoStart {
    private static final String PREFS = "beecodeai_host";
    private static final String KEY = "auto_start";

    private AutoStart() {}

    public static boolean enabled(Context context) {
        return prefs(context).getBoolean(KEY, false);
    }

    /** 写开关；返回是否落盘成功，失败由插件转成用户可见错误。 */
    public static boolean setEnabled(Context context, boolean enabled) {
        return prefs(context).edit().putBoolean(KEY, enabled).commit();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}

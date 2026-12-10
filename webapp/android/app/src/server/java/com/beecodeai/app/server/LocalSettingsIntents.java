package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

/**
 * 系统设置页的入口：开发者选项、电池优化、应用信息、厂商自启动管理。
 *
 * <p>只负责拼 Intent 与平台判定；startActivity 与错误文案留在插件方法里——只有那里知道
 * 该怎么回 Capacitor 调用。
 */
final class LocalSettingsIntents {
    static final String PLATFORM_HUAWEI = "huawei";
    private static final String HUAWEI_MANAGER_PACKAGE = "com.huawei.systemmanager";
    private static final String HUAWEI_MANAGER_ACTION = "huawei.intent.action.PHONE_MANAGER";

    private LocalSettingsIntents() {}

    /** 系统「开发者选项」。 */
    static Intent developerOptions() {
        return new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    /**
     * 电池优化设置页；MIUI 落在「电量详情 → 省电策略」。
     * 个别 ROM 移除了按包名的页面，退回总列表。
     */
    static Intent batteryOptimization(Context context) {
        Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + context.getPackageName()));
        if (intent.resolveActivity(context.getPackageManager()) == null) {
            intent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
        }
        return intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    /** 系统「自启动」引导的平台：华为且手机管家首页可解析才算 huawei，其余 default。 */
    static String autoStartPlatform(Context context) {
        if ("HUAWEI".equalsIgnoreCase(Build.MANUFACTURER)) {
            Intent intent = huaweiManagerIntent();
            if (intent.resolveActivity(context.getPackageManager()) != null) {
                return PLATFORM_HUAWEI;
            }
        }
        return "default";
    }

    static Intent huaweiManagerIntent() {
        return new Intent(HUAWEI_MANAGER_ACTION)
                .setPackage(HUAWEI_MANAGER_PACKAGE)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    /** 系统「无障碍」设置；用户在里面打开/关闭本应用的服务。 */
    static Intent accessibilitySettings() {
        return new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    static Intent appInfoIntent(Context context) {
        return new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + context.getPackageName()))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }
}

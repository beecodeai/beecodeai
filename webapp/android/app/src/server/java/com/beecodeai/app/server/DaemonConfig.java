package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 接入器配置（data/daemon/daemon-config.json）的唯一读写点。
 *
 * <p>只承载一个事实：接哪台服务器、这台电脑是谁、令牌是什么。可用性判据也在这里，
 * 启动、开机广播、状态页共用同一份判断，不再各写一遍 has/getString 链。
 */
final class DaemonConfig {
    private static final String TAG = "BeeDaemonConfig";

    static final class Config {
        final String serverUrl;
        final int computerId;
        final String token;

        Config(String serverUrl, int computerId, String token) {
            this.serverUrl = serverUrl;
            this.computerId = computerId;
            this.token = token;
        }
    }

    private DaemonConfig() {}

    static File dir(Context context) {
        return new File(new File(context.getFilesDir(), "data"), "daemon");
    }

    static File file(Context context) {
        return new File(dir(context), "daemon-config.json");
    }

    static File codeFile(Context context) {
        return new File(new File(context.getFilesDir(), "data"), "daemon-code.txt");
    }

    static Config read(Context context) {
        return read(file(context));
    }

    static Config read(File configFile) {
        JSONObject json = readJson(configFile);
        if (json == null) return null;
        String url = json.optString("serverUrl", "");
        String token = json.optString("computerToken", "");
        int computerId = json.optInt("computerId", -1);
        if (url.isEmpty() || token.isEmpty() || computerId <= 0) return null;
        return new Config(url, computerId, token);
    }

    /** 开机/更新广播与启动路径共用的判据。 */
    static boolean usable(Context context) {
        return read(context) != null;
    }

    /** 写入成功后删掉一次性注册码：留着会在配置失效后被当成启动前提。 */
    static void write(Context context, Config config) throws Exception {
        File dir = dir(context);
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new java.io.IOException("无法创建目录");
        }
        JSONObject json = new JSONObject();
        json.put("computerId", config.computerId);
        json.put("serverUrl", config.serverUrl);
        json.put("computerToken", config.token);
        File file = file(context);
        Files.write(file.toPath(), json.toString().getBytes(StandardCharsets.UTF_8));
        file.setReadable(true, true);
        file.setWritable(true, true);
        Files.deleteIfExists(codeFile(context).toPath());
    }

    static void clear(Context context) {
        File config = file(context);
        if (config.isFile() && !config.delete()) {
            Log.e(TAG, "daemon: config not deleted");
        }
        File code = codeFile(context);
        if (code.isFile() && !code.delete()) {
            Log.e(TAG, "daemon: code not deleted");
        }
    }

    static JSONObject readJson(File file) {
        if (file == null || !file.isFile()) return null;
        try {
            return new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            return null;
        }
    }

    /** 读取控制面粘贴的配置码原文（一次性），没有返回 null。 */
    static String readCode(Context context) {
        File file = codeFile(context);
        if (!file.isFile()) return null;
        try {
            return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
        } catch (Exception error) {
            return null;
        }
    }
}

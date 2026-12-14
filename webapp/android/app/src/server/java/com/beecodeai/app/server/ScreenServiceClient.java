package com.beecodeai.app.server;

import android.content.Context;
import android.os.SystemClock;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * 虚拟屏服务客户端的实现：起停 screen-service 进程、推 jar、清残留、走 HTTP 控制面。
 *
 * <p>状态仍只有一份、仍在 ScreenController：本类只持 owner 引用，所有字段访问都在
 * owner.lock 下（与拆分前完全同一把锁、同一份状态）。
 */
final class ScreenServiceClient {
    private final ScreenController owner;

    ScreenServiceClient(ScreenController owner) {
        this.owner = owner;
    }

    /** 起服务：连不上就清本包残留、重拉、读端口和 token。只做一次重试。 */
    void openService() throws ScreenController.ScreenException {
        if (owner.servicePort > 0 && probe(owner.servicePort)) return;
        cleanupService();
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                startService();
                return;
            } catch (Throwable error) {
                Log.w(ScreenController.TAG, "start service failed attempt=" + attempt, error);
                cleanupService();
            }
        }
        throw new ScreenController.ScreenException("ScreenStartFailed", "虚拟屏幕服务起不来");
    }

    void cleanupService() {
        owner.servicePort = 0;
        owner.serviceToken = null;
        if (owner.serviceProcess != null) {
            owner.serviceProcess.destroy();
            owner.serviceProcess = null;
        }
        killStaleService();
    }

    /** 按包名锚定，只清本构建的进程和目录；另一个构建的屏不受影响。 */
    void killStaleService() {
        String target = readAdbTarget();
        runShell(target, "pkill -f 'screen-service-" + owner.applicationId + "$'");
        runShell(target, "rm -rf /data/local/tmp/beecodeai/" + owner.applicationId);
    }

    void runShell(String target, String command) {
        try {
            List<String> args = new ArrayList<>();
            args.add(owner.adbBinary.getAbsolutePath());
            if (target != null) {
                args.add("-s");
                args.add(target);
            }
            args.add("shell");
            args.add(command);
            Process process = adb(args);
            if (!process.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)) process.destroyForcibly();
        } catch (Throwable error) {
            Log.w(ScreenController.TAG, "adb shell failed: " + command, error);
        }
    }

    /** 所有 adb 调用都带运行时环境（HOME/PATH 等），否则 adb 会去建 termux 家目录并崩。 */
    Process adb(List<String> args) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(args);
        builder.redirectErrorStream(true);
        builder.environment().putAll(RuntimeEnvironment.build(owner.runtimeRoot, owner.dataRoot));
        return builder.start();
    }

    String readAdbTarget() {
        File file = new File(new File(owner.dataRoot, "home/.beecodeai"), "adb-target");
        if (!file.isFile()) return null;
        try {
            String text = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            return text.isEmpty() ? null : text;
        } catch (Throwable error) {
            return null;
        }
    }

    void startService() throws Exception {
        pushJar();
        List<String> command = new ArrayList<>();
        command.add(owner.adbBinary.getAbsolutePath());
        String target = readAdbTarget();
        if (target != null) {
            command.add("-s");
            command.add(target);
        }
        command.add("shell");
        command.add("CLASSPATH=" + owner.workDir + "/screen-service.jar app_process /system/bin "
                + "com.beecodeai.vision.ScreenService --port 0 --name screen-service-" + owner.applicationId);
        Process process = adb(command);
        BufferedReader reader = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
        long deadline = SystemClock.elapsedRealtime() + 15_000;
        int port = 0;
        String token = null;
        while (SystemClock.elapsedRealtime() < deadline) {
            String line = reader.readLine();
            if (line == null) break;
            Log.i(ScreenController.TAG, "service: " + line);
            int portAt = line.indexOf("SCREEN_SERVICE_PORT=");
            if (portAt >= 0) port = Integer.parseInt(line.substring(portAt + "SCREEN_SERVICE_PORT=".length()).trim());
            int tokenAt = line.indexOf("SCREEN_SERVICE_TOKEN=");
            if (tokenAt >= 0) token = line.substring(tokenAt + "SCREEN_SERVICE_TOKEN=".length()).trim();
            if (port > 0 && token != null) break;
        }
        if (port <= 0 || token == null) {
            process.destroy();
            throw new IllegalStateException("service did not print port/token");
        }
        owner.serviceProcess = process;
        owner.servicePort = port;
        owner.serviceToken = token;
        // 拿到端口和 token 后继续把服务的 stdout 读到日志里：出片帧数、异常都从这里出来，
        // 不读的话管道写满后服务会被阻塞，也看不到任何诊断信息。
        final BufferedReader tail = reader;
        Thread pump = new Thread(() -> {
            try {
                String line;
                while ((line = tail.readLine()) != null) Log.i(ScreenController.TAG, "service: " + line);
            } catch (Throwable ignored) {
                // 服务退出，管道关闭
            }
        }, "screen-service-log");
        pump.setDaemon(true);
        pump.start();
    }

    void pushJar() throws Exception {
        File cache = new File(owner.context.getCacheDir(), "screen-service.jar");
        try (InputStream in = owner.context.getAssets().open("android/screen-service.jar");
                OutputStream out = new FileOutputStream(cache)) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        }
        List<String> command = new ArrayList<>();
        command.add(owner.adbBinary.getAbsolutePath());
        String target = readAdbTarget();
        if (target != null) {
            command.add("-s");
            command.add(target);
        }
        command.add("shell");
        command.add("mkdir -p " + owner.workDir + " && echo ok");
        adb(command).waitFor();
        List<String> push = new ArrayList<>();
        push.add(owner.adbBinary.getAbsolutePath());
        if (target != null) {
            push.add("-s");
            push.add(target);
        }
        push.add("push");
        push.add(cache.getAbsolutePath());
        push.add(owner.workDir + "/screen-service.jar");
        adb(push).waitFor();
    }

    boolean probe(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 500);
            return true;
        } catch (Throwable error) {
            return false;
        }
    }

    String post(String method, String path, String body) throws ScreenController.ScreenException {
        int port;
        String token;
        synchronized (owner.lock) {
            port = owner.servicePort;
            token = owner.serviceToken;
        }
        if (port <= 0) throw new ScreenController.ScreenException("ScreenStartFailed", "虚拟屏幕服务没有启动");
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + port + path).openConnection();
            connection.setRequestMethod(method);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(5000);
            if (body != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            String text = readAll(in);
            if (status >= 400) {
                throw responseError(text, "控制面返回 " + status);
            }
            return text;
        } catch (ScreenController.ScreenException error) {
            throw error;
        } catch (Throwable error) {
            throw new ScreenController.ScreenException("ScreenStartFailed", "连不上虚拟屏幕服务：" + error);
        }
    }

    private static ScreenController.ScreenException responseError(String text, String fallback) {
        String code = json(text, "code");
        String message = json(text, "message");
        return new ScreenController.ScreenException(code != null ? code : "ScreenStartFailed",
                message != null ? message : fallback);
    }

    byte[] getBytes(int port, String path) throws ScreenController.ScreenException {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + port + path).openConnection();
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(5000);
            int status = connection.getResponseCode();
            try (InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                if (status >= 400) throw responseError(readAll(in), "取帧失败：" + status);
                return readAllBytes(in);
            }
        } catch (ScreenController.ScreenException error) {
            throw error;
        } catch (Throwable error) {
            throw new ScreenController.ScreenException("ScreenStartFailed", "取帧失败：" + error);
        }
    }

    static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        return new String(readAllBytes(in), StandardCharsets.UTF_8);
    }

    static byte[] readAllBytes(InputStream in) throws Exception {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        return out.toByteArray();
    }

    static String json(String body, String key) {
        if (body == null) return null;
        String needle = "\"" + key + "\":";
        int index = body.indexOf(needle);
        if (index < 0) return null;
        int start = index + needle.length();
        while (start < body.length() && body.charAt(start) == ' ') start++;
        if (start < body.length() && body.charAt(start) == '"') {
            int end = body.indexOf('"', start + 1);
            return end > start ? body.substring(start + 1, end) : null;
        }
        int end = start;
        while (end < body.length() && (Character.isDigit(body.charAt(end)) || body.charAt(end) == '-')) end++;
        return end > start ? body.substring(start, end) : null;
    }

    /** 把服务侧状态清空：端口/token 与进程一起收掉，屏的占用状态由控制器自己管。 */
    void resetService() {
        owner.servicePort = 0;
        owner.serviceToken = null;
        if (owner.serviceProcess != null) {
            owner.serviceProcess.destroy();
            owner.serviceProcess = null;
        }
    }
}

package com.beecodeai.app.server;

import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

/**
 * Termux 的运行日志：统一写 data/termux.log，子进程输出逐行加时间戳。
 *
 * <p>安装输出与每次启动的自检结果都进同一个文件，排查环境问题只看这一处。
 */
final class TermuxLog {

    private TermuxLog() {}

    /** 运行环境相关的日志统一进 data/termux.log（安装输出 + 每次启动的自检结果）。 */
    static void appendTermuxLog(File dataRoot, String line) {
        try (FileOutputStream out = new FileOutputStream(new File(dataRoot, "termux.log"), true)) {
            out.write((LogTimestamp.stamp(line) + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (IOException error) {
            Log.w(TermuxBootstrap.TAG, "termux: write termux.log failed", error);
        }
    }

    /**
     * 跑一个短生命周期子进程（命令自检 / second stage），输出逐行加时间戳追加进 termux.log。
     *
     * 为什么走 pipe 而不是 Redirect.appendTo：重定向写出的行拿不到时间戳，而这两段正好是
     * 排查环境准备失败时唯一要看的东西。返回退出码；超时 -1（已强杀）、启动失败 -2。
     */
    static int runStamped(ProcessBuilder builder, File dataRoot, long timeoutSeconds) {
        builder.redirectErrorStream(true);
        try {
            Process process = builder.start();
            Thread reader = new Thread(() -> {
                try (BufferedReader input = new BufferedReader(
                        new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                    for (String line; (line = input.readLine()) != null; ) {
                        appendTermuxLog(dataRoot, line);
                    }
                } catch (IOException ignored) {
                    // 进程被强杀时读流会抛；已经写出去的行保留，不再补写。
                }
            }, "termux-log-reader");
            reader.setDaemon(true);
            reader.start();
            if (!process.waitFor(timeoutSeconds, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                return -1;
            }
            reader.join(2000);
            return process.exitValue();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return -1;
        } catch (Throwable error) {
            appendTermuxLog(dataRoot, "termux: 子进程启动失败 " + error);
            return -2;
        }
    }
}

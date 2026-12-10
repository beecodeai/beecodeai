package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.io.ByteArrayOutputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * 数据库导出：停掉 PG 之后用 pg_dump 落一份 SQL，以及端口等待。
 */
final class BackupDump {

    private BackupDump() {}

    static void dumpDatabase(Context context, File dump) throws BackupJob.Failure, BackupJob.Cancelled {
        File root = RuntimeInstaller.runtimeDir(context);
        File dataRoot = new File(context.getFilesDir(), "data");
        // 纯 SQL（--inserts）而不是 -Fc：-Fc 的 COPY 恢复不回 PGlite；纯 SQL 既能回灌手机，
        // 也能用 psql 恢复到 PostgreSQL 17/18。命令写死在这里，不随用户/版本变化。
        List<String> command = Arrays.asList(
                new File(root, "usr/bin/pg_dump").getAbsolutePath(),
                "-Fp", "--inserts", "--clean", "--if-exists", "--no-owner", "--no-privileges",
                "-w", "-h", "127.0.0.1",
                "-p", String.valueOf(RuntimePorts.current().database),
                "-U", "postgres", "-d", "postgres");
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.directory(root);
        builder.environment().putAll(RuntimeEnvironment.build(root, dataRoot));
        Process process = null;
        try {
            process = builder.start();
            ByteArrayOutputStream stderr = new ByteArrayOutputStream();
            Process finalProcess = process;
            Thread err = new Thread(() -> BackupArchive.copy(finalProcess.getErrorStream(), stderr), "bee-backup-pg-err");
            err.setDaemon(true);
            err.start();
            try (InputStream input = process.getInputStream();
                 OutputStream output = new FileOutputStream(dump)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) >= 0) {
                    if (BackupJob.cancelRequested) throw new BackupJob.Cancelled();
                    output.write(buffer, 0, read);
                    BackupJob.processed += read;
                    BackupJob.notifyThrottled();
                }
            }
            if (!process.waitFor(10, TimeUnit.MINUTES)) {
                process.destroyForcibly();
                throw new BackupJob.Failure("BACKUP_PG_DUMP_FAILED", "数据库导出超时");
            }
            err.join(1000);
            if (process.exitValue() != 0) {
                String reason = stderr.toString("UTF-8").trim();
                Log.e(BackupJob.TAG, "pg_dump exit " + process.exitValue() + ": " + reason);
                throw new BackupJob.Failure("BACKUP_PG_DUMP_FAILED", "数据库导出失败");
            }
        } catch (IOException failure) {
            throw new BackupJob.Failure("BACKUP_PG_DUMP_FAILED", "数据库导出失败：" + BackupJob.shortMessage(failure));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new BackupJob.Failure("BACKUP_PG_DUMP_FAILED", "数据库导出中断");
        } finally {
            if (process != null && process.isAlive()) process.destroyForcibly();
        }
    }

    static void waitPortClosed(int port, long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (!portOpen(port)) return;
            try {
                Thread.sleep(200);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    static boolean portOpen(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 300);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }
}

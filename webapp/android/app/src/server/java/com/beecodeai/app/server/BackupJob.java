package com.beecodeai.app.server;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPOutputStream;

import javax.crypto.Cipher;
import javax.crypto.CipherOutputStream;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 主机版的一键加密导出。
 *
 * 卸载 App 会连数据目录一起删掉，这里把数据库、附件、会话、服务端密钥打成一份
 * OpenSSL 兼容的加密文件，落到手机的公共下载目录；恢复不在产品内（见 docs/android-app.md）。
 *
 * 跑在 ServerRuntimeService 的前台服务里：导出期间服务还在，只是 PG / Server / 接入器停掉，
 * 通知复用同一条前台通知。phase 持久化到本地偏好，进程被杀后据此区分「没写完」和「已写完」。
 */
final class BackupJob {
    private static final String TAG = "BeeBackup";
    private static final String PREFS = "backup-job";
    private static final String P_STATE = "state";
    private static final String P_PHASE = "phase";
    private static final String P_OUTPUT = "output";
    private static final String P_DISPLAY = "displayPath";
    private static final String P_ERROR = "error";
    private static final String P_LAST = "lastResult";

    private static final String STATE_IDLE = "idle";
    private static final String STATE_RUNNING = "running";
    private static final String STATE_DONE = "done";
    private static final String STATE_FAILED = "failed";
    private static final String STATE_CANCELLED = "cancelled";

    private static final String PHASE_STOPPING = "stopping";
    private static final String PHASE_DUMPING = "dumping";
    private static final String PHASE_WRITING = "writing";
    private static final String PHASE_RESTORING = "restoring";

    private static final String LAST_COMPLETED = "completed";
    private static final String LAST_SERVICE_DOWN = "saved_service_down";
    private static final String LAST_INTERRUPTED = "interrupted";

    private static final String[] SERVER_FILES = {
            "server-secret", "server-id", "bootstrap-code", "host-mode"
    };
    private static final long MIN_FREE_MARGIN = 32L * 1024 * 1024;
    private static final long PBKDF2_ITERATIONS = 200_000;

    interface Listener {
        void onBackup(JSONObject status, boolean terminal);
    }

    private static volatile Listener listener;
    private static volatile boolean running;
    private static volatile boolean cancelRequested;
    private static volatile String state = STATE_IDLE;
    private static volatile String phase;
    private static volatile long processed;
    private static volatile long total;
    private static volatile String displayPath;
    private static volatile String error;
    private static volatile String lastResult;
    private static volatile String output;
    private static volatile long lastNotifyAt;
    private static Thread worker;

    private BackupJob() {
    }

    static void setListener(Listener next) {
        listener = next;
    }

    /** 导出失败：code 走稳定错误码，message 直接给用户看。 */
    static final class Failure extends Exception {
        final String code;

        Failure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    static synchronized void start(Context context, String password) throws Failure {
        if (running) throw new Failure("BACKUP_RUNTIME_BUSY", "已经有一个导出在进行");
        if (password == null || password.length() < 8) {
            throw new Failure("BACKUP_PASSWORD_INVALID", "备份密码至少 8 位");
        }
        if (!ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)) {
            throw new Failure("BACKUP_RUNTIME_BUSY", "本机服务没有运行，无法导出");
        }
        Context app = context.getApplicationContext();
        reconcile(app);

        File dataRoot = new File(app.getFilesDir(), "data");
        File pgliteData = new File(dataRoot, "home/pglite");
        if (pgliteData.getUsableSpace() < dirSize(pgliteData) + MIN_FREE_MARGIN) {
            throw new Failure("BACKUP_NO_SPACE", "手机存储空间不足，无法导出");
        }

        running = true;
        cancelRequested = false;
        state = STATE_RUNNING;
        phase = PHASE_STOPPING;
        processed = 0;
        total = Math.max(1, estimateSize(dataRoot));
        displayPath = null;
        error = null;
        lastResult = null;
        persist(app);
        worker = new Thread(() -> run(app, password), "bee-backup");
        worker.start();
    }

    static void cancel() {
        if (!running) return;
        if (PHASE_RESTORING.equals(phase)) return;
        cancelRequested = true;
    }

    static JSONObject status(Context context) {
        reconcile(context);
        JSONObject result = new JSONObject();
        try {
            result.put("state", state);
            result.put("phase", phase == null ? JSONObject.NULL : phase);
            JSONObject progress = new JSONObject();
            progress.put("processed", Math.min(processed, total));
            progress.put("total", total);
            result.put("progress", progress);
            result.put("displayPath", displayPath == null ? JSONObject.NULL : displayPath);
            result.put("error", error == null ? JSONObject.NULL : error);
            result.put("lastResult", lastResult == null ? JSONObject.NULL : lastResult);
        } catch (Exception ignored) {
        }
        return result;
    }

    /**
     * 进程被杀后恢复判定：prefs 里还是 running 说明上次没走完。
     * 写文件之前断的删半成品并记 interrupted；写文件之后断的保留文件并记 saved_service_down。
     */
    static void reconcile(Context context) {
        if (running) return;
        SharedPreferences prefs = prefs(context);
        if (!STATE_RUNNING.equals(prefs.getString(P_STATE, STATE_IDLE))) {
            loadPersisted(prefs);
            return;
        }
        String storedPhase = prefs.getString(P_PHASE, "");
        String output = prefs.getString(P_OUTPUT, null);
        String storedDisplay = prefs.getString(P_DISPLAY, null);
        if (PHASE_RESTORING.equals(storedPhase)) {
            state = STATE_FAILED;
            error = "本机服务没有启动";
            lastResult = LAST_SERVICE_DOWN;
            displayPath = storedDisplay;
        } else {
            abortOutput(context, output);
            state = STATE_IDLE;
            phase = null;
            error = null;
            displayPath = null;
            lastResult = LAST_INTERRUPTED;
        }
        persistNow(context);
    }

    /** 系统重启前台服务（intent 为空）时调用：上次导出没结束就不要把服务器拉起来。 */
    static boolean onSystemRestart(Context context) {
        SharedPreferences prefs = prefs(context);
        if (!STATE_RUNNING.equals(prefs.getString(P_STATE, STATE_IDLE))) return false;
        reconcile(context);
        return true;
    }

    /** 服务起来后清掉中断/失败提示：用户已经按提示启动服务了。 */
    static void onServerRunning(Context context) {
        SharedPreferences prefs = prefs(context);
        if (prefs.getString(P_LAST, null) == null) return;
        prefs.edit().remove(P_LAST).putString(P_STATE, STATE_IDLE).apply();
        if (!running) {
            lastResult = null;
            state = STATE_IDLE;
            phase = null;
            error = null;
            displayPath = null;
        }
    }

    private static void run(Context context, String password) {
        File dataRoot = new File(context.getFilesDir(), "data");
        File tmp = new File(dataRoot, "tmp");
        tmp.mkdirs();
        String name = "backup-" + new SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(new Date()) + ".enc";
        File stage = new File(tmp, "backup-stage");
        File dump = new File(tmp, "postgres.sql");
        Target target = null;
        boolean written = false;
        try {
            updatePhase(context, PHASE_STOPPING);
            ServerRuntimeService.prepareForBackup();
            waitPortClosed(RuntimePorts.current().postgres, 15_000);

            updatePhase(context, PHASE_DUMPING);
            ServerRuntimeService.startDatabaseForBackup();
            dumpDatabase(context, dump);
            ServerRuntimeService.stopDatabaseForBackup();
            waitPortClosed(RuntimePorts.current().postgres, 15_000);

            buildStage(dataRoot, stage);
            updatePhase(context, PHASE_WRITING);
            long plainSize = archiveSize(dataRoot, stage, dump);
            checkDownloadSpace(plainSize);
            target = openTarget(context, name);
            output = target.stored();
            persist(context);
            total = Math.max(1, plainSize);
            // tar 会重新读一遍 dump；写入阶段从 0 计，避免把 dump 算两遍出现「已处理 > 总量」。
            processed = 0;
            writeEncryptedArchive(context, stage, password, target, dump);
            target.finish();
            written = true;
            displayPath = target.displayPath();
            persist(context);

            updatePhase(context, PHASE_RESTORING);
            boolean up = restoreServer(context);
            if (!up) {
                state = STATE_FAILED;
                error = "本机服务没有启动";
                lastResult = LAST_SERVICE_DOWN;
            } else {
                state = STATE_DONE;
                lastResult = LAST_COMPLETED;
                displayPath = target.displayPath();
            }
        } catch (Cancelled cancelled) {
            ServerRuntimeService.stopDatabaseForBackup();
            if (target != null) target.abort();
            output = null;
            state = STATE_CANCELLED;
            error = null;
            lastResult = null;
        } catch (Failure failure) {
            ServerRuntimeService.stopDatabaseForBackup();
            if (target != null) target.abort();
            output = null;
            state = STATE_FAILED;
            error = failure.getMessage();
            lastResult = null;
            restoreQuiet(context);
            written = false;
        } catch (Throwable failure) {
            Log.e(TAG, "backup failed", failure);
            ServerRuntimeService.stopDatabaseForBackup();
            if (target != null) target.abort();
            output = null;
            state = STATE_FAILED;
            error = "导出失败：" + shortMessage(failure);
            lastResult = null;
            restoreQuiet(context);
            written = false;
        } finally {
            deleteTree(stage);
            if (dump.exists()) dump.delete();
            running = false;
            cancelRequested = false;
            // 备份结束（成功/失败/取消）都恢复心跳看护；备份期间它是整体跳过的。
            ServerRuntimeService.endBackup();
            ServerRuntimeService.setBackupRestoring(false);
            if (state == STATE_CANCELLED) restoreQuiet(context);
            persistNow(context);
            finishNotification();
            notifyListener(true);
        }
    }

    private static void dumpDatabase(Context context, File dump) throws Failure, Cancelled {
        File root = RuntimeInstaller.runtimeDir(context);
        File dataRoot = new File(context.getFilesDir(), "data");
        // 纯 SQL（--inserts）而不是 -Fc：-Fc 的 COPY 恢复不回 PGlite；纯 SQL 既能回灌手机，
        // 也能用 psql 恢复到 PostgreSQL 17/18。命令写死在这里，不随用户/版本变化。
        List<String> command = Arrays.asList(
                new File(root, "usr/bin/pg_dump").getAbsolutePath(),
                "-Fp", "--inserts", "--clean", "--if-exists", "--no-owner", "--no-privileges",
                "-w", "-h", "127.0.0.1",
                "-p", String.valueOf(RuntimePorts.current().postgres),
                "-U", "postgres", "-d", "postgres");
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.directory(root);
        builder.environment().putAll(ServerRuntimeService.runtimeEnvironment(root, dataRoot));
        Process process = null;
        try {
            process = builder.start();
            ByteArrayOutputStream stderr = new ByteArrayOutputStream();
            Process finalProcess = process;
            Thread err = new Thread(() -> copy(finalProcess.getErrorStream(), stderr), "bee-backup-pg-err");
            err.setDaemon(true);
            err.start();
            try (InputStream input = process.getInputStream();
                 OutputStream output = new FileOutputStream(dump)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) >= 0) {
                    if (cancelRequested) throw new Cancelled();
                    output.write(buffer, 0, read);
                    processed += read;
                    notifyThrottled();
                }
            }
            if (!process.waitFor(10, TimeUnit.MINUTES)) {
                process.destroyForcibly();
                throw new Failure("BACKUP_PG_DUMP_FAILED", "数据库导出超时");
            }
            err.join(1000);
            if (process.exitValue() != 0) {
                String reason = stderr.toString("UTF-8").trim();
                Log.e(TAG, "pg_dump exit " + process.exitValue() + ": " + reason);
                throw new Failure("BACKUP_PG_DUMP_FAILED", "数据库导出失败");
            }
        } catch (IOException failure) {
            throw new Failure("BACKUP_PG_DUMP_FAILED", "数据库导出失败：" + shortMessage(failure));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new Failure("BACKUP_PG_DUMP_FAILED", "数据库导出中断");
        } finally {
            if (process != null && process.isAlive()) process.destroyForcibly();
        }
    }

    /**
     * 暂存目录只放清单和改过名字的服务端密钥（archive 里要在 server/ 下）。
     * 附件、会话库这些大目录不复制：tar 用多个 -C 直接从数据目录读，避免备份临时多占一份空间。
     */
    private static void buildStage(File dataRoot, File stage) throws Failure {
        deleteTree(stage);
        if (!stage.mkdirs()) throw new Failure("BACKUP_IO_FAILED", "无法创建临时目录");
        try {
            JSONObject manifest = new JSONObject();
            manifest.put("schema", 1);
            manifest.put("createdAt", new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssZ", Locale.US).format(new Date()));
            manifest.put("buildId", com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID);
            manifest.put("deployment", com.beecodeai.app.BuildConfig.DEPLOYMENT);
            manifest.put("pgVersion", readText(new File(dataRoot, "home/pglite/PG_VERSION")).trim());
            List<String> scope = new ArrayList<>(Arrays.asList(
                    "manifest.json", "postgres.sql", "attachments", "daemon", "server", "home/.ssh"));
            manifest.put("scope", new org.json.JSONArray(scope));
            Files.write(new File(stage, "manifest.json").toPath(),
                    manifest.toString().getBytes(StandardCharsets.UTF_8));

            File server = new File(stage, "server");
            if (!server.mkdirs() && !server.isDirectory()) throw new IOException("server dir");
            for (String name : SERVER_FILES) {
                File source = new File(dataRoot, name);
                if (!source.isFile()) continue;
                Files.copy(source.toPath(), new File(server, name).toPath(),
                        StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception failure) {
            Log.e(TAG, "build stage failed", failure);
            throw new Failure("BACKUP_IO_FAILED", "打包备份内容失败：" + shortMessage(failure));
        }
    }

    private static void writeEncryptedArchive(Context context, File stage, String password, Target target,
                                              File dump)
            throws Failure, Cancelled {
        File root = RuntimeInstaller.runtimeDir(context);
        File dataRoot = new File(context.getFilesDir(), "data");
        List<String> command = new ArrayList<>(Arrays.asList(
                new File(root, "usr/bin/tar").getAbsolutePath(), "-cf", "-",
                "-C", stage.getPath(), "manifest.json", "server"));
        command.add("-C");
        command.add(dataRoot.getAbsolutePath());
        if (new File(dataRoot, "attachments").isDirectory()) command.add("attachments");
        File daemon = new File(dataRoot, "daemon");
        for (String name : new String[]{"beecodeai-dev.db", "beecodeai-dev.db-wal",
                "beecodeai-dev.db-shm", "daemon-config.json", "session-stores"}) {
            if (new File(daemon, name).exists()) command.add("daemon/" + name);
        }
        if (new File(dataRoot, "home/.ssh").isDirectory()) command.add("home/.ssh");
        command.add("-C");
        command.add(dump.getParentFile().getAbsolutePath());
        command.add(dump.getName());
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.directory(root);
        builder.environment().putAll(ServerRuntimeService.runtimeEnvironment(root, dataRoot));
        Process tar = null;
        try {
            tar = builder.start();
            ByteArrayOutputStream stderr = new ByteArrayOutputStream();
            Process finalTar = tar;
            Thread err = new Thread(() -> copy(finalTar.getErrorStream(), stderr), "bee-backup-tar-err");
            err.setDaemon(true);
            err.start();
            try (InputStream input = tar.getInputStream();
                 OutputStream raw = target.open();
                 OutputStream encrypted = openEncrypted(raw, password);
                 GZIPOutputStream gzip = new GZIPOutputStream(encrypted, 64 * 1024)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) >= 0) {
                    if (cancelRequested) throw new Cancelled();
                    gzip.write(buffer, 0, read);
                    processed += read;
                    notifyThrottled();
                }
            }
            if (!tar.waitFor(10, TimeUnit.MINUTES)) {
                tar.destroyForcibly();
                throw new Failure("BACKUP_IO_FAILED", "写入备份文件超时");
            }
            if (tar.exitValue() != 0) {
                String reason = stderr.toString("UTF-8").trim();
                Log.e(TAG, "tar exit " + tar.exitValue() + ": " + reason);
                throw new Failure("BACKUP_IO_FAILED", "打包备份内容失败");
            }
        } catch (IOException failure) {
            throw new Failure("BACKUP_IO_FAILED", "写入备份文件失败：" + shortMessage(failure));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new Failure("BACKUP_IO_FAILED", "写入备份文件中断");
        } finally {
            if (tar != null && tar.isAlive()) tar.destroyForcibly();
        }
    }

    /** OpenSSL enc 兼容：Salted__ + 8 字节 salt + AES-256-CBC 密文。 */
    private static OutputStream openEncrypted(OutputStream raw, String password) throws IOException {
        try {
            byte[] salt = new byte[8];
            new SecureRandom().nextBytes(salt);
            SecretKeyFactory factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
            PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, (int) PBKDF2_ITERATIONS, 48 * 8);
            byte[] keyAndIv = factory.generateSecret(spec).getEncoded();
            SecretKeySpec key = new SecretKeySpec(Arrays.copyOfRange(keyAndIv, 0, 32), "AES");
            IvParameterSpec iv = new IvParameterSpec(Arrays.copyOfRange(keyAndIv, 32, 48));
            Cipher cipher = Cipher.getInstance("AES/CBC/PKCS5Padding");
            cipher.init(Cipher.ENCRYPT_MODE, key, iv);
            raw.write("Salted__".getBytes(StandardCharsets.US_ASCII));
            raw.write(salt);
            return new CipherOutputStream(raw, cipher);
        } catch (Exception failure) {
            throw new IOException("加密初始化失败", failure);
        }
    }

    private static boolean restoreServer(Context context) {
        ServerRuntimeService.start(context);
        long deadline = System.currentTimeMillis() + 180_000;
        while (System.currentTimeMillis() < deadline) {
            String current = ServerRuntimeService.state;
            if (ServerRuntimeService.STATE_RUNNING.equals(current)) return true;
            if (ServerRuntimeService.STATE_FAILED.equals(current)) return false;
            if (cancelRequested) return false;
            try {
                Thread.sleep(500);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
        return false;
    }

    private static void restoreQuiet(Context context) {
        try {
            if (!ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)
                    && !ServerRuntimeService.STATE_INSTALLING.equals(ServerRuntimeService.state)) {
                ServerRuntimeService.start(context);
            }
        } catch (Throwable failure) {
            Log.w(TAG, "restore after backup failed", failure);
        }
    }

    private static void finishNotification() {
        // 直接用文字刷新，不走 refreshNotification：导出收尾时服务可能刚好在 running/installing
        // 之间切换，靠状态分支容易把导出文案留在通知栏里。
        String normal = ServerRuntimeService.normalNotificationText();
        Log.i(TAG, "finish notification: server=" + ServerRuntimeService.state + ", normal=" + normal);
        if (normal != null) {
            ServerRuntimeService.setBackupNotification(normal);
            return;
        }
        if (lastResult != null && LAST_SERVICE_DOWN.equals(lastResult)) {
            ServerRuntimeService.setBackupNotification("备份已保存，服务未启动");
        } else if (STATE_DONE.equals(state)) {
            ServerRuntimeService.setBackupNotification("备份已保存");
        } else if (STATE_CANCELLED.equals(state)) {
            ServerRuntimeService.setBackupNotification("已取消导出");
        } else if (STATE_FAILED.equals(state)) {
            ServerRuntimeService.setBackupNotification("导出失败");
        }
    }

    private static void updatePhase(Context context, String next) {
        phase = next;
        persist(context);
        String text = "正在导出备份 · 停止服务";
        if (PHASE_DUMPING.equals(next)) text = "正在导出备份 · 打包数据";
        if (PHASE_WRITING.equals(next)) text = "正在导出备份 · 写入文件";
        if (PHASE_RESTORING.equals(next)) {
            ServerRuntimeService.setBackupRestoring(true);
            text = "正在导出备份 · 恢复服务";
        }
        ServerRuntimeService.setBackupNotification(text);
        notifyListener(false);
    }

    private static void notifyThrottled() {
        long now = System.currentTimeMillis();
        if (now - lastNotifyAt < 500) return;
        lastNotifyAt = now;
        notifyListener(false);
    }

    private static void notifyListener(boolean terminal) {
        Listener current = listener;
        if (current == null) return;
        try {
            current.onBackup(statusOnly(), terminal);
        } catch (Throwable failure) {
            Log.w(TAG, "backup listener failed", failure);
        }
    }

    private static JSONObject statusOnly() {
        JSONObject result = new JSONObject();
        try {
            result.put("state", state);
            result.put("phase", phase == null ? JSONObject.NULL : phase);
            JSONObject progress = new JSONObject();
            progress.put("processed", Math.min(processed, total));
            progress.put("total", total);
            result.put("progress", progress);
            result.put("displayPath", displayPath == null ? JSONObject.NULL : displayPath);
            result.put("error", error == null ? JSONObject.NULL : error);
            result.put("lastResult", lastResult == null ? JSONObject.NULL : lastResult);
        } catch (Exception ignored) {
        }
        return result;
    }

    private static void persist(Context context) {
        prefs(context).edit()
                .putString(P_STATE, state)
                .putString(P_PHASE, phase == null ? "" : phase)
                .putString(P_DISPLAY, displayPath == null ? "" : displayPath)
                .putString(P_ERROR, error == null ? "" : error)
                .putString(P_LAST, lastResult == null ? "" : lastResult)
                .putString(P_OUTPUT, output == null ? "" : output)
                .apply();
    }

    private static void persistNow(Context context) {
        prefs(context).edit()
                .putString(P_STATE, state)
                .putString(P_PHASE, phase == null ? "" : phase)
                .putString(P_DISPLAY, displayPath == null ? "" : displayPath)
                .putString(P_ERROR, error == null ? "" : error)
                .putString(P_LAST, lastResult == null ? "" : lastResult)
                .putString(P_OUTPUT, output == null ? "" : output)
                .commit();
    }

    private static void loadPersisted(SharedPreferences prefs) {
        String stored = prefs.getString(P_STATE, STATE_IDLE);
        if (STATE_RUNNING.equals(stored)) return;
        state = stored;
        phase = emptyToNull(prefs.getString(P_PHASE, ""));
        displayPath = emptyToNull(prefs.getString(P_DISPLAY, ""));
        error = emptyToNull(prefs.getString(P_ERROR, ""));
        lastResult = emptyToNull(prefs.getString(P_LAST, ""));
    }

    private static String emptyToNull(String value) {
        return value == null || value.isEmpty() ? null : value;
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static long estimateSize(File dataRoot) {
        // 备份产物是 pg_dump 的纯 SQL，体积与库内数据相关，不由 PGlite 目录大小决定；
        // 保留数据目录作为量级基准（与原实现一致）。
        long size = dirSize(new File(dataRoot, "home/pglite"))
                + dirSize(new File(dataRoot, "attachments"))
                + dirSize(new File(dataRoot, "daemon/session-stores"))
                + dirSize(new File(dataRoot, "home/.ssh"));
        for (String name : SERVER_FILES) {
            size += new File(dataRoot, name).length();
        }
        return size;
    }

    private static long dirSize(File file) {
        if (file == null || !file.exists()) return 0;
        if (file.isFile()) return file.length();
        File[] children = file.listFiles();
        if (children == null) return 0;
        long sum = 0;
        for (File child : children) sum += dirSize(child);
        return sum;
    }

    private static void checkDownloadSpace(long plainSize) throws Failure {
        File downloads = new File(Environment.getExternalStorageDirectory(), Environment.DIRECTORY_DOWNLOADS);
        long free = downloads.getUsableSpace();
        long needed = plainSize + MIN_FREE_MARGIN;
        if (free > 0 && free < needed) {
            throw new Failure("BACKUP_NO_SPACE", "手机存储空间不足，无法保存备份");
        }
    }

    private static void waitPortClosed(int port, long timeoutMs) {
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

    private static boolean portOpen(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 300);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static Target openTarget(Context context, String name) throws Failure {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                return new MediaStoreTarget(context, name);
            }
            return new FileTarget(context, name);
        } catch (Exception failure) {
            throw new Failure("BACKUP_IO_FAILED", "无法创建备份文件：" + shortMessage(failure));
        }
    }

    /** 备份明文总量：tar 会读到的所有文件长度，用来估空间和进度。 */
    private static long archiveSize(File dataRoot, File stage, File dump) {
        long size = dump.length() + dirSize(stage);
        size += dirSize(new File(dataRoot, "attachments"));
        File daemon = new File(dataRoot, "daemon");
        for (String name : new String[]{"beecodeai-dev.db", "beecodeai-dev.db-wal",
                "beecodeai-dev.db-shm", "daemon-config.json"}) {
            size += new File(daemon, name).length();
        }
        size += dirSize(new File(daemon, "session-stores"));
        size += dirSize(new File(dataRoot, "home/.ssh"));
        return size;
    }

    private static void abortOutput(Context context, String output) {
        if (output == null || output.isEmpty()) return;
        try {
            if (output.startsWith("content://")) {
                context.getContentResolver().delete(Uri.parse(output), null, null);
            } else {
                File file = new File(output);
                if (file.exists()) file.delete();
            }
        } catch (Exception failure) {
            Log.w(TAG, "delete partial backup failed", failure);
        }
    }




    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteTree(child);
            }
        }
        if (!file.delete()) Log.w(TAG, "delete failed: " + file);
    }

    private static String readText(File file) {
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[(int) Math.max(1, Math.min(file.length(), 1024))];
            int read = input.read(buffer);
            return read <= 0 ? "" : new String(buffer, 0, read, StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static void copy(InputStream input, OutputStream output) {
        byte[] buffer = new byte[8192];
        try {
            int read;
            while ((read = input.read(buffer)) >= 0) output.write(buffer, 0, read);
        } catch (Exception ignored) {
        }
    }

    private static String shortMessage(Throwable failure) {
        String message = failure.getMessage();
        return message == null || message.isEmpty() ? failure.getClass().getSimpleName() : message;
    }

    private static final class Cancelled extends Exception {
    }

    private interface Target {
        OutputStream open() throws IOException;

        void finish() throws IOException;

        void abort();

        String displayPath();

        String stored();
    }

    private static final class FileTarget implements Target {
        private final Context context;
        private final File file;
        private OutputStream stream;

        FileTarget(Context context, String name) throws IOException {
            this.context = context;
            File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "BeecodeAI");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建下载目录");
            File candidate = new File(dir, name);
            int suffix = 1;
            while (candidate.exists()) {
                candidate = new File(dir, name.replace(".enc", " (" + suffix + ").enc"));
                suffix++;
            }
            file = candidate;
        }

        @Override
        public OutputStream open() throws IOException {
            stream = new FileOutputStream(file);
            return stream;
        }

        @Override
        public void finish() throws IOException {
            closeQuietly(stream);
            MediaScannerConnection.scanFile(context, new String[]{file.getAbsolutePath()},
                    new String[]{"application/octet-stream"}, null);
        }

        @Override
        public void abort() {
            closeQuietly(stream);
            if (file.exists()) file.delete();
        }

        @Override
        public String displayPath() {
            return "下载/BeecodeAI/" + file.getName();
        }

        @Override
        public String stored() {
            return file.getAbsolutePath();
        }
    }

    private static final class MediaStoreTarget implements Target {
        private final Context context;
        private final Uri uri;
        private OutputStream stream;
        private String actualName;
        private final String name;

        MediaStoreTarget(Context context, String name) throws IOException {
            this.context = context;
            this.name = name;
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, name);
            values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
            values.put(MediaStore.Downloads.RELATIVE_PATH,
                    Environment.DIRECTORY_DOWNLOADS + "/BeecodeAI");
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            uri = context.getContentResolver().insert(collection, values);
            if (uri == null) throw new IOException("无法创建下载条目");
            actualName = name;
        }

        @Override
        public OutputStream open() throws IOException {
            stream = context.getContentResolver().openOutputStream(uri);
            if (stream == null) throw new IOException("无法写入下载目录");
            return stream;
        }

        @Override
        public void finish() throws IOException {
            closeQuietly(stream);
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            context.getContentResolver().update(uri, done, null, null);
            try (Cursor cursor = context.getContentResolver().query(uri,
                    new String[]{MediaStore.Downloads.DISPLAY_NAME}, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    String queried = cursor.getString(0);
                    if (queried != null && !queried.isEmpty()) actualName = queried;
                }
            }
        }

        @Override
        public void abort() {
            closeQuietly(stream);
            try {
                context.getContentResolver().delete(uri, null, null);
            } catch (Exception ignored) {
            }
        }

        @Override
        public String displayPath() {
            return "下载/BeecodeAI/" + actualName;
        }

        @Override
        public String stored() {
            return uri.toString();
        }
    }

    private static void closeQuietly(OutputStream stream) {
        if (stream == null) return;
        try {
            stream.close();
        } catch (Exception ignored) {
        }
    }
}

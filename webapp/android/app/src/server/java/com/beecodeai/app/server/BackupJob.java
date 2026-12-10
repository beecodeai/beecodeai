package com.beecodeai.app.server;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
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
 * 跑在监护人进程里：导出期间服务还在，只是 PG / Server / 接入器停掉，
 * 通知复用同一条前台通知。导出状态只在内存里：进程死了这次导出就结束，不落盘。
 */
final class BackupJob {
    private static final String TAG = "BeeBackup";
    /** 上一版把导出状态写在偏好里，已废弃；进程启动时清掉，避免后来的人误读。 */
    private static final String LEGACY_PREFS = "backup-job";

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
    /** 文件是否已写完：写完就不能再取消（界面文案「写入完成后不可取消」）。 */
    private static volatile boolean written;
    private static volatile long lastNotifyAt;
    private static Thread worker;

    private BackupJob() {
    }

    static boolean isRunning() {
        return running;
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
        if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())) {
            throw new Failure("BACKUP_RUNTIME_BUSY", "本机服务没有运行，无法导出");
        }
        Context app = context.getApplicationContext();

        File dataRoot = new File(app.getFilesDir(), "data");
        File pgliteData = new File(dataRoot, "home/pglite");
        if (pgliteData.getUsableSpace() < dirSize(pgliteData) + MIN_FREE_MARGIN) {
            throw new Failure("BACKUP_NO_SPACE", "手机存储空间不足，无法导出");
        }

        running = true;
        cancelRequested = false;
        written = false;
        state = STATE_RUNNING;
        phase = PHASE_STOPPING;
        processed = 0;
        total = Math.max(1, estimateSize(dataRoot));
        displayPath = null;
        error = null;
        lastResult = null;
        worker = new Thread(() -> run(app, password), "bee-backup");
        worker.start();
    }

    /**
     * 请求取消：只在文件还没写完时有效。
     *
     * @return true 表示取消已受理；false 表示没有导出在跑，或者文件已经写完（写完再取消会删掉一份完整备份）
     */
    static boolean cancel() {
        if (!running || written) return false;
        cancelRequested = true;
        return true;
    }

    static JSONObject status() {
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

    /** 服务起来后清掉「备份已保存、服务未启动」的提示：用户已经按提示启动服务了。 */
    static void onServerRunning() {
        // 导出自己恢复服务时也会走到这里：终态由导出写，不能在这里改。
        if (running) return;
        // 只清这一条提示对应的终态。完成 / 取消 / 普通失败的结果保持不动，否则同一个动作的
        // 终态会取决于「服务先 ready 还是导出线程先收尾」，验收读数跟着变。
        if (!LAST_SERVICE_DOWN.equals(lastResult)) return;
        lastResult = null;
        state = STATE_IDLE;
        phase = null;
        error = null;
        displayPath = null;
    }

    /**
     * 清理上次导出被打断留下的残骸：导出独占的临时目录、没写完的输出、已废弃的状态偏好。
     *
     * <p>只在 {@code :supervisor} 进程启动时调用：此时不可能有导出在跑，且方法同步执行完才让
     * 命令通道就绪，所以不存在「清理删到正在写的文件」的窗口。不要挪到服务运行回调里——
     * 导出自己恢复服务时也会走到那里。
     */
    static void cleanupResidue(Context context) {
        deleteTree(new File(new File(context.getFilesDir(), "data"), "tmp/backup"));
        context.deleteSharedPreferences(LEGACY_PREFS);
        deleteUnfinishedDownloads(context);
    }

    /**
     * 删掉没写完的备份。
     *
     * <p>10+ 走 MediaStore 的 pending 条目：{@code media} 默认不返回 pending 行，必须显式
     * {@code setIncludePending}（API 29–32）或 {@code QUERY_ARG_MATCH_PENDING}（30+），
     * 否则查询恒为 0 条、清理静默失效。8/9 直接落盘，按 {@code .part} 名字删。
     */
    private static void deleteUnfinishedDownloads(Context context) {
        int deleted = 0;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // 限定本应用：API 29–32 声明了 READ_EXTERNAL_STORAGE，只按目录过滤会看到别的应用的条目。
            String selection = MediaStore.Downloads.RELATIVE_PATH + " LIKE ? AND "
                    + MediaStore.Downloads.IS_PENDING + "=1 AND "
                    + MediaStore.Downloads.OWNER_PACKAGE_NAME + "=?";
            String[] args = {
                    Environment.DIRECTORY_DOWNLOADS + "/BeecodeAI%",
                    context.getPackageName()
            };
            Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            try (Cursor cursor = queryIncludingPending(context, collection, selection, args)) {
                if (cursor == null) return;
                while (cursor.moveToNext()) {
                    Uri entry = ContentUris.withAppendedId(collection, cursor.getLong(0));
                    deleted += context.getContentResolver().delete(entry, null, null);
                }
            } catch (Exception error) {
                // 清理是尽力而为：provider 异常时下次启动还会再试，不影响主流程。
                Log.w(TAG, "clear unfinished backup entries failed", error);
            }
        } else {
            File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "BeecodeAI");
            deleted = BackupFiles.deleteParts(dir);
        }
        // 被杀时可能没走到这里，这行日志用来确认清理真的跑过（删 0 条也算跑过）。
        Log.i(TAG, "unfinished backups deleted=" + deleted);
    }

    /**
     * 查 Downloads，并且**带上 pending 条目**。
     *
     * <p>media 默认把 pending 行滤掉：API 30+ 要 {@code QUERY_ARG_MATCH_PENDING=MATCH_INCLUDE}，
     * API 29 要 {@code MediaStore.setIncludePending}。少了这一步，清理会恒删 0 条且静默失效。
     */
    private static Cursor queryIncludingPending(Context context, Uri collection, String selection,
                                                String[] args) {
        String[] projection = {MediaStore.Downloads._ID};
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Bundle queryArgs = new Bundle();
            queryArgs.putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE);
            queryArgs.putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection);
            queryArgs.putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, args);
            return context.getContentResolver().query(collection, projection, queryArgs, null);
        }
        //noinspection deprecation
        return context.getContentResolver().query(
                MediaStore.setIncludePending(collection), projection, selection, args, null);
    }

    private static void run(Context context, String password) {
        File dataRoot = new File(context.getFilesDir(), "data");
        // 导出独占 tmp/backup：data/tmp 是 runtime 子进程的 TMPDIR，不能按名字删里面的文件。
        File tmp = new File(dataRoot, "tmp/backup");
        tmp.mkdirs();
        String name = "backup-" + new SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(new Date()) + ".enc";
        File stage = new File(tmp, "stage");
        File dump = new File(tmp, "postgres.sql");
        Target target = null;
        try {
            updatePhase(PHASE_STOPPING);
            BackupHost.prepareForBackup();
            waitPortClosed(RuntimePorts.current().database, 15_000);

            updatePhase(PHASE_DUMPING);
            BackupHost.startDatabaseForBackup();
            dumpDatabase(context, dump);
            BackupHost.stopDatabaseForBackup();
            waitPortClosed(RuntimePorts.current().database, 15_000);

            buildStage(dataRoot, stage);
            updatePhase(PHASE_WRITING);
            long plainSize = archiveSize(dataRoot, stage, dump);
            checkDownloadSpace(plainSize);
            target = openTarget(context, name);
            total = Math.max(1, plainSize);
            // tar 会重新读一遍 dump；写入阶段从 0 计，避免把 dump 算两遍出现「已处理 > 总量」。
            processed = 0;
            writeEncryptedArchive(context, stage, password, target, dump);
            target.finish();
            written = true;
            // 文件已写完：此前点的取消不再生效，接下来只剩恢复服务。
            cancelRequested = false;
            displayPath = target.displayPath();

            updatePhase(PHASE_RESTORING);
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
            BackupHost.stopDatabaseForBackup();
            abortUnlessWritten(target);
            state = STATE_CANCELLED;
            error = null;
            lastResult = null;
        } catch (Failure failure) {
            BackupHost.stopDatabaseForBackup();
            abortUnlessWritten(target);
            state = STATE_FAILED;
            error = failure.getMessage();
            lastResult = null;
            restoreQuiet(context);
        } catch (Throwable failure) {
            Log.e(TAG, "backup failed", failure);
            BackupHost.stopDatabaseForBackup();
            abortUnlessWritten(target);
            state = STATE_FAILED;
            error = "导出失败：" + shortMessage(failure);
            lastResult = null;
            restoreQuiet(context);
        } finally {
            deleteTree(tmp);
            running = false;
            cancelRequested = false;
            // 导出结束（完成 / 失败 / 取消）就没有当前阶段了。
            phase = null;
            // 备份结束（成功/失败/取消）都恢复心跳看护；备份期间它是整体跳过的。
            BackupHost.endBackup();
            BackupHost.setRestoring(false);
            if (state == STATE_CANCELLED) restoreQuiet(context);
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
        builder.environment().putAll(RuntimeEnvironment.build(root, dataRoot));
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
        BackupHost.startService(context);
        long deadline = System.currentTimeMillis() + 180_000;
        while (System.currentTimeMillis() < deadline) {
            String current = RuntimeState.serverState();
            if (RuntimeState.SERVER_RUNNING.equals(current)) return true;
            if (RuntimeState.SERVER_FAILED.equals(current)) return false;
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
            if (!RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())
                    && !RuntimeState.SERVER_INSTALLING.equals(RuntimeState.serverState())) {
                BackupHost.startService(context);
            }
        } catch (Throwable failure) {
            Log.w(TAG, "restore after backup failed", failure);
        }
    }

    private static void finishNotification() {
        // 直接用文字刷新，不走 refreshNotification：导出收尾时服务可能刚好在 running/installing
        // 之间切换，靠状态分支容易把导出文案留在通知栏里。
        String normal = BackupHost.normalNotificationText();
        Log.i(TAG, "finish notification: server=" + RuntimeState.serverState() + ", normal=" + normal);
        if (normal != null) {
            BackupHost.setNotification(normal);
            return;
        }
        if (lastResult != null && LAST_SERVICE_DOWN.equals(lastResult)) {
            BackupHost.setNotification("备份已保存，服务未启动");
        } else if (STATE_DONE.equals(state)) {
            BackupHost.setNotification("备份已保存");
        } else if (STATE_CANCELLED.equals(state)) {
            BackupHost.setNotification("已取消导出");
        } else if (STATE_FAILED.equals(state)) {
            BackupHost.setNotification("导出失败");
        }
    }

    private static void updatePhase(String next) {
        phase = next;
        String text = "正在导出备份 · 停止服务";
        if (PHASE_DUMPING.equals(next)) text = "正在导出备份 · 打包数据";
        if (PHASE_WRITING.equals(next)) text = "正在导出备份 · 写入文件";
        if (PHASE_RESTORING.equals(next)) {
            BackupHost.setRestoring(true);
            text = "正在导出备份 · 恢复服务";
        }
        BackupHost.setNotification(text);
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

    /** 文件已经写完就不能删：写完的归档是用户唯一的数据副本。 */
    private static void abortUnlessWritten(Target target) {
        if (target != null && !written) target.abort();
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
    }

    /** Android 8/9：直接写公共下载目录。写入期间带 .part，写完再改名，半个文件不会冒充备份。 */
    private static final class FileTarget implements Target {
        private final Context context;
        private final File dir;
        private final File part;
        private final String name;
        private File file;
        private OutputStream stream;

        FileTarget(Context context, String name) throws IOException {
            this.context = context;
            this.name = name;
            dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS), "BeecodeAI");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建下载目录");
            part = new File(dir, BackupFiles.uniqueName(dir, name) + BackupFiles.PART);
        }

        @Override
        public OutputStream open() throws IOException {
            stream = new FileOutputStream(part);
            return stream;
        }

        @Override
        public void finish() throws IOException {
            closeQuietly(stream);
            file = new File(dir, BackupFiles.commit(dir, part, name));
            MediaScannerConnection.scanFile(context, new String[]{file.getAbsolutePath()},
                    new String[]{"application/octet-stream"}, null);
        }

        @Override
        public void abort() {
            closeQuietly(stream);
            if (part.exists()) part.delete();
        }

        @Override
        public String displayPath() {
            return "下载/BeecodeAI/" + (file == null ? part.getName() : file.getName());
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
            // 10+ 用 pending 条目：写入期间用户看不到，不靠 .part 名字。清理查询必须
            // include pending，否则读不到这一行、删除恒为 0 条。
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
    }

    private static void closeQuietly(OutputStream stream) {
        if (stream == null) return;
        try {
            stream.close();
        } catch (Exception ignored) {
        }
    }
}

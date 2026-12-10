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
    static final String TAG = "BeeBackup";
    /** 上一版把导出状态写在偏好里，已废弃；进程启动时清掉，避免后来的人误读。 */
    private static final String LEGACY_PREFS = "backup-job";

    static final String STATE_IDLE = "idle";
    static final String STATE_RUNNING = "running";
    static final String STATE_DONE = "done";
    static final String STATE_FAILED = "failed";
    static final String STATE_CANCELLED = "cancelled";

    static final String PHASE_STOPPING = "stopping";
    static final String PHASE_DUMPING = "dumping";
    static final String PHASE_WRITING = "writing";
    static final String PHASE_RESTORING = "restoring";

    static final String LAST_COMPLETED = "completed";
    static final String LAST_SERVICE_DOWN = "saved_service_down";

    static final String[] SERVER_FILES = {
            "server-secret", "server-id", "bootstrap-code", "host-mode"
    };
    static final long MIN_FREE_MARGIN = 32L * 1024 * 1024;
    static final long PBKDF2_ITERATIONS = 200_000;

    interface Listener {
        void onBackup(JSONObject status, boolean terminal);
    }

    private static volatile Listener listener;
    static volatile boolean running;
    static volatile boolean cancelRequested;
    static volatile String state = STATE_IDLE;
    static volatile String phase;
    static volatile long processed;
    static volatile long total;
    static volatile String displayPath;
    static volatile String error;
    static volatile String lastResult;
    /** 文件是否已写完：写完就不能再取消（界面文案「写入完成后不可取消」）。 */
    static volatile boolean written;
    static volatile long lastNotifyAt;
    static Thread worker;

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
        if (pgliteData.getUsableSpace() < BackupSizing.dirSize(pgliteData) + MIN_FREE_MARGIN) {
            throw new Failure("BACKUP_NO_SPACE", "手机存储空间不足，无法导出");
        }

        running = true;
        cancelRequested = false;
        written = false;
        state = STATE_RUNNING;
        phase = PHASE_STOPPING;
        processed = 0;
        total = Math.max(1, BackupSizing.estimateSize(dataRoot));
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
        BackupOutput.deleteUnfinishedDownloads(context);
    }

    /**
     * 删掉没写完的备份。
     *
     * <p>10+ 走 MediaStore 的 pending 条目：{@code media} 默认不返回 pending 行，必须显式
     * {@code setIncludePending}（API 29–32）或 {@code QUERY_ARG_MATCH_PENDING}（30+），
     * 否则查询恒为 0 条、清理静默失效。8/9 直接落盘，按 {@code .part} 名字删。
     */


    private static void run(Context context, String password) {
        File dataRoot = new File(context.getFilesDir(), "data");
        // 导出独占 tmp/backup：data/tmp 是 runtime 子进程的 TMPDIR，不能按名字删里面的文件。
        File tmp = new File(dataRoot, "tmp/backup");
        tmp.mkdirs();
        String name = "backup-" + new SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(new Date()) + ".enc";
        File stage = new File(tmp, "stage");
        File dump = new File(tmp, "postgres.sql");
        BackupOutput.Target target = null;
        try {
            updatePhase(PHASE_STOPPING);
            BackupHost.prepareForBackup();
            BackupDump.waitPortClosed(RuntimePorts.current().database, 15_000);

            updatePhase(PHASE_DUMPING);
            BackupHost.startDatabaseForBackup();
            BackupDump.dumpDatabase(context, dump);
            BackupHost.stopDatabaseForBackup();
            BackupDump.waitPortClosed(RuntimePorts.current().database, 15_000);

            BackupArchive.buildStage(dataRoot, stage);
            updatePhase(PHASE_WRITING);
            long plainSize = BackupArchive.archiveSize(dataRoot, stage, dump);
            BackupSizing.checkDownloadSpace(plainSize);
            target = BackupOutput.openTarget(context, name);
            total = Math.max(1, plainSize);
            // tar 会重新读一遍 dump；写入阶段从 0 计，避免把 dump 算两遍出现「已处理 > 总量」。
            processed = 0;
            BackupArchive.writeEncryptedArchive(context, stage, password, target, dump);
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
            BackupOutput.abortUnlessWritten(target);
            state = STATE_CANCELLED;
            error = null;
            lastResult = null;
        } catch (Failure failure) {
            BackupHost.stopDatabaseForBackup();
            BackupOutput.abortUnlessWritten(target);
            state = STATE_FAILED;
            error = failure.getMessage();
            lastResult = null;
            restoreQuiet(context);
        } catch (Throwable failure) {
            Log.e(TAG, "backup failed", failure);
            BackupHost.stopDatabaseForBackup();
            BackupOutput.abortUnlessWritten(target);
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


    /**
     * 暂存目录只放清单和改过名字的服务端密钥（archive 里要在 server/ 下）。
     * 附件、会话库这些大目录不复制：tar 用多个 -C 直接从数据目录读，避免备份临时多占一份空间。
     */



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

    static void updatePhase(String next) {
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

    static void notifyThrottled() {
        long now = System.currentTimeMillis();
        if (now - lastNotifyAt < 500) return;
        lastNotifyAt = now;
        notifyListener(false);
    }

    static void notifyListener(boolean terminal) {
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







    /** 备份明文总量：tar 会读到的所有文件长度，用来估空间和进度。 */

    /** 文件已经写完就不能删：写完的归档是用户唯一的数据副本。 */

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteTree(child);
            }
        }
        if (!file.delete()) Log.w(TAG, "delete failed: " + file);
    }

    static String readText(File file) {
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[(int) Math.max(1, Math.min(file.length(), 1024))];
            int read = input.read(buffer);
            return read <= 0 ? "" : new String(buffer, 0, read, StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return "";
        }
    }


    static String shortMessage(Throwable failure) {
        String message = failure.getMessage();
        return message == null || message.isEmpty() ? failure.getClass().getSimpleName() : message;
    }

    static final class Cancelled extends Exception {
    }


    /** Android 8/9：直接写公共下载目录。写入期间带 .part，写完再改名，半个文件不会冒充备份。 */


}

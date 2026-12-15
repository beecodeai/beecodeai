package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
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
 * 备份归档：暂存清单、tar 打包、OpenSSL 兼容的 AES 加密、进度累加。
 *
 * <p>导出顺序与状态机仍在 BackupJob；本类只负责「把树打成一份加密文件」。
 */
final class BackupArchive {

    private BackupArchive() {}

    /**
     * 暂存目录只放清单和改过名字的服务端密钥（archive 里要在 server/ 下）。
     * 附件、会话库这些大目录不复制：tar 用多个 -C 直接从数据目录读，避免备份临时多占一份空间。
     */
    static void buildStage(File dataRoot, File stage) throws BackupJob.Failure {
        BackupJob.deleteTree(stage);
        if (!stage.mkdirs()) throw new BackupJob.Failure("BACKUP_IO_FAILED", "无法创建临时目录");
        try {
            JSONObject manifest = new JSONObject();
            manifest.put("schema", 1);
            manifest.put("createdAt", new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssZ", Locale.US).format(new Date()));
            manifest.put("buildId", com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID);
            manifest.put("deployment", com.beecodeai.app.BuildConfig.DEPLOYMENT);
            manifest.put("pgVersion", BackupJob.readText(new File(dataRoot, "home/pglite/PG_VERSION")).trim());
            List<String> scope = new ArrayList<>(Arrays.asList(
                    "manifest.json", "postgres.sql", "attachments", "daemon", "server", "home/.ssh"));
            manifest.put("scope", new org.json.JSONArray(scope));
            Files.write(new File(stage, "manifest.json").toPath(),
                    manifest.toString().getBytes(StandardCharsets.UTF_8));

            File server = new File(stage, "server");
            if (!server.mkdirs() && !server.isDirectory()) throw new IOException("server dir");
            for (String name : BackupJob.SERVER_FILES) {
                File source = new File(dataRoot, name);
                if (!source.isFile()) continue;
                Files.copy(source.toPath(), new File(server, name).toPath(),
                        StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception failure) {
            Log.e(BackupJob.TAG, "build stage failed", failure);
            throw new BackupJob.Failure("BACKUP_IO_FAILED", "打包备份内容失败：" + BackupJob.shortMessage(failure));
        }
    }

    static void writeEncryptedArchive(Context context, File stage, String password, BackupOutput.Target target,
                                              File dump)
            throws BackupJob.Failure, BackupJob.Cancelled {
        File root = RuntimeInstaller.runtimeDir(context);
        File dataRoot = new File(context.getFilesDir(), "data");
        List<String> command = new ArrayList<>(Arrays.asList(
                new File(root, "usr/bin/tar").getAbsolutePath(), "-cf", "-",
                "-C", stage.getPath(), "manifest.json", "server"));
        command.add("-C");
        command.add(dataRoot.getAbsolutePath());
        if (new File(dataRoot, "attachments").isDirectory()) command.add("attachments");
        File daemon = new File(dataRoot, "daemon");
        for (String name : daemonBackupNames()) {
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
                    if (BackupJob.cancelRequested) throw new BackupJob.Cancelled();
                    gzip.write(buffer, 0, read);
                    BackupJob.processed += read;
                    BackupJob.notifyThrottled();
                }
            }
            if (!tar.waitFor(10, TimeUnit.MINUTES)) {
                tar.destroyForcibly();
                throw new BackupJob.Failure("BACKUP_IO_FAILED", "写入备份文件超时");
            }
            if (tar.exitValue() != 0) {
                String reason = stderr.toString("UTF-8").trim();
                Log.e(BackupJob.TAG, "tar exit " + tar.exitValue() + ": " + reason);
                throw new BackupJob.Failure("BACKUP_IO_FAILED", "打包备份内容失败");
            }
        } catch (IOException failure) {
            throw new BackupJob.Failure("BACKUP_IO_FAILED", "写入备份文件失败：" + BackupJob.shortMessage(failure));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new BackupJob.Failure("BACKUP_IO_FAILED", "写入备份文件中断");
        } finally {
            if (tar != null && tar.isAlive()) tar.destroyForcibly();
        }
    }

    /** OpenSSL enc 兼容：Salted__ + 8 字节 salt + AES-256-CBC 密文。 */
    static OutputStream openEncrypted(OutputStream raw, String password) throws IOException {
        try {
            byte[] salt = new byte[8];
            new SecureRandom().nextBytes(salt);
            SecretKeyFactory factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
            PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, (int) BackupJob.PBKDF2_ITERATIONS, 48 * 8);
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

    /** 备份明文总量：tar 会读到的所有文件长度，用来估空间和进度。 */
    static long archiveSize(File dataRoot, File stage, File dump) {
        long size = dump.length() + BackupSizing.dirSize(stage);
        size += BackupSizing.dirSize(new File(dataRoot, "attachments"));
        File daemon = new File(dataRoot, "daemon");
        for (String name : daemonBackupNames()) {
            // 文件取长度、目录（session-stores）递归求和：导出与估算共用同一清单，每项只算一次。
            size += BackupSizing.dirSize(new File(daemon, name));
        }
        size += BackupSizing.dirSize(new File(dataRoot, "home/.ssh"));
        return size;
    }

    /**
     * 接入器备份清单：主库名跟随 APK 的部署代号（daemon 用 BEECODEAI_ENV 派生同一后缀）。
     * WAL/SHM 只在存在时被打包/计长，不要求停机后一定存在。
     */
    static String[] daemonBackupNames() {
        String db = "beecodeai-" + com.beecodeai.app.BuildConfig.DEPLOYMENT + ".db";
        return new String[]{db, db + "-wal", db + "-shm", "daemon-config.json", "session-stores"};
    }

    static void copy(InputStream input, OutputStream output) {
        byte[] buffer = new byte[8192];
        try {
            int read;
            while ((read = input.read(buffer)) >= 0) output.write(buffer, 0, read);
        } catch (Exception ignored) {
        }
    }
}

package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import com.beecodeai.app.BuildConfig;

import org.junit.Test;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;

/**
 * 接入器备份清单与容量估算：主库名必须跟随 APK 的部署代号，导出与估算必须用同一清单。
 *
 * 这是真机导出前能在 JVM 上锁住的部分：清单里出现写死的 dev 库名，或目录内容被重复/漏算，
 * 都会让备份包缺数据或进度估错。
 */
public class DaemonBackupNamesTest {
    @Test
    public void databaseNamesFollowApkDeployment() {
        String[] names = BackupArchive.daemonBackupNames();
        String db = "beecodeai-" + BuildConfig.DEPLOYMENT + ".db";

        assertEquals(db, names[0]);
        assertEquals(db + "-wal", names[1]);
        assertEquals(db + "-shm", names[2]);
        assertTrue(Arrays.asList(names).contains("daemon-config.json"));
        assertTrue(Arrays.asList(names).contains("session-stores"));
    }

    @Test
    public void archiveSizeCountsEachListedEntryOnce() throws Exception {
        File root = Files.createTempDirectory("backup-size-").toFile();
        File stage = new File(root, "tmp/stage");
        assertTrue(stage.mkdirs());
        write(new File(stage, "manifest.json"), "m");

        File daemon = new File(root, "daemon");
        assertTrue(daemon.mkdirs());
        String db = BackupArchive.daemonBackupNames()[0];
        write(new File(daemon, db), "db");

        File sessionDir = new File(daemon, "session-stores/1234");
        assertTrue(sessionDir.mkdirs());
        write(new File(sessionDir, "messages.sqlite"), "12345");

        File dump = new File(root, "server-db.dump");
        write(dump, "dump");

        // stage 里的 manifest + 主库 + session-stores 目录内的文件 + dump，各算一次。
        long expected = 1 + 2 + 5 + 4;
        assertEquals(expected, BackupArchive.archiveSize(root, stage, dump));
    }

    private static void write(File file, String content) throws Exception {
        Files.write(file.toPath(), content.getBytes(StandardCharsets.UTF_8));
    }
}

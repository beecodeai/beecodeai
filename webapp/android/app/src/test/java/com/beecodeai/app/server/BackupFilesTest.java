package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

/**
 * 备份落盘规则：同一分钟重名加 (n)、写完改名绝不覆盖、启动只清 .part。
 *
 * <p>这层逻辑用临时目录跑，不依赖 Android；API 26–28 的 .part 端到端没有设备可验，
 * 由这组用例兜住最容易出错的名字与覆盖判断。
 */
public class BackupFilesTest {
    private static File dir() throws IOException {
        File dir = File.createTempFile("backup-files", "");
        assertTrue(dir.delete());
        assertTrue(dir.mkdirs());
        return dir;
    }

    private static void touch(File file, String content) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(content.getBytes("UTF-8"));
        }
    }

    @Test
    public void keepsNameWhenNothingOccupied() throws IOException {
        File dir = dir();
        assertEquals("backup-20261209-1113.enc", BackupFiles.uniqueName(dir, "backup-20261209-1113.enc"));
    }

    @Test
    public void addsSuffixWhenDoneFileExists() throws IOException {
        File dir = dir();
        touch(new File(dir, "backup-20261209-1113.enc"), "old");
        assertEquals("backup-20261209-1113 (1).enc", BackupFiles.uniqueName(dir, "backup-20261209-1113.enc"));
    }

    @Test
    public void countsPartFileAsOccupied() throws IOException {
        File dir = dir();
        touch(new File(dir, "backup-20261209-1113.enc.part"), "writing");
        assertEquals("backup-20261209-1113 (1).enc", BackupFiles.uniqueName(dir, "backup-20261209-1113.enc"));
    }

    @Test
    public void commitNeverOverwritesExistingBackup() throws IOException {
        File dir = dir();
        File existing = new File(dir, "backup-20261209-1113.enc");
        touch(existing, "previous backup");
        File part = new File(dir, "backup-20261209-1113.enc.part");
        touch(part, "new backup");

        String name = BackupFiles.commit(dir, part, "backup-20261209-1113.enc");

        assertEquals("backup-20261209-1113 (1).enc", name);
        assertEquals("previous backup", read(existing));
        assertEquals("new backup", read(new File(dir, name)));
        assertFalse(part.exists());
    }

    @Test
    public void commitRenamesWhenTargetFree() throws IOException {
        File dir = dir();
        File part = BackupFiles.partOf(dir, "backup-20261209-1113.enc");
        touch(part, "archive");

        String name = BackupFiles.commit(dir, part, "backup-20261209-1113.enc");

        assertEquals("backup-20261209-1113.enc", name);
        assertEquals("archive", read(new File(dir, name)));
        assertFalse(part.exists());
    }

    @Test
    public void deletePartsOnlyRemovesHalfWrittenFiles() throws IOException {
        File dir = dir();
        touch(new File(dir, "backup-1.enc.part"), "half");
        touch(new File(dir, "backup-2.enc.part"), "half");
        File done = new File(dir, "backup-3.enc");
        touch(done, "complete");
        File other = new File(dir, "notes.txt");
        touch(other, "keep");

        assertEquals(2, BackupFiles.deleteParts(dir));

        assertFalse(new File(dir, "backup-1.enc.part").exists());
        assertFalse(new File(dir, "backup-2.enc.part").exists());
        assertTrue(done.exists());
        assertTrue(other.exists());
    }

    private static String read(File file) throws IOException {
        byte[] bytes = new byte[(int) file.length()];
        try (java.io.FileInputStream in = new java.io.FileInputStream(file)) {
            int read = in.read(bytes);
            return new String(bytes, 0, Math.max(0, read), "UTF-8");
        }
    }
}

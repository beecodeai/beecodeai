package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.apache.commons.compress.archivers.tar.TarArchiveOutputStream;
import org.apache.commons.compress.archivers.tar.TarConstants;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;

/**
 * 运行树整包（tar）落地语义：目录、可执行位、符号链接都来自条目本身。
 * 这些正是以前靠 manifest 旁路表达、并且已经丢过的那几类信息。
 */
public class RuntimeArchiveTest {

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private static void addDir(TarArchiveOutputStream out, String name) throws IOException {
        TarArchiveEntry entry = new TarArchiveEntry(name);
        entry.setMode(0755);
        out.putArchiveEntry(entry);
        out.closeArchiveEntry();
    }

    private static void addFile(TarArchiveOutputStream out, String name, String content, int mode)
            throws IOException {
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        TarArchiveEntry entry = new TarArchiveEntry(name);
        entry.setSize(bytes.length);
        entry.setMode(mode);
        out.putArchiveEntry(entry);
        out.write(bytes);
        out.closeArchiveEntry();
    }

    private static void addSymlink(TarArchiveOutputStream out, String name, String target) throws IOException {
        TarArchiveEntry entry = new TarArchiveEntry(name, TarConstants.LF_SYMLINK);
        entry.setLinkName(target);
        entry.setMode(0777);
        out.putArchiveEntry(entry);
        out.closeArchiveEntry();
    }

    private File fixture() throws IOException {
        File tar = folder.newFile("runtime.tar");
        try (TarArchiveOutputStream out = new TarArchiveOutputStream(new FileOutputStream(tar))) {
            addDir(out, "./usr/");
            addDir(out, "./usr/bin/");
            addFile(out, "./usr/bin/tool", "#!/bin/sh\n", 0755);
            addFile(out, "./usr/lib/data.txt", "data", 0644);
            addSymlink(out, "./usr/bin/tool-link", "tool");
            addDir(out, "./usr/share/empty/");
        }
        return tar;
    }

    @Test
    public void extractsDirectoriesLinksAndExecutableBits() throws Exception {
        File tar = fixture();
        File root = folder.newFolder();
        int count;
        try (TarArchiveInputStream in = new TarArchiveInputStream(new FileInputStream(tar))) {
            count = RuntimeInstaller.installArchive(in, root, null, null);
        }

        assertEquals(3, count);
        assertTrue(new File(root, "usr/share/empty").isDirectory());
        assertTrue(new File(root, "usr/bin/tool").canExecute());
        assertFalse(new File(root, "usr/lib/data.txt").canExecute());
        assertTrue(Files.isSymbolicLink(new File(root, "usr/bin/tool-link").toPath()));
        assertEquals("tool", Files.readSymbolicLink(new File(root, "usr/bin/tool-link").toPath()).toString());
        assertEquals("data", new String(
                Files.readAllBytes(new File(root, "usr/lib/data.txt").toPath()), StandardCharsets.UTF_8));
    }

    @Test
    public void reportsProgressPerFileAndLink() throws Exception {
        File tar = fixture();
        File root = folder.newFolder();
        int[] last = {-1};
        int[] calls = {0};
        try (TarArchiveInputStream in = new TarArchiveInputStream(new FileInputStream(tar))) {
            RuntimeInstaller.installArchive(in, root, done -> {
                last[0] = done;
                calls[0] += 1;
            }, null);
        }
        assertEquals(3, last[0]);
        assertEquals(3, calls[0]);
    }

    @Test
    public void cancellationAbortsBeforeNextEntry() throws Exception {
        File tar = fixture();
        File root = folder.newFolder();
        try (TarArchiveInputStream in = new TarArchiveInputStream(new FileInputStream(tar))) {
            assertThrows(RuntimeInstaller.CancelledException.class,
                    () -> RuntimeInstaller.installArchive(in, root, null, () -> true));
        }
    }

    @Test
    public void rejectsTruncatedArchive() throws Exception {
        File tar = fixture();
        byte[] bytes = Files.readAllBytes(tar.toPath());
        File truncated = folder.newFile("truncated.tar");
        Files.write(truncated.toPath(), Arrays.copyOf(bytes, bytes.length / 2));
        File root = folder.newFolder();
        // 归档被截断必须在落盘过程中就失败：不能装出一棵"看起来完整"的运行树。
        assertThrows(IOException.class, () -> {
            try (TarArchiveInputStream in = new TarArchiveInputStream(new FileInputStream(truncated))) {
                RuntimeInstaller.installArchive(in, root, null, null);
            }
        });
    }

    @Test
    public void rejectsAbsoluteAndParentTraversalPaths() throws Exception {
        assertThrows(IOException.class, () -> RuntimeInstaller.entryPath("/etc/passwd"));
        assertThrows(IOException.class, () -> RuntimeInstaller.entryPath("./usr/../../etc/passwd"));
        assertThrows(IOException.class, () -> RuntimeInstaller.entryPath("usr/../etc/passwd"));
        assertEquals("", RuntimeInstaller.entryPath("./"));
        assertEquals("usr/bin/tool", RuntimeInstaller.entryPath("./usr/bin/tool"));
    }
}

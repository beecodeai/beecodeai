package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.beecodeai.app.BuildConfig;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * 安装/升级判据：.installed 与当前 RUNTIME_BUILD_ID 相等且 node 存在才算已就绪。
 * 这个判据同时决定"要不要上报安装"，改坏会让每次启动都被算成安装。
 */
public class RuntimeInstallerTest {
    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private File runtime(boolean withNode) throws Exception {
        File root = folder.newFolder();
        if (withNode) {
            File bin = new File(root, "usr/bin");
            assertTrue(bin.mkdirs());
            assertTrue(new File(bin, "node").createNewFile());
        }
        return root;
    }

    private void marker(File root, String id) throws Exception {
        Files.write(new File(root, ".installed").toPath(),
                (id + "\n").getBytes(StandardCharsets.UTF_8));
    }

    @Test
    public void currentWhenMarkerMatchesAndNodeExists() throws Exception {
        File root = runtime(true);
        marker(root, BuildConfig.RUNTIME_BUILD_ID);
        assertTrue(RuntimeInstaller.isCurrent(root));
        assertEquals(BuildConfig.RUNTIME_BUILD_ID, RuntimeInstaller.installedBuildId(root));
    }

    @Test
    public void notCurrentWhenBuildDiffers() throws Exception {
        File root = runtime(true);
        marker(root, "20260101000000-000000000000");
        assertFalse(RuntimeInstaller.isCurrent(root));
        assertEquals("20260101000000-000000000000", RuntimeInstaller.installedBuildId(root));
    }

    @Test
    public void notCurrentWhenMarkerMissing() throws Exception {
        File root = runtime(true);
        assertFalse(RuntimeInstaller.isCurrent(root));
        assertNull(RuntimeInstaller.installedBuildId(root));
    }

    @Test
    public void notCurrentWhenNodeMissing() throws Exception {
        File root = runtime(false);
        marker(root, BuildConfig.RUNTIME_BUILD_ID);
        assertFalse(RuntimeInstaller.isCurrent(root));
    }

    @Test
    public void serverIdIsStable32LowerHex() throws Exception {
        File data = folder.newFolder();
        String first = InstallReporter.ensureServerId(data);
        assertTrue(first.matches("[0-9a-f]{32}"));
        assertEquals(first, InstallReporter.ensureServerId(data));
    }
}

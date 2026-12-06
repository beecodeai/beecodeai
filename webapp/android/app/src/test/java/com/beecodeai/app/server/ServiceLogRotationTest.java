package com.beecodeai.app.server;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

public class ServiceLogRotationTest {
    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    @Test
    public void trimKeepsNewestWindowAndLineBoundaries() throws Exception {
        File file = folder.newFile("server.log");
        writeLines(file, 300, 120);
        String lastLine = lastLine(file);

        ServiceLogRotation.trim(file, 4_000, 1_500);

        assertTrue(file.length() <= 1_500);
        String text = read(file);
        String[] lines = text.split("\n");
        assertTrue(lines[0].contains("===== 日志超过"));
        assertTrue(lines[1].matches("\\d+ .*"));
        assertTrue(text.trim().endsWith(lastLine.trim()));
    }

    @Test
    public void trimBelowLimitDoesNothing() throws Exception {
        File file = folder.newFile("small.log");
        writeLines(file, 20, 50);
        byte[] before = Files.readAllBytes(file.toPath());

        ServiceLogRotation.trim(file, 10_000, 4_000);

        assertArrayEquals(before, Files.readAllBytes(file.toPath()));
        assertFalse(read(file).contains("====="));
    }

    @Test
    public void trimMissingOrEmptyFileIsNoop() throws Exception {
        File missing = new File(folder.getRoot(), "missing.log");
        ServiceLogRotation.trim(missing, 1_000, 400);
        assertFalse(missing.exists());

        File empty = folder.newFile("empty.log");
        ServiceLogRotation.trim(empty, 1_000, 400);
        assertEquals(0, empty.length());
    }

    @Test
    public void trimKeepsUtf8LinesIntact() throws Exception {
        File file = folder.newFile("cn.log");
        char[] payload = new char[20];
        Arrays.fill(payload, '字');
        try (BufferedWriter writer = Files.newBufferedWriter(file.toPath(), StandardCharsets.UTF_8)) {
            for (int index = 0; index < 120; index++) {
                writer.write(index + " 中文日志 ");
                writer.write(payload);
                writer.write('\n');
            }
        }

        ServiceLogRotation.trim(file, 2_000, 800);

        String text = read(file);
        assertFalse(text.contains("\uFFFD"));
        String[] lines = text.split("\n");
        assertTrue(lines[0].contains("===== 日志超过"));
        assertTrue(lines[1].matches("\\d+ .*"));
    }

    @Test
    public void markerContainsOriginalSize() throws Exception {
        File file = folder.newFile("big.log");
        writeLines(file, 3_000, 1_000);

        ServiceLogRotation.trim(file, 1_000_000, 400_000);

        String marker = read(file).split("\n")[0];
        assertTrue(marker.matches(".*原 \\d+\\.\\d MB.*"));
    }

    @Test
    public void rotateAllIsolatesFileFailureAndKeepsOtherFilesRotating() throws Exception {
        File filesDir = folder.newFolder("files");
        File data = new File(filesDir, "data");
        assertTrue(data.mkdirs());
        File server = new File(data, "server.log");
        File backup = new File(data, "backup.log");
        writeLines(server, 11_000, 1_000);
        writeLines(backup, 5, 20);
        long backupLength = backup.length();

        RecordingLogger logger = new RecordingLogger();
        AtomicInteger serverTrims = new AtomicInteger();
        ServiceLogRotation.FileTrimmer trimmer = file -> {
            if (file.getName().equals("backup.log")) throw new IOException("backup boom");
            if (file.getName().equals("server.log")) serverTrims.incrementAndGet();
            ServiceLogRotation.trim(file, ServiceLogRotation.LIMIT_BYTES, ServiceLogRotation.KEEP_BYTES);
        };

        ServiceLogRotation.rotateAll(filesDir, logger, trimmer);

        assertTrue(server.length() <= ServiceLogRotation.KEEP_BYTES);
        assertTrue(read(server).contains("===== 日志超过"));
        assertEquals(backupLength, backup.length());
        assertTrue(logger.contains("backup.log"));

        ServiceLogRotation.rotateAll(filesDir, logger, trimmer);

        assertTrue(server.length() <= ServiceLogRotation.KEEP_BYTES);
        assertEquals(2, serverTrims.get());
    }

    @Test
    public void rotateAllKeepsTwoNewestAdbLogs() throws Exception {
        File filesDir = folder.newFolder("files-adb");
        File tmp = new File(new File(filesDir, "data"), "tmp");
        assertTrue(tmp.mkdirs());
        File oldest = new File(tmp, "adb.1.log");
        File middle = new File(tmp, "adb.2.log");
        File newest = new File(tmp, "adb.3.log");
        writeLines(oldest, 2, 10);
        writeLines(middle, 2, 10);
        writeLines(newest, 2, 10);
        assertTrue(oldest.setLastModified(1_000_000L));
        assertTrue(middle.setLastModified(2_000_000L));
        assertTrue(newest.setLastModified(3_000_000L));

        RecordingLogger logger = new RecordingLogger();
        AtomicInteger trims = new AtomicInteger();
        ServiceLogRotation.rotateAll(filesDir, logger,
                file -> trims.incrementAndGet());

        assertFalse(oldest.exists());
        assertTrue(middle.exists());
        assertTrue(newest.exists());
        assertEquals(2, trims.get());
    }

    @Test
    public void schedulerRunsRepeatedlyAndStops() throws Exception {
        AtomicInteger runs = new AtomicInteger();
        RecordingLogger logger = new RecordingLogger();
        Thread thread = new Thread(() -> ServiceLogRotation.runLoop(
                0, 20, runs::incrementAndGet, logger), "test-rotation");
        thread.setDaemon(true);
        thread.start();
        Thread.sleep(150);
        thread.interrupt();
        thread.join(2_000);

        assertTrue("expected at least 3 rounds, got " + runs.get(), runs.get() >= 3);
        int afterStop = runs.get();
        Thread.sleep(60);
        assertEquals(afterStop, runs.get());
    }

    @Test
    public void schedulerSurvivesTaskException() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        RecordingLogger logger = new RecordingLogger();
        Thread thread = new Thread(() -> ServiceLogRotation.runLoop(0, 20, () -> {
            if (calls.incrementAndGet() == 1) throw new IllegalStateException("boom");
        }, logger), "test-rotation-throw");
        thread.setDaemon(true);
        thread.start();
        Thread.sleep(150);
        thread.interrupt();
        thread.join(2_000);

        assertTrue("expected retry, got " + calls.get(), calls.get() >= 2);
        assertTrue(logger.contains("轮转任务异常"));
    }

    @Test
    public void schedulerContinuesAfterFileFailure() throws Exception {
        File filesDir = folder.newFolder("files-loop");
        File data = new File(filesDir, "data");
        assertTrue(data.mkdirs());
        File server = new File(data, "server.log");
        File backup = new File(data, "backup.log");
        writeLines(server, 11_000, 1_000);
        writeLines(backup, 5, 20);

        RecordingLogger logger = new RecordingLogger();
        AtomicInteger serverTrims = new AtomicInteger();
        ServiceLogRotation.FileTrimmer trimmer = file -> {
            if (file.getName().equals("backup.log")) throw new IOException("backup boom");
            if (file.getName().equals("server.log")) serverTrims.incrementAndGet();
            ServiceLogRotation.trim(file, ServiceLogRotation.LIMIT_BYTES, ServiceLogRotation.KEEP_BYTES);
        };
        Thread thread = new Thread(() -> ServiceLogRotation.runLoop(0, 20,
                () -> ServiceLogRotation.rotateAll(filesDir, logger, trimmer), logger),
                "test-rotation-failure");
        thread.setDaemon(true);
        thread.start();
        Thread.sleep(150);
        thread.interrupt();
        thread.join(2_000);

        assertTrue(server.length() <= ServiceLogRotation.KEEP_BYTES);
        assertTrue("expected repeated rounds, got " + serverTrims.get(), serverTrims.get() >= 2);
        assertTrue(logger.contains("backup.log"));
    }

    private static void writeLines(File file, int count, int payloadLength) throws IOException {
        char[] payload = new char[payloadLength];
        Arrays.fill(payload, 'x');
        try (BufferedWriter writer = Files.newBufferedWriter(file.toPath(), StandardCharsets.UTF_8)) {
            for (int index = 0; index < count; index++) {
                writer.write(Integer.toString(index));
                writer.write(' ');
                writer.write(payload);
                writer.write('\n');
            }
        }
    }

    private static String lastLine(File file) throws IOException {
        List<String> lines = Files.readAllLines(file.toPath(), StandardCharsets.UTF_8);
        return lines.get(lines.size() - 1);
    }

    private static String read(File file) throws IOException {
        return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
    }

    private static final class RecordingLogger implements ServiceLogRotation.Logger {
        private final List<String> messages = new ArrayList<>();

        @Override
        public void warn(String message, Throwable error) {
            messages.add(message + (error == null ? "" : ": " + error));
        }

        private boolean contains(String text) {
            for (String message : messages) {
                if (message.contains(text)) return true;
            }
            return false;
        }
    }
}

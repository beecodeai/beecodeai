package com.beecodeai.app.server;

import android.content.Context;
import android.util.Log;

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 启动自愈：只校验/恢复「启动必需集」——bun、meilisearch、PGlite（db/ 资产）、它们依赖的库（含 soname 链接）
 * 以及 server/daemon 的 JS 资产、server/drizzle 迁移。integrity.json 只是"要检查哪些文件"的策略表，不再是成员表：
 * 安装成员和条目元数据都由 runtime.tar.zst 自带，恢复时从同一个归档里按路径取件。
 *
 * 其余运行时包不在每次启动时校验：坏了走 APK 升级（全量重装运行时）或人工修复。
 * 校验戳持久化在 runtime/.integrity-stamp.json：文件 stat 没变就跳过哈希，变了才重算 sha256。
 */
final class RuntimeIntegrity {
    private static final String TAG = "BeeServerRuntime";
    private static final String INTEGRITY_ASSET = "runtime/integrity.json";
    private static final String STAMP_FILE = ".integrity-stamp.json";

    interface Logger {
        void log(String line);
    }

    private RuntimeIntegrity() {}

    static void ensureIntact(Context context, File root, Logger logger) throws IOException {
        try {
            ensureIntactInner(context, root, logger);
        } catch (JSONException error) {
            throw new IOException("integrity 清单格式非法：" + error, error);
        }
    }

    private static void ensureIntactInner(Context context, File root, Logger logger)
            throws IOException, JSONException {
        long started = System.currentTimeMillis();
        JSONObject integrity = readIntegrity(context);
        JSONObject stamp = readStamp(root);
        JSONObject nextStamp = new JSONObject();
        JSONArray files = integrity.optJSONArray("files");
        int hashed = 0;
        List<JSONObject> brokenFiles = new ArrayList<>();

        for (int index = 0; files != null && index < files.length(); index++) {
            JSONObject entry = files.getJSONObject(index);
            String path = entry.getString("path");
            File target = new File(root, path);
            long size = entry.getLong("size");
            long mtime = target.isFile() ? target.lastModified() : -1;
            JSONObject previous = stamp.optJSONObject(path);
            boolean trusted = mtime >= 0 && previous != null
                    && previous.optLong("size", -1) == size
                    && previous.optLong("mtime", -2) == mtime;
            boolean ok = trusted;
            if (!ok) {
                if (!target.isFile() || target.length() != size) {
                    ok = false;
                } else {
                    hashed++;
                    ok = entry.getString("sha256").equals(sha256(target));
                }
            }
            if (!ok) brokenFiles.add(entry);
        }

        JSONArray links = integrity.optJSONArray("links");
        Map<String, String> brokenLinks = new LinkedHashMap<>();
        for (int index = 0; links != null && index < links.length(); index++) {
            JSONObject entry = links.getJSONObject(index);
            String path = entry.getString("path");
            String expected = entry.getString("target");
            File target = new File(root, path);
            String actual = null;
            if (Files.isSymbolicLink(target.toPath())) {
                try {
                    actual = Files.readSymbolicLink(target.toPath()).toString();
                } catch (IOException ignored) {
                    actual = null;
                }
            }
            if (expected.equals(actual)) continue;
            brokenLinks.put(path, expected);
        }

        int restored = brokenFiles.size() + brokenLinks.size();
        if (restored > 0) {
            for (JSONObject entry : brokenFiles) logger.log("integrity: 恢复 " + entry.getString("path"));
            for (Map.Entry<String, String> entry : brokenLinks.entrySet()) {
                logger.log("integrity: 恢复链接 " + entry.getKey() + " -> " + entry.getValue());
            }
            restoreFromArchive(context, root, brokenFiles, brokenLinks);
            // 恢复后必须复核，不能"恢复了但没成功还继续启动"。
            for (JSONObject entry : brokenFiles) {
                String path = entry.getString("path");
                File target = new File(root, path);
                long size = entry.getLong("size");
                if (!target.isFile() || target.length() != size
                        || !entry.getString("sha256").equals(sha256(target))) {
                    throw new IOException("核心文件修复失败：" + path);
                }
            }
        }

        for (int index = 0; files != null && index < files.length(); index++) {
            JSONObject entry = files.getJSONObject(index);
            String path = entry.getString("path");
            File target = new File(root, path);
            JSONObject state = new JSONObject();
            state.put("size", target.length());
            state.put("mtime", target.lastModified());
            nextStamp.put(path, state);
        }

        writeStamp(root, nextStamp);
        logger.log("integrity: 必需集 " + (files == null ? 0 : files.length()) + " 个文件、"
                + (links == null ? 0 : links.length()) + " 个链接，哈希 " + hashed + " 个，恢复 " + restored
                + " 个，耗时 " + (System.currentTimeMillis() - started) + " ms");
    }

    private static JSONObject readIntegrity(Context context) throws IOException {
        try (InputStream in = context.getAssets().open(INTEGRITY_ASSET)) {
            byte[] buffer = new byte[8 * 1024];
            java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
            int count;
            while ((count = in.read(buffer)) > 0) output.write(buffer, 0, count);
            return new JSONObject(new String(output.toByteArray(), StandardCharsets.UTF_8));
        } catch (Exception error) {
            throw new IOException("缺少或无法解析 integrity 清单（" + INTEGRITY_ASSET + "）：" + error, error);
        }
    }

    /**
     * 从运行树整包里按路径恢复：一次遍历，命中就写回（文件带可执行位，链接重建）。
     * 只有检测到损坏时才走这里，正常启动不打开归档。
     */
    private static void restoreFromArchive(Context context, File root,
            List<JSONObject> fileEntries, Map<String, String> linkTargets) throws IOException, JSONException {
        Map<String, JSONObject> pendingFiles = new LinkedHashMap<>();
        for (JSONObject entry : fileEntries) pendingFiles.put(entry.getString("path"), entry);
        Map<String, String> pendingLinks = new HashMap<>(linkTargets);
        byte[] buffer = new byte[128 * 1024];
        try (TarArchiveInputStream archive = RuntimeInstaller.openRuntimeArchive(context.getAssets())) {
            while (!pendingFiles.isEmpty() || !pendingLinks.isEmpty()) {
                TarArchiveEntry entry = archive.getNextTarEntry();
                if (entry == null) break;
                String path = RuntimeInstaller.entryPath(entry.getName());
                if (path.isEmpty()) continue;
                if (pendingFiles.remove(path) != null) {
                    restoreFile(root, path, (entry.getMode() & 0111) != 0, archive, buffer);
                    continue;
                }
                String expected = pendingLinks.remove(path);
                if (expected != null) {
                    String target = entry.getLinkName();
                    if (!expected.equals(target)) {
                        throw new IOException("运行时归档里的链接与 integrity 不一致："
                                + path + " -> " + target + "（期望 " + expected + "）");
                    }
                    restoreLink(root, path, expected);
                }
            }
        }
        if (!pendingFiles.isEmpty()) {
            throw new IOException("运行时归档缺少文件：" + pendingFiles.keySet().iterator().next());
        }
        if (!pendingLinks.isEmpty()) {
            throw new IOException("运行时归档缺少链接：" + pendingLinks.keySet().iterator().next());
        }
    }

    private static void restoreFile(File root, String path, boolean executable, InputStream in, byte[] buffer)
            throws IOException {
        File target = new File(root, path);
        File parent = target.getParentFile();
        if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("无法创建目录：" + parent);
        }
        File temp = new File(parent, "." + target.getName() + ".restore-" + System.nanoTime());
        try {
            try (OutputStream out = new FileOutputStream(temp)) {
                int count;
                while ((count = in.read(buffer)) > 0) out.write(buffer, 0, count);
            }
            if (executable) temp.setExecutable(true, false);
            moveReplacing(temp.toPath(), target.toPath());
        } finally {
            if (temp.exists()) Files.deleteIfExists(temp.toPath());
        }
    }

    private static void restoreLink(File root, String path, String target) throws IOException {
        Path link = new File(root, path).toPath();
        Path parent = link.getParent();
        if (parent != null) Files.createDirectories(parent);
        Path temp = parent.resolve("." + link.getFileName() + ".link-" + System.nanoTime());
        Files.deleteIfExists(temp);
        Files.createSymbolicLink(temp, Paths.get(target));
        try {
            moveReplacing(temp, link);
        } finally {
            Files.deleteIfExists(temp);
        }
    }

    private static void moveReplacing(Path source, Path target) throws IOException {
        try {
            Files.move(source, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (Exception error) {
            Files.deleteIfExists(target);
            Files.move(source, target, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static JSONObject readStamp(File root) {
        File stamp = new File(root, STAMP_FILE);
        if (!stamp.isFile()) return new JSONObject();
        try (InputStream in = Files.newInputStream(stamp.toPath())) {
            byte[] buffer = new byte[8 * 1024];
            java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
            int count;
            while ((count = in.read(buffer)) > 0) output.write(buffer, 0, count);
            return new JSONObject(new String(output.toByteArray(), StandardCharsets.UTF_8));
        } catch (Exception error) {
            // 校验戳坏了就当作没校验过：重新哈希，比静默信任安全。
            Log.w(TAG, "integrity stamp unreadable, re-verify", error);
            return new JSONObject();
        }
    }

    private static void writeStamp(File root, JSONObject stamp) {
        File target = new File(root, STAMP_FILE);
        File temp = new File(root, STAMP_FILE + ".tmp-" + System.nanoTime());
        try {
            try (OutputStream out = new FileOutputStream(temp)) {
                out.write(stamp.toString().getBytes(StandardCharsets.UTF_8));
            }
            moveReplacing(temp.toPath(), target.toPath());
        } catch (Exception error) {
            Log.w(TAG, "cannot write integrity stamp", error);
            try {
                Files.deleteIfExists(temp.toPath());
            } catch (IOException ignored) {
            }
        }
    }

    private static String sha256(File file) throws IOException {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream in = Files.newInputStream(file.toPath())) {
                byte[] buffer = new byte[128 * 1024];
                int count;
                while ((count = in.read(buffer)) > 0) digest.update(buffer, 0, count);
            }
            StringBuilder output = new StringBuilder();
            for (byte value : digest.digest()) output.append(String.format("%02x", value));
            return output.toString();
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IOException("SHA-256 不可用", error);
        }
    }
}

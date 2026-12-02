package com.beecodeai.app.server;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import com.github.luben.zstd.ZstdInputStream;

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
import java.util.LinkedHashSet;
import java.util.Set;

/**
 * 启动自愈：只校验/恢复「启动必需集」——bun、postgres、meilisearch、它们依赖的库（含 soname 链接）
 * 以及 server/daemon 的 JS 资产。清单与恢复源都是 APK 资产，构建期生成 runtime/integrity.json。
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
        int restored = 0;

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
            if (!ok) {
                logger.log("integrity: 恢复 " + path);
                restoreFile(context, root, entry);
                restored++;
                // 恢复后必须复核，不能"恢复了但没成功还继续启动"。
                if (!target.isFile() || target.length() != size
                        || !entry.getString("sha256").equals(sha256(target))) {
                    throw new IOException("核心文件修复失败：" + path);
                }
            }
            JSONObject state = new JSONObject();
            state.put("size", target.length());
            state.put("mtime", target.lastModified());
            nextStamp.put(path, state);
        }

        JSONArray links = integrity.optJSONArray("links");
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
            logger.log("integrity: 恢复链接 " + path + " -> " + expected);
            restoreLink(root, path, expected);
            restored++;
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

    static Set<String> readRepairPaths(Context context) throws IOException {
        Set<String> paths = new LinkedHashSet<>();
        try {
            JSONArray files = readIntegrity(context).getJSONArray("files");
            for (int index = 0; index < files.length(); index++) {
                paths.add(files.getJSONObject(index).getString("path"));
            }
        } catch (JSONException error) {
            throw new IOException("integrity 清单格式非法：" + error, error);
        }
        return paths;
    }

    // 新装和修复使用同一个独立文件来源；修复不用打开完整运行时归档。
    static InputStream openRepairAsset(AssetManager assets, String path) throws IOException {
        InputStream raw = assets.open("runtime/" + path + ".zst");
        try {
            return new ZstdInputStream(raw);
        } catch (IOException error) {
            raw.close();
            throw error;
        }
    }

    private static void restoreFile(Context context, File root, JSONObject entry)
            throws IOException, JSONException {
        String path = entry.getString("path");
        File target = new File(root, path);
        File parent = target.getParentFile();
        if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("无法创建目录：" + parent);
        }
        File temp = new File(parent, "." + target.getName() + ".restore-" + System.nanoTime());
        try {
            try (InputStream in = openRepairAsset(context.getAssets(), path);
                 OutputStream out = new FileOutputStream(temp)) {
                byte[] buffer = new byte[128 * 1024];
                int count;
                while ((count = in.read(buffer)) > 0) out.write(buffer, 0, count);
            }
            if (entry.optInt("exec", 0) == 1) temp.setExecutable(true, false);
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

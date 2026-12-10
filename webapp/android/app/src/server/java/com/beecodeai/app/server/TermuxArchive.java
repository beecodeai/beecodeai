package com.beecodeai.app.server;

import android.content.Context;
import android.content.res.AssetManager;
import android.system.Os;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Termux bootstrap 的资产清单、解包、落盘与权限：zip 读取、原子写文件、符号链接、目录与权限位。
 *
 * <p>只做「把包里的东西按清单放到前缀里」，不判断要不要放、也不跑命令——那些在
 * TermuxBootstrap / TermuxHealth / TermuxProot 里。常量仍由 TermuxBootstrap 持有。
 */
final class TermuxArchive {

    private TermuxArchive() {}

    static String readAssetText(Context context, String name) throws IOException {
        AssetManager assets = context.getAssets();
        try (InputStream in = assets.open(name)) {
            return new String(TermuxProot.readAll(in), StandardCharsets.UTF_8);
        }
    }

    static Set<String> readCheckList(Context context) {
        Set<String> paths = new HashSet<>();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                context.getAssets().open(TermuxBootstrap.ASSET_CHECK), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String name = line.trim();
                if (!name.isEmpty()) paths.add(name);
            }
        } catch (IOException error) {
            Log.w(TermuxBootstrap.TAG, "termux: 读关键条目清单失败", error);
        }
        return paths;
    }

    /**
     * 可执行文件清单：bootstrap 里 apt methods、gawk 插件等大量可执行文件不在 bin/ 下，
     * 只按目录猜会让 apt 拉 https 时 Permission denied。清单在构建期从 zip 的 unix 权限位导出。
     */
    static Set<String> readExecutableList(Context context) {
        Set<String> executables = new HashSet<>();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                context.getAssets().open(TermuxBootstrap.ASSET_EXECUTABLES), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String name = line.trim();
                if (!name.isEmpty()) executables.add(name);
            }
        } catch (IOException error) {
            Log.w(TermuxBootstrap.TAG, "termux: 读可执行清单失败（全部按不可执行处理）", error);
        }
        return executables;
    }

    static ZipInputStream openBootstrap(Context context) throws IOException {
        return new ZipInputStream(new BufferedInputStream(
                RuntimeInstaller.openZstdAsset(context.getAssets(), TermuxBootstrap.ASSET_ZIP), 128 * 1024));
    }

    static int unzip(Context context, File prefix, Set<String> executables) throws IOException {
        if (!prefix.isDirectory() && !prefix.mkdirs()) throw new IOException("cannot create " + prefix);
        int count = 0;
        byte[] buffer = new byte[128 * 1024];
        try (ZipInputStream zip = openBootstrap(context)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                String name = entry.getName();
                if (name.isEmpty()) continue;
                if (name.startsWith("/") || name.split("/").length > 0 && containsParent(name)) {
                    throw new IOException("bootstrap 里有非法路径：" + name);
                }
                File out = new File(prefix, name);
                if (entry.isDirectory()) {
                    mkdirs(out, true);
                    continue;
                }
                mkdirs(out.getParentFile(), true);
                try (OutputStream stream = new FileOutputStream(out)) {
                    int length;
                    while ((length = zip.read(buffer)) > 0) stream.write(buffer, 0, length);
                }
                chmod(out, executables.contains(name) ? 0700 : 0600);
                count++;
            }
        }
        return count;
    }

    static boolean containsParent(String name) {
        for (String part : name.split("/")) {
            if (part.equals("..")) return true;
        }
        return false;
    }

    /** 内容相同就不写；大小不同直接判不同，调用方负责 closeEntry 跳过剩余数据。 */
    static boolean sameContent(InputStream in, File file, long expected) throws IOException {
        if (!file.isFile() || file.length() != expected) return false;
        byte[] left = new byte[64 * 1024];
        byte[] right = new byte[64 * 1024];
        try (InputStream existing = new BufferedInputStream(new FileInputStream(file), 64 * 1024)) {
            while (true) {
                int a = readAtMost(in, left);
                int b = readAtMost(existing, right);
                if (a != b) return false;
                if (a <= 0) return true;
                for (int index = 0; index < a; index++) {
                    if (left[index] != right[index]) return false;
                }
            }
        }
    }

    static int readAtMost(InputStream in, byte[] buffer) throws IOException {
        int total = 0;
        while (total < buffer.length) {
            int read = in.read(buffer, total, buffer.length - total);
            if (read < 0) break;
            total += read;
        }
        return total;
    }

    /** 临时文件 + rename：正在跑的进程仍用旧 inode，中断也不会留下半个文件。 */
    static void writeFile(File prefix, String name, InputStream in, boolean executable, byte[] buffer)
            throws IOException {
        File out = new File(prefix, name);
        mkdirs(out.getParentFile(), true);
        File temp = new File(out.getParentFile(), "." + out.getName() + ".tmp-" + System.nanoTime());
        try {
            try (OutputStream stream = new FileOutputStream(temp)) {
                int length;
                while ((length = in.read(buffer)) > 0) stream.write(buffer, 0, length);
            }
            chmod(temp, executable ? 0700 : 0600);
            if (!temp.renameTo(out)) {
                if (!out.delete() || !temp.renameTo(out)) {
                    throw new IOException("cannot replace " + out);
                }
            }
            chmod(out, executable ? 0700 : 0600);
        } finally {
            if (temp.exists()) temp.delete();
        }
    }

    /** SYMLINKS.txt 每行是 "target←link"（link 相对 prefix，可能带 ./）。 */
    static String readLinks(File prefix) {
        File links = new File(prefix, TermuxBootstrap.LINKS_FILE);
        if (!links.isFile()) return "";
        try {
            return new String(Files.readAllBytes(links.toPath()), StandardCharsets.UTF_8);
        } catch (IOException error) {
            Log.w(TermuxBootstrap.TAG, "termux: read " + TermuxBootstrap.LINKS_FILE + " failed", error);
            return "";
        }
    }

    /**
     * 建链接。allowed 为 null 时全建，否则只建清单里的（自检失败时的关键清单）。
     *
     * Termux 的部分链接写死假前缀（例如 apt 的 trusted.gpg.d -> share/termux-keyring）。
     * 相对目标照建；绝对目标只允许落在 Termux 前缀里，其余跳过。
     */
    static void createSymlinks(File prefix, String linksText, Set<String> allowed, TermuxBootstrap.Logger logger) {
        if (linksText == null || linksText.isEmpty()) {
            logger.log("termux: 没有 " + TermuxBootstrap.LINKS_FILE + "，跳过符号链接");
            return;
        }
        int created = 0;
        int failed = 0;
        for (String line : linksText.split("\n")) {
            int split = line.indexOf('\u2190');
            if (split <= 0) continue;
            String target = line.substring(0, split);
            String linkPath = line.substring(split + 1);
            if (linkPath.startsWith("./")) linkPath = linkPath.substring(2);
            if (linkPath.isEmpty()) continue;
            if (allowed != null && !allowed.contains(linkPath)) continue;
            if (linkPath.startsWith("/") || linkPath.contains("..")) continue;
            if (target.startsWith("/") && !target.startsWith("/data/data/com.termux/files/")) continue;
            File link = new File(prefix, linkPath);
            try {
                mkdirs(link.getParentFile(), true);
                // 绝对假前缀的链接在宿主上是断的（.exists() 为 false），必须按链接本身判断再删，
                // 否则重建时报 EEXIST，目标变了也换不过去。
                if (Files.isSymbolicLink(link.toPath()) || link.exists()) Files.delete(link.toPath());
                Os.symlink(target, link.getAbsolutePath());
                created++;
            } catch (Exception error) {
                failed++;
                if (failed <= 3) Log.w(TermuxBootstrap.TAG, "termux: cannot symlink " + linkPath + " -> " + target, error);
            }
        }
        logger.log("termux: 符号链接 " + created + " 个" + (failed == 0 ? "" : "，失败 " + failed));
    }

    static void mkdirs(File dir, boolean chmod) throws IOException {
        if (dir == null) return;
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
        if (chmod) chmod(dir, 0700);
    }

    /** Termux app 会建这几个目录；bootstrap zip 里没有，apt 缺 cache/apt/archives/partial 会直接失败。 */
    static void ensureBaseDirs(File rootfs) throws IOException {
        mkdirs(new File(rootfs, "data/data/com.termux/cache/apt/archives/partial"), true);
        mkdirs(new File(rootfs, TermuxBootstrap.TERMUX_HOME_PATH), true);
        mkdirs(new File(rootfs, TermuxBootstrap.TERMUX_PREFIX_PATH + "/tmp"), true);
    }

    static void chmod(File file, int mode) {
        try {
            Os.chmod(file.getAbsolutePath(), mode);
        } catch (Exception error) {
            Log.w(TermuxBootstrap.TAG, "termux: chmod failed " + file + " " + mode, error);
        }
    }
}

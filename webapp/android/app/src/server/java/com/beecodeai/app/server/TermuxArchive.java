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

import com.github.luben.zstd.ZstdInputStream;
import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;

/**
 * Termux bootstrap 的资产清单、解包、落盘与权限：tar 读取、原子写文件、符号链接、目录与权限位。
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

    static TarArchiveInputStream openBootstrap(Context context) throws IOException {
        return new TarArchiveInputStream(new BufferedInputStream(
                RuntimeInstaller.openZstdAsset(context.getAssets(), TermuxBootstrap.ASSET_ARCHIVE), 128 * 1024));
    }

    /**
     * 按 tar 条目把 bootstrap 落到 prefix：目录补建、软链重建、文件带 archive 里的 mode。
     *
     * <p>tar 自带类型与权限位：软链就是 `isSymbolicLink()` 条目（官方 zip 用 SYMLINKS.txt 描述，
     * 构建期已展开），可执行判定直接用 `mode & 0111`，不再依赖构建期导出的可执行清单。
     */
    static int unzip(Context context, File prefix) throws IOException {
        if (!prefix.isDirectory() && !prefix.mkdirs()) throw new IOException("cannot create " + prefix);
        int count = 0;
        byte[] buffer = new byte[128 * 1024];
        try (TarArchiveInputStream archive = openBootstrap(context)) {
            for (TarArchiveEntry entry; (entry = archive.getNextTarEntry()) != null; ) {
                String name = entryPath(entry.getName(), "bootstrap");
                if (name.isEmpty()) continue;
                File out = new File(prefix, name);
                if (entry.isDirectory()) {
                    mkdirs(out, true);
                    continue;
                }
                if (entry.isSymbolicLink()) {
                    createBootstrapSymlink(prefix, name, entry.getLinkName());
                    count++;
                    continue;
                }
                if (!entry.isFile()) continue;
                mkdirs(out.getParentFile(), true);
                try (OutputStream stream = new FileOutputStream(out)) {
                    int length;
                    while ((length = archive.read(buffer)) > 0) stream.write(buffer, 0, length);
                }
                chmod(out, entry.getMode() & 0777);
                count++;
            }
        }
        return count;
    }

    /** 归档条目路径：去掉 ./，拒绝绝对路径与 ..（与运行树安装同一套规则）。 */
    static String entryPath(String name, String label) throws IOException {
        String path = name;
        while (path.startsWith("./")) path = path.substring(2);
        if (path.isEmpty() || ".".equals(path)) return "";
        if (path.startsWith("/")) throw new IOException(label + " 里有绝对路径：" + name);
        for (String part : path.split("/")) {
            if ("..".equals(part)) throw new IOException(label + " 里有 .. 路径：" + name);
        }
        return path;
    }

    /**
     * 建软链。绝对目标只允许落在 Termux 假前缀里（那 20 条在 proot 内解析，宿主上是断的），
     * 其余绝对目标跳过——与构建期展开 `SYMLINKS.txt` 时的过滤规则一致。
     */
    static void createBootstrapSymlink(File prefix, String name, String target) throws IOException {
        if (target == null || target.isEmpty()) throw new IOException("软链没有目标：" + name);
        if (target.startsWith("/") && !target.startsWith("/data/data/com.termux/files/")) {
            Log.w(TermuxBootstrap.TAG, "termux: 跳过前缀外绝对软链 " + name + " -> " + target);
            return;
        }
        File link = new File(prefix, name);
        mkdirs(link.getParentFile(), true);
        try {
            if (Files.isSymbolicLink(link.toPath()) || link.exists()) Files.delete(link.toPath());
            Os.symlink(target, link.getAbsolutePath());
        } catch (Exception error) {
            throw new IOException("cannot symlink " + name + " -> " + target, error);
        }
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

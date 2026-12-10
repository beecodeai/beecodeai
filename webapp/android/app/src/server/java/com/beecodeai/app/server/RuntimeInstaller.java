package com.beecodeai.app.server;

import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.content.res.AssetManager;
import android.util.Log;

import com.github.luben.zstd.ZstdInputStream;

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.stream.Stream;

/**
 * Copies the bundled server runtime from APK assets to the app private directory.
 *
 * 安装可能持续几十秒，调用方要能给出「还在动」的信号，也要能中途取消：所以按文件回调进度、
 * 每个文件复制前检查取消标记。临时目录按代际命名（runtime.tmp-{generation}），
 * 上一代被取消的残留不会和这一代写同一棵树。
 */
public final class RuntimeInstaller {
    static final String TAG = "BeeServerRuntime";
    /** 运行树整包（tar 自带目录/权限/链接），外层 zstd。 */
    private static final String ARCHIVE_ASSET = "runtime.tar.zst";
    /** WebView 用的 Web 产物；Server 的静态目录也从这里复制（不再随 runtime 重复打包）。 */
    private static final String WEB_ASSET_ROOT = "public";

    private RuntimeInstaller() {}

    /** 安装进度：每装完一个文件/链接回调一次（done 从 1 开始；总数事先不可知）。 */
    public interface Progress {
        void onProgress(int done);
    }

    /** 取消标记：每复制一个文件前检查，返回 true 就用 {@link CancelledException} 退出。 */
    public interface Cancelled {
        boolean isCancelled();
    }

    /** 用户取消：不是安装失败，调用方静默回到「未运行」。 */
    public static final class CancelledException extends IOException {
        CancelledException() {
            super("cancelled");
        }
    }

    public static File runtimeDir(Context context) {
        return new File(context.getFilesDir(), "runtime");
    }

    /**
     * 把 runtime/skills/* 复制到 data/home/.agents/skills/*。
     *
     * 每次启动整体覆盖内置技能，APK 升级能带上技能修正；用户自己的其它技能不动。
     * 失败抛 IOException，由调用方决定「只记日志、不阻断服务」。
     */
    static void copySkills(File runtimeRoot, File home) throws IOException {
        File source = new File(runtimeRoot, "skills");
        if (!source.isDirectory()) return;
        File target = new File(new File(home, ".agents"), "skills");
        if (!target.isDirectory() && !target.mkdirs()) {
            throw new IOException("cannot create " + target);
        }
        File[] skills = source.listFiles();
        if (skills == null) return;
        for (File skill : skills) {
            if (!skill.isDirectory()) continue;
            copyTree(skill, new File(target, skill.getName()));
        }
    }

    private static void copyTree(File source, File target) throws IOException {
        if (!target.isDirectory() && !target.mkdirs()) {
            throw new IOException("cannot create " + target);
        }
        File[] entries = source.listFiles();
        if (entries == null) return;
        for (File entry : entries) {
            File out = new File(target, entry.getName());
            if (entry.isDirectory()) {
                copyTree(entry, out);
            } else {
                try (InputStream in = Files.newInputStream(entry.toPath());
                     OutputStream stream = new FileOutputStream(out)) {
                    byte[] buffer = new byte[8 * 1024];
                    int count;
                    while ((count = in.read(buffer)) > 0) stream.write(buffer, 0, count);
                }
            }
        }
    }

    /**
     * `.installed` 里记录的 buildId；没有或读不到返回 null。
     * 读取失败不抛：调用方据此判"需要重装"，和原来的早退判断一致。
     */
    static String installedBuildId(File root) {
        File marker = new File(root, ".installed");
        if (!marker.isFile()) return null;
        try {
            String installed = new String(Files.readAllBytes(marker.toPath()), StandardCharsets.UTF_8).trim();
            return installed.isEmpty() ? null : installed;
        } catch (IOException error) {
            return null;
        }
    }

    /** 运行时已是当前 build 且 node 可用：ensureInstalled 和安装上报共用这一个判据。 */
    static boolean isCurrent(File root) {
        String installed = installedBuildId(root);
        return installed != null
                && installed.equals(com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID)
                && new File(root, "usr/bin/node").isFile();
    }

    public static synchronized File ensureInstalled(
            Context context, int generation, Progress progress, Cancelled cancelled) throws IOException {
        File root = runtimeDir(context);
        if (isCurrent(root)) return root;

        // 上一次安装中断会留下 runtime.tmp-* / runtime，必须先移走再装，否则删除残留失败时永远无法重试。
        File tmp = new File(context.getFilesDir(), "runtime.tmp-" + generation);
        cleanStaleTemps(context, tmp);
        if (!tmp.mkdirs() && !tmp.isDirectory()) throw new IOException("cannot create " + tmp);

        // 归档是唯一事实源：目录、权限位、符号链接都在 tar 条目里，不再有单独的安装清单。
        // Web 只打包一份；安装时从 WebView 的 assets/public 复制给 Server。
        AssetManager assets = context.getAssets();
        int count;
        if (progress != null) progress.onProgress(0);
        try {
            try (TarArchiveInputStream archive = openRuntimeArchive(assets)) {
                count = installArchive(archive, tmp, progress, cancelled);
            }
        } catch (CancelledException error) {
            deleteTree(tmp);
            throw error;
        }
        // 装完再改 shebang：Termux 包里的包装脚本（df/egrep/gunzip/ping…共 100+ 个）
        // 头行写死 /data/data/com.termux/files/usr/bin/sh，直接执行会报 "No such file or directory"。
        // 注意：这里扫的是 tmp 树，但写进去的路径必须是**最终** runtime 目录的绝对路径。
        // 用 tmp 算出来的路径在 rename 之后就不存在了，等于没改（会指向 runtime.tmp/usr/...）。
        String finalPrefix = new File(new File(context.getFilesDir(), "runtime"), "usr").getAbsolutePath();
        TermuxCompat.rewriteTermuxShebangs(tmp, finalPrefix);
        // dnsutils 的 dig 把 Termux 的 resolv.conf 路径编译进二进制了，改成指向我们的
        // resolv.conf 做不到（路径长度不同、目标目录不可写）。退一步：装一个同名包装，
        // 用户没带 @server 时补一个国内 DNS，避免"dig 一跑就报找不到服务器"。
        TermuxCompat.installDigDefaultDns(tmp, finalPrefix);
        TermuxCompat.ensureGitShim(new File(tmp, "usr/bin"), finalPrefix);
        // Server 的静态目录（BEECODEAI_SERVER_WEB_ROOT）仍指向 runtime/web：这里从 assets/public
        // 装出一份，保证 WebView 与远端浏览器看到的是同一次构建的产物。
        try {
            count = copyAssetFiles(assets, WEB_ASSET_ROOT, new File(tmp, "web"), count, progress, cancelled);
        } catch (CancelledException error) {
            // 与运行时解包一致：取消就删掉半成品目录。
            deleteTree(tmp);
            throw error;
        }

        moveAside(context, root, "runtime");
        if (!tmp.renameTo(root)) throw new IOException("cannot install runtime: " + tmp + " -> " + root);
        File marker = new File(root, ".installed");
        try (FileOutputStream os = new FileOutputStream(marker)) {
            os.write((com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID + "\n").getBytes(StandardCharsets.UTF_8));
        }
        Log.i(TAG, "runtime installed: " + count + " files");
        return root;
    }

    static InputStream openZstdAsset(AssetManager assets, String path) throws IOException {
        // zstd 资产是 Stored；从 APK 的文件描述符顺序读取，避免大归档映射进 App 内存。
        AssetFileDescriptor asset = assets.openFd(path);
        try {
            return new ZstdInputStream(asset.createInputStream());
        } catch (IOException error) {
            asset.close();
            throw error;
        }
    }

    /** 打开运行树整包（tar 在 zstd 里面）；只有安装与自愈两处用。 */
    static TarArchiveInputStream openRuntimeArchive(AssetManager assets) throws IOException {
        AssetFileDescriptor asset = assets.openFd(ARCHIVE_ASSET);
        try {
            return new TarArchiveInputStream(new BufferedInputStream(
                    new ZstdInputStream(asset.createInputStream()), 128 * 1024));
        } catch (IOException error) {
            asset.close();
            throw error;
        }
    }

    /**
     * 按 tar 条目把运行树落到 root：目录补建、软链重建、文件带可执行位。
     * 单独抽出来是为了能用构造出来的 tar 做单测（不依赖 Android 的 AssetManager）。
     */
    static int installArchive(TarArchiveInputStream archive, File root, Progress progress, Cancelled cancelled)
            throws IOException {
        byte[] buffer = new byte[128 * 1024];
        int count = 0;
        for (TarArchiveEntry entry; (entry = archive.getNextTarEntry()) != null; ) {
            checkCancelled(cancelled);
            String path = entryPath(entry.getName());
            if (path.isEmpty()) continue;
            if (entry.isDirectory()) {
                File dir = new File(root, path);
                if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
                continue;
            }
            if (entry.isSymbolicLink()) {
                createSymlink(root, path, entry.getLinkName());
                count++;
                if (progress != null) progress.onProgress(count);
                continue;
            }
            if (!entry.isFile()) continue;
            installFile(root, path, (entry.getMode() & 0111) != 0, archive, buffer);
            count++;
            if (progress != null) progress.onProgress(count);
        }
        return count;
    }

    /** tar 条目名归一化：去掉 "./" 前缀；拒绝绝对路径与 ".." 段。 */
    static String entryPath(String name) throws IOException {
        String path = name;
        while (path.startsWith("./")) path = path.substring(2);
        if (path.isEmpty() || ".".equals(path)) return "";
        if (path.startsWith("/")) throw new IOException("运行时归档里有绝对路径：" + name);
        for (String part : path.split("/")) {
            if ("..".equals(part)) throw new IOException("运行时归档里有 .. 路径：" + name);
        }
        return path;
    }

    /** 建软链；同名文件/旧链接先删掉，失败必须显式报错（缺链接的运行树是坏的）。 */
    private static void createSymlink(File root, String path, String target) throws IOException {
        File link = new File(root, path);
        File parent = link.getParentFile();
        if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("cannot create " + parent);
        }
        try {
            if (Files.isSymbolicLink(link.toPath()) || link.exists()) Files.deleteIfExists(link.toPath());
            // java.nio.file 从 Android 8.0（minSdk 26）起可用；它和自愈恢复用的是同一套 API。
            Files.createSymbolicLink(link.toPath(), java.nio.file.Paths.get(target));
        } catch (IOException | UnsupportedOperationException error) {
            throw new IOException("cannot create symlink " + path + " -> " + target, error);
        }
    }

    private static void checkCancelled(Cancelled cancelled) throws CancelledException {
        if (cancelled != null && cancelled.isCancelled()) throw new CancelledException();
    }

    static void installFile(File root, String path, boolean executable, InputStream in, byte[] buffer)
            throws IOException {
        File out = new File(root, path);
        File parent = out.getParentFile();
        if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("cannot create " + parent);
        }
        try (OutputStream os = new FileOutputStream(out)) {
            int n;
            while ((n = in.read(buffer)) > 0) os.write(buffer, 0, n);
        } catch (IOException error) {
            throw new IOException("cannot install runtime file: " + path, error);
        }
        if (executable) out.setExecutable(true, false);
    }

    /** 清掉上一代残留的临时目录（runtime.tmp / runtime.tmp-*），当前这一代不动。 */
    private static void cleanStaleTemps(Context context, File current) {
        File[] entries = context.getFilesDir().listFiles();
        if (entries == null) return;
        for (File entry : entries) {
            String name = entry.getName();
            if (!name.startsWith("runtime.tmp")) continue;
            if (entry.equals(current)) continue;
            deleteTree(entry);
        }
    }

    /** Rename a stale install aside, then delete it best-effort. Rename rarely fails where delete does. */
    private static void moveAside(Context context, File target, String label) throws IOException {
        if (!target.exists()) return;
        File stale = new File(context.getFilesDir(), label + ".stale." + System.currentTimeMillis());
        if (!target.renameTo(stale)) throw new IOException("cannot move aside " + target);
        deleteTree(stale);
    }

    /** 把 assets 目录树复制到 target：逐文件计入安装进度，并响应取消。 */
    private static int copyAssetFiles(AssetManager assets, String path, File target, int count,
                                      Progress progress, Cancelled cancelled) throws IOException {
        String[] children = assets.list(path);
        if (children == null) return count;
        for (String child : children) {
            if (cancelled != null && cancelled.isCancelled()) throw new CancelledException();
            String childPath = path + "/" + child;
            String[] grand = assets.list(childPath);
            File out = new File(target, child);
            if (grand != null && grand.length > 0) {
                if (!out.mkdirs() && !out.isDirectory()) throw new IOException("cannot create " + out);
                count = copyAssetFiles(assets, childPath, out, count, progress, cancelled);
                continue;
            }
            File parent = out.getParentFile();
            if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
                throw new IOException("cannot create " + parent);
            }
            try (InputStream in = assets.open(childPath);
                 OutputStream os = new FileOutputStream(out)) {
                byte[] buffer = new byte[128 * 1024];
                int n;
                while ((n = in.read(buffer)) > 0) os.write(buffer, 0, n);
            }
            count++;
            if (progress != null) progress.onProgress(count);
        }
        return count;
    }

    /**
     * 把「包管理器往核心前缀里装东西」的落点设成不可写：只去掉写位，不动读/执行位。
     *
     * 为什么只封这两个目录（node_modules 与 python 的 site-packages）：核心前缀里其它地方
     * App 每次启动都要写（etc/npmrc、pip.conf、etc/resolv.conf、var/bee-dns.name、bin/ssh-git），
     * 启动自愈还要在 usr/bin 里「同目录临时文件 + rename」，整棵封了就没法自修。
     *
     * 已经封过就整个跳过（判据是顶层目录不可写），所以一个构建只遍历一次。
     * 返回本次实际改动的路径数。
     */
    static int sealPackageDir(File dir) {
        if (dir == null || !dir.isDirectory() || !dir.canWrite()) return 0;
        return setWritableRecursively(dir, false);
    }

    /**
     * 删除前恢复写权限。
     *
     * 目录递归去掉写位以后，子项的 unlink/rename 都要父目录可写，deleteTree 会失败，
     * 旧树会一直留在 filesDir 下（升级几次就堆几棵）。删之前先解开。
     */
    static void makeWritable(File root) {
        if (root == null || !root.exists()) return;
        setWritableRecursively(root, true);
    }

    /** 递归设置写位；跳过符号链接，避免把权限改到链接目标上。 */
    private static int setWritableRecursively(File file, boolean writable) {
        if (file == null || Files.isSymbolicLink(file.toPath())) return 0;
        int changed = file.setWritable(writable, false) ? 1 : 0;
        File[] children = file.listFiles();
        if (children == null) return changed;
        for (File child : children) changed += setWritableRecursively(child, writable);
        return changed;
    }

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        // 封存过的树删不动：先恢复写权限，否则旧树会一直留在盘上。
        makeWritable(file);
        try (Stream<Path> paths = Files.walk(file.toPath())) {
            paths.sorted(java.util.Comparator.reverseOrder()).forEach((path) -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException error) {
                    Log.w(TAG, "cannot delete " + path, error);
                }
            });
        } catch (IOException error) {
            Log.w(TAG, "cannot walk " + file, error);
        }
        if (file.exists()) Log.w(TAG, "left behind " + file);
    }
}

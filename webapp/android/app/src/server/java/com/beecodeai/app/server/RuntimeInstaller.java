package com.beecodeai.app.server;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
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
    private static final String TAG = "BeeServerRuntime";
    private static final String ASSET_ROOT = "runtime";
    /** WebView 用的 Web 产物；Server 的静态目录也从这里复制（不再随 runtime 重复打包）。 */
    private static final String WEB_ASSET_ROOT = "public";
    /** Termux 包的脚本头行写死这个前缀，装进 App 私有目录后必须改写（44613）。 */
    private static final String TERMUX_PREFIX = "/data/data/com.termux/files/usr";

    private RuntimeInstaller() {}

    /** 安装进度：每复制完一个文件回调一次（done 从 1 开始，total 是文件条目总数）。 */
    public interface Progress {
        void onProgress(int done, int total);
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

        AssetManager assets = context.getAssets();
        // 先读清单再逐条安装：需要 total 才能在失败时打出"装到第几个"，这是定位装包问题的主要证据。
        java.util.List<String> manifestLines = new java.util.ArrayList<>();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(assets.open(ASSET_ROOT + "/manifest.txt"), StandardCharsets.UTF_8))) {
            String raw;
            while ((raw = reader.readLine()) != null) {
                String line = raw.trim();
                if (!line.isEmpty() && !line.startsWith("#")) manifestLines.add(line);
            }
        }
        // runtime/web 不再随 APK 打一份：首装时把 WebView 用的 assets/public 复制成 runtime/web。
        // 同一份产物只占一份 APK 体积；解包后的磁盘占用与改造前一致（仍是 25MB 左右的 web 目录）。
        int total = countAssetFiles(assets, WEB_ASSET_ROOT);
        for (String line : manifestLines) {
            if (!line.startsWith("LINK:")) total++;
        }
        int count = 0;
        if (progress != null) progress.onProgress(0, total);
        for (String line : manifestLines) {
            if (cancelled != null && cancelled.isCancelled()) {
                deleteTree(tmp);
                throw new CancelledException();
            }
            String[] parts = line.split("\t");
            String path = parts[0];
            if (path.startsWith("LINK:")) {
                File link = new File(tmp, path.substring(5));
                File linkParent = link.getParentFile();
                if (linkParent != null) linkParent.mkdirs();
                String target = parts.length > 1 ? parts[1] : "";
                try {
                    android.system.Os.symlink(target, link.getAbsolutePath());
                } catch (Exception error) {
                    Log.w(TAG, "cannot create symlink " + link + " -> " + target, error);
                }
                continue;
            }
            boolean executable = parts.length > 1 && "1".equals(parts[1]);
            File out = new File(tmp, path);
            File parent = out.getParentFile();
            if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
                throw new IOException("cannot create " + parent);
            }
            try (InputStream in = assets.open(ASSET_ROOT + "/" + path);
                 OutputStream os = new FileOutputStream(out)) {
                byte[] buffer = new byte[128 * 1024];
                int n;
                while ((n = in.read(buffer)) > 0) os.write(buffer, 0, n);
            } catch (IOException error) {
                // 装包失败时把"安装器实际看到的东西"打出来，一次定位是条目名不一致、
                // 还是整块资产不在 APK 里（list 为 null），避免靠猜。
                Log.e(TAG, "asset open failed: " + path + " index=" + count + "/" + total, error);
                int slash = path.lastIndexOf('/');
                String parentPath = slash > 0 ? path.substring(0, slash) : "";
                String[] siblings = null;
                try {
                    siblings = assets.list(ASSET_ROOT + "/" + parentPath);
                } catch (Exception listError) {
                    Log.w(TAG, "asset list failed: " + parentPath, listError);
                }
                Log.e(TAG, "parent=" + parentPath + " entries=" + (siblings == null ? -1 : siblings.length));
                for (int i = 0; siblings != null && i < Math.min(8, siblings.length); i++) {
                    Log.e(TAG, "  sibling[" + i + "]=" + siblings[i]);
                }
                throw error;
            }
            if (executable) {
                //noinspection ResultOfMethodCallIgnored
                out.setExecutable(true, false);
            }
            count++;
            if (progress != null) progress.onProgress(count, total);
        }
        // 装完再改 shebang：Termux 包里的包装脚本（df/egrep/gunzip/ping…共 100+ 个）
        // 头行写死 /data/data/com.termux/files/usr/bin/sh，直接执行会报 "No such file or directory"。
        // 注意：这里扫的是 tmp 树，但写进去的路径必须是**最终** runtime 目录的绝对路径。
        // 用 tmp 算出来的路径在 rename 之后就不存在了，等于没改（会指向 runtime.tmp/usr/...）。
        String finalPrefix = new File(new File(context.getFilesDir(), "runtime"), "usr").getAbsolutePath();
        rewriteTermuxShebangs(tmp, finalPrefix);
        // dnsutils 的 dig 把 Termux 的 resolv.conf 路径编译进二进制了，改成指向我们的
        // resolv.conf 做不到（路径长度不同、目标目录不可写）。退一步：装一个同名包装，
        // 用户没带 @server 时补一个国内 DNS，避免"dig 一跑就报找不到服务器"。
        installDigDefaultDns(tmp, finalPrefix);
        // Server 的静态目录（BEECODEAI_SERVER_WEB_ROOT）仍指向 runtime/web：这里从 assets/public
        // 装出一份，保证 WebView 与远端浏览器看到的是同一次构建的产物。
        try {
            count = copyAssetFiles(assets, WEB_ASSET_ROOT, new File(tmp, "web"), count, total, progress, cancelled);
        } catch (CancelledException error) {
            // 与 manifest 循环一致：取消就把半成品临时目录删掉，别留几百 MB 到下次安装。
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

    /**
     * 把 usr/bin、usr/libexec 下脚本头行里的 Termux 前缀改成本 App 的实际安装路径。
     *
     * 只改 shebang 那一行：这些脚本正文里还有别处引用，改写范围必须收窄，避免动到内容。
     * 之所以在安装期做而不是打包期：安装路径含 deployment 代号（com.beecodeai.app.<代号>.server），
     * 打包时还不知道最终路径。
     */
    private static void rewriteTermuxShebangs(File scanRoot, String finalPrefix) {
        rewriteShebangsIn(new File(scanRoot, "usr/bin"), finalPrefix);
        rewriteShebangsIn(new File(scanRoot, "usr/libexec"), finalPrefix);
    }

    private static void rewriteShebangsIn(File dir, String prefix) {
        File[] entries = dir.listFiles();
        if (entries == null) return;
        for (File entry : entries) {
            if (entry.isDirectory()) {
                rewriteShebangsIn(entry, prefix);
                continue;
            }
            if (!entry.isFile() || entry.length() > 256 * 1024) continue;
            try {
                String text = new String(Files.readAllBytes(entry.toPath()), StandardCharsets.UTF_8);
                int newline = text.indexOf('\n');
                String firstLine = newline < 0 ? text : text.substring(0, newline);
                if (!firstLine.startsWith("#!") || !firstLine.contains(TERMUX_PREFIX)) continue;
                String rewritten = "#!" + firstLine.substring(2).replace(TERMUX_PREFIX, prefix)
                        + (newline < 0 ? "" : text.substring(newline));
                Files.write(entry.toPath(), rewritten.getBytes(StandardCharsets.UTF_8));
            } catch (Exception error) {
                Log.w(TAG, "cannot rewrite shebang " + entry, error);
            }
        }
    }

    /**
     * 给 dig 装一层包装：没带 @server 时补默认 DNS（223.5.5.5，阿里）。
     *
     * 只处理 dig：nslookup / host 的参数结构不同，用例少，文档里写清"必须带 @server"。
     * 真实二进制改名成 dig.real，包装用 /system/bin/sh（Android 自带，不依赖运行时路径）。
     */
    private static void installDigDefaultDns(File scanRoot, String finalPrefix) {
        File bin = new File(scanRoot, "usr/bin");
        File dig = new File(bin, "dig");
        File real = new File(bin, "dig.real");
        if (!dig.isFile() || real.exists()) return;
        if (!dig.renameTo(real)) {
            Log.w(TAG, "cannot rename dig to dig.real");
            return;
        }
        String realPath = finalPrefix + "/bin/dig.real";
        String script = "#!/system/bin/sh\n"
                + "# 手机服务端版：Android 没有 /etc/resolv.conf，dnsutils 又写死了 Termux 的路径，\n"
                + "# 不带 @server 会失败。显式传了 @server 就原样交给真实二进制。\n"
                + "for a in \"$@\"; do\n"
                + "  case \"$a\" in @*) exec \"" + realPath + "\" \"$@\";; esac\n"
                + "done\n"
                + "exec \"" + realPath + "\" @223.5.5.5 \"$@\"\n";
        try {
            Files.write(dig.toPath(), script.getBytes(StandardCharsets.UTF_8));
            //noinspection ResultOfMethodCallIgnored
            dig.setExecutable(true, false);
        } catch (Exception error) {
            Log.w(TAG, "cannot write dig wrapper", error);
        }
    }

    /** 统计 assets 目录下的普通文件数；APK 里没有空目录，list 为空即按文件计。 */
    private static int countAssetFiles(AssetManager assets, String path) throws IOException {
        String[] children = assets.list(path);
        if (children == null) return 0;
        int total = 0;
        for (String child : children) {
            String childPath = path + "/" + child;
            String[] grand = assets.list(childPath);
            if (grand == null || grand.length == 0) total += 1;
            else total += countAssetFiles(assets, childPath);
        }
        return total;
    }

    /** 把 assets 目录树复制到 target：逐文件计入安装进度，并响应取消。 */
    private static int copyAssetFiles(AssetManager assets, String path, File target, int count, int total,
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
                count = copyAssetFiles(assets, childPath, out, count, total, progress, cancelled);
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
            if (progress != null) progress.onProgress(count, total);
        }
        return count;
    }

    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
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

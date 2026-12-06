package com.beecodeai.app.server;

import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.content.res.AssetManager;
import android.util.Log;

import com.github.luben.zstd.ZstdInputStream;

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
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Copies the bundled server runtime from APK assets to the app private directory.
 *
 * 安装可能持续几十秒，调用方要能给出「还在动」的信号，也要能中途取消：所以按文件回调进度、
 * 每个文件复制前检查取消标记。临时目录按代际命名（runtime.tmp-{generation}），
 * 上一代被取消的残留不会和这一代写同一棵树。
 */
public final class RuntimeInstaller {
    private static final String TAG = "BeeServerRuntime";
    private static final String ARCHIVE_ASSET = "runtime-extra.zip.zst";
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
        Map<String, Boolean> files = new LinkedHashMap<>();
        Map<String, String> links = new LinkedHashMap<>();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                assets.open("runtime/manifest.txt"), StandardCharsets.UTF_8))) {
            for (String raw; (raw = reader.readLine()) != null; ) {
                String line = raw.trim();
                if (line.isEmpty() || line.startsWith("#")) continue;
                String[] parts = line.split("\t");
                String path = parts[0];
                String option = parts.length > 1 ? parts[1] : "";
                if (path.startsWith("LINK:")) links.put(path.substring(5), option);
                else files.put(path, "1".equals(option));
            }
        }
        // Web 只打包一份；安装时从 WebView 的 assets/public 复制给 Server。
        int total = files.size() + countAssetFiles(assets, WEB_ASSET_ROOT);
        int count = 0;
        if (progress != null) progress.onProgress(0, total);
        Set<String> repairPaths = RuntimeIntegrity.readRepairPaths(context);
        byte[] buffer = new byte[128 * 1024];
        try {
            for (String path : repairPaths) {
                checkCancelled(cancelled);
                Boolean executable = files.remove(path);
                if (executable == null) throw new IOException("修复源未登记在安装清单：" + path);
                try (InputStream in = RuntimeIntegrity.openRepairAsset(assets, path)) {
                    installFile(tmp, path, executable, in, buffer);
                }
                count++;
                if (progress != null) progress.onProgress(count, total);
            }
            // 归档顺序驱动安装；清单只用于核对成员和恢复执行权限，不需要回头取件。
            try (ZipInputStream zip = new ZipInputStream(openZstdAsset(assets, ARCHIVE_ASSET))) {
                for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
                    checkCancelled(cancelled);
                    String path = entry.getName();
                    Boolean executable = files.remove(path);
                    if (executable == null) throw new IOException("运行时归档包含重复或未登记的文件：" + path);
                    installFile(tmp, path, executable, zip, buffer);
                    count++;
                    if (progress != null) progress.onProgress(count, total);
                }
            }
            if (!files.isEmpty()) throw new IOException("运行时归档缺少文件：" + files.keySet().iterator().next());
            for (Map.Entry<String, String> entry : links.entrySet()) {
                checkCancelled(cancelled);
                File link = new File(tmp, entry.getKey());
                File parent = link.getParentFile();
                if (parent != null) parent.mkdirs();
                try {
                    android.system.Os.symlink(entry.getValue(), link.getAbsolutePath());
                } catch (Exception error) {
                    Log.w(TAG, "cannot create symlink " + link + " -> " + entry.getValue(), error);
                }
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
        rewriteTermuxShebangs(tmp, finalPrefix);
        // dnsutils 的 dig 把 Termux 的 resolv.conf 路径编译进二进制了，改成指向我们的
        // resolv.conf 做不到（路径长度不同、目标目录不可写）。退一步：装一个同名包装，
        // 用户没带 @server 时补一个国内 DNS，避免"dig 一跑就报找不到服务器"。
        installDigDefaultDns(tmp, finalPrefix);
        ensureGitShim(new File(tmp, "usr/bin"), finalPrefix);
        // Server 的静态目录（BEECODEAI_SERVER_WEB_ROOT）仍指向 runtime/web：这里从 assets/public
        // 装出一份，保证 WebView 与远端浏览器看到的是同一次构建的产物。
        try {
            count = copyAssetFiles(assets, WEB_ASSET_ROOT, new File(tmp, "web"), count, total, progress, cancelled);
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

    private static void checkCancelled(Cancelled cancelled) throws CancelledException {
        if (cancelled != null && cancelled.isCancelled()) throw new CancelledException();
    }

    private static void installFile(File root, String path, boolean executable, InputStream in, byte[] buffer)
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

    /**
     * Termux 的 git 编译期把 exec-path 写死在假前缀 /data/data/com.termux/files/usr/libexec/git-core 上。
     * 原生面由预载库补 GIT_EXEC_PATH；进了兼容层预载被丢掉，这个路径会解析到用户前缀（那里没有 git），
     * clone/push 报 "'remote-https' is not a git command"。
     *
     * 所以把真实二进制改名成 git.bin，在 `git` 上留一个包装：自己给出 exec-path / 模板目录再转交。
     * 判定跟着「执行的是哪个 git」走——用户 pkg 装的 git 是另一个文件，不会被这段影响。
     * 安装时在临时树里做完（和 dig 同一套写法），最后随临时目录一起改名就位。
     */
    static void ensureGitShim(File bin, String prefix) {
        File git = new File(bin, "git");
        File real = new File(bin, "git.bin");
        if (!real.isFile()) {
            // 只认原来的 git 二进制（3 MB 级）；已经是我们写的包装、或根本不是文件时不动。
            if (!git.isFile() || git.length() < 1_000_000) return;
            if (!git.renameTo(real)) {
                Log.w(TAG, "cannot rename git to git.bin");
                return;
            }
        }
        String script = gitShimScript(prefix);
        try {
            if (git.isFile()
                    && new String(Files.readAllBytes(git.toPath()), StandardCharsets.UTF_8).equals(script)) {
                return;
            }
            Files.write(git.toPath(), script.getBytes(StandardCharsets.UTF_8));
            //noinspection ResultOfMethodCallIgnored
            git.setExecutable(true, false);
        } catch (Exception error) {
            Log.w(TAG, "cannot write git wrapper", error);
        }
    }

    /**
     * 包装脚本的内容。除了给出 exec-path / 模板目录，还要保住 git 的 argv[0] 分发：
     * Termux 的 bin/ 与 libexec/git-core/ 里有大量 git-* 符号链接指向 bin/git
     * （git-receive-pack、git-upload-pack 等），这些程序靠 argv[0] 的名字决定跑哪个子命令。
     * bin/git 换成脚本后，内核只把脚本路径交给解释器、名字仍在 $0 里，所以按 $0 的
     * git-<cmd> 还原成 `git <cmd>`；不还原时 push/clone 会报 "'<路径>' is not a git command"。
     */
    private static String gitShimScript(String prefix) {
        return "#!/system/bin/sh\n"
                + "# 手机服务端版：git 的 exec-path 编译期写死在 Termux 假前缀上，在兼容层里会解析到用户前缀\n"
                + "# （用户没装 git 时那里没有 libexec/git-core）。这里显式指向核心前缀，不依赖调用方传环境变量。\n"
                + "GIT_EXEC_PATH=\"" + prefix + "/libexec/git-core\"\n"
                + "GIT_TEMPLATE_DIR=\"" + prefix + "/share/git-core/templates\"\n"
                + "export GIT_EXEC_PATH GIT_TEMPLATE_DIR\n"
                + "# bin/ 与 libexec/git-core/ 里的 git-* 链接都指向本文件，靠 argv[0] 分发，这里还原成子命令。\n"
                + "name=${0##*/}\n"
                + "case \"$name\" in\n"
                + "  git-*) exec \"" + prefix + "/bin/git.bin\" \"${name#git-}\" \"$@\" ;;\n"
                + "esac\n"
                + "exec \"" + prefix + "/bin/git.bin\" \"$@\"\n";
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

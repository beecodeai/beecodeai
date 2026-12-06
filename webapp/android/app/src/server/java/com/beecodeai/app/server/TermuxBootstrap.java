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
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 内置 Termux bootstrap 的安装、升级和自愈。
 *
 * APK 里只带一份 Termux 官方 bootstrap（压成 .zip.zst，约 24 MB，解包约 91 MB）；它解包一次到
 * {@code <dataRoot>/termux/rootfs}，之后用户/AI 用 pkg/apt 装的包都进这个前缀；核心运行时目录
 * 由 APK 安装单独管理（每次新构建整棵替换），不在这里动。解包完成后跑 Termux 的 second-stage 脚本（执行 bootstrap 包的 postinst），
 * 否则 ca-certificates 之类的包是"未配置"状态，apt 装新包时会先失败。
 *
 * 启动只做一次检查：版本标记 + 关键条目（命令、库、链接、证书、软件源公钥）+ 三个命令探针。
 * 全过就不动；版本不同按全量清单对齐，自检失败按关键清单对齐——同一套写回逻辑，不判断
 * 版本方向，也不联网。用户自己装的包、HOME、etc/ 配置和 var/ 包记录都不碰。
 */
final class TermuxBootstrap {
    private static final String TAG = "BeeServerRuntime";
    private static final String ASSET_ZIP = "termux-bootstrap.zip.zst";
    private static final String ASSET_VERSION = "termux-bootstrap.version";
    /** 构建期从 zip 的 unix 权限位导出的可执行文件清单（一行一个相对路径）。 */
    private static final String ASSET_EXECUTABLES = "termux-bootstrap.exec.txt";
    /** 构建期从 zip 导出的关键条目清单：命令、库、链接、证书、软件源公钥，以及空目录（结尾带 /）。 */
    private static final String ASSET_CHECK = "termux-bootstrap.check.txt";
    /** rootfs 里 Termux 前缀的相对路径（也是 termux-exec 认的假前缀）。 */
    static final String TERMUX_PREFIX_PATH = "data/data/com.termux/files/usr";
    private static final String TERMUX_HOME_PATH = "data/data/com.termux/files/home";
    private static final String LINKS_FILE = "SYMLINKS.txt";
    /** etc/ 下只更新证书：它不是用户配置，落后会直接影响 https。 */
    private static final String TLS_CERTIFICATE = "etc/tls/cert.pem";
    private static final long SECOND_STAGE_TIMEOUT_SECONDS = 120;
    private static final long PROBE_TIMEOUT_SECONDS = 30;
    /**
     * 首次解包后固定的国内镜像条目名（来自 bootstrap 自带的 etc/termux/mirrors/chinese_mainland）。
     * 各镜像的 MAIN 路径格式不同（aliyun 没有 /apt/，BFSU/USTC/TUNA 有），只读条目里的 MAIN，不手拼。
     */
    private static final String MIRROR_FILE = "mirrors.aliyun.com";
    /**
     * 关键命令探针：包管理器、证书链、网络工具都能跑起来才算环境可用。
     * 只在这三个都失效时才整组恢复，避免把用户用 pkg upgrade 升过的基础包当成损坏。
     */
    private static final String PROBE_COMMAND =
            "dpkg --version >/dev/null 2>&1 && apt-get --version >/dev/null 2>&1 && curl --version >/dev/null 2>&1";

    interface Logger {
        void log(String line);
    }

    private TermuxBootstrap() {}

    static File termuxDir(File dataRoot) {
        return new File(dataRoot, "termux");
    }

    static File rootfsDir(File dataRoot) {
        return new File(termuxDir(dataRoot), "rootfs");
    }

    static File userPrefix(File dataRoot) {
        return new File(rootfsDir(dataRoot), TERMUX_PREFIX_PATH);
    }

    /** 确保用户 Termux 环境可用；返回用户前缀目录（失败抛 IOException）。 */
    static File ensureInstalled(Context context, File dataRoot, File runtimeRoot, Logger logger) throws IOException {
        String version = readAssetText(context, ASSET_VERSION).trim();
        if (version.isEmpty()) throw new IOException("缺少 " + ASSET_VERSION + " 资产");
        File rootfs = rootfsDir(dataRoot);
        if (!rootfs.isDirectory()) {
            installFresh(context, dataRoot, rootfs, version, logger);
        } else {
            // 老版本的环境可能没有 apt 缓存目录和 $PREFIX/tmp；自检和 apt 都依赖它们。
            ensureBaseDirs(rootfs);
            String installed = readText(new File(rootfs, ".installed"));
            boolean versionChanged = !version.equals(installed);
            long started = System.currentTimeMillis();
            File sourcesList = new File(new File(rootfs, TERMUX_PREFIX_PATH), "etc/apt/sources.list");
            boolean sourcesMissing = !sourcesList.isFile() || sourcesList.length() == 0;
            boolean healthy = !versionChanged && checkHealthy(context, runtimeRoot, rootfs, dataRoot, logger);
            if (versionChanged || !healthy) {
                String scope = versionChanged ? "全量清单" : "关键清单";
                int written = applyBaseLayer(context, rootfs, versionChanged, logger);
                if (sourcesMissing) configureMirror(rootfs, logger);
                writeText(new File(rootfs, ".installed"), version + "\n");
                logger.log("termux: 按" + scope + "对齐完成，" + written + " 个文件更新，"
                        + (System.currentTimeMillis() - started) + " ms");
                if (!checkHealthy(context, runtimeRoot, rootfs, dataRoot, logger)) {
                    logger.log("termux: 对齐后自检仍未通过，下次启动重试");
                }
            } else {
                logger.log("termux: 自检通过（" + version + "，" + (System.currentTimeMillis() - started) + " ms）");
            }
        }
        ensureSecondStage(runtimeRoot, rootfs, dataRoot, logger);
        return userPrefix(dataRoot);
    }

    /** 首次安装：解到临时目录、还原链接和权限、落位，失败不会留下半棵树。 */
    private static void installFresh(Context context, File dataRoot, File rootfs, String version, Logger logger)
            throws IOException {
        File termux = termuxDir(dataRoot);
        if (!termux.isDirectory() && !termux.mkdirs()) throw new IOException("cannot create " + termux);
        File temp = new File(termux, "rootfs.tmp-" + System.currentTimeMillis());
        deleteTree(temp);
        if (!temp.mkdirs()) throw new IOException("cannot create " + temp);
        long started = System.currentTimeMillis();
        try {
            File tempPrefix = new File(temp, TERMUX_PREFIX_PATH);
            int count = unzip(context, tempPrefix, readExecutableList(context));
            createSymlinks(tempPrefix, readLinks(tempPrefix), null, logger);
            ensureBaseDirs(temp);
            writeText(new File(temp, ".installed"), version + "\n");
            if (rootfs.exists() && !deleteTree(rootfs)) throw new IOException("cannot remove " + rootfs);
            if (!temp.renameTo(rootfs)) throw new IOException("cannot install " + rootfs);
            logger.log("termux: bootstrap " + version + " 解包完成（" + count + " 个文件，"
                    + (System.currentTimeMillis() - started) + " ms）");
            configureMirror(rootfs, logger);
        } catch (IOException error) {
            deleteTree(temp);
            throw error;
        }
    }

    /**
     * 按 APK 里的 bootstrap 把基础文件对齐回来。
     *
     * full=true（版本变了）比全量清单；full=false（自检没过）只比关键清单。两种情况都只写内容
     * 不同的文件，临时文件 + rename 原子替换；etc/ 只更新证书，var/、HOME、用户装的包都不碰
     * （目录条目只补建缺失的，用来恢复 bootstrap 里的空目录）。返回更新的文件数。
     */
    private static int applyBaseLayer(Context context, File rootfs, boolean full, Logger logger) throws IOException {
        File prefix = new File(rootfs, TERMUX_PREFIX_PATH);
        if (!prefix.isDirectory() && !prefix.mkdirs()) throw new IOException("cannot create " + prefix);
        Set<String> check = full ? null : readCheckList(context);
        Set<String> executables = readExecutableList(context);
        List<String> rewrite = new ArrayList<>();
        List<String> chmodOnly = new ArrayList<>();
        String linksText = null;

        try (ZipInputStream zip = openBootstrap(context)) {
            for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
                String name = entry.getName();
                if (name.isEmpty()) {
                    zip.closeEntry();
                    continue;
                }
                if (name.endsWith("/")) {
                    // bootstrap 里的空目录也是基础层的一部分（apt.conf.d、var/lib/dpkg/updates 等）：
                    // 目录条目在打包时保留，这里按条目补建，缺目录时 apt 会整组报错。
                    File dir = new File(prefix, name);
                    if (!dir.isDirectory()) mkdirs(dir, true);
                    zip.closeEntry();
                    continue;
                }
                if (LINKS_FILE.equals(name)) {
                    linksText = readString(zip);
                    zip.closeEntry();
                    continue;
                }
                if (!wanted(name, full, check)) {
                    zip.closeEntry();
                    continue;
                }
                File target = new File(prefix, name);
                // 全量对齐只补缺失的用户配置：etc/ 下已存在的文件一律不动（证书除外，它要跟着更新），
                // 否则会把用户改过的镜像/登录配置盖回默认值。
                if (full && name.startsWith("etc/") && !TLS_CERTIFICATE.equals(name)
                        && target.isFile() && target.length() > 0) {
                    zip.closeEntry();
                    continue;
                }
                boolean executable = executables.contains(name);
                if (sameContent(zip, target, entry.getSize())) {
                    if (executable && !target.canExecute()) chmodOnly.add(name);
                } else {
                    rewrite.add(name);
                }
                zip.closeEntry();
            }
        }

        if (!rewrite.isEmpty()) {
            Set<String> remaining = new HashSet<>(rewrite);
            byte[] buffer = new byte[128 * 1024];
            try (ZipInputStream zip = openBootstrap(context)) {
                for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
                    String name = entry.getName();
                    if (!remaining.remove(name)) {
                        zip.closeEntry();
                        continue;
                    }
                    writeFile(prefix, name, zip, executables.contains(name), buffer);
                }
            }
            if (!remaining.isEmpty()) {
                throw new IOException("bootstrap 缺少文件：" + remaining.iterator().next());
            }
        }
        for (String name : chmodOnly) chmod(new File(prefix, name), 0700);
        if (linksText != null) createSymlinks(prefix, linksText, full ? null : check, logger);
        return rewrite.size() + chmodOnly.size();
    }

    private static boolean wanted(String name, boolean full, Set<String> check) {
        if (!full) return check != null && check.contains(name);
        return !name.startsWith("var/");
    }

    /** 启动自检：关键条目都在、不是空文件，空目录都在，三个命令跑得起来。 */
    private static boolean checkHealthy(Context context, File runtimeRoot, File rootfs, File dataRoot, Logger logger) {
        File prefix = new File(rootfs, TERMUX_PREFIX_PATH);
        Set<String> check = readCheckList(context);
        if (check.isEmpty()) {
            logger.log("termux: 缺少关键条目清单，跳过自检");
            return true;
        }
        for (String name : check) {
            File file = new File(prefix, name);
            if (name.endsWith("/")) {
                // 空目录没有文件路径隐含它；打包丢了目录条目时只能在这里发现（apt 会整组报错）。
                if (!file.isDirectory()) {
                    logger.log("termux: 自检缺目录 " + name);
                    return false;
                }
            } else if (Files.isSymbolicLink(file.toPath())) {
                if (!linkResolves(rootfs, file)) {
                    logger.log("termux: 自检链接解析失败 " + name);
                    return false;
                }
            } else if (!file.isFile() || file.length() == 0) {
                logger.log("termux: 自检缺文件 " + name);
                return false;
            }
        }
        return probe(runtimeRoot, rootfs, dataRoot, logger);
    }

    /**
     * 宿主侧判断链接能否解析。
     *
     * 链接目标可能是绝对假前缀（/data/data/com.termux/files/usr/...），在宿主上不存在、只在
     * guest 里有效，所以映射回 rootfs 再判；/system 这类系统绝对路径由 proot 提供，宿主不判；
     * 相对路径按链接所在目录解析。
     */
    private static boolean linkResolves(File rootfs, File link) {
        try {
            String target = Files.readSymbolicLink(link.toPath()).toString();
            String fake = "/data/data/com.termux/files/";
            File resolved;
            if (target.startsWith("/")) {
                if (!target.startsWith(fake)) return true;
                // 去掉开头的 /，在 rootfs 下还原同一个绝对路径。
                resolved = new File(rootfs, target.substring(1));
            } else {
                resolved = new File(link.getParentFile(), target);
            }
            return resolved.exists();
        } catch (Exception error) {
            return false;
        }
    }

    private static boolean probe(File runtimeRoot, File rootfs, File dataRoot, Logger logger) {
        List<String> command = prootCommand(runtimeRoot, rootfs, dataRoot,
                "/" + TERMUX_PREFIX_PATH + "/bin/bash", "-c", PROBE_COMMAND);
        if (command == null) {
            logger.log("termux: 缺 proot/loader/bash，跳过命令自检");
            appendTermuxLog(dataRoot, "termux: 缺 proot/loader/bash，跳过命令自检");
            return false;
        }
        ProcessBuilder builder = new ProcessBuilder(command);
        configureProotEnvironment(builder, runtimeRoot, dataRoot);
        // 每次启动都跑一次，结果必须落一行：成功时命令本身静默，不写就永远是 0 字节。
        int code = runStamped(builder, dataRoot, PROBE_TIMEOUT_SECONDS);
        if (code == 0) {
            appendTermuxLog(dataRoot, "termux: 自检通过（dpkg/apt/curl）");
            return true;
        }
        if (code == -1) {
            logger.log("termux: 命令自检超时（" + PROBE_TIMEOUT_SECONDS + "s）");
            appendTermuxLog(dataRoot, "termux: 自检超时（" + PROBE_TIMEOUT_SECONDS + "s）");
            return false;
        }
        if (code == -2) return false;
        appendTermuxLog(dataRoot, "termux: 自检失败，退出码 " + code);
        return false;
    }

    /** 运行环境相关的日志统一进 data/termux.log（安装输出 + 每次启动的自检结果）。 */
    private static void appendTermuxLog(File dataRoot, String line) {
        try (FileOutputStream out = new FileOutputStream(new File(dataRoot, "termux.log"), true)) {
            out.write((LogTimestamp.stamp(line) + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (IOException error) {
            Log.w(TAG, "termux: write termux.log failed", error);
        }
    }

    /**
     * 跑一个短生命周期子进程（命令自检 / second stage），输出逐行加时间戳追加进 termux.log。
     *
     * 为什么走 pipe 而不是 Redirect.appendTo：重定向写出的行拿不到时间戳，而这两段正好是
     * 排查环境准备失败时唯一要看的东西。返回退出码；超时 -1（已强杀）、启动失败 -2。
     */
    private static int runStamped(ProcessBuilder builder, File dataRoot, long timeoutSeconds) {
        builder.redirectErrorStream(true);
        try {
            Process process = builder.start();
            Thread reader = new Thread(() -> {
                try (BufferedReader input = new BufferedReader(
                        new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                    for (String line; (line = input.readLine()) != null; ) {
                        appendTermuxLog(dataRoot, line);
                    }
                } catch (IOException ignored) {
                    // 进程被强杀时读流会抛；已经写出去的行保留，不再补写。
                }
            }, "termux-log-reader");
            reader.setDaemon(true);
            reader.start();
            if (!process.waitFor(timeoutSeconds, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                return -1;
            }
            reader.join(2000);
            return process.exitValue();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return -1;
        } catch (Throwable error) {
            appendTermuxLog(dataRoot, "termux: 子进程启动失败 " + error);
            return -2;
        }
    }

    /** 固定国内镜像：读 bootstrap 镜条目里的 MAIN 写 sources.list。只在首次安装时做。 */
    private static void configureMirror(File rootfs, Logger logger) {
        File prefix = new File(rootfs, TERMUX_PREFIX_PATH);
        File mirror = new File(prefix, "etc/termux/mirrors/chinese_mainland/" + MIRROR_FILE);
        if (!mirror.isFile()) {
            logger.log("termux: 缺少镜像条目 " + MIRROR_FILE + "，保持 bootstrap 默认源");
            return;
        }
        String main = null;
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(new FileInputStream(mirror), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String trimmed = line.trim();
                if (!trimmed.startsWith("MAIN=")) continue;
                main = trimmed.substring("MAIN=".length()).trim();
                if (main.length() >= 2 && main.startsWith("\"") && main.endsWith("\"")) {
                    main = main.substring(1, main.length() - 1);
                }
                break;
            }
        } catch (IOException error) {
            logger.log("termux: 读镜像条目失败 " + error);
            return;
        }
        if (main == null || !main.startsWith("https://")) {
            logger.log("termux: 镜像条目没有可用的 MAIN，保持默认源");
            return;
        }
        try {
            writeText(new File(prefix, "etc/apt/sources.list"), "deb " + main + " stable main\n");
            logger.log("termux: pkg 源固定为 " + main);
        } catch (IOException error) {
            logger.log("termux: 写 sources.list 失败 " + error);
        }
    }

    /** second stage 只跑一次：用独立 marker 记录，失败也记下来（apt 之后仍会补 configure）。 */
    private static void ensureSecondStage(File runtimeRoot, File rootfs, File dataRoot, Logger logger) {
        File marker = new File(rootfs, ".second-stage");
        if (marker.isFile()) return;
        int code = runSecondStage(runtimeRoot, rootfs, dataRoot, logger);
        try {
            writeText(marker, code + "\n");
        } catch (IOException error) {
            logger.log("termux: 写 second-stage marker 失败 " + error);
        }
    }

    private static String readAssetText(Context context, String name) throws IOException {
        AssetManager assets = context.getAssets();
        try (InputStream in = assets.open(name)) {
            return new String(readAll(in), StandardCharsets.UTF_8);
        }
    }

    private static Set<String> readCheckList(Context context) {
        Set<String> paths = new HashSet<>();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                context.getAssets().open(ASSET_CHECK), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String name = line.trim();
                if (!name.isEmpty()) paths.add(name);
            }
        } catch (IOException error) {
            Log.w(TAG, "termux: 读关键条目清单失败", error);
        }
        return paths;
    }

    /**
     * 可执行文件清单：bootstrap 里 apt methods、gawk 插件等大量可执行文件不在 bin/ 下，
     * 只按目录猜会让 apt 拉 https 时 Permission denied。清单在构建期从 zip 的 unix 权限位导出。
     */
    private static Set<String> readExecutableList(Context context) {
        Set<String> executables = new HashSet<>();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                context.getAssets().open(ASSET_EXECUTABLES), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String name = line.trim();
                if (!name.isEmpty()) executables.add(name);
            }
        } catch (IOException error) {
            Log.w(TAG, "termux: 读可执行清单失败（全部按不可执行处理）", error);
        }
        return executables;
    }

    private static ZipInputStream openBootstrap(Context context) throws IOException {
        return new ZipInputStream(new BufferedInputStream(
                RuntimeInstaller.openZstdAsset(context.getAssets(), ASSET_ZIP), 128 * 1024));
    }

    private static int unzip(Context context, File prefix, Set<String> executables) throws IOException {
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

    private static boolean containsParent(String name) {
        for (String part : name.split("/")) {
            if (part.equals("..")) return true;
        }
        return false;
    }

    /** 内容相同就不写；大小不同直接判不同，调用方负责 closeEntry 跳过剩余数据。 */
    private static boolean sameContent(InputStream in, File file, long expected) throws IOException {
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

    private static int readAtMost(InputStream in, byte[] buffer) throws IOException {
        int total = 0;
        while (total < buffer.length) {
            int read = in.read(buffer, total, buffer.length - total);
            if (read < 0) break;
            total += read;
        }
        return total;
    }

    /** 临时文件 + rename：正在跑的进程仍用旧 inode，中断也不会留下半个文件。 */
    private static void writeFile(File prefix, String name, InputStream in, boolean executable, byte[] buffer)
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
    private static String readLinks(File prefix) {
        File links = new File(prefix, LINKS_FILE);
        if (!links.isFile()) return "";
        try {
            return new String(Files.readAllBytes(links.toPath()), StandardCharsets.UTF_8);
        } catch (IOException error) {
            Log.w(TAG, "termux: read " + LINKS_FILE + " failed", error);
            return "";
        }
    }

    /**
     * 建链接。allowed 为 null 时全建，否则只建清单里的（自检失败时的关键清单）。
     *
     * Termux 的部分链接写死假前缀（例如 apt 的 trusted.gpg.d -> share/termux-keyring）。
     * 相对目标照建；绝对目标只允许落在 Termux 前缀里，其余跳过。
     */
    private static void createSymlinks(File prefix, String linksText, Set<String> allowed, Logger logger) {
        if (linksText == null || linksText.isEmpty()) {
            logger.log("termux: 没有 " + LINKS_FILE + "，跳过符号链接");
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
                if (failed <= 3) Log.w(TAG, "termux: cannot symlink " + linkPath + " -> " + target, error);
            }
        }
        logger.log("termux: 符号链接 " + created + " 个" + (failed == 0 ? "" : "，失败 " + failed));
    }

    private static void mkdirs(File dir, boolean chmod) throws IOException {
        if (dir == null) return;
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
        if (chmod) chmod(dir, 0700);
    }

    /** Termux app 会建这几个目录；bootstrap zip 里没有，apt 缺 cache/apt/archives/partial 会直接失败。 */
    private static void ensureBaseDirs(File rootfs) throws IOException {
        mkdirs(new File(rootfs, "data/data/com.termux/cache/apt/archives/partial"), true);
        mkdirs(new File(rootfs, TERMUX_HOME_PATH), true);
        mkdirs(new File(rootfs, TERMUX_PREFIX_PATH + "/tmp"), true);
    }

    private static void chmod(File file, int mode) {
        try {
            Os.chmod(file.getAbsolutePath(), mode);
        } catch (Exception error) {
            Log.w(TAG, "termux: chmod failed " + file + " " + mode, error);
        }
    }

    /**
     * Termux 的 second stage：执行 bootstrap 包里的 postinst。失败只记日志，不阻断启动；
     * apt 装包时 dpkg 仍会补跑未配置的包。
     */
    private static int runSecondStage(File runtimeRoot, File rootfs, File dataRoot, Logger logger) {
        File script = new File(rootfs, TERMUX_PREFIX_PATH + "/etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh");
        if (!script.isFile()) {
            logger.log("termux: 没有 second-stage 脚本，跳过");
            return 0;
        }
        List<String> command = prootCommand(runtimeRoot, rootfs, dataRoot,
                "/" + TERMUX_PREFIX_PATH + "/bin/bash",
                "/" + TERMUX_PREFIX_PATH + "/etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh");
        if (command == null) {
            logger.log("termux: 缺 proot/loader/bash，跳过 second stage");
            return 0;
        }
        ProcessBuilder builder = new ProcessBuilder(command);
        configureProotEnvironment(builder, runtimeRoot, dataRoot);
        appendTermuxLog(dataRoot, "termux: second stage 开始");
        int code = runStamped(builder, dataRoot, SECOND_STAGE_TIMEOUT_SECONDS);
        if (code == -1) {
            logger.log("termux: second stage 超时（" + SECOND_STAGE_TIMEOUT_SECONDS + "s），已放弃");
            appendTermuxLog(dataRoot, "termux: second stage 超时（" + SECOND_STAGE_TIMEOUT_SECONDS + "s）");
            return 124;
        }
        if (code == -2) {
            logger.log("termux: second stage 启动失败");
            return 125;
        }
        logger.log("termux: second stage 结束，退出码 " + code + "（输出见 termux.log）");
        appendTermuxLog(dataRoot, "termux: second stage 结束，退出码 " + code);
        return code;
    }

    /**
     * 组装 proot 命令（不含环境变量）。缺 proot/loader/guest bash 时返回 null。
     * tail 是 guest 侧要执行的程序与参数。
     */
    private static List<String> prootCommand(File runtimeRoot, File rootfs, File dataRoot, String... tail) {
        File proot = new File(runtimeRoot, "usr/bin/proot");
        File loader = new File(runtimeRoot, "usr/libexec/proot/loader");
        File guestBash = new File(rootfs, TERMUX_PREFIX_PATH + "/bin/bash");
        if (!proot.isFile() || !loader.isFile() || !guestBash.isFile()) return null;
        List<String> command = new ArrayList<>();
        command.add(proot.getAbsolutePath());
        command.add("--kill-on-exit");
        command.add("-r");
        command.add(rootfs.getAbsolutePath());
        for (String dir : new String[]{"/system", "/dev", "/proc", "/sys", "/apex", "/vendor", "/product", "/odm"}) {
            if (!new File(dir).isDirectory()) continue;
            command.add("-b");
            command.add(dir + ":" + dir);
        }
        // Android 12+ 的 linker 要读这个文件；目录本身对 App 不可读，只能绑文件。
        File linkerConfig = new File("/linkerconfig/ld.config.txt");
        if (linkerConfig.isFile()) {
            command.add("-b");
            command.add(linkerConfig.getAbsolutePath() + ":" + linkerConfig.getAbsolutePath());
        }
        File hostHome = new File(dataRoot, "home");
        hostHome.mkdirs();
        command.add("-b");
        command.add(hostHome.getAbsolutePath() + ":/" + TERMUX_HOME_PATH);
        command.add("-w");
        command.add("/");
        command.addAll(Arrays.asList(tail));
        return command;
    }

    private static void configureProotEnvironment(ProcessBuilder builder, File runtimeRoot, File dataRoot) {
        File loader = new File(runtimeRoot, "usr/libexec/proot/loader");
        // 只去掉宿主侧会干扰 guest 的两个变量，其余环境（ANDROID_* 等）保留：proot 启动期要用。
        builder.environment().remove("LD_PRELOAD");
        builder.environment().remove("LD_LIBRARY_PATH");
        builder.environment().put("PROOT_LOADER", loader.getAbsolutePath());
        builder.environment().put("PROOT_TMP_DIR", new File(dataRoot, "tmp").getAbsolutePath());
        builder.environment().put("PATH", "/" + TERMUX_PREFIX_PATH + "/bin:/system/bin");
        builder.environment().put("PREFIX", "/" + TERMUX_PREFIX_PATH);
        builder.environment().put("HOME", "/" + TERMUX_HOME_PATH);
        builder.environment().put("TMPDIR", "/" + TERMUX_PREFIX_PATH + "/tmp");
        builder.environment().put("LANG", "en_US.UTF-8");
    }

    private static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8 * 1024];
        int length;
        while ((length = in.read(buffer)) > 0) out.write(buffer, 0, length);
        return out.toByteArray();
    }

    private static String readString(InputStream in) throws IOException {
        return new String(readAll(in), StandardCharsets.UTF_8);
    }

    static String readText(File file) {
        if (!file.isFile()) return "";
        try {
            return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
        } catch (IOException error) {
            return "";
        }
    }

    private static void writeText(File file, String content) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file, false)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static boolean deleteTree(File file) {
        if (file == null || !file.exists()) return true;
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteTree(child);
        }
        return file.delete();
    }
}

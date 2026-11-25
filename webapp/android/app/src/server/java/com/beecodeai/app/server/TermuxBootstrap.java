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
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 内置 Termux bootstrap 的首次解包。
 *
 * APK 里带的是 Termux 官方 bootstrap zip（约 33 MB，解包约 91 MB）；它只解包一次到
 * {@code <dataRoot>/termux/rootfs}，之后用户/AI 用 pkg/apt 装的包都进这个前缀，核心运行时
 * 目录保持不变。解包完成后跑 Termux 的 second-stage 脚本（执行 bootstrap 包的 postinst），
 * 否则 ca-certificates 之类的包是"未配置"状态，apt 装新包时会先失败。
 *
 * 升级策略：marker 里记 bootstrap 版本；版本不同不覆盖用户前缀（覆盖会丢用户装的包和
 * dpkg 数据库），只在日志里写明保留旧环境。首次解包用临时目录 + rename，失败不会留下
 * 半棵树。
 */
final class TermuxBootstrap {
    private static final String TAG = "BeeServerRuntime";
    private static final String ASSET_ZIP = "termux-bootstrap.zip";
    private static final String ASSET_VERSION = "termux-bootstrap.version";
    /** 构建期从 zip 的 unix 权限位导出的可执行文件清单（一行一个相对路径）。 */
    private static final String ASSET_EXECUTABLES = "termux-bootstrap.exec.txt";
    /** rootfs 里 Termux 前缀的相对路径（也是 termux-exec 认的假前缀）。 */
    static final String TERMUX_PREFIX_PATH = "data/data/com.termux/files/usr";
    private static final String TERMUX_HOME_PATH = "data/data/com.termux/files/home";
    private static final long SECOND_STAGE_TIMEOUT_SECONDS = 120;
    /**
     * 首次解包后固定的国内镜像条目名（来自 bootstrap 自带的 etc/termux/mirrors/chinese_mainland）。
     * 各镜像的 MAIN 路径格式不同（aliyun 没有 /apt/，BFSU/USTC/TUNA 有），只读条目里的 MAIN，不手拼。
     */
    private static final String MIRROR_FILE = "mirrors.aliyun.com";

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

    /**
     * 确保用户 Termux 环境已解包；返回用户前缀目录（失败抛 IOException）。
     * 已经有可用环境时直接返回，不做任何覆盖。
     */
    static File ensureInstalled(Context context, File dataRoot, File runtimeRoot, Logger logger) throws IOException {
        String version = readAssetText(context, ASSET_VERSION).trim();
        if (version.isEmpty()) throw new IOException("缺少 " + ASSET_VERSION + " 资产");
        File rootfs = rootfsDir(dataRoot);
        File prefix = userPrefix(dataRoot);
        File marker = new File(rootfs, ".installed");
        String installed = readText(marker);

        if (rootfs.isDirectory()) {
            boolean complete = new File(prefix, "bin/bash").isFile();
            if (version.equals(installed)) {
                ensureSecondStage(runtimeRoot, rootfs, dataRoot, logger);
                return prefix;
            }
            if (complete) {
                if (installed.isEmpty()) writeText(marker, version + "\n");
                logger.log("termux: 已有用户环境（" + (installed.isEmpty() ? "unknown" : installed)
                        + "），保留用户已装包，不重新解包 " + version);
                ensureSecondStage(runtimeRoot, rootfs, dataRoot, logger);
                return prefix;
            }
            logger.log("termux: 发现不完整的用户环境，重新解包");
            deleteTree(rootfs);
        }

        File termux = termuxDir(dataRoot);
        if (!termux.isDirectory() && !termux.mkdirs()) throw new IOException("cannot create " + termux);
        File temp = new File(termux, "rootfs.tmp-" + System.currentTimeMillis());
        deleteTree(temp);
        if (!temp.mkdirs()) throw new IOException("cannot create " + temp);
        long started = System.currentTimeMillis();
        try {
            File tempPrefix = new File(temp, TERMUX_PREFIX_PATH);
            int count = unzip(context, tempPrefix, readExecutableList(context));
            createSymlinks(tempPrefix, logger);
            // Termux app 会建这几个目录；bootstrap zip 里没有，apt 缺 cache/apt/archives/partial 会直接失败。
            mkdirs(new File(temp, "data/data/com.termux/cache/apt/archives/partial"), true);
            mkdirs(new File(temp, TERMUX_HOME_PATH), true);
            writeText(new File(temp, ".installed"), version + "\n");
            if (rootfs.exists() && !deleteTree(rootfs)) throw new IOException("cannot remove " + rootfs);
            if (!temp.renameTo(rootfs)) throw new IOException("cannot install " + rootfs);
            logger.log("termux: bootstrap " + version + " 解包完成（" + count + " 个文件，"
                    + (System.currentTimeMillis() - started) + " ms）");
            // 首次解包时固定国内镜像；已有用户环境（含用户自己改过的源）不动。
            configureMirror(rootfs, logger);
        } catch (IOException error) {
            deleteTree(temp);
            throw error;
        }
        ensureSecondStage(runtimeRoot, rootfs, dataRoot, logger);
        return prefix;
    }

    /**
     * 固定国内镜像：读 bootstrap 镜条目里的 MAIN 写 sources.list。
     * 配合 App 注入的 TERMUX_PKG_NO_MIRROR_SELECT=1，pkg 不会再测速改选到不可达镜像。
     */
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

    private static int unzip(Context context, File prefix, Set<String> executables) throws IOException {
        if (!prefix.isDirectory() && !prefix.mkdirs()) throw new IOException("cannot create " + prefix);
        int count = 0;
        byte[] buffer = new byte[128 * 1024];
        try (ZipInputStream zip = new ZipInputStream(new BufferedInputStream(
                context.getAssets().open(ASSET_ZIP), 128 * 1024))) {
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

    /** SYMLINKS.txt 每行是 "target←link"（link 相对 prefix，可能带 ./）。 */
    private static void createSymlinks(File prefix, Logger logger) {
        File links = new File(prefix, "SYMLINKS.txt");
        if (!links.isFile()) {
            logger.log("termux: 没有 SYMLINKS.txt，跳过符号链接");
            return;
        }
        int created = 0;
        int failed = 0;
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                Files.newInputStream(links.toPath()), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                int split = line.indexOf('\u2190');
                if (split <= 0) continue;
                String target = line.substring(0, split);
                String linkPath = line.substring(split + 1);
                if (linkPath.startsWith("/") || linkPath.contains("..")) continue;
                // Termux 的部分链接写死假前缀（例如 apt 的 trusted.gpg.d -> share/termux-keyring）。
                // 相对目标照建；绝对目标只允许落在 Termux 前缀里，其余跳过。
                if (target.startsWith("/") && !target.startsWith("/data/data/com.termux/files/")) continue;
                if (linkPath.startsWith("./")) linkPath = linkPath.substring(2);
                File link = new File(prefix, linkPath);
                mkdirs(link.getParentFile(), true);
                try {
                    if (link.exists()) Files.delete(link.toPath());
                    Os.symlink(target, link.getAbsolutePath());
                    created++;
                } catch (Exception error) {
                    failed++;
                    if (failed <= 3) Log.w(TAG, "termux: cannot symlink " + linkPath + " -> " + target, error);
                }
            }
        } catch (Exception error) {
            Log.w(TAG, "termux: read SYMLINKS.txt failed", error);
        }
        logger.log("termux: 符号链接 " + created + " 个" + (failed == 0 ? "" : "，失败 " + failed));
    }

    private static void mkdirs(File dir, boolean chmod) throws IOException {
        if (dir == null) return;
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
        if (chmod) chmod(dir, 0700);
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
        File guestBash = new File(rootfs, TERMUX_PREFIX_PATH + "/bin/bash");
        File proot = new File(runtimeRoot, "usr/bin/proot");
        File loader = new File(runtimeRoot, "usr/libexec/proot/loader");
        if (!script.isFile()) {
            logger.log("termux: 没有 second-stage 脚本，跳过");
            return 0;
        }
        if (!proot.isFile() || !loader.isFile() || !guestBash.isFile()) {
            logger.log("termux: 缺 proot/loader/bash，跳过 second stage");
            return 0;
        }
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
        // 用 guest bash 执行脚本：bootstrap 里的 etc/*.sh 没有可执行位（解包时只给 bin/libexec）。
        command.add("/" + TERMUX_PREFIX_PATH + "/bin/bash");
        command.add("/" + TERMUX_PREFIX_PATH + "/etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh");

        ProcessBuilder builder = new ProcessBuilder(command);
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
        builder.redirectErrorStream(true);
        File output = new File(dataRoot, "termux-second-stage.log");
        builder.redirectOutput(ProcessBuilder.Redirect.appendTo(output));
        try {
            Process process = builder.start();
            if (!process.waitFor(SECOND_STAGE_TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                logger.log("termux: second stage 超时（" + SECOND_STAGE_TIMEOUT_SECONDS + "s），已放弃");
                return 124;
            }
            int code = process.exitValue();
            logger.log("termux: second stage 结束，退出码 " + code + "（输出见 " + output.getName() + "）");
            return code;
        } catch (Throwable error) {
            logger.log("termux: second stage 启动失败 " + error);
            return 125;
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8 * 1024];
        int length;
        while ((length = in.read(buffer)) > 0) out.write(buffer, 0, length);
        return out.toByteArray();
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

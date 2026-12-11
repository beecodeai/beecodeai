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

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import java.util.concurrent.TimeUnit;

/**
 * 内置 Termux bootstrap 的安装、升级和自愈。
 *
 * APK 里只带一份 Termux 官方 bootstrap（转成 .tar.zst，约 23 MB，解包约 91 MB）；它解包一次到
 * {@code <dataRoot>/termux/rootfs}，之后用户/AI 用 pkg/apt 装的包都进这个前缀；核心运行时目录
 * 由 APK 安装单独管理（每次新构建整棵替换），不在这里动。解包完成后跑 Termux 的 second-stage 脚本（执行 bootstrap 包的 postinst），
 * 否则 ca-certificates 之类的包是"未配置"状态，apt 装新包时会先失败。
 *
 * 启动只做一次检查：版本标记 + 关键条目（命令、库、链接、证书、软件源公钥）+ 三个命令探针。
 * 全过就不动；版本不同按全量清单对齐，自检失败按关键清单对齐——同一套写回逻辑，不判断
 * 版本方向，也不联网。用户自己装的包、HOME、etc/ 配置和 var/ 包记录都不碰。
 */
final class TermuxBootstrap {
    static final String TAG = "BeeServerRuntime";
    static final String ASSET_ARCHIVE = "termux-bootstrap.tar.zst";
    static final String ASSET_VERSION = "termux-bootstrap.version";
    /** 构建期从 zip 的 unix 权限位导出的可执行文件清单（一行一个相对路径）。 */

    /** 构建期从 zip 导出的关键条目清单：命令、库、链接、证书、软件源公钥，以及空目录（结尾带 /）。 */
    static final String ASSET_CHECK = "termux-bootstrap.check.txt";
    /** rootfs 里 Termux 前缀的相对路径（也是 termux-exec 认的假前缀）。 */
    static final String TERMUX_PREFIX_PATH = "data/data/com.termux/files/usr";
    static final String TERMUX_HOME_PATH = "data/data/com.termux/files/home";

    /** etc/ 下只更新证书：它不是用户配置，落后会直接影响 https。 */
    static final String TLS_CERTIFICATE = "etc/tls/cert.pem";
    static final long SECOND_STAGE_TIMEOUT_SECONDS = 120;
    static final long PROBE_TIMEOUT_SECONDS = 30;
    /**
     * 首次解包后固定的国内镜像条目名（来自 bootstrap 自带的 etc/termux/mirrors/chinese_mainland）。
     * 各镜像的 MAIN 路径格式不同（aliyun 没有 /apt/，BFSU/USTC/TUNA 有），只读条目里的 MAIN，不手拼。
     */
    private static final String MIRROR_FILE = "mirrors.aliyun.com";
    /**
     * 关键命令探针：包管理器、证书链、网络工具都能跑起来才算环境可用。
     * 只在这三个都失效时才整组恢复，避免把用户用 pkg upgrade 升过的基础包当成损坏。
     */
    static final String PROBE_COMMAND =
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
        String version = TermuxArchive.readAssetText(context, ASSET_VERSION).trim();
        if (version.isEmpty()) throw new IOException("缺少 " + ASSET_VERSION + " 资产");
        File rootfs = rootfsDir(dataRoot);
        if (!rootfs.isDirectory()) {
            installFresh(context, dataRoot, rootfs, version, logger);
        } else {
            // 老版本的环境可能没有 apt 缓存目录和 $PREFIX/tmp；自检和 apt 都依赖它们。
            TermuxArchive.ensureBaseDirs(rootfs);
            String installed = readText(new File(rootfs, ".installed"));
            boolean versionChanged = !version.equals(installed);
            long started = System.currentTimeMillis();
            File sourcesList = new File(new File(rootfs, TERMUX_PREFIX_PATH), "etc/apt/sources.list");
            boolean sourcesMissing = !sourcesList.isFile() || sourcesList.length() == 0;
            boolean healthy = !versionChanged && TermuxHealth.checkHealthy(context, runtimeRoot, rootfs, dataRoot, logger);
            if (versionChanged || !healthy) {
                String scope = versionChanged ? "全量清单" : "关键清单";
                int written = applyBaseLayer(context, rootfs, versionChanged, logger);
                if (sourcesMissing) configureMirror(rootfs, logger);
                writeText(new File(rootfs, ".installed"), version + "\n");
                logger.log("termux: 按" + scope + "对齐完成，" + written + " 个文件更新，"
                        + (System.currentTimeMillis() - started) + " ms");
                if (!TermuxHealth.checkHealthy(context, runtimeRoot, rootfs, dataRoot, logger)) {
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
            // tar 自带软链与权限位：一次解包就把文件、目录、链接都落好，没有单独的建链步骤。
            int count = TermuxArchive.unzip(context, tempPrefix);
            TermuxArchive.ensureBaseDirs(temp);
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
        Set<String> check = full ? null : TermuxArchive.readCheckList(context);
        List<String> rewrite = new ArrayList<>();
        List<String> chmodOnly = new ArrayList<>();
        int links = 0;

        try (TarArchiveInputStream archive = TermuxArchive.openBootstrap(context)) {
            for (TarArchiveEntry entry; (entry = archive.getNextTarEntry()) != null; ) {
                String name = TermuxArchive.entryPath(entry.getName(), "bootstrap");
                if (name.isEmpty()) continue;
                if (entry.isDirectory()) {
                    // bootstrap 里的空目录也是基础层的一部分（apt.conf.d、var/lib/dpkg/updates 等）：
                    // 目录条目在打包时保留，这里按条目补建，缺目录时 apt 会整组报错。
                    File dir = new File(prefix, name);
                    if (!dir.isDirectory()) TermuxArchive.mkdirs(dir, true);
                    continue;
                }
                if (!wanted(name, full, check)) continue;
                if (entry.isSymbolicLink()) {
                    // 软链是归档条目：目标一致就跳过，类型不对或目标变了才删了重建。
                    // 非 full 时只处理关键清单里的，避免每次自检都重建 1213 条。
                    if (sameLink(new File(prefix, name), entry.getLinkName())) continue;
                    TermuxArchive.createBootstrapSymlink(prefix, name, entry.getLinkName());
                    links++;
                    continue;
                }
                if (!entry.isFile()) continue;
                File target = new File(prefix, name);
                // 全量对齐只补缺失的用户配置：etc/ 下已存在的文件一律不动（证书除外，它要跟着更新），
                // 否则会把用户改过的镜像/登录配置盖回默认值。
                if (full && name.startsWith("etc/") && !TLS_CERTIFICATE.equals(name)
                        && target.isFile() && target.length() > 0) {
                    continue;
                }
                boolean executable = (entry.getMode() & 0111) != 0;
                if (TermuxArchive.sameContent(archive, target, entry.getSize())) {
                    if (executable && !target.canExecute()) chmodOnly.add(name);
                } else {
                    rewrite.add(name);
                }
            }
        }

        if (!rewrite.isEmpty()) {
            Set<String> remaining = new HashSet<>(rewrite);
            byte[] buffer = new byte[128 * 1024];
            try (TarArchiveInputStream archive = TermuxArchive.openBootstrap(context)) {
                for (TarArchiveEntry entry; (entry = archive.getNextTarEntry()) != null; ) {
                    String name = TermuxArchive.entryPath(entry.getName(), "bootstrap");
                    if (!remaining.remove(name)) continue;
                    boolean executable = (entry.getMode() & 0111) != 0;
                    TermuxArchive.writeFile(prefix, name, archive, executable, buffer);
                }
            }
            if (!remaining.isEmpty()) {
                throw new IOException("bootstrap 缺少文件：" + remaining.iterator().next());
            }
        }
        for (String name : chmodOnly) TermuxArchive.chmod(new File(prefix, name), 0700);
        return rewrite.size() + chmodOnly.size() + links;
    }

    /** 现有软链是否已经是这个目标；类型不对（普通文件/不存在）也算不一致。 */
    private static boolean sameLink(File link, String target) {
        try {
            if (!Files.isSymbolicLink(link.toPath())) return false;
            return target.equals(Files.readSymbolicLink(link.toPath()).toString());
        } catch (IOException error) {
            return false;
        }
    }

    private static boolean wanted(String name, boolean full, Set<String> check) {
        if (!full) return check != null && check.contains(name);
        return !name.startsWith("var/");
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
        int code = TermuxProot.runSecondStage(runtimeRoot, rootfs, dataRoot, logger);
        try {
            writeText(marker, code + "\n");
        } catch (IOException error) {
            logger.log("termux: 写 second-stage marker 失败 " + error);
        }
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

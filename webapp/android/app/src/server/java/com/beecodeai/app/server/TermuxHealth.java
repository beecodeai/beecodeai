package com.beecodeai.app.server;

import android.content.Context;

import java.io.File;
import java.nio.file.Files;
import java.util.List;
import java.util.Set;

/**
 * Termux 环境自检：关键条目在不在（文件 / 空目录 / 可解析的链接），三个命令跑不跑得起来。
 *
 * <p>判据只回答「这套环境还能不能用」，修复动作留给 TermuxBootstrap 按清单对齐。
 */
final class TermuxHealth {

    private TermuxHealth() {}

    /** 启动自检：关键条目都在、不是空文件，空目录都在，三个命令跑得起来。 */
    static boolean checkHealthy(Context context, File runtimeRoot, File rootfs, File dataRoot, TermuxBootstrap.Logger logger) {
        File prefix = new File(rootfs, TermuxBootstrap.TERMUX_PREFIX_PATH);
        Set<String> check = TermuxArchive.readCheckList(context);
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
    static boolean linkResolves(File rootfs, File link) {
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

    static boolean probe(File runtimeRoot, File rootfs, File dataRoot, TermuxBootstrap.Logger logger) {
        List<String> command = TermuxProot.prootCommand(runtimeRoot, rootfs, dataRoot,
                "/" + TermuxBootstrap.TERMUX_PREFIX_PATH + "/bin/bash", "-c", TermuxBootstrap.PROBE_COMMAND);
        if (command == null) {
            logger.log("termux: 缺 proot/loader/bash，跳过命令自检");
            TermuxLog.appendTermuxLog(dataRoot, "termux: 缺 proot/loader/bash，跳过命令自检");
            return false;
        }
        ProcessBuilder builder = new ProcessBuilder(command);
        TermuxProot.configureProotEnvironment(builder, runtimeRoot, dataRoot);
        // 每次启动都跑一次，结果必须落一行：成功时命令本身静默，不写就永远是 0 字节。
        int code = TermuxLog.runStamped(builder, dataRoot, TermuxBootstrap.PROBE_TIMEOUT_SECONDS);
        if (code == 0) {
            TermuxLog.appendTermuxLog(dataRoot, "termux: 自检通过（dpkg/apt/curl）");
            return true;
        }
        if (code == -1) {
            logger.log("termux: 命令自检超时（" + TermuxBootstrap.PROBE_TIMEOUT_SECONDS + "s）");
            TermuxLog.appendTermuxLog(dataRoot, "termux: 自检超时（" + TermuxBootstrap.PROBE_TIMEOUT_SECONDS + "s）");
            return false;
        }
        if (code == -2) return false;
        TermuxLog.appendTermuxLog(dataRoot, "termux: 自检失败，退出码 " + code);
        return false;
    }
}

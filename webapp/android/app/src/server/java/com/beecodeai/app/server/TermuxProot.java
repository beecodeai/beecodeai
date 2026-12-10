package com.beecodeai.app.server;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Termux 的 proot 入口：second-stage 执行、proot 命令拼装、环境变量与宿主侧读取。
 *
 * <p>路径与 loader 都按运行时树的实际位置拼，不依赖调用方传环境变量。
 */
final class TermuxProot {

    private TermuxProot() {}

    /**
     * Termux 的 second stage：执行 bootstrap 包里的 postinst。失败只记日志，不阻断启动；
     * apt 装包时 dpkg 仍会补跑未配置的包。
     */
    static int runSecondStage(File runtimeRoot, File rootfs, File dataRoot, TermuxBootstrap.Logger logger) {
        File script = new File(rootfs, TermuxBootstrap.TERMUX_PREFIX_PATH + "/etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh");
        if (!script.isFile()) {
            logger.log("termux: 没有 second-stage 脚本，跳过");
            return 0;
        }
        List<String> command = prootCommand(runtimeRoot, rootfs, dataRoot,
                "/" + TermuxBootstrap.TERMUX_PREFIX_PATH + "/bin/bash",
                "/" + TermuxBootstrap.TERMUX_PREFIX_PATH + "/etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh");
        if (command == null) {
            logger.log("termux: 缺 proot/loader/bash，跳过 second stage");
            return 0;
        }
        ProcessBuilder builder = new ProcessBuilder(command);
        configureProotEnvironment(builder, runtimeRoot, dataRoot);
        TermuxLog.appendTermuxLog(dataRoot, "termux: second stage 开始");
        int code = TermuxLog.runStamped(builder, dataRoot, TermuxBootstrap.SECOND_STAGE_TIMEOUT_SECONDS);
        if (code == -1) {
            logger.log("termux: second stage 超时（" + TermuxBootstrap.SECOND_STAGE_TIMEOUT_SECONDS + "s），已放弃");
            TermuxLog.appendTermuxLog(dataRoot, "termux: second stage 超时（" + TermuxBootstrap.SECOND_STAGE_TIMEOUT_SECONDS + "s）");
            return 124;
        }
        if (code == -2) {
            logger.log("termux: second stage 启动失败");
            return 125;
        }
        logger.log("termux: second stage 结束，退出码 " + code + "（输出见 termux.log）");
        TermuxLog.appendTermuxLog(dataRoot, "termux: second stage 结束，退出码 " + code);
        return code;
    }

    /**
     * 组装 proot 命令（不含环境变量）。缺 proot/loader/guest bash 时返回 null。
     * tail 是 guest 侧要执行的程序与参数。
     */
    static List<String> prootCommand(File runtimeRoot, File rootfs, File dataRoot, String... tail) {
        File proot = new File(runtimeRoot, "usr/bin/proot");
        File loader = new File(runtimeRoot, "usr/libexec/proot/loader");
        File guestBash = new File(rootfs, TermuxBootstrap.TERMUX_PREFIX_PATH + "/bin/bash");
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
        command.add(hostHome.getAbsolutePath() + ":/" + TermuxBootstrap.TERMUX_HOME_PATH);
        command.add("-w");
        command.add("/");
        command.addAll(Arrays.asList(tail));
        return command;
    }

    static void configureProotEnvironment(ProcessBuilder builder, File runtimeRoot, File dataRoot) {
        File loader = new File(runtimeRoot, "usr/libexec/proot/loader");
        // 只去掉宿主侧会干扰 guest 的两个变量，其余环境（ANDROID_* 等）保留：proot 启动期要用。
        builder.environment().remove("LD_PRELOAD");
        builder.environment().remove("LD_LIBRARY_PATH");
        builder.environment().put("PROOT_LOADER", loader.getAbsolutePath());
        builder.environment().put("PROOT_TMP_DIR", new File(dataRoot, "tmp").getAbsolutePath());
        builder.environment().put("PATH", "/" + TermuxBootstrap.TERMUX_PREFIX_PATH + "/bin:/system/bin");
        builder.environment().put("PREFIX", "/" + TermuxBootstrap.TERMUX_PREFIX_PATH);
        builder.environment().put("HOME", "/" + TermuxBootstrap.TERMUX_HOME_PATH);
        builder.environment().put("TMPDIR", "/" + TermuxBootstrap.TERMUX_PREFIX_PATH + "/tmp");
        builder.environment().put("LANG", "en_US.UTF-8");
    }

    static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8 * 1024];
        int length;
        while ((length = in.read(buffer)) > 0) out.write(buffer, 0, length);
        return out.toByteArray();
    }

    static String readString(InputStream in) throws IOException {
        return new String(readAll(in), StandardCharsets.UTF_8);
    }
}

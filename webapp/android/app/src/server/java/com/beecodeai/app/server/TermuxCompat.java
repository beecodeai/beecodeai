package com.beecodeai.app.server;

import android.util.Log;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 安装期对 Termux 资产的兼容修补：脚本 shebang、dig 默认 DNS、git 包装。
 *
 * <p>三件事共享同一个时序约束：都在临时树里做、路径按最终 runtime 前缀算、随 rename 一起就位
 * （写在最终路径上再 rename 等于没改）。与安装编排分成两个文件：一个负责把树放下来，一个负责
 * 改这棵树里的脚本。
 */
final class TermuxCompat {
    /** Termux 包的脚本头行写死这个前缀，装进 App 私有目录后必须改写（44613）。 */
    private static final String TERMUX_PREFIX = "/data/data/com.termux/files/usr";

    private TermuxCompat() {}

    /**
     * 把 usr/bin、usr/libexec 下脚本头行里的 Termux 前缀改成本 App 的实际安装路径。
     *
     * 只改 shebang 那一行：这些脚本正文里还有别处引用，改写范围必须收窄，避免动到内容。
     * 之所以在安装期做而不是打包期：安装路径含 deployment 代号（com.beecodeai.app.<代号>.server），
     * 打包时还不知道最终路径。
     */
    static void rewriteTermuxShebangs(File scanRoot, String finalPrefix) {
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
                Log.w(RuntimeInstaller.TAG, "cannot rewrite shebang " + entry, error);
            }
        }
    }

    /**
     * 给 dig 装一层包装：没带 @server 时补默认 DNS（223.5.5.5，阿里）。
     *
     * 只处理 dig：nslookup / host 的参数结构不同，用例少，文档里写清"必须带 @server"。
     * 真实二进制改名成 dig.real，包装用 /system/bin/sh（Android 自带，不依赖运行时路径）。
     */
    static void installDigDefaultDns(File scanRoot, String finalPrefix) {
        File bin = new File(scanRoot, "usr/bin");
        File dig = new File(bin, "dig");
        File real = new File(bin, "dig.real");
        if (!dig.isFile() || real.exists()) return;
        if (!dig.renameTo(real)) {
            Log.w(RuntimeInstaller.TAG, "cannot rename dig to dig.real");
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
            Log.w(RuntimeInstaller.TAG, "cannot write dig wrapper", error);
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
                Log.w(RuntimeInstaller.TAG, "cannot rename git to git.bin");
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
            Log.w(RuntimeInstaller.TAG, "cannot write git wrapper", error);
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
}

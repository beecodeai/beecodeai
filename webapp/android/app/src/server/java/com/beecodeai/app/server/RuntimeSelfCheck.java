package com.beecodeai.app.server;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;

/**
 * 运行时自检：显式跑一遍核心工具与兼容层，把结果写进启动日志。
 *
 * <p>缺失的工具只记一行，不当成运行环境失败：某些构建（或回滚后的旧包）没有新工具，
 * 让用户先能起来、再在能力缺口的报错里看到具体少了什么。兼容层自检要校验输出标记——
 * 只看退出码会把「没执行但 proot 返回 0」当成成功。
 */
final class RuntimeSelfCheck {
    private RuntimeSelfCheck() {}

    static void run(Context context, File root, FileOutputStream log) {
        String[][] checks = {
                {"usr/bin/node", "-v"},
                {"usr/bin/bun", "--version"},
                {"usr/bin/bash", "-c", "echo \"bash $BASH_VERSION\""},
                {"usr/bin/git", "--version"},
                // npm 是 symlink → lib/node_modules/npm/bin/npm-cli.js（#!/usr/bin/env node），
                // 直接执行依赖 termux-exec 拦截，这里用 node 显式跑，只验包在不在。
                {"usr/bin/node", "usr/lib/node_modules/npm/bin/npm-cli.js", "--version"},
                {"usr/bin/python3", "-m", "pip", "--version"},
                {"usr/bin/ssh", "-V"},
                {"usr/bin/gh", "--version"},
                {"usr/bin/dig", "-v"},
        };
        for (String[] check : checks) {
            if (!new File(root, check[0]).isFile()) {
                RuntimeLog.write(log, "\n$ " + String.join(" ", check) + "\nmissing=" + check[0]);
                continue;
            }
            RuntimeLog.write(log, "\n$ " + String.join(" ", check));
            try {
                int code = RuntimeExec.run(context, check, root, log);
                RuntimeLog.write(log, "exit=" + code);
            } catch (Exception error) {
                RuntimeLog.write(log, "exit=error " + error);
            }
        }
        // 兼容层自检：跑一个真正的 glibc 程序（sysroot 里的 getent，离线读 sysroot 的 passwd），
        // 这样 proot / loader / sysroot / 状态 socket / fail-closed 任一坏了都会失败。
        File linuxRun = new File(root, "usr/bin/linux-run");
        File selfCheckSource = new File(root, "usr/lib/bee-sysroot/usr/bin/bee-selfcheck");
        // 必须放到 $PREFIX 外：兼容层把 $PREFIX 视为内置程序，不会进 proot；自检就覆盖不到
        // proot / loader / sysroot / 状态 socket 这些要验证的东西。
        File selfCheck = new File(new File(context.getFilesDir(), "data"), "tmp/bee-selfcheck");
        boolean ready = linuxRun.isFile() && selfCheckSource.isFile();
        if (ready) {
            try {
                File dir = selfCheck.getParentFile();
                if (dir != null) dir.mkdirs();
                java.nio.file.Files.copy(selfCheckSource.toPath(), selfCheck.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                selfCheck.setExecutable(true, false);
            } catch (Throwable error) {
                ready = false;
                RuntimeLog.write(log, "self-check copy failed: " + error);
            }
        }
        if (!ready) {
            RuntimeLog.write(log, "marker=missing linux-run or bee-selfcheck");
            return;
        }
        String marker = "root:x:0:0";
        String[] command = {linuxRun.getAbsolutePath(), selfCheck.getAbsolutePath(), "passwd", "root"};
        RuntimeLog.write(log, "\n$ usr/bin/linux-run data/tmp/bee-selfcheck passwd root");
        try {
            String output = RuntimeExec.runCapture(context, command, root);
            RuntimeLog.write(log, output.trim());
            RuntimeLog.write(log, "marker=" + (output.contains(marker) ? "ok" : "missing"));
        } catch (Throwable error) {
            RuntimeLog.write(log, "marker=error " + error);
        }
    }
}

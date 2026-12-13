package com.beecodeai.app.server;

import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * 运行时环境变量的唯一组装点：server / database / daemon / adb / screen / backup 共用一套。
 *
 * <p>为什么不能各调各的：Android 没有系统 CA 目录、没有可写的 /tmp、Termux 版 ssh 不看 HOME；
 * 漏设一个变量就是一类隐性失败（HTTPS 握手失败、临时文件 Permission denied、known_hosts 写丢）。
 * 端口取自 {@code RuntimePorts.current()}，只有 :supervisor 进程里是权威值，所以变量在这里算好、
 * 随 Intent 传给子进程，子进程不重复推导。
 */
final class RuntimeEnvironment {
    private static final String TAG = "BeeRuntimeEnv";
    /** 国内镜像：npm 与多数引擎安装器用 npmmirror，Goose 用腾讯云 npm；pip 用阿里云。 */
    static final String NPM_REGISTRY = "https://registry.npmmirror.com";
    static final String PIP_INDEX_URL = "https://mirrors.aliyun.com/pypi/simple/";
    static final String PIP_TRUSTED_HOST = "mirrors.aliyun.com";

    private RuntimeEnvironment() {}

    /**
     * 运行时进程统一环境：self-check / database / server / daemon 共用。
     * Android 没有系统 CA 目录，Node（SSL_CERT_FILE）、curl（CURL_CA_BUNDLE）、
     * git（GIT_SSL_CAINFO）都要显式指向运行时自带的证书，否则 HTTPS 全部握手失败。
     */
    static Map<String, String> build(File root, File dataRoot) {
        String prefix = new File(root, "usr").getAbsolutePath();
        String cert = new File(root, "usr/etc/tls/cert.pem").getAbsolutePath();
        Map<String, String> env = new HashMap<>();
        env.put("HOME", new File(dataRoot, "home").getAbsolutePath());
        env.put("USER", "beecodeai");
        env.put("LOGNAME", "beecodeai");
        env.put("PREFIX", prefix);
        env.put("PATH", prefix + "/bin:/system/bin");
        env.put("LD_LIBRARY_PATH", prefix + "/lib");
        // App 沙箱没有可写的 /tmp；不显式设 TMPDIR，子进程写临时文件会 Permission denied (os error 13)。
        // adb shell 自带 TMPDIR，所以只在 shell 里测是发现不了的（Meilisearch POC 实测踩到）。
        env.put("TMPDIR", new File(dataRoot, "tmp").getAbsolutePath());
        // 每个构建自己的 adb server 端口：App、daemon 和 Agent shell 共用同一个值，
        // 避免两个构建的 adb 都去连默认端口、互相重启 server。
        env.put("ANDROID_ADB_SERVER_PORT", String.valueOf(RuntimePorts.current().adb));
        env.put("SSL_CERT_FILE", cert);
        env.put("CURL_CA_BUNDLE", cert);
        env.put("GIT_SSL_CAINFO", cert);
        // Node 的 OpenSSL 在 Android 上把默认配置目录编译死成 Termux 私有路径；设备装过
        // com.termux 时该目录存在但 App 不可读，require('crypto') 直接退出 13（pi --version /
        // npm 全挂）。显式指向随包 openssl.cnf，别去读那个不可读的默认路径。
        env.put("OPENSSL_CONF", new File(prefix, "etc/tls/openssl.cnf").getAbsolutePath());
        // Android 只有 /system/usr/share/zoneinfo 的自有格式，没有 IANA 区域文件；ccusage 等
        // 按 IANA 名称解析 --timezone 的程序需要 TZDIR 指向随包解出的 zoneinfo。
        env.put("TZDIR", new File(prefix, "share/zoneinfo").getAbsolutePath());
        // 日志用设备本地时间：proot 里默认没有 TZ，Bun 会按 UTC 取 Date，daemon 日志会和 Server 差 8 小时。
        env.put("TZ", java.util.TimeZone.getDefault().getID());
        // git 的 exec-path 不通过环境变量注入：usr/bin/git 是安装期生成的包装脚本，
        // 自己按核心前缀给 GIT_EXEC_PATH / GIT_TEMPLATE_DIR，谁执行都成立。这里只兜
        // 「包装被清掉 / 安装没收尾」。
        TermuxCompat.ensureGitShim(new File(prefix, "bin"), prefix);
        // 镜像：文件配置见 ensurePackageConfig()，这里再给一份环境变量，
        // 覆盖用户改了 $HOME 下配置、或 shell 里直接调用包管理器的情况。
        env.put("npm_config_registry", NPM_REGISTRY);
        env.put("PIP_INDEX_URL", PIP_INDEX_URL);
        env.put("PIP_TRUSTED_HOST", PIP_TRUSTED_HOST);
        env.put("PIP_DISABLE_PIP_VERSION_CHECK", "1");
        // Termux 版 openssh 用 getpwuid() 取 home（写死 /data/data/com.termux/files/home），
        // 不看 HOME：不钉住落点，known_hosts / 私钥会被写到那个不存在的目录，git-over-ssh 不可用。
        String sshDir = new File(dataRoot, "home/.ssh").getAbsolutePath();
        new File(sshDir).mkdirs();
        // 主机键、身份、非交互统一由这个包装脚本负责：Termux 的 git 执行 GIT_SSH_COMMAND
        // 前要先起编译期写死的 Termux shell（App 前缀里没有这个路径），带参数的命令必然
        // cannot exec；GIT_SSH 只接受程序路径，正好用来指向脚本。
        File sshWrapper = new File(prefix, "bin/ssh-git");
        writeText(sshWrapper, "#!/system/bin/sh\n"
                // known_hosts 是新建的空文件，非交互 git 第一次连新主机必须放行指纹，否则
                // 直接 Host key verification failed（Termux 的默认是 ask）。
                // BatchMode 关掉 ssh 自己的口令/密码提问：daemon 的 clone 没有 TTY，会等人。
                + "exec " + prefix + "/bin/ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes"
                + " -o UserKnownHostsFile=" + sshDir + "/known_hosts"
                + " -o IdentityFile=" + sshDir + "/id_ed25519"
                + " -o IdentityFile=" + sshDir + "/id_rsa \"$@\"\n");
        sshWrapper.setExecutable(true, false);
        env.put("GIT_SSH", sshWrapper.getAbsolutePath());
        return env;
    }

    /** 服务端为 Java 侧读取的端口拼一份字符串数组（Intent 只接受数组）。 */
    static String[] toArray(Map<String, String> env) {
        String[] envp = new String[env.size()];
        int index = 0;
        for (Map.Entry<String, String> item : env.entrySet()) {
            envp[index++] = item.getKey() + "=" + item.getValue();
        }
        return envp;
    }

    /**
     * 给 Agent 执行面注入 termux-exec。
     *
     * <p>Android 没有 /usr/bin/env，而 npm 安装出来的 node_modules/.bin 脚本头行就是
     * #!/usr/bin/env node。运行时自带的 termux-exec 会拦截 execve 改写 shebang，
     * 只在被执行的程序位于 App 数据目录时生效；因此只给 daemon 及其子进程注入，
     * Database / Server / Meilisearch 不注入，避免影响常驻服务。
     *
     * <p>注入后 daemon 及其子进程里的 /usr/bin/* 会被改写到随包前缀（例如 /usr/bin/ps 是运行时
     * 自带的 procps）。adb shell / run-as 没有这些预载库，看不到 /usr/bin 下的程序，不代表接入器
     * 运行时也没有——判断某个 Linux 工具在接入器里能不能用，要在 daemon 或 worker 进程里复现。
     */
    static void applyAgentExecShim(Map<String, String> env, File root, File dataRoot) {
        String prefix = new File(root, "usr").getAbsolutePath();
        File shim = new File(prefix, "lib/libtermux-exec-direct-ld-preload.so");
        if (!shim.isFile()) {
            Log.w(TAG, "termux-exec shim missing: " + shim);
            return;
        }
        env.put("LD_PRELOAD", shim.getAbsolutePath());
        env.put("TERMUX__PREFIX", prefix);
        // 上游 pkg 首次安装会测速改选镜像，真机选到不可达镜像会让 apt 卡十几分钟。
        // 镜像在 bootstrap 解包时已固定为国内源，这里禁止 pkg 再改选；镜像优化另议。
        env.put("TERMUX_PKG_NO_MIRROR_SELECT", "1");
        env.put("TERMUX_APP__DATA_DIR", dataRoot.getParentFile() == null
                ? dataRoot.getAbsolutePath() : dataRoot.getParentFile().getAbsolutePath());
        // 用户 Termux 前缀（pkg/apt 装的包）：PATH 排核心 bin 前，否则核心里的 pkg 脚本会
        // 先命中、再因为核心没有 apt 而失败。库路径不混：用户程序由 exec 入口按目标前缀切换，
        // 核心程序继续用自己的 $ORIGIN RUNPATH。
        File userPrefix = TermuxBootstrap.userPrefix(dataRoot);
        if (new File(userPrefix, "bin/bash").isFile()) {
            String userBin = new File(userPrefix, "bin").getAbsolutePath();
            String path = env.get("PATH");
            env.put("PATH", path == null || path.isEmpty() ? userBin : userBin + ":" + path);
            env.put("BEE_TERMUX_USER_PREFIX", userPrefix.getAbsolutePath());
            env.put("BEE_TERMUX_ROOTFS", TermuxBootstrap.rootfsDir(dataRoot).getAbsolutePath());
            env.put("BEE_TERMUX_HOME", new File(dataRoot, "home").getAbsolutePath());
        }
    }

    /**
     * 写入 npm / pip 的国内镜像与「全局安装落点」，并封住核心前缀里的装包目录。
     *
     * <p>Android 上 /etc 不可写，pip 的“全局”配置（/etc/pip.conf）写了也不会读。可行落点：
     * npm 用 $PREFIX/etc/npmrc；pip 用 $PREFIX/pip.conf（site 级配置，sys.prefix 就是我们的 prefix）。
     * 每次启动重写：升级 APK 后仍然是镜像源，不依赖任何一次性初始化。
     *
     * <p>全局安装要落到 $HOME/.local：npm 有「全局安装目录」这个配置，直接写 prefix 就行；
     * pip 没有等价配置（写 prefix/user 会和显式 --target/--user 打架），靠「核心 site-packages
     * 不可写 → pip 自己改装用户目录」这条它自带的规则达到同样的落点。
     * 封存只动这两个装包目录，etc/var/bin 必须保持可写：App 每次启动要写配置与运行时状态，
     * 启动自愈还要在 usr/bin 里「同目录临时文件 + rename」。
     */
    static void ensurePackageConfig(File root, File dataRoot, java.io.FileOutputStream log) {
        String prefix = new File(root, "usr").getAbsolutePath();
        File etc = new File(prefix, "etc");
        if (!etc.isDirectory() && !etc.mkdirs()) {
            RuntimeLog.write(log, "cannot create " + etc);
            return;
        }
        File userPrefix = new File(new File(dataRoot, "home"), ".local");
        writeText(new File(etc, "npmrc"),
                "registry=" + NPM_REGISTRY + "\nprefix=" + userPrefix.getAbsolutePath() + "\n");
        // resolv.conf 由 RuntimeDns 独占写入（系统当前 DNS + 搜索域），这里不能再写死，
        // 否则会把 App 刚写好的快照覆盖成固定公共 DNS（tailnet 名字就解析不了）。
        writeText(new File(prefix, "pip.conf"),
                "[global]\nindex-url = " + PIP_INDEX_URL + "\ntrusted-host = " + PIP_TRUSTED_HOST + "\n");
        int sealed = RuntimeInstaller.sealPackageDir(new File(prefix, "lib/node_modules"));
        File lib = new File(prefix, "lib");
        File[] versions = lib.listFiles();
        if (versions != null) {
            for (File version : versions) {
                if (!version.isDirectory() || !version.getName().startsWith("python")) continue;
                sealed += RuntimeInstaller.sealPackageDir(new File(version, "site-packages"));
            }
        }
        RuntimeLog.write(log, "mirrors: npm=" + NPM_REGISTRY + " pip=" + PIP_INDEX_URL
                + "；全局安装落 " + userPrefix.getAbsolutePath()
                + (sealed > 0 ? "；封存 " + sealed + " 个路径" : "；装包目录已封存"));
    }

    static void writeText(File file, String content) {
        try (FileOutputStream out = new FileOutputStream(file, false)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        } catch (Exception error) {
            Log.w(TAG, "cannot write " + file, error);
        }
    }
}

package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Map;

/**
 * 接入器子进程（{@code :daemon}）：libbun 跑 daemon bundle，绑定即生命周期边。
 *
 * <p>为什么只 bind 不 start：startService 是 :main 绑定时代留下的决定，用来让接入器在 UI 被回收后
 * 继续跑。现在绑定方是前台监护人进程，它被杀时接入器本就该一起死；跨监护人存活只会留下拿着旧
 * env/端口的孤儿，新监护人再 bind 时 {@code DaemonService.startFromIntent} 的 started 短路会忽略新 Intent。
 *
 * <p>配置、接入、刷新与启动参数都在这里；组件启停顺序由 {@link RuntimeController} 收口。
 */
final class DaemonRuntime {
    private static final String TAG = "BeeDaemon";

    private final Context context;
    private final RuntimeController controller;
    private final Runnable onStateChanged;
    private final ManagedProcess process;

    private final DaemonInfo info;

    DaemonRuntime(Context context, RuntimeController controller, Runnable onStateChanged) {
        this.context = context;
        this.controller = controller;
        this.onStateChanged = onStateChanged;
        this.info = new DaemonInfo(context);
        this.process = new ManagedProcess(context, "daemon", new ManagedProcess.Listener() {
            @Override
            public void onConnected(ManagedProcess source, IBinder binder) {
                RuntimeState.markDaemonConnected();
                RuntimeLog.append(context, "daemon service connected");
                notifyChanged();
                AdbController adb = AdbController.get(context);
                adb.startDiscovery();
                // 与本机服务启动路径一致：先把 adb 状态对齐到真实运行状态，再起看护。
                // 放在 markDaemonConnected() 之后，runtimeActive() 才为真，连接不会早退。
                adb.refresh(true);
                adb.startWatchdog();
            }

            @Override
            public void onDisconnected(ManagedProcess source) {
                long uptime = RuntimeState.daemonStartedAt() == 0 ? 0
                        : Math.max(0, (System.currentTimeMillis() - RuntimeState.daemonStartedAt()) / 1000);
                RuntimeLog.append(context, "daemon service disconnected uptime=" + uptime + "s");
                RuntimeState.setDaemon(RuntimeState.DAEMON_STARTING, "重启中…");
                notifyChanged();
            }

            @Override
            public void onLost(ManagedProcess source) {
                // 不再拉起：解绑掉，免得 AMS 按 BIND_AUTO_CREATE 继续重建这个服务。
                source.unbind();
                RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "异常退出");
                notifyChanged();
            }
        });
    }

    boolean isAlive() {
        return process.isAlive();
    }

    /** 绑定还在、正在等重连或正在拉起：reconcile 不要重复准备运行环境。 */
    boolean isBound() {
        return process.isBound();
    }

    boolean isRebinding() {
        return process.isRebinding();
    }

    /**
     * 只起接入器：运行环境 + home/tmp + 包镜像 + 内置技能，然后拉起 daemon。
     * APK 升级后 RUNTIME_BUILD_ID 变了，这里会重新解压，和启动本机服务共用同一套安装器。
     */
    void launch(File root, File dataRoot, FileOutputStream log) throws Exception {
        // 已经连上（例如刚从接入器模式切回本机服务）：重复 bind 不会再来一次 onServiceConnected，
        // 状态会永远停在「接入中」。已经连上就直接回到运行中。
        if (process.isAlive()) {
            RuntimeState.setDaemon(RuntimeState.DAEMON_RUNNING, "");
            notifyChanged();
            RuntimeLog.write(log, "daemon: already bound, keep running");
            return;
        }
        File daemonDir = new File(dataRoot, "daemon");
        File bun = new File(root, "usr/bin/bun");
        // 两个库分工不同：宿主由 System.load 载入（只导出 JNI），运行时由宿主 dlopen（才有 bun_embed_*）。
        File host = new File(root, "usr/lib/libbunhost.so");
        File runtime = new File(root, "usr/lib/libbun.so");
        File entry = new File(root, "daemon/index.js");
        Map<String, String> env = RuntimeEnvironment.build(root, dataRoot);
        RuntimeEnvironment.applyAgentExecShim(env, root, dataRoot);
        env.put("BEECODEAI_DIR", daemonDir.getAbsolutePath());
        // 部署代号编译进 APK：接入器的数据目录/库名/环境身份必须与包一致，不能落回默认 dev。
        // BuildConfig.DEPLOYMENT 由 build.gradle 从 -PbeecodeaiDeployment 写入。
        env.put("BEECODEAI_ENV", com.beecodeai.app.BuildConfig.DEPLOYMENT);
        // ART 里 process.execPath 是 app_process64；daemon 要 spawn 引擎 CLI 时必须回到 launcher，
        // 这个绝对路径只有监护人进程确知。
        env.put("BEECODEAI_SELF_EXEC", bun.getAbsolutePath());
        Intent intent = new Intent(context, DaemonService.class)
                .putExtra(DaemonService.EXTRA_ARGV, new String[]{
                        bun.getAbsolutePath(), entry.getAbsolutePath(), "daemon", "run"})
                .putExtra(DaemonService.EXTRA_ENVP, RuntimeEnvironment.toArray(env))
                .putExtra(DaemonService.EXTRA_LOG, new File(dataRoot, "daemon.log").getAbsolutePath())
                .putExtra(DaemonService.EXTRA_CWD, root.getAbsolutePath())
                .putExtra(DaemonService.EXTRA_HOST, host.getAbsolutePath())
                .putExtra(DaemonService.EXTRA_LIB, runtime.getAbsolutePath());
        RuntimeState.setDaemon(RuntimeState.DAEMON_STARTING, "");
        boolean bound = process.bind(intent);
        if (!bound) {
            RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "启动失败：无法绑定接入器进程");
            notifyChanged();
            throw new IllegalStateException("无法绑定接入器进程");
        }
        RuntimeLog.write(log, "daemon: bind :daemon service");
    }

    /** 主动停止：解绑 -> AMS 销毁 :daemon -> onDestroy 发 SIGTERM 让 daemon drainRuntimes。 */
    void stop() {
        process.stop();
        RuntimeState.daemonStartedAtReset();
        File runtime = new File(new File(context.getFilesDir(), "data/daemon"), "daemon.runtime.json");
        try {
            Files.deleteIfExists(runtime.toPath());
        } catch (Exception ignored) {
        }
    }

    void stopForReconcile() {
        stop();
        if (!RuntimeState.DAEMON_UNCONFIGURED.equals(RuntimeState.daemonState())) {
            RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "");
        }
    }

    /**
     * 首次启动：已有配置优先；没有配置时用一次性配置码注册，或（仅本机服务启动时）用部署引导码
     * 向本机服务器换安装配置。返回 false 表示没有可用配置，界面回落到「未接入」。
     */
    boolean ensureConfigured(File dataRoot, FileOutputStream log, boolean allowBootstrap) throws Exception {
        if (DaemonConfig.usable(context)) {
            RuntimeLog.write(log, "daemon: existing config found, skipping enroll");
            DaemonConfig.Config config = DaemonConfig.read(context);
            RuntimeState.setDaemonComputerId(config.computerId);
            return true;
        }
        String raw = DaemonConfig.readCode(context);
        if (raw == null && allowBootstrap) {
            String fetched = fetchBootstrapInstallConfig(log);
            if (fetched != null) {
                File codeFile = DaemonConfig.codeFile(context);
                File parent = codeFile.getParentFile();
                if (parent != null) parent.mkdirs();
                Files.write(codeFile.toPath(), fetched.getBytes(StandardCharsets.UTF_8));
                raw = fetched;
            }
        }
        if (raw == null) {
            RuntimeLog.write(log, "daemon: no config and no install code, skipped");
            RuntimeState.setDaemon(RuntimeState.DAEMON_UNCONFIGURED, "");
            RuntimeState.setDaemonComputerId(-1);
            notifyChanged();
            return false;
        }
        try {
            DaemonConnection.Config config = DaemonConnection.decode(raw);
            // 本机服务模式下接入器只连本机 Server：地址恒为回环（见 loopbackServerUrl）。
            if (HostMode.SERVER.equals(HostMode.read(context))) config = loopbackConfig(config);
            String token = DaemonConnection.enroll(config);
            DaemonConfig.write(context, new DaemonConfig.Config(
                    config.serverUrl, config.computerId, token));
            RuntimeState.setDaemonComputerId(config.computerId);
            RuntimeLog.write(log, "daemon: config written, starting");
            return true;
        } catch (DaemonConnection.Failure failure) {
            RuntimeLog.write(log, "daemon: enroll failed " + failure.getMessage());
            RuntimeState.setDaemon(RuntimeState.DAEMON_STOPPED, "接入失败：" + failure.getMessage());
            notifyChanged();
            return false;
        }
    }

    /**
     * 本机服务模式下接入器回连用的地址：恒为本机回环 + 当前 Server 端口。
     *
     * <p>不能用 PUBLIC_URL（局域网 / 热点 / VPN 地址）：接入器和 Server 在同一台手机里，
     * 走公共地址要依赖那个网卡当下可用。蜂窝 + VPN（fake-ip 代理）、热点、换网都会让它失效，
     * 表现是 enroll 发不出去、服务端永远「电脑未注册」。PUBLIC_URL 只给其他设备访问用。
     */
    private static String loopbackServerUrl() {
        return "http://127.0.0.1:" + RuntimePorts.current().server;
    }

    /** 把配置里的 serverUrl 换成回环：只用于「接入本机服务器」这一种情况。 */
    private static DaemonConnection.Config loopbackConfig(DaemonConnection.Config config) {
        return new DaemonConnection.Config(
                loopbackServerUrl(), config.computerId, config.enrollmentCode);
    }

    /**
     * 首次启动时用 8 位登录码向本机服务器换「管理员电脑」的安装配置码。
     * 只在「系统还没被认领」时有效；认领之后返回失败，这里只记日志并返回 null，
     * 界面回落到「未配置 + 粘贴框」，不阻断服务器启动。
     */
    private String fetchBootstrapInstallConfig(FileOutputStream log) {
        String code = RuntimeState.bootstrapCode;
        if (code == null) return null;
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + RuntimePorts.current().server
                            + "/api/bootstrap/daemonInstallConfig").openConnection();
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setConnectTimeout(5_000);
            connection.setReadTimeout(5_000);
            connection.setRequestProperty("content-type", "application/json");
            try (OutputStream body = connection.getOutputStream()) {
                body.write(("{\"bootstrapCode\":" + JSONObject.quote(code) + "}")
                        .getBytes(StandardCharsets.UTF_8));
            }
            if (connection.getResponseCode() != 200) {
                RuntimeLog.write(log, "daemon: bootstrap install config unavailable http="
                        + connection.getResponseCode());
                return null;
            }
            StringBuilder response = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) response.append(line);
            }
            String config = new JSONObject(response.toString()).optString("daemonInstallConfig", "");
            if (!config.startsWith("beecodeai_")) {
                RuntimeLog.write(log, "daemon: bootstrap install config has unexpected shape");
                return null;
            }
            RuntimeLog.write(log, "daemon: bootstrap install config fetched");
            return config;
        } catch (Throwable error) {
            RuntimeLog.write(log, "daemon: bootstrap install config failed: " + error);
            return null;
        }
    }

    /**
     * 配置码接入。host=server：只为本机服务器写配置，服务器在跑时只重绑接入器，没跑时一起拉起；
     * host=daemon：先注册与预校验，停本机组件成功后才写配置并切到接入器模式，失败回滚旧配置与旧
     * 用法，不会出现「SERVER + server FAILED + 远端 daemon RUNNING」的组合。
     */
    JSONObject connect(String rawCode, String host) throws Exception {
        if (!controller.beginConnect()) {
            throw new RuntimeContract.IpcException(RuntimeContract.BUSY, "正在接入，请稍候");
        }
        String previousMode = HostMode.read(context);
        boolean previousServer = controller.desiredServer();
        boolean previousDaemon = controller.desiredDaemon();
        JSONObject result = new JSONObject();
        try {
            String code = rawCode == null ? "" : rawCode.trim();
            DaemonConnection.Config config;
            DaemonConnection.Prepared prepared;
            String token;
            try {
                config = DaemonConnection.decode(code);
                // host=server：接入器只连本机 Server，地址恒为回环（此时 HostMode 还是旧值，按参数判）。
                if ("server".equals(host)) config = loopbackConfig(config);
                prepared = DaemonConnection.prepare(config, code);
                config = "server".equals(host) ? loopbackConfig(prepared.config) : prepared.config;
                token = DaemonConnection.enroll(config);
            } catch (DaemonConnection.Failure failure) {
                throw new RuntimeContract.IpcException(RuntimeContract.FAILED, failure.getMessage());
            }
            if ("daemon".equals(host)) {
                boolean stopped = controller.stopServerStackForModeSwitch(30_000);
                if (!stopped) {
                    restore(previousMode, previousServer, previousDaemon);
                    throw new RuntimeContract.IpcException(RuntimeContract.FAILED,
                            "切换失败：本机服务没有停下来，请稍后重试。");
                }
            }
            try {
                DaemonConfig.write(context,
                        new DaemonConfig.Config(config.serverUrl, config.computerId, token));
            } catch (Exception error) {
                Log.e(TAG, "daemon: save connect config failed", error);
                restore(previousMode, previousServer, previousDaemon);
                throw new RuntimeContract.IpcException(RuntimeContract.FAILED,
                        "接入配置没有保存成功：" + error.getMessage());
            }
            HostMode.write(context, "daemon".equals(host) ? HostMode.DAEMON : HostMode.SERVER);
            RuntimeState.setDaemonComputerId(config.computerId);
            info.reset(prepared.name);
            if ("daemon".equals(host)) {
                controller.applyDaemonMode();
            } else {
                controller.applyServerConnect();
            }
            result.put("computerId", config.computerId);
            if (prepared.name != null) result.put("name", prepared.name);
        } finally {
            controller.endConnect();
        }
        // 配置事务结束后再确保前台服务处于 started：接入器模式必须比 UI 活得久；
        // server 模式也要保留 START_STICKY，不能在切换瞬间丢掉 started 状态。
        // 放在 endConnect 之后，onStartCommand 不会因为「配置事务在飞」被 Busy 拒绝。
        if ("daemon".equals(host)) {
            RuntimeSupervisorService.startDaemonOnly(context);
        } else {
            RuntimeSupervisorService.start(context);
        }
        return result;
    }

    private void restore(String mode, boolean server, boolean daemon) {
        HostMode.write(context, mode);
        controller.restoreDesired(server, daemon);
    }

    /** 刷新电脑名称与连接结论；上一次 HTTP 未回时返回缓存。 */
    JSONObject refreshInfo() throws Exception {
        return info.refreshInfo();
    }

    /** 退出服务器：停接入器 + 删配置码与 daemon-config.json；本机服务器继续跑。 */
    void uninstall() throws RuntimeContract.IpcException {
        // 合同：connect 配置事务在飞时组件命令返回 Busy，卸载也不能被事务静默覆盖。
        controller.stopDaemon();
        stop();
        DaemonConfig.clear(context);
        HostMode.clear(context);
        RuntimeState.setDaemonComputerId(-1);
        RuntimeState.setDaemon(RuntimeState.DAEMON_UNCONFIGURED, "");
        notifyChanged();
        controller.maybeStopSupervisor();
    }

    /**
     * host=server 模式下，把配置的 serverUrl 对齐到本机回环地址。
     *
     * <p>历史版本写的是 PUBLIC_URL（局域网 / VPN 地址），网络一变就回连不上；这里顺带把它归一到
     * 回环，已经配过接入器的手机下次启动就能恢复，不需要用户重新接入。
     */
    void syncServerUrl(File dataRoot, FileOutputStream log) {
        if (!HostMode.SERVER.equals(HostMode.read(context))) return;
        DaemonConfig.Config existing = DaemonConfig.read(context);
        if (existing == null) return;
        String expected = loopbackServerUrl();
        if (expected.equals(existing.serverUrl)) return;
        try {
            File configFile = DaemonConfig.file(context);
            JSONObject config = new JSONObject(new String(
                    Files.readAllBytes(configFile.toPath()), StandardCharsets.UTF_8));
            config.put("serverUrl", expected);
            File temp = new File(configFile.getPath() + ".tmp");
            Files.write(temp.toPath(), config.toString().getBytes(StandardCharsets.UTF_8));
            temp.setReadable(true, true);
            temp.setWritable(true, true);
            try {
                Files.move(temp.toPath(), configFile.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                        java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            } catch (java.nio.file.AtomicMoveNotSupportedException unsupported) {
                Files.move(temp.toPath(), configFile.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            }
            RuntimeLog.write(log, "daemon: serverUrl " + existing.serverUrl + " -> " + expected);
            // 地址变了必须重新绑定接入器，否则它还连着旧地址（server 模式自举/端口切换都会命中）。
            stopForReconcile();
        } catch (Throwable error) {
            RuntimeLog.write(log, "daemon: sync serverUrl failed " + error);
        }
    }

    String computerName() {
        return info.computerName();
    }

    String link() {
        return info.link();
    }

    String linkDetail() {
        return info.linkDetail();
    }

    private void notifyChanged() {
        if (onStateChanged != null) onStateChanged.run();
    }
}

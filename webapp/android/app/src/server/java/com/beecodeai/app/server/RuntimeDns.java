package com.beecodeai.app.server;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.Network;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * 系统 DNS 快照与 /etc/resolv.conf 的唯一写者。
 *
 * Android 的系统解析器在 netd，应用侧的 glibc / 静态 Go 程序读不到它，只能读
 * $PREFIX/etc/resolv.conf。这里把「系统当前暴露给应用的 DNS + 搜索域 + 是否严格
 * Private DNS」取出来，按需原子写入该文件，并开一个本地 socket 应答兼容层的
 * 启动查询（每次 exec 前刷新一次，不依赖网络回调时序）。
 *
 * 约束：所有写入都走同一个串行执行器（重新读状态 → 生成内容 → 临时文件 + rename），
 * 回调只负责投递刷新任务，不拿回调参数里的 LinkProperties 写文件；状态未知时
 * 不写文件、应答失败，让兼容层 fail closed。
 */
final class RuntimeDns {
    interface Logger {
        void log(String line);
    }

    private static final String SOCKET_NAME_FILE = "bee-dns.name";
    private static final int SOCKET_TIMEOUT_MS = 3000;

    private final Context context;
    private final File prefix;
    private final File dataRoot;
    /** 用户 Termux 前缀：装了 bootstrap 时也维护一份相同的 resolv.conf。 */
    private final File userPrefix;
    private final Logger logger;
    private final ExecutorService serial = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "bee-runtime-dns");
        thread.setDaemon(true);
        return thread;
    });

    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback callback;
    private LocalServerSocket server;
    private Thread acceptThread;
    private volatile boolean closed;
    private String lastContent = "";
    private volatile String snapshot = null;

    RuntimeDns(Context context, File root, File dataRoot, File userPrefix, Logger logger) {
        this.context = context;
        this.prefix = new File(root, "usr");
        this.dataRoot = dataRoot;
        this.userPrefix = userPrefix;
        this.logger = logger;
    }

    void start() {
        try {
            connectivity = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivity == null) {
                logger.log("dns: ConnectivityManager 不可用");
                return;
            }
            callback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    requestRefresh();
                }

                @Override
                public void onLost(Network network) {
                    requestRefresh();
                }

                @Override
                public void onLinkPropertiesChanged(Network network, LinkProperties properties) {
                    // 不用回调参数里的 LinkProperties 写文件：它可能已经旧了，统一走串行刷新。
                    requestRefresh();
                }
            };
            connectivity.registerDefaultNetworkCallback(callback);
            startSocketServer();
            requestRefresh();
            logger.log("dns: 已启动（resolv.conf 单一写者）");
        } catch (Throwable error) {
            logger.log("dns: 启动失败 " + error);
        }
    }

    void stop() {
        closed = true;
        serial.shutdownNow();
        try {
            if (callback != null && connectivity != null) connectivity.unregisterNetworkCallback(callback);
        } catch (Throwable ignored) {
        }
        callback = null;
        try {
            if (server != null) server.close();
        } catch (Throwable ignored) {
        }
        server = null;
    }

    private void requestRefresh() {
        if (closed) return;
        try {
            serial.submit(this::refreshLocked);
        } catch (Throwable ignored) {
        }
    }

    private void startSocketServer() {
        // 用抽象命名空间的本地 socket：LocalServerSocket 只公开了 name 构造器，它走 abstract，
        // 而且不占文件系统路径（Android 上 App 私有目录之外的 unix 路径容易撞权限/长度限制）。
        // 名字带包名，prod / acc 装在同一台设备上也不会互相占用。
        String name = "bee-dns." + context.getPackageName();
        try {
            server = new LocalServerSocket(name);
        } catch (Throwable error) {
            logger.log("dns: socket 启动失败 " + error);
            return;
        }
        File var = new File(prefix, "var");
        var.mkdirs();
        File nameFile = new File(var, SOCKET_NAME_FILE);
        File temporary = new File(var, SOCKET_NAME_FILE + ".tmp");
        try (FileOutputStream stream = new FileOutputStream(temporary, false)) {
            stream.write((name + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Throwable error) {
            logger.log("dns: 写入 socket 名称失败 " + error);
            return;
        }
        if (!temporary.renameTo(nameFile)) {
            logger.log("dns: 写入 socket 名称失败（rename）");
            return;
        }
        acceptThread = new Thread(() -> {
            while (!closed) {
                LocalSocket client;
                try {
                    client = server.accept();
                } catch (Throwable error) {
                    if (!closed) logger.log("dns: accept 失败 " + error);
                    return;
                }
                try {
                    handleClient(client);
                } catch (Throwable error) {
                    logger.log("dns: 应答失败 " + error);
                } finally {
                    try {
                        client.close();
                    } catch (Throwable ignored) {
                    }
                }
            }
        }, "bee-runtime-dns-socket");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    private void handleClient(LocalSocket client) throws Exception {
        BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
        OutputStream out = client.getOutputStream();
        String request = reader.readLine();
        String answer;
        if (request != null && request.trim().equals("snap")) {
            Future<String> future = serial.submit(this::refreshLocked);
            String current;
            try {
                current = future.get(SOCKET_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            } catch (Throwable error) {
                current = null;
            }
            answer = current == null ? "error no-dns-state\n" : current;
        } else {
            answer = "error bad-request\n";
        }
        out.write(answer.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    /** 串行执行体：实时读状态 → 生成内容 → 变化才原子写 → 返回一行状态。 */
    /** 临时文件 + rename 的原子写；目录不存在时创建。 */
    private boolean writeAtomic(File dir, String name, String text) {
        if (dir == null) return false;
        if (!dir.isDirectory() && !dir.mkdirs()) return false;
        File temporary = new File(dir, name + ".tmp");
        try (FileOutputStream stream = new FileOutputStream(temporary, false)) {
            stream.write(text.getBytes(StandardCharsets.UTF_8));
            stream.getFD().sync();
        } catch (Throwable error) {
            return false;
        }
        return temporary.renameTo(new File(dir, name));
    }

    private String refreshLocked() {
        if (closed) return null;
        try {
            Network network = connectivity.getActiveNetwork();
            LinkProperties properties = network == null ? null : connectivity.getLinkProperties(network);
            if (properties == null) {
                logger.log("dns: 没有默认网络，保持原文件");
                return null;
            }
            List<InetAddress> servers = properties.getDnsServers();
            if (servers == null || servers.isEmpty()) {
                logger.log("dns: 系统没有暴露 DNS，保持原文件");
                return null;
            }
            StringBuilder content = new StringBuilder();
            for (InetAddress address : servers) {
                content.append("nameserver ").append(address.getHostAddress()).append('\n');
            }
            String domains = properties.getDomains();
            if (domains != null && !domains.trim().isEmpty()) {
                content.append("search ").append(domains.trim()).append('\n');
            }
            String text = content.toString();
            File userTarget = userPrefix == null ? null : new File(userPrefix, "etc/resolv.conf");
            boolean userMissing = userTarget != null && userPrefix.isDirectory() && !userTarget.isFile();
            if (!text.equals(lastContent) || userMissing) {
                if (!writeAtomic(new File(prefix, "etc"), "resolv.conf", text)) {
                    logger.log("dns: 写入 resolv.conf 失败");
                    return null;
                }
                // 用户 Termux 前缀单独一份：写失败只影响用户包，不拿它挡住核心运行时。
                if (userTarget != null && userPrefix.isDirectory()) {
                    if (!writeAtomic(new File(userPrefix, "etc"), "resolv.conf", text)) {
                        logger.log("dns: 写入用户前缀 resolv.conf 失败");
                    }
                }
                lastContent = text;
                logger.log("dns: resolv.conf 已更新（" + servers.size() + " 个 DNS"
                        + (domains == null ? "" : "，搜索域 " + domains.trim()) + "）");
            }
            boolean strict = properties.getPrivateDnsServerName() != null;
            String line = "ok dns=" + servers.size() + " search=" + (domains == null ? "" : domains.trim())
                    + " strict=" + (strict ? "1" : "0") + "\n";
            snapshot = line;
            return line;
        } catch (Throwable error) {
            logger.log("dns: 刷新失败 " + error);
            return null;
        }
    }
}
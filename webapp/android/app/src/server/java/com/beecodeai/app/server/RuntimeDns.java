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
 * 系统 DNS 快照与 resolv.conf 的唯一写者。
 *
 * Android 的系统解析器在 netd，外部 Linux 程序读不到它，只能读文件。这里把系统当前
 * 暴露给应用的 DNS + 搜索域取出来，原子写入三份文件：
 *
 *   1. <runtime>/usr/etc/resolv.conf        —— 外部程序跑法绑到 guest 的 /etc（glibc/musl/静态）；
 *   2. <用户前缀>/etc/resolv.conf            —— Termux 编译、路径写死 $PREFIX 的程序（c-ares/ldns）；
 *   3. <rootfs>/etc/resolv.conf              —— Termux 根跑法的 guest /etc（静态 ELF）。
 *
 * 刷新时机：网络回调（权威来源）+ 服务启动（兜底）+ 兼容层 exec 前的 snap（补充确认）。
 * 刷新永远是 best-effort：失败只保留旧文件并记日志，不阻断任何命令；没有默认网络
 * 是正常状态（不写文件、不报错）。所有写入走同一个串行执行器，保证唯一写者。
 *
 * 生命周期：一个 service 实例最多一个对象，名字稳定（包名 + userId），失败即丢弃。
 */
final class RuntimeDns {
    interface Logger {
        void log(String line);
    }

    private enum State { NEW, RUNNING, STOPPED }

    private static final String SOCKET_NAME_FILE = "bee-dns.name";
    private static final int SOCKET_TIMEOUT_MS = 3000;

    private final Context context;
    private final File prefix;
    private final File dataRoot;
    /** 用户 Termux 前缀：装了 bootstrap 时也维护一份相同的 resolv.conf。 */
    private final File userPrefix;
    /** 用户 rootfs：静态 ELF 在 guest 里读的就是 <rootfs>/etc/resolv.conf。 */
    private final File rootfsDir;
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
    private String socketName;
    /** accept 线程与串行执行器都在锁外读它，必须 volatile：stop() 的 STOPPED 要立即可见。 */
    private volatile State state = State.NEW;
    private String lastContent = "";
    private volatile String snapshot = null;

    RuntimeDns(Context context, File root, File dataRoot, File userPrefix, File rootfsDir, Logger logger) {
        this.context = context;
        this.prefix = new File(root, "usr");
        this.dataRoot = dataRoot;
        this.userPrefix = userPrefix;
        this.rootfsDir = rootfsDir;
        this.logger = logger;
    }

    /** 抽象 socket 名：同一用户内稳定；工作资料/双开是不同 userId，天然隔离。 */
    static String socketName(String packageName, int userId) {
        return "bee-dns." + packageName + "." + userId;
    }

    /**
     * 启动：先 bind + 写指针，成功后才注册网络回调并触发首次刷新。
     * 任一步失败返回 false，由调用方 stop() 收口并丢弃对象；不复用失败实例。
     */
    synchronized boolean start() {
        if (state == State.RUNNING) return true;
        if (state == State.STOPPED) return false;
        try {
            connectivity = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivity == null) {
                logger.log("dns: ConnectivityManager 不可用，状态不可用（对象已丢弃，下次启动重建）");
                return false;
            }
            // userId 由 uid 推导（Android 多用户编码：uid = userId * 100000 + appId）。
            // 不用 UserHandle.myUserId：公开 SDK 的 android.jar 里没有这个方法（只有 getUserHandleForUid），
            // 依赖它会让编译在标准 SDK 上失败。
            int userId = android.os.Process.myUid() / 100000;
            socketName = socketName(context.getPackageName(), userId);
            server = new LocalServerSocket(socketName);
        } catch (Throwable error) {
            logger.log("dns: socket 启动失败 " + error + "，状态不可用（对象已丢弃，下次启动重建）");
            closeServer();
            return false;
        }
        if (!writeSocketName()) {
            logger.log("dns: 写入 socket 名称失败，状态不可用（对象已丢弃，下次启动重建）");
            closeServer();
            return false;
        }
        try {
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
            // 先把状态置为 RUNNING 再起 accept 线程：accept 循环的条件是 state == RUNNING，
            // 顺序反了会让线程看到 NEW 直接退出，socket 在 listen 却没有 accept，
            // exec 前的 snap 会一直等到超时（命令仍能跑，但刷新没发生）。
            state = State.RUNNING;
            acceptThread = new Thread(this::acceptLoop, "bee-runtime-dns-socket");
            acceptThread.setDaemon(true);
            acceptThread.start();
            requestRefresh();
            logger.log("dns: 已启动（resolv.conf 单一写者）");
            return true;
        } catch (Throwable error) {
            logger.log("dns: 启动失败 " + error + "，状态不可用（对象已丢弃，下次启动重建）");
            stop();
            return false;
        }
    }

    /** 停止：关 socket、注销回调、停执行器、只删自己写的指针；幂等。 */
    synchronized void stop() {
        if (state == State.STOPPED) return;
        boolean started = state == State.RUNNING;
        state = State.STOPPED;
        if (callback != null && connectivity != null) {
            try {
                connectivity.unregisterNetworkCallback(callback);
            } catch (Throwable ignored) {
            }
        }
        callback = null;
        closeServer();
        serial.shutdownNow();
        deleteOwnSocketName();
        // 启动失败的收口不冒充「已停止」：从一开始就没跑起来。
        logger.log(started ? "dns: 已停止" : "dns: 启动未完成，已收口");
    }

    private void closeServer() {
        try {
            if (server != null) server.close();
        } catch (Throwable ignored) {
        }
        server = null;
    }

    private void requestRefresh() {
        if (state != State.RUNNING) return;
        try {
            serial.submit(this::refreshLocked);
        } catch (Throwable ignored) {
        }
    }

    private boolean writeSocketName() {
        File var = new File(prefix, "var");
        var.mkdirs();
        File nameFile = new File(var, SOCKET_NAME_FILE);
        File temporary = new File(var, SOCKET_NAME_FILE + ".tmp");
        try (FileOutputStream stream = new FileOutputStream(temporary, false)) {
            stream.write((socketName + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Throwable error) {
            return false;
        }
        return temporary.renameTo(nameFile);
    }

    /** 只删内容等于自己的指针，避免误删新实例的。 */
    private void deleteOwnSocketName() {
        if (socketName == null) return;
        File nameFile = new File(new File(prefix, "var"), SOCKET_NAME_FILE);
        try (java.io.FileInputStream stream = new java.io.FileInputStream(nameFile)) {
            byte[] buffer = new byte[256];
            int length = stream.read(buffer);
            if (length > 0) {
                String current = new String(buffer, 0, length, StandardCharsets.UTF_8).trim();
                if (current.equals(socketName)) nameFile.delete();
            }
        } catch (Throwable ignored) {
        }
    }

    private void acceptLoop() {
        while (state == State.RUNNING) {
            LocalSocket client;
            try {
                client = server.accept();
            } catch (Throwable error) {
                if (state == State.RUNNING) logger.log("dns: accept 失败 " + error);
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

    /**
     * 是否要写文件：内容变化，或任意一份文件缺失。
     *
     * 缺失判断不能省：rootfs 被重装、用户手动删文件后，内容可能与 lastContent 相同，
     * 只看内容就永远不会补回来。
     */
    static boolean needsWrite(String text, String lastContent, boolean coreMissing, boolean userMissing, boolean rootfsMissing) {
        return !text.equals(lastContent) || coreMissing || userMissing || rootfsMissing;
    }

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

    /** 串行执行体：实时读状态 → 生成内容 → 有变化或文件缺失才原子写 → 返回一行状态。 */
    private String refreshLocked() {
        if (state != State.RUNNING) return null;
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
            File rootfsTarget = rootfsDir == null ? null : new File(rootfsDir, "etc/resolv.conf");
            File coreTarget = new File(new File(prefix, "etc"), "resolv.conf");
            boolean coreMissing = !coreTarget.isFile();
            boolean userMissing = userTarget != null && userPrefix.isDirectory() && !userTarget.isFile();
            boolean rootfsMissing = rootfsTarget != null && rootfsDir.isDirectory() && !rootfsTarget.isFile();
            if (needsWrite(text, lastContent, coreMissing, userMissing, rootfsMissing)) {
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
                // 用户 rootfs 的 /etc：静态 ELF 在 guest 里直接读它。
                if (rootfsTarget != null && rootfsDir.isDirectory()) {
                    if (!writeAtomic(new File(rootfsDir, "etc"), "resolv.conf", text)) {
                        logger.log("dns: 写入用户 rootfs resolv.conf 失败");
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

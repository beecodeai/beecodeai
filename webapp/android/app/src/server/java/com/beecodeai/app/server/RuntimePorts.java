package com.beecodeai.app.server;

import android.util.Log;

import com.beecodeai.app.BuildConfig;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.net.BindException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 每个构建自己的四个端口。
 *
 * <p>Server 是用户可见地址：首次启动在 deployment 的 Server 区间里选一个空闲端口，
 * 选中值与首选不同时写 data/ports.json；之后优先沿用选定值，不因首选空闲而搬回。
 * 选定端口被别人占时删除文件，从首选重新选。
 *
 * <p>PG / Meili / adb 是内部端口，不落盘：每次启动从各自区间的默认值往后找空闲；
 * 它们变化不影响地址，也不需要跨进程复用。
 *
 * <p>prod 的四个区间独占；qa / 其它 deployment 的 Server 从 9730 / 9830+slot 开始，
 * 内部端口统一从 prod 之上（5532 / 7800 / 5137）开始，不会落到 prod 区间。
 */
final class RuntimePorts {
    private static final String TAG = "BeeRuntimePorts";
    private static final String FILE_NAME = "ports.json";
    private static final int HASH_SLOTS = 1000;

    private static final int PROD_SERVER = 9630;
    private static final int PROD_SERVER_END = 9729;
    private static final int QA_SERVER = 9730;
    private static final int QA_SERVER_END = 9829;
    private static final int OTHER_SERVER = 9830;
    private static final int OTHER_SERVER_END = 10829;

    private static final int PROD_POSTGRES = 5432;
    private static final int PROD_POSTGRES_END = 5531;
    private static final int PROD_MEILISEARCH = 7700;
    private static final int PROD_MEILISEARCH_END = 7799;
    private static final int PROD_ADB = 5037;
    private static final int PROD_ADB_END = 5136;

    private static final int NONPROD_POSTGRES = 5532;
    private static final int NONPROD_POSTGRES_END = 5631;
    private static final int NONPROD_MEILISEARCH = 7800;
    private static final int NONPROD_MEILISEARCH_END = 7899;
    private static final int NONPROD_ADB = 5137;
    private static final int NONPROD_ADB_END = 5236;

    private static final Pattern PG_LOG_PORT = Pattern.compile("port (\\d{2,5})");
    private static final Pattern MEILI_LOG_PORT = Pattern.compile("127\\.0\\.0\\.1:(\\d{2,5})");

    private static volatile RuntimePorts resolved;

    final int server;
    final int postgres;
    final int meilisearch;
    final int adb;

    private RuntimePorts(int server, int postgres, int meilisearch, int adb) {
        this.server = server;
        this.postgres = postgres;
        this.meilisearch = meilisearch;
        this.adb = adb;
    }

    /** 当前进程已经解析出的端口；没解析过时返回构建的首选值。 */
    static RuntimePorts current() {
        RuntimePorts value = resolved;
        return value == null ? preferred(BuildConfig.DEPLOYMENT) : value;
    }

    /** 部署代号对应的首选值，不做可用性检查。 */
    static RuntimePorts preferred(String deployment) {
        int server = preferredServer(deployment);
        boolean prod = isProd(deployment);
        return new RuntimePorts(
                server,
                prod ? PROD_POSTGRES : NONPROD_POSTGRES,
                prod ? PROD_MEILISEARCH : NONPROD_MEILISEARCH,
                prod ? PROD_ADB : NONPROD_ADB);
    }

    static int preferredServer(String deployment) {
        if (isProd(deployment)) return PROD_SERVER;
        if ("qa".equals(deployment)) return QA_SERVER;
        return OTHER_SERVER + slotOf(deployment);
    }

    /** Java String.hashCode 的稳定映射；负数也落到 0..999。 */
    static int slotOf(String deployment) {
        return Math.floorMod(deployment.hashCode(), HASH_SLOTS);
    }

    static boolean isProd(String deployment) {
        return "prod".equals(deployment);
    }

    static boolean isFixed(String deployment) {
        return isProd(deployment) || "qa".equals(deployment);
    }

    static int[] serverRange(String deployment) {
        if (isProd(deployment)) return new int[]{PROD_SERVER, PROD_SERVER_END};
        if ("qa".equals(deployment)) return new int[]{QA_SERVER, QA_SERVER_END};
        return new int[]{OTHER_SERVER, OTHER_SERVER_END};
    }

    static int[] postgresRange(String deployment) {
        return isProd(deployment)
                ? new int[]{PROD_POSTGRES, PROD_POSTGRES_END}
                : new int[]{NONPROD_POSTGRES, NONPROD_POSTGRES_END};
    }

    static int[] meilisearchRange(String deployment) {
        return isProd(deployment)
                ? new int[]{PROD_MEILISEARCH, PROD_MEILISEARCH_END}
                : new int[]{NONPROD_MEILISEARCH, NONPROD_MEILISEARCH_END};
    }

    static int[] adbRange(String deployment) {
        return isProd(deployment)
                ? new int[]{PROD_ADB, PROD_ADB_END}
                : new int[]{NONPROD_ADB, NONPROD_ADB_END};
    }

    /**
     * 解析本次运行的四个端口。只能在清理完上一轮运行环境进程之后调用。
     *
     * <p>Server 先看 data/ports.json：合法且空闲就沿用；被占就删除文件，从首选重选。
     * 没有合法文件也从首选重选。PG / Meili / adb 每次都从各自区间的默认值扫，不读文件。
     */
    static synchronized RuntimePorts resolve(File dataRoot) {
        String deployment = BuildConfig.DEPLOYMENT;
        RuntimePorts preferred = preferred(deployment);
        int saved = readServer(dataRoot);
        boolean hasFile = new File(dataRoot, FILE_NAME).isFile();
        int server;
        if (saved > 0 && portFree(saved, false)) {
            server = saved;
        } else {
            if (hasFile) {
                // 旧规则/旧段/已被占：文件不再可用，删掉；随后从首选重选。
                delete(dataRoot);
            }
            server = selectServer(deployment, preferred.server);
        }

        int postgres = selectPort(preferred.postgres, postgresRange(deployment), true);
        int meilisearch = selectPort(preferred.meilisearch, meilisearchRange(deployment), true);
        int adb = selectPort(preferred.adb, adbRange(deployment), true);

        RuntimePorts value = new RuntimePorts(server, postgres, meilisearch, adb);
        if (server != preferred.server) {
            write(dataRoot, server);
        }
        resolved = value;
        Log.i(TAG, "resolved " + value.describe());
        return value;
    }

    /**
     * 只读装载：服务没在跑时，本机页也要显示上次选定的 Server 端口。
     * 内部端口没有落盘，按首选值占位；没有服务时它们不会被使用。
     */
    static synchronized RuntimePorts load(File dataRoot) {
        RuntimePorts value = resolved;
        if (value != null) return value;
        String deployment = BuildConfig.DEPLOYMENT;
        RuntimePorts preferred = preferred(deployment);
        int saved = readServer(dataRoot);
        value = saved > 0
                ? new RuntimePorts(saved, preferred.postgres, preferred.meilisearch, preferred.adb)
                : preferred;
        resolved = value;
        return value;
    }

    /**
     * 上次选定的 Server；没有/不合法返回 null。内部端口不在这里持久化。
     * 接管上一轮自己的 Server 时，PG / Meili 的实际端口从上一轮日志恢复，供备份等使用。
     */
    static RuntimePorts saved(File dataRoot) {
        int server = readServer(dataRoot);
        if (server <= 0) return null;
        String deployment = BuildConfig.DEPLOYMENT;
        RuntimePorts preferred = preferred(deployment);
        int postgres = readLogPort(new File(dataRoot, "pg.log"), PG_LOG_PORT,
                postgresRange(deployment), preferred.postgres);
        int meilisearch = readLogPort(new File(dataRoot, "meilisearch.log"), MEILI_LOG_PORT,
                meilisearchRange(deployment), preferred.meilisearch);
        return new RuntimePorts(server, postgres, meilisearch, preferred.adb);
    }

    /**
     * 接管上一轮自己的 Server 时重新确认内部端口：PG / Meili 还活着就沿用，
     * adb 必须重新扫（旧接入器可能还占着上一轮的端口）；新 adb 与旧记录不同时由服务重启接入器。
     */
    static RuntimePorts adopt(RuntimePorts saved) {
        String deployment = BuildConfig.DEPLOYMENT;
        RuntimePorts preferred = preferred(deployment);
        int postgres = portOpen(saved.postgres)
                ? saved.postgres
                : selectPort(preferred.postgres, postgresRange(deployment), true);
        int meilisearch = portOpen(saved.meilisearch)
                ? saved.meilisearch
                : selectPort(preferred.meilisearch, meilisearchRange(deployment), true);
        int adb = selectPort(preferred.adb, adbRange(deployment), true);
        return new RuntimePorts(saved.server, postgres, meilisearch, adb);
    }

    static void use(RuntimePorts ports) {
        resolved = ports;
    }

    static void discardSaved(File dataRoot) {
        delete(dataRoot);
    }

    private static int selectServer(String deployment, int preferred) {
        int[] range = serverRange(deployment);
        return selectPort(preferred, range, false);
    }

    private static int selectPort(int preferred, int[] range, boolean loopback) {
        int start = range[0];
        int end = range[1];
        int size = end - start + 1;
        for (int step = 0; step < size; step++) {
            int port = start + Math.floorMod(preferred - start + step, size);
            if (portFree(port, loopback)) return port;
        }
        throw new IllegalStateException("没有可用的端口（" + start + "–" + end + "）");
    }

    /** 按真正服务要绑的地址做 bind 测试；SO_REUSEADDR 与真实服务一致，避免 TIME_WAIT 误判。 */
    static boolean portFree(int port, boolean loopback) {
        if (port <= 0 || port > 65535) return false;
        // 先 connect 环回：某些监听只绑 127.0.0.1，单独 bind 0.0.0.0 在 SO_REUSEADDR 下仍可能成功。
        if (portOpen(port)) return false;
        if (!bindFree(port, loopback ? "127.0.0.1" : "0.0.0.0")) return false;
        // Server 真正绑 0.0.0.0，但也要确认 127.0.0.1 没被别的进程独占。
        return loopback || bindFree(port, "127.0.0.1");
    }

    private static boolean bindFree(int port, String host) {
        try (ServerSocket socket = new ServerSocket()) {
            socket.setReuseAddress(true);
            socket.bind(new InetSocketAddress(host, port));
            return true;
        } catch (BindException occupied) {
            return false;
        } catch (IOException error) {
            Log.w(TAG, "bind test " + host + ":" + port + " failed", error);
            return false;
        }
    }

    /** 环回端口是否已有人在监听；只有明确的连接拒绝才算空闲，超时按占用处理。 */
    static boolean portOpen(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 300);
            return true;
        } catch (java.net.ConnectException refused) {
            return false;
        } catch (Exception unresponsive) {
            return true;
        }
    }

    String describe() {
        return server + "/" + postgres + "/" + meilisearch + "/" + adb;
    }

    /** 读并校验 data/ports.json；只认 deployment + server。 */
    private static int readServer(File dataRoot) {
        File file = new File(dataRoot, FILE_NAME);
        if (!file.isFile()) return -1;
        try {
            JSONObject json = new JSONObject(new String(
                    Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
            if (!BuildConfig.DEPLOYMENT.equals(json.optString("deployment", ""))) return -1;
            int server = json.optInt("server", -1);
            int[] range = serverRange(BuildConfig.DEPLOYMENT);
            if (server < range[0] || server > range[1]) return -1;
            return server;
        } catch (Exception error) {
            Log.w(TAG, "read " + FILE_NAME + " failed", error);
            return -1;
        }
    }

    /** 原子写：临时文件 + rename，避免半截 ports.json。只写 deployment + server。 */
    private static void write(File dataRoot, int server) {
        File tmp = new File(dataRoot, FILE_NAME + ".tmp");
        File file = new File(dataRoot, FILE_NAME);
        try {
            if (!dataRoot.isDirectory() && !dataRoot.mkdirs()) return;
            JSONObject json = new JSONObject();
            json.put("deployment", BuildConfig.DEPLOYMENT);
            json.put("server", server);
            Files.write(tmp.toPath(), json.toString().getBytes(StandardCharsets.UTF_8),
                    StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING,
                    StandardOpenOption.WRITE);
            try {
                Files.move(tmp.toPath(), file.toPath(),
                        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException unsupported) {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            file.setReadable(true, true);
            file.setWritable(true, true);
        } catch (Exception error) {
            // 写失败只影响下次能否复用选定端口；本次仍用选中的端口，不阻断启动。
            Log.w(TAG, "write " + FILE_NAME + " failed", error);
        } finally {
            try {
                Files.deleteIfExists(tmp.toPath());
            } catch (Exception ignored) {
            }
        }
    }

    private static void delete(File dataRoot) {
        File file = new File(dataRoot, FILE_NAME);
        try {
            Files.deleteIfExists(file.toPath());
        } catch (Exception error) {
            Log.w(TAG, "delete " + FILE_NAME + " failed", error);
        }
    }

    /** 接管自己的 Server 时，从上一轮日志恢复内部端口，避免备份/状态用错。 */
    private static int readLogPort(File file, Pattern pattern, int[] range, int fallback) {
        if (!file.isFile()) return fallback;
        try {
            byte[] all = Files.readAllBytes(file.toPath());
            int from = Math.max(0, all.length - 64 * 1024);
            String text = new String(all, from, all.length - from, StandardCharsets.UTF_8);
            Matcher matcher = pattern.matcher(text);
            int found = -1;
            while (matcher.find()) {
                try {
                    int port = Integer.parseInt(matcher.group(1));
                    if (port >= range[0] && port <= range[1] && portOpen(port)) found = port;
                } catch (NumberFormatException ignored) {
                }
            }
            return found > 0 ? found : fallback;
        } catch (Exception error) {
            return fallback;
        }
    }
}

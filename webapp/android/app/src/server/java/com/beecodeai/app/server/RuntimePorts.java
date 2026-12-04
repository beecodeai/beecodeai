package com.beecodeai.app.server;

import android.util.Log;

import com.beecodeai.app.BuildConfig;

import org.json.JSONObject;

import java.io.File;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * 每个构建独占的四个端口：Server、PostgreSQL、Meilisearch、adb server。
 *
 * <p>prod / qa 是固定地址；其它 deployment 由部署代号哈希到 5000 个 4 连段。
 * 首选段被占时顺延一次，把结果写进 data/ports.json，之后复用。这个类在运行期只解析一次，
 * App 的所有子进程（PG / Meili / Server / Daemon / Agent shell）都从 current() 取同一组值。
 */
final class RuntimePorts {
    private static final String TAG = "BeeRuntimePorts";
    private static final String FILE_NAME = "ports.json";
    private static final int HASH_BASE = 12000;
    private static final int HASH_SLOTS = 5000;
    private static final int HASH_STRIDE = 4;
    private static final int PROD_SERVER = 9630;
    private static final int PROD_POSTGRES = 5432;
    private static final int PROD_MEILISEARCH = 7700;
    private static final int PROD_ADB = 5037;
    private static final int QA_SERVER = 9640;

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

    /** 当前进程已经解析出的端口；没解析过时返回构建的首选段。 */
    static RuntimePorts current() {
        RuntimePorts value = resolved;
        return value == null ? preferred(BuildConfig.DEPLOYMENT) : value;
    }

    /** 部署代号对应的首选段，不做可用性检查。 */
    static RuntimePorts preferred(String deployment) {
        if ("prod".equals(deployment)) {
            return new RuntimePorts(PROD_SERVER, PROD_POSTGRES, PROD_MEILISEARCH, PROD_ADB);
        }
        if ("qa".equals(deployment)) {
            return new RuntimePorts(QA_SERVER, QA_SERVER + 1, QA_SERVER + 2, QA_SERVER + 3);
        }
        return block(slotOf(deployment));
    }

    /** Java String.hashCode 的稳定映射；负数也落到 0..4999。 */
    static int slotOf(String deployment) {
        return Math.floorMod(deployment.hashCode(), HASH_SLOTS);
    }

    static RuntimePorts block(int slot) {
        int base = HASH_BASE + HASH_STRIDE * Math.floorMod(slot, HASH_SLOTS);
        return new RuntimePorts(base, base + 1, base + 2, base + 3);
    }

    /**
     * 解析本次运行使用的端口段。prod / qa 不搬；其它 deployment 先读上次的后备段，
     * 再试首选段，最后顺延。只能在清理完上一轮运行环境进程之后调用。
     */
    static synchronized RuntimePorts resolve(File dataRoot) {
        String deployment = BuildConfig.DEPLOYMENT;
        RuntimePorts preferred = preferred(deployment);
        if (isFixed(deployment)) {
            resolved = preferred;
            return preferred;
        }
        RuntimePorts saved = read(dataRoot);
        if (saved != null && saved.isFree()) {
            resolved = saved;
            return saved;
        }
        // 有文件但读不出来/已不可用：删掉，别让下一次 load() 继续用它。
        delete(dataRoot);
        if (preferred.isFree()) {
            resolved = preferred;
            return preferred;
        }
        int start = slotOf(deployment);
        for (int step = 1; step < HASH_SLOTS; step++) {
            RuntimePorts candidate = block(start + step);
            if (candidate.isFree()) {
                Log.i(TAG, "port block fallback: " + preferred.describe() + " -> " + candidate.describe());
                write(dataRoot, candidate);
                resolved = candidate;
                return candidate;
            }
        }
        throw new IllegalStateException("没有可用的本机端口段（12000–31999）");
    }

    /**
     * 只读地装载上次使用的端口段：本机服务没在跑时，本机页/地址判断也要看到后备段，
     * 不能回落到首选段。Server 启动时 resolve() 会重新做可用性检查。
     */
    static synchronized RuntimePorts load(File dataRoot) {
        RuntimePorts value = resolved;
        if (value != null) return value;
        if (isFixed(BuildConfig.DEPLOYMENT)) {
            value = preferred(BuildConfig.DEPLOYMENT);
        } else {
            RuntimePorts saved = read(dataRoot);
            value = saved == null ? preferred(BuildConfig.DEPLOYMENT) : saved;
        }
        resolved = value;
        return value;
    }

    /** 上次写入的后备段；读不到或不属于当前 deployment 返回 null。不做可用性检查。 */
    static RuntimePorts saved(File dataRoot) {
        return read(dataRoot);
    }

    /** 接管上一轮自己的 Server 时，让 current() 也指向那一组端口。 */
    static void use(RuntimePorts ports) {
        resolved = ports;
    }

    /** 接管到首选段时清掉不再使用的后备记录，避免服务停止后本机页显示旧端口。 */
    static void discardSaved(File dataRoot) {
        delete(dataRoot);
    }

    static boolean isFixed(String deployment) {
        return "prod".equals(deployment) || "qa".equals(deployment);
    }

    /**
     * 端口段是否可用：只看 Server / PG / Meili。
     *
     * adb server 是客户端按需拉起的常驻进程，不是本 App 的监听服务；它占着本构建的 adb 端口
     * 是正常状态，不能因此换整个端口段（否则每次重启都会因为旧 adb server 写一次后备）。
     * 端口段的身份由三个服务端口决定，adb 端口随段分配。
     */
    boolean isFree() {
        return !portOpen(server) && !portOpen(postgres) && !portOpen(meilisearch);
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

    private static RuntimePorts read(File dataRoot) {
        File file = new File(dataRoot, FILE_NAME);
        if (!file.isFile()) return null;
        try {
            JSONObject json = new JSONObject(new String(
                    Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
            if (!BuildConfig.DEPLOYMENT.equals(json.optString("deployment", ""))) return null;
            int server = json.optInt("server", -1);
            int postgres = json.optInt("postgres", -1);
            int meilisearch = json.optInt("meilisearch", -1);
            int adb = json.optInt("adb", -1);
            if (server < 1024 || server + 3 > 65535) return null;
            if (postgres != server + 1 || meilisearch != server + 2 || adb != server + 3) return null;
            return new RuntimePorts(server, postgres, meilisearch, adb);
        } catch (Exception error) {
            Log.w(TAG, "read " + FILE_NAME + " failed", error);
            return null;
        }
    }

    private static void write(File dataRoot, RuntimePorts ports) {
        try {
            JSONObject json = new JSONObject();
            json.put("deployment", BuildConfig.DEPLOYMENT);
            json.put("server", ports.server);
            json.put("postgres", ports.postgres);
            json.put("meilisearch", ports.meilisearch);
            json.put("adb", ports.adb);
            File file = new File(dataRoot, FILE_NAME);
            Files.write(file.toPath(), json.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Exception error) {
            // 写失败只影响下次启动能否复用后备段；本次仍用选中的端口，不阻断启动。
            Log.w(TAG, "write " + FILE_NAME + " failed", error);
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
}

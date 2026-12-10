package com.beecodeai.app.server;

import android.content.Context;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;

/**
 * 原生命令执行、端口探测与子进程回收。
 *
 * <p>为什么单独一个类：监护服务、启动流水线、备份、屏幕控制都要跑命令/等端口；
 * 这些逻辑与「谁在跑」无关，混在 Service 里会让每个调用点都重复一份等待和回收。
 */
final class RuntimeExec {
    /** 只有 App 自己拉起的原生子进程；声明进程不在这里，由 AMS 管。 */
    private static final Set<Process> CHILDREN = Collections.synchronizedSet(new HashSet<>());

    private RuntimeExec() {}

    /** 跑命令并把输出写进日志；返回退出码，超时返回 124。 */
    static int run(Context context, String[] command, File root, FileOutputStream log) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.redirectErrorStream(true);
        builder.directory(root);
        builder.environment().putAll(RuntimeEnvironment.build(root, dataRoot(context)));
        Process process = builder.start();
        CHILDREN.add(process);
        Thread readerThread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) RuntimeLog.write(log, line);
            } catch (Exception ignored) {
            }
        }, "bee-runtime-output");
        readerThread.setDaemon(true);
        readerThread.start();
        try {
            if (!process.waitFor(90, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                RuntimeLog.write(log, "TIMEOUT");
                return 124;
            }
            return process.exitValue();
        } finally {
            CHILDREN.remove(process);
        }
    }

    /** 跑命令并收集输出，用于需要校验输出标记的自检（退出码为 0 不等于真的执行了）。 */
    static String runCapture(Context context, String[] command, File root) throws Exception {
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.redirectErrorStream(true);
        builder.directory(root);
        builder.environment().putAll(RuntimeEnvironment.build(root, dataRoot(context)));
        Process process = builder.start();
        CHILDREN.add(process);
        StringBuilder output = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) output.append(line).append('\n');
        } finally {
            process.waitFor(30, TimeUnit.SECONDS);
            CHILDREN.remove(process);
        }
        return output.toString();
    }

    /** 回收 App 拉起的原生子进程（声明进程由各自的 Runtime 停）。 */
    static void killChildren() {
        List<Process> children;
        synchronized (CHILDREN) {
            children = new ArrayList<>(CHILDREN);
            CHILDREN.clear();
        }
        for (Process child : children) {
            child.destroyForcibly();
        }
    }

    static File dataRoot(Context context) {
        return new File(context.getFilesDir(), "data");
    }

    /** 等端口真正释放：进程退出后系统还要回收套接字，立刻重起会撞端口。 */
    static void waitForPortClosed(int port, long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress("127.0.0.1", port), 300);
            } catch (Exception closed) {
                return;
            }
            sleep(200);
        }
    }

    /** 等端口可连接；取消会提前返回 false。 */
    static boolean waitForPort(String host, int port, long timeoutMs, Cancel cancel) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (cancel != null && cancel.cancelled()) return false;
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress(host, port), 1000);
                return true;
            } catch (Exception ignored) {
                sleep(500);
            }
        }
        return false;
    }

    static boolean isPortOpen(int port) {
        return RuntimePorts.portOpen(port);
    }

    /**
     * 清理上一轮记录下来的原生子进程。App 看不到其它进程的 /proc（实测 /proc 里没有 PID 目录、
     * cmdline 也读不到），所以启动子进程时把 pid 记到 data/runtime.pids，下次启动按记录清理。
     * 只能杀到「上一次运行自己记下的 pid」：进程已退出时 kill 是空操作，pid 被别的 App 复用时
     * 内核会拒绝（不同 UID），同 UID 内被复用（例如 WebView 渲染进程）是这套记录的已知代价。
     */
    static boolean reclaim(Context context, File dataRoot, FileOutputStream log) {
        File file = new File(dataRoot, "runtime.pids");
        if (!file.isFile()) return true;
        String content;
        try {
            content = new String(java.nio.file.Files.readAllBytes(file.toPath()),
                    java.nio.charset.StandardCharsets.UTF_8);
        } catch (Exception error) {
            return true;
        }
        // 先删记录再杀：本次启动若也失败，不要重复对同一批 pid 动手。
        //noinspection ResultOfMethodCallIgnored
        file.delete();
        List<Integer> stale = new ArrayList<>();
        for (String line : content.split("\\n")) {
            try {
                int pid = Integer.parseInt(line.trim());
                if (pid > 0) stale.add(pid);
            } catch (NumberFormatException ignored) {
            }
        }
        if (stale.isEmpty()) return true;
        RuntimeLog.write(log, "stale runtime processes: " + stale);
        // 记录文件长期保留上一轮 pid：pid 回绕后可能正好等于本进程，别把自己 SIGKILL 掉。
        int self = android.os.Process.myPid();
        for (int pid : stale) {
            if (pid == self) continue;
            android.os.Process.killProcess(pid);
        }
        // 只等 Server 端口不够：旧进程还活着时会握着数据库目录 / 端口，新进程起不来，
        // 表现是 60 秒后的「数据库启动超时」。所以先等被杀的进程真的退出，再看端口。
        int previous = RuntimePorts.savedServerPort(dataRoot);
        if (previous <= 0) {
            previous = RuntimePorts.preferred(com.beecodeai.app.BuildConfig.DEPLOYMENT).server;
        }
        long deadline = System.currentTimeMillis() + 10_000;
        while (System.currentTimeMillis() < deadline
                && (anyProcessAlive(stale) || isPortOpen(previous))) {
            sleep(100);
        }
        boolean alive = anyProcessAlive(stale);
        boolean released = !alive && !isPortOpen(previous);
        // kill 是静默的（native 不看返回值）：日志放到等进程/端口之后，才不会骗人。
        RuntimeLog.write(log, "stale runtime processes killed: " + stale
                + (released ? ", previous ports released"
                : ", previous runtime still busy:"
                + (alive ? " processes=" + stale : "")
                + (isPortOpen(previous) ? " server=" + previous : "")));
        return released;
    }

    /** 等同一个 UID 的进程真的退出；pid 未知时给一个固定的收敛时间。 */
    static void waitForProcessExit(int pid, long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        if (pid > 0) {
            while (System.currentTimeMillis() < deadline && new File("/proc/" + pid).exists()) {
                sleep(100);
            }
            return;
        }
        sleep(Math.min(1_500, timeoutMs));
    }

    static boolean anyProcessAlive(List<Integer> pids) {
        for (int pid : pids) {
            if (pid <= 0) continue;
            if (new File("/proc/" + pid).exists()) return true;
        }
        return false;
    }

    private static void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /** 等待过程中的取消信号：组件命令改 desired 后，正在跑的一步要能提前退出。 */
    interface Cancel {
        boolean cancelled();
    }
}

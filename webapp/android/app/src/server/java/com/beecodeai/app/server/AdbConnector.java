package com.beecodeai.app.server;

import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Map;
import java.io.ByteArrayOutputStream;

/**
 * 无线调试的连接与命令执行：配对/连接循环、状态回读、adb 命令、target 文件发布。
 *
 * <p>状态仍只有一份、仍在 AdbController：本类持 owner 引用，字段访问与拆分前同一套互斥
 * （worker 单线程 + AdbController 的 monitor）。
 */
final class AdbConnector {
    private final AdbController owner;

    AdbConnector(AdbController owner) {
        this.owner = owner;
    }

    String oneLine(String output) {
        if (output == null) return "";
        return output.replace('\n', ' ').replace('\r', ' ').trim();
    }

    /**
     * 一次连接尝试：把本机候选端口挨个试（最多 4 个），成功即停。
     *
     * <p>explicit=true 只用于「用户动作 / 开关或网络事件 / 健康检查失败」：
     * 这时显示「连接中」；后台 30/60 秒兜底用 explicit=false，状态词不变。
     */
    void connectCycle(boolean explicit) {
        connectCycle(explicit, 0);
    }

    void connectCycle(boolean explicit, int followUps) {
        if (!owner.available() || owner.disabled) return;
        if (!runtimeActive()) return;
        if (owner.busy) {
            // 用户刷新/事件在连接轮询进行中到达：排队补一轮，不能直接丢掉后把状态留在 searching。
            owner.connector.requestConnect();
            return;
        }
        if (!owner.signals.wirelessDebuggingEnabled()) {
            markOff("connectCycle: wireless off");
            return;
        }
        if (owner.connected) return;
        owner.busy = true;
        if (explicit) {
            owner.setState(AdbController.STATE_SEARCHING, "connect cycle");
            owner.lastError = "";
        }
        owner.worker.execute(() -> {
            long generation = owner.candidateGeneration.get();
            long deadline = System.currentTimeMillis() + 8000L;
            boolean authFailure = false;
            boolean retryAfterAuthFailure = false;
            boolean wasNeedsPair = AdbController.STATE_NEEDS_PAIR.equals(AdbController.state);
            try {
                long now = System.currentTimeMillis();
                List<AdbCandidates.Candidate> candidates = owner.connectCandidates.ordered(now);
                int tried = 0;
                for (AdbCandidates.Candidate candidate : candidates) {
                    if (tried >= AdbController.MAX_CANDIDATES) break;
                    if (System.currentTimeMillis() > deadline) {
                        owner.controlLog.write("connect round deadline reached");
                        break;
                    }
                    if (now - candidate.failedAt < 3000L) continue;
                    tried++;
                    String target = "127.0.0.1:" + candidate.port;
                    String output = exec(2, "connect", target);
                    if (isDevice(target)) {
                        // 只看运行时是不是还在跑：not_ready 也可能是「adb 缺失」或读状态的残留，
                        // 拿它当终止条件会把已经连上的结果丢掉。
                        if (owner.disabled || !runtimeActive()) return;
                        owner.connected = true;
                        owner.connectedTarget = target;
                        owner.failedCycles = 0;
                        owner.authFailures = 0;
                        owner.setState(AdbController.STATE_CONNECTED, "connected " + candidate.port);
                        owner.lastError = "";
                        owner.prefs.edit().putBoolean("paired", true).apply();
                        owner.connectCandidates.retainOnly(candidate.port);
                        owner.controlLog.write("connected " + candidate.port);
                        return;
                    }
                    boolean reachable = owner.discovery.tcpReachable(candidate.port);
                    AdbFailure.Kind kind = AdbFailure.classify(output, reachable);
                    if (kind == AdbFailure.Kind.AUTH) authFailure = true;
                    owner.connectCandidates.failed(candidate.port, now);
                    owner.controlLog.write("connect " + candidate.port + " kind=" + kind
                            + " reachable=" + reachable + " out=" + oneLine(output));
                    if (System.currentTimeMillis() > deadline) {
                        owner.controlLog.write("connect round deadline reached");
                        break;
                    }
                }
                if (owner.disabled || !runtimeActive()) return;
                owner.authFailures = authFailure ? owner.authFailures + 1 : 0;
                if (!owner.pairingCandidates.isEmpty()) {
                    // 配对弹窗还在：这个状态对用户最可操作，先不要被上一次认证失败覆盖。
                    owner.setState(AdbController.STATE_WAITING_PAIR, "pairing service present");
                    owner.lastError = "";
                } else if (AdbFailure.needsPairing(owner.authFailures, wasNeedsPair)) {
                    owner.setState(AdbController.STATE_NEEDS_PAIR, "auth failure");
                    owner.lastError = "配对已失效，重新配对后才能操作这台手机。";
                    owner.controlLog.write("needs_pair after " + owner.authFailures + " auth rounds");
                } else if (authFailure) {
                    // adb server 冷启动后的第一次握手会假失败：8 秒后再试一轮，别急着让用户去重新配对，
                    // 也别让他盯着「连接中」等满 30 秒的看护节拍。
                    owner.setState(AdbController.STATE_SEARCHING, "auth retry");
                    owner.lastError = "";
                    owner.controlLog.write("auth retry round " + owner.authFailures);
                    retryAfterAuthFailure = true;
                } else {
                    owner.setState(AdbController.STATE_DISCONNECTED, "no candidate connected");
                    owner.lastError = "没找到无线调试端口。正在自动重试；一直连不上可以重新配对。";
                }
            } catch (Exception error) {
                Log.w(AdbController.TAG, "connect cycle threw", error);
                owner.controlLog.write("connect cycle threw " + error);
                owner.lastError = "连接失败，正在自动重试…";
                owner.setState(AdbController.STATE_DISCONNECTED, "connect cycle threw");
            } finally {
                owner.busy = false;
                syncTarget();
                if (retryAfterAuthFailure) {
                    retryAfterAuthFailure = false;
                    // adb server 冷启动后的第一次握手假失败：8 秒后再试，别等满 30 秒的看护节拍。
                    wakeAfter(AdbController.AUTH_RETRY_MS);
                }
                if (owner.candidateGeneration.get() != generation && followUps < AdbController.MAX_FOLLOW_UP) {
                    connectCycle(false, followUps + 1);
                }
                if (owner.connectListener == null || owner.pairingListener == null) {
                    owner.discovery.startDiscovery();
                }
            }
        });
    }

    void pair(String code, Runnable onDone) {
        if (owner.disabled) return;
        long now = System.currentTimeMillis();
        List<AdbCandidates.Candidate> candidates = owner.pairingCandidates.ordered(now);
        if (candidates.isEmpty()) {
            owner.lastError = "没发现配对服务，先点「使用配对码配对设备」";
            if (onDone != null) onDone.run();
            return;
        }
        owner.busy = true;
        owner.worker.execute(() -> {
            boolean succeeded = false;
            try {
                String lastOutput = "";
                for (AdbCandidates.Candidate candidate : candidates) {
                    String target = "127.0.0.1:" + candidate.port;
                    String output = exec(10, "pair", target, code);
                    lastOutput = output;
                    if (output.contains("Successfully paired")) {
                        succeeded = true;
                        owner.prefs.edit().putBoolean("paired", true).apply();
                        owner.pairingCandidates.clear();
                        owner.lastError = "配对成功，正在连接…";
                        owner.controlLog.write("paired " + candidate.port);
                        break;
                    }
                    owner.controlLog.write("pair " + candidate.port + " failed out=" + oneLine(output));
                }
                if (!succeeded) {
                    owner.pairingCandidates.clear();
                    owner.lastError = "配对失败：配对码可能已过期，请重新打开配对弹窗";
                    owner.setState(AdbController.STATE_NEEDS_PAIR, "pair failed");
                    owner.controlLog.write("pair failed last=" + oneLine(lastOutput));
                }
            } catch (Exception error) {
                owner.lastError = String.valueOf(error);
                owner.controlLog.write("pair threw " + error);
            } finally {
                owner.busy = false;
                syncTarget();
                if (succeeded) {
                    owner.connectCandidates.resetFailures();
                    owner.discovery.startDiscovery();
                    connectCycle(true);
                }
                if (onDone != null) onDone.run();
            }
        });
    }

    void markOff(String reason) {
        boolean wasConnected = owner.connected;
        owner.connected = false;
        owner.connectedTarget = null;
        owner.connectCandidates.clear();
        owner.pairingCandidates.clear();
        owner.failedCycles = 0;
        if (!owner.disabled) owner.setState(AdbController.STATE_OFF, reason);
        owner.lastError = "";
        syncTarget();
        if (wasConnected) owner.controlLog.write("mark off: " + reason);
    }

    void tick() {
        long delay = AdbController.WATCHDOG_OFF_MS;
        try {
            if (!owner.watchdogRunning) return;
            if (!runtimeActive()) return;
            if (owner.disabled) {
                owner.setState(AdbController.STATE_DISABLED, "watchdog: disabled");
                return;
            }
            if (!owner.signals.wirelessDebuggingEnabled()) {
                markOff("watchdog: wireless off");
                return;
            }
            if (owner.connected) {
                owner.checkState();
                return;
            }
            if (AdbController.STATE_OFF.equals(AdbController.state) || AdbController.STATE_DISABLED.equals(AdbController.state)) {
                owner.setState(AdbController.STATE_SEARCHING, "watchdog: wireless on");
            }
            if (owner.connectListener == null || owner.pairingListener == null) owner.discovery.startDiscovery();
            connectCycle(false);
            owner.failedCycles++;
            delay = owner.failedCycles >= 3 ? AdbController.WATCHDOG_CONNECTED_MS : AdbController.WATCHDOG_DISCONNECTED_MS;
        } catch (Throwable error) {
            Log.w(AdbController.TAG, "watchdog tick failed", error);
            owner.controlLog.write("watchdog tick failed " + error);
        } finally {
            scheduleTick(delay);
        }
    }

    void scheduleTick(long delayMs) {
        if (!owner.watchdogRunning) return;
        synchronized (this) {
            if (!owner.watchdogRunning) return;
            if (owner.scheduledTick != null) owner.scheduledTick.cancel(false);
            owner.scheduledTick = owner.scheduler.schedule(this::tick, Math.max(0, delayMs), TimeUnit.MILLISECONDS);
        }
    }

    void wake() {
        if (owner.watchdogRunning) scheduleTick(0);
    }

    /** 发现/启动失败时不要立刻重试，交给 30 秒看护，避免 NSD 持续失败时形成 2 秒循环。 */
    void wakeAfter(long delayMs) {
        if (owner.watchdogRunning) scheduleTick(delayMs);
    }

    /** 解析到新端口后 100ms 去抖合并，避免同一轮发现把候选冲掉；忙时由 cycle 结束的 generation 检查补一轮。 */
    void requestConnect() {
        synchronized (owner.connectRequestLock) {
            if (owner.connectRequestFuture != null) owner.connectRequestFuture.cancel(false);
            owner.connectRequestFuture = owner.scheduler.schedule(() -> {
                synchronized (owner.connectRequestLock) {
                    owner.connectRequestFuture = null;
                }
                connectCycle(false);
            }, 100, TimeUnit.MILLISECONDS);
        }
    }

    boolean runtimeActive() {
        return RuntimeState.SERVER_RUNNING.equals(RuntimeState.serverState())
                || RuntimeState.DAEMON_RUNNING.equals(RuntimeState.daemonState());
    }

    /**
     * 把当前 adb 目标投影到运行时文件：技能脚本和 vision 只认这个文件，不猜 adb devices
     * 的第一台。文件只由这里写；断开、关闭、启动时清掉，避免 Skill 连到旧目标。
     */
    synchronized void syncTarget() {
        String target = owner.connected ? owner.connectedTarget : null;
        if (target == null || target.isEmpty()) {
            if (owner.publishedTarget != null || owner.adbTargetFile.exists()) {
                if (owner.adbTargetFile.exists() && !owner.adbTargetFile.delete()) {
                    Log.w(AdbController.TAG, "cannot delete adb target file");
                }
            }
            owner.publishedTarget = null;
            return;
        }
        if (target.equals(owner.publishedTarget) && owner.adbTargetFile.isFile()) return;
        File directory = owner.adbTargetFile.getParentFile();
        if (directory != null && !directory.isDirectory() && !directory.mkdirs() && !directory.isDirectory()) {
            Log.w(AdbController.TAG, "cannot create adb target directory");
            return;
        }
        File temporary = new File(owner.adbTargetFile.getPath() + ".tmp");
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(target.getBytes(StandardCharsets.UTF_8));
        } catch (IOException error) {
            Log.w(AdbController.TAG, "cannot write adb target", error);
            temporary.delete();
            return;
        }
        if (!temporary.renameTo(owner.adbTargetFile)) {
            owner.adbTargetFile.delete();
            if (!temporary.renameTo(owner.adbTargetFile)) {
                Log.w(AdbController.TAG, "cannot replace adb target");
                temporary.delete();
                return;
            }
        }
        owner.publishedTarget = target;
    }

    /** 只认这一个传输的「device」态：adb server 里可能同时留着旧端口的连接。 */
    boolean isDevice(String target) {
        return "device".equals(exec(2, "-s", target, "get-state").trim());
    }

    String exec(String... args) {
        return exec(20, args);
    }

    /** 读线程先启动，主线程只等 waitFor；adb 不退出时不会先卡在 readAll。 */
    String exec(long timeoutSeconds, String... args) {
        String[] command = new String[args.length + 1];
        command[0] = owner.adbBinary.getAbsolutePath();
        System.arraycopy(args, 0, command, 1, args.length);
        Process process = null;
        try {
            ProcessBuilder builder = new ProcessBuilder(command);
            builder.directory(owner.runtimeRoot);
            builder.redirectErrorStream(true);
            Map<String, String> env = builder.environment();
            env.putAll(RuntimeEnvironment.build(owner.runtimeRoot, owner.dataRoot));
            process = builder.start();
            final Process running = process;
            final ByteArrayOutputStream output = new ByteArrayOutputStream();
            Thread reader = new Thread(() -> {
                try (InputStream in = running.getInputStream()) {
                    byte[] buffer = new byte[8 * 1024];
                    int n;
                    while ((n = in.read(buffer)) > 0) {
                        synchronized (output) {
                            output.write(buffer, 0, n);
                            if (output.size() > 16 * 1024) break;
                        }
                    }
                } catch (Exception ignored) {
                }
            }, "bee-adb-reader");
            reader.setDaemon(true);
            reader.start();
            if (!process.waitFor(Math.max(1, timeoutSeconds), TimeUnit.SECONDS)) {
                process.destroy();
                reader.join(500);
                owner.controlLog.write("adb timeout " + String.join(" ", args));
                return "adb 命令超时";
            }
            reader.join(1000);
            synchronized (output) {
                return output.toString("UTF-8");
            }
        } catch (Exception error) {
            if (process != null) process.destroy();
            return String.valueOf(error);
        }
    }
}

package com.beecodeai.app.server;

/**
 * adb connect 失败的两种性质：端口过期（拒绝）或配对失效（端口可达但 adb 不让进）。
 *
 * <p>Android 11+ 的无线调试在客户端未配对时，连接会被 adbd 直接丢掉，adb 只输出一句
 * 「failed to connect to host:port」，不带 Connection refused。所以不能只看 adb 输出，
 * 还要看端口是否可达。纯 Java，方便单测。
 */
final class AdbFailure {
    enum Kind { AUTH, REFUSED, UNKNOWN }

    private AdbFailure() {
    }

    /**
     * 是否该让用户去重新配对。
     *
     * <p>一轮认证失败不下结论：adb server 冷启动后的第一次握手会假失败（端口可达但连接被拒），
     * 立刻显示「配对已失效」会把用户推去做一件没必要做的事。连续两轮都失败才认定配对失效；
     * 已经是这个状态就保持，别让提示在两轮之间来回跳。
     */
    static boolean needsPairing(int authFailures, boolean alreadyNeedsPair) {
        return alreadyNeedsPair || authFailures >= 2;
    }

    static Kind classify(String output, boolean tcpReachable) {
        String text = output == null ? "" : output;
        if (tcpReachable) {
            // 端口有人接但 adb 不认：配对失效（或 TLS 握手失败），最可能是需要重新配对。
            return Kind.AUTH;
        }
        if (text.contains("Connection refused") || text.contains("failed to connect")) {
            return Kind.REFUSED;
        }
        return Kind.UNKNOWN;
    }
}

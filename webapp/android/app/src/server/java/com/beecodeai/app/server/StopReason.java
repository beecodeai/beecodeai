package com.beecodeai.app.server;

/**
 * 主动停止原因的记账规则（纯函数，便于单测）。
 *
 * 为什么单独拎出来：原因只允许在这四个值里取（user-stop / backup / service-destroy /
 * unexpected），而且必须跟进程生命周期绑定——进程不在时置标记会留到下一次意外退出、
 * 把原因写错；先到的原因也不能被后到的 service-destroy 覆盖。这些规则只在真机上出过问题，
 * 用单测锁住。
 */
final class StopReason {
    static final String UNEXPECTED = "unexpected";

    private StopReason() {
    }

    /** 置原因：只有进程真的存在、且还没有原因时才生效（先到的原因优先）。 */
    static String mark(String current, boolean hasProcess, String reason) {
        if (!hasProcess) return current;
        if (current != null) return current;
        return reason;
    }

    /** 取出并清空；没有原因就是意外退出。 */
    static String take(String current) {
        return current == null ? UNEXPECTED : current;
    }
}

package com.beecodeai.app.server;

import java.util.Arrays;

/** DexMaker 代理收到的一次抽象类回调；只入队，由脚本线程 poll。 */
public final class CallbackEvent {
    public final String tag;
    public final String method;
    public final Object[] args;

    public CallbackEvent(String tag, String method, Object[] args) {
        this.tag = tag;
        this.method = method;
        this.args = args;
    }

    @Override
    public String toString() {
        return tag + "." + method + " " + Arrays.toString(args);
    }
}

package com.beecodeai.prodcore;

/**
 * One libbun VM per process. The JNI side owns the state machine so a second start cannot
 * be mistaken for success: bun_embed_run returns -1 on a double start, but the old POC
 * returned pthread_create's rc (0), so the host reported success. Here a second start
 * returns -EEXIST (-17) and logs, before the VM is touched.
 */
final class NativeHost {
    static final int STATE_IDLE = 0;
    static final int STATE_STARTING = 1;
    static final int STATE_RUNNING = 2;
    static final int STATE_EXITED = 3;
    static final int STATE_FAILED = 4;

    static {
        System.loadLibrary("bun");
        System.loadLibrary("corehost");
    }

    private NativeHost() {}

    /** 0 = started, -17 = already started (EEXIST), other negative = pthread error. */
    static native int start(String[] argv, String logPath);
    static native int status();
    static native void stop(int code);
    static native String lastError();

    static String stateName(int state) {
        switch (state) {
            case STATE_IDLE: return "idle";
            case STATE_STARTING: return "starting";
            case STATE_RUNNING: return "running";
            case STATE_EXITED: return "exited";
            case STATE_FAILED: return "failed";
            default: return "unknown(" + state + ")";
        }
    }
}

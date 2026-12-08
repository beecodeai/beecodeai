package com.beecodeai.app.server;

/**
 * libbunhost.so 的 JNI 入口。
 *
 * <p>状态都在 .so 里（一个进程只能起一个 VM，{@code bun_embed_run} 第二次返回 -1），
 * 这个类只做声明，只有 {@code :daemon} 进程里的 {@link DaemonService} 会调用它。
 */
final class BunHost {
    static final int STATE_IDLE = 0;
    static final int STATE_STARTING = 1;
    static final int STATE_RUNNING = 2;
    static final int STATE_EXITED = 3;
    static final int STATE_FAILED = 4;

    /**
     * 在独立线程里起 VM；返回 0 表示线程已起（VM 之后才就绪），负数表示参数/线程错误。
     * argv[0] 是 launcher 绝对路径，cwd 必须是 runtime 根（ART 进程的 cwd 是只读的 /）。
     */
    static native int nativeStart(String[] argv, String[] envp, String logPath, String cwd, String libPath);

    /** 0..4，见上面常量。 */
    static native int nativeStatus();

    /** 最近一次失败原因；没有失败时为空串。 */
    static native String nativeLastError();

    /** 给 daemon 发 SIGTERM，让它走自己的 drainRuntimes 优雅停机。 */
    static native void nativeStop();

    /** 兜底：直接请求 VM 以 code 退出（{@code bun_embed_request_exit}）。 */
    static native void nativeForceExit(int code);

    private BunHost() {}
}

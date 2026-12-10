package com.beecodeai.app.server;

/** :supervisor 与 :script 之间的 Binder 协议；只传路径/短字符串/数字。 */
final class ScriptProtocol {
    static final int TRANSACTION_PID = 0x0db1d;
    static final int TRANSACTION_RUN = 0x0db1e;

    static final String KEY_CODE_PATH = "codePath";
    static final String KEY_CWD = "cwd";
    static final String KEY_TIMEOUT_MS = "timeoutMs";
    static final String KEY_JOB_ID = "jobId";
    static final String KEY_RESULT_PATH = "resultPath";
    static final String KEY_ERROR = "error";

    static final int SUPPORTED_SDK = 34;
    static final long MAX_TIMEOUT_MS = 3_600_000L;
    static final int MAX_CODE_BYTES = 1_048_576;

    private ScriptProtocol() {}
}

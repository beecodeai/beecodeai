package com.beecodeai.app.server;

/** 一次脚本运行的内存记录；不落盘，进程结束即消失。 */
final class ScriptRunRecord {
    static final String RUNNING = "running";
    static final String SUCCEEDED = "succeeded";
    static final String FAILED = "failed";
    static final String TIMED_OUT = "timedOut";
    static final String KILLED = "killed";

    final String jobId;
    final long startedAt;
    final long timeoutMs;
    volatile String state = RUNNING;
    volatile long finishedAt;
    volatile String resultPath = "";
    volatile String error = "";

    ScriptRunRecord(String jobId, long timeoutMs) {
        this.jobId = jobId;
        this.timeoutMs = timeoutMs;
        this.startedAt = System.currentTimeMillis();
    }

    void finish(String nextState, String path, String message) {
        state = nextState;
        resultPath = path == null ? "" : path;
        error = message == null ? "" : message;
        finishedAt = System.currentTimeMillis();
    }
}

package com.beecodeai.app.server;

import java.io.OutputStream;
import java.io.PrintStream;
import java.io.UnsupportedEncodingException;

/**
 * 把当前脚本线程的 System.out/err 接到本次运行的缓冲；其他线程仍写原来的流。
 *
 * <p>脚本的 print 走 Interpreter.setOut，System.out 走这里；两者最终都进同一份 stdout。
 */
final class ScriptOutput {
    private static final ThreadLocal<PrintStream> LOCAL_OUT = new ThreadLocal<>();
    private static final ThreadLocal<PrintStream> LOCAL_ERR = new ThreadLocal<>();
    private static PrintStream originalOut;
    private static PrintStream originalErr;
    private static boolean installed;

    private ScriptOutput() {}

    static synchronized void install() {
        if (installed) return;
        installed = true;
        originalOut = System.out;
        originalErr = System.err;
        System.setOut(stream(new OutputStream() {
            @Override public void write(int b) { target(LOCAL_OUT, originalOut).write(b); }
            @Override public void write(byte[] b, int off, int len) { target(LOCAL_OUT, originalOut).write(b, off, len); }
            @Override public void flush() { target(LOCAL_OUT, originalOut).flush(); }
        }));
        System.setErr(stream(new OutputStream() {
            @Override public void write(int b) { target(LOCAL_ERR, originalErr).write(b); }
            @Override public void write(byte[] b, int off, int len) { target(LOCAL_ERR, originalErr).write(b, off, len); }
            @Override public void flush() { target(LOCAL_ERR, originalErr).flush(); }
        }));
    }

    static void bind(PrintStream out, PrintStream err) {
        LOCAL_OUT.set(out);
        LOCAL_ERR.set(err);
    }

    static void clear() {
        LOCAL_OUT.remove();
        LOCAL_ERR.remove();
    }

    private static PrintStream stream(OutputStream output) {
        try {
            return new PrintStream(output, true, "UTF-8");
        } catch (UnsupportedEncodingException error) {
            throw new AssertionError(error);
        }
    }

    private static PrintStream target(ThreadLocal<PrintStream> local, PrintStream fallback) {
        PrintStream stream = local.get();
        return stream == null ? fallback : stream;
    }
}
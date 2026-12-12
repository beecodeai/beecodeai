package com.beecodeai.app.server;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.PrintStream;
import java.io.PrintWriter;
import java.io.StringReader;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import bsh.EvalError;
import bsh.Interpreter;
import bsh.Primitive;
import bsh.TargetError;

/** 在 :script 进程里执行一次脚本；每次一个新 Interpreter，结果写结果文件。 */
final class ScriptExecutor {
    private static final String TAG = "BeeScriptExecutor";
    private static final long GRACE_MS = 3_000L;

    private final Context context;
    private final File resultDir;
    private final ConcurrentHashMap<String, ScriptRunRecord> records = new ConcurrentHashMap<>();
    private final ActivityBridge activity;
    private final CountDownLatch accessibilityLatch = new CountDownLatch(1);
    private volatile AccessibilityFacade accessibility;
    private boolean accessibilityBound;

    private final ServiceConnection accessibilityConnection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            accessibility = new AccessibilityFacade(IAccessibilityBridge.Stub.asInterface(binder));
            accessibilityLatch.countDown();
        }

        @Override public void onServiceDisconnected(ComponentName name) {
            accessibility = null;
        }
    };

    ScriptExecutor(Context context) {
        this.context = context.getApplicationContext();
        this.resultDir = new File(context.getCacheDir(), "script-results");
        if (!resultDir.isDirectory() && !resultDir.mkdirs()) {
            Log.w(TAG, "cannot create result dir " + resultDir);
        }
        ScriptOutput.install();
        activity = new ActivityBridge(this.context);
        bindAccessibility();
    }

    private void bindAccessibility() {
        try {
            Intent intent = new Intent(context, AccessibilityBridgeService.class);
            accessibilityBound = context.bindService(intent, accessibilityConnection, Context.BIND_AUTO_CREATE);
        } catch (Throwable error) {
            Log.w(TAG, "bind accessibility bridge failed", error);
        }
        if (!accessibilityBound) accessibilityLatch.countDown();
    }

    private AccessibilityFacade awaitAccessibility() {
        if (accessibility != null) return accessibility;
        try {
            accessibilityLatch.await(3, TimeUnit.SECONDS);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
        return accessibility;
    }

    void close() {
        if (accessibilityBound) {
            try { context.unbindService(accessibilityConnection); } catch (Throwable ignored) {}
            accessibilityBound = false;
        }
        accessibility = null;
        accessibilityLatch.countDown();
    }

    String run(String codePath, String cwd, long timeoutMs, String jobId) throws Exception {
        long startedAt = System.currentTimeMillis();
        ScriptRunRecord record = new ScriptRunRecord(jobId, timeoutMs);
        records.put(jobId, record);
        Log.i(TAG, "run job=" + jobId + " timeoutMs=" + timeoutMs);
        ByteArrayOutputStream outBytes = new ByteArrayOutputStream();
        ByteArrayOutputStream errBytes = new ByteArrayOutputStream();
        PrintStream out = new PrintStream(outBytes, true, "UTF-8");
        PrintStream err = new PrintStream(errBytes, true, "UTF-8");
        ScriptCallbackBridge callbacks = null;
        Interpreter interpreter = null;
        Throwable failure = null;
        Object returnValue = null;
        AtomicBoolean done = new AtomicBoolean(false);
        Thread worker = Thread.currentThread();
        Thread watchdog = new Thread(() -> {
            try {
                Thread.sleep(timeoutMs);
            } catch (InterruptedException stopped) {
                return;
            }
            if (done.get()) return;
            record.state = ScriptRunRecord.TIMED_OUT;
            worker.interrupt();
            try {
                Thread.sleep(GRACE_MS);
            } catch (InterruptedException stopped) {
                return;
            }
            if (!done.get()) {
                record.state = ScriptRunRecord.KILLED;
                Log.w(TAG, "script " + jobId + " ignored interrupt; killing :script");
                android.os.Process.killProcess(android.os.Process.myPid());
            }
        }, "script-watchdog-" + jobId);
        watchdog.setDaemon(true);

        try {
            if (timeoutMs <= 0) throw new IllegalArgumentException("timeoutMs must be positive");
            File codeFile = new File(codePath);
            if (!codeFile.isFile()) throw new IllegalArgumentException("script file not found: " + codePath);
            if (codeFile.length() > ScriptProtocol.MAX_CODE_BYTES) {
                throw new IllegalArgumentException("脚本超过 1MB");
            }
            String code = new String(Files.readAllBytes(codeFile.toPath()), StandardCharsets.UTF_8);
            ScriptOutput.bind(out, err);
            interpreter = new Interpreter();
            interpreter.setOut(out);
            interpreter.setErr(err);
            interpreter.set("context", context);
            interpreter.set("cwd", cwd == null ? "" : cwd);
            callbacks = new ScriptCallbackBridge(context);
            interpreter.set("callbacks", callbacks);
            interpreter.set("activity", activity);
            interpreter.set("accessibility", awaitAccessibility());
            watchdog.start();
            returnValue = interpreter.eval(new StringReader(code), interpreter.getNameSpace(), codeFile.getName());
        } catch (Throwable error) {
            failure = error;
        } finally {
            done.set(true);
            watchdog.interrupt();
            ScriptOutput.clear();
            if (callbacks != null) callbacks.close();
            try { out.flush(); } catch (Throwable ignored) {}
            try { err.flush(); } catch (Throwable ignored) {}
        }

        boolean timedOut = ScriptRunRecord.TIMED_OUT.equals(record.state)
                || ScriptRunRecord.KILLED.equals(record.state);
        JSONObject result = new JSONObject();
        try {
            result.put("ok", failure == null && !timedOut);
            result.put("stdout", outBytes.toString("UTF-8"));
            if (failure == null && !timedOut) {
                Object unwrapped = Primitive.unwrap(returnValue);
                result.put("result", unwrapped == null ? JSONObject.NULL : String.valueOf(unwrapped));
                result.put("error", JSONObject.NULL);
            } else {
                result.put("result", JSONObject.NULL);
                result.put("error", errorObject(timedOut, timeoutMs, failure, errBytes.toString("UTF-8")));
            }
            result.put("durationMs", System.currentTimeMillis() - startedAt);
        } catch (Exception error) {
            Log.w(TAG, "build result failed", error);
        }

        File resultFile = new File(resultDir, jobId + ".json");
        Files.write(resultFile.toPath(), result.toString().getBytes(StandardCharsets.UTF_8));
        record.finish(timedOut ? ScriptRunRecord.TIMED_OUT
                        : failure == null ? ScriptRunRecord.SUCCEEDED : ScriptRunRecord.FAILED,
                resultFile.getAbsolutePath(),
                failure == null ? "" : messageOf(failure));
        Log.i(TAG, "done job=" + jobId + " state=" + record.state
                + " durationMs=" + (System.currentTimeMillis() - startedAt)
                + " stdoutBytes=" + outBytes.size());
        records.remove(jobId);
        return resultFile.getAbsolutePath();
    }

    private static JSONObject errorObject(boolean timedOut, long timeoutMs, Throwable failure, String stderr)
            throws Exception {
        JSONObject error = new JSONObject();
        error.put("code", timedOut ? "Timeout" : "ScriptError");
        String message;
        String trace = "";
        if (timedOut) {
            message = "脚本超过 " + (timeoutMs / 1000.0) + " 秒没有结束";
            trace = stderr;
        } else if (failure instanceof TargetError) {
            TargetError target = (TargetError) failure;
            message = target.getMessage();
            trace = target.getScriptStackTrace();
        } else if (failure instanceof EvalError) {
            EvalError eval = (EvalError) failure;
            message = eval.getErrorText();
            trace = eval.getScriptStackTrace();
        } else {
            message = messageOf(failure);
            trace = stackOf(failure);
        }
        error.put("message", message == null ? "" : message);
        error.put("trace", trace == null ? "" : trace);
        return error;
    }

    private static String messageOf(Throwable error) {
        if (error == null) return "";
        String message = error.getMessage();
        return message == null || message.isEmpty() ? error.toString() : message;
    }

    private static String stackOf(Throwable error) {
        if (error == null) return "";
        StringWriter buffer = new StringWriter();
        error.printStackTrace(new PrintWriter(buffer));
        return buffer.toString();
    }
}
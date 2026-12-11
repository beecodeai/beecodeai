package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.UUID;

/**
 * 监护进程里的脚本协调者：持有 :script 的 Binder，负责 run 转发/结果文件/状态。
 * 不监听 HTTP；HTTP 入口在 LocalControlServer。
 */
final class ScriptRuntime {
    private static final String TAG = "BeeScriptRuntime";

    private final Context context;
    private final ManagedProcess process;
    private volatile IBinder binder;
    private volatile boolean lost;

    ScriptRuntime(Context context) {
        this.context = context.getApplicationContext();
        this.process = new ManagedProcess(context, "script", new ManagedProcess.Listener() {
            @Override
            public void onConnected(ManagedProcess source, IBinder next) {
                binder = next;
                lost = false;
                ScriptRuntime.this.process.resetRebindBudget();
                Log.i(TAG, "script service connected");
            }

            @Override
            public void onDisconnected(ManagedProcess source) {
                binder = null;
                Log.w(TAG, "script service disconnected");
            }

            @Override
            public void onLost(ManagedProcess source) {
                binder = null;
                lost = true;
                Log.w(TAG, "script service lost");
            }
        });
    }

    synchronized void ensureStarted() {
        if (Build.VERSION.SDK_INT < ScriptProtocol.SUPPORTED_SDK) return;
        if (process.isAlive() || process.isBound() || process.isRebinding()) return;
        process.bind(new Intent(context, ScriptService.class));
    }

    JSONObject run(String code, String cwd, long timeoutMs) throws ScriptException {
        if (Build.VERSION.SDK_INT < ScriptProtocol.SUPPORTED_SDK) {
            throw new ScriptException(501, "Unsupported", "需要 Android 14 及以上");
        }
        if (timeoutMs <= 0 || timeoutMs > ScriptProtocol.MAX_TIMEOUT_MS) {
            throw new ScriptException(400, "InvalidParams", "timeoutMs 必须在 1 到 3600000 之间");
        }
        if (code == null || code.getBytes(StandardCharsets.UTF_8).length > ScriptProtocol.MAX_CODE_BYTES) {
            throw new ScriptException(400, "InvalidParams", "脚本超过 1MB");
        }
        ensureStarted();
        IBinder target = binder;
        if (target == null || lost) {
            throw new ScriptException(503, "ScriptUnavailable", "脚本引擎不可用，请稍后重试");
        }

        long runStartedAt = System.currentTimeMillis();
        String jobId = UUID.randomUUID().toString();
        File jobDir = new File(context.getCacheDir(), "script-jobs");
        File resultFile = new File(context.getCacheDir(), "script-results/" + jobId + ".json");
        File codeFile = new File(jobDir, jobId + ".bsh");
        try {
            if (!jobDir.isDirectory() && !jobDir.mkdirs()) {
                throw new ScriptException(503, "ScriptUnavailable", "无法创建脚本目录");
            }
            Files.write(codeFile.toPath(), code.getBytes(StandardCharsets.UTF_8));

            Bundle request = new Bundle();
            request.putString(ScriptProtocol.KEY_CODE_PATH, codeFile.getAbsolutePath());
            request.putString(ScriptProtocol.KEY_CWD, cwd == null ? "" : cwd);
            request.putLong(ScriptProtocol.KEY_TIMEOUT_MS, timeoutMs);
            request.putString(ScriptProtocol.KEY_JOB_ID, jobId);

            Parcel data = Parcel.obtain();
            Parcel reply = Parcel.obtain();
            Bundle response;
            try {
                data.writeBundle(request);
                if (!target.transact(ScriptProtocol.TRANSACTION_RUN, data, reply, 0)) {
                    throw new ScriptException(503, "ScriptUnavailable", "脚本引擎没有响应");
                }
                response = reply.readBundle(ScriptRuntime.class.getClassLoader());
            } finally {
                reply.recycle();
                data.recycle();
            }
            if (response == null) {
                throw new ScriptException(503, "ScriptUnavailable", "脚本引擎没有返回结果");
            }
            String error = response.getString(ScriptProtocol.KEY_ERROR);
            if (error != null && !error.isEmpty()) {
                throw new ScriptException(503, "ScriptUnavailable", error);
            }
            String resultPath = response.getString(ScriptProtocol.KEY_RESULT_PATH);
            if (resultPath == null || resultPath.isEmpty() || !new File(resultPath).isFile()) {
                throw new ScriptException(503, "ScriptUnavailable", "脚本结果文件不存在");
            }
            String json = new String(Files.readAllBytes(new File(resultPath).toPath()), StandardCharsets.UTF_8);
            try {
                return new JSONObject(json);
            } catch (Throwable errorJson) {
                throw new ScriptException(503, "ScriptUnavailable", "脚本结果不是有效 JSON");
            } finally {
                delete(new File(resultPath));
            }
        } catch (ScriptException error) {
            throw error;
        } catch (Throwable error) {
            if (System.currentTimeMillis() - runStartedAt >= timeoutMs) {
                return timeoutResult(timeoutMs, runStartedAt);
            }
            Log.w(TAG, "run failed", error);
            throw new ScriptException(503, "ScriptUnavailable", "脚本引擎不可用");
        } finally {
            delete(codeFile);
        }
    }

    synchronized void shutdown() {
        process.destroy();
        binder = null;
    }

    private static JSONObject timeoutResult(long timeoutMs, long startedAt) {
        JSONObject result = new JSONObject();
        try {
            result.put("ok", false);
            result.put("stdout", "");
            result.put("result", JSONObject.NULL);
            JSONObject error = new JSONObject();
            error.put("code", "Timeout");
            error.put("message", "脚本超过 " + (timeoutMs / 1000.0) + " 秒没有结束，脚本引擎已重启");
            error.put("trace", "");
            result.put("error", error);
            result.put("durationMs", System.currentTimeMillis() - startedAt);
        } catch (Exception ignored) {
        }
        return result;
    }

    private static void delete(File file) {
        try {
            if (file != null && file.isFile()) file.delete();
        } catch (Throwable ignored) {
        }
    }

    static final class ScriptException extends Exception {
        final int status;
        final String code;

        ScriptException(int status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code;
        }
    }
}
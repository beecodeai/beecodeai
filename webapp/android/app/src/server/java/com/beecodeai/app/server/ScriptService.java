package com.beecodeai.app.server;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.os.RemoteException;
import android.util.Log;

/** 独立 :script 进程；只提供 Binder，不监听 HTTP、不写发现文件。 */
public class ScriptService extends Service {
    private static final String TAG = "BeeScriptService";
    private ScriptExecutor executor;

    private final IBinder binder = new Binder() {
        @Override
        protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
            if (code == ScriptProtocol.TRANSACTION_PID) {
                reply.writeInt(android.os.Process.myPid());
                return true;
            }
            if (code != ScriptProtocol.TRANSACTION_RUN) {
                return super.onTransact(code, data, reply, flags);
            }
            Bundle request = data.readBundle(getClass().getClassLoader());
            Bundle response = new Bundle();
            try {
                if (Build.VERSION.SDK_INT < ScriptProtocol.SUPPORTED_SDK) {
                    response.putString(ScriptProtocol.KEY_ERROR, "需要 Android 14 及以上");
                } else {
                    String codePath = request.getString(ScriptProtocol.KEY_CODE_PATH);
                    String cwd = request.getString(ScriptProtocol.KEY_CWD);
                    long timeoutMs = request.getLong(ScriptProtocol.KEY_TIMEOUT_MS, 0L);
                    String jobId = request.getString(ScriptProtocol.KEY_JOB_ID);
                    if (codePath == null || codePath.isEmpty() || jobId == null || jobId.isEmpty()) {
                        response.putString(ScriptProtocol.KEY_ERROR, "缺少脚本路径或 jobId");
                    } else {
                        String resultPath = executor.run(codePath, cwd, timeoutMs, jobId);
                        response.putString(ScriptProtocol.KEY_RESULT_PATH, resultPath);
                    }
                }
            } catch (Throwable error) {
                Log.w(TAG, "script run failed", error);
                String message = error.getMessage();
                response.putString(ScriptProtocol.KEY_ERROR,
                        message == null || message.isEmpty() ? "脚本执行失败" : message);
            }
            reply.writeBundle(response);
            return true;
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        ScriptOutput.install();
        executor = new ScriptExecutor(this);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public void onDestroy() {
        if (executor != null) executor.close();
        super.onDestroy();
    }
}

package com.beecodeai.prodcore;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;
import android.os.Process;
import android.util.Log;

import java.io.File;

/**
 * The :db process. It runs exactly one libbun VM: dbbridge.js (PGlite + HTTP bridge).
 *
 * It is a started + bound service, not a second foreground service: :server holds it with
 * BIND_IMPORTANT so the two processes share one user-visible notification. The binder is a
 * plain token; its only purpose is that bindService reports process death.
 */
public class DbService extends Service {
    private static final String TAG = "ProdCoreDb";
    public static final String ACTION_START = "com.beecodeai.prodcore.DB_START";
    public static final String ACTION_CRASH = "com.beecodeai.prodcore.DB_CRASH";
    private final IBinder binder = new Binder();
    private boolean started;

    @Override
    public void onCreate() {
        super.onCreate();
        Log.i(TAG, "db service onCreate pid=" + Process.myPid());
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : String.valueOf(intent.getAction());
        Log.i(TAG, "onStartCommand " + action + " pid=" + Process.myPid());
        if (ACTION_CRASH.equals(action)) {
            Log.w(TAG, "debug crash: killing :db pid=" + Process.myPid());
            Process.killProcess(Process.myPid());
            return START_STICKY;
        }
        if (ACTION_START.equals(action)) {
            if (started) {
                Log.i(TAG, "duplicate DB_START ignored");
                return START_STICKY;
            }
            started = true;
            try {
                AssetInstaller.ensure(this);
            } catch (Exception e) {
                Log.e(TAG, "asset install failed", e);
                return START_STICKY;
            }
            File app = AssetInstaller.appRoot(this);
            new File(app, "logs").mkdirs();
            new File(app, "runtime").mkdirs();
            String[] argv = {
                    "bun", "run",
                    new File(app, "bin/dbbridge.js").getAbsolutePath(),
                    new File(app, "pgdata").getAbsolutePath(),
                    new File(app, "runtime/db.json").getAbsolutePath(),
            };
            int rc = NativeHost.start(argv, new File(app, "logs/db.log").getAbsolutePath());
            Log.i(TAG, "db NativeHost.start rc=" + rc);
            if (rc == 0) {
                // One VM per process: if the bridge VM exits (bad data dir, fatal JS
                // error) this service cannot restart it in-process. Kill the process
                // so :server sees onServiceDisconnected and starts a fresh :db.
                Thread watcher = new Thread(DbService.this::watchVm, "db-vm-watch");
                watcher.setDaemon(true);
                watcher.start();
            }
        }
        return START_STICKY;
    }

    private void watchVm() {
        while (true) {
            try {
                Thread.sleep(2000);
            } catch (InterruptedException e) {
                return;
            }
            int st = NativeHost.status();
            if (st == NativeHost.STATE_EXITED || st == NativeHost.STATE_FAILED) {
                Log.w(TAG, "db VM exited (" + NativeHost.stateName(st) + ", " + NativeHost.lastError() + "); killing :db so :server restarts it");
                Process.killProcess(Process.myPid());
                return;
            }
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    /**
     * The supervisor of last resort. MIUI's AutoStartManagerService rejects the
     * system's START_STICKY restart ("Reject RestartService") on the Redmi, so
     * once :server dies nothing brings it back. :db learns about it here (its
     * client is gone) and asks for :server again. An intentional stop writes
     * runtime/stopping first, so shutdown is not fought.
     */
    @Override
    public boolean onUnbind(Intent intent) {
        Log.i(TAG, "onUnbind");
        File app = AssetInstaller.appRoot(this);
        if (new File(app, "runtime/stopping").exists()) {
            Log.i(TAG, "server stopped intentionally; not restarting");
            return false;
        }
        Log.w(TAG, "server disappeared; restarting it");
        try {
            startForegroundService(new Intent(this, ServerService.class).setAction(ServerService.ACTION_START));
        } catch (Exception e) {
            Log.e(TAG, "restart :server failed", e);
        }
        return false;
    }

    @Override
    public void onDestroy() {
        Log.i(TAG, "db service onDestroy");
        NativeHost.stop(0);
        super.onDestroy();
    }
}

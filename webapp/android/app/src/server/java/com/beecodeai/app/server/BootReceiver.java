package com.beecodeai.app.server;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Starts the local server after device boot. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            ServerRuntimeService.start(context);
        }
    }
}

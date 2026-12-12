package com.beecodeai.app.server;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.ResultReceiver;

import java.util.ArrayList;
import java.util.List;

/** 一次性透明 Activity：只负责弹运行时权限框，把结果 send 回 :script 宿主。 */
public final class PermissionActivity extends Activity {
    private static final int REQUEST_CODE = 1;
    private static final String EXTRA_PERMISSIONS = "permissions";

    private ResultReceiver receiver;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        receiver = getIntent().getParcelableExtra(ActivityBridge.EXTRA_RECEIVER);
        if (receiver == null) {
            finish();
            return;
        }
        receiver.send(ActivityBridge.RESULT_STARTED, null);
        String[] permissions = getIntent().getStringArrayExtra(EXTRA_PERMISSIONS);
        if (permissions == null || permissions.length == 0) {
            sendError("没有要申请的权限");
            return;
        }
        try {
            requestPermissions(permissions, REQUEST_CODE);
        } catch (Throwable error) {
            sendError(error.getMessage() == null ? "权限请求失败" : error.getMessage());
        }
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_CODE) return;
        List<String> granted = new ArrayList<>();
        List<String> denied = new ArrayList<>();
        for (int index = 0; index < permissions.length; index++) {
            int result = index < grantResults.length ? grantResults[index] : PackageManager.PERMISSION_DENIED;
            if (result == PackageManager.PERMISSION_GRANTED) granted.add(permissions[index]);
            else denied.add(permissions[index]);
        }
        Bundle data = new Bundle();
        data.putString("state", "ok");
        data.putStringArray("granted", granted.toArray(new String[0]));
        data.putStringArray("denied", denied.toArray(new String[0]));
        receiver.send(ActivityBridge.RESULT_RESULT, data);
        finish();
    }

    private void sendError(String message) {
        Bundle data = new Bundle();
        data.putString("state", "error");
        data.putString("message", message);
        receiver.send(ActivityBridge.RESULT_ERROR, data);
        finish();
    }
}

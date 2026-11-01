package com.beecodeai.app.server;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.method.ScrollingMovementMethod;
import android.util.TypedValue;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.beecodeai.app.R;

import java.io.File;
import java.io.FileInputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.List;

/** 极简控制面：一行主状态 + 原因、管理地址、启动/重试/停止、日志。 */
public class ServerControlActivity extends Activity {
    private static final int SERVER_PORT = 9630;
    private static final int COLOR_OK = Color.parseColor("#2E7D32");
    private static final int COLOR_PENDING = Color.parseColor("#B26A00");
    private static final int COLOR_ERROR = Color.parseColor("#C62828");

    private final Handler handler = new Handler(Looper.getMainLooper());
    private View statusDot;
    private TextView status;
    private TextView detail;
    private TextView address;
    private Button primaryAction;
    private Button stopButton;
    private EditText daemonCode;
    private View adbDot;
    private TextView adbStatus;
    private TextView adbDetail;
    private EditText adbCode;
    private Button adbAction;
    private String addressValue = "";
    private String lastRender = "";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_server_control);
        statusDot = findViewById(R.id.status_dot);
        status = findViewById(R.id.server_status);
        detail = findViewById(R.id.server_detail);
        address = findViewById(R.id.server_address);
        primaryAction = findViewById(R.id.primary_action);
        stopButton = findViewById(R.id.stop_service);
        daemonCode = findViewById(R.id.daemon_code);
        findViewById(R.id.connect_daemon).setOnClickListener((view) -> connectDaemon());
        adbDot = findViewById(R.id.adb_dot);
        adbStatus = findViewById(R.id.adb_status);
        adbDetail = findViewById(R.id.adb_detail);
        adbCode = findViewById(R.id.adb_pair_code);
        adbAction = findViewById(R.id.adb_action);
        adbAction.setOnClickListener((view) -> adbAction());

        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1001);
        }

        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            Toast.makeText(this, "未授予通知权限：后台保活通知不会显示，建议允许通知", Toast.LENGTH_LONG).show();
        }

        primaryAction.setOnClickListener((view) -> primaryAction());
        stopButton.setOnClickListener((view) -> {
            stopService(new Intent(this, ServerRuntimeService.class));
            ServerRuntimeService.stopRuntime();
        });
        findViewById(R.id.copy_address).setOnClickListener((view) -> copyAddress());
        findViewById(R.id.view_logs).setOnClickListener((view) -> showLogs());

        String lan = lanAddress();
        addressValue = lan != null
                ? String.format("http://%s:%d", lan, SERVER_PORT)
                : String.format("仅本机：http://127.0.0.1:%d", SERVER_PORT);
        address.setText(String.format("管理地址：%s", addressValue));
    }

    private void connectDaemon() {
        String code = daemonCode.getText().toString().trim();
        if (!code.startsWith("beecodeai_")) {
            Toast.makeText(this, "连接码应以 beecodeai_ 开头", Toast.LENGTH_SHORT).show();
            return;
        }
        ServerRuntimeService.connectDaemon(this, code);
        daemonCode.setText("");
        Toast.makeText(this, "已保存，正在连接本机 Agent…", Toast.LENGTH_SHORT).show();
    }

    @Override
    protected void onResume() {
        super.onResume();
        AdbController adb = AdbController.get(this);
        adb.startDiscovery();
        adb.refresh(true);
        handler.post(render);
    }

    @Override
    protected void onPause() {
        super.onPause();
        handler.removeCallbacks(render);
    }

    private final Runnable render = new Runnable() {
        @Override
        public void run() {
            renderStatus();
            handler.postDelayed(this, 1000);
        }
    };

    private void renderStatus() {
        AdbController adbController = AdbController.get(this);
        adbController.refresh(false);
        // 每秒重绘会让窗口一直不空闲（uiautomator 读不到界面），状态没变就不动 UI。
        String signature = ServerRuntimeService.state + "|" + ServerRuntimeService.detail + "|"
                + AdbController.state + "|" + adbController.detail() + "|" + adbController.paired();
        if (signature.equals(lastRender)) return;
        lastRender = signature;

        String state = ServerRuntimeService.state;
        boolean running = ServerRuntimeService.STATE_RUNNING.equals(state);
        boolean busy = ServerRuntimeService.STATE_INSTALLING.equals(state);
        boolean failed = ServerRuntimeService.STATE_FAILED.equals(state);

        status.setText(statusText(state));
        status.setTextColor(failed ? COLOR_ERROR : Color.parseColor("#1A1A1A"));
        detail.setText(detailText(state, ServerRuntimeService.detail));
        setDot(failed ? COLOR_ERROR : running ? COLOR_OK : COLOR_PENDING);

        if (running) {
            primaryAction.setText(R.string.server_control_open);
            primaryAction.setEnabled(true);
        } else if (busy) {
            primaryAction.setText(R.string.server_control_start);
            primaryAction.setEnabled(false);
        } else if (ServerRuntimeService.STATE_READY.equals(state)) {
            primaryAction.setText(R.string.server_control_retry);
            primaryAction.setEnabled(true);
        } else {
            primaryAction.setText(R.string.server_control_start);
            primaryAction.setEnabled(!busy);
        }
        boolean stopEnabled = running || busy || failed || ServerRuntimeService.STATE_READY.equals(state);
        stopButton.setEnabled(stopEnabled);
        renderAdb();
    }

    /** 设备控制（ADB）：状态点 + 一行状态 + 一句说明 + 一个动作；只有等待配对时才出现输入框。 */
    private void renderAdb() {
        AdbController adb = AdbController.get(this);
        String state = AdbController.state;
        boolean connected = AdbController.STATE_CONNECTED.equals(state);

        if (AdbController.STATE_NOT_READY.equals(state)) {
            adbStatus.setText(R.string.server_control_adb_not_ready);
            adbDetail.setText(R.string.server_control_adb_not_ready_detail);
            setDot(adbDot, COLOR_PENDING);
        } else if (AdbController.STATE_OFF.equals(state)) {
            adbStatus.setText(R.string.server_control_adb_off);
            adbDetail.setText(R.string.server_control_adb_off_detail);
            setDot(adbDot, COLOR_PENDING);
        } else if (AdbController.STATE_WAITING_PAIR.equals(state)) {
            adbStatus.setText(R.string.server_control_adb_waiting);
            String error = adb.detail();
            adbDetail.setText(error != null && !error.isEmpty()
                    ? error
                    : getString(R.string.server_control_adb_waiting_detail));
            setDot(adbDot, COLOR_PENDING);
        } else if (connected) {
            adbStatus.setText(R.string.server_control_adb_connected);
            adbDetail.setText(R.string.server_control_adb_connected_detail);
            setDot(adbDot, COLOR_OK);
        } else {
            adbStatus.setText(R.string.server_control_adb_disconnected);
            adbDetail.setText(adb.paired()
                    ? getString(R.string.server_control_adb_reconnecting)
                    : getString(R.string.server_control_adb_pair_hint));
            setDot(adbDot, COLOR_PENDING);
        }

        boolean pairing = AdbController.STATE_WAITING_PAIR.equals(state);
        adbCode.setVisibility(pairing ? View.VISIBLE : View.GONE);
        if (AdbController.STATE_NOT_READY.equals(state) || connected) {
            adbAction.setVisibility(View.GONE);
        } else {
            adbAction.setVisibility(View.VISIBLE);
            adbAction.setText(pairing
                    ? R.string.server_control_adb_pair
                    : AdbController.STATE_OFF.equals(state)
                    ? R.string.server_control_adb_open_settings
                    : R.string.server_control_adb_retry);
        }
    }

    private void adbAction() {
        AdbController adb = AdbController.get(this);
        String state = AdbController.state;
        if (AdbController.STATE_OFF.equals(state)) {
            adb.openDeveloperSettings();
            return;
        }
        if (AdbController.STATE_WAITING_PAIR.equals(state)) {
            String code = adbCode.getText().toString().trim();
            if (!code.matches("\\d{6}")) {
                Toast.makeText(this, R.string.server_control_adb_code_invalid, Toast.LENGTH_SHORT).show();
                return;
            }
            adb.pair(code, () -> handler.post(() -> {
                adbCode.setText("");
                renderStatus();
            }));
            return;
        }
        adb.refresh(true);
    }

    private void primaryAction() {
        if (ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)) {
            openConsole();
            return;
        }
        ServerRuntimeService.start(this);
    }

    private static String statusText(String state) {
        switch (state) {
            case ServerRuntimeService.STATE_INSTALLING:
                return "正在准备运行环境…";
            case ServerRuntimeService.STATE_READY:
                return "运行环境已就绪";
            case ServerRuntimeService.STATE_RUNNING:
                return "服务运行中";
            case ServerRuntimeService.STATE_FAILED:
                return "启动失败";
            default:
                return "未启动";
        }
    }

    private static String detailText(String state, String runtimeDetail) {
        switch (state) {
            case ServerRuntimeService.STATE_READY:
                return "服务未启动：数据库未就绪，可以点下方按钮重新检测。";
            case ServerRuntimeService.STATE_RUNNING:
                return runtimeDetail == null || runtimeDetail.isEmpty()
                        ? "管理界面已就绪，可以打开使用。"
                        : runtimeDetail;
            case ServerRuntimeService.STATE_INSTALLING:
                return runtimeDetail == null || runtimeDetail.isEmpty() ? "首次启动需要解压运行环境。" : runtimeDetail;
            case ServerRuntimeService.STATE_FAILED:
                return runtimeDetail == null || runtimeDetail.isEmpty() ? "请查看日志了解原因。" : runtimeDetail;
            default:
                return "点击下方按钮启动运行环境。";
        }
    }

    private void setDot(int color) {
        setDot(statusDot, color);
    }

    private void setDot(View dotView, int color) {
        GradientDrawable dot = new GradientDrawable();
        dot.setShape(GradientDrawable.OVAL);
        dot.setColor(color);
        dotView.setBackground(dot);
    }

    private void copyAddress() {
        ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        clipboard.setPrimaryClip(ClipData.newPlainText("管理地址", addressValue));
        Toast.makeText(this, "管理地址已复制", Toast.LENGTH_SHORT).show();
    }

    private void openConsole() {
        try {
            Class<?> main = Class.forName("com.beecodeai.app.MainActivity");
            Intent intent = new Intent(this, main);
            intent.putExtra("skip_control", true);
            startActivity(intent);
        } catch (Exception error) {
            ServerRuntimeService.setFailure("管理界面不可用：" + error);
        }
    }

    private void showLogs() {
        File file = new File(getFilesDir(), "runtime-spike.log");
        String content = readLog(file);
        TextView view = new TextView(this);
        view.setText(content);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        view.setTypeface(Typeface.MONOSPACE);
        view.setTextIsSelectable(true);
        view.setMovementMethod(new ScrollingMovementMethod());
        int padding = (int) (16 * getResources().getDisplayMetrics().density);
        view.setPadding(padding, padding, padding, padding);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(view);
        scroll.setBackgroundColor(Color.parseColor("#FAFAFA"));
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("运行日志")
                .setView(scroll)
                .setPositiveButton("关闭", null)
                .setNeutralButton("复制", null)
                .create();
        dialog.setOnShowListener((ignored) -> dialog.getButton(AlertDialog.BUTTON_NEUTRAL)
                .setOnClickListener((button) -> copyLog(content)));
        dialog.show();
    }

    private void copyLog(String content) {
        ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        clipboard.setPrimaryClip(ClipData.newPlainText("运行日志", content));
        Toast.makeText(this, "日志已复制", Toast.LENGTH_SHORT).show();
    }

    private String readLog(File file) {
        if (!file.isFile()) return "暂无日志";
        StringBuilder text = new StringBuilder();
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[16 * 1024];
            int n;
            while ((n = in.read(buffer)) > 0) text.append(new String(buffer, 0, n));
        } catch (Exception error) {
            return "日志读取失败：" + error;
        }
        String[] lines = text.toString().split("\n");
        int from = Math.max(0, lines.length - 300);
        StringBuilder tail = new StringBuilder();
        for (int i = from; i < lines.length; i++) tail.append(lines[i]).append('\n');
        return tail.toString();
    }

    /** 局域网 IPv4；取不到返回 null，界面显示"仅本机"。 */
    private String lanAddress() {
        try {
            List<NetworkInterface> interfaces = Collections.list(NetworkInterface.getNetworkInterfaces());
            for (NetworkInterface network : interfaces) {
                if (network.isLoopback() || !network.isUp()) continue;
                for (InetAddress inet : Collections.list(network.getInetAddresses())) {
                    if (inet instanceof Inet4Address && !inet.isLoopbackAddress() && inet.isSiteLocalAddress()) {
                        return inet.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return null;
    }
}
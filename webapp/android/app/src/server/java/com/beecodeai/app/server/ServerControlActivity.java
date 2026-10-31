package com.beecodeai.app.server;

import android.app.Activity;
import com.beecodeai.app.R;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.text.method.ScrollingMovementMethod;
import android.util.TypedValue;
import android.widget.Button;
import android.widget.Toast;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.File;
import java.io.FileInputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.List;

/** 极简控制面：显示运行状态、管理地址，提供启动/停止/日志入口。 */
public class ServerControlActivity extends Activity {
    private static final int SERVER_PORT = 9630;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private TextView status;
    private TextView detail;
    private TextView address;
    private Button startButton;
    private Button stopButton;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_server_control);
        status = findViewById(R.id.server_status);
        detail = findViewById(R.id.server_detail);
        address = findViewById(R.id.server_address);
        startButton = findViewById(R.id.start_service);
        stopButton = findViewById(R.id.stop_service);
        Button openButton = findViewById(R.id.open_console);
        openButton.setOnClickListener((view) -> openConsole());
        startButton.setOnClickListener((view) -> ServerRuntimeService.start(this));
        stopButton.setOnClickListener((view) -> {
            stopService(new Intent(this, ServerRuntimeService.class));
            ServerRuntimeService.markStopped();
        });
        findViewById(R.id.view_logs).setOnClickListener((view) -> showLogs());
        address.setText(String.format("管理地址：http://%s:%d", localAddress(), SERVER_PORT));
    }

    @Override
    protected void onResume() {
        super.onResume();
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
        String state = ServerRuntimeService.state;
        String text = ServerRuntimeService.detail;
        boolean running = ServerRuntimeService.STATE_RUNNING.equals(state)
                || ServerRuntimeService.STATE_READY.equals(state);
        status.setText(statusText(state));
        status.setTextColor(ServerRuntimeService.STATE_FAILED.equals(state)
                ? Color.parseColor("#C62828") : Color.parseColor("#1A1A1A"));
        if (text == null || text.isEmpty()) {
            detail.setVisibility(TextView.GONE);
        } else {
            detail.setVisibility(TextView.VISIBLE);
            detail.setText(text);
        }
        startButton.setEnabled(!running);
        stopButton.setEnabled(running);
        boolean serverRunning = ServerRuntimeService.STATE_RUNNING.equals(state);
        Button openButton = findViewById(R.id.open_console);
        openButton.setEnabled(serverRunning);
        openButton.setText(serverRunning
                ? R.string.server_control_open
                : R.string.server_control_open_unavailable);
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

    private void openConsole() {
        if (!ServerRuntimeService.STATE_RUNNING.equals(ServerRuntimeService.state)) {
            Toast.makeText(this, R.string.server_control_open_unavailable, Toast.LENGTH_SHORT).show();
            return;
        }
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

    /** 展示给同一 Wi-Fi 下其它设备用的地址；取不到时退回本机回环地址。 */
    private String localAddress() {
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
        return "127.0.0.1";
    }
}
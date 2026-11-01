package com.beecodeai.app.server;

import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.beecodeai.app.R;

/**
 * 悬浮按钮 + 小面板：盖在其它应用之上，不改变下面 Activity 的生命周期。
 *
 * 系统「配对码」弹窗只要被切到后台就关闭、配对端口随之失效，所以配对码必须在这里输入：
 * 面板盖在设置页上，设置页只是失焦，不会 stop。
 */
final class FloatingAdbView {
    private static FloatingAdbView instance;

    private final Context context;
    private final WindowManager windowManager;
    private final Handler handler = new Handler(Looper.getMainLooper());

    private FrameLayout buttonView;
    private LinearLayout panelView;
    private TextView statusView;
    private TextView detailView;
    private EditText codeInput;
    private Button actionButton;
    private boolean panelShown;
    private boolean attached;
    private int buttonX;
    private int buttonY;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            if (!attached) return;
            AdbController.get(context).refresh(false);
            if (panelShown) renderPanel();
            handler.postDelayed(this, 1000);
        }
    };

    private FloatingAdbView(Context context) {
        this.context = context.getApplicationContext();
        this.windowManager = (WindowManager) this.context.getSystemService(Context.WINDOW_SERVICE);
    }

    static boolean canDrawOverlays(Context context) {
        return Settings.canDrawOverlays(context);
    }

    static void openPermissionSettings(Context context) {
        Intent intent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (Exception ignored) {
            Toast.makeText(context, "请在系统设置里允许「显示在其他应用上层」", Toast.LENGTH_LONG).show();
        }
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    /** 必须在主线程加窗：调用方在运行时的 worker 线程里。 */
    static void show(Context context) {
        final Context app = context.getApplicationContext();
        MAIN.post(() -> {
            if (!canDrawOverlays(app)) return;
            if (instance == null) instance = new FloatingAdbView(app);
            instance.attach();
        });
    }

    static void hide() {
        MAIN.post(() -> {
            if (instance != null) instance.detach();
        });
    }

    private void attach() {
        if (attached || windowManager == null) return;
        attached = true;
        buttonView = createButton();
        try {
            windowManager.addView(buttonView, buttonParams());
        } catch (Exception error) {
            attached = false;
            return;
        }
        handler.post(tick);
    }

    private void detach() {
        attached = false;
        handler.removeCallbacks(tick);
        hidePanel();
        if (buttonView != null) {
            try {
                windowManager.removeView(buttonView);
            } catch (Exception ignored) {
            }
            buttonView = null;
        }
    }

    private WindowManager.LayoutParams buttonParams() {
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                android.graphics.PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.START;
        params.x = buttonX;
        params.y = Math.max(buttonY, 200);
        return params;
    }

    private FrameLayout createButton() {
        int size = dp(52);
        FrameLayout view = new FrameLayout(context);
        GradientDrawable background = new GradientDrawable();
        background.setShape(GradientDrawable.OVAL);
        background.setColor(0xCC1A1A1A);
        view.setBackground(background);
        TextView label = new TextView(context);
        label.setText("ADB");
        label.setTextColor(Color.WHITE);
        label.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        label.setGravity(Gravity.CENTER);
        view.addView(label, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        view.setOnClickListener((clicked) -> {
            if (panelShown) hidePanel();
            else showPanel();
        });
        view.setOnTouchListener(new DragListener());
        return view;
    }

    /** 拖动浮钮；松手后贴到左右边缘，避免挡住其它应用的按钮。 */
    private final class DragListener implements View.OnTouchListener {
        private float downX;
        private float downY;
        private int startX;
        private int startY;
        private boolean dragging;

        @Override
        public boolean onTouch(View view, MotionEvent event) {
            WindowManager.LayoutParams params = (WindowManager.LayoutParams) view.getLayoutParams();
            switch (event.getAction()) {
                case MotionEvent.ACTION_DOWN:
                    downX = event.getRawX();
                    downY = event.getRawY();
                    startX = params.x;
                    startY = params.y;
                    dragging = false;
                    return false;
                case MotionEvent.ACTION_MOVE:
                    int dx = (int) (event.getRawX() - downX);
                    int dy = (int) (event.getRawY() - downY);
                    if (Math.abs(dx) > dp(4) || Math.abs(dy) > dp(4)) dragging = true;
                    if (!dragging) return false;
                    params.x = startX + dx;
                    params.y = startY + dy;
                    try {
                        windowManager.updateViewLayout(view, params);
                    } catch (Exception ignored) {
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                    if (!dragging) return false;
                    int screenWidth = context.getResources().getDisplayMetrics().widthPixels;
                    params.x = params.x + view.getWidth() / 2 > screenWidth / 2
                            ? screenWidth - view.getWidth()
                            : 0;
                    buttonX = params.x;
                    buttonY = params.y;
                    try {
                        windowManager.updateViewLayout(view, params);
                    } catch (Exception ignored) {
                    }
                    return true;
                default:
                    return false;
            }
        }
    }

    private void showPanel() {
        if (panelView == null) panelView = buildPanel();
        if (!attached) return;
        renderPanel();
        if (!panelShown) {
            try {
                windowManager.addView(panelView, panelParams());
                panelShown = true;
            } catch (Exception ignored) {
            }
        }
    }

    private void hidePanel() {
        if (panelView == null || !panelShown) {
            panelShown = false;
            return;
        }
        try {
            windowManager.removeView(panelView);
        } catch (Exception ignored) {
        }
        panelShown = false;
    }

    private WindowManager.LayoutParams panelParams() {
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                dp(300),
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
                android.graphics.PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.CENTER;
        return params;
    }

    private LinearLayout buildPanel() {
        LinearLayout root = new LinearLayout(context);
        root.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(20);
        root.setPadding(padding, padding, padding, padding);
        GradientDrawable background = new GradientDrawable();
        background.setColor(Color.WHITE);
        background.setCornerRadius(dp(16));
        root.setBackground(background);
        root.setElevation(dp(8));
        root.setOnTouchListener((view, event) -> {
            if (event.getAction() == MotionEvent.ACTION_OUTSIDE) {
                hidePanel();
                return true;
            }
            return false;
        });

        TextView title = new TextView(context);
        title.setText(R.string.server_control_adb_title);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        title.setTextColor(0xFF1A1A1A);
        title.getPaint().setFakeBoldText(true);
        root.addView(title);

        statusView = new TextView(context);
        statusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        statusView.setTextColor(0xFF1A1A1A);
        statusView.setPadding(0, dp(12), 0, 0);
        root.addView(statusView);

        detailView = new TextView(context);
        detailView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        detailView.setTextColor(0xFF666666);
        detailView.setPadding(0, dp(6), 0, 0);
        root.addView(detailView);

        codeInput = new EditText(context);
        codeInput.setHint(R.string.server_control_adb_code_hint);
        codeInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        codeInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        codeInput.setSingleLine(true);
        root.addView(codeInput);

        actionButton = new Button(context);
        actionButton.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        actionButton.setOnClickListener((view) -> onAction());
        root.addView(actionButton);
        return root;
    }

    private void renderPanel() {
        if (statusView == null) return;
        String state = AdbController.state;
        AdbController adb = AdbController.get(context);
        boolean pairing = AdbController.STATE_WAITING_PAIR.equals(state);
        boolean connected = AdbController.STATE_CONNECTED.equals(state);

        if (connected) {
            statusView.setText(R.string.server_control_adb_connected);
            detailView.setText(R.string.server_control_adb_connected_detail);
        } else if (pairing) {
            statusView.setText(R.string.server_control_adb_waiting);
            detailView.setText(R.string.server_control_adb_waiting_panel);
        } else if (AdbController.STATE_OFF.equals(state)) {
            statusView.setText(R.string.server_control_adb_off);
            detailView.setText(R.string.server_control_adb_off_detail);
        } else if (AdbController.STATE_NOT_READY.equals(state)) {
            statusView.setText(R.string.server_control_adb_not_ready);
            detailView.setText(R.string.server_control_adb_not_ready_detail);
        } else {
            statusView.setText(R.string.server_control_adb_disconnected);
            detailView.setText(adb.paired()
                    ? context.getString(R.string.server_control_adb_reconnecting)
                    : context.getString(R.string.server_control_adb_pair_hint));
        }

        codeInput.setVisibility(pairing ? View.VISIBLE : View.GONE);
        actionButton.setVisibility(connected || AdbController.STATE_NOT_READY.equals(state) ? View.GONE : View.VISIBLE);
        actionButton.setText(pairing ? R.string.server_control_adb_pair
                : AdbController.STATE_OFF.equals(state) ? R.string.server_control_adb_open_settings
                : R.string.server_control_adb_retry);
    }

    private void onAction() {
        String state = AdbController.state;
        if (AdbController.STATE_WAITING_PAIR.equals(state)) {
            String code = codeInput.getText().toString().trim();
            if (!code.matches("\\d{6}")) {
                Toast.makeText(context, R.string.server_control_adb_code_invalid, Toast.LENGTH_SHORT).show();
                return;
            }
            AdbController.get(context).pair(code, () -> handler.post(() -> {
                codeInput.setText("");
                renderPanel();
            }));
            return;
        }
        if (AdbController.STATE_OFF.equals(state)) {
            AdbController.get(context).openDeveloperSettings();
            return;
        }
        AdbController.get(context).refresh(true);
        renderPanel();
    }

    private int dp(int value) {
        return (int) (value * context.getResources().getDisplayMetrics().density);
    }
}

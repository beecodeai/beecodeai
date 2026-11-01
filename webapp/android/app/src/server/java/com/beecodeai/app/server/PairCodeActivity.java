package com.beecodeai.app.server;

import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 配对码输入框：以半透明浮层盖在「无线调试」的配对弹窗上。
 *
 * 系统的配对弹窗一旦被切到后台就会关闭（端口随之失效），所以不能让用户切回本应用输入；
 * 浮层只是让下面的设置页面暂停而不停止，配对端口得以保留。
 */
public class PairCodeActivity extends Activity {
    private EditText input;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setFinishOnTouchOutside(true);
        int padding = (int) (20 * getResources().getDisplayMetrics().density);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(padding, padding, padding, padding);
        root.setBackgroundColor(0xFFFFFFFF);

        TextView title = new TextView(this);
        title.setText("输入配对码");
        title.setTextSize(18);
        title.setTextColor(0xFF1A1A1A);
        root.addView(title);

        TextView hint = new TextView(this);
        hint.setText("填写「无线调试」里的 6 位数字");
        hint.setTextSize(14);
        hint.setTextColor(0xFF666666);
        hint.setPadding(0, padding / 2, 0, 0);
        root.addView(hint);

        input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_NUMBER);
        input.setHint("6 位配对码");
        input.setTextSize(16);
        input.setSingleLine(true);
        root.addView(input);

        Button pair = new Button(this);
        pair.setText("配对");
        pair.setOnClickListener((view) -> submit());
        root.addView(pair);

        setContentView(root, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        getWindow().setLayout(
                (int) (300 * getResources().getDisplayMetrics().density),
                WindowManager.LayoutParams.WRAP_CONTENT);
        getWindow().setGravity(Gravity.CENTER);
    }

    private void submit() {
        String code = input.getText().toString().trim();
        if (!code.matches("\\d{6}")) {
            Toast.makeText(this, "配对码是 6 位数字", Toast.LENGTH_SHORT).show();
            return;
        }
        AdbController.get(this).pair(code, () -> runOnUiThread(this::finish));
    }
}

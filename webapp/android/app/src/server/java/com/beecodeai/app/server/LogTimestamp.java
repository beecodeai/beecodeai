package com.beecodeai.app.server;

import java.util.Calendar;
import java.util.TimeZone;

/**
 * 日志行时间戳：本地时间 + 毫秒 + 时区偏移，如 {@code 2026-12-06 20:22:24.123+08:00}。
 *
 * 与 Server / daemon 侧同一格式契约、各自实现（不跨模块共享）。Java 侧的日志是直接
 * 往文件追加的，宿主或运行时不会替它加时间，只能在这一层盖。
 */
public final class LogTimestamp {
    private LogTimestamp() {
    }

    public static String now() {
        Calendar calendar = Calendar.getInstance();
        StringBuilder text = new StringBuilder(32);
        pad(text, calendar.get(Calendar.YEAR), 4);
        text.append('-');
        pad(text, calendar.get(Calendar.MONTH) + 1, 2);
        text.append('-');
        pad(text, calendar.get(Calendar.DAY_OF_MONTH), 2);
        text.append(' ');
        pad(text, calendar.get(Calendar.HOUR_OF_DAY), 2);
        text.append(':');
        pad(text, calendar.get(Calendar.MINUTE), 2);
        text.append(':');
        pad(text, calendar.get(Calendar.SECOND), 2);
        text.append('.');
        pad(text, calendar.get(Calendar.MILLISECOND), 3);
        int offsetMinutes = TimeZone.getDefault().getOffset(calendar.getTimeInMillis()) / 60000;
        text.append(offsetMinutes >= 0 ? '+' : '-');
        int absolute = Math.abs(offsetMinutes);
        pad(text, absolute / 60, 2);
        text.append(':');
        pad(text, absolute % 60, 2);
        return text.toString();
    }

    /** 给一行加前缀；多行文本逐行加。 */
    public static String stamp(String line) {
        return "[" + now() + "] " + line;
    }

    private static void pad(StringBuilder text, int value, int width) {
        String digits = Integer.toString(value);
        for (int index = digits.length(); index < width; index++) {
            text.append('0');
        }
        text.append(digits);
    }
}

package com.beecodeai.app.server;

import android.content.Context;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.util.Log;
import android.view.Surface;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.HashSet;
import java.util.Arrays;
import java.util.Iterator;

/**
 * 控制面的协议层与运行期杂项：HTTP 请求解析/响应、内部通道文件、编码器探测。
 *
 * <p>都是无状态工具：不持有实例、不加锁、不建线程；状态与串行化仍在 AgentBrowserService。
 */
final class BrowserControlProtocol {
    static final int MAX_HEADER_BYTES = 64 * 1024;

    /**
     * 旧版本把控制面的端口和 token 写在环境 HOME 下的 ~/.beecodeai/browser.json（发现文件）。
     * 现在不再写，但升级上来的设备上还留着那份旧 token：启动时清掉，避免环境里的程序还能拿到它。
     */
    static void deleteLegacyDiscoveryFile(Context context) {
        File legacy = new File(new File(new File(context.getFilesDir(), "data"), "home/.beecodeai"), "browser.json");
        if (legacy.isFile() && !legacy.delete()) Log.w(AgentBrowserService.TAG, "delete legacy discovery file failed");
    }

    static byte[] readHeader(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        int matched = 0;
        while (buffer.size() < BrowserControlProtocol.MAX_HEADER_BYTES) {
            int value = in.read();
            if (value == -1) return null;
            buffer.write(value);
            if ((matched == 0 || matched == 2) && value == '\r') {
                matched++;
            } else if ((matched == 1 || matched == 3) && value == '\n') {
                matched++;
                if (matched == 4) return buffer.toByteArray();
            } else {
                matched = value == '\r' ? 1 : 0;
            }
        }
        return null;
    }

    static String firstLine(byte[] header) {
        String text = new String(header, StandardCharsets.ISO_8859_1);
        int index = text.indexOf("\r\n");
        return index >= 0 ? text.substring(0, index) : text;
    }

    static String queryParam(String requestLine, String name) {
        int question = requestLine.indexOf('?');
        if (question < 0) return null;
        String[] parts = requestLine.substring(question + 1).split(" ");
        String query = parts.length > 0 ? parts[0] : "";
        for (String pair : query.split("&")) {
            int equals = pair.indexOf('=');
            if (equals > 0 && pair.substring(0, equals).equals(name)) {
                return pair.substring(equals + 1);
            }
        }
        return null;
    }

    static String bearer(byte[] header) {
        String text = new String(header, StandardCharsets.ISO_8859_1);
        for (String line : text.split("\r\n")) {
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            if (!line.substring(0, colon).trim().equalsIgnoreCase("Authorization")) continue;
            String value = line.substring(colon + 1).trim();
            if (value.regionMatches(true, 0, "Bearer ", 0, 7)) return value.substring(7).trim();
        }
        return null;
    }

    static String readAll(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8 * 1024];
        int read;
        while (buffer.size() < limit && (read = in.read(chunk)) != -1) {
            buffer.write(chunk, 0, read);
        }
        return buffer.toString(StandardCharsets.UTF_8.name());
    }

    static String statusText(int status) {
        switch (status) {
            case 200:
                return "OK";
            case 400:
                return "Bad Request";
            case 401:
                return "Unauthorized";
            case 403:
                return "Forbidden";
            case 500:
                return "Internal Server Error";
            default:
                return "Error";
        }
    }

    static void writeHttp(OutputStream out, int status, String body) throws IOException {
        byte[] payload = body.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " " + statusText(status) + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + payload.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(payload);
        out.flush();
    }

    static void respond(Socket socket, int status, String body) throws IOException {
        writeHttp(socket.getOutputStream(), status, body);
        try {
            socket.shutdownOutput();
        } catch (IOException ignored) {
        }
    }

    static String describe(Throwable error) {
        String message = error == null ? null : error.getMessage();
        if (message == null || message.isEmpty()) return error == null ? "未知错误" : error.getClass().getSimpleName();
        return message;
    }

    static String errorBody(String code, String message) {
        JSONObject json = new JSONObject();
        try {
            json.put("code", code);
            json.put("message", message);
        } catch (Exception ignored) {
        }
        return json.toString();
    }

    /** 业务错误：status 只承载传输层语义，客户端按稳定的 code 分支。 */
    static final class ApiException extends Exception {
        final int status;
        final String code;
        final JSONObject data;

        ApiException(int status, String code, String message, JSONObject data) {
            super(message);
            this.status = status;
            this.code = code;
            this.data = data;
        }

        String body() {
            JSONObject json = new JSONObject();
            try {
                json.put("code", code);
                json.put("message", getMessage());
                if (data != null) json.put("data", data);
            } catch (Exception ignored) {
            }
            return json.toString();
        }
    }

    /** 最小 HTTP/1.1 请求：命令是 POST + JSON body，状态和画面流是 GET + query，够控制面用。 */
    static final class Request {
        final String method;
        final String path;
        /** 原始 query（不含 ?）：画面流的票据在这里。 */
        final String query;
        private final String headerText;
        private final JSONObject body;

        private Request(String method, String path, String query, String headerText, JSONObject body) {
            this.method = method;
            this.path = path;
            this.query = query;
            this.headerText = headerText;
            this.body = body;
        }

        static Request read(InputStream in, int maxBody) throws IOException {
            byte[] header = readHeader(in);
            if (header == null) return null;
            String text = new String(header, StandardCharsets.ISO_8859_1);
            String[] lines = text.split("\r\n");
            if (lines.length == 0) return null;
            String[] requestLine = lines[0].split(" ");
            if (requestLine.length < 2) return null;
            String method = requestLine[0];
            String target = requestLine[1];
            int question = target.indexOf('?');
            String path = question >= 0 ? target.substring(0, question) : target;
            String query = question >= 0 ? target.substring(question + 1) : "";
            int length = 0;
            for (int index = 1; index < lines.length; index++) {
                int colon = lines[index].indexOf(':');
                if (colon <= 0) continue;
                if (lines[index].substring(0, colon).trim().equalsIgnoreCase("Content-Length")) {
                    try {
                        length = Integer.parseInt(lines[index].substring(colon + 1).trim());
                    } catch (NumberFormatException error) {
                        // 非法长度按无效请求处理，让调用方拿到 400 而不是连接被重置。
                        return null;
                    }
                }
            }
            if (length < 0 || length > maxBody) return null;
            JSONObject body = new JSONObject();
            if (length > 0) {
                byte[] payload = new byte[length];
                int offset = 0;
                while (offset < length) {
                    int read = in.read(payload, offset, length - offset);
                    if (read == -1) return null;
                    offset += read;
                }
                try {
                    body = new JSONObject(new String(payload, StandardCharsets.UTF_8));
                } catch (Exception error) {
                    return null;
                }
            }
            return new Request(method, path, query, text, body);
        }

        String bearerToken() {
            String token = bearer(headerText.getBytes(StandardCharsets.ISO_8859_1));
            return token;
        }

        void requireOnly(String... allowed) throws ApiException {
            Set<String> allow = new HashSet<>(Arrays.asList(allowed));
            Iterator<String> keys = body.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (!allow.contains(key)) {
                    throw new ApiException(400, "InvalidParams", "未知字段：" + key, null);
                }
            }
            if (!"POST".equals(method)) {
                throw new ApiException(400, "InvalidParams", "只支持 POST", null);
            }
        }

        String requireNonEmptyString(String name) throws ApiException {
            Object value = body.opt(name);
            if (!(value instanceof String) || ((String) value).trim().isEmpty()) {
                throw new ApiException(400, "InvalidParams", name + " 必须是非空字符串", null);
            }
            return ((String) value).trim();
        }

        long optionalPositiveLong(String name, long fallback) throws ApiException {
            if (!body.has(name) || body.isNull(name)) return fallback;
            Object value = body.opt(name);
            if (!(value instanceof Number)) {
                throw new ApiException(400, "InvalidParams", name + " 必须是正整数毫秒", null);
            }
            long parsed = ((Number) value).longValue();
            if (parsed <= 0) {
                throw new ApiException(400, "InvalidParams", name + " 必须是正整数毫秒", null);
            }
            return parsed;
        }

        /** 可选的正整数；没传返回 null（= 不要求），传了非法值按用法错误（退出码 1）拒绝。 */
        Integer optionalPositiveInt(String name) throws ApiException {
            if (!body.has(name) || body.isNull(name)) return null;
            Object value = body.opt(name);
            if (!(value instanceof Number)) {
                throw new ApiException(400, "InvalidParams", name + " 必须是正整数", null);
            }
            double raw = ((Number) value).doubleValue();
            long parsed = ((Number) value).longValue();
            if (raw != parsed || parsed <= 0 || parsed > Integer.MAX_VALUE) {
                throw new ApiException(400, "InvalidParams", name + " 必须是正整数", null);
            }
            return (int) parsed;
        }

        boolean optionalBoolean(String name, boolean fallback) throws ApiException {
            if (!body.has(name) || body.isNull(name)) return fallback;
            Object value = body.opt(name);
            if (!(value instanceof Boolean)) {
                throw new ApiException(400, "InvalidParams", name + " 必须是布尔值", null);
            }
            return (Boolean) value;
        }
    }
}

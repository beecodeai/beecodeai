package com.beecodeai.app.server;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * 接入已有服务器：解配置码、预校验、enroll。
 *
 * 这些都要在界面上给得出原因（配置码过期 / 电脑已删 / 只读账号 / 连不上），
 * 所以放在插件线程里同步做完，失败直接让「接入」按钮的这次点击失败；成功后才写配置、
 * 切用法标记、拉起接入器。服务端错误码到文案的映射见 {@link #messageFor(String, int)}。
 */
final class DaemonConnection {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 20_000;

    private DaemonConnection() {}

    static final class Config {
        final String serverUrl;
        final int computerId;
        final String enrollmentCode;

        Config(String serverUrl, int computerId, String enrollmentCode) {
            this.serverUrl = serverUrl;
            this.computerId = computerId;
            this.enrollmentCode = enrollmentCode;
        }
    }

    /** 可以直接展示给用户的失败。 */
    static final class Failure extends Exception {
        Failure(String message) {
            super(message);
        }
    }

    static final class Response {
        final int status;
        final String body;

        Response(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    static Config decode(String code) throws Failure {
        if (code == null) throw new Failure("配置码格式不对，请检查后重试。");
        String value = code.trim();
        if (!value.startsWith("beecodeai_")) throw new Failure("配置码格式不对，请检查后重试。");
        try {
            String json = new String(
                    android.util.Base64.decode(
                            value.substring("beecodeai_".length()),
                            android.util.Base64.URL_SAFE
                                    | android.util.Base64.NO_WRAP
                                    | android.util.Base64.NO_PADDING),
                    StandardCharsets.UTF_8);
            JSONObject config = new JSONObject(json);
            return new Config(
                    config.getString("serverUrl"),
                    config.getInt("computerId"),
                    config.getString("enrollmentCode"));
        } catch (Exception error) {
            throw new Failure("配置码格式不对，请检查后重试。");
        }
    }

    /** 预校验结果：名称可能拿不到（旧服务端 / 网络问题），配置以服务端重编码的为准。 */
    static final class Prepared {
        final Config config;
        final String name;

        Prepared(Config config, String name) {
            this.config = config;
            this.name = name;
        }
    }

    /**
     * 用公开接口预校验：提前暴露配置码无效 / 过期 / 电脑已删除 / 只读账号，并拿到电脑名称。
     *
     * 只拦配置码类错误。网络异常、地址不匹配、旧服务端没有这个方法时返回 null 的名称，
     * 继续走 enroll —— 注册才是最终判据（见提案 §3.8）。
     */
    static Prepared prepare(Config config, String rawCode) throws Failure {
        String body = "{\"code\":" + JSONObject.quote(rawCode.trim())
                + ",\"serverUrl\":" + JSONObject.quote(config.serverUrl) + "}";
        Response response;
        try {
            response = postJson(
                    config.serverUrl + "/api/daemon/computer/prepareInstallConfig", body, null);
        } catch (IOException error) {
            return new Prepared(config, null);
        }
        if (response.status != 200) {
            String code = codeOf(response.body);
            if (isConfigError(code)) throw new Failure(messageFor(code, response.status));
            return new Prepared(config, null);
        }
        try {
            JSONObject json = new JSONObject(response.body);
            String name = json.optString("name", "");
            String normalized = json.optString("code", "");
            Config next = normalized.startsWith("beecodeai_") ? decode(normalized) : config;
            return new Prepared(next, name.isEmpty() ? null : name);
        } catch (Exception error) {
            return new Prepared(config, null);
        }
    }

    /** 用一次性注册码换电脑令牌；失败给出用户能行动的原因。 */
    static String enroll(Config config) throws Failure {
        String body = "{\"computerId\":" + config.computerId + "}";
        Response response;
        try {
            response = postJson(
                    config.serverUrl + "/api/daemon/computer/enroll",
                    body,
                    "Bearer " + config.enrollmentCode);
        } catch (IOException error) {
            throw new Failure("连不上服务器，请检查网络后重试。");
        }
        if (response.status == 200) {
            try {
                String token = new JSONObject(response.body).getString("computerToken");
                if (!token.isEmpty()) return token;
            } catch (Exception ignored) {
                // 落到下面的统一失败。
            }
            throw new Failure("接入没有成功（HTTP 200）。查看运行日志。");
        }
        throw new Failure(messageFor(codeOf(response.body), response.status));
    }

    /** 服务端错误码 → 用户文案；纯函数，单测直接锁这里。 */
    static String messageFor(String code, int status) {
        if ("EnrollmentCodeInvalid".equals(code)) return "配置码无效，请让管理员重新生成。";
        if ("EnrollmentCodeExpired".equals(code)) return "配置码已过期，请让管理员重新生成。";
        if ("ComputerNotFound".equals(code)) return "这台电脑不存在，请让管理员重新生成配置码。";
        if ("ComputerDeleted".equals(code)) return "这台电脑已在服务器上删除，请重新添加后接入。";
        if ("ReadOnlyAccount".equals(code)) return "只读账号名下不能添加电脑。";
        if ("InstallConfigInvalid".equals(code)) return "配置码格式不对，请检查后重试。";
        if ("InvalidServerUrl".equals(code)) return "连不上服务器，请检查网络后重试。";
        return "接入没有成功（HTTP " + status + "）。查看运行日志。";
    }

    /** 配置码类错误：预校验阶段就该拦下，不再走注册。 */
    private static boolean isConfigError(String code) {
        return "EnrollmentCodeInvalid".equals(code)
                || "EnrollmentCodeExpired".equals(code)
                || "ComputerNotFound".equals(code)
                || "ComputerDeleted".equals(code)
                || "ReadOnlyAccount".equals(code)
                || "InstallConfigInvalid".equals(code);
    }

    static String codeOf(String body) {
        try {
            return new JSONObject(body).optString("code", "");
        } catch (Exception ignored) {
            return "";
        }
    }

    static Response postJson(String url, String json, String authorization) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setRequestProperty("content-type", "application/json");
            if (authorization != null) connection.setRequestProperty("authorization", authorization);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(json.getBytes(StandardCharsets.UTF_8));
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            StringBuilder body = new StringBuilder();
            if (stream != null) {
                try (BufferedReader reader = new BufferedReader(
                        new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = reader.readLine()) != null) body.append(line);
                }
            }
            return new Response(status, body.toString());
        } finally {
            connection.disconnect();
        }
    }
}

package com.beecodeai.app.server;

import android.content.Context;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * 接入器的电脑信息与连接结论：名称、link、说明，以及本机状态文件的读取。
 *
 * <p>状态页只读缓存，网络只在 {@link #refreshInfo()} 里做；上一次 HTTP 未回时返回缓存，
 * 避免页面每 2 秒轮询堆出 30 秒的请求。
 */
final class DaemonInfo {
    /** 刚拉起接入器的宽限期：本地状态还没发布时按「接入中」显示，不误报未接入。 */
    private static final long CONNECT_GRACE_MS = 45_000L;

    private final Context context;
    private volatile String computerName;
    private volatile String link;
    private volatile String linkDetail;
    private volatile boolean refreshing;
    private volatile JSONObject lastRefresh;

    DaemonInfo(Context context) {
        this.context = context;
    }

    String computerName() {
        return computerName;
    }

    String link() {
        return link;
    }

    String linkDetail() {
        return linkDetail;
    }

    /** 接入成功：清掉上一轮的连接结论，名称用预校验结果（可能拿不到）。 */
    void reset(String name) {
        computerName = name;
        link = null;
        linkDetail = null;
    }

    /** 刷新电脑名称与连接结论；上一次 HTTP 未回时返回缓存。 */
    JSONObject refreshInfo() throws Exception {
        DaemonConfig.Config config = DaemonConfig.read(context);
        if (config == null) {
            throw new RuntimeContract.IpcException(RuntimeContract.NOT_CONFIGURED, "还没有接入服务器");
        }
        if (refreshing) {
            JSONObject cached = lastRefresh;
            return cached == null ? new JSONObject() : cached;
        }
        refreshing = true;
        try {
            String nextLink;
            String detail = null;
            boolean checked = false;
            try {
                DaemonConnection.Response response = DaemonConnection.postJson(
                        config.serverUrl + "/api/daemon/computer/info", "{}",
                        "Computer " + config.token);
                if (response.status == 200) {
                    checked = true;
                    try {
                        JSONObject body = new JSONObject(response.body);
                        String name = body.optString("name", "");
                        if (!name.isEmpty()) computerName = name;
                        nextLink = body.optBoolean("online", false) ? "online" : localLink();
                    } catch (org.json.JSONException parseError) {
                        nextLink = localLink();
                    }
                } else {
                    checked = true;
                    String code = DaemonConnection.codeOf(response.body);
                    if ("ComputerDeleted".equals(code)) {
                        nextLink = "deleted";
                    } else if ("ComputerTokenInvalid".equals(code)
                            || "ComputerTokenMissing".equals(code)) {
                        nextLink = "credential";
                    } else if ("MethodNotFound".equals(code)) {
                        nextLink = "unknown";
                    } else {
                        nextLink = localLink();
                        detail = "接入没有成功（HTTP " + response.status + "）。";
                    }
                }
            } catch (Exception error) {
                nextLink = localLink();
            }
            if ("deleted".equals(nextLink)) detail = "这台电脑已在服务器上删除，退出后重新添加接入。";
            else if ("credential".equals(nextLink)) detail = "接入凭证已失效，退出后重新接入。";
            else if ("superseded".equals(nextLink)) detail = "接入器没有接管成功，停止后再启动即可恢复。";
            else if ("blocked".equals(nextLink) && detail == null) detail = "接入器被服务器拒绝，退出后重新接入。";
            link = nextLink;
            linkDetail = detail;
            JSONObject result = new JSONObject();
            result.put("computerId", config.computerId);
            result.put("name", computerName == null ? "" : computerName);
            result.put("link", nextLink);
            result.put("checked", checked);
            if (detail != null) result.put("detail", detail);
            lastRefresh = result;
            return result;
        } finally {
            refreshing = false;
        }
    }

    /** 本地连接结论：接入器发布的状态文件 + 启动宽限期。 */
    private String localLink() {
        String register = localRegisterState();
        if ("deleted".equals(register)) return "deleted";
        if ("superseded".equals(register)) return "superseded";
        if ("blocked".equals(register) || "configuration_error".equals(register)) return "blocked";
        long startedAt = RuntimeState.daemonStartedAt();
        if (RuntimeState.DAEMON_RUNNING.equals(RuntimeState.daemonState())
                && startedAt > 0 && System.currentTimeMillis() - startedAt < CONNECT_GRACE_MS) {
            return "connecting";
        }
        if ("registered".equals(register) || "registering".equals(register)) return "connecting";
        return "offline";
    }

    private String localRegisterState() {
        if (!RuntimeState.DAEMON_RUNNING.equals(RuntimeState.daemonState())) return null;
        JSONObject state = DaemonConfig.readJson(
                new File(new File(context.getFilesDir(), "data/daemon"), "daemon.runtime.json"));
        if (state == null) return null;
        int port = state.optInt("port", -1);
        if (port <= 0) return null;
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + port + "/api/daemon/status").openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(800);
            connection.setReadTimeout(800);
            if (connection.getResponseCode() != 200) return null;
            StringBuilder body = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) body.append(line);
            }
            JSONObject control = new JSONObject(body.toString()).optJSONObject("computerControl");
            JSONObject register = control == null ? null : control.optJSONObject("register");
            return register == null ? null : register.optString("state", null);
        } catch (Exception error) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}

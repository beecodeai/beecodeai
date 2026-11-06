use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use beecodeai_desktop_protocol::{
    healthy_build_id, parse_local_status, parse_runtime_state as parse_protocol_runtime_state,
};
use serde::Deserialize;

use super::http::Transport;
use crate::platform;

const LOOPBACK_TIMEOUT: Duration = Duration::from_millis(1_500);
const LOOPBACK_WATCHDOG: Duration = Duration::from_millis(2_000);

#[derive(Debug, PartialEq, Eq, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeState {
    pub port: Option<u16>,
    pub instance_id: Option<String>,
    pub pid: Option<u32>,
    pub build_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Clone, Default)]
pub struct LocalDaemonStatus {
    pub healthy: bool,
    pub runtime_present: bool,
    pub configured: bool,
    pub server_url: Option<String>,
    pub computer_id: Option<u64>,
    pub register_state: Option<String>,
    pub instance_id: Option<String>,
    pub build_id: Option<String>,
    /// Windows host 拉起时由 daemon status 上报；其它平台/直接 daemon run 为 None。
    pub elevated: Option<bool>,
    pub message: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonConfigFile {
    server_url: Option<String>,
    computer_id: Option<u64>,
}

pub fn parse_runtime_state(text: &str) -> Option<RuntimeState> {
    serde_json::from_str::<RuntimeState>(text).ok()
}

/// 配置文件的兜底读取：daemon 未运行时，仍要知道是否已配置、指向哪个 Server。
pub fn read_config_fallback(data_root: &Path) -> (bool, Option<String>, Option<u64>) {
    match fs::read_to_string(data_root.join("daemon-config.json")) {
        Ok(text) => match serde_json::from_str::<DaemonConfigFile>(&text) {
            Ok(config) => (true, config.server_url, config.computer_id),
            Err(_) => (false, None, None),
        },
        Err(_) => (false, None, None),
    }
}

/// 纯函数：把 loopback 状态响应映射成 UI 状态，并校验实例身份。
pub fn local_status_from_body(
    body: &str,
    runtime_instance: Option<&str>,
    config: (bool, Option<String>, Option<u64>),
) -> LocalDaemonStatus {
    let (configured_fallback, server_url_fallback, computer_id_fallback) = config;
    let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    let body_instance = parsed.get("instanceId").and_then(serde_json::Value::as_str);
    if let (Some(expected), Some(actual)) = (runtime_instance, body_instance) {
        if expected != actual {
            return LocalDaemonStatus {
                runtime_present: true,
                configured: configured_fallback,
                server_url: server_url_fallback,
                computer_id: computer_id_fallback,
                message: "daemon runtime state does not match the live instance".to_owned(),
                ..LocalDaemonStatus::default()
            };
        }
    }
    let health = parsed.get("status").and_then(serde_json::Value::as_str) == Some("ok");
    let control = parsed.get("computerControl");
    let configuration = control.and_then(|value| value.get("configuration"));
    let configured = configuration
        .and_then(|value| value.get("valid"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(configured_fallback);
    let server_url = configuration
        .and_then(|value| value.get("serverUrl"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .or(server_url_fallback);
    let computer_id = configuration
        .and_then(|value| value.get("computerId"))
        .and_then(serde_json::Value::as_u64)
        .or(computer_id_fallback);
    let register_state = control
        .and_then(|value| value.get("register"))
        .and_then(|value| value.get("state"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    LocalDaemonStatus {
        healthy: health,
        runtime_present: true,
        configured,
        server_url,
        computer_id,
        register_state,
        instance_id: body_instance.map(str::to_owned),
        build_id: parsed
            .get("buildId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        elevated: parsed.get("elevated").and_then(serde_json::Value::as_bool),
        message: body.to_owned(),
    }
}

/// 纯函数：runtime 记录里 pid 若已不存在，说明是崩溃/强杀后的残留文件，不能判「运行中」。
pub fn runtime_pid_alive(runtime: &RuntimeState, alive: impl Fn(u32) -> bool) -> bool {
    runtime.pid.map(alive).unwrap_or(false)
}

/// 硬超时兜底：即使 transport 在死端口/无响应实例上卡住，调用方也一定在 ~2s 内返回。
fn fetch_loopback(transport: Arc<dyn Transport>, port: u16) -> Result<String, String> {
    let url = format!("http://127.0.0.1:{port}/api/daemon/status");
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(transport.get(&url, LOOPBACK_TIMEOUT));
    });
    let (status, body) = match receiver.recv_timeout(LOOPBACK_WATCHDOG) {
        Ok(result) => result.map_err(|error| error.message)?,
        Err(_) => return Err(format!("loopback status probe timed out for port {port}")),
    };
    if status != 200 {
        return Err(format!("loopback status returned HTTP {status}"));
    }
    Ok(body)
}

/// 热路径探针：只读本地运行态文件 + loopback HTTP，不 spawn 子进程。GUI 与 host 共用。
pub fn probe_local_daemon(data_root: &Path, transport: Arc<dyn Transport>) -> LocalDaemonStatus {
    let config = read_config_fallback(data_root);
    let runtime = fs::read_to_string(data_root.join("daemon.runtime.json"))
        .ok()
        .and_then(|text| parse_runtime_state(&text));
    let Some(runtime) = runtime else {
        return LocalDaemonStatus {
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: "daemon runtime state is missing".to_owned(),
            ..LocalDaemonStatus::default()
        };
    };
    if !runtime_pid_alive(&runtime, platform::process_alive) {
        return LocalDaemonStatus {
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: "daemon process is not running".to_owned(),
            ..LocalDaemonStatus::default()
        };
    }
    let Some(port) = runtime.port else {
        return LocalDaemonStatus {
            runtime_present: true,
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: "daemon runtime state has no port".to_owned(),
            ..LocalDaemonStatus::default()
        };
    };
    match fetch_loopback(transport, port) {
        Ok(body) => local_status_from_body(&body, runtime.instance_id.as_deref(), config),
        Err(error) => LocalDaemonStatus {
            runtime_present: true,
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: error,
            ..LocalDaemonStatus::default()
        },
    }
}

/// installed 探针：status=ok + instanceId 一致 + buildId + register 收敛，返回 (buildId, reason)。
pub fn probe_installed_build_id(
    data_root: &Path,
    transport: &dyn Transport,
) -> (Option<String>, String) {
    let path = data_root.join("daemon.runtime.json");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => return (None, "daemon.runtime.json missing or invalid".to_owned()),
    };
    let runtime = match parse_protocol_runtime_state(&text) {
        Ok(runtime) => runtime,
        Err(_) => return (None, "daemon.runtime.json missing or invalid".to_owned()),
    };
    let url = format!("http://127.0.0.1:{}/api/daemon/status", runtime.port);
    let (status, body) = match transport.get(&url, LOOPBACK_TIMEOUT) {
        Ok(result) => result,
        Err(error) => {
            return (
                None,
                format!("daemon status unreachable: {}", error.message),
            )
        }
    };
    if !(200..300).contains(&status) {
        return (None, format!("daemon status HTTP {status}"));
    }
    let parsed = match parse_local_status(body.as_bytes()) {
        Ok(parsed) => parsed,
        Err(_) => return (None, "daemon status is not JSON".to_owned()),
    };
    if let Some(build_id) = healthy_build_id(&parsed, &runtime) {
        return (Some(build_id), "healthy".to_owned());
    }
    let reason = if parsed.status != "ok" {
        "daemon status is not ok".to_owned()
    } else if parsed.instance_id.as_deref() != Some(runtime.instance_id.as_str()) {
        "daemon status instanceId does not match runtime state".to_owned()
    } else if parsed.build_id.is_none() {
        "daemon status has no buildId".to_owned()
    } else {
        format!(
            "daemon register is not converged ({})",
            parsed.register_state.as_deref().unwrap_or("unknown")
        )
    };
    (None, reason)
}

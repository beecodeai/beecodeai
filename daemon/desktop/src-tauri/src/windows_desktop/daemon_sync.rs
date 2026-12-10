// 与 Server 的 desktop/sync 往返、本机 daemon 健康探测。

use beecodeai_desktop_protocol::{
    healthy_build_id, parse_computer_config, parse_local_status, parse_runtime_state,
    parse_sync_response, sync_endpoint, DesktopConnection, DesktopSyncRequest, HealthGate,
    RuntimeState, StableHealth, SyncOutcome, SyncStatus,
};
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use super::http::WinHttpClient;
use super::paths::DesktopPaths;

const SYNC_MAX_RUN_MS: u64 = 8_000;

/// 健康门窗口（StableHealth：连续稳定 stable_ms，硬超时 timeout_ms）。
#[derive(Clone, Copy)]
pub(super) struct HealthWindow {
    pub(super) stable_ms: u64,
    pub(super) timeout_ms: u64,
}

pub(super) fn post_desktop_sync(
    client: &WinHttpClient,
    connection: &DesktopConnection,
    installed_build_id: Option<String>,
    status: SyncStatus,
    last_error: Option<String>,
) -> Result<SyncOutcome, String> {
    let endpoint = sync_endpoint(&connection.server_url).map_err(|error| error.message)?;
    let body = DesktopSyncRequest::new(installed_build_id, status, last_error).to_body();
    let authorization = format!("Computer {}", connection.computer_token);
    let started = Instant::now();
    let mut attempts = 0;
    let mut last_message = String::from("desktop/sync was never attempted");
    while attempts < 2 {
        if attempts > 0 {
            if started.elapsed() >= Duration::from_millis(SYNC_MAX_RUN_MS) {
                break;
            }
            std::thread::sleep(Duration::from_millis(1_000));
        }
        attempts += 1;
        match client.post_json(&endpoint, &authorization, &body) {
            Ok((status_code, response)) => {
                if (200..300).contains(&status_code) {
                    return parse_sync_response(&response, &connection.server_url)
                        .map_err(|error| error.message);
                }
                let retriable = status_code >= 500 || status_code == 429;
                last_message = format!("desktop/sync HTTP {status_code}");
                if !retriable {
                    return Err(last_message);
                }
            }
            Err(error) => {
                last_message = error;
            }
        }
        if started.elapsed() >= Duration::from_millis(SYNC_MAX_RUN_MS) {
            break;
        }
    }
    Err(format!("desktop/sync failed: {last_message}"))
}

pub(super) fn report_sync(
    client: &WinHttpClient,
    connection: &DesktopConnection,
    installed_build_id: Option<String>,
    status: SyncStatus,
    last_error: Option<String>,
) {
    if let Err(error) =
        post_desktop_sync(client, connection, installed_build_id, status, last_error)
    {
        eprintln!("BeeCodeAI desktop: result report failed: {error}");
    }
}

// 本机健康探测

pub(super) fn read_runtime_state(data_root: &Path) -> Result<Option<RuntimeState>, String> {
    let path = data_root.join("daemon.runtime.json");
    match fs::read_to_string(&path) {
        Ok(text) => parse_runtime_state(&text)
            .map(Some)
            .map_err(|error| error.message),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("read {} failed: {error}", path.display())),
    }
}

pub(super) fn probe_healthy_build_id(
    client: &WinHttpClient,
    data_root: &Path,
) -> Result<Option<String>, String> {
    let Some(state) = read_runtime_state(data_root)? else {
        return Ok(None);
    };
    let url = format!("http://127.0.0.1:{}/api/daemon/status", state.port);
    let Ok((status, body)) = client.get(&url) else {
        return Ok(None);
    };
    if !(200..300).contains(&status) {
        return Ok(None);
    }
    let parsed = parse_local_status(&body).map_err(|error| error.message)?;
    Ok(healthy_build_id(&parsed, &state))
}

pub(super) fn monitor_health(
    client: &WinHttpClient,
    data_root: &Path,
    expected_build_id: Option<&str>,
    window: HealthWindow,
) -> bool {
    let mut gate = StableHealth::new(0, window.stable_ms, window.timeout_ms);
    let started = Instant::now();
    loop {
        let now = started.elapsed().as_millis() as u64;
        let healthy = match probe_healthy_build_id(client, data_root) {
            Ok(Some(build_id)) => expected_build_id.is_none_or(|expected| expected == build_id),
            _ => false,
        };
        match gate.observe(now, healthy) {
            HealthGate::Passed => return true,
            HealthGate::TimedOut => return false,
            HealthGate::Pending => std::thread::sleep(Duration::from_millis(1_000)),
        }
    }
}

pub(super) fn load_connection(paths: &DesktopPaths) -> Result<DesktopConnection, String> {
    let text = fs::read_to_string(&paths.config_path)
        .map_err(|error| format!("read {} failed: {error}", paths.config_path.display()))?;
    parse_computer_config(&text).map_err(|error| error.message)
}

pub(super) fn report_failure(
    client: &WinHttpClient,
    connection: &DesktopConnection,
    paths: &DesktopPaths,
    message: String,
) -> Result<(), String> {
    let installed = probe_healthy_build_id(client, &paths.data_root)
        .ok()
        .flatten();
    report_sync(
        client,
        connection,
        installed,
        SyncStatus::Failed,
        Some(message.clone()),
    );
    Err(message)
}

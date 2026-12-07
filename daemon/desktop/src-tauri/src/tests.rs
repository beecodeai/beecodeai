#[cfg(windows)]
#[test]
fn daemon_host_arguments_do_not_pin_a_port() {
    assert_eq!(
        crate::windows_desktop::daemon_host_args(),
        vec!["daemon".to_owned(), "run".to_owned()]
    );
}

// 命令行解析（入口名、互斥、尾参、sharing 子命令）的覆盖在 src/cli.rs 的单测里。

#[test]
fn owned_child_exit_code_must_be_zero() {
    assert!(crate::desktop::child_exit_result(0).is_ok());
    assert_eq!(
        crate::desktop::child_exit_result(1),
        Err("owned child exited with code 1".to_owned())
    );
}

#[test]
fn hosted_deployment_prefers_marker_over_explicit_env() {
    assert_eq!(
        crate::desktop::paths::hosted_deployment(Some("v7"), Some("v6"), None).unwrap(),
        "v7"
    );
    assert_eq!(
        crate::desktop::paths::hosted_deployment(Some(" v8 "), None, None).unwrap(),
        "v8"
    );
    assert_eq!(
        crate::desktop::paths::hosted_deployment(None, Some("v6"), None).unwrap(),
        "v6"
    );
    assert_eq!(
        crate::desktop::paths::hosted_deployment(None, Some("ACCEPTANCE"), None).unwrap(),
        "acceptance"
    );
    assert!(crate::desktop::paths::hosted_deployment(None, None, None).is_err());
    assert!(crate::desktop::paths::hosted_deployment(Some("  "), Some(""), None).is_err());
    assert!(crate::desktop::paths::hosted_deployment(Some("Bad Code"), None, None).is_err());
    assert!(crate::desktop::paths::hosted_deployment(None, Some("Bad/Code"), None).is_err());
}

#[test]
fn hosted_deployment_falls_back_to_install_dir_name() {
    assert_eq!(
        crate::desktop::paths::hosted_deployment(None, None, Some("BeeCodeAI-v6")).unwrap(),
        "v6"
    );
    assert_eq!(
        crate::desktop::paths::hosted_deployment(None, Some("v6"), Some("beecodeai-v7")).unwrap(),
        "v6"
    );
    assert!(crate::desktop::paths::hosted_deployment(None, None, Some("BeeCodeAI")).is_err());
    assert!(
        crate::desktop::paths::hosted_deployment(None, None, Some("BeeCodeAI-Bad Code")).is_err()
    );
}

#[test]
fn hosted_deployment_rejects_marker_dir_mismatch() {
    assert!(
        crate::desktop::paths::hosted_deployment(Some("v7"), None, Some("BeeCodeAI-v6")).is_err()
    );
    assert_eq!(
        crate::desktop::paths::hosted_deployment(Some("v6"), Some("v9"), Some("BeeCodeAI-v6"))
            .unwrap(),
        "v6"
    );
}

#[test]
fn daemon_host_restarts_only_abnormal_daemon_exits() {
    assert!(crate::desktop::should_restart_daemon(false, 1, false));
    assert!(!crate::desktop::should_restart_daemon(false, 0, false));
    assert!(!crate::desktop::should_restart_daemon(false, 1, true));
    assert!(!crate::desktop::should_restart_daemon(true, 1, false));
}

#[cfg(feature = "gui")]
#[test]
fn quit_marker_blocks_login_autostart_but_not_manual_open() {
    assert!(!crate::gui::should_start_configured_daemon(true, true));
    assert!(!crate::gui::should_start_configured_daemon(false, true));
    assert!(crate::gui::should_start_configured_daemon(false, false));
}

#[cfg(feature = "gui")]
#[test]
fn manual_open_clears_quit_marker_before_starting_daemon() {
    assert!(crate::gui::manual_open_clears_quit_marker(false));
    assert!(!crate::gui::manual_open_clears_quit_marker(true));
}

#[test]
fn runtime_state_parses_valid_and_rejects_corrupt() {
    let state = crate::desktop::probe::parse_runtime_state(
        r#"{"port":59647,"instanceId":"a","pid":1,"buildId":"b"}"#,
    )
    .expect("valid runtime state");
    assert_eq!(state.port, Some(59647));
    assert_eq!(state.instance_id.as_deref(), Some("a"));
    assert!(crate::desktop::probe::parse_runtime_state("not json").is_none());
    assert!(crate::desktop::probe::parse_runtime_state("{}").is_some());
}

#[test]
fn local_status_maps_healthy_registered_body() {
    let body = r#"{"status":"ok","instanceId":"i1","buildId":"b1","computerControl":{"configuration":{"valid":true,"serverUrl":"http://lan:9630","computerId":3},"register":{"state":"registered"}}}"#;
    let status =
        crate::desktop::probe::local_status_from_body(body, Some("i1"), (false, None, None));
    assert!(status.healthy);
    assert!(status.configured);
    assert_eq!(status.server_url.as_deref(), Some("http://lan:9630"));
    assert_eq!(status.computer_id, Some(3));
    assert_eq!(status.register_state.as_deref(), Some("registered"));
}

#[test]
fn local_status_healthy_does_not_require_registration() {
    let body = r#"{"status":"ok","instanceId":"i1","buildId":"b1","computerControl":{"register":{"state":"retrying"}}}"#;
    let status =
        crate::desktop::probe::local_status_from_body(body, Some("i1"), (false, None, None));
    assert!(status.healthy);
    assert_eq!(status.register_state.as_deref(), Some("retrying"));
}

#[test]
fn local_status_rejects_instance_mismatch() {
    let body = r#"{"status":"ok","instanceId":"other"}"#;
    let status = crate::desktop::probe::local_status_from_body(
        body,
        Some("i1"),
        (true, Some("http://lan".to_owned()), Some(3)),
    );
    assert!(!status.healthy);
    assert!(status.runtime_present);
    assert!(status.message.contains("does not match"));
    assert_eq!(status.computer_id, Some(3));
}

#[test]
fn local_status_falls_back_to_config_when_body_is_unconfigured() {
    let body =
        r#"{"status":"ok","instanceId":"i1","computerControl":{"configuration":{"valid":false}}}"#;
    let status = crate::desktop::probe::local_status_from_body(
        body,
        Some("i1"),
        (true, Some("http://fallback".to_owned()), Some(9)),
    );
    assert!(status.healthy);
    assert!(!status.configured);
    assert_eq!(status.server_url.as_deref(), Some("http://fallback"));
    assert_eq!(status.computer_id, Some(9));
}

#[test]
fn local_status_treats_not_ok_body_as_unhealthy_starting() {
    let body = r#"{"status":"starting","instanceId":"i1"}"#;
    let status =
        crate::desktop::probe::local_status_from_body(body, Some("i1"), (true, None, None));
    assert!(!status.healthy);
    assert!(status.runtime_present);
}

#[test]
fn runtime_pid_liveness_rejects_dead_process() {
    let dead = crate::desktop::probe::RuntimeState {
        pid: Some(4242),
        ..crate::desktop::probe::RuntimeState::default()
    };
    assert!(!crate::desktop::probe::runtime_pid_alive(&dead, |_| false));
    let live = crate::desktop::probe::RuntimeState {
        pid: Some(4242),
        ..crate::desktop::probe::RuntimeState::default()
    };
    assert!(crate::desktop::probe::runtime_pid_alive(&live, |_| true));
    let missing = crate::desktop::probe::RuntimeState {
        pid: None,
        ..crate::desktop::probe::RuntimeState::default()
    };
    assert!(!crate::desktop::probe::runtime_pid_alive(&missing, |_| {
        true
    }));
}

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::desktop::http::{Transport, TransportError};

fn valid_token(id: u64) -> String {
    format!("{id}.{}", "A".repeat(43))
}

fn unique_dir(name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "beecodeai-t1-{}-{name}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

#[test]
fn deployment_from_data_root_matches_ts_pattern() {
    use crate::desktop::connection::deployment_from_data_root;
    assert_eq!(
        deployment_from_data_root(Path::new("/home/u/.beecodeai-v6")).unwrap(),
        "v6"
    );
    assert_eq!(
        deployment_from_data_root(Path::new("/home/u/.beecodeai-my-deploy")).unwrap(),
        "my-deploy"
    );
    assert!(deployment_from_data_root(Path::new("/home/u/other")).is_err());
    assert!(deployment_from_data_root(Path::new("/home/u/.beecodeai-Bad Code")).is_err());
    assert!(deployment_from_data_root(Path::new("/home/u/.beecodeai-")).is_err());
}

#[test]
fn connection_prefers_valid_root_copy() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("root-first");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    // 用 serde_json 构造，避免 Windows 路径反斜杠变成非法 JSON 转义。
    let root_config = serde_json::json!({
        "serverUrl": "http://127.0.0.1:1234",
        "computerId": 1,
        "computerToken": valid_token(1),
        "deployment": "shadowtest",
        "dataRoot": paths.data_root.display().to_string(),
    })
    .to_string();
    std::fs::write(
        root_dir.join("beecodeai-desktop-shadowtest.json"),
        root_config,
    )
    .unwrap();
    let resolved = resolve_connection_from(&paths, &root_dir).expect("root config");
    assert_eq!(resolved.source, "root");
    assert_eq!(resolved.connection.computer_id, 1);
    let _ = std::fs::remove_dir_all(&root_dir);
}

#[test]
fn connection_falls_back_to_user_config_when_root_missing() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("user-fallback");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    std::fs::write(
        paths.user_config_path.clone(),
        format!(
            r#"{{"serverUrl":"http://127.0.0.1:1234","computerId":1,"computerToken":"{}"}}"#,
            valid_token(1)
        ),
    )
    .unwrap();
    let resolved = resolve_connection_from(&paths, &root_dir).expect("user config");
    assert_eq!(resolved.source, "user");
    let _ = std::fs::remove_dir_all(&root_dir);
}

#[test]
fn connection_rejects_root_mismatch_without_falling_back() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("root-mismatch");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    // root 副本存在但不属于本 data-root；同时给出合法 user config，仍必须失败、不回落。
    std::fs::write(
        root_dir.join("beecodeai-desktop-shadowtest.json"),
        format!(
            r#"{{"serverUrl":"http://127.0.0.1:1234","computerId":1,"computerToken":"{}","deployment":"other","dataRoot":"/tmp/.beecodeai-other"}}"#,
            valid_token(1)
        ),
    )
    .unwrap();
    std::fs::write(
        paths.user_config_path.clone(),
        format!(
            r#"{{"serverUrl":"http://127.0.0.1:1234","computerId":1,"computerToken":"{}"}}"#,
            valid_token(1)
        ),
    )
    .unwrap();
    assert!(resolve_connection_from(&paths, &root_dir).is_err());
    let _ = std::fs::remove_dir_all(&root_dir);
}

#[test]
fn connection_rejects_missing_both() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("both-missing");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    assert!(resolve_connection_from(&paths, &root_dir).is_err());
    let _ = std::fs::remove_dir_all(&root_dir);
}

enum Scripted {
    Response(u16, String),
    Connect(String),
    ReadBody(u16, String),
}

struct ScriptedDownload {
    sha256: String,
    payload: Vec<u8>,
}

#[derive(Default)]
struct ScriptedTransport {
    responses: Mutex<Vec<Scripted>>,
    calls: Mutex<Vec<(String, String, String)>>,
    downloads: Mutex<Vec<ScriptedDownload>>,
}

impl ScriptedTransport {
    fn new(responses: Vec<Scripted>) -> Self {
        Self {
            responses: Mutex::new(responses),
            calls: Mutex::new(Vec::new()),
            downloads: Mutex::new(Vec::new()),
        }
    }
}

impl Transport for ScriptedTransport {
    fn get(&self, _url: &str, _timeout: Duration) -> Result<(u16, String), TransportError> {
        Err(TransportError::connect("unexpected GET"))
    }

    fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
        _timeout: Duration,
    ) -> Result<(u16, String), TransportError> {
        self.calls.lock().unwrap().push((
            url.to_owned(),
            authorization.to_owned(),
            body.to_owned(),
        ));
        let mut responses = self.responses.lock().unwrap();
        if responses.is_empty() {
            return Err(TransportError::connect("no scripted response"));
        }
        match responses.remove(0) {
            Scripted::Response(status, body) => Ok((status, body)),
            Scripted::Connect(error) => Err(TransportError::connect(error)),
            Scripted::ReadBody(status, message) => {
                Err(TransportError::read_body(Some(status), message))
            }
        }
    }

    fn download(
        &self,
        _url: &str,
        destination: &std::path::Path,
        _timeout: Duration,
    ) -> Result<String, TransportError> {
        let mut downloads = self.downloads.lock().unwrap();
        if downloads.is_empty() {
            return Err(TransportError::connect("no scripted download"));
        }
        let download = downloads.remove(0);
        std::fs::write(destination, &download.payload)
            .map_err(|error| TransportError::connect(format!("write download failed: {error}")))?;
        Ok(download.sha256)
    }
}

fn connection() -> beecodeai_desktop_protocol::DesktopConnection {
    beecodeai_desktop_protocol::DesktopConnection {
        server_url: "http://127.0.0.1:9630".to_owned(),
        computer_id: 1,
        computer_token: valid_token(1),
    }
}

#[test]
fn sync_posts_contract_body_and_parses_none() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncOutcome, SyncStatus};
    let transport = ScriptedTransport::new(vec![Scripted::Response(
        200,
        r#"{"action":"none"}"#.to_owned(),
    )]);
    let request = DesktopSyncRequest::new(Some("b1".to_owned()), SyncStatus::Ok, None);
    let attempt = post_desktop_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 1);
    assert_eq!(attempt.body, r#"{"installedBuildId":"b1","status":"ok"}"#);
    assert!(matches!(attempt.outcome, Ok(SyncOutcome::None)));
    let calls = transport.calls.lock().unwrap();
    assert_eq!(calls[0].0, "http://127.0.0.1:9630/api/daemon/desktop/sync");
    assert_eq!(calls[0].1, format!("Computer {}", valid_token(1)));
    assert_eq!(calls[0].2, attempt.body);
}

#[test]
fn sync_retries_5xx_then_succeeds() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncOutcome, SyncStatus};
    let transport = ScriptedTransport::new(vec![
        Scripted::Response(503, String::new()),
        Scripted::Response(200, r#"{"action":"none"}"#.to_owned()),
    ]);
    let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_desktop_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 2);
    assert!(matches!(attempt.outcome, Ok(SyncOutcome::None)));
}

#[test]
fn sync_does_not_retry_contract_4xx() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncStatus};
    let transport = ScriptedTransport::new(vec![Scripted::Response(
        400,
        r#"{"code":"BadRequest","message":"nope"}"#.to_owned(),
    )]);
    let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_desktop_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 1);
    let error = attempt.outcome.expect_err("contract error");
    assert_eq!(error.code, "BadRequest");
    assert_eq!(error.message, "nope");
}

#[test]
fn sync_malformed_success_body_is_contract_error() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncStatus};
    let transport = ScriptedTransport::new(vec![Scripted::Response(200, "not json".to_owned())]);
    let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_desktop_sync(&transport, &connection(), request);
    let error = attempt.outcome.expect_err("contract error");
    assert_eq!(error.code, "InvalidEndpointResponse");
}

#[test]
fn sync_network_error_is_retriable() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncStatus};
    let transport = ScriptedTransport::new(vec![
        Scripted::Connect("connect refused".to_owned()),
        Scripted::Connect("connect refused".to_owned()),
    ]);
    let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_desktop_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 2);
    let error = attempt.outcome.expect_err("network error");
    assert_eq!(error.code, "EndpointUnreachable");
}

#[test]
fn process_alive_detects_current_and_missing() {
    assert!(crate::platform::process_alive(std::process::id()));
    assert!(!crate::platform::process_alive(u32::MAX));
}

#[test]
fn ureq_transport_ignores_proxy_env_for_loopback() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buffer = [0_u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut buffer);
            let body = r#"{"status":"ok","instanceId":"i","buildId":"b","computerControl":{"register":{"state":"registered"}}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
        }
    });
    std::env::set_var("HTTP_PROXY", "http://127.0.0.1:1");
    std::env::set_var("ALL_PROXY", "http://127.0.0.1:1");
    let result = crate::desktop::http::UreqTransport.get(
        &format!("http://127.0.0.1:{port}/api/daemon/status"),
        Duration::from_millis(1_500),
    );
    std::env::remove_var("HTTP_PROXY");
    std::env::remove_var("ALL_PROXY");
    let (status, body) = result.expect("loopback GET must not go through proxy");
    assert_eq!(status, 200);
    assert!(body.contains("\"status\":\"ok\""));
    let _ = server.join();
}

#[test]
fn ureq_transport_applies_whole_request_timeout() {
    // 先回响应头，再每 100ms 才吐 1 字节：逐 read 超时看不到，只有整体超时会命中。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buffer = [0_u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut buffer);
            let header = b"HTTP/1.1 200 OK\r\ncontent-length: 20\r\nconnection: close\r\n\r\n";
            let _ = std::io::Write::write_all(&mut stream, header);
            for _ in 0..20 {
                if std::io::Write::write_all(&mut stream, b"x").is_err() {
                    break;
                }
                let _ = std::io::Write::flush(&mut stream);
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    });
    let started = std::time::Instant::now();
    let result = crate::desktop::http::UreqTransport.get(
        &format!("http://127.0.0.1:{port}/"),
        Duration::from_millis(200),
    );
    let elapsed = started.elapsed();
    assert!(
        result.is_err(),
        "trickle body must hit the whole-request timeout"
    );
    assert!(elapsed < Duration::from_secs(1), "elapsed {elapsed:?}");
    let _ = server.join();
}

#[cfg(windows)]
#[test]
fn windows_command_line_quotes_backslashes_and_quotes_for_round_trip() {
    assert_eq!(
        crate::platform::elevate::quote_arg("C:\\Program Files\\Bee\\"),
        "\"C:\\Program Files\\Bee\\\\\"",
    );
    assert_eq!(
        crate::platform::elevate::quote_arg("a\\\\b\"c"),
        "\"a\\\\b\\\"c\"",
    );
}

// ─── desktop/sync 合同 fixture（与 server test 同一份，禁止分叉）─────────

#[test]
fn host_sync_contract_fixture_drives_client() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncOutcome, SyncStatus};
    use serde_json::Value;

    let raw = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../server/tests/fixtures/desktop-sync.contract.json"
    ));
    let fixture: Value =
        serde_json::from_str(raw).expect("desktop/sync fixture must be valid JSON");
    assert_eq!(fixture["endpoint"], "daemon/desktop/sync");
    assert_eq!(fixture["auth"]["scheme"], "Computer");
    let required: Vec<&str> = fixture["request"]["required"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect();
    assert!(required.contains(&"installedBuildId") && required.contains(&"status"));
    for build in [
        fixture["builds"]["installed"].as_str().unwrap(),
        fixture["builds"]["target"].as_str().unwrap(),
    ] {
        assert_eq!(build.len(), 27, "buildId {build}");
        assert_eq!(&build[14..15], "-");
        assert!(build[..14].chars().all(|c| c.is_ascii_digit()));
        assert!(build[15..].chars().all(|c| c.is_ascii_hexdigit()));
    }
    assert_eq!(fixture["sha256"].as_str().unwrap().len(), 64);

    for scenario in fixture["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let request_json = &scenario["request"];
        let installed_build = request_json["installedBuildId"].as_str().map(str::to_owned);
        let status = match request_json["status"].as_str().unwrap() {
            "ok" => SyncStatus::Ok,
            "failed" => SyncStatus::Failed,
            other => panic!("unknown status {other}"),
        };
        let last_error = request_json["lastError"].as_str().map(str::to_owned);
        let response = serde_json::to_string(&scenario["response"]).unwrap();
        let transport = ScriptedTransport::new(vec![Scripted::Response(200, response)]);
        let attempt = post_desktop_sync(
            &transport,
            &connection(),
            DesktopSyncRequest::new(installed_build, status, last_error),
        );
        let sent: Value = serde_json::from_str(&attempt.body).unwrap();
        assert_eq!(&sent, request_json, "scenario {name} request body");
        {
            let calls = transport.calls.lock().unwrap();
            assert_eq!(calls[0].1, format!("Computer {}", valid_token(1)));
        }
        let action = scenario["response"]["action"].as_str().unwrap();
        match attempt.outcome.expect("scenario outcome") {
            SyncOutcome::None => assert_eq!(action, "none", "scenario {name}"),
            SyncOutcome::Install(plan) => {
                assert_eq!(action, "install", "scenario {name}");
                assert_eq!(
                    plan.build_id,
                    scenario["response"]["buildId"].as_str().unwrap()
                );
                assert_eq!(
                    plan.sha256,
                    scenario["response"]["sha256"].as_str().unwrap()
                );
            }
        }
    }

    for (code, entry) in fixture["errors"].as_object().unwrap() {
        let http_status = entry["httpStatus"].as_u64().unwrap() as u16;
        let body = format!(r#"{{"code":"{code}","message":"boom"}}"#);
        let transport = ScriptedTransport::new(vec![Scripted::Response(http_status, body)]);
        let attempt = post_desktop_sync(
            &transport,
            &connection(),
            DesktopSyncRequest::new(None, SyncStatus::Ok, None),
        );
        let error = attempt.outcome.expect_err("error scenario");
        assert_eq!(error.code, *code, "error code for {code}");
    }
}

// ─── T2 Linux host 单测 ─────────────────────────────────────────────

#[cfg(target_os = "linux")]
mod linux_desktop_tests {
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use beecodeai_desktop_protocol::{
        DesktopConnection, InspectResult, InstallPlan, ServiceInspection,
    };

    use crate::desktop::connection::{resolve_desktop_paths, ResolvedConnection};
    use crate::desktop::heal::{heal_user_config, resolve_account, InstallAccount};
    use crate::desktop::http::{Transport, TransportError};
    use crate::desktop::service::{
        merge_systemd_port_override, service_definition_backup_path,
        write_service_definition_if_changed,
    };
    use crate::desktop::tick::run_root_tick_with_timeout;
    use crate::desktop::upgrade::{DaemonUpgrader, UpgradePlatform};

    fn token() -> String {
        format!("1.{}", "A".repeat(43))
    }

    fn account() -> InstallAccount {
        InstallAccount {
            user: "tester".to_owned(),
            uid: unsafe { libc::geteuid() },
            gid: unsafe { libc::getegid() },
            home: "/tmp".to_owned(),
        }
    }

    fn connection() -> DesktopConnection {
        DesktopConnection {
            server_url: "http://127.0.0.1:9630".to_owned(),
            computer_id: 1,
            computer_token: token(),
        }
    }

    fn sha256_hex(payload: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(payload);
        hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    // ── 服务定义合并 ──────────────────────────────────────────────

    #[test]
    fn merge_preserves_explicit_port_and_no_port_is_unchanged() {
        let generated = "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nExecStart=x\n";
        let existing = "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nEnvironment=BEECODEAI_PORT=9701\nExecStart=x\n";
        let merged = merge_systemd_port_override(existing, generated);
        assert!(merged.contains("Environment=BEECODEAI_PORT=9701"));
        assert_eq!(
            merge_systemd_port_override("[Service]\n", generated),
            generated
        );
    }

    #[test]
    fn merge_replaces_generated_port_with_installed_port() {
        let generated = "[Service]\nEnvironment=BEECODEAI_ENV=x\nEnvironment=BEECODEAI_PORT=1\n";
        let existing = "[Service]\nEnvironment=BEECODEAI_PORT=9701\n";
        let merged = merge_systemd_port_override(existing, generated);
        assert!(merged.contains("Environment=BEECODEAI_PORT=9701"));
        assert!(!merged.contains("Environment=BEECODEAI_PORT=1"));
    }

    #[test]
    fn service_definition_backup_then_noop_then_override() {
        let dir = super::unique_dir("service-merge");
        let service = dir.join("beecodeai-daemon-shadowtest.service");
        let service_path = service.to_str().unwrap();
        let generated =
            "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nExecStart=/root/.beecodeai-shadowtest/bin/beecodeai\nKillMode=mixed\n";
        assert!(write_service_definition_if_changed(service_path, generated).unwrap());
        // 同内容 no-op
        assert!(!write_service_definition_if_changed(service_path, generated).unwrap());
        // 已装定义带显式端口：合并保留端口并写 .bak
        let with_port = "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nEnvironment=BEECODEAI_PORT=9701\nExecStart=/root/.beecodeai-shadowtest/bin/beecodeai\n";
        std::fs::write(&service, with_port).unwrap();
        assert!(write_service_definition_if_changed(service_path, generated).unwrap());
        let merged = std::fs::read_to_string(&service).unwrap();
        assert!(merged.contains("Environment=BEECODEAI_PORT=9701"));
        assert!(Path::new(&service_definition_backup_path(service_path)).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn service_definition_read_error_does_not_overwrite_or_backup() {
        let dir = super::unique_dir("service-unreadable");
        let service = dir.join("beecodeai-daemon-shadowtest.service");
        // 非 UTF-8：read_to_string 失败必须抛出，不能被当成「没有现有定义」。
        std::fs::write(&service, [0xff, 0xfe, 0x00, 0x01]).unwrap();
        let before = std::fs::read(&service).unwrap();
        let error = write_service_definition_if_changed(service.to_str().unwrap(), "[Service]\n")
            .unwrap_err();
        assert_eq!(error.code, "OperationFailed");
        assert_eq!(std::fs::read(&service).unwrap(), before);
        assert!(!Path::new(&service_definition_backup_path(service.to_str().unwrap())).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── 原子写 ────────────────────────────────────────────────────

    #[test]
    fn atomic_write_creates_temp_0600_and_leaves_no_residue() {
        use std::os::unix::fs::PermissionsExt;
        let dir = super::unique_dir("fsops-atomic");
        std::fs::create_dir_all(&dir).unwrap();
        let (temporary, handle) = crate::desktop::fsops::create_temp_file(&dir).unwrap();
        assert_eq!(
            std::fs::metadata(&temporary).unwrap().permissions().mode() & 0o777,
            0o600,
            "temp file must be created 0600 before any content is written"
        );
        drop(handle);
        let _ = std::fs::remove_file(&temporary);

        let target = dir.join("daemon-config.json");
        crate::desktop::fsops::write_file_atomic(&target, b"{}\n", 0o600, None).unwrap();
        assert_eq!(
            std::fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .any(|entry| entry.file_name().to_string_lossy().contains(".tmp")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_file_atomic_failure_cleans_temp_file() {
        let dir = super::unique_dir("fsops-copy-fail");
        std::fs::create_dir_all(&dir).unwrap();
        let error = crate::desktop::fsops::copy_file_atomic(
            Path::new("/nonexistent-host-source"),
            &dir.join("beecodeai"),
            0o755,
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "OperationFailed");
        assert!(!std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .any(|entry| entry.file_name().to_string_lossy().contains(".tmp")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── 配置自愈 ──────────────────────────────────────────────────

    #[test]
    fn heal_rewrites_missing_user_config_from_root_copy() {
        let root_dir = super::unique_dir("heal-missing");
        let data_root = root_dir.join(".beecodeai-shadowtest");
        std::fs::create_dir_all(&data_root).unwrap();
        let paths = resolve_desktop_paths(&data_root).unwrap();
        let resolved = ResolvedConnection {
            connection: connection(),
            config_path: data_root.join("beecodeai-desktop-shadowtest.json"),
            source: "root",
        };
        let result = heal_user_config(&paths, &resolved, Some(&account())).unwrap();
        assert!(result.healed);
        let text = std::fs::read_to_string(&paths.user_config_path).unwrap();
        assert!(text.contains("\"computerId\":1"));
        assert!(text.contains("\"serverUrl\":\"http://127.0.0.1:9630\""));
        assert!(text.ends_with('\n'));
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    #[test]
    fn heal_skips_user_source_and_does_not_write() {
        let root_dir = super::unique_dir("heal-user-source");
        let data_root = root_dir.join(".beecodeai-shadowtest");
        std::fs::create_dir_all(&data_root).unwrap();
        let paths = resolve_desktop_paths(&data_root).unwrap();
        let resolved = ResolvedConnection {
            connection: connection(),
            config_path: paths.user_config_path.clone(),
            source: "user",
        };
        let result = heal_user_config(&paths, &resolved, Some(&account())).unwrap();
        assert!(!result.healed);
        assert!(!paths.user_config_path.exists());
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    #[test]
    fn heal_rejects_symlinked_data_root() {
        let root_dir = super::unique_dir("heal-symlink");
        let real = root_dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = root_dir.join(".beecodeai-shadowtest");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let paths = resolve_desktop_paths(&link).unwrap();
        let resolved = ResolvedConnection {
            connection: connection(),
            config_path: link.join("beecodeai-desktop-shadowtest.json"),
            source: "root",
        };
        let error = heal_user_config(&paths, &resolved, Some(&account())).unwrap_err();
        assert_eq!(error.code, "ConfigHealFailed");
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    #[test]
    fn resolve_account_rejects_symlinked_data_root_with_valid_user_config() {
        let root_dir = super::unique_dir("account-symlink-valid");
        let real = root_dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = root_dir.join(".beecodeai-shadowtest");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let paths = resolve_desktop_paths(&link).unwrap();
        // 有效 user config：heal_user_config 会短路成 valid，symlink 必须由 resolve_account 拒绝。
        std::fs::write(
            &paths.user_config_path,
            format!(
                "{{\"computerId\":1,\"serverUrl\":\"http://127.0.0.1:9630\",\"computerToken\":\"{}\"}}\n",
                token()
            ),
        )
        .unwrap();
        assert!(paths.user_config_path.exists());
        let error = resolve_account(&link).unwrap_err();
        assert!(
            error.message.contains("symlink"),
            "unexpected error: {}",
            error.message
        );
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    // ── root-tick ─────────────────────────────────────────────────

    #[test]
    fn root_tick_times_out_and_kills_child() {
        let root_dir = super::unique_dir("root-tick-timeout");
        let data_root = root_dir.join(".beecodeai-shadowtest");
        let bin_dir = data_root.join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let script = bin_dir.join("beecodeai");
        std::fs::write(&script, "#!/bin/sh\nsleep 30\n").unwrap();
        crate::desktop::fsops::set_mode(&script, 0o755).unwrap();
        let started = std::time::Instant::now();
        let error = run_root_tick_with_timeout(&data_root, Duration::from_millis(300)).unwrap_err();
        assert!(error.message.contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    #[test]
    fn root_tick_spawn_failure_is_returned() {
        let root_dir = super::unique_dir("root-tick-missing");
        let data_root = root_dir.join(".beecodeai-shadowtest");
        std::fs::create_dir_all(&data_root).unwrap();
        let error = run_root_tick_with_timeout(&data_root, Duration::from_millis(200)).unwrap_err();
        assert!(error.message.contains("spawn"));
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    // ── 升级引擎 ──────────────────────────────────────────────────

    struct FakePlatform {
        version: Mutex<String>,
        inspect: Mutex<InspectResult>,
        service_path: String,
        restarts: Mutex<Vec<String>>,
        reloads: Mutex<u32>,
        clock: Mutex<u64>,
    }

    impl FakePlatform {
        fn new(version: &str, inspect_build_id: &str, service_path: &str) -> Self {
            Self {
                version: Mutex::new(version.to_owned()),
                inspect: Mutex::new(InspectResult {
                    build_id: inspect_build_id.to_owned(),
                    service: ServiceInspection {
                        kind: "systemd".to_owned(),
                        name: "beecodeai-daemon-shadowtest".to_owned(),
                        path: service_path.to_owned(),
                        content: "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\n".to_owned(),
                        task_definition: None,
                    },
                }),
                service_path: service_path.to_owned(),
                restarts: Mutex::new(Vec::new()),
                reloads: Mutex::new(0),
                clock: Mutex::new(0),
            }
        }
    }

    impl UpgradePlatform for FakePlatform {
        fn run_version(&self, _executable: &Path) -> Result<String, crate::desktop::RunError> {
            Ok(self.version.lock().unwrap().clone())
        }
        fn run_inspect(
            &self,
            _executable: &Path,
            _data_root: &Path,
        ) -> Result<InspectResult, crate::desktop::RunError> {
            Ok(self.inspect.lock().unwrap().clone())
        }
        fn prepare_candidate(&self, _executable: &Path) -> Result<(), crate::desktop::RunError> {
            Ok(())
        }
        fn reload_service(&self) -> Result<(), crate::desktop::RunError> {
            *self.reloads.lock().unwrap() += 1;
            Ok(())
        }
        fn restart_service(&self, service_name: &str) -> Result<(), crate::desktop::RunError> {
            self.restarts.lock().unwrap().push(service_name.to_owned());
            Ok(())
        }
        fn service_definition_path(&self, _deployment: &str) -> String {
            self.service_path.clone()
        }
        fn service_name(&self, _deployment: &str) -> String {
            "beecodeai-daemon-shadowtest".to_owned()
        }
        fn now(&self) -> u64 {
            let mut clock = self.clock.lock().unwrap();
            *clock += 1500;
            *clock
        }
        fn sleep(&self, ms: u64) {
            let mut clock = self.clock.lock().unwrap();
            *clock += ms;
        }
    }

    struct HealthyTransport {
        build_id: Mutex<String>,
        payload: Mutex<Option<(String, Vec<u8>)>>,
    }

    impl HealthyTransport {
        fn new(build_id: &str, sha256: &str, payload: Vec<u8>) -> Self {
            Self {
                build_id: Mutex::new(build_id.to_owned()),
                payload: Mutex::new(Some((sha256.to_owned(), payload))),
            }
        }
    }

    impl Transport for HealthyTransport {
        fn get(&self, _url: &str, _timeout: Duration) -> Result<(u16, String), TransportError> {
            let build_id = self.build_id.lock().unwrap().clone();
            Ok((
                200,
                format!(
                    r#"{{"status":"ok","instanceId":"i1","buildId":"{build_id}","computerControl":{{"register":{{"state":"registered"}}}}}}"#
                ),
            ))
        }
        fn post_json(
            &self,
            _url: &str,
            _authorization: &str,
            _body: &str,
            _timeout: Duration,
        ) -> Result<(u16, String), TransportError> {
            Err(TransportError::connect("unexpected POST"))
        }
        fn download(
            &self,
            _url: &str,
            destination: &Path,
            _timeout: Duration,
        ) -> Result<String, TransportError> {
            let (sha256, payload) = self
                .payload
                .lock()
                .unwrap()
                .take()
                .ok_or_else(|| TransportError::connect("no scripted payload"))?;
            std::fs::write(destination, payload)
                .map_err(|error| TransportError::connect(error.to_string()))?;
            Ok(sha256)
        }
    }

    struct Fixture {
        root_dir: PathBuf,
        data_root: PathBuf,
        binary: PathBuf,
        service_path: PathBuf,
        plan: InstallPlan,
        payload: Vec<u8>,
    }

    fn fixture(name: &str, plan_sha256: Option<String>) -> Fixture {
        let root_dir = super::unique_dir(name);
        let data_root = root_dir.join(".beecodeai-shadowtest");
        let bin_dir = data_root.join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let binary = bin_dir.join("beecodeai");
        std::fs::write(&binary, b"old").unwrap();
        std::fs::write(
            data_root.join("daemon.runtime.json"),
            r#"{"port":1234,"instanceId":"i1","buildId":"old"}"#,
        )
        .unwrap();
        let service_path = root_dir.join("beecodeai-daemon-shadowtest.service");
        let payload = b"new-binary".to_vec();
        let plan = InstallPlan {
            build_id: "b2".to_owned(),
            path: "/dl/beecodeai-linux-x64.tar.gz".to_owned(),
            url: "http://127.0.0.1:9630/dl/beecodeai-linux-x64.tar.gz".to_owned(),
            sha256: plan_sha256.unwrap_or_else(|| sha256_hex(&payload)),
        };
        Fixture {
            root_dir,
            data_root,
            binary,
            service_path,
            plan,
            payload,
        }
    }

    fn build_upgrader(
        fixture: &Fixture,
        inspect_build_id: &str,
        transport: Arc<dyn Transport>,
    ) -> (DaemonUpgrader, Arc<FakePlatform>) {
        let fake = Arc::new(FakePlatform::new(
            "b2",
            inspect_build_id,
            fixture.service_path.to_str().unwrap(),
        ));
        let platform: Arc<dyn UpgradePlatform> = fake.clone();
        let upgrader = DaemonUpgrader::new(
            fixture.data_root.clone(),
            fixture.binary.clone(),
            "shadowtest".to_owned(),
            account(),
            transport,
            platform,
        );
        (upgrader, fake)
    }

    #[test]
    fn apply_replaces_binary_updates_definition_and_commits() {
        let f = fixture("apply-ok", None);
        let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new(
            "b2",
            &f.plan.sha256,
            f.payload.clone(),
        ));
        let (upgrader, fake) = build_upgrader(&f, "b2", transport);
        let outcome = upgrader.apply(&f.plan);
        assert!(outcome.ok, "apply failed: {outcome:?}");
        assert_eq!(std::fs::read(&f.binary).unwrap(), b"new-binary");
        assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
        assert!(f.service_path.exists());
        assert_eq!(
            *fake.restarts.lock().unwrap(),
            vec!["beecodeai-daemon-shadowtest".to_owned()]
        );
        assert_eq!(*fake.reloads.lock().unwrap(), 1);
        let _ = std::fs::remove_dir_all(&f.root_dir);
    }

    #[test]
    fn apply_rejects_checksum_mismatch_without_touching_install() {
        let f = fixture("apply-checksum", Some("0".repeat(64)));
        let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new(
            "b2",
            &sha256_hex(&f.payload),
            f.payload.clone(),
        ));
        let (upgrader, _) = build_upgrader(&f, "b2", transport);
        let outcome = upgrader.apply(&f.plan);
        assert!(!outcome.ok);
        assert_eq!(outcome.code.as_deref(), Some("ChecksumMismatch"));
        assert_eq!(std::fs::read(&f.binary).unwrap(), b"old");
        assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
        let _ = std::fs::remove_dir_all(&f.root_dir);
    }

    #[test]
    fn apply_rolls_back_when_inspect_build_id_mismatches() {
        let f = fixture("apply-rollback", None);
        let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new(
            "b2",
            &f.plan.sha256,
            f.payload.clone(),
        ));
        let (upgrader, _) = build_upgrader(&f, "bX", transport);
        let outcome = upgrader.apply(&f.plan);
        assert!(!outcome.ok);
        assert_eq!(outcome.code.as_deref(), Some("VersionMismatch"));
        assert!(outcome.rolled_back);
        assert_eq!(std::fs::read(&f.binary).unwrap(), b"old");
        assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
        let _ = std::fs::remove_dir_all(&f.root_dir);
    }

    #[test]
    fn recover_commits_when_backup_is_already_healthy() {
        let f = fixture("recover-healthy", None);
        std::fs::write(format!("{}.bak", f.binary.display()), b"old").unwrap();
        let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new("b2", "", Vec::new()));
        let (upgrader, _) = build_upgrader(&f, "b2", transport);
        let outcome = upgrader.recover();
        assert!(outcome.present && outcome.healthy && !outcome.rolled_back);
        assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
        let _ = std::fs::remove_dir_all(&f.root_dir);
    }

    #[test]
    fn recover_rolls_back_when_backup_is_unhealthy() {
        let f = fixture("recover-unhealthy", None);
        std::fs::write(format!("{}.bak", f.binary.display()), b"old").unwrap();
        std::fs::write(&f.binary, b"new-broken").unwrap();
        // ScriptedTransport.get 返回 Err → 探针不可达 → 门禁不健康。
        let transport: Arc<dyn Transport> = Arc::new(super::ScriptedTransport::new(Vec::new()));
        let (upgrader, _) = build_upgrader(&f, "b2", transport);
        let outcome = upgrader.recover();
        assert!(outcome.present && !outcome.healthy && outcome.rolled_back);
        assert_eq!(std::fs::read(&f.binary).unwrap(), b"old");
        assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
        let _ = std::fs::remove_dir_all(&f.root_dir);
    }

    #[test]
    fn recover_does_nothing_without_backup() {
        let f = fixture("recover-none", None);
        let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new("b2", "", Vec::new()));
        let (upgrader, _) = build_upgrader(&f, "b2", transport);
        let outcome = upgrader.recover();
        assert!(!outcome.present);
        let _ = std::fs::remove_dir_all(&f.root_dir);
    }

    // ── §5 第 6 项：sync 分类 ─────────────────────────────────────

    #[test]
    fn sync_2xx_read_body_failure_is_non_retriable_contract_error() {
        use crate::desktop::sync::post_desktop_sync;
        use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncStatus};
        let transport = super::ScriptedTransport::new(vec![super::Scripted::ReadBody(
            200,
            "read body timeout".to_owned(),
        )]);
        let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
        let attempt = post_desktop_sync(&transport, &connection(), request);
        assert_eq!(attempt.attempts, 1);
        let error = attempt.outcome.expect_err("contract error");
        assert_eq!(error.code, "InvalidEndpointResponse");
    }

    #[test]
    fn sync_non_2xx_read_body_failure_is_retriable_by_status() {
        use crate::desktop::sync::post_desktop_sync;
        use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncOutcome, SyncStatus};
        let transport = super::ScriptedTransport::new(vec![
            super::Scripted::ReadBody(503, "read body failed".to_owned()),
            super::Scripted::Response(200, r#"{"action":"none"}"#.to_owned()),
        ]);
        let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
        let attempt = post_desktop_sync(&transport, &connection(), request);
        assert_eq!(attempt.attempts, 2);
        assert!(matches!(attempt.outcome, Ok(SyncOutcome::None)));
    }
}

#[test]
fn ureq_download_trickles_past_the_idle_timeout_but_still_completes() {
    // 每 50ms 吐 1 字节、总共 10 字节 ≈ 500ms：总时长超过 idle(200ms)，但没有一次停顿超过 idle，
    // 所以下载必须成功——慢速公网靠的就是这个语义（不设整体超时）。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buffer = [0_u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut buffer);
            let header = b"HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\n";
            let _ = std::io::Write::write_all(&mut stream, header);
            for _ in 0..10 {
                if std::io::Write::write_all(&mut stream, b"x").is_err() {
                    break;
                }
                let _ = std::io::Write::flush(&mut stream);
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    });
    let destination = unique_dir("download-trickle").join("payload.bin");
    let started = std::time::Instant::now();
    let result = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(200),
    );
    let elapsed = started.elapsed();
    assert!(result.is_ok(), "trickle download must succeed: {result:?}");
    assert!(
        elapsed > Duration::from_millis(300),
        "download must exceed the idle timeout in total: {elapsed:?}"
    );
    assert_eq!(std::fs::read(&destination).unwrap(), b"xxxxxxxxxx");
    let _ = server.join();
}

#[test]
fn ureq_download_fails_after_the_idle_timeout_without_data() {
    // 响应头之后 600ms 没有数据：连续无数据超过 idle(200ms) 必须失败（真正的卡死）。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buffer = [0_u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut buffer);
            let header = b"HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\n";
            let _ = std::io::Write::write_all(&mut stream, header);
            let _ = std::io::Write::flush(&mut stream);
            std::thread::sleep(Duration::from_millis(600));
        }
    });
    let destination = unique_dir("download-stall").join("payload.bin");
    let started = std::time::Instant::now();
    let result = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(200),
    );
    let elapsed = started.elapsed();
    assert!(result.is_err(), "stalled download must fail");
    assert!(elapsed < Duration::from_secs(2), "elapsed {elapsed:?}");
    let _ = server.join();
}

#[test]
fn ureq_download_stall_shorter_than_idle_succeeds_but_old_short_timeout_would_fail() {
    // 响应头之后停顿 1.2 秒才发数据：idle=2s 能等到（新语义，300s 同理），
    // idle=300ms（模拟旧的 60/30 秒短超时）会在停顿期间失败。
    fn start_stalling_server() -> (u16, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buffer = [0_u8; 1024];
                let _ = std::io::Read::read(&mut stream, &mut buffer);
                let header = b"HTTP/1.1 200 OK\r\ncontent-length: 4\r\nconnection: close\r\n\r\n";
                let _ = std::io::Write::write_all(&mut stream, header);
                let _ = std::io::Write::flush(&mut stream);
                std::thread::sleep(Duration::from_millis(1_200));
                let _ = std::io::Write::write_all(&mut stream, b"data");
                let _ = std::io::Write::flush(&mut stream);
            }
        });
        (port, handle)
    }

    let (port, server) = start_stalling_server();
    let destination = unique_dir("download-stall-tolerant").join("payload.bin");
    let tolerated = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(2_000),
    );
    assert!(
        tolerated.is_ok(),
        "1.2s stall must not fail a 2s idle timeout: {tolerated:?}"
    );
    assert_eq!(std::fs::read(&destination).unwrap(), b"data");
    let _ = server.join();

    let (port, server) = start_stalling_server();
    let destination = unique_dir("download-stall-short").join("payload.bin");
    let failed = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(300),
    );
    assert!(
        failed.is_err(),
        "the old short timeout would fail on the same 1.2s stall"
    );
    let _ = server.join();
}

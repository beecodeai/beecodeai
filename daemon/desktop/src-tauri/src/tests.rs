#[cfg(windows)]
#[test]
fn daemon_host_arguments_do_not_pin_a_port() {
    assert_eq!(
        crate::windows_host::daemon_host_args(),
        vec!["daemon".to_owned(), "run".to_owned()]
    );
}

#[cfg(windows)]
#[test]
fn daemon_host_environment_drops_port_overrides() {
    let source = vec![
        ("PATH".to_owned(), "/usr/bin".to_owned()),
        ("PORT".to_owned(), "9690".to_owned()),
        ("BEECODEAI_PORT".to_owned(), "9690".to_owned()),
        ("BEECODEAI_ENV".to_owned(), "development".to_owned()),
        ("BEECODEAI_WORKER_OWNER_PID".to_owned(), "999".to_owned()),
    ];
    let block = crate::windows_host::environment_block_from(None, &source, "v6");
    let text = String::from_utf16(&block).expect("environment block must be valid UTF-16");
    assert!(text.contains("PATH=/usr/bin"));
    assert!(text.contains("BEECODEAI_ENV=v6"));
    assert!(!text.contains("PORT="));
    assert!(!text.contains("BEECODEAI_PORT="));
    assert!(!text.contains("BEECODEAI_WORKER_OWNER_PID="));
}

#[test]
fn daemon_host_mode_keeps_the_daemon_entrypoint_private() {
    assert_eq!(
        super::parse_host_mode(&["beecodeai-desktop.exe", "--daemon-host"]),
        super::HostMode::Daemon
    );
}

#[test]
fn worker_host_forwards_only_arguments_after_separator() {
    assert_eq!(
        super::parse_host_mode(&[
            "beecodeai-desktop.exe",
            "--worker-host",
            "--",
            "beecodeai.exe",
            "__internal",
            "worker-gate",
        ]),
        super::HostMode::Worker(vec![
            "beecodeai.exe".to_owned(),
            "__internal".to_owned(),
            "worker-gate".to_owned(),
        ]),
    );
}

#[test]
fn owned_child_exit_code_must_be_zero() {
    assert!(crate::host::child_exit_result(0).is_ok());
    assert_eq!(
        crate::host::child_exit_result(1),
        Err("owned child exited with code 1".to_owned())
    );
}

#[test]
fn hosted_deployment_prefers_marker_over_explicit_env() {
    assert_eq!(
        crate::host::paths::hosted_deployment(Some("v7"), Some("v6"), None).unwrap(),
        "v7"
    );
    assert_eq!(
        crate::host::paths::hosted_deployment(Some(" v8 "), None, None).unwrap(),
        "v8"
    );
    assert_eq!(
        crate::host::paths::hosted_deployment(None, Some("v6"), None).unwrap(),
        "v6"
    );
    assert_eq!(
        crate::host::paths::hosted_deployment(None, Some("ACCEPTANCE"), None).unwrap(),
        "acceptance"
    );
    assert!(crate::host::paths::hosted_deployment(None, None, None).is_err());
    assert!(crate::host::paths::hosted_deployment(Some("  "), Some(""), None).is_err());
    assert!(crate::host::paths::hosted_deployment(Some("Bad Code"), None, None).is_err());
    assert!(crate::host::paths::hosted_deployment(None, Some("Bad/Code"), None).is_err());
}

#[test]
fn hosted_deployment_falls_back_to_install_dir_name() {
    assert_eq!(
        crate::host::paths::hosted_deployment(None, None, Some("BeeCodeAI-v6")).unwrap(),
        "v6"
    );
    assert_eq!(
        crate::host::paths::hosted_deployment(None, Some("v6"), Some("beecodeai-v7")).unwrap(),
        "v6"
    );
    assert!(crate::host::paths::hosted_deployment(None, None, Some("BeeCodeAI")).is_err());
    assert!(crate::host::paths::hosted_deployment(None, None, Some("BeeCodeAI-Bad Code")).is_err());
}

#[test]
fn hosted_deployment_rejects_marker_dir_mismatch() {
    assert!(crate::host::paths::hosted_deployment(Some("v7"), None, Some("BeeCodeAI-v6")).is_err());
    assert_eq!(
        crate::host::paths::hosted_deployment(Some("v6"), Some("v9"), Some("BeeCodeAI-v6"))
            .unwrap(),
        "v6"
    );
}

#[test]
fn daemon_host_restarts_only_abnormal_daemon_exits() {
    assert!(crate::host::should_restart_daemon_host(false, 1, false));
    assert!(!crate::host::should_restart_daemon_host(false, 0, false));
    assert!(!crate::host::should_restart_daemon_host(false, 1, true));
    assert!(!crate::host::should_restart_daemon_host(true, 1, false));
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
    let state = crate::host::probe::parse_runtime_state(
        r#"{"port":59647,"instanceId":"a","pid":1,"buildId":"b"}"#,
    )
    .expect("valid runtime state");
    assert_eq!(state.port, Some(59647));
    assert_eq!(state.instance_id.as_deref(), Some("a"));
    assert!(crate::host::probe::parse_runtime_state("not json").is_none());
    assert!(crate::host::probe::parse_runtime_state("{}").is_some());
}

#[test]
fn local_status_maps_healthy_registered_body() {
    let body = r#"{"status":"ok","instanceId":"i1","buildId":"b1","computerControl":{"configuration":{"valid":true,"serverUrl":"http://lan:9630","computerId":3},"register":{"state":"registered"}}}"#;
    let status = crate::host::probe::local_status_from_body(body, Some("i1"), (false, None, None));
    assert!(status.healthy);
    assert!(status.configured);
    assert_eq!(status.server_url.as_deref(), Some("http://lan:9630"));
    assert_eq!(status.computer_id, Some(3));
    assert_eq!(status.register_state.as_deref(), Some("registered"));
}

#[test]
fn local_status_healthy_does_not_require_registration() {
    let body = r#"{"status":"ok","instanceId":"i1","buildId":"b1","computerControl":{"register":{"state":"retrying"}}}"#;
    let status = crate::host::probe::local_status_from_body(body, Some("i1"), (false, None, None));
    assert!(status.healthy);
    assert_eq!(status.register_state.as_deref(), Some("retrying"));
}

#[test]
fn local_status_rejects_instance_mismatch() {
    let body = r#"{"status":"ok","instanceId":"other"}"#;
    let status = crate::host::probe::local_status_from_body(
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
    let status = crate::host::probe::local_status_from_body(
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
    let status = crate::host::probe::local_status_from_body(body, Some("i1"), (true, None, None));
    assert!(!status.healthy);
    assert!(status.runtime_present);
}

#[test]
fn runtime_pid_liveness_rejects_dead_process() {
    let dead = crate::host::probe::RuntimeState {
        pid: Some(4242),
        ..crate::host::probe::RuntimeState::default()
    };
    assert!(!crate::host::probe::runtime_pid_alive(&dead, |_| false));
    let live = crate::host::probe::RuntimeState {
        pid: Some(4242),
        ..crate::host::probe::RuntimeState::default()
    };
    assert!(crate::host::probe::runtime_pid_alive(&live, |_| true));
    let missing = crate::host::probe::RuntimeState {
        pid: None,
        ..crate::host::probe::RuntimeState::default()
    };
    assert!(!crate::host::probe::runtime_pid_alive(&missing, |_| true));
}

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::host::http::Transport;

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
    use crate::host::connection::deployment_from_data_root;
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
    use crate::host::connection::{resolve_connection_from, resolve_host_paths};
    let root_dir = unique_dir("root-first");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_host_paths(&data_root).unwrap();
    let root_config = format!(
        r#"{{"serverUrl":"http://127.0.0.1:1234","computerId":1,"computerToken":"{}","deployment":"shadowtest","dataRoot":"{}"}}"#,
        valid_token(1),
        paths.data_root.display()
    );
    std::fs::write(root_dir.join("beecodeai-host-shadowtest.json"), root_config).unwrap();
    let resolved = resolve_connection_from(&paths, &root_dir).expect("root config");
    assert_eq!(resolved.source, "root");
    assert_eq!(resolved.connection.computer_id, 1);
    let _ = std::fs::remove_dir_all(&root_dir);
}

#[test]
fn connection_falls_back_to_user_config_when_root_missing() {
    use crate::host::connection::{resolve_connection_from, resolve_host_paths};
    let root_dir = unique_dir("user-fallback");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_host_paths(&data_root).unwrap();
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
    use crate::host::connection::{resolve_connection_from, resolve_host_paths};
    let root_dir = unique_dir("root-mismatch");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_host_paths(&data_root).unwrap();
    // root 副本存在但不属于本 data-root；同时给出合法 user config，仍必须失败、不回落。
    std::fs::write(
        root_dir.join("beecodeai-host-shadowtest.json"),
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
    use crate::host::connection::{resolve_connection_from, resolve_host_paths};
    let root_dir = unique_dir("both-missing");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_host_paths(&data_root).unwrap();
    assert!(resolve_connection_from(&paths, &root_dir).is_err());
    let _ = std::fs::remove_dir_all(&root_dir);
}

enum Scripted {
    Response(u16, String),
    Failure(String),
}

#[derive(Default)]
struct ScriptedTransport {
    responses: Mutex<Vec<Scripted>>,
    calls: Mutex<Vec<(String, String, String)>>,
}

impl ScriptedTransport {
    fn new(responses: Vec<Scripted>) -> Self {
        Self {
            responses: Mutex::new(responses),
            calls: Mutex::new(Vec::new()),
        }
    }
}

impl Transport for ScriptedTransport {
    fn get(&self, _url: &str, _timeout: Duration) -> Result<(u16, String), String> {
        Err("unexpected GET".to_owned())
    }

    fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
        _timeout: Duration,
    ) -> Result<(u16, String), String> {
        self.calls.lock().unwrap().push((
            url.to_owned(),
            authorization.to_owned(),
            body.to_owned(),
        ));
        let mut responses = self.responses.lock().unwrap();
        if responses.is_empty() {
            return Err("no scripted response".to_owned());
        }
        match responses.remove(0) {
            Scripted::Response(status, body) => Ok((status, body)),
            Scripted::Failure(error) => Err(error),
        }
    }
}

fn connection() -> beecodeai_host_protocol::HostConnection {
    beecodeai_host_protocol::HostConnection {
        server_url: "http://127.0.0.1:9630".to_owned(),
        computer_id: 1,
        computer_token: valid_token(1),
    }
}

#[test]
fn sync_posts_contract_body_and_parses_none() {
    use crate::host::sync::post_host_sync;
    use beecodeai_host_protocol::{HostSyncRequest, SyncOutcome, SyncStatus};
    let transport = ScriptedTransport::new(vec![Scripted::Response(
        200,
        r#"{"action":"none"}"#.to_owned(),
    )]);
    let request = HostSyncRequest::new(Some("b1".to_owned()), SyncStatus::Ok, None);
    let attempt = post_host_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 1);
    assert_eq!(attempt.body, r#"{"installedBuildId":"b1","status":"ok"}"#);
    assert!(matches!(attempt.outcome, Ok(SyncOutcome::None)));
    let calls = transport.calls.lock().unwrap();
    assert_eq!(calls[0].0, "http://127.0.0.1:9630/api/daemon/hostSync");
    assert_eq!(calls[0].1, format!("Computer {}", valid_token(1)));
    assert_eq!(calls[0].2, attempt.body);
}

#[test]
fn sync_retries_5xx_then_succeeds() {
    use crate::host::sync::post_host_sync;
    use beecodeai_host_protocol::{HostSyncRequest, SyncOutcome, SyncStatus};
    let transport = ScriptedTransport::new(vec![
        Scripted::Response(503, String::new()),
        Scripted::Response(200, r#"{"action":"none"}"#.to_owned()),
    ]);
    let request = HostSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_host_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 2);
    assert!(matches!(attempt.outcome, Ok(SyncOutcome::None)));
}

#[test]
fn sync_does_not_retry_contract_4xx() {
    use crate::host::sync::post_host_sync;
    use beecodeai_host_protocol::{HostSyncRequest, SyncStatus};
    let transport = ScriptedTransport::new(vec![Scripted::Response(
        400,
        r#"{"code":"BadRequest","message":"nope"}"#.to_owned(),
    )]);
    let request = HostSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_host_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 1);
    let error = attempt.outcome.expect_err("contract error");
    assert_eq!(error.code, "BadRequest");
    assert_eq!(error.message, "nope");
}

#[test]
fn sync_malformed_success_body_is_contract_error() {
    use crate::host::sync::post_host_sync;
    use beecodeai_host_protocol::{HostSyncRequest, SyncStatus};
    let transport = ScriptedTransport::new(vec![Scripted::Response(200, "not json".to_owned())]);
    let request = HostSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_host_sync(&transport, &connection(), request);
    let error = attempt.outcome.expect_err("contract error");
    assert_eq!(error.code, "InvalidEndpointResponse");
}

#[test]
fn sync_network_error_is_retriable() {
    use crate::host::sync::post_host_sync;
    use beecodeai_host_protocol::{HostSyncRequest, SyncStatus};
    let transport = ScriptedTransport::new(vec![
        Scripted::Failure("connect refused".to_owned()),
        Scripted::Failure("connect refused".to_owned()),
    ]);
    let request = HostSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_host_sync(&transport, &connection(), request);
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
    let result = crate::host::http::UreqTransport.get(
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
    let result = crate::host::http::UreqTransport.get(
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
        crate::windows_host::quote_arg("C:\\Program Files\\Bee\\"),
        "\"C:\\Program Files\\Bee\\\\\"",
    );
    assert_eq!(
        crate::windows_host::quote_arg("a\\\\b\"c"),
        "\"a\\\\b\\\"c\"",
    );
}

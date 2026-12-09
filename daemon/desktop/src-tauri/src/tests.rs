//! 桌面端跨平台测试入口：模块声明与共用助手，以及主机/运行时状态类用例。
//!
//! 拆分前是单个 `src/tests.rs`（1339 行）。按主题拆成 8 个文件；
//! 用例名、断言与 cfg 门控原样保留（共 53 个用例）。

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use crate::desktop::http::{Transport, TransportError};


mod connection;
mod download;
#[cfg(target_os = "linux")]
mod linux_service;
#[cfg(target_os = "linux")]
mod linux_support;
#[cfg(target_os = "linux")]
mod linux_upgrade;
mod sync;
mod transport;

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

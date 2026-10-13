use super::{daemon_health_ready, parse_host_mode, HostMode};
use serde_json::json;

#[cfg(windows)]
#[test]
fn daemon_host_arguments_do_not_pin_a_port() {
    assert_eq!(
        super::windows_host::daemon_host_args(),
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
    let block = super::windows_host::environment_block_from(None, &source, "v6");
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
        parse_host_mode(&["beecodeai-desktop.exe", "--daemon-host"]),
        HostMode::Daemon
    );
}

#[test]
fn worker_host_forwards_only_arguments_after_separator() {
    assert_eq!(
        parse_host_mode(&[
            "beecodeai-desktop.exe",
            "--worker-host",
            "--",
            "beecodeai.exe",
            "__internal",
            "worker-gate",
        ]),
        HostMode::Worker(vec![
            "beecodeai.exe".to_owned(),
            "__internal".to_owned(),
            "worker-gate".to_owned(),
        ]),
    );
}

#[test]
fn owned_child_exit_code_must_be_zero() {
    assert!(super::child_exit_result(0).is_ok());
    assert_eq!(
        super::child_exit_result(1),
        Err("owned child exited with code 1".to_owned())
    );
}

#[test]
fn hosted_deployment_prefers_marker_over_explicit_env() {
    assert_eq!(
        super::hosted_deployment(Some("v7"), Some("v6"), None).unwrap(),
        "v7"
    );
    assert_eq!(
        super::hosted_deployment(Some(" v8 "), None, None).unwrap(),
        "v8"
    );
    assert_eq!(
        super::hosted_deployment(None, Some("v6"), None).unwrap(),
        "v6"
    );
    assert_eq!(
        super::hosted_deployment(None, Some("ACCEPTANCE"), None).unwrap(),
        "acceptance"
    );
    assert!(super::hosted_deployment(None, None, None).is_err());
    assert!(super::hosted_deployment(Some("  "), Some(""), None).is_err());
    assert!(super::hosted_deployment(Some("Bad Code"), None, None).is_err());
    assert!(super::hosted_deployment(None, Some("Bad/Code"), None).is_err());
}

#[test]
fn hosted_deployment_falls_back_to_install_dir_name() {
    assert_eq!(
        super::hosted_deployment(None, None, Some("BeeCodeAI-v6")).unwrap(),
        "v6"
    );
    assert_eq!(
        super::hosted_deployment(None, Some("v6"), Some("beecodeai-v7")).unwrap(),
        "v6"
    );
    // 目录名不是 BeeCodeAI-<代号> 形态时不参与解析。
    assert!(super::hosted_deployment(None, None, Some("BeeCodeAI")).is_err());
    assert!(super::hosted_deployment(None, None, Some("BeeCodeAI-Bad Code")).is_err());
}

#[test]
fn hosted_deployment_rejects_marker_dir_mismatch() {
    assert!(super::hosted_deployment(Some("v7"), None, Some("BeeCodeAI-v6")).is_err());
    assert_eq!(
        super::hosted_deployment(Some("v6"), Some("v9"), Some("BeeCodeAI-v6")).unwrap(),
        "v6"
    );
}

#[test]
fn daemon_host_restarts_only_abnormal_daemon_exits() {
    assert!(super::should_restart_daemon_host(false, 1, false));
    assert!(!super::should_restart_daemon_host(false, 0, false));
    assert!(!super::should_restart_daemon_host(false, 1, true));
    assert!(!super::should_restart_daemon_host(true, 1, false));
}

#[test]
fn daemon_restart_ready_does_not_require_server_registration() {
    let status = json!({
        "health": true,
        "computerControl": { "register": { "state": "retrying" } }
    });
    assert!(daemon_health_ready(&status));
}

#[test]
fn quit_marker_blocks_login_autostart_but_not_manual_open() {
    assert!(!super::should_start_configured_daemon(true, true));
    assert!(!super::should_start_configured_daemon(false, true));
    assert!(super::should_start_configured_daemon(false, false));
}

#[test]
fn manual_open_clears_quit_marker_before_starting_daemon() {
    assert!(super::manual_open_clears_quit_marker(false));
    assert!(!super::manual_open_clears_quit_marker(true));
}

#[test]
fn runtime_state_parses_valid_and_rejects_corrupt() {
    let state =
        super::parse_runtime_state(r#"{"port":59647,"instanceId":"a","pid":1,"buildId":"b"}"#)
            .expect("valid runtime state");
    assert_eq!(state.port, Some(59647));
    assert_eq!(state.instance_id.as_deref(), Some("a"));
    assert!(super::parse_runtime_state("not json").is_none());
    assert!(super::parse_runtime_state("{}").is_some());
}

#[test]
fn local_status_maps_healthy_registered_body() {
    let body = r#"{"status":"ok","instanceId":"i1","buildId":"b1","computerControl":{"configuration":{"valid":true,"serverUrl":"http://lan:9630","computerId":3},"register":{"state":"registered"}}}"#;
    let status = super::local_status_from_body(body, Some("i1"), (false, None, None));
    assert!(status.healthy);
    assert!(status.configured);
    assert_eq!(status.server_url.as_deref(), Some("http://lan:9630"));
    assert_eq!(status.computer_id, Some(3));
    assert_eq!(status.register_state.as_deref(), Some("registered"));
}

#[test]
fn local_status_rejects_instance_mismatch() {
    let body = r#"{"status":"ok","instanceId":"other"}"#;
    let status = super::local_status_from_body(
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
    let status = super::local_status_from_body(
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
    let status = super::local_status_from_body(body, Some("i1"), (true, None, None));
    assert!(!status.healthy);
    assert!(status.runtime_present);
}

#[test]
fn runtime_pid_liveness_rejects_dead_process() {
    let dead = super::RuntimeState {
        pid: Some(4242),
        ..super::RuntimeState::default()
    };
    assert!(!super::runtime_pid_alive(&dead, |_| false));
    let live = super::RuntimeState {
        pid: Some(4242),
        ..super::RuntimeState::default()
    };
    assert!(super::runtime_pid_alive(&live, |_| true));
    let missing = super::RuntimeState {
        pid: None,
        ..super::RuntimeState::default()
    };
    assert!(!super::runtime_pid_alive(&missing, |_| true));
}

#[cfg(windows)]
#[test]
fn windows_command_line_quotes_backslashes_and_quotes_for_round_trip() {
    assert_eq!(
        super::windows_host::quote_arg("C:\\Program Files\\Bee\\"),
        "\"C:\\Program Files\\Bee\\\\\"",
    );
    assert_eq!(
        super::windows_host::quote_arg("a\\\\b\"c"),
        "\"a\\\\b\\\"c\"",
    );
}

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
        super::hosted_deployment(Some("v7"), Some("v6")).unwrap(),
        "v7"
    );
    assert_eq!(super::hosted_deployment(Some(" v8 "), None).unwrap(), "v8");
    assert_eq!(super::hosted_deployment(None, Some("v6")).unwrap(), "v6");
    assert_eq!(
        super::hosted_deployment(None, Some("ACCEPTANCE")).unwrap(),
        "acceptance"
    );
    assert!(super::hosted_deployment(None, None).is_err());
    assert!(super::hosted_deployment(Some("  "), Some("")).is_err());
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
fn save_restart_readiness_accepts_healthy_daemon_when_server_is_retrying() {
    let status = serde_json::json!({
        "health": true,
        "computerControl": {"register": {"state": "retrying"}},
    });

    assert!(super::save_restart_ready(&status));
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

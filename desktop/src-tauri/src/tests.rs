use super::{parse_host_mode, HostMode};

#[test]
fn daemon_host_mode_keeps_the_daemon_entrypoint_private() {
    assert_eq!(parse_host_mode(&["beecodeai-desktop.exe", "--daemon-host"]), HostMode::Daemon);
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
    assert_eq!(super::child_exit_result(1), Err("owned child exited with code 1".to_owned()));
}

#[cfg(windows)]
#[test]
fn windows_command_line_quotes_backslashes_and_quotes_for_round_trip() {
    assert_eq!(
        super::windows_host::quote_arg("C:\\Program Files\\Bee\\"),
        "\"C:\\\\Program Files\\\\Bee\\\\\"",
    );
    assert_eq!(
        super::windows_host::quote_arg("a\\\\b\"c"),
        "\"a\\\\\\\\b\\\"c\"",
    );
}

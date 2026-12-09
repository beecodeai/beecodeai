//! 同步重试与契约错误的用例（含进程存活判定）。
//!
//! 来源：拆分前的 `src/tests.rs` 第 396–476 行，逐行搬移，未改断言。


use super::{connection, valid_token, Scripted, ScriptedTransport};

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

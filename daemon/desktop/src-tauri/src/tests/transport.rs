//! ureq 传输、Windows 命令行与契约 fixture 的用例。
//!
//! 来源：拆分前的 `src/tests.rs` 第 477–644 行，逐行搬移，未改断言。

use std::time::Duration;
use crate::desktop::http::Transport;

use super::{connection, valid_token, Scripted, ScriptedTransport};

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

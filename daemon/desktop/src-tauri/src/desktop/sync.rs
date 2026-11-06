use std::time::{Duration, Instant};

use beecodeai_desktop_protocol::{
    parse_sync_response, sync_endpoint, DesktopConnection, DesktopSyncRequest, SyncOutcome,
};

use super::http::{Transport, TransportErrorKind};
use super::RunError;

const SYNC_ATTEMPTS: u32 = 2;
const SYNC_BACKOFF_MS: u64 = 1_000;
const SYNC_REQUEST_TIMEOUT_MS: u64 = 2_500;
const SYNC_MAX_RUN_MS: u64 = 8_000;

pub struct DesktopSyncAttempt {
    pub body: String,
    pub outcome: Result<SyncOutcome, RunError>,
    pub attempts: u32,
}

/// POST /api/daemon/desktop/sync：网络/5xx/429 重试，4xx 合同错误不重试；整次 run 有界。
pub fn post_desktop_sync(
    transport: &dyn Transport,
    connection: &DesktopConnection,
    request: DesktopSyncRequest,
) -> DesktopSyncAttempt {
    let body = request.to_body();
    let endpoint = match sync_endpoint(&connection.server_url) {
        Ok(endpoint) => endpoint,
        Err(error) => {
            return DesktopSyncAttempt {
                body,
                outcome: Err(RunError::new("InvalidServerUrl", error.message)),
                attempts: 0,
            };
        }
    };
    let authorization = format!("Computer {}", connection.computer_token);
    // 与 TS host-sync.ts:251/282-285 对齐：退避前先判断 now()+wait 是否越过 deadline。
    let deadline = Instant::now() + Duration::from_millis(SYNC_MAX_RUN_MS);
    let mut attempts = 0;
    let mut last = RunError::new("EndpointUnreachable", "desktop/sync was never attempted");
    while attempts < SYNC_ATTEMPTS {
        if attempts > 0 {
            let wait = Duration::from_millis(SYNC_BACKOFF_MS);
            if Instant::now() + wait > deadline {
                break;
            }
            std::thread::sleep(wait);
        }
        attempts += 1;
        let mut retriable = true;
        match transport.post_json(
            &endpoint,
            &authorization,
            &body,
            Duration::from_millis(SYNC_REQUEST_TIMEOUT_MS),
        ) {
            Ok((status, response)) => {
                if (200..300).contains(&status) {
                    return match parse_sync_response(response.as_bytes(), &connection.server_url) {
                        Ok(outcome) => DesktopSyncAttempt {
                            body,
                            outcome: Ok(outcome),
                            attempts,
                        },
                        Err(error) => DesktopSyncAttempt {
                            body,
                            outcome: Err(RunError::new("InvalidEndpointResponse", error.message)),
                            attempts,
                        },
                    };
                }
                retriable = status >= 500 || status == 429;
                last = parse_error_response(&response, status);
            }
            Err(error) => match error.kind {
                TransportErrorKind::ReadBody => {
                    let status = error.status.unwrap_or(0);
                    if (200..300).contains(&status) {
                        // 2xx 响应头已到、读 body 失败：与 TS `response.json()` 抛错一致，
                        // 归为不可重试的合同错误，立即返回（attempts=当前）。
                        return DesktopSyncAttempt {
                            body: body.clone(),
                            outcome: Err(RunError::new("InvalidEndpointResponse", error.message)),
                            attempts,
                        };
                    }
                    retriable = status >= 500 || status == 429;
                    last = if status > 0 {
                        RunError::new(
                            "HttpError",
                            format!("desktop/sync failed with HTTP {status}"),
                        )
                    } else {
                        RunError::new("HttpError", error.message)
                    };
                }
                TransportErrorKind::Connect => {
                    last = RunError::new("EndpointUnreachable", error.message);
                }
            },
        }
        if !retriable || attempts >= SYNC_ATTEMPTS || Instant::now() >= deadline {
            break;
        }
    }
    DesktopSyncAttempt {
        body,
        outcome: Err(last),
        attempts,
    }
}

fn parse_error_response(response: &str, status: u16) -> RunError {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(response) {
        let code = value
            .get("code")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("HttpError");
        let message = value
            .get("message")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("desktop/sync failed with HTTP {status}"));
        return RunError::new(code, message);
    }
    RunError::new(
        "HttpError",
        format!("desktop/sync failed with HTTP {status}"),
    )
}

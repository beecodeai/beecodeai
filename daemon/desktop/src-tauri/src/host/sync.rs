use std::time::{Duration, Instant};

use beecodeai_host_protocol::{
    parse_sync_response, sync_endpoint, HostConnection, HostSyncRequest, SyncOutcome,
};

use super::http::Transport;
use super::RunError;

const SYNC_ATTEMPTS: u32 = 2;
const SYNC_BACKOFF_MS: u64 = 1_000;
const SYNC_REQUEST_TIMEOUT_MS: u64 = 2_500;
const SYNC_MAX_RUN_MS: u64 = 8_000;

pub struct HostSyncAttempt {
    pub body: String,
    pub outcome: Result<SyncOutcome, RunError>,
    pub attempts: u32,
}

/// POST /api/daemon/hostSync：网络/5xx/429 重试，4xx 合同错误不重试；整次 run 有界。
pub fn post_host_sync(
    transport: &dyn Transport,
    connection: &HostConnection,
    request: HostSyncRequest,
) -> HostSyncAttempt {
    let body = request.to_body();
    let endpoint = match sync_endpoint(&connection.server_url) {
        Ok(endpoint) => endpoint,
        Err(error) => {
            return HostSyncAttempt {
                body,
                outcome: Err(RunError::new("InvalidServerUrl", error.message)),
                attempts: 0,
            };
        }
    };
    let authorization = format!("Computer {}", connection.computer_token);
    let started = Instant::now();
    let mut attempts = 0;
    let mut last = RunError::new("EndpointUnreachable", "hostSync was never attempted");
    while attempts < SYNC_ATTEMPTS {
        if attempts > 0 {
            if started.elapsed() >= Duration::from_millis(SYNC_MAX_RUN_MS) {
                break;
            }
            std::thread::sleep(Duration::from_millis(SYNC_BACKOFF_MS));
        }
        attempts += 1;
        match transport.post_json(
            &endpoint,
            &authorization,
            &body,
            Duration::from_millis(SYNC_REQUEST_TIMEOUT_MS),
        ) {
            Ok((status, response)) => {
                if (200..300).contains(&status) {
                    return match parse_sync_response(response.as_bytes(), &connection.server_url) {
                        Ok(outcome) => HostSyncAttempt {
                            body,
                            outcome: Ok(outcome),
                            attempts,
                        },
                        Err(error) => HostSyncAttempt {
                            body,
                            outcome: Err(RunError::new("InvalidEndpointResponse", error.message)),
                            attempts,
                        },
                    };
                }
                let retriable = status >= 500 || status == 429;
                last = parse_error_response(&response, status);
                if !retriable {
                    return HostSyncAttempt {
                        body,
                        outcome: Err(last),
                        attempts,
                    };
                }
            }
            Err(error) => {
                last = RunError::new("EndpointUnreachable", error);
            }
        }
        if started.elapsed() >= Duration::from_millis(SYNC_MAX_RUN_MS) {
            break;
        }
    }
    HostSyncAttempt {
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
            .unwrap_or_else(|| format!("hostSync failed with HTTP {status}"));
        return RunError::new(code, message);
    }
    RunError::new("HttpError", format!("hostSync failed with HTTP {status}"))
}

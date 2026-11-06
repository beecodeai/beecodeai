//! root-tick：每次 host run 最前以 30s 硬超时调用
//! `<dataRoot>/bin/beecodeai daemon root-tick --data-root`；到点 SIGKILL；
//! 失败只记日志、不阻断 desktop/sync（对齐 TS host.ts:904-918）。

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::RunError;

const ROOT_TICK_TIMEOUT: Duration = Duration::from_millis(30_000);
const POLL_INTERVAL: Duration = Duration::from_millis(200);

pub fn run_root_tick(data_root: &Path) -> Result<(), RunError> {
    run_root_tick_with_timeout(data_root, ROOT_TICK_TIMEOUT)
}

/// 硬超时参数化，供单测用短超时验证 SIGKILL 行为。
pub fn run_root_tick_with_timeout(data_root: &Path, timeout: Duration) -> Result<(), RunError> {
    let binary = data_root.join("bin").join("beecodeai");
    let mut child = Command::new(&binary)
        .arg("daemon")
        .arg("root-tick")
        .arg("--data-root")
        .arg(data_root)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!(
                    "spawn {} daemon root-tick failed: {error}",
                    binary.display()
                ),
            )
        })?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(RunError::new(
                    "OperationFailed",
                    format!("root-tick exited with {status}"),
                ));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(RunError::new(
                        "OperationFailed",
                        "root-tick timed out after 30s (SIGKILL)",
                    ));
                }
                std::thread::sleep(POLL_INTERVAL);
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(RunError::new(
                    "OperationFailed",
                    format!("wait root-tick failed: {error}"),
                ));
            }
        }
    }
}

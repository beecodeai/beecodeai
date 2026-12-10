// 候选 daemon 二进制：运行、探测版本、跑 inspect 定义。

use crate::desktop::paths::app_root;
use crate::platform::hidden_command;
use beecodeai_desktop_protocol::{parse_inspect, InspectResult};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::{Duration, Instant};

pub(super) const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
pub(super) const INSPECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const INSPECT_TIMEOUT_HOOK: Duration = Duration::from_secs(4);

/// 包内 daemon（Velopack current\daemon\beecodeai.exe），与安装 hook 的 seed 同源。
pub(super) fn package_daemon_path() -> PathBuf {
    app_root().join("daemon").join("beecodeai.exe")
}

/// 运行子进程并等待，超时 kill；坏文件/挂起的候选不能把 Host 卡死。
/// stdout/stderr 由独立线程持续读取，避免 `daemon inspect --json` 这类输出（任务 XML +
/// taskDefinition，>4KB）填满匿名管道缓冲，让子进程写阻塞、父进程等不到退出。
fn run_program(program: &Path, args: &[&str], timeout: Duration) -> Result<Output, String> {
    let mut child = hidden_command(program.as_os_str())
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("run {} failed: {error}", program.display()))?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| -> Option<std::thread::JoinHandle<Vec<u8>>> {
        pipe.map(|mut pipe| {
            std::thread::spawn(move || {
                let mut buffer = Vec::new();
                let _ = pipe.read_to_end(&mut buffer);
                buffer
            })
        })
    };
    let mut stdout_handle = drain(
        child
            .stdout
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    );
    let mut stderr_handle = drain(
        child
            .stderr
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    );
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(handle) = stdout_handle.take() {
                    let _ = handle.join();
                }
                if let Some(handle) = stderr_handle.take() {
                    let _ = handle.join();
                }
                return Err(format!("{} timed out after {timeout:?}", program.display()));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("wait {} failed: {error}", program.display()));
            }
        }
    };
    let stdout = stdout_handle
        .take()
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .take()
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

pub(super) fn run_version(program: &Path, timeout: Duration) -> Result<String, String> {
    let output = run_program(program, &["--version"], timeout)?;
    if !output.status.success() {
        return Err(format!(
            "{} --version exited {}",
            program.display(),
            output
                .status
                .code()
                .map_or_else(|| "?".to_owned(), |code| code.to_string())
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub(super) fn probe_build_id(program: &Path) -> Result<String, String> {
    run_version(program, VERSION_PROBE_TIMEOUT)
}

pub(super) fn inspect_candidate(
    program: &Path,
    data_root: &Path,
    install_root: &Path,
    host_executable: &Path,
    timeout: Duration,
) -> Result<InspectResult, String> {
    let host_executable_text = host_executable.to_string_lossy().into_owned();
    let data_root_text = data_root.to_string_lossy().into_owned();
    let install_root_text = install_root.to_string_lossy().into_owned();
    let output = run_program(
        program,
        &[
            "daemon",
            "inspect",
            "--data-root",
            &data_root_text,
            "--install-root",
            &install_root_text,
            "--desktop-executable",
            &host_executable_text,
            "--json",
        ],
        timeout,
    )
    .map_err(|error| format!("run {} daemon inspect failed: {error}", program.display()))?;
    if !output.status.success() {
        return Err(format!(
            "{} daemon inspect exited {}",
            program.display(),
            output
                .status
                .code()
                .map_or_else(|| "?".to_owned(), |code| code.to_string())
        ));
    }
    parse_inspect(&output.stdout).map_err(|error| error.message)
}

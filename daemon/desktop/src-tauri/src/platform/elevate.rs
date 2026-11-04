//! 提权执行与结果回传。
//!
//! Windows 的 runas 子进程没有可读的 stdout/stderr，所以统一用结果文件回传；
//! 文件形状与 daemon CLI（`daemon/src/cli/result-file.ts`）一致：
//! `{"exitCode": <int>, "stdout": "...", "stderr": "..."}`。
//!
//! 本模块是提权判定的唯一来源；调用方不要自己再判一次令牌。

// headless 发布构建保留这些定义（与 Windows 共用一份契约），只是不调用。
#![cfg_attr(not(any(windows, test)), allow(dead_code))]

use std::path::{Path, PathBuf};

/// 提权子进程的结果。`exit_code` 与子进程真实退出码一致。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ElevatedOutput {
    #[serde(rename = "exitCode")]
    pub exit_code: i32,
    #[serde(default)]
    pub stdout: String,
    #[serde(default)]
    pub stderr: String,
}

impl ElevatedOutput {
    /// 失败时给调用方的可读原因：优先 stderr，其次 stdout，最后用退出码兜底。
    pub fn error_message(&self, fallback: &str) -> String {
        let stderr = self.stderr.trim();
        if !stderr.is_empty() {
            return stderr.to_owned();
        }
        let stdout = self.stdout.trim();
        if !stdout.is_empty() {
            return stdout.to_owned();
        }
        format!("{fallback}（exit {}）", self.exit_code)
    }
}

/// 当前进程令牌是否已提权。
#[cfg(windows)]
pub fn is_elevated() -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut elevation: TOKEN_ELEVATION = std::mem::zeroed();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            &mut elevation as *mut TOKEN_ELEVATION as *mut std::ffi::c_void,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        CloseHandle(token);
        ok != 0 && elevation.TokenIsElevated != 0
    }
}

#[cfg(not(windows))]
pub fn is_elevated() -> bool {
    false
}

/// 以管理员身份（runas）执行同一个可执行文件，等待结束并读回结果文件。
///
/// `args` 里不要自带 `--result-file`：这里统一追加，调用方只描述业务参数。
#[cfg(windows)]
pub fn run_elevated(
    exe: &Path,
    args: &[String],
    workdir: Option<&Path>,
    timeout: std::time::Duration,
    action: &str,
) -> Result<ElevatedOutput, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_CANCELLED, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    let result_path = unique_temp_path("beecodeai-elevated");
    let mut command = args.to_vec();
    command.push("--result-file".to_owned());
    command.push(result_path.to_string_lossy().into_owned());
    let parameters = command
        .iter()
        .map(|argument| quote_arg(argument))
        .collect::<Vec<_>>()
        .join(" ");

    let verb = wide(std::ffi::OsStr::new("runas"));
    let file = wide(exe.as_os_str());
    let parameters = wide(std::ffi::OsStr::new(&parameters));
    let directory = workdir.map(|dir| wide(dir.as_os_str()));
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = parameters.as_ptr();
    if let Some(directory) = directory.as_ref() {
        info.lpDirectory = directory.as_ptr();
    }
    info.nShow = SW_HIDE;

    let started = unsafe { ShellExecuteExW(&mut info) };
    if started == 0 {
        let error = unsafe { GetLastError() };
        if error == ERROR_CANCELLED {
            return Err("已取消管理员授权".to_owned());
        }
        return Err(format!("启动管理员{action}失败（Win32 {error}）"));
    }
    let process = info.hProcess;
    if process.is_null() {
        return Err(format!("管理员{action}进程未启动"));
    }
    let waited = unsafe { WaitForSingleObject(process, timeout.as_millis() as u32) };
    let mut exit_code = 0u32;
    unsafe {
        GetExitCodeProcess(process, &mut exit_code);
        CloseHandle(process);
    }
    if waited != WAIT_OBJECT_0 {
        return Err(format!("管理员{action}超时"));
    }

    let output = match std::fs::read_to_string(&result_path) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|error| format!("管理员{action}结果无法解析：{error}")),
        Err(error) => Err(format!(
            "管理员{action}未返回结果（exit {exit_code}）：{error}"
        )),
    };
    let _ = std::fs::remove_file(&result_path);
    output
}

#[cfg(not(windows))]
pub fn run_elevated(
    _exe: &Path,
    _args: &[String],
    _workdir: Option<&Path>,
    _timeout: std::time::Duration,
    _action: &str,
) -> Result<ElevatedOutput, String> {
    Err("只有 Windows 需要提权".to_owned())
}

/// 原子写结果文件（临时文件 + rename），与 daemon CLI 的 `result-file.ts` 一致。
pub fn write_result_file(path: &Path, output: &ElevatedOutput) -> Result<(), String> {
    let text = serde_json::to_string(output).map_err(|error| error.to_string())?;
    let temp = temp_sibling(path);
    let write =
        std::fs::write(&temp, format!("{text}\n")).and_then(|_| std::fs::rename(&temp, path));
    if let Err(error) = write {
        let _ = std::fs::remove_file(&temp);
        return Err(error.to_string());
    }
    Ok(())
}

fn unique_temp_path(prefix: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("{prefix}-{}-{nanos}.json", std::process::id()))
}

fn temp_sibling(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("result.json");
    path.with_file_name(format!("{name}.{}.tmp", std::process::id()))
}

/// Windows 命令行转义（CreateProcess 规则）。宿主命令与提权参数共用这一份。
#[cfg(windows)]
pub(crate) fn quote_arg(value: &str) -> String {
    if !value.is_empty() && !value.chars().any(char::is_whitespace) && !value.contains('"') {
        return value.to_owned();
    }
    let mut quoted = String::from("\"");
    let mut backslashes = 0;
    for character in value.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
                quoted.push('"');
                backslashes = 0;
            }
            _ => {
                quoted.push_str(&"\\".repeat(backslashes));
                quoted.push(character);
                backslashes = 0;
            }
        }
    }
    quoted.push_str(&"\\".repeat(backslashes * 2));
    quoted.push('"');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn result_file_roundtrip_keeps_exit_code_and_streams() {
        let path = unique_temp_path("beecodeai-result-test");
        let output = ElevatedOutput {
            exit_code: 7,
            stdout: "ok".to_owned(),
            stderr: "失败了\n".to_owned(),
        };
        write_result_file(&path, &output).expect("write");
        let text = std::fs::read_to_string(&path).expect("read");
        let _ = std::fs::remove_file(&path);
        let read: ElevatedOutput = serde_json::from_str(&text).expect("parse");
        assert_eq!(read, output);
    }

    #[test]
    fn error_message_prefers_stderr_then_stdout() {
        let stderr = ElevatedOutput {
            exit_code: 1,
            stdout: "out".to_owned(),
            stderr: "err".to_owned(),
        };
        assert_eq!(stderr.error_message("动作失败"), "err");
        let stdout = ElevatedOutput {
            exit_code: 1,
            stdout: "out".to_owned(),
            stderr: String::new(),
        };
        assert_eq!(stdout.error_message("动作失败"), "out");
        let empty = ElevatedOutput {
            exit_code: 3,
            stdout: String::new(),
            stderr: String::new(),
        };
        assert_eq!(empty.error_message("动作失败"), "动作失败（exit 3）");
    }
}

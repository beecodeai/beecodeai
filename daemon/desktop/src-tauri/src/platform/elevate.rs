//! 提权执行与结果回传。
//!
//! Windows 的 runas 子进程没有可读的 stdout/stderr，所以统一用结果文件回传；
//! 文件形状与 daemon CLI（`daemon/src/cli/result-file.ts`）一致：
//! `{"exitCode": <int>, "stdout": "...", "stderr": "..."}`。
//!
//! macOS 用系统授权弹窗（osascript `do shell script … with administrator privileges`）执行
//! 同一个可执行文件；结果也走结果文件，因为提权后的进程同样没法把 stdout/stderr 交回 GUI。
//!
//! 本模块是提权判定的唯一来源；调用方不要自己再判一次令牌。

// 不带 gui 的构建（headless 发布、Windows 交叉编译测试）保留这些定义供 GUI 共用一份契约，
// 但没有调用点：整模块按“允许未使用”编译，别在这里逐项加 allow。
#![cfg_attr(not(feature = "gui"), allow(dead_code))]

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

// 非 Windows 没有令牌可判：macOS 的提权判定在 daemon CLI 里（uid），GUI 不需要再判一次。

/// 等系统授权弹窗的上限。
///
/// Windows 的 UAC 确认框没人处理时由系统自己约 2 分钟取消；但确认框进程被杀掉或崩溃后，
/// 这次提权请求没有任何一方收尾，`ShellExecuteExW` 会一直阻塞。这个上限比系统那 2 分钟
/// 长，只在后一种情况下生效，用来保证界面不会永久停在忙碌态。
#[cfg(windows)]
const ELEVATION_PROMPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

/// 以管理员身份（runas）执行同一个可执行文件，等待结束并读回结果文件。
///
/// `args` 里不要自带 `--result-file`：这里统一追加，调用方只描述业务参数。
///
/// 会阻塞的那一段放工作线程，主线程只等两段有上限的：先等提权进程启动（上限
/// [`ELEVATION_PROMPT_TIMEOUT`]），再等它跑完（上限 `timeout`）。第一段超时是
/// 「确认框进程没了、系统不再收尾」这种情况的唯一出口；用户随后再点一次会重新弹确认框
/// （实测可用）。被放弃的那次请求留在系统里，工作线程陪它挂到进程退出。
#[cfg(windows)]
pub fn run_elevated(
    exe: &Path,
    args: &[String],
    workdir: Option<&Path>,
    timeout: std::time::Duration,
    action: &str,
) -> Result<ElevatedOutput, String> {
    use std::sync::mpsc::{channel, RecvTimeoutError};

    let exe = exe.to_path_buf();
    let args = args.to_vec();
    let workdir = workdir.map(Path::to_path_buf);
    let label = action.to_owned();
    let (started_sender, started_receiver) = channel::<Result<(), String>>();
    let (done_sender, done_receiver) = channel::<Result<ElevatedOutput, String>>();
    std::thread::spawn(
        move || match launch_elevated(&exe, &args, workdir.as_deref(), &label) {
            Ok((process, result_path)) => {
                if started_sender.send(Ok(())).is_err() {
                    // 主线程已按超时返回：结果没人要，只关句柄。提权进程是用户点了确认才起来的、
                    // 动作也是用户要的，不杀它。
                    unsafe { windows_sys::Win32::Foundation::CloseHandle(process) };
                    return;
                }
                let _ = done_sender.send(collect_elevated(process, &result_path, timeout, &label));
            }
            Err(error) => {
                let _ = started_sender.send(Err(error));
            }
        },
    );

    match started_receiver.recv_timeout(ELEVATION_PROMPT_TIMEOUT) {
        Ok(Ok(())) => {}
        Ok(Err(error)) => return Err(error),
        Err(RecvTimeoutError::Timeout) => return Err("等待管理员授权超时，请重试".to_owned()),
        Err(RecvTimeoutError::Disconnected) => {
            return Err(format!("管理员{action}失败：提权线程未启动"));
        }
    }
    match done_receiver.recv_timeout(timeout) {
        Ok(output) => output,
        Err(RecvTimeoutError::Timeout) => Err(format!("管理员{action}超时")),
        Err(RecvTimeoutError::Disconnected) => Err(format!("管理员{action}失败：结果通道已断开")),
    }
}

/// 发起提权并拿到进程句柄。确认框没人处理时这里会一直阻塞，只允许在工作线程里调用。
#[cfg(windows)]
fn launch_elevated(
    exe: &Path,
    args: &[String],
    workdir: Option<&Path>,
    action: &str,
) -> Result<(windows_sys::Win32::Foundation::HANDLE, PathBuf), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_CANCELLED};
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
    Ok((process, result_path))
}

/// 等提权进程结束并读回结果文件；`timeout` 只覆盖这一段（进程已经在跑了）。
#[cfg(windows)]
fn collect_elevated(
    process: windows_sys::Win32::Foundation::HANDLE,
    result_path: &Path,
    timeout: std::time::Duration,
    action: &str,
) -> Result<ElevatedOutput, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};

    let waited = unsafe { WaitForSingleObject(process, timeout.as_millis() as u32) };
    let mut exit_code = 0u32;
    unsafe {
        GetExitCodeProcess(process, &mut exit_code);
        CloseHandle(process);
    }
    if waited != WAIT_OBJECT_0 {
        return Err(format!("管理员{action}超时"));
    }

    let output = match std::fs::read_to_string(result_path) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|error| format!("管理员{action}结果无法解析：{error}")),
        Err(error) => Err(format!(
            "管理员{action}未返回结果（exit {exit_code}）：{error}"
        )),
    };
    let _ = std::fs::remove_file(result_path);
    output
}

/// macOS：用系统授权弹窗执行同一个可执行文件，等待结束并读回结果文件。
///
/// 命令整体作为 osascript 的 argv 传入（不拼进 AppleScript 源码），内部只做一层 POSIX 转义；
/// `env` 前缀复刻 sudo 的身份上下文：提权后 CLI 仍按 SUDO_USER 识别安装用户，HOME 决定
/// `~/.beecodeai-<代号>/install-owner` 读的是谁的 home。
#[cfg(target_os = "macos")]
pub fn run_elevated(
    exe: &Path,
    args: &[String],
    workdir: Option<&Path>,
    timeout: std::time::Duration,
    action: &str,
) -> Result<ElevatedOutput, String> {
    let result_path = unique_temp_path("beecodeai-elevated");
    let stderr_path = unique_temp_path("beecodeai-elevated-stderr");
    let command = macos_command_line(&macos_environment(), exe, args, workdir, &result_path);
    let prompt = escape_applescript(&format!("艺爪编程需要管理员授权（{action}）"));
    let script = format!(
        "on run argv\n\tdo shell script (item 1 of argv) with prompt \"{prompt}\" with administrator privileges\nend run"
    );
    let stderr_file = match std::fs::File::create(&stderr_path) {
        Ok(file) => file,
        Err(error) => return Err(format!("无法创建授权诊断文件：{error}")),
    };
    let mut child = match super::hidden_command(std::ffi::OsStr::new("/usr/bin/osascript"))
        .args(["-e", script.as_str(), "--", command.as_str()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::from(stderr_file))
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_file(&stderr_path);
            return Err(format!("无法启动系统授权弹窗：{error}"));
        }
    };
    // 轮询等待：授权框开着时子进程不会退出，超时策略见下面的分支。
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Ok(None) => {
                // 超时即放弃：关掉授权框，避免「APP 已报超时、弹窗还挂着、之后又被授权」。
                // 已经授权并开始执行的安装可能继续跑完（SIGKILL 只结束 osascript 本身）。
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&stderr_path);
                return Err(format!("管理员{action}超时：系统授权没有完成"));
            }
            Err(error) => {
                let _ = std::fs::remove_file(&stderr_path);
                return Err(error.to_string());
            }
        }
    };
    let stderr = std::fs::read_to_string(&stderr_path).unwrap_or_default();
    let _ = std::fs::remove_file(&stderr_path);
    let output = match std::fs::read_to_string(&result_path) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|error| format!("管理员{action}结果无法解析：{error}")),
        // 没有结果文件：要么用户在授权框里取消，要么命令没跑起来。
        Err(_) => Err(macos_elevation_error(&stderr, action, status.code())),
    };
    let _ = std::fs::remove_file(&result_path);
    output
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn run_elevated(
    _exe: &Path,
    _args: &[String],
    _workdir: Option<&Path>,
    _timeout: std::time::Duration,
    _action: &str,
) -> Result<ElevatedOutput, String> {
    Err("当前平台不需要提权".to_owned())
}

/// POSIX 单引号转义。macOS 的提权命令整体交给 `/bin/sh -c` 执行，只需要这一层。
#[cfg(any(target_os = "macos", test))]
fn shell_quote(value: &str) -> String {
    const ESCAPED_QUOTE: &str = "'\\''";
    format!("'{}'", value.replace('\'', ESCAPED_QUOTE))
}

/// AppleScript 双引号字符串转义，只用于我们自己的固定提示语。
#[cfg(any(target_os = "macos", test))]
fn escape_applescript(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

/// macOS 提权命令行：`env` 前缀 + 可执行文件 + 原有参数 + 结果文件，逐项单引号转义。
#[cfg(any(target_os = "macos", test))]
fn macos_command_line(
    environment: &[(String, String)],
    exe: &Path,
    args: &[String],
    workdir: Option<&Path>,
    result_path: &Path,
) -> String {
    let mut parts = vec!["/usr/bin/env".to_owned()];
    parts.extend(
        environment
            .iter()
            .map(|(key, value)| shell_quote(&format!("{key}={value}"))),
    );
    parts.push(shell_quote(&exe.to_string_lossy()));
    parts.extend(args.iter().map(|arg| shell_quote(arg)));
    parts.push(shell_quote("--result-file"));
    parts.push(shell_quote(&result_path.to_string_lossy()));
    let command = parts.join(" ");
    match workdir {
        Some(dir) => format!("cd {} && {command}", shell_quote(&dir.to_string_lossy())),
        None => command,
    }
}

/// 提权子进程的环境：复刻 sudo 在 macOS 上的身份上下文（sudo 保留 HOME 并设置 SUDO_USER）。
#[cfg(target_os = "macos")]
fn macos_environment() -> Vec<(String, String)> {
    let mut environment = vec![(
        "PATH".to_owned(),
        "/usr/bin:/bin:/usr/sbin:/sbin".to_owned(),
    )];
    for (source, target) in [
        ("USER", "SUDO_USER"),
        ("HOME", "HOME"),
        ("BEECODEAI_ENV", "BEECODEAI_ENV"),
        ("BEECODEAI_DIR", "BEECODEAI_DIR"),
        ("BEECODEAI_DESKTOP_BINARY", "BEECODEAI_DESKTOP_BINARY"),
    ] {
        if let Ok(value) = std::env::var(source) {
            if !value.is_empty() {
                environment.push((target.to_owned(), value));
            }
        }
    }
    environment
}

/// 没有结果文件时的错误：取消授权与其它失败分开说人话。
#[cfg(any(target_os = "macos", test))]
fn macos_elevation_error(stderr: &str, action: &str, exit_code: Option<i32>) -> String {
    let text = stderr.trim();
    // -128 userCanceledErr（AppleScript），-60006 errAuthorizationCanceled（Authorization Services）。
    if text.contains("(-128)") || text.contains("(-60006)") {
        return "已取消管理员授权".to_owned();
    }
    if text.is_empty() {
        return match exit_code {
            Some(code) => format!("管理员{action}失败（exit {code}）"),
            None => format!("管理员{action}失败"),
        };
    }
    format!("管理员{action}失败：{text}")
}

/// 原子写结果文件（临时文件 + rename），与 daemon CLI 的 `result-file.ts` 一致。
///
/// 只有 Windows 的提权子进程需要自己写结果文件；macOS 的结果文件由 daemon CLI 写。
#[cfg(any(windows, test))]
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

#[cfg(any(windows, test))]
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

    #[test]
    fn shell_quote_wraps_and_escapes_single_quotes() {
        assert_eq!(shell_quote("plain"), "'plain'");
        assert_eq!(
            shell_quote("/Applications/艺爪编程.app"),
            "'/Applications/艺爪编程.app'"
        );
        assert_eq!(shell_quote("a b"), "'a b'");
        assert_eq!(shell_quote("c'd"), "'c'\\''d'");
        assert_eq!(shell_quote(""), "''");
    }

    #[test]
    fn macos_command_line_keeps_identity_context_and_result_file() {
        let environment = vec![
            ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
            ("SUDO_USER".to_owned(), "kk".to_owned()),
        ];
        let exe = Path::new("/Applications/艺爪编程.app/Contents/MacOS/beecodeai");
        let args = vec![
            "daemon".to_owned(),
            "install".to_owned(),
            "--deployment".to_owned(),
            "dev".to_owned(),
        ];
        let result = Path::new("/tmp/result.json");
        let line = macos_command_line(&environment, exe, &args, None, result);
        assert_eq!(
            line,
            concat!(
                "/usr/bin/env 'PATH=/usr/bin:/bin' 'SUDO_USER=kk' ",
                "'/Applications/艺爪编程.app/Contents/MacOS/beecodeai' ",
                "'daemon' 'install' '--deployment' 'dev' ",
                "'--result-file' '/tmp/result.json'"
            )
        );
    }

    #[test]
    fn macos_command_line_prefixes_working_directory() {
        let line = macos_command_line(
            &[],
            Path::new("/bin/true"),
            &[],
            Some(Path::new("/Users/user/My App")),
            Path::new("/tmp/r.json"),
        );
        assert_eq!(
            line,
            "cd '/Users/user/My App' && /usr/bin/env '/bin/true' '--result-file' '/tmp/r.json'"
        );
    }

    #[test]
    fn apple_script_prompt_escapes_quotes_and_backslashes() {
        assert_eq!(
            escape_applescript("艺爪编程需要管理员授权（安装）"),
            "艺爪编程需要管理员授权（安装）"
        );
        assert_eq!(escape_applescript("a\"b"), "a\\\"b");
        assert_eq!(escape_applescript("a\\b"), "a\\\\b");
    }

    #[test]
    fn macos_elevation_error_separates_cancel_from_failure() {
        assert_eq!(
            macos_elevation_error("execution error: 用户已取消。 (-128)", "安装", Some(1)),
            "已取消管理员授权"
        );
        assert_eq!(
            macos_elevation_error(
                "execution error: (errAuthorizationCanceled) (-60006)",
                "停止",
                Some(1)
            ),
            "已取消管理员授权"
        );
        assert_eq!(
            macos_elevation_error(
                "execution error: something went wrong (-2700)",
                "安装",
                Some(1)
            ),
            "管理员安装失败：execution error: something went wrong (-2700)"
        );
        assert_eq!(
            macos_elevation_error("", "重启", Some(255)),
            "管理员重启失败（exit 255）"
        );
        assert_eq!(macos_elevation_error("  ", "启动", None), "管理员启动失败");
    }
}

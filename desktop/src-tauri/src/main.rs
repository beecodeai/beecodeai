#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::ffi::OsStr;
use std::process::Command;
use std::path::{Path, PathBuf};
use serde::Serialize;
use tauri::Manager;

const BUILD_ID: &str = match option_env!("BEECodeAI_BUILD_ID") {
    Some(value) => value,
    None => "开发构建",
};

#[derive(Debug, PartialEq, Eq)]
enum HostMode {
    Gui,
    Daemon,
    Worker(Vec<String>),
}

fn child_exit_result(code: u32) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("owned child exited with code {code}"))
    }
}

fn parse_host_mode(args: &[&str]) -> HostMode {
    match args.get(1).copied() {
        Some("--daemon-host") => HostMode::Daemon,
        Some("--worker-host") => HostMode::Worker(
            args.iter()
                .skip_while(|arg| **arg != "--")
                .skip(1)
                .map(|arg| (*arg).to_owned())
                .collect(),
        ),
        _ => HostMode::Gui,
    }
}

fn app_root() -> PathBuf {
    PathBuf::from(env::var("LOCALAPPDATA").expect("LOCALAPPDATA is required")).join("BeeCodeAI")
}

fn adjacent_daemon() -> PathBuf {
    env::current_exe()
        .expect("desktop executable path is available")
        .with_file_name("beecodeai.exe")
}

fn hidden_command(program: &OsStr) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

#[cfg(windows)]
mod windows_host {
    use super::{adjacent_daemon, app_root};
    use std::ffi::c_void;
    use std::fs::{File, OpenOptions};
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{CloseHandle, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Threading::{
        AssignProcessToJobObject, CreateJobObjectW, CreateProcessW, GetExitCodeProcess,
        JobObjectExtendedLimitInformation, ResumeThread, SetInformationJobObject, WaitForSingleObject,
        CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, INFINITE, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, PROCESS_INFORMATION, STARTF_USESTDHANDLES,
        STARTUPINFOW,
    };

    const STILL_ACTIVE: u32 = 259;

    struct Job(HANDLE);

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    struct Process {
        process: HANDLE,
        job: Job,
    }

    impl Drop for Process {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.process) };
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn command_line(executable: &Path, args: &[String]) -> Vec<u16> {
        let mut values = vec![quote_arg(&executable.to_string_lossy())];
        values.extend(args.iter().map(|arg| quote_arg(arg)));
        wide(&values.join(" "))
    }

    pub(super) fn quote_arg(value: &str) -> String {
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

    fn environment_block(owner_pid: Option<u32>) -> Vec<u16> {
        let mut values: Vec<String> = std::env::vars()
            .filter(|(key, _)| {
                !key.eq_ignore_ascii_case("BEECODEAI_ENV")
                    && !key.eq_ignore_ascii_case("PORT")
                    && !key.eq_ignore_ascii_case("BEECODEAI_WORKER_OWNER_PID")
            })
            .map(|(key, value)| format!("{key}={value}"))
            .collect();
        values.push("BEECODEAI_ENV=v6".to_owned());
        values.push("PORT=9690".to_owned());
        if let Some(pid) = owner_pid {
            values.push(format!("BEECODEAI_WORKER_OWNER_PID={pid}"));
        }
        values.sort_unstable_by(|left, right| left.to_ascii_uppercase().cmp(&right.to_ascii_uppercase()));
        let mut result = values.join("\0").encode_utf16().collect::<Vec<_>>();
        result.extend([0, 0]);
        result
    }

    fn log_handles(path: &Path) -> Result<(File, File), String> {
        let parent = path.parent().ok_or_else(|| "log path has no parent".to_owned())?;
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        let stdout = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|error| error.to_string())?;
        let stderr = stdout.try_clone().map_err(|error| error.to_string())?;
        Ok((stdout, stderr))
    }

    fn create_job() -> Result<Job, String> {
        unsafe {
            let handle = CreateJobObjectW(null(), null());
            if handle == 0 {
                let error = windows_sys::Win32::Foundation::GetLastError();
                return Err(format!("CreateJobObjectW failed: Win32 error {error}"));
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const c_void,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
            {
                let error = windows_sys::Win32::Foundation::GetLastError();
                CloseHandle(handle);
                return Err(format!("SetInformationJobObject failed: Win32 error {error}"));
            }
            Ok(Job(handle))
        }
    }

    fn spawn_owned(
        executable: &Path,
        args: &[String],
        log_path: &Path,
        worker_owner: bool,
    ) -> Result<Process, String> {
        let job = create_job()?;
        let (stdout, stderr) = log_handles(log_path)?;
        let stdout_handle = stdout.as_raw_handle() as HANDLE;
        let stderr_handle = stderr.as_raw_handle() as HANDLE;
        if unsafe { SetHandleInformation(stdout_handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0
            || unsafe { SetHandleInformation(stderr_handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0
        {
            let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            return Err(format!("SetHandleInformation failed: Win32 error {error}"));
        }
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdOutput = stdout_handle;
        startup.hStdError = stderr_handle;
        let mut process_info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let mut command = command_line(executable, args);
        let mut environment = environment_block(worker_owner.then_some(std::process::id()));
        let current_directory = wide(&app_root().to_string_lossy());
        let created = unsafe {
            CreateProcessW(
                null(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                environment.as_mut_ptr() as *mut c_void,
                current_directory.as_ptr(),
                &startup,
                &mut process_info,
            )
        };
        drop(stdout);
        drop(stderr);
        if created == 0 {
            let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            return Err(format!("CreateProcessW failed: Win32 error {error}"));
        }
        let assigned = unsafe { AssignProcessToJobObject(job.0, process_info.hProcess) };
        if assigned == 0 {
            let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            unsafe {
                windows_sys::Win32::System::Threading::TerminateProcess(process_info.hProcess, 1);
                CloseHandle(process_info.hThread);
                CloseHandle(process_info.hProcess);
            }
            return Err(format!("AssignProcessToJobObject failed: Win32 error {error}"));
        }
        if unsafe { ResumeThread(process_info.hThread) } == u32::MAX {
            let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            unsafe {
                windows_sys::Win32::System::Threading::TerminateProcess(process_info.hProcess, 1);
                CloseHandle(process_info.hThread);
                CloseHandle(process_info.hProcess);
            }
            return Err(format!("ResumeThread failed: Win32 error {error}"));
        }
        unsafe { CloseHandle(process_info.hThread) };
        Ok(Process { process: process_info.hProcess, job })
    }

    fn wait(process: &Process) -> u32 {
        unsafe {
            WaitForSingleObject(process.process, INFINITE);
            let mut code = STILL_ACTIVE;
            let _ = GetExitCodeProcess(process.process, &mut code);
            code
        }
    }

    pub fn run(args: &[String]) -> Result<(), String> {
        let mode = if args.get(1).map(String::as_str) == Some("--worker-host") {
            let separator = args.iter().position(|arg| arg == "--");
            let worker_args = separator
                .map(|index| args[index + 1..].to_vec())
                .ok_or_else(|| "--worker-host requires -- and worker arguments".to_owned())?;
            let worker_args = if worker_args.first().map(|arg| arg.ends_with("beecodeai.exe")) == Some(true) {
                worker_args[1..].to_vec()
            } else {
                worker_args
            };
            worker_args
        } else {
            vec!["daemon".to_owned(), "run".to_owned(), "--port".to_owned(), "9690".to_owned()]
        };
        if mode.is_empty() {
            return Err("worker arguments are empty".to_owned());
        }
        let process = spawn_owned(
            &adjacent_daemon(),
            &mode,
            &app_root().join("logs").join("daemon.log"),
            args.get(1).map(String::as_str) == Some("--worker-host"),
        )?;
        let code = wait(&process);
        drop(process);
        child_exit_result(code)
    }
}

#[cfg(not(windows))]
mod windows_host {
    pub fn run(_: &[String]) -> Result<(), String> {
        Err("Windows host mode is only available on Windows".to_owned())
    }
}

#[derive(Debug, Serialize)]
struct UiStatus {
    configured: bool,
    server_url: Option<String>,
    computer_id: Option<u64>,
    output: String,
}

fn run_daemon_cli(arguments: &[&str]) -> Result<String, String> {
    let output = hidden_command(adjacent_daemon().as_os_str())
        .args(arguments)
        .current_dir(app_root())
        .env("BEECODEAI_ENV", "v6")
        .output()
        .map_err(|error| error.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if output.status.success() {
        Ok(stdout)
    } else {
        Err(if stderr.is_empty() { stdout } else { stderr })
    }
}

#[tauri::command]
fn status() -> Result<UiStatus, String> {
    let output = run_daemon_cli(&["daemon", "status", "--json"])?;
    let status: serde_json::Value = serde_json::from_str(&output)
        .map_err(|error| format!("invalid daemon status response: {error}"))?;
    Ok(UiStatus {
        configured: status.get("configured").and_then(serde_json::Value::as_bool).unwrap_or(false),
        server_url: status.get("serverUrl").and_then(serde_json::Value::as_str).map(str::to_owned),
        computer_id: status.get("computerId").and_then(serde_json::Value::as_u64),
        output: output.trim().to_owned(),
    })
}

#[tauri::command]
fn save_config(server_url: String, computer_id: String) -> Result<String, String> {
    if server_url.trim().is_empty() || computer_id.trim().is_empty() {
        return Err("Server URL 和 Computer ID 不能为空".to_owned());
    }
    run_daemon_cli(&[
        "daemon",
        "install",
        "--server-url",
        server_url.trim(),
        "--computer-id",
        computer_id.trim(),
    ])
}

#[tauri::command]
fn restart_daemon() -> Result<String, String> {
    run_daemon_cli(&["daemon", "restart"])
}

#[tauri::command]
fn open_logs() -> Result<(), String> {
    Command::new("notepad.exe")
        .arg(app_root().join("logs").join("daemon.log"))
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn quit_daemon(app: tauri::AppHandle) -> Result<(), String> {
    run_daemon_cli(&["daemon", "stop"])?;
    let status = hidden_command(OsStr::new("powershell.exe"))
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "Disable-ScheduledTask -TaskName 'BeeCodeAI Daemon v6' -ErrorAction SilentlyContinue",
        ])
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        let autostart = hidden_command(OsStr::new("powershell.exe"))
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'BeeCodeAI' -ErrorAction SilentlyContinue",
            ])
            .status()
            .map_err(|error| error.to_string())?;
        if autostart.success() {
            app.exit(0);
            Ok(())
        } else {
            Err(format!("disable desktop autostart failed: {autostart}"))
        }
    } else {
        Err(format!("disable scheduled task failed: {status}"))
    }
}

fn run_gui() {
    #[cfg(windows)]
    if let Ok(executable) = env::current_exe() {
        let value = format!("\"{}\"", executable.display());
        let _ = hidden_command(OsStr::new("reg.exe"))
            .args([
                "add",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "BeeCodeAI",
                "/t",
                "REG_SZ",
                "/d",
                &value,
                "/f",
            ])
            .status();
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            let open = tauri::menu::MenuItem::with_id(app, "open", "打开", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&open])?;
            let mut tray = tauri::tray::TrayIconBuilder::new().menu(&menu);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, event| {
                if event.id.as_ref() == "open" {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            })
            .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![status, save_config, restart_daemon, open_logs, quit_daemon])
        .run(tauri::generate_context!())
        .expect("error while running BeeCodeAI desktop");
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.iter().any(|arg| arg == "--version" || arg == "--build-id") {
        println!("{BUILD_ID}");
        return;
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match parse_host_mode(&refs) {
        HostMode::Gui => run_gui(),
        HostMode::Daemon | HostMode::Worker(_) => {
            if let Err(error) = windows_host::run(&args) {
                eprintln!("BeeCodeAI native host failed: {error}");
                std::process::exit(1);
            }
        }
    }
}

#[cfg(test)]
mod tests {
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
            HostMode::Worker(vec!["beecodeai.exe".to_owned(), "__internal".to_owned(), "worker-gate".to_owned()]),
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
        assert_eq!(super::windows_host::quote_arg("C:\\Program Files\\Bee\\"), "\"C:\\\\Program Files\\\\Bee\\\\\"");
        assert_eq!(super::windows_host::quote_arg("a\\\\b\"c"), "\"a\\\\\\\\b\\\"c\"");
    }
}

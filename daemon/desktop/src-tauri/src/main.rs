#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;

const BUILD_ID: &str = match option_env!("BEECODEAI_BUILD_ID") {
    Some(value) => value,
    None => "开发构建",
};
static STARTUP_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LIFECYCLE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn startup_error() -> &'static Mutex<Option<String>> {
    STARTUP_ERROR.get_or_init(|| Mutex::new(None))
}

fn lifecycle_lock() -> &'static Mutex<()> {
    LIFECYCLE_LOCK.get_or_init(|| Mutex::new(()))
}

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

fn should_restart_daemon_host(worker_host: bool, exit_code: u32, quit_requested: bool) -> bool {
    !worker_host && exit_code != 0 && !quit_requested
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
    env::current_exe()
        .expect("desktop executable path is available")
        .parent()
        .expect("desktop executable has a parent directory")
        .to_path_buf()
}

fn quit_marker_path() -> PathBuf {
    app_root().join(".quit")
}

fn should_start_configured_daemon(start_hidden: bool, quit_requested: bool) -> bool {
    !start_hidden && !quit_requested
}

fn manual_open_clears_quit_marker(start_hidden: bool) -> bool {
    !start_hidden
}

fn quit_requested() -> bool {
    quit_marker_path().is_file()
}

fn adjacent_daemon() -> PathBuf {
    env::current_exe()
        .expect("desktop executable path is available")
        .with_file_name("beecodeai.exe")
}

fn hidden_command(program: &OsStr) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;

        let mut command = Command::new(program);
        command.creation_flags(0x08000000);
        return command;
    }

    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

/// 解析本部署代号：安装目录的 deployment 标记优先，其次是显式 BEECODEAI_ENV。
///
/// 不再有编译期默认代号：两者都不可用就明确失败，不静默回落到某个代号。
fn hosted_deployment(marker: Option<&str>, env: Option<&str>) -> Result<String, String> {
    let value = marker
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| env.map(str::trim).filter(|value| !value.is_empty()));
    match value {
        Some(value) => Ok(value.to_ascii_lowercase()),
        None => {
            Err("部署代号不可用：安装目录缺少 deployment 标记且未设置 BEECODEAI_ENV".to_owned())
        }
    }
}

fn deployment() -> Result<String, String> {
    let marker = fs::read_to_string(app_root().join("deployment")).ok();
    let env = env::var("BEECODEAI_ENV").ok();
    hosted_deployment(marker.as_deref(), env.as_deref())
}

#[cfg(windows)]
mod windows_host;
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
    register_state: Option<String>,
    startup_error: Option<String>,
}

const DAEMON_QUERY_TIMEOUT: Duration = Duration::from_secs(20);
const DAEMON_ACTION_TIMEOUT: Duration = Duration::from_secs(180);

/// 查询类命令（status）用短超时；安装/重启/停止等动作类命令内部会等健康，需要更长的窗口。
fn run_daemon_cli(arguments: &[&str]) -> Result<String, String> {
    run_daemon_cli_with_timeout(arguments, DAEMON_QUERY_TIMEOUT)
}

fn run_daemon_cli_with_timeout(arguments: &[&str], timeout: Duration) -> Result<String, String> {
    let mut command = hidden_command(adjacent_daemon().as_os_str());
    command.args(arguments).current_dir(app_root());
    if let Ok(deployment) = deployment() {
        command.env("BEECODEAI_ENV", deployment);
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let mut stdout_handle = child
        .stdout
        .take()
        .map(|out| std::thread::spawn(move || read_stream(out)));
    let mut stderr_handle = child
        .stderr
        .take()
        .map(|err| std::thread::spawn(move || read_stream(err)));
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(handle) = stdout_handle.take() {
                    let _ = handle.join();
                }
                if let Some(handle) = stderr_handle.take() {
                    let _ = handle.join();
                }
                return Err("daemon command timed out".to_owned());
            }
            Err(error) => return Err(error.to_string()),
        }
    };
    let stdout = stdout_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    if status.success() {
        Ok(stdout)
    } else {
        Err(if stderr.is_empty() { stdout } else { stderr })
    }
}

fn read_stream<R: Read>(mut reader: R) -> String {
    let mut buffer = Vec::new();
    let _ = reader.read_to_end(&mut buffer);
    String::from_utf8_lossy(&buffer).into_owned()
}

#[tauri::command(async)]
fn status() -> Result<UiStatus, String> {
    let output = run_daemon_cli(&["daemon", "status", "--json"])?;
    let status: serde_json::Value = serde_json::from_str(&output)
        .map_err(|error| format!("invalid daemon status response: {error}"))?;
    Ok(UiStatus {
        configured: status
            .get("configured")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        server_url: status
            .get("serverUrl")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        computer_id: status.get("computerId").and_then(serde_json::Value::as_u64),
        output: output.trim().to_owned(),
        register_state: status
            .get("computerControl")
            .and_then(|value| value.get("register"))
            .and_then(|value| value.get("state"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        startup_error: startup_error().lock().ok().and_then(|value| value.clone()),
    })
}

#[tauri::command(async)]
fn save_config(daemon_install_config: String) -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    let daemon_install_config = daemon_install_config.trim();
    if daemon_install_config.is_empty() {
        return Err("安装配置不能为空".to_owned());
    }
    let result = run_daemon_cli_with_timeout(
        &["daemon", "install", "--config", daemon_install_config],
        DAEMON_ACTION_TIMEOUT,
    )?;
    wait_for_health()?;
    if let Ok(mut error) = startup_error().lock() {
        *error = None;
    }
    Ok(result)
}

#[tauri::command(async)]
fn restart_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    let result = run_daemon_cli_with_timeout(&["daemon", "restart"], DAEMON_ACTION_TIMEOUT)?;
    wait_for_health()?;
    if let Ok(mut error) = startup_error().lock() {
        *error = None;
    }
    Ok(result)
}

fn daemon_health_ready(status: &serde_json::Value) -> bool {
    status.get("health").and_then(serde_json::Value::as_bool) == Some(true)
}

fn save_restart_ready(status: &serde_json::Value) -> bool {
    daemon_health_ready(status)
}

fn wait_for_health() -> Result<(), String> {
    for _ in 0..120 {
        let output = run_daemon_cli(&["daemon", "status", "--json"])?;
        let status: serde_json::Value = serde_json::from_str(&output)
            .map_err(|error| format!("invalid daemon status response: {error}"))?;
        if save_restart_ready(&status) {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err("Daemon health did not become ready within 30 seconds".to_owned())
}

fn start_configured_daemon() -> Result<(), String> {
    if !should_start_configured_daemon(false, quit_requested()) {
        return Ok(());
    }
    let output = run_daemon_cli(&["daemon", "status", "--json"])?;
    let status = serde_json::from_str::<serde_json::Value>(&output)
        .map_err(|error| format!("invalid daemon status response: {error}"))?;
    if status
        .get("configured")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        run_daemon_cli_with_timeout(&["daemon", "start"], DAEMON_ACTION_TIMEOUT)?;
    }
    Ok(())
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command(async)]
fn open_logs() -> Result<(), String> {
    hidden_command(OsStr::new("explorer.exe"))
        .arg(app_root().join("logs"))
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command(async)]
fn quit_daemon(app: tauri::AppHandle) -> Result<(), String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    fs::write(quit_marker_path(), b"quit\n").map_err(|error| error.to_string())?;
    run_daemon_cli_with_timeout(&["daemon", "stop"], DAEMON_ACTION_TIMEOUT)?;
    let run_name = format!("BeeCodeAI {}", deployment()?);
    let remove_run = format!(
        "Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '{}' -ErrorAction SilentlyContinue",
        run_name
    );
    let autostart = hidden_command(OsStr::new("powershell.exe"))
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            remove_run.as_str(),
        ])
        .status()
        .map_err(|error| error.to_string())?;
    if !autostart.success() {
        return Err(format!("disable desktop autostart failed: {autostart}"));
    }
    app.exit(0);
    Ok(())
}

fn run_gui(start_hidden: bool) {
    if manual_open_clears_quit_marker(start_hidden) {
        let _ = fs::remove_file(quit_marker_path());
    }
    #[cfg(windows)]
    if let Ok(executable) = env::current_exe() {
        let value = format!("\"{}\" --autostart", executable.display());
        match deployment() {
            Ok(deployment) => {
                let run_name = format!("BeeCodeAI {deployment}");
                let _ = hidden_command(OsStr::new("reg.exe"))
                    .args([
                        "add",
                        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                        "/v",
                        run_name.as_str(),
                        "/t",
                        "REG_SZ",
                        "/d",
                        &value,
                        "/f",
                    ])
                    .status();
            }
            Err(error) => eprintln!("BeeCodeAI desktop: {error}; 跳过开机自启注册"),
        }
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .setup(move |app| {
            if let Ok(deployment) = deployment() {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_title(&format!("BeeCodeAI {deployment}"));
                }
            }
            // 窗口先显示，再在后台线程启动已配置的 daemon，避免启动时阻塞界面。
            if !start_hidden {
                std::thread::spawn(|| {
                    if let Err(error) = start_configured_daemon() {
                        if let Ok(mut startup) = startup_error().lock() {
                            *startup = Some(error);
                        }
                    }
                });
            }
            let open = tauri::menu::MenuItem::with_id(app, "open", "打开", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&open])?;
            let mut tray = tauri::tray::TrayIconBuilder::new().menu(&menu);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, event| {
                if event.id.as_ref() == "open" {
                    show_main_window(app);
                }
            })
            .on_tray_icon_event(|tray, event| {
                if let tauri::tray::TrayIconEvent::Click {
                    button,
                    button_state,
                    ..
                } = event
                {
                    if button == tauri::tray::MouseButton::Left
                        && button_state == tauri::tray::MouseButtonState::Up
                    {
                        show_main_window(&tray.app_handle());
                    }
                }
            })
            .build(app)?;
            if start_hidden {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            status,
            save_config,
            restart_daemon,
            open_logs,
            quit_daemon
        ])
        .run(tauri::generate_context!())
        .expect("error while running BeeCodeAI desktop");
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args
        .iter()
        .any(|arg| arg == "--version" || arg == "--build-id")
    {
        println!("{BUILD_ID}");
        return;
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match parse_host_mode(&refs) {
        HostMode::Gui => run_gui(args.iter().any(|arg| arg == "--autostart")),
        HostMode::Daemon | HostMode::Worker(_) => {
            if let Err(error) = windows_host::run(&args) {
                eprintln!("BeeCodeAI native host failed: {error}");
                std::process::exit(1);
            }
        }
    }
}
#[cfg(test)]
mod tests;

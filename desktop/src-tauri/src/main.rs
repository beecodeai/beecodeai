#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::ffi::OsStr;
use std::process::Command;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use serde::Serialize;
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
        register_state: status
            .get("computerControl")
            .and_then(|value| value.get("register"))
            .and_then(|value| value.get("state"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        startup_error: startup_error().lock().ok().and_then(|value| value.clone()),
    })
}

#[tauri::command]
fn save_config(server_url: String, computer_id: String) -> Result<String, String> {
    let _guard = lifecycle_lock().lock().map_err(|_| "lifecycle lock poisoned".to_owned())?;
    if server_url.trim().is_empty() || computer_id.trim().is_empty() {
        return Err("Server URL 和 Computer ID 不能为空".to_owned());
    }
    let result = run_daemon_cli(&[
        "daemon",
        "install",
        "--server-url",
        server_url.trim(),
        "--computer-id",
        computer_id.trim(),
    ])?;
    wait_for_registered()?;
    if let Ok(mut error) = startup_error().lock() {
        *error = None;
    }
    Ok(result)
}

#[tauri::command]
fn restart_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock().lock().map_err(|_| "lifecycle lock poisoned".to_owned())?;
    let result = run_daemon_cli(&["daemon", "restart"])?;
    wait_for_health()?;
    if let Ok(mut error) = startup_error().lock() {
        *error = None;
    }
    Ok(result)
}

fn daemon_health_ready(status: &serde_json::Value) -> bool {
    status.get("health").and_then(serde_json::Value::as_bool) == Some(true)
}

fn wait_for_health() -> Result<(), String> {
    for _ in 0..120 {
        let output = run_daemon_cli(&["daemon", "status", "--json"])?;
        let status: serde_json::Value = serde_json::from_str(&output)
            .map_err(|error| format!("invalid daemon status response: {error}"))?;
        if daemon_health_ready(&status) {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err("Daemon health did not become ready within 30 seconds".to_owned())
}

fn wait_for_registered() -> Result<(), String> {
    for _ in 0..120 {
        let output = run_daemon_cli(&["daemon", "status", "--json"])?;
        let status: serde_json::Value = serde_json::from_str(&output)
            .map_err(|error| format!("invalid daemon status response: {error}"))?;
        let health = daemon_health_ready(&status);
        let registered = status
            .get("computerControl")
            .and_then(|value| value.get("register"))
            .and_then(|value| value.get("state"))
            .and_then(serde_json::Value::as_str)
            == Some("registered");
        if health && registered {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err("Daemon health or Server registration did not become ready within 30 seconds".to_owned())
}

fn start_configured_daemon() -> Result<(), String> {
    let output = run_daemon_cli(&["daemon", "status", "--json"])?;
    let status = serde_json::from_str::<serde_json::Value>(&output)
        .map_err(|error| format!("invalid daemon status response: {error}"))?;
    if status.get("configured").and_then(serde_json::Value::as_bool) == Some(true) {
        run_daemon_cli(&["daemon", "start"])?;
    }
    Ok(())
}

#[tauri::command]
fn open_logs() -> Result<(), String> {
    hidden_command(OsStr::new("explorer.exe"))
        .arg(app_root().join("logs"))
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn quit_daemon(app: tauri::AppHandle) -> Result<(), String> {
    let _guard = lifecycle_lock().lock().map_err(|_| "lifecycle lock poisoned".to_owned())?;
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

fn run_gui(start_hidden: bool) {
    if let Err(error) = start_configured_daemon() {
        if let Ok(mut startup) = startup_error().lock() {
            *startup = Some(error);
        }
    }
    #[cfg(windows)]
    if let Ok(executable) = env::current_exe() {
        let value = format!("\"{}\" --autostart", executable.display());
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
        .setup(move |app| {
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
            .on_tray_icon_event(|tray, event| {
                if let tauri::tray::TrayIconEvent::Click { button, button_state, .. } = event {
                    if button == tauri::tray::MouseButton::Left
                        && button_state == tauri::tray::MouseButtonState::Up
                    {
                        if let Some(window) = tray.app_handle().get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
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

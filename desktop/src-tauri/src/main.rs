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

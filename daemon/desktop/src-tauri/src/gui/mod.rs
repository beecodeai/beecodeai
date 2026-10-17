use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::Manager;

use crate::host::http::{Transport, UreqTransport};
use crate::host::paths::{adjacent_daemon, app_root, data_root_for, deployment, quit_marker_path};
use crate::host::probe::{probe_local_daemon, LocalDaemonStatus};
use crate::platform::hidden_command;

static STARTUP_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LIFECYCLE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn startup_error() -> &'static Mutex<Option<String>> {
    STARTUP_ERROR.get_or_init(|| Mutex::new(None))
}

fn lifecycle_lock() -> &'static Mutex<()> {
    LIFECYCLE_LOCK.get_or_init(|| Mutex::new(()))
}

fn transport() -> Arc<dyn Transport> {
    Arc::new(UreqTransport)
}

fn quit_requested() -> bool {
    quit_marker_path().is_file()
}

pub fn should_start_configured_daemon(start_hidden: bool, quit_requested: bool) -> bool {
    !start_hidden && !quit_requested
}

pub fn manual_open_clears_quit_marker(start_hidden: bool) -> bool {
    !start_hidden
}

#[derive(Debug, serde::Serialize)]
struct UiStatus {
    configured: bool,
    server_url: Option<String>,
    computer_id: Option<u64>,
    output: String,
    register_state: Option<String>,
    startup_error: Option<String>,
}

fn current_probe() -> LocalDaemonStatus {
    match deployment().ok().and_then(|value| data_root_for(&value)) {
        Some(data_root) => probe_local_daemon(&data_root, transport()),
        None => LocalDaemonStatus::default(),
    }
}

const DAEMON_ACTION_TIMEOUT: Duration = Duration::from_secs(180);

/// 安装/重启/停止等动作类命令内部会等健康，需要较长的窗口。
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
    let probe = current_probe();
    let output = serde_json::json!({
        "health": probe.healthy,
        "taskState": if probe.healthy || probe.runtime_present { "Running" } else { "Ready" },
        "instanceId": probe.instance_id,
        "buildId": probe.build_id,
    })
    .to_string();
    Ok(UiStatus {
        configured: probe.configured,
        server_url: probe.server_url,
        computer_id: probe.computer_id,
        output,
        register_state: probe.register_state,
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

fn wait_for_health() -> Result<(), String> {
    for _ in 0..120 {
        if current_probe().healthy {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err("Daemon health did not become ready within 30 seconds".to_owned())
}

fn start_configured_daemon() -> Result<(), String> {
    if !should_start_configured_daemon(false, quit_requested()) {
        return Ok(());
    }
    if current_probe().configured {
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
    // 自启动项可能本就不存在；reg delete 对缺失值返回非零，按 best-effort 忽略。
    let _ = hidden_command(OsStr::new("reg.exe"))
        .args([
            "delete",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            "/v",
            run_name.as_str(),
            "/f",
        ])
        .status();
    app.exit(0);
    Ok(())
}

pub fn run(start_hidden: bool) {
    if manual_open_clears_quit_marker(start_hidden) {
        let _ = fs::remove_file(quit_marker_path());
    }
    #[cfg(windows)]
    if let Ok(executable) = std::env::current_exe() {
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

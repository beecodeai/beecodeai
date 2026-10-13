#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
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

/// Windows 安装目录名前缀：%LOCALAPPDATA%/BeeCodeAI-<代号>。
const WINDOWS_INSTALL_DIR_PREFIX: &str = "BeeCodeAI-";

/// 校验部署代号：小写字母/数字/连字符，首字符为字母或数字，长度 1..=31。
fn valid_deployment_code(code: &str) -> bool {
    let bytes = code.as_bytes();
    if bytes.is_empty() || bytes.len() > 31 {
        return false;
    }
    let first = bytes[0] as char;
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|byte| matches!(*byte as char, 'a'..='z' | '0'..='9' | '-'))
}

/// 从安装目录名 BeeCodeAI-<代号> 推导部署代号；不是该形态或代号非法时返回 None。
fn deployment_from_install_dir_name(name: Option<&str>) -> Option<String> {
    let code = name?
        .strip_prefix(WINDOWS_INSTALL_DIR_PREFIX)?
        .trim()
        .to_ascii_lowercase();
    valid_deployment_code(&code).then_some(code)
}

/// 解析本部署代号：安装目录 marker 优先（目录自身身份），其次显式 BEECODEAI_ENV，最后安装目录名
/// BeeCodeAI-<代号>。marker 与目录名都能解析且不一致时明确报错，不猜；不再有编译期默认代号。
fn hosted_deployment(
    marker: Option<&str>,
    env: Option<&str>,
    install_dir_name: Option<&str>,
) -> Result<String, String> {
    fn normalize_deployment_code(value: Option<&str>) -> Result<Option<String>, String> {
        let Some(raw) = value.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(None);
        };
        let code = raw.to_ascii_lowercase();
        if valid_deployment_code(&code) {
            Ok(Some(code))
        } else {
            Err(format!(
                "非法部署代号 \"{raw}\"：仅允许小写字母/数字/连字符，首字符为字母或数字，长度 1..=31"
            ))
        }
    }
    let from_marker = normalize_deployment_code(marker)?;
    let from_env = normalize_deployment_code(env)?;
    let from_dir = deployment_from_install_dir_name(install_dir_name);
    if let (Some(marker_code), Some(dir_code)) = (&from_marker, &from_dir) {
        if marker_code != dir_code {
            return Err(format!(
                "安装目录的 deployment 标记({marker_code})与目录名({dir_code})不一致，可能是手工改名或陈旧残留；请修正后重试"
            ));
        }
    }
    from_marker.or(from_env).or(from_dir).ok_or_else(|| {
        "部署代号不可用：安装目录缺少 deployment 标记、未设置 BEECODEAI_ENV，且目录名不是 BeeCodeAI-<代号>".to_owned()
    })
}

fn deployment() -> Result<String, String> {
    let root = app_root();
    let marker = fs::read_to_string(root.join("deployment")).ok();
    let env = env::var("BEECODEAI_ENV").ok();
    let dir_name = root.file_name().and_then(|name| name.to_str());
    hosted_deployment(marker.as_deref(), env.as_deref(), dir_name)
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

#[derive(Debug, PartialEq, Eq, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeState {
    port: Option<u16>,
    instance_id: Option<String>,
    pid: Option<u32>,
    build_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Clone, Default)]
struct LocalDaemonStatus {
    healthy: bool,
    runtime_present: bool,
    configured: bool,
    server_url: Option<String>,
    computer_id: Option<u64>,
    register_state: Option<String>,
    instance_id: Option<String>,
    build_id: Option<String>,
    message: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonConfigFile {
    server_url: Option<String>,
    computer_id: Option<u64>,
}

fn parse_runtime_state(text: &str) -> Option<RuntimeState> {
    serde_json::from_str::<RuntimeState>(text).ok()
}

fn data_root_for(deployment: &str) -> Option<PathBuf> {
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(format!(".beecodeai-{deployment}")))
}

/// 配置文件的兜底读取：daemon 未运行时，仍要知道是否已配置、指向哪个 Server。
fn read_config_fallback(data_root: &std::path::Path) -> (bool, Option<String>, Option<u64>) {
    match fs::read_to_string(data_root.join("daemon-config.json")) {
        Ok(text) => match serde_json::from_str::<DaemonConfigFile>(&text) {
            Ok(config) => (true, config.server_url, config.computer_id),
            Err(_) => (false, None, None),
        },
        Err(_) => (false, None, None),
    }
}

/// 纯函数：把 loopback 状态响应映射成 UI 状态，并校验实例身份。
fn local_status_from_body(
    body: &str,
    runtime_instance: Option<&str>,
    config: (bool, Option<String>, Option<u64>),
) -> LocalDaemonStatus {
    let (configured_fallback, server_url_fallback, computer_id_fallback) = config;
    let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    let body_instance = parsed.get("instanceId").and_then(serde_json::Value::as_str);
    if let (Some(expected), Some(actual)) = (runtime_instance, body_instance) {
        if expected != actual {
            return LocalDaemonStatus {
                runtime_present: true,
                configured: configured_fallback,
                server_url: server_url_fallback,
                computer_id: computer_id_fallback,
                message: "daemon runtime state does not match the live instance".to_owned(),
                ..LocalDaemonStatus::default()
            };
        }
    }
    let health = parsed.get("status").and_then(serde_json::Value::as_str) == Some("ok");
    let control = parsed.get("computerControl");
    let configuration = control.and_then(|value| value.get("configuration"));
    let configured = configuration
        .and_then(|value| value.get("valid"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(configured_fallback);
    let server_url = configuration
        .and_then(|value| value.get("serverUrl"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .or(server_url_fallback);
    let computer_id = configuration
        .and_then(|value| value.get("computerId"))
        .and_then(serde_json::Value::as_u64)
        .or(computer_id_fallback);
    let register_state = control
        .and_then(|value| value.get("register"))
        .and_then(|value| value.get("state"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    LocalDaemonStatus {
        healthy: health,
        runtime_present: true,
        configured,
        server_url,
        computer_id,
        register_state,
        instance_id: body_instance.map(str::to_owned),
        build_id: parsed
            .get("buildId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        message: body.to_owned(),
    }
}

#[cfg(windows)]
fn windows_status_probe(port: u16) -> Result<String, String> {
    windows_host::fetch_loopback_status(port)
}
#[cfg(not(windows))]
fn windows_status_probe(_port: u16) -> Result<String, String> {
    Err("Windows host mode is only available on Windows".to_owned())
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    windows_host::process_alive(pid)
}
#[cfg(not(windows))]
fn process_alive(_pid: u32) -> bool {
    false
}

/// 纯函数：runtime 记录里 pid 若已不存在，说明是崩溃/强杀后的残留文件，不能判「运行中」。
fn runtime_pid_alive(runtime: &RuntimeState, alive: impl Fn(u32) -> bool) -> bool {
    runtime.pid.map(alive).unwrap_or(false)
}

/// 热路径：只读本地运行态文件 + loopback HTTP，不 spawn CLI / PowerShell。
fn probe_local_daemon() -> LocalDaemonStatus {
    let Some(data_root) = deployment().ok().and_then(|value| data_root_for(&value)) else {
        return LocalDaemonStatus::default();
    };
    let config = read_config_fallback(&data_root);
    let runtime = fs::read_to_string(data_root.join("daemon.runtime.json"))
        .ok()
        .and_then(|text| parse_runtime_state(&text));
    let Some(runtime) = runtime else {
        return LocalDaemonStatus {
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: "daemon runtime state is missing".to_owned(),
            ..LocalDaemonStatus::default()
        };
    };
    if !runtime_pid_alive(&runtime, process_alive) {
        return LocalDaemonStatus {
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: "daemon process is not running".to_owned(),
            ..LocalDaemonStatus::default()
        };
    }
    let Some(port) = runtime.port else {
        return LocalDaemonStatus {
            runtime_present: true,
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: "daemon runtime state has no port".to_owned(),
            ..LocalDaemonStatus::default()
        };
    };
    match windows_status_probe(port) {
        Ok(body) => local_status_from_body(&body, runtime.instance_id.as_deref(), config),
        Err(error) => LocalDaemonStatus {
            runtime_present: true,
            configured: config.0,
            server_url: config.1,
            computer_id: config.2,
            message: error,
            ..LocalDaemonStatus::default()
        },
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
    let probe = probe_local_daemon();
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

fn daemon_health_ready(status: &serde_json::Value) -> bool {
    status.get("health").and_then(serde_json::Value::as_bool) == Some(true)
}

fn wait_for_health() -> Result<(), String> {
    for _ in 0..120 {
        if probe_local_daemon().healthy {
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
    if probe_local_daemon().configured {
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
    // 自启动项可能本就不存在；reg delete 对缺失值返回非零，按 best-effort 忽略（与旧 PowerShell SilentlyContinue 一致）。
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
    if args.iter().any(|arg| arg == "--internal-status") {
        let started = Instant::now();
        let probe = probe_local_daemon();
        let probe_ms = started.elapsed().as_secs_f64() * 1000.0;
        println!(
            "{}",
            serde_json::json!({
                "health": probe.healthy,
                "runtimePresent": probe.runtime_present,
                "configured": probe.configured,
                "instanceId": probe.instance_id,
                "message": probe.message,
                "probeMs": probe_ms,
            })
        );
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

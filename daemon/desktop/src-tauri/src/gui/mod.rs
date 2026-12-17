//! 桌面窗口壳装配：`run()`、窗口与托盘、共享状态、设备名与局域网共享命令入口。
//!
//! 拆分前集中在 `gui/mod.rs`（1640 行）。拆出的子模块与来源行区间：
//! - `daemon_cli`：120–494（daemon 子命令调用与提权、自启动注册、Windows 钩子）
//! - `daemon_commands`：495–813（状态/配置/服务生命周期命令）
//! - `window`：814–1038、1089–1113、1177–1209（窗口放置、主窗口、托盘退出、内嵌网页窗口）
//! - `desktop_io`：1039–1088、1114–1133、1210–1435（保存/下载/打印导出）
//!
//! 留在本文件的：1–119（导入、模块声明、共享状态、`UiStatus`/探针/设备名）、
//! 1134–1176（局域网共享命令）、1436–1640（`run()` 与内联测试）。搬移未改行为。

use std::ffi::OsStr;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use tauri::Manager;

use crate::desktop::http::{Transport, UreqTransport};
use crate::desktop::paths::{data_root_for, deployment, quit_marker_path};
use crate::desktop::probe::{probe_local_daemon, LocalDaemonStatus};
#[cfg(windows)]
use crate::desktop::settings;

mod capture;
mod diagnostic_logs;
mod local_server;
// cli 的 sharing 子命令与 GUI 命令共用这一份实现。
pub(crate) mod sharing;
mod update;

mod daemon_cli;
mod daemon_commands;
mod desktop_io;
mod window;

// 其他子模块按 `super::<名字>` 使用这些命令与助手：在根上重新导出，保持原有 `gui::X` 模块路径不变。
pub(crate) use daemon_cli::daemon_task_state;
#[cfg(all(windows, feature = "gui"))]
pub use daemon_cli::{install_hook, uninstall_hook, update_hook};
pub(crate) use daemon_commands::stop_daemon_locked;
pub(crate) use desktop_io::{pick_save_path, validate_http_url};

#[cfg(windows)]
use daemon_cli::{ensure_daemon_seed, write_autostart_registry};
use daemon_commands::start_configured_daemon;
#[cfg(windows)]
use window::additional_browser_args;
use window::{
    clamp_window_to_work_area, handle_new_window_request, quit_daemon, show_main_window,
    MIN_INNER_HEIGHT, MIN_INNER_WIDTH,
};

static STARTUP_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LIFECYCLE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 打印窗口把「内容就绪 + 打印调度」的结果回传给 print_export_html，让前端能报错。
#[derive(Default)]
struct PrintState(Mutex<Option<std::sync::mpsc::Sender<Result<(), String>>>>);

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
pub(crate) struct UiStatus {
    configured: bool,
    server_url: Option<String>,
    computer_id: Option<u64>,
    output: String,
    register_state: Option<String>,
    startup_error: Option<String>,
    elevated: Option<bool>,
    daemon_build_id: Option<String>,
}

fn current_probe() -> LocalDaemonStatus {
    match deployment().ok().and_then(|value| data_root_for(&value)) {
        Some(data_root) => probe_local_daemon(&data_root, transport()),
        None => LocalDaemonStatus::default(),
    }
}

/// 本机主机名：Windows 用 COMPUTERNAME，Unix 用 gethostname。
///
/// 电脑在服务器上要全局唯一，主机名用来区分机器；读不到时返回空串，
/// 由 normalize_device_name 回退「本机」。
fn hostname() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMPUTERNAME").unwrap_or_default()
    }
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc != 0 {
            return String::new();
        }
        let end = buf.iter().position(|byte| *byte == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).into_owned()
    }
    #[cfg(not(any(windows, unix)))]
    {
        String::new()
    }
}

/// 主机名 -> 服务器电脑名。去掉结尾 .local；空值或「本机」回退「本机」。
fn normalize_device_name(raw: &str) -> String {
    let name = raw.trim().trim_end_matches(".local");
    if name.is_empty() || name == "本机" {
        "本机".to_owned()
    } else {
        name.to_owned()
    }
}

#[tauri::command]
fn device_name() -> String {
    normalize_device_name(&hostname())
}

static SHARING_BUSY: AtomicBool = AtomicBool::new(false);

#[tauri::command(async)]
fn local_server_sharing_status() -> Result<sharing::SharingStatus, String> {
    Ok(sharing::status())
}

#[tauri::command]
async fn local_server_sharing_enable() -> Result<sharing::SharingStatus, String> {
    if SHARING_BUSY.swap(true, Ordering::SeqCst) {
        return Err("正在切换共享状态，请稍候".to_owned());
    }
    let joined = tauri::async_runtime::spawn_blocking(sharing::enable)
        .await
        .map_err(|error| error.to_string());
    SHARING_BUSY.store(false, Ordering::SeqCst);
    joined?
}

#[tauri::command]
async fn local_server_sharing_disable() -> Result<sharing::SharingStatus, String> {
    if SHARING_BUSY.swap(true, Ordering::SeqCst) {
        return Err("正在切换共享状态，请稍候".to_owned());
    }
    let joined = tauri::async_runtime::spawn_blocking(sharing::disable)
        .await
        .map_err(|error| error.to_string());
    SHARING_BUSY.store(false, Ordering::SeqCst);
    joined?
}

#[tauri::command]
async fn local_server_sharing_start_iphlpsvc() -> Result<sharing::SharingStatus, String> {
    if SHARING_BUSY.swap(true, Ordering::SeqCst) {
        return Err("正在切换共享状态，请稍候".to_owned());
    }
    let joined = tauri::async_runtime::spawn_blocking(sharing::start_iphlpsvc)
        .await
        .map_err(|error| error.to_string());
    SHARING_BUSY.store(false, Ordering::SeqCst);
    joined?
}

pub fn run(start_hidden: bool) {
    if manual_open_clears_quit_marker(start_hidden) {
        let _ = fs::remove_file(quit_marker_path());
    }
    #[cfg(windows)]
    write_autostart_registry();
    tauri::Builder::default()
        .manage(PrintState::default())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .setup(move |app| {
            // 窗口在 Rust 侧创建（config windows 为空）。WebView2 要求共享同一 data directory
            // 的实例使用相同浏览器参数，所以 main/print 统一经 additional_browser_args()
            // 应用 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS；生产不设该 env，行为与默认一致。
            let app_name = app.package_info().name.clone();
            #[allow(unused_mut)]
            let mut window_builder =
                tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                    .title(&app_name)
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(MIN_INNER_WIDTH, MIN_INNER_HEIGHT)
                    .resizable(true)
                    .visible(!start_hidden)
                    .center();
            #[cfg(windows)]
            if let Some(extra) = additional_browser_args() {
                window_builder = window_builder.additional_browser_args(&extra);
            }
            // 新窗口请求（target=_blank / window.open / iframe 原生新窗）不在应用内开窗：
            // http(s) 交系统默认浏览器，其它协议拒绝。
            window_builder = window_builder.on_new_window(|url, _features| {
                handle_new_window_request(&url);
                tauri::webview::NewWindowResponse::Deny
            });
            // 仅 devtools/harness 构建：注入初始路由便于真机截图；
            // 生产构建该分支不编译（且生产不设该 env），绝不注入。
            #[cfg(any(debug_assertions, feature = "devtools"))]
            if let Ok(route) = std::env::var("BEECODEAI_DESKTOP_INITIAL_ROUTE") {
                if route.starts_with('/') {
                    let script = format!(
                        "window.__BEECODEAI_INITIAL_ROUTE__ = {}",
                        serde_json::to_string(&route).unwrap_or_else(|_| "\"/home\"".to_owned())
                    );
                    window_builder = window_builder.initialization_script(&script);
                }
            }
            // 仅 devtools/harness 构建：注入本地验证脚本，供 macOS 真机 GUI 驱动（生产不编译该分支）。
            #[cfg(any(debug_assertions, feature = "devtools"))]
            if let Ok(path) = std::env::var("BEECODEAI_DESKTOP_HARNESS_SCRIPT") {
                if let Ok(script) = fs::read_to_string(&path) {
                    window_builder = window_builder.initialization_script(&script);
                }
            }
            let _ = window_builder.build()?;
            if let Some(window) = app.get_webview_window("main") {
                clamp_window_to_work_area(&window, !start_hidden);
            }
            if !start_hidden {
                std::thread::spawn(|| {
                    #[cfg(windows)]
                    if let Err(error) = ensure_daemon_seed() {
                        if let Ok(mut startup) = startup_error().lock() {
                            *startup = Some(error);
                        }
                        return;
                    }
                    if let Err(error) = start_configured_daemon() {
                        if let Ok(mut startup) = startup_error().lock() {
                            *startup = Some(error);
                        }
                    }
                });
            }
            let open = tauri::menu::MenuItem::with_id(app, "open", "打开", true, None::<&str>)?;
            let quit =
                tauri::menu::MenuItem::with_id(app, "quit", "停止服务并退出", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&open, &quit])?;
            let mut tray = tauri::tray::TrayIconBuilder::new()
                .menu(&menu)
                .tooltip(&app_name);
            #[cfg(target_os = "macos")]
            {
                // 菜单栏用单色模板图；tray-icon 在 macOS 固定把图标高度设为 18pt，
                // 36px 位图正好是 2x。
                tray = tray
                    .icon(tauri::image::Image::from_bytes(include_bytes!(
                        "../../icons/tray-template.png"
                    ))?)
                    .icon_as_template(true);
            }
            #[cfg(not(target_os = "macos"))]
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, event| {
                if event.id.as_ref() == "open" {
                    show_main_window(app);
                } else if event.id.as_ref() == "quit" {
                    let _ = quit_daemon(app.clone());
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
            Ok(())
        })
        .on_window_event(|window, event| {
            // 只有主窗口的「关闭」= 最小化到托盘；link 等辅助窗口按普通窗口关闭。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            daemon_commands::status,
            device_name,
            daemon_commands::save_config,
            daemon_commands::desktop_settings,
            daemon_commands::set_keep_awake,
            daemon_commands::set_run_as_admin,
            daemon_commands::start_daemon,
            daemon_commands::stop_daemon,
            daemon_commands::uninstall_daemon,
            daemon_commands::restart_daemon,
            window::quit_daemon,
            update::update_status,
            update::update_check,
            update::update_download,
            update::update_apply,
            diagnostic_logs::read_diagnostic_logs,
            diagnostic_logs::read_diagnostic_log_preview,
            diagnostic_logs::export_diagnostic_log,
            desktop_io::save_file,
            desktop_io::download_file,
            window::open_external,
            desktop_io::print_export_html,
            desktop_io::print_ready,
            capture::capture_webview,
            local_server::local_server_status,
            local_server::local_server_install,
            local_server::local_server_stop,
            local_server::local_server_start,
            local_server_sharing_status,
            local_server_sharing_enable,
            local_server_sharing_disable,
            local_server_sharing_start_iphlpsvc
        ])
        .build(tauri::generate_context!())
        .expect("error while building BeeCodeAI desktop")
        .run(|_app_handle, _event| {
            // 关闭窗口只是 hide；点 Dock 图标时 macOS 发 Reopen，把它拉回前台。
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                show_main_window(_app_handle);
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn device_name_normalizes_hostname() {
        assert_eq!(
            super::normalize_device_name(" MacBook-Pro.local "),
            "MacBook-Pro"
        );
        assert_eq!(
            super::normalize_device_name("DESKTOP-8F3K2L"),
            "DESKTOP-8F3K2L"
        );
        assert_eq!(super::normalize_device_name(""), "本机");
        assert_eq!(super::normalize_device_name("  "), "本机");
        assert_eq!(super::normalize_device_name("本机"), "本机");
    }
}

//! 窗口：首启放置与最小尺寸、主窗口显示、托盘退出、内嵌网页窗口。
//!
//! 来源：拆分前的 `gui/mod.rs` 第 814–1038、1089–1113、1177–1209 行，逐行搬移，未改行为。

use std::sync::atomic::{AtomicBool, Ordering};

use crate::desktop::paths::quit_marker_path;
use crate::platform::hidden_command;
use tauri::Manager;

use super::daemon_cli::run_daemon_lifecycle;

use super::*;

/// 主窗口最小内尺寸（逻辑像素）。宽 1024 保证 webapp 命中 lg 断点的桌面三列布局。
pub(crate) const MIN_INNER_WIDTH: f64 = 1024.0;
pub(crate) const MIN_INNER_HEIGHT: f64 = 640.0;
const DEFAULT_WIDTH: f64 = 1280.0;
const DEFAULT_HEIGHT: f64 = 800.0;

/// 窗口外框相对内区的保守开销（逻辑像素，标题栏 + 边框）。
/// Windows 100% 实测 16×39（AdjustWindowRect），per-monitor DPI 下逻辑值不变；高度取 48 留余量，
/// 覆盖 Linux/macOS 的 WM 装饰。用它替代运行期测量 frame：tao Linux 的 outer_size 在 setup 时
/// 是 configure 缓存，可能为 0/stale，0 不能当「没有边框」。
const FRAME_WIDTH_BUDGET: f64 = 16.0;
const FRAME_HEIGHT_BUDGET: f64 = 48.0;

/// --autostart 起隐藏窗口时暂存「首次显示要最大化」：maximize() 会 ShowWindow(SW_MAXIMIZE)
/// 把窗口弹出来，破坏「自启只进托盘」。
static AUTO_MAXIMIZE_PENDING: AtomicBool = AtomicBool::new(false);

/// 由工作区（逻辑像素）推导出的窗口放置方案；纯函数，边界可单测。
#[derive(Debug, PartialEq, Clone)]
struct WindowPlacement {
    min_width: f64,
    min_height: f64,
    /// 仅当需要收敛 min 时才 set_min_size。
    relax_min: bool,
    width: f64,
    height: f64,
    x: f64,
    y: f64,
    /// 立即最大化。
    maximize: bool,
    /// 隐藏启动时挂起，首次显示再最大化。
    maximize_pending: bool,
}

/// 默认 1280×800 按显示器工作区 clamp。三个分支：
/// - `work_width < 1024`：收敛 min 到 `work_width - 16`，正常放置；
/// - `1024 <= work_width < 1040`：装不下 `1024 + 16`，最大化（隐藏启动则挂起哨兵）；
/// - `work_width >= 1040`：min 保持 1024，正常放置 `width = min(1280, work_width - 16)`。
fn compute_placement(
    work_x: f64,
    work_y: f64,
    work_width: f64,
    work_height: f64,
    allow_maximize: bool,
) -> WindowPlacement {
    let max_inner_width = (work_width - FRAME_WIDTH_BUDGET).max(1.0);
    let max_inner_height = (work_height - FRAME_HEIGHT_BUDGET).max(1.0);

    // 工作区装不下 min：把 min 收敛下来，否则 WM 会把 set_size 顶回 min，窗口反而超出工作区。
    // min 是下界：宽度只有工作区物理宽 <1024 时才收敛（否则会放掉 lg 断点）；高度收敛不影响断点。
    let min_width = if work_width >= MIN_INNER_WIDTH {
        MIN_INNER_WIDTH
    } else {
        max_inner_width
    };
    let min_height = MIN_INNER_HEIGHT.min(max_inner_height);
    let relax_min = min_width < MIN_INNER_WIDTH || min_height < MIN_INNER_HEIGHT;

    // 工作区物理宽 >= 1024、但减去边框后装不下 1024：正常放置必然裁边框，直接最大化。
    // 先设好还原用的 size/position（否则「还原」会回到创建时按 1280×800 算的屏外位置）。
    if work_width >= MIN_INNER_WIDTH && max_inner_width < MIN_INNER_WIDTH {
        let restore_height = DEFAULT_HEIGHT.min(max_inner_height);
        return WindowPlacement {
            min_width,
            min_height,
            relax_min,
            width: MIN_INNER_WIDTH,
            height: restore_height,
            x: work_x + (work_width - (MIN_INNER_WIDTH + FRAME_WIDTH_BUDGET)) / 2.0,
            y: work_y + (work_height - (restore_height + FRAME_HEIGHT_BUDGET)) / 2.0,
            maximize: allow_maximize,
            maximize_pending: !allow_maximize,
        };
    }

    let width = DEFAULT_WIDTH.min(max_inner_width);
    let height = DEFAULT_HEIGHT.min(max_inner_height);
    WindowPlacement {
        min_width,
        min_height,
        relax_min,
        width,
        height,
        // 显式定位，不用 center()：tao Linux 的 outer_size 是 configure 缓存，set_size 后可能读到旧值。
        x: work_x + (work_width - (width + FRAME_WIDTH_BUDGET)) / 2.0,
        y: work_y + (work_height - (height + FRAME_HEIGHT_BUDGET)) / 2.0,
        maximize: false,
        maximize_pending: false,
    }
}

/// 把 `compute_placement` 作用到窗口。只在 Rust 侧设置，不走 @tauri-apps/api/window（零权限 ACL 下会被拒）。
pub(crate) fn clamp_window_to_work_area(window: &tauri::WebviewWindow, allow_maximize: bool) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    if scale <= 0.0 {
        return;
    }
    let placement = compute_placement(
        f64::from(work.position.x) / scale,
        f64::from(work.position.y) / scale,
        f64::from(work.size.width) / scale,
        f64::from(work.size.height) / scale,
        allow_maximize,
    );
    if placement.relax_min {
        let _ = window.set_min_size(Some(tauri::LogicalSize::new(
            placement.min_width,
            placement.min_height,
        )));
    }
    let _ = window.set_size(tauri::LogicalSize::new(placement.width, placement.height));
    let _ = window.set_position(tauri::LogicalPosition::new(placement.x, placement.y));
    if placement.maximize {
        let _ = window.maximize();
    } else if placement.maximize_pending {
        AUTO_MAXIMIZE_PENDING.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod placement_tests {
    use super::*;

    fn p(work_width: f64, work_height: f64, allow_maximize: bool) -> WindowPlacement {
        compute_placement(0.0, 0.0, work_width, work_height, allow_maximize)
    }

    #[test]
    fn converges_min_below_1024() {
        let pl = p(911.0, 480.0, true);
        assert_eq!(pl.min_width, 895.0);
        assert_eq!(pl.min_height, 432.0);
        assert!(pl.relax_min);
        assert_eq!((pl.width, pl.height), (895.0, 432.0));
        assert!(!pl.maximize && !pl.maximize_pending);
    }

    #[test]
    fn maximizes_in_1024_to_1039_band() {
        for work_width in [1024.0, 1030.0, 1039.0] {
            let pl = p(work_width, 768.0, true);
            assert_eq!(pl.min_width, 1024.0, "w={work_width}");
            assert!(!pl.relax_min, "w={work_width}");
            assert_eq!(pl.width, 1024.0, "w={work_width}");
            assert_eq!(pl.height, 720.0, "w={work_width}");
            assert!(pl.maximize, "w={work_width}");
            assert!(!pl.maximize_pending, "w={work_width}");
            // restore 水平居中：-(1024 + 16 - work_width) / 2
            assert_eq!(pl.x, (work_width - 1040.0) / 2.0, "w={work_width}");
        }
    }

    #[test]
    fn maximize_pending_when_hidden_in_band() {
        let pl = p(1024.0, 768.0, false);
        assert!(pl.maximize_pending);
        assert!(!pl.maximize);
    }

    #[test]
    fn normal_placement_at_or_above_1040() {
        let boundary = p(1040.0, 768.0, true);
        assert_eq!(boundary.min_width, 1024.0);
        assert!(!boundary.relax_min);
        assert_eq!((boundary.width, boundary.height), (1024.0, 720.0));
        assert!(!boundary.maximize && !boundary.maximize_pending);

        let wide = p(1280.0, 1024.0, true);
        assert_eq!((wide.width, wide.height), (1264.0, 800.0));
        assert!(!wide.maximize);
    }

    #[test]
    fn height_converges_on_short_work_area() {
        let pl = p(1093.0, 614.0, true);
        assert_eq!(pl.min_height, 566.0);
        assert!(pl.relax_min);
        assert_eq!(pl.height, 566.0);
        assert_eq!(pl.width, 1077.0);
    }
}

pub(crate) fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        // --autostart 起隐藏窗口时 clamp 没做最大化；首次真正显示时补上。
        if AUTO_MAXIMIZE_PENDING.swap(false, Ordering::SeqCst) {
            let _ = window.maximize();
        }
    }
}

#[tauri::command(async)]
pub(crate) fn quit_daemon(app: tauri::AppHandle) -> Result<(), String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    fs::write(quit_marker_path(), b"quit\n").map_err(|error| error.to_string())?;
    run_daemon_lifecycle(&["daemon", "stop"], "停止")?;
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

/// Windows WebView2 要求共享同一 data directory 的实例使用完全相同的浏览器参数。
/// 主窗口与 print 窗口必须应用同一份 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS，否则后建窗口
/// 的 WebView2 环境创建会失败；而 Tauri 的建窗错误不会回传给命令调用方（build 先返回 Ok），
/// 表现为「窗口静默不出现」或「print 一直等 print_ready」。非 Windows 不定义也不调用。
///
/// 桌面默认不追加 `--allow-running-insecure-content`。依据（2026-10，任务 44210）：
/// - Chromium 只对 https 源做 mixed content 检查（Blink SchemeRegistry::
///   ShouldTreatURLSchemeAsRestrictingMixedContent 只认 "https"，scheme_registry.cc:159-163）。
///   当前桌面源是 http://tauri.localhost，不在检查范围，故本参数对主窗口无作用
///   （既不修复内网 http 直连，也不改变安全面）。
/// - Windows WebView2 155 实测：私网 LAN 192.168.x 与 Tailscale 100.x 的 http Server 可直连
///   并进入登录页，未加本参数。
/// - Linux WebKitGTK 2.52 实测同样可直连私网 http（daemon/desktop/tests/gui/run.mjs 到达登录/业务态），
///   无需对应开关。
/// - main/print 共用同一 WebView2 环境：print 窗口沿用同一份参数。
/// 若桌面源改为 https、或注册为 restricting-mixed-content 的 scheme，再评估本函数。
#[cfg(windows)]
pub(crate) fn additional_browser_args() -> Option<String> {
    std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// 新窗口请求是否交系统默认浏览器：只放行 http(s)，其它协议拒绝。
pub(crate) fn should_open_new_window_in_browser(url: &tauri::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

/// 主窗口 on_new_window 处理：http(s) 交系统默认浏览器，失败记录日志；调用方总是拒绝应用内新窗。
pub(crate) fn handle_new_window_request(url: &tauri::Url) {
    if !should_open_new_window_in_browser(url) {
        return;
    }
    if let Err(error) = open::that_detached(url.as_str()) {
        eprintln!("[desktop] open new window in browser failed: {error}");
    }
}

#[tauri::command(async)]
pub(crate) fn open_external(url: String) -> Result<(), String> {
    validate_http_url(&url)?;
    open::that_detached(&url).map_err(|error| format!("打开失败：{error}"))
}

#[cfg(test)]
mod new_window_tests {
    use super::*;

    fn url(raw: &str) -> tauri::Url {
        raw.parse().expect("valid url")
    }

    #[test]
    fn only_http_and_https_open_in_browser() {
        assert!(should_open_new_window_in_browser(&url(
            "https://example.com/a"
        )));
        assert!(should_open_new_window_in_browser(&url(
            "http://example.com/a"
        )));
        assert!(!should_open_new_window_in_browser(&url("mailto:a@b.com")));
        assert!(!should_open_new_window_in_browser(&url("tel:10086")));
        assert!(!should_open_new_window_in_browser(&url(
            "tauri://localhost/"
        )));
        assert!(!should_open_new_window_in_browser(&url("file:///tmp/a")));
        assert!(!should_open_new_window_in_browser(&url(
            "javascript:alert(1)"
        )));
    }
}

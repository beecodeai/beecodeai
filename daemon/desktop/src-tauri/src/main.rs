#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::sync::Arc;
use std::time::Instant;

mod cli;
mod desktop;
#[cfg(feature = "gui")]
mod gui;
// 局域网共享的纯逻辑：gui 用它，测试也要能在 Linux 上跑（「两部署互相误判」真机造不出来）。
#[cfg(any(feature = "gui", test))]
mod lan_sharing;
mod platform;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows_desktop;

fn run_status() {
    let started = Instant::now();
    let probe = desktop::paths::deployment()
        .ok()
        .and_then(|deployment| desktop::paths::data_root_for(&deployment))
        .map(|data_root| {
            desktop::probe::probe_local_daemon(&data_root, Arc::new(desktop::http::UreqTransport))
        })
        .unwrap_or_default();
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
}

fn main() {
    let raw: Vec<String> = env::args().collect();

    // Velopack 必须最先运行：处理 --veloapp-install/--veloapp-updated/--veloapp-uninstall 等 hook 并可能 exit。
    // auto-apply 显式关闭（A5：桌面不做自动升级；supervise-daemon 也不会自动应用已下载更新）。
    #[cfg(all(windows, feature = "gui"))]
    velopack::VelopackApp::build()
        .set_auto_apply_on_startup(false)
        .on_after_install_fast_callback(|_version| gui::install_hook())
        .on_after_update_fast_callback(|_version| gui::update_hook())
        .on_before_uninstall_fast_callback(|_version| gui::uninstall_hook())
        .run();

    let cli = cli::parse_args();
    // --deployment 覆盖要在任何读取部署代号的逻辑之前生效。
    if let Some(code) = cli.deployment.as_deref() {
        desktop::paths::set_deployment_override(code);
    }

    match cli.command {
        Some(cli::Command::Version) => println!("{}", desktop::BUILD_ID),
        Some(cli::Command::Status) => run_status(),
        Some(cli::Command::Sharing {
            result_file,
            action,
        }) => cli::run_sharing(action, result_file, &raw),
        Some(cli::Command::Tick { data_root }) => run_tick(&data_root),
        Some(cli::Command::SuperviseDaemon) => run_supervise_daemon(),
        Some(cli::Command::HoldWorker { argv }) => run_hold_worker(&argv),
        None => run_gui(cli.autostart),
    }
}

fn run_gui(autostart: bool) {
    #[cfg(feature = "gui")]
    gui::run(autostart);
    #[cfg(not(feature = "gui"))]
    {
        let _ = autostart;
        eprintln!("beecodeai-desktop was built without the 'gui' feature");
        std::process::exit(2);
    }
}

/// 运行模式与平台不匹配时的统一失败：结构化错误 + 非零退出，不降级。
#[cfg(not(windows))]
fn fail_mode(mode: &str, message: &str) -> ! {
    let error = desktop::RunError::new(mode, message);
    eprintln!(
        "{}",
        serde_json::to_string(&error).unwrap_or_else(|_| error.message.clone())
    );
    std::process::exit(1);
}

#[cfg(windows)]
fn fail_mode(mode: &str, message: &str) -> ! {
    eprintln!("BeeCodeAI desktop ({mode}) failed: {message}");
    std::process::exit(1);
}

#[cfg(not(windows))]
fn run_tick(data_root: &std::path::Path) {
    if let Err(error) = desktop::run_tick(Some(data_root)) {
        eprintln!(
            "{}",
            serde_json::to_string(&error).unwrap_or_else(|_| error.message.clone())
        );
        std::process::exit(1);
    }
}

#[cfg(windows)]
fn run_tick(_data_root: &std::path::Path) -> ! {
    fail_mode(
        "tick",
        "tick 仅 Linux/macOS 支持；Windows 由计划任务拉起 supervise-daemon 持有守护进程",
    )
}

#[cfg(windows)]
fn run_supervise_daemon() {
    if let Err(error) = windows_desktop::run_supervise_daemon() {
        fail_mode("supervise-daemon", &error);
    }
}

#[cfg(not(windows))]
fn run_supervise_daemon() -> ! {
    fail_mode(
        "supervise-daemon",
        "supervise-daemon 仅 Windows 支持；Linux/macOS 的守护进程由 systemd/launchd 管理",
    )
}

#[cfg(windows)]
fn run_hold_worker(argv: &[String]) {
    if let Err(error) = windows_desktop::run_hold_worker(argv) {
        fail_mode("hold-worker", &error);
    }
}

#[cfg(not(windows))]
fn run_hold_worker(_argv: &[String]) -> ! {
    fail_mode(
        "hold-worker",
        "hold-worker 仅 Windows 支持；Linux/macOS 的 worker 由守护进程直接拉起",
    )
}

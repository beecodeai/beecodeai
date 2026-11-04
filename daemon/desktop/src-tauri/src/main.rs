#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::sync::Arc;
use std::time::Instant;

mod cli;
#[cfg(feature = "gui")]
mod gui;
mod host;
// 局域网共享的纯逻辑：gui 用它，测试也要能在 Linux 上跑（「两部署互相误判」真机造不出来）。
#[cfg(any(feature = "gui", test))]
mod lan_sharing;
mod platform;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows_host;

fn run_internal_status() {
    let started = Instant::now();
    let probe = host::paths::deployment()
        .ok()
        .and_then(|deployment| host::paths::data_root_for(&deployment))
        .map(|data_root| {
            host::probe::probe_local_daemon(&data_root, Arc::new(host::http::UreqTransport))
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
    // auto-apply 显式关闭（A5：桌面不做自动升级；--daemon-host 也不会自动应用已下载更新）。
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
        host::paths::set_deployment_override(code);
    }

    if cli.version || cli.build_id {
        println!("{}", host::BUILD_ID);
        return;
    }
    if cli.internal_status {
        run_internal_status();
        return;
    }
    if let Some(cli::Command::Sharing {
        result_file,
        action,
    }) = &cli.command
    {
        cli::run_sharing(*action, result_file.clone(), &raw);
    }

    match cli.host_mode() {
        cli::HostMode::Gui => run_gui(cli.autostart),
        cli::HostMode::Daemon => run_daemon(cli.data_root()),
        cli::HostMode::Worker(args) => run_worker(&args),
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

#[cfg(windows)]
fn run_daemon(_data_root: Option<&std::path::Path>) {
    if let Err(error) = windows_host::run_daemon_host() {
        eprintln!("BeeCodeAI native host failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn run_daemon(data_root: Option<&std::path::Path>) {
    if let Err(error) = host::run_daemon_host(data_root) {
        eprintln!(
            "{}",
            serde_json::to_string(&error).unwrap_or_else(|_| error.message.clone())
        );
        std::process::exit(1);
    }
}

#[cfg(windows)]
fn run_worker(args: &[String]) {
    if let Err(error) = windows_host::run_worker_host(args) {
        eprintln!("BeeCodeAI native host failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn run_worker(_args: &[String]) {
    let error = host::RunError::new(
        "OperationFailed",
        "Windows host mode is only available on Windows",
    );
    eprintln!(
        "{}",
        serde_json::to_string(&error).unwrap_or_else(|_| error.message.clone())
    );
    std::process::exit(1);
}

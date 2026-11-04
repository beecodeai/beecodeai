#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::sync::Arc;
use std::time::Instant;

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

#[derive(Debug, PartialEq, Eq)]
pub enum HostMode {
    Gui,
    Daemon,
    Worker(Vec<String>),
}

pub fn parse_host_mode(args: &[&str]) -> HostMode {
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

/// 解析 --deployment <code> / --deployment=<code>（仅 dev/test 覆盖编译期身份）。
fn parse_deployment_arg(args: &[String]) -> Option<String> {
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if let Some(value) = arg.strip_prefix("--deployment=") {
            if !value.trim().is_empty() {
                return Some(value.trim().to_owned());
            }
        }
        if arg == "--deployment" {
            if let Some(value) = args.get(index + 1) {
                if !value.starts_with("--") && !value.trim().is_empty() {
                    return Some(value.trim().to_owned());
                }
            }
        }
        index += 1;
    }
    None
}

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
    let args: Vec<String> = env::args().collect();

    // Velopack 必须最先运行：处理 --veloapp-install/--veloapp-updated/--veloapp-uninstall 等 hook 并可能 exit。
    // auto-apply 显式关闭（A5：桌面不做自动升级；--daemon-host 也不会自动应用已下载更新）。
    #[cfg(all(windows, feature = "gui"))]
    velopack::VelopackApp::build()
        .set_auto_apply_on_startup(false)
        .on_after_install_fast_callback(|_version| gui::install_hook())
        .on_after_update_fast_callback(|_version| gui::update_hook())
        .on_before_uninstall_fast_callback(|_version| gui::uninstall_hook())
        .run();

    if let Some(code) = parse_deployment_arg(&args) {
        host::paths::set_deployment_override(&code);
    }

    if args
        .iter()
        .any(|arg| arg == "--version" || arg == "--build-id")
    {
        println!("{}", host::BUILD_ID);
        return;
    }
    if args.iter().any(|arg| arg == "--internal-status") {
        run_internal_status();
        return;
    }
    // 提权助手：--sharing-* 只执行命令、写结果文件，不启动窗口。
    if args.iter().any(|arg| arg.starts_with("--sharing-")) {
        #[cfg(feature = "gui")]
        gui::run_sharing_helper(&args);
        #[cfg(not(feature = "gui"))]
        eprintln!("beecodeai-desktop was built without the 'gui' feature");
        return;
    }

    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match parse_host_mode(&refs) {
        HostMode::Gui => run_gui(&args),
        HostMode::Daemon | HostMode::Worker(_) => run_host(&args),
    }
}

fn run_gui(args: &[String]) {
    #[cfg(feature = "gui")]
    gui::run(args.iter().any(|arg| arg == "--autostart"));
    #[cfg(not(feature = "gui"))]
    {
        let _ = args;
        eprintln!("beecodeai-desktop was built without the 'gui' feature");
        std::process::exit(2);
    }
}

#[cfg(windows)]
fn run_host(args: &[String]) {
    if let Err(error) = windows_host::run(args) {
        eprintln!("BeeCodeAI native host failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn run_host(args: &[String]) {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match parse_host_mode(&refs) {
        HostMode::Daemon => host::run_daemon_host(args),
        HostMode::Worker(_) => Err(host::RunError::new(
            "OperationFailed",
            "Windows host mode is only available on Windows",
        )),
        HostMode::Gui => unreachable!(),
    };
    if let Err(error) = result {
        eprintln!(
            "{}",
            serde_json::to_string(&error).unwrap_or_else(|_| error.message.clone())
        );
        std::process::exit(1);
    }
}

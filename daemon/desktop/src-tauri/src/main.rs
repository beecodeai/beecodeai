#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::sync::Arc;
use std::time::Instant;

#[cfg(feature = "gui")]
mod gui;
mod host;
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

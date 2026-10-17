// Windows 仍走 windows_host（T7 才去重）；本模块的 Linux 全流程仅在 linux 编译。
#![cfg_attr(windows, allow(dead_code))]

pub mod connection;
pub mod http;
pub mod paths;
pub mod probe;
pub mod sync;

#[cfg(target_os = "linux")]
pub mod fsops;
#[cfg(target_os = "linux")]
pub mod heal;
#[cfg(target_os = "linux")]
pub mod service;
#[cfg(target_os = "linux")]
pub mod tick;
#[cfg(target_os = "linux")]
pub mod upgrade;

use std::path::PathBuf;
use std::sync::Arc;

use beecodeai_host_protocol::{HostSyncRequest, SyncOutcome, SyncStatus};
use serde::Serialize;

use connection::HostPaths;
use http::{Transport, UreqTransport};

/// host 自身构建号；仅作诊断，不代表已装版本。
pub const BUILD_ID: &str = match option_env!("BEECODEAI_BUILD_ID") {
    Some(value) => value,
    None => "开发构建",
};

#[derive(Debug, Clone, Serialize)]
pub struct RunError {
    pub code: String,
    pub message: String,
}

impl RunError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallTarget {
    pub build_id: String,
    pub path: String,
    pub url: String,
    pub sha256: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRunReport {
    pub ok: bool,
    pub deployment: String,
    pub data_root: String,
    pub build_id: String,
    pub config_path: Option<String>,
    pub config_source: Option<String>,
    pub config_healed: bool,
    pub server_url: Option<String>,
    pub computer_id: Option<u64>,
    pub installed_build_id: Option<String>,
    pub installed_reason: String,
    pub action: String,
    pub target: Option<InstallTarget>,
    pub attempts: u32,
    pub error: Option<RunError>,
    pub recovery: Option<serde_json::Value>,
    pub upgrade: Option<serde_json::Value>,
    pub request_body: Option<String>,
    pub log: Vec<String>,
}

fn empty_host_run_report(paths: &HostPaths) -> HostRunReport {
    HostRunReport {
        ok: false,
        deployment: paths.deployment.clone(),
        data_root: paths.data_root.display().to_string(),
        build_id: BUILD_ID.to_owned(),
        config_path: None,
        config_source: None,
        config_healed: false,
        server_url: None,
        computer_id: None,
        installed_build_id: None,
        installed_reason: "not probed".to_owned(),
        action: "error".to_owned(),
        target: None,
        attempts: 0,
        error: None,
        recovery: None,
        upgrade: None,
        request_body: None,
        log: Vec::new(),
    }
}

/// 由 Windows host / 单测使用；headless 构建下未被引用。
#[allow(dead_code)]
pub fn child_exit_result(code: u32) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("owned child exited with code {code}"))
    }
}

/// 由 Windows host / 单测使用；headless 构建下未被引用。
#[allow(dead_code)]
pub fn should_restart_daemon_host(worker_host: bool, exit_code: u32, quit_requested: bool) -> bool {
    !worker_host && exit_code != 0 && !quit_requested
}

fn parse_data_root(args: &[String]) -> Result<PathBuf, RunError> {
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if let Some(value) = arg.strip_prefix("--data-root=") {
            if !value.is_empty() {
                return Ok(PathBuf::from(value));
            }
        }
        if arg == "--data-root" {
            if let Some(value) = args.get(index + 1) {
                return Ok(PathBuf::from(value));
            }
        }
        index += 1;
    }
    Err(RunError::new(
        "InvalidParams",
        "--data-root <path> is required",
    ))
}

/// 二次上报只记日志、不覆盖本次结论（对齐 TS reportHostSync）。
#[cfg(target_os = "linux")]
fn report_host_sync(
    transport: &dyn Transport,
    connection: &beecodeai_host_protocol::HostConnection,
    installed_build_id: Option<String>,
    status: SyncStatus,
    last_error: Option<String>,
    log: &mut Vec<String>,
) {
    let request = HostSyncRequest::new(installed_build_id, status, last_error);
    let attempt = sync::post_host_sync(transport, connection, request);
    if let Err(error) = attempt.outcome {
        log.push(format!(
            "hostSync report failed: {}: {}",
            error.code, error.message
        ));
    }
}

/// Linux host 全流程（提案 §4.3）：root-tick → 连接 → 账号/upgrader → 自愈 → recover →
/// 探针 → hostSync → 领取 plan 并 apply → 二次上报。预期失败收敛为 ok:false 报告。
#[cfg(target_os = "linux")]
pub fn run_once(paths: &HostPaths, transport: Arc<dyn Transport>) -> HostRunReport {
    let mut report = empty_host_run_report(paths);

    // root-tick 失败不阻断本 run。
    match tick::run_root_tick(&paths.data_root) {
        Ok(()) => report.log.push("root-tick completed".to_owned()),
        Err(error) => report
            .log
            .push(format!("root-tick failed: {}", error.message)),
    }

    let resolved = match connection::resolve_connection(paths) {
        Ok(resolved) => resolved,
        Err(error) => {
            report.log.push(format!(
                "host run failed: {}: {}",
                error.code, error.message
            ));
            report.error = Some(error);
            return report;
        }
    };
    report.config_path = Some(resolved.config_path.display().to_string());
    report.config_source = Some(resolved.source.to_owned());
    report.server_url = Some(resolved.connection.server_url.clone());
    report.computer_id = Some(resolved.connection.computer_id);

    let account = match heal::resolve_account(&paths.data_root) {
        Ok(account) => Some(account),
        Err(error) => {
            report
                .log
                .push(format!("host upgrade unavailable: {}", error.message));
            None
        }
    };
    let upgrader = account.as_ref().map(|account| {
        let platform: Arc<dyn upgrade::UpgradePlatform> =
            Arc::new(upgrade::LinuxPlatform::new(account.clone()));
        upgrade::HostUpgrader::new(
            paths.data_root.clone(),
            paths.daemon_binary_path.clone(),
            paths.deployment.clone(),
            account.clone(),
            transport.clone(),
            platform,
        )
    });

    match heal::heal_user_config(paths, &resolved, account.as_ref()) {
        Ok(result) => {
            report.config_healed = result.healed;
            if result.healed {
                report.log.push(format!("user config: {}", result.reason));
            }
        }
        Err(error) => {
            report
                .log
                .push(format!("config heal failed: {}", error.message));
            report.error = Some(RunError::new("ConfigHealFailed", error.message));
            return report;
        }
    }

    if let Some(upgrader) = &upgrader {
        let recovery = upgrader.recover();
        report.recovery = serde_json::to_value(&recovery).ok();
        if recovery.rolled_back {
            let message = recovery
                .health
                .as_ref()
                .map(|health| health.reason.clone())
                .or_else(|| recovery.error.as_ref().map(|error| error.message.clone()))
                .unwrap_or_else(|| "previous upgrade did not become healthy".to_owned());
            report.action = "error".to_owned();
            report.error = Some(RunError::new("StartupRecoveryRolledBack", message.clone()));
            report_host_sync(
                transport.as_ref(),
                &resolved.connection,
                None,
                SyncStatus::Failed,
                Some(message),
                &mut report.log,
            );
            report
                .log
                .push("startup recovery rolled back an uncommitted upgrade".to_owned());
            return report;
        }
        if let Some(error) = &recovery.error {
            report.action = "error".to_owned();
            report.error = Some(error.clone());
            return report;
        }
    }

    let (installed, reason) = probe::probe_installed_build_id(&paths.data_root, transport.as_ref());
    report.installed_build_id = installed.clone();
    report.installed_reason = reason;

    let request = HostSyncRequest::new(installed, SyncStatus::Ok, None);
    let attempt = sync::post_host_sync(transport.as_ref(), &resolved.connection, request);
    report.request_body = Some(attempt.body);
    report.attempts = attempt.attempts;

    match attempt.outcome {
        Ok(SyncOutcome::None) => {
            report.ok = true;
            report.action = "none".to_owned();
            report.log.push(format!(
                "hostSync action=none installedBuildId={} ({})",
                report.installed_build_id.as_deref().unwrap_or("none"),
                report.installed_reason
            ));
            report
        }
        Ok(SyncOutcome::Install(plan)) => {
            report.action = "install".to_owned();
            report.log.push(format!(
                "hostSync action=install buildId={} url={} sha256={}",
                plan.build_id, plan.url, plan.sha256
            ));
            report.target = Some(InstallTarget {
                build_id: plan.build_id.clone(),
                path: plan.path.clone(),
                url: plan.url.clone(),
                sha256: plan.sha256.clone(),
            });
            let Some(upgrader) = &upgrader else {
                report.action = "error".to_owned();
                report.error = Some(RunError::new(
                    "HostUpgradeUnavailable",
                    "host upgrade dependencies are unavailable on this machine",
                ));
                return report;
            };
            let outcome = upgrader.apply(&plan);
            report.upgrade = serde_json::to_value(&outcome).ok();
            if outcome.ok {
                report.ok = true;
                report_host_sync(
                    transport.as_ref(),
                    &resolved.connection,
                    Some(plan.build_id.clone()),
                    SyncStatus::Ok,
                    None,
                    &mut report.log,
                );
                return report;
            }
            let (after, _) = probe::probe_installed_build_id(&paths.data_root, transport.as_ref());
            report.installed_build_id = after.clone();
            report.ok = false;
            let code = outcome
                .code
                .clone()
                .unwrap_or_else(|| "UpgradeFailed".to_owned());
            let message = outcome.message.clone().unwrap_or_default();
            report.error = Some(RunError::new(&code, message.clone()));
            report_host_sync(
                transport.as_ref(),
                &resolved.connection,
                after,
                SyncStatus::Failed,
                Some(message),
                &mut report.log,
            );
            report
        }
        Err(error) => {
            report.action = "error".to_owned();
            report.log.push(format!(
                "hostSync failed: {}: {} (attempts={})",
                error.code, error.message, report.attempts
            ));
            report.error = Some(error);
            report
        }
    }
}

/// 非 Linux（macOS）保持 T1 sync-only：连接事实 → installed 探针 → hostSync 上报。
#[cfg(not(target_os = "linux"))]
pub fn run_once(paths: &HostPaths, transport: Arc<dyn Transport>) -> HostRunReport {
    let mut report = empty_host_run_report(paths);
    let resolved = match connection::resolve_connection(paths) {
        Ok(resolved) => resolved,
        Err(error) => {
            report.log.push(format!(
                "host run failed: {}: {}",
                error.code, error.message
            ));
            report.error = Some(error);
            return report;
        }
    };
    report.config_path = Some(resolved.config_path.display().to_string());
    report.config_source = Some(resolved.source.to_owned());
    report.server_url = Some(resolved.connection.server_url.clone());
    report.computer_id = Some(resolved.connection.computer_id);
    let (installed, reason) = probe::probe_installed_build_id(&paths.data_root, transport.as_ref());
    report.installed_build_id = installed.clone();
    report.installed_reason = reason;
    let request = HostSyncRequest::new(installed, SyncStatus::Ok, None);
    let attempt = sync::post_host_sync(transport.as_ref(), &resolved.connection, request);
    report.request_body = Some(attempt.body);
    report.attempts = attempt.attempts;
    match attempt.outcome {
        Ok(SyncOutcome::None) => {
            report.ok = true;
            report.action = "none".to_owned();
            report.log.push(format!(
                "hostSync action=none installedBuildId={} ({})",
                report.installed_build_id.as_deref().unwrap_or("none"),
                report.installed_reason
            ));
        }
        Ok(SyncOutcome::Install(plan)) => {
            report.ok = true;
            report.action = "install".to_owned();
            report.log.push(format!(
                "hostSync action=install buildId={} (sync-only: recorded target, upgrade not implemented)",
                plan.build_id
            ));
            report.target = Some(InstallTarget {
                build_id: plan.build_id,
                path: plan.path,
                url: plan.url,
                sha256: plan.sha256,
            });
        }
        Err(error) => {
            report.action = "error".to_owned();
            report.log.push(format!(
                "hostSync failed: {}: {} (attempts={})",
                error.code, error.message, report.attempts
            ));
            report.error = Some(error);
        }
    }
    report
}

/// Linux/macOS CLI：--daemon-host --data-root <dir> [--once]，缺省一次即退。
pub fn run_daemon_host(args: &[String]) -> Result<(), RunError> {
    let data_root = parse_data_root(args)?;
    let paths = connection::resolve_host_paths(&data_root)?;
    let transport: Arc<dyn Transport> = Arc::new(UreqTransport);
    let report = run_once(&paths, transport);
    println!(
        "{}",
        serde_json::to_string(&report).unwrap_or_else(|_| "{}".to_owned())
    );
    for line in &report.log {
        eprintln!("{line}");
    }
    if report.ok {
        Ok(())
    } else {
        Err(report
            .error
            .unwrap_or_else(|| RunError::new("OperationFailed", "host run failed")))
    }
}

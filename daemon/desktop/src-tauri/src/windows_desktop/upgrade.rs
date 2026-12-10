// daemon 升级事务：替换二进制、健康门、失败回滚、启动自愈。

use crate::desktop::paths::app_root;
use beecodeai_desktop_protocol::{
    decide_package_daemon_refresh, decide_recovery, same_task_definition, DesktopConnection,
    InspectResult, PackageDaemonDecision, SyncStatus, TaskDefinition, HEALTH_STABLE_MS,
    HEALTH_TIMEOUT_MS,
};
use std::fs;
use std::path::Path;

use super::candidate::{
    inspect_candidate, package_daemon_path, probe_build_id, run_version, INSPECT_TIMEOUT,
    VERSION_PROBE_TIMEOUT,
};
use super::daemon_sync::{
    monitor_health, probe_healthy_build_id, report_failure, report_sync, HealthWindow,
};
use super::http::WinHttpClient;
use super::paths::{
    cleanup_stale_upgrade_entries, copy_atomic, desktop_log, replace_file_with_retry,
    unique_suffix, DesktopPaths,
};
use super::process::DaemonSupervisor;
use super::scheduled_task::{
    export_task_definition, export_task_xml, register_task, restore_task_xml,
};

/// 包内 daemon 与 Host 是同一份构建产物，可信度高于下载候选：稳定 5s / 超时 20s。
const PACKAGE_HEALTH: HealthWindow = HealthWindow {
    stable_ms: 5_000,
    timeout_ms: 20_000,
};

/// Server 下发的下载候选沿用既有口径。
const UPGRADE_HEALTH: HealthWindow = HealthWindow {
    stable_ms: HEALTH_STABLE_MS,
    timeout_ms: HEALTH_TIMEOUT_MS,
};

/// Host 启动自愈：包内 daemon 是默认真源，buildId 与稳定目录不同就对齐（升级、降级都覆盖）。
pub(super) fn self_heal_daemon_from_package(
    client: &WinHttpClient,
    paths: &DesktopPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &DesktopConnection,
) {
    if paths.backup_path.exists() {
        desktop_log(paths, "package-refresh skipped reason=pending-backup");
        return;
    }
    if supervisor.is_running() {
        desktop_log(paths, "package-refresh skipped reason=daemon-running");
        return;
    }
    let package = package_daemon_path();
    let package_build = probe_build_id(&package);
    let installed_build = probe_build_id(&paths.daemon_path);
    if let Err(error) = &package_build {
        desktop_log(
            paths,
            &format!("package-refresh probe=package error={error}"),
        );
    }
    if let Err(error) = &installed_build {
        desktop_log(
            paths,
            &format!("package-refresh probe=installed error={error}"),
        );
    }
    let decision = decide_package_daemon_refresh(
        package_build.as_ref().ok().map(String::as_str),
        installed_build.as_ref().ok().map(String::as_str),
    );
    desktop_log(
        paths,
        &format!(
            "package-refresh package={} installed={} decision={}",
            package_build.as_deref().unwrap_or("unreadable"),
            installed_build.as_deref().unwrap_or("unreadable"),
            decision.as_str()
        ),
    );
    if decision != PackageDaemonDecision::Refresh {
        return;
    }
    let Ok(build_id) = package_build else {
        return;
    };
    let staging = paths
        .bin_dir
        .join(format!(".beecodeai-upgrade-package-{}", unique_suffix()));
    if let Err(error) = copy_atomic(&package, &staging) {
        desktop_log(paths, &format!("package-refresh stage failed: {error}"));
        return;
    }
    // 成功/失败都不上报 Server（避免 failed 清掉 daemonTargetBuildId）；结果行由 swap 统一写。
    let _ = swap_daemon_candidate(
        client,
        paths,
        supervisor,
        connection,
        &staging,
        &build_id,
        PACKAGE_HEALTH,
        "package",
        None,
        false,
    );
    let _ = fs::remove_file(&staging);
}

pub(super) fn perform_upgrade(
    client: &WinHttpClient,
    paths: &DesktopPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &DesktopConnection,
    plan: beecodeai_desktop_protocol::InstallPlan,
) -> Result<(), String> {
    let staging_dir = paths
        .bin_dir
        .join(format!(".beecodeai-upgrade-{}", unique_suffix()));
    if let Err(error) = fs::create_dir_all(&staging_dir) {
        return report_failure(
            client,
            connection,
            paths,
            format!("create staging dir failed: {error}"),
        );
    }
    let candidate = staging_dir.join("beecodeai-windows-x64.exe");
    let result = perform_upgrade_inner(client, paths, supervisor, connection, &plan, &candidate);
    let _ = fs::remove_dir_all(&staging_dir);
    result
}

struct TaskSync<'a> {
    name: &'a str,
    content: &'a str,
    expected: &'a TaskDefinition,
}

fn perform_upgrade_inner(
    client: &WinHttpClient,
    paths: &DesktopPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &DesktopConnection,
    plan: &beecodeai_desktop_protocol::InstallPlan,
    candidate: &Path,
) -> Result<(), String> {
    // 下载/sha256/前检查的任一失败（含 I/O）都收敛到二次 sync 报 failed，避免 Server 长期 installing。
    let preflight: Result<InspectResult, String> = (|| {
        let digest = client.download_to_file(&plan.url, candidate)?;
        if digest != plan.sha256 {
            return Err(format!(
                "checksum mismatch: expected {}, got {digest}",
                plan.sha256
            ));
        }
        let version = run_version(candidate, VERSION_PROBE_TIMEOUT)?;
        if version != plan.build_id {
            return Err(format!(
                "candidate --version {version} does not match target {}",
                plan.build_id
            ));
        }
        let host_executable =
            std::env::current_exe().unwrap_or_else(|_| app_root().join("beecodeai-desktop.exe"));
        let inspect = inspect_candidate(
            candidate,
            &paths.data_root,
            &paths.bin_dir,
            &host_executable,
            INSPECT_TIMEOUT,
        )?;
        if inspect.build_id != plan.build_id {
            return Err(format!(
                "candidate inspect buildId {} does not match target {}",
                inspect.build_id, plan.build_id
            ));
        }
        Ok(inspect)
    })();
    let inspect = match preflight {
        Ok(inspect) => inspect,
        Err(message) => return report_failure(client, connection, paths, message),
    };
    let task = inspect
        .service
        .task_definition
        .as_ref()
        .map(|expected| TaskSync {
            name: inspect.service.name.as_str(),
            content: inspect.service.content.as_str(),
            expected,
        });
    swap_daemon_candidate(
        client,
        paths,
        supervisor,
        connection,
        candidate,
        &plan.build_id,
        UPGRADE_HEALTH,
        "desktop/sync",
        task,
        true,
    )
}

/// 替换稳定目录 daemon 的共用事务（Server 升级与包内自愈共用）：
/// 停 daemon → .bak → 按需备份/重注册任务 → 原子替换 → 起 daemon → 健康门 →
/// 成功删 .bak（report 时上报 ok）/ 失败回滚（report 时上报 failed）。
fn swap_daemon_candidate(
    client: &WinHttpClient,
    paths: &DesktopPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &DesktopConnection,
    candidate: &Path,
    build_id: &str,
    window: HealthWindow,
    origin: &str,
    task: Option<TaskSync<'_>>,
    report: bool,
) -> Result<(), String> {
    if let Err(error) = supervisor.stop() {
        return abort_install(
            client,
            connection,
            paths,
            origin,
            build_id,
            format!("stop daemon failed: {error}"),
            report,
        );
    }
    if let Err(error) = copy_atomic(&paths.daemon_path, &paths.backup_path) {
        return abort_install(
            client,
            connection,
            paths,
            origin,
            build_id,
            format!("create .bak failed: {error}"),
            report,
        );
    }
    let mut task_name: Option<String> = None;
    if let Some(sync) = task {
        task_name = Some(sync.name.to_owned());
        // 覆盖生成器全部字段比较；任务缺失/导出失败/字段不可读一律保守重注册。
        let current_user = std::env::var("USERNAME").unwrap_or_default();
        let changed = match export_task_definition(sync.name).ok().flatten() {
            Some(current) => !same_task_definition(sync.expected, &current, &current_user),
            None => true,
        };
        if changed {
            // 旧定义备份 best-effort，仅用于失败回滚；失败不阻止重注册。
            if let Err(error) = export_task_xml(sync.name, &paths.task_xml_backup) {
                eprintln!("host: task xml backup failed: {error}");
            }
            // Task 定义同步只决定 desktop host 的启动方式，与本次 daemon 二进制升级无关。
            // host 可能在 Task 自身的非提权上下文运行，schtasks /Create 会被系统拒绝；
            // 因此这里 best-effort：失败只告警，不阻断 daemon 替换与健康门禁。
            if let Err(error) = register_task(sync.name, sync.content) {
                eprintln!("host: task re-registration failed, continuing daemon upgrade: {error}");
            }
        }
    }
    let outcome: Result<(), String> = (|| {
        replace_file_with_retry(candidate, &paths.daemon_path)?;
        supervisor.spawn()?;
        if !monitor_health(client, &paths.data_root, Some(build_id), window) {
            return Err(format!("health gate failed for buildId {build_id}"));
        }
        Ok(())
    })();
    match outcome {
        Ok(()) => {
            let _ = fs::remove_file(&paths.backup_path);
            let _ = fs::remove_file(&paths.task_xml_backup);
            desktop_log(
                paths,
                &format!("install result=ok origin={origin} build={build_id}"),
            );
            if report {
                report_sync(
                    client,
                    connection,
                    Some(build_id.to_owned()),
                    SyncStatus::Ok,
                    None,
                );
            }
            Ok(())
        }
        Err(message) => {
            desktop_log(
                paths,
                &format!(
                    "install result=rollback origin={origin} build={build_id} error={message}"
                ),
            );
            rollback(
                client,
                paths,
                supervisor,
                connection,
                task_name.as_deref(),
                &message,
                report,
            );
            Err(message)
        }
    }
}

/// 替换前的失败（未动二进制）：记一行结果；report 时按 failed 上报。
fn abort_install(
    client: &WinHttpClient,
    connection: &DesktopConnection,
    paths: &DesktopPaths,
    origin: &str,
    build_id: &str,
    message: String,
    report: bool,
) -> Result<(), String> {
    desktop_log(
        paths,
        &format!("install result=rollback origin={origin} build={build_id} error={message}"),
    );
    if report {
        let installed = probe_healthy_build_id(client, &paths.data_root)
            .ok()
            .flatten();
        report_sync(
            client,
            connection,
            installed,
            SyncStatus::Failed,
            Some(message.clone()),
        );
    }
    Err(message)
}

fn rollback(
    client: &WinHttpClient,
    paths: &DesktopPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &DesktopConnection,
    task_name: Option<&str>,
    message: &str,
    report: bool,
) {
    let _ = supervisor.stop();
    // 还原失败时保留 .bak（含任务 XML 备份），交给下一次启动的 recover() 继续处理。
    if copy_atomic(&paths.backup_path, &paths.daemon_path).is_ok() {
        if let Some(name) = task_name {
            if paths.task_xml_backup.exists() {
                let _ = restore_task_xml(name, &paths.task_xml_backup);
            }
        }
        let _ = fs::remove_file(&paths.backup_path);
        let _ = fs::remove_file(&paths.task_xml_backup);
    }
    let _ = supervisor.spawn();
    if report {
        let installed = probe_healthy_build_id(client, &paths.data_root)
            .ok()
            .flatten();
        report_sync(
            client,
            connection,
            installed,
            SyncStatus::Failed,
            Some(message.to_owned()),
        );
    }
}

/// 启动自愈：存在未提交 .bak 时，先健康检查当前二进制；健康则提交，否则回滚。
pub(super) fn recover(
    client: &WinHttpClient,
    paths: &DesktopPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &DesktopConnection,
) {
    cleanup_stale_upgrade_entries(&paths.bin_dir);
    if !paths.backup_path.exists() {
        return;
    }
    let healthy = supervisor.spawn().is_ok()
        && monitor_health(client, &paths.data_root, None, UPGRADE_HEALTH);
    match decide_recovery(true, healthy) {
        beecodeai_desktop_protocol::RecoveryDecision::CommitStaleBackup => {
            let _ = fs::remove_file(&paths.backup_path);
            let _ = fs::remove_file(&paths.task_xml_backup);
            eprintln!("BeeCodeAI desktop: committed previous upgrade after successful health gate");
        }
        beecodeai_desktop_protocol::RecoveryDecision::RollbackPendingUpgrade => {
            let host_executable = std::env::current_exe()
                .unwrap_or_else(|_| app_root().join("beecodeai-desktop.exe"));
            let task_name = inspect_candidate(
                &paths.backup_path,
                &paths.data_root,
                &paths.bin_dir,
                &host_executable,
                INSPECT_TIMEOUT,
            )
            .ok()
            .map(|inspect| inspect.service.name);
            let _ = supervisor.stop();
            let _ = copy_atomic(&paths.backup_path, &paths.daemon_path);
            if let Some(name) = task_name.as_deref() {
                if paths.task_xml_backup.exists() {
                    let _ = restore_task_xml(name, &paths.task_xml_backup);
                }
            }
            let _ = supervisor.spawn();
            let _ = fs::remove_file(&paths.backup_path);
            let _ = fs::remove_file(&paths.task_xml_backup);
            let message = "previous upgrade did not become healthy; rolled back";
            eprintln!("BeeCodeAI desktop: {message}");
            let installed = probe_healthy_build_id(client, &paths.data_root)
                .ok()
                .flatten();
            report_sync(
                client,
                connection,
                installed,
                SyncStatus::Failed,
                Some(message.to_owned()),
            );
        }
        beecodeai_desktop_protocol::RecoveryDecision::NoPendingUpgrade => {}
    }
}

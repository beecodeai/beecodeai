//! Linux host 升级引擎：下载/sha256/解包/替换/服务定义合并与 .bak/重启/健康门禁/回滚/启动自愈。
//! 对齐父提案 §5.1/§5.2 与 TS host-upgrade.ts:388-695。仅 Linux 编译。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use beecodeai_desktop_protocol::{
    decide_recovery, is_stale_upgrade_entry, parse_inspect, HealthGate, InspectResult, InstallPlan,
    RecoveryDecision, StableHealth,
};
use serde::Serialize;

use super::fsops;
use super::heal::InstallAccount;
use super::http::Transport;
use super::probe::probe_installed_build_id;
use super::service;
use super::RunError;

pub const HEALTH_STABLE_MS: u64 = 30_000;
pub const HEALTH_TIMEOUT_MS: u64 = 60_000;
pub const HEALTH_POLL_MS: u64 = 1_000;
/// 下载的停滞超时：连续这么久没有数据才算失败，不设整体超时。
/// 主机版首次 /dl 时服务端要先把整包从 CDN 拉完才回响应（artifact-cache 按停滞超时判定，
/// 不设总时长），256 KiB/s 拉 109 MiB 要 7 分钟以上。取 15 分钟覆盖这段「服务端静默」窗口；
/// 真正的卡死由 60 秒停滞的 CDN 拉取先失败，不会真等满 15 分钟。
pub const DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(900);
const DOWNLOAD_TEMP_PREFIX: &str = ".beecodeai-upgrade-";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSnapshot {
    pub healthy: bool,
    pub build_id: Option<String>,
    pub reason: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryOutcome {
    pub present: bool,
    pub healthy: bool,
    pub rolled_back: bool,
    pub health: Option<HealthSnapshot>,
    pub error: Option<RunError>,
    pub steps: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub rolled_back: bool,
    pub steps: Vec<String>,
}

pub trait UpgradePlatform: Send + Sync {
    fn run_version(&self, executable: &Path) -> Result<String, RunError>;
    fn run_inspect(&self, executable: &Path, data_root: &Path) -> Result<InspectResult, RunError>;
    fn prepare_candidate(&self, executable: &Path) -> Result<(), RunError>;
    fn reload_service(&self) -> Result<(), RunError>;
    fn restart_service(&self, service_name: &str) -> Result<(), RunError>;
    fn service_definition_path(&self, deployment: &str) -> String;
    /// daemon 服务名（Linux unit base / macOS launchd label）。
    fn service_name(&self, deployment: &str) -> String;
    fn now(&self) -> u64;
    fn sleep(&self, ms: u64);
}

#[cfg(target_os = "linux")]
pub struct LinuxPlatform {
    pub account: InstallAccount,
}

#[cfg(target_os = "linux")]
impl LinuxPlatform {
    pub fn new(account: InstallAccount) -> Self {
        Self { account }
    }

    /// 以安装用户身份运行候选/新二进制，设置 HOME/USER/LOGNAME（对齐 host-upgrade.ts:791-797）。
    fn run_as_user(&self, executable: &Path, args: &[&str]) -> Result<String, RunError> {
        let mut command = std::process::Command::new(executable);
        command
            .args(args)
            .env("HOME", &self.account.home)
            .env("USER", &self.account.user)
            .env("LOGNAME", &self.account.user);
        {
            use std::os::unix::process::CommandExt;
            command.uid(self.account.uid).gid(self.account.gid);
        }
        let output = command.output().map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("run {} failed: {error}", executable.display()),
            )
        })?;
        if !output.status.success() {
            return Err(RunError::new(
                "OperationFailed",
                format!(
                    "{} {} exited {}: {}",
                    executable.display(),
                    args.join(" "),
                    output.status,
                    String::from_utf8_lossy(&output.stderr).trim()
                ),
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

#[cfg(target_os = "linux")]
impl UpgradePlatform for LinuxPlatform {
    fn run_version(&self, executable: &Path) -> Result<String, RunError> {
        self.run_as_user(executable, &["--version"])
    }

    fn run_inspect(&self, executable: &Path, data_root: &Path) -> Result<InspectResult, RunError> {
        let data_root = data_root.to_string_lossy().into_owned();
        let output = self.run_as_user(
            executable,
            &["daemon", "inspect", "--data-root", &data_root, "--json"],
        )?;
        parse_inspect(output.as_bytes()).map_err(|error| RunError::new(&error.code, error.message))
    }

    fn prepare_candidate(&self, _executable: &Path) -> Result<(), RunError> {
        Ok(())
    }

    fn reload_service(&self) -> Result<(), RunError> {
        run_systemctl(&["daemon-reload"])
    }

    fn restart_service(&self, service_name: &str) -> Result<(), RunError> {
        run_systemctl(&["restart", service_name])
    }

    fn service_definition_path(&self, deployment: &str) -> String {
        service::daemon_service_path(deployment)
    }

    fn service_name(&self, deployment: &str) -> String {
        service::linux_service_name(deployment)
    }

    fn now(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0)
    }

    fn sleep(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

#[cfg(target_os = "linux")]
fn run_systemctl(args: &[&str]) -> Result<(), RunError> {
    let output = std::process::Command::new("systemctl")
        .args(args)
        .output()
        .map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("spawn systemctl failed: {error}"),
            )
        })?;
    if !output.status.success() {
        return Err(RunError::new(
            "OperationFailed",
            format!(
                "systemctl {} exited {}: {}",
                args.join(" "),
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    Ok(())
}

/// macOS 平台：升级候选以安装用户 ad-hoc 重签；daemon 服务为 launchd plist。
#[cfg(target_os = "macos")]
pub struct MacosPlatform {
    pub account: InstallAccount,
    pub deployment: String,
}

#[cfg(target_os = "macos")]
impl MacosPlatform {
    pub fn new(account: InstallAccount, deployment: String) -> Self {
        Self {
            account,
            deployment,
        }
    }

    fn label(&self) -> String {
        format!("com.beecodeai.daemon.{}", self.deployment)
    }

    fn plist_path(&self) -> String {
        service::daemon_service_path(&self.deployment)
    }

    /// 以安装用户身份运行候选/新二进制，设置 HOME/USER/LOGNAME（对齐 host-upgrade.ts:791-797）。
    fn run_as_user(&self, executable: &Path, args: &[&str]) -> Result<String, RunError> {
        let mut command = std::process::Command::new(executable);
        command
            .args(args)
            .env("HOME", &self.account.home)
            .env("USER", &self.account.user)
            .env("LOGNAME", &self.account.user);
        {
            use std::os::unix::process::CommandExt;
            command.uid(self.account.uid).gid(self.account.gid);
        }
        let output = command.output().map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("run {} failed: {error}", executable.display()),
            )
        })?;
        if !output.status.success() {
            return Err(RunError::new(
                "OperationFailed",
                format!(
                    "{} {} exited {}: {}",
                    executable.display(),
                    args.join(" "),
                    output.status,
                    String::from_utf8_lossy(&output.stderr).trim()
                ),
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn run_launchctl(&self, args: &[&str]) -> Result<(), RunError> {
        let output = std::process::Command::new("launchctl")
            .args(args)
            .output()
            .map_err(|error| {
                RunError::new(
                    "OperationFailed",
                    format!("spawn launchctl failed: {error}"),
                )
            })?;
        if !output.status.success() {
            return Err(RunError::new(
                "OperationFailed",
                format!(
                    "launchctl {} exited {}: {}",
                    args.join(" "),
                    output.status,
                    String::from_utf8_lossy(&output.stderr).trim()
                ),
            ));
        }
        Ok(())
    }

    fn is_loaded(&self) -> bool {
        std::process::Command::new("launchctl")
            .args(["print", &format!("system/{}", self.label())])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }
}

#[cfg(target_os = "macos")]
impl UpgradePlatform for MacosPlatform {
    fn run_version(&self, executable: &Path) -> Result<String, RunError> {
        self.run_as_user(executable, &["--version"])
    }

    fn run_inspect(&self, executable: &Path, data_root: &Path) -> Result<InspectResult, RunError> {
        let data_root = data_root.to_string_lossy().into_owned();
        let output = self.run_as_user(
            executable,
            &["daemon", "inspect", "--data-root", &data_root, "--json"],
        )?;
        parse_inspect(output.as_bytes()).map_err(|error| RunError::new(&error.code, error.message))
    }

    /// 对齐 TS `prepareCandidate`：尽力把解包目录 chown 安装用户，再以安装用户 ad-hoc 重签
    /// （先 `--verify`，不通过才 `--force --sign -`；幂等）。
    fn prepare_candidate(&self, executable: &Path) -> Result<(), RunError> {
        if let Some(directory) = executable.parent() {
            let _ =
                std::os::unix::fs::chown(directory, Some(self.account.uid), Some(self.account.gid));
        }
        let path = executable.to_string_lossy().into_owned();
        if self
            .run_as_user(Path::new("codesign"), &["--verify", "--verbose=2", &path])
            .is_ok()
        {
            return Ok(());
        }
        self.run_as_user(Path::new("codesign"), &["--force", "--sign", "-", &path])?;
        self.run_as_user(Path::new("codesign"), &["--verify", "--verbose=2", &path])?;
        Ok(())
    }

    fn reload_service(&self) -> Result<(), RunError> {
        let plist = self.plist_path();
        if self.is_loaded() {
            self.run_launchctl(&["bootout", "system", &plist])?;
        }
        self.run_launchctl(&["bootstrap", "system", &plist])
    }

    fn restart_service(&self, service_name: &str) -> Result<(), RunError> {
        self.run_launchctl(&["kickstart", "-k", &format!("system/{service_name}")])
    }

    fn service_definition_path(&self, deployment: &str) -> String {
        service::daemon_service_path(deployment)
    }

    fn service_name(&self, deployment: &str) -> String {
        format!("com.beecodeai.daemon.{deployment}")
    }

    fn now(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0)
    }

    fn sleep(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

pub struct DaemonUpgrader {
    pub data_root: PathBuf,
    pub binary_path: PathBuf,
    pub deployment: String,
    pub account: InstallAccount,
    pub transport: Arc<dyn Transport>,
    pub platform: Arc<dyn UpgradePlatform>,
}

impl DaemonUpgrader {
    pub fn new(
        data_root: PathBuf,
        binary_path: PathBuf,
        deployment: String,
        account: InstallAccount,
        transport: Arc<dyn Transport>,
        platform: Arc<dyn UpgradePlatform>,
    ) -> Self {
        Self {
            data_root,
            binary_path,
            deployment,
            account,
            transport,
            platform,
        }
    }

    fn backup_path(&self) -> PathBuf {
        PathBuf::from(format!("{}.bak", self.binary_path.display()))
    }

    /// 启动自愈：清残留；有未提交 .bak 时按连续健康门禁 commit 或回滚。
    pub fn recover(&self) -> RecoveryOutcome {
        let mut steps = Vec::new();
        self.cleanup_stale_work_dirs();
        if !self.backup_path().exists() {
            return RecoveryOutcome {
                present: false,
                healthy: false,
                rolled_back: false,
                health: None,
                error: None,
                steps,
            };
        }
        steps.push("found uncommitted .bak; running startup health gate".to_owned());
        let health = monitor_health(
            self.transport.as_ref(),
            &self.data_root,
            None,
            self.platform.as_ref(),
        );
        match decide_recovery(true, health.healthy) {
            RecoveryDecision::CommitStaleBackup => {
                self.commit();
                steps.push("previous upgrade was healthy; removed uncommitted .bak".to_owned());
                RecoveryOutcome {
                    present: true,
                    healthy: true,
                    rolled_back: false,
                    health: Some(health),
                    error: None,
                    steps,
                }
            }
            RecoveryDecision::RollbackPendingUpgrade => match self.restore_from_backup() {
                Ok(()) => {
                    self.commit();
                    steps.push(format!("rolled back failed upgrade: {}", health.reason));
                    RecoveryOutcome {
                        present: true,
                        healthy: false,
                        rolled_back: true,
                        health: Some(health),
                        error: None,
                        steps,
                    }
                }
                Err(error) => RecoveryOutcome {
                    present: true,
                    healthy: false,
                    rolled_back: false,
                    health: Some(health),
                    error: Some(error),
                    steps,
                },
            },
            RecoveryDecision::NoPendingUpgrade => RecoveryOutcome {
                present: false,
                healthy: false,
                rolled_back: false,
                health: Some(health),
                error: None,
                steps,
            },
        }
    }

    /// apply：对齐 host-upgrade.ts:444-561（见提案 §4.1）。
    pub fn apply(&self, plan: &InstallPlan) -> UpgradeOutcome {
        let mut steps = Vec::new();
        let bin_dir = self
            .binary_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.data_root.join("bin"));
        let work_id = fsops::unique_suffix();
        let name = plan.path.rsplit('/').next().unwrap_or("package").to_owned();
        let archive = bin_dir.join(format!("{DOWNLOAD_TEMP_PREFIX}{work_id}-{name}"));
        let extract_dir = bin_dir.join(format!("{DOWNLOAD_TEMP_PREFIX}{work_id}.d"));
        let mut backup_created = false;
        let result = self.apply_inner(
            plan,
            &archive,
            &extract_dir,
            &mut steps,
            &mut backup_created,
        );
        let _ = std::fs::remove_file(&archive);
        let _ = std::fs::remove_dir_all(&extract_dir);
        match result {
            Ok(build_id) => UpgradeOutcome {
                ok: true,
                build_id: Some(build_id),
                code: None,
                message: None,
                rolled_back: false,
                steps,
            },
            Err(error) => {
                let mut rolled_back = false;
                if backup_created {
                    match self.restore_from_backup() {
                        Ok(()) => {
                            self.commit();
                            rolled_back = true;
                            steps.push(format!("rolled back: {}", error.message));
                        }
                        Err(rollback_error) => {
                            steps.push(format!("rollback failed: {}", rollback_error.message));
                            return UpgradeOutcome {
                                ok: false,
                                build_id: None,
                                code: Some("RollbackFailed".to_owned()),
                                message: Some(format!(
                                    "{}; rollback failed: {}",
                                    error.message, rollback_error.message
                                )),
                                rolled_back: false,
                                steps,
                            };
                        }
                    }
                }
                UpgradeOutcome {
                    ok: false,
                    build_id: None,
                    code: Some(error.code),
                    message: Some(error.message),
                    rolled_back,
                    steps,
                }
            }
        }
    }

    fn apply_inner(
        &self,
        plan: &InstallPlan,
        archive: &Path,
        extract_dir: &Path,
        steps: &mut Vec<String>,
        backup_created: &mut bool,
    ) -> Result<String, RunError> {
        let bin_dir = archive
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.data_root.join("bin"));
        std::fs::create_dir_all(&bin_dir).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("create {} failed: {error}", bin_dir.display()),
            )
        })?;
        steps.push(format!("downloading {}", plan.url));
        let sha256 = self
            .transport
            .download(&plan.url, archive, DOWNLOAD_IDLE_TIMEOUT)
            .map_err(|error| RunError::new("DownloadFailed", error.message))?;
        if sha256 != plan.sha256 {
            return Err(RunError::new(
                "ChecksumMismatch",
                format!(
                    "downloaded sha256 {sha256} does not match target {}",
                    plan.sha256
                ),
            ));
        }
        steps.push("download checksum verified".to_owned());

        let candidate = extract_binary(archive, extract_dir)?;
        let mode = fsops::stat_mode_or_null(&self.binary_path).unwrap_or(0o755);
        fsops::set_mode(&candidate, mode)?;
        fsops::chown_if_privileged(&candidate, self.account.uid, self.account.gid)?;
        self.platform.prepare_candidate(&candidate)?;
        let version = self.platform.run_version(&candidate)?.trim().to_owned();
        if version != plan.build_id {
            return Err(RunError::new(
                "VersionMismatch",
                format!(
                    "candidate --version \"{version}\" does not match target {}",
                    plan.build_id
                ),
            ));
        }
        steps.push(format!("candidate --version {version}"));

        self.create_binary_backup(mode)?;
        *backup_created = true;
        steps.push("created uncommitted .bak".to_owned());
        std::fs::rename(&candidate, &self.binary_path).map_err(|error| {
            RunError::new("OperationFailed", format!("replace binary failed: {error}"))
        })?;
        steps.push("replaced daemon binary".to_owned());

        let inspection = self
            .platform
            .run_inspect(&self.binary_path, &self.data_root)?;
        if inspection.build_id != plan.build_id {
            return Err(RunError::new(
                "VersionMismatch",
                format!(
                    "candidate inspect buildId \"{}\" does not match target {}",
                    inspection.build_id, plan.build_id
                ),
            ));
        }
        let expected_path = self.platform.service_definition_path(&self.deployment);
        if inspection.service.path != expected_path {
            return Err(RunError::new(
                "ServiceDefinitionPathMismatch",
                format!(
                    "candidate service definition path {} does not match expected {}",
                    inspection.service.path, expected_path
                ),
            ));
        }
        let changed = service::write_service_definition_if_changed(
            &inspection.service.path,
            &inspection.service.content,
        )?;
        if changed {
            self.platform.reload_service()?;
            steps.push(format!(
                "updated service definition {}",
                inspection.service.path
            ));
        } else {
            steps.push(format!(
                "service definition unchanged {}",
                inspection.service.path
            ));
        }
        self.platform.restart_service(&inspection.service.name)?;
        steps.push("daemon restarted".to_owned());

        let health = monitor_health(
            self.transport.as_ref(),
            &self.data_root,
            Some(&plan.build_id),
            self.platform.as_ref(),
        );
        if !health.healthy || health.build_id.as_deref() != Some(plan.build_id.as_str()) {
            return Err(RunError::new("HealthGateFailed", health.reason));
        }
        steps.push(format!("health gate passed (buildId={})", plan.build_id));
        self.commit();
        *backup_created = false;
        steps.push("upgrade committed".to_owned());
        Ok(plan.build_id.clone())
    }

    fn create_binary_backup(&self, mode: u32) -> Result<(), RunError> {
        fsops::copy_file_atomic(
            &self.binary_path,
            &self.backup_path(),
            mode,
            Some((self.account.uid, self.account.gid)),
        )
    }

    fn restore_from_backup(&self) -> Result<(), RunError> {
        let mode = fsops::stat_mode_or_null(&self.backup_path()).unwrap_or(0o755);
        fsops::copy_file_atomic(
            &self.backup_path(),
            &self.binary_path,
            mode,
            Some((self.account.uid, self.account.gid)),
        )?;
        let service_path = self.platform.service_definition_path(&self.deployment);
        service::restore_service_definition(&service_path)?;
        self.platform.reload_service()?;
        self.platform
            .restart_service(&self.platform.service_name(&self.deployment))?;
        Ok(())
    }

    fn commit(&self) {
        let _ = std::fs::remove_file(self.backup_path());
        let service_path = self.platform.service_definition_path(&self.deployment);
        service::remove_service_definition_backup(&service_path);
    }

    fn cleanup_stale_work_dirs(&self) {
        let bin_dir = self
            .binary_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.data_root.join("bin"));
        let entries = match std::fs::read_dir(&bin_dir) {
            Ok(entries) => entries,
            Err(_) => return,
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if is_stale_upgrade_entry(&name.to_string_lossy()) {
                let path = entry.path();
                if path.is_dir() {
                    let _ = std::fs::remove_dir_all(&path);
                } else {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }
}

/// 连续健康门禁：首健康最长 60s，之后连续稳定 30s，1s 轮询（对齐 host-upgrade.ts:156-180）。
pub fn monitor_health(
    transport: &dyn Transport,
    data_root: &Path,
    expected_build_id: Option<&str>,
    platform: &dyn UpgradePlatform,
) -> HealthSnapshot {
    let start = platform.now();
    let mut gate = StableHealth::new(0, HEALTH_STABLE_MS, HEALTH_TIMEOUT_MS);
    loop {
        let (installed, reason) = probe_installed_build_id(data_root, transport);
        let healthy = match installed.as_deref() {
            Some(build_id) => expected_build_id.is_none_or(|expected| expected == build_id),
            None => false,
        };
        let now = platform.now().saturating_sub(start);
        match gate.observe(now, healthy) {
            HealthGate::Passed => {
                return HealthSnapshot {
                    healthy: true,
                    build_id: installed,
                    reason,
                }
            }
            HealthGate::TimedOut => {
                return HealthSnapshot {
                    healthy: false,
                    build_id: installed,
                    reason,
                }
            }
            HealthGate::Pending => platform.sleep(HEALTH_POLL_MS),
        }
    }
}

fn detect_archive_kind(path: &Path) -> &'static str {
    use std::io::Read;
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return "raw",
    };
    let mut header = [0_u8; 4];
    let read = file.read(&mut header).unwrap_or(0);
    if read >= 2 && header[0] == 0x1f && header[1] == 0x8b {
        return "tar.gz";
    }
    if read >= 2 && header[0] == 0x50 && header[1] == 0x4b {
        return "zip";
    }
    "raw"
}

fn extract_binary(archive: &Path, destination_dir: &Path) -> Result<PathBuf, RunError> {
    std::fs::create_dir_all(destination_dir).map_err(|error| {
        RunError::new(
            "ExtractFailed",
            format!("create {} failed: {error}", destination_dir.display()),
        )
    })?;
    match detect_archive_kind(archive) {
        "tar.gz" => run_extract("tar", &["-xzf"], archive, destination_dir, "tar.gz"),
        "zip" => run_extract("unzip", &["-o", "-q"], archive, destination_dir, "zip"),
        _ => {
            let destination = destination_dir.join("beecodeai");
            std::fs::copy(archive, &destination).map_err(|error| {
                RunError::new("ExtractFailed", format!("copy raw binary failed: {error}"))
            })?;
            check_extracted(&destination, archive)
        }
    }
}

fn run_extract(
    program: &str,
    flags: &[&str],
    archive: &Path,
    destination_dir: &Path,
    kind: &str,
) -> Result<PathBuf, RunError> {
    let output = if program == "tar" {
        std::process::Command::new(program)
            .args(flags)
            .arg(archive)
            .arg("-C")
            .arg(destination_dir)
            .arg("beecodeai")
            .output()
    } else {
        std::process::Command::new(program)
            .args(flags)
            .arg(archive)
            .arg("beecodeai")
            .arg("-d")
            .arg(destination_dir)
            .output()
    };
    let output = output.map_err(|error| {
        RunError::new("ExtractFailed", format!("{kind} extract failed: {error}"))
    })?;
    if !output.status.success() {
        return Err(RunError::new(
            "ExtractFailed",
            format!(
                "{kind} extract exited {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    check_extracted(&destination_dir.join("beecodeai"), archive)
}

fn check_extracted(binary: &Path, archive: &Path) -> Result<PathBuf, RunError> {
    if !binary.exists() {
        return Err(RunError::new(
            "ExtractFailed",
            format!(
                "platform package does not contain beecodeai: {}",
                archive.display()
            ),
        ));
    }
    Ok(binary.to_path_buf())
}

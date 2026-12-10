// Host 的安装/数据路径与文件操作；desktop.log 也在这里落盘。

use crate::desktop::paths::{deployment, windows_daemon_dir};
use beecodeai_desktop_protocol::is_stale_upgrade_entry;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(super) const STOP_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) struct DesktopPaths {
    pub(super) data_root: PathBuf,
    pub(super) bin_dir: PathBuf,
    pub(super) daemon_path: PathBuf,
    pub(super) backup_path: PathBuf,
    pub(super) task_xml_backup: PathBuf,
    pub(super) config_path: PathBuf,
}

impl DesktopPaths {
    pub(super) fn discover() -> Result<Self, String> {
        let home = std::env::var("USERPROFILE")
            .map_err(|_| "USERPROFILE is required for the Windows host".to_owned())?;
        let deployment = deployment()?;
        let data_root = Path::new(&home).join(format!(".beecodeai-{deployment}"));
        let bin_dir = windows_daemon_dir(&deployment);
        let daemon_path = bin_dir.join("beecodeai.exe");
        Ok(Self {
            data_root: data_root.clone(),
            bin_dir: bin_dir.clone(),
            backup_path: PathBuf::from(format!("{}.bak", daemon_path.display())),
            task_xml_backup: bin_dir.join("beecodeai-task.xml.bak"),
            config_path: data_root.join("daemon-config.json"),
            daemon_path,
        })
    }
}

pub(super) fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("{}-{}", std::process::id(), nanos)
}

pub(super) fn cleanup_stale_upgrade_entries(bin_dir: &Path) {
    let Ok(entries) = fs::read_dir(bin_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_stale_upgrade_entry(&name) {
            continue;
        }
        let path = entry.path();
        if fs::remove_dir_all(&path).is_err() {
            let _ = fs::remove_file(&path);
        }
    }
}

pub(super) fn copy_atomic(source: &Path, destination: &Path) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| format!("no parent for {}", destination.display()))?;
    let temporary = parent.join(format!(".{}.tmp", unique_suffix()));
    let result = (|| -> std::io::Result<()> {
        fs::copy(source, &temporary)?;
        fs::rename(&temporary, destination)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|error| {
        format!(
            "copy {} -> {} failed: {error}",
            source.display(),
            destination.display()
        )
    })
}

/// 原子替换（Windows MoveFileEx REPLACE_EXISTING），释放文件锁有延迟时重试。
pub(super) fn replace_file_with_retry(source: &Path, destination: &Path) -> Result<(), String> {
    let deadline = Instant::now() + STOP_TIMEOUT;
    loop {
        match fs::rename(source, destination) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if Instant::now() >= deadline {
                    return Err(format!("replace {} failed: {error}", destination.display()));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
}

/// Host 自己的日志：计划任务里没人收 stderr，desktop.log 是唯一落点。
pub(super) fn desktop_log(paths: &DesktopPaths, message: &str) {
    let path = paths.bin_dir.join("logs").join("desktop.log");
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(
            file,
            "{} {message}",
            crate::desktop::logs::local_timestamp()
        );
    }
    eprintln!("BeeCodeAI desktop: {message}");
}

//! Linux host 文件操作工具：原子写/复制、chown 策略、唯一后缀。
//! 生产以 root 运行时才 chown；单测（非 root）跳过，与 TS `chownIfPrivileged` 一致。

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use super::RunError;

pub fn is_privileged() -> bool {
    unsafe { libc::geteuid() == 0 }
}

pub fn chown_if_privileged(path: &Path, uid: u32, gid: u32) -> Result<(), RunError> {
    if !is_privileged() {
        return Ok(());
    }
    std::os::unix::fs::chown(path, Some(uid), Some(gid)).map_err(|error| {
        RunError::new(
            "OperationFailed",
            format!("chown {} failed: {error}", path.display()),
        )
    })
}

pub fn set_mode(path: &Path, mode: u32) -> Result<(), RunError> {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).map_err(|error| {
        RunError::new(
            "OperationFailed",
            format!("chmod {} failed: {error}", path.display()),
        )
    })
}

pub fn stat_mode_or_null(path: &Path) -> Option<u32> {
    std::fs::metadata(path)
        .ok()
        .map(|metadata| metadata.permissions().mode() & 0o777)
}

pub fn unique_suffix() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{nanos}-{seq}", std::process::id())
}

fn parent_of(path: &Path) -> Result<&Path, RunError> {
    path.parent().ok_or_else(|| {
        RunError::new(
            "OperationFailed",
            format!("no parent directory for {}", path.display()),
        )
    })
}

/// 原子写：同目录临时文件 → chmod → chown(可选) → rename；失败清理临时文件。
pub fn write_file_atomic(
    path: &Path,
    content: &[u8],
    mode: u32,
    owner: Option<(u32, u32)>,
) -> Result<(), RunError> {
    let directory = parent_of(path)?;
    std::fs::create_dir_all(directory).map_err(|error| {
        RunError::new(
            "OperationFailed",
            format!("create {} failed: {error}", directory.display()),
        )
    })?;
    let temporary = directory.join(format!(".{}.tmp", unique_suffix()));
    let result = (|| -> Result<(), RunError> {
        std::fs::write(&temporary, content).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("write {} failed: {error}", temporary.display()),
            )
        })?;
        set_mode(&temporary, mode)?;
        if let Some((uid, gid)) = owner {
            chown_if_privileged(&temporary, uid, gid)?;
        }
        std::fs::rename(&temporary, path).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("rename {} failed: {error}", path.display()),
            )
        })?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

/// 原子复制：同目录临时文件 → chmod → chown(可选) → rename；失败清理临时文件。
pub fn copy_file_atomic(
    source: &Path,
    destination: &Path,
    mode: u32,
    owner: Option<(u32, u32)>,
) -> Result<(), RunError> {
    let directory = parent_of(destination)?;
    std::fs::create_dir_all(directory).map_err(|error| {
        RunError::new(
            "OperationFailed",
            format!("create {} failed: {error}", directory.display()),
        )
    })?;
    let temporary = directory.join(format!(".{}.tmp", unique_suffix()));
    let result = (|| -> Result<(), RunError> {
        std::fs::copy(source, &temporary).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("copy {} failed: {error}", source.display()),
            )
        })?;
        set_mode(&temporary, mode)?;
        if let Some((uid, gid)) = owner {
            chown_if_privileged(&temporary, uid, gid)?;
        }
        std::fs::rename(&temporary, destination).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("rename {} failed: {error}", destination.display()),
            )
        })?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

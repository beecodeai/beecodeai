//! Linux host 文件操作工具：原子写/复制、chown 策略、唯一后缀。
//! 生产以 root 运行时才 chown；单测（非 root）跳过，与 TS `chownIfPrivileged` 一致。

use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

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

/// 创建同目录临时文件：`create_new` + 创建即 0600，避免写入窗口内被同机其他用户读到
/// （用户 config 含 computerToken）。调用方写完后自行 chmod 到最终 mode。
pub(crate) fn create_temp_file(directory: &Path) -> Result<(PathBuf, std::fs::File), RunError> {
    let temporary = directory.join(format!(".{}.tmp", unique_suffix()));
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("create {} failed: {error}", temporary.display()),
            )
        })?;
    Ok((temporary, file))
}

/// fsync 目录项，保证 rename 在崩溃/掉电后可恢复（对齐 TS config-contract 目录 sync）。
fn sync_directory(directory: &Path) -> Result<(), RunError> {
    let handle = std::fs::File::open(directory).map_err(|error| {
        RunError::new(
            "OperationFailed",
            format!("open {} failed: {error}", directory.display()),
        )
    })?;
    handle.sync_all().map_err(|error| {
        RunError::new(
            "OperationFailed",
            format!("fsync {} failed: {error}", directory.display()),
        )
    })
}

/// 原子写（提案 B3）：同目录临时文件（create_new + 0600）→ 写 → chown(可选) → chmod
/// → fsync 文件 → rename → fsync 父目录；失败清理临时文件。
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
    let (temporary, mut file) = create_temp_file(directory)?;
    let result = (|| -> Result<(), RunError> {
        file.write_all(content).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("write {} failed: {error}", temporary.display()),
            )
        })?;
        if let Some((uid, gid)) = owner {
            chown_if_privileged(&temporary, uid, gid)?;
        }
        set_mode(&temporary, mode)?;
        file.sync_all().map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("fsync {} failed: {error}", temporary.display()),
            )
        })?;
        std::fs::rename(&temporary, path).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("rename {} failed: {error}", path.display()),
            )
        })?;
        sync_directory(directory)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

/// 原子复制：同目录临时文件（create_new + 0600）→ 复制 → chown(可选) → chmod
/// → fsync 文件 → rename → fsync 父目录；失败清理临时文件。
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
    let (temporary, mut target) = create_temp_file(directory)?;
    let result = (|| -> Result<(), RunError> {
        let mut source_file = std::fs::File::open(source).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("open {} failed: {error}", source.display()),
            )
        })?;
        std::io::copy(&mut source_file, &mut target).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("copy {} failed: {error}", source.display()),
            )
        })?;
        if let Some((uid, gid)) = owner {
            chown_if_privileged(&temporary, uid, gid)?;
        }
        set_mode(&temporary, mode)?;
        target.sync_all().map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("fsync {} failed: {error}", temporary.display()),
            )
        })?;
        std::fs::rename(&temporary, destination).map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("rename {} failed: {error}", destination.display()),
            )
        })?;
        sync_directory(directory)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

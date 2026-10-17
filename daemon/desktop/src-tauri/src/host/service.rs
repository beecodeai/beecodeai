//! daemon unit（systemd）的服务定义合并/备份/恢复。
//! 升级引擎比对/备份/回滚的是 daemon unit（`<dataRoot>/bin/beecodeai daemon run`），不是 host unit。

use std::path::Path;

use super::fsops;
use super::RunError;

pub const SYSTEMD_UNIT_DIR: &str = "/etc/systemd/system";
const SYSTEMD_PORT_PREFIX: &str = "Environment=BEECODEAI_PORT=";
const SYSTEMD_ENV_PREFIX: &str = "Environment=BEECODEAI_ENV=";

pub fn linux_service_name(deployment: &str) -> String {
    format!("beecodeai-daemon-{deployment}")
}

pub fn daemon_service_path(deployment: &str) -> String {
    format!(
        "{SYSTEMD_UNIT_DIR}/{}.service",
        linux_service_name(deployment)
    )
}

pub fn service_definition_backup_path(service_path: &str) -> String {
    format!("{service_path}.bak")
}

/// 保留安装期显式端口：候选定义没有端口行时，按生成器顺序插回 BEECODEAI_ENV 之后；
/// 现有定义没有端口行则返回候选原文（绝不写死随机端口）。
pub fn merge_systemd_port_override(existing: &str, generated: &str) -> String {
    let Some(port_line) = existing
        .split('\n')
        .find(|line| line.starts_with(SYSTEMD_PORT_PREFIX))
    else {
        return generated.to_owned();
    };
    let mut lines: Vec<String> = generated.split('\n').map(str::to_owned).collect();
    if let Some(index) = lines
        .iter()
        .position(|line| line.starts_with(SYSTEMD_PORT_PREFIX))
    {
        lines[index] = port_line.to_owned();
        return lines.join("\n");
    }
    let anchor = lines
        .iter()
        .position(|line| line.starts_with(SYSTEMD_ENV_PREFIX))
        .map(|index| index + 1)
        .unwrap_or(0);
    lines.insert(anchor, port_line.to_owned());
    lines.join("\n")
}

/// 读现有定义 → 合并端口 override → 相同 no-op；不同则写 `.bak`(0644 root) + 新定义(0644 root)。
/// 返回是否发生变更（调用方在 true 时 reload）。
pub fn write_service_definition_if_changed(
    service_path: &str,
    generated: &str,
) -> Result<bool, RunError> {
    let path = Path::new(service_path);
    // 只有 NotFound 视为「没有现有定义」；权限/IO/非 UTF-8 等错误必须抛出，
    // 否则会无 .bak 覆盖旧 unit（对齐 TS existsSync ? readFileSync : null）。
    let existing = match std::fs::read_to_string(path) {
        Ok(content) => Some(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(RunError::new(
                "OperationFailed",
                format!("read service definition {} failed: {error}", path.display()),
            ))
        }
    };
    let merged = existing
        .as_deref()
        .map(|existing| merge_systemd_port_override(existing, generated))
        .unwrap_or_else(|| generated.to_owned());
    if existing.as_deref() == Some(merged.as_str()) {
        return Ok(false);
    }
    if let Some(existing) = &existing {
        fsops::write_file_atomic(
            Path::new(&service_definition_backup_path(service_path)),
            existing.as_bytes(),
            0o644,
            Some((0, 0)),
        )?;
    }
    fsops::write_file_atomic(path, merged.as_bytes(), 0o644, Some((0, 0)))?;
    Ok(true)
}

/// 回滚服务定义：存在 `.bak` 则复制回服务路径。
pub fn restore_service_definition(service_path: &str) -> Result<bool, RunError> {
    let backup = service_definition_backup_path(service_path);
    if !Path::new(&backup).exists() {
        return Ok(false);
    }
    fsops::copy_file_atomic(
        Path::new(&backup),
        Path::new(service_path),
        0o644,
        Some((0, 0)),
    )?;
    Ok(true)
}

pub fn remove_service_definition_backup(service_path: &str) {
    let _ = std::fs::remove_file(service_definition_backup_path(service_path));
}

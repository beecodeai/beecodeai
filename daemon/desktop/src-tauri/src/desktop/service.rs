//! daemon 服务定义（Linux systemd / macOS launchd）的合并/备份/恢复。
//! 升级引擎比对/备份/回滚的是 daemon 服务（`<dataRoot>/bin/beecodeai daemon run`），不是 host 服务。

use std::path::Path;

use super::fsops;
use super::RunError;

#[cfg(target_os = "linux")]
pub const SYSTEMD_UNIT_DIR: &str = "/etc/systemd/system";
#[cfg(target_os = "macos")]
pub const LAUNCH_DAEMON_DIR: &str = "/Library/LaunchDaemons";
const SYSTEMD_PORT_PREFIX: &str = "Environment=BEECODEAI_PORT=";
const SYSTEMD_ENV_PREFIX: &str = "Environment=BEECODEAI_ENV=";
const PLIST_PORT_KEY: &str = "BEECODEAI_PORT";

#[cfg(target_os = "linux")]
pub fn linux_service_name(deployment: &str) -> String {
    format!("beecodeai-daemon-{deployment}")
}

#[cfg(target_os = "linux")]
pub fn daemon_service_path(deployment: &str) -> String {
    format!(
        "{SYSTEMD_UNIT_DIR}/{}.service",
        linux_service_name(deployment)
    )
}

#[cfg(target_os = "macos")]
pub fn daemon_service_path(deployment: &str) -> String {
    format!("{LAUNCH_DAEMON_DIR}/com.beecodeai.daemon.{deployment}.plist")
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

/// 保留安装期显式端口：按候选定义格式（systemd / launchd plist）选择合并方式。
pub fn merge_install_time_overrides(existing: &str, generated: &str) -> String {
    if generated.contains("<plist") {
        merge_launchd_port_override(existing, generated)
    } else {
        merge_systemd_port_override(existing, generated)
    }
}

/// 从已装 plist 读显式端口值（`<key>BEECODEAI_PORT</key>` 后紧跟 `<string>N</string>`）。
fn launchd_port(existing: &str) -> Option<String> {
    let key = format!("<key>{PLIST_PORT_KEY}</key>");
    let key_index = existing.find(&key)?;
    let rest = &existing[key_index + key.len()..];
    let open = rest.find("<string>")?;
    let after = &rest[open + "<string>".len()..];
    let close = after.find("</string>")?;
    let value = after[..close].trim();
    if !value.is_empty() && value.chars().all(|character| character.is_ascii_digit()) {
        Some(value.to_owned())
    } else {
        None
    }
}

/// 保留已装 plist 的显式端口：候选 plist 没有端口 key 时，按生成器顺序插在 BEECODEAI_ENV 之后
/// （与 systemd merge 对齐，避免无谓重写/reload）。无端口返回候选原文。
pub fn merge_launchd_port_override(existing: &str, generated: &str) -> String {
    let Some(port) = launchd_port(existing) else {
        return generated.to_owned();
    };
    if generated.contains(&format!("<key>{PLIST_PORT_KEY}</key>")) {
        return generated.to_owned();
    }
    let marker = "\t\t\t<key>BEECODEAI_ENV</key>";
    let Some(index) = generated.find(marker) else {
        return generated.to_owned();
    };
    let rest = &generated[index..];
    let Some(close) = rest.find("</string>") else {
        return generated.to_owned();
    };
    let insert_at = index + close + "</string>".len();
    let block = format!("\n\t\t\t<key>{PLIST_PORT_KEY}</key>\n\t\t\t<string>{port}</string>");
    let mut merged = String::with_capacity(generated.len() + block.len());
    merged.push_str(&generated[..insert_at]);
    merged.push_str(&block);
    merged.push_str(&generated[insert_at..]);
    merged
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
        .map(|existing| merge_install_time_overrides(existing, generated))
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
#[cfg(test)]
mod tests {
    use super::{merge_install_time_overrides, merge_launchd_port_override};

    const GENERATED: &str = "<plist version=\"1.0\">\n\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t\t<key>BEECODEAI_ENV</key>\n\t\t\t<string>v6</string>\n\t\t\t<key>PATH</key>\n\t\t\t<string>/usr/bin</string>\n\t</dict>";

    const EXISTING_WITH_PORT: &str = "<plist version=\"1.0\">\n\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t\t<key>BEECODEAI_ENV</key>\n\t\t\t<string>v6</string>\n\t\t\t<key>BEECODEAI_PORT</key>\n\t\t\t<string>19631</string>\n\t</dict>\n</plist>\n";

    #[test]
    fn launchd_merge_inserts_installed_port_after_env() {
        let merged = merge_launchd_port_override(EXISTING_WITH_PORT, GENERATED);
        assert!(merged.contains("<key>BEECODEAI_PORT</key>\n\t\t\t<string>19631</string>"));
        let env_index = merged.find("BEECODEAI_ENV").unwrap();
        let port_index = merged.find("BEECODEAI_PORT").unwrap();
        assert!(port_index > env_index);
    }

    #[test]
    fn launchd_merge_is_noop_without_installed_port() {
        let existing = "<plist><dict></dict></plist>\n";
        assert_eq!(merge_launchd_port_override(existing, GENERATED), GENERATED);
    }

    #[test]
    fn launchd_merge_is_noop_when_candidate_has_port() {
        let candidate =
            format!("{GENERATED}\n\t\t\t<key>BEECODEAI_PORT</key>\n\t\t\t<string>2</string>");
        assert_eq!(
            merge_launchd_port_override(EXISTING_WITH_PORT, &candidate),
            candidate
        );
    }

    #[test]
    fn merge_install_time_overrides_dispatches_by_content() {
        let systemd = "[Service]\nEnvironment=BEECODEAI_ENV=v6\n";
        assert_eq!(merge_install_time_overrides("", systemd), systemd);
        let merged = merge_install_time_overrides(EXISTING_WITH_PORT, GENERATED);
        assert!(merged.contains("19631"));
    }
}

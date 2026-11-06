use std::path::{Path, PathBuf};

use beecodeai_desktop_protocol::{
    parse_computer_config, parse_computer_config_value, DesktopConnection,
};

use super::paths::valid_deployment_code;
use super::RunError;

/// 部署数据根目录名前缀：~/.beecodeai-<代号>。
const DATA_ROOT_PREFIX: &str = ".beecodeai";
/// root-owned 连接事实副本目录。
const HOST_CONFIG_DIR: &str = "/etc/beecodeai";

pub struct DesktopPaths {
    pub data_root: PathBuf,
    pub deployment: String,
    pub user_config_path: PathBuf,
    /// 本部署 daemon 二进制：<dataRoot>/bin/beecodeai（升级引擎替换目标）。
    /// 仅 Linux 升级引擎读取；macOS/Windows 暂未使用。
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub daemon_binary_path: PathBuf,
}

/// 从 data-root 目录名推导部署代号（唯一来源，不读 BEECODEAI_ENV），与 TS 一致。
pub fn deployment_from_data_root(data_root: &Path) -> Result<String, RunError> {
    let resolved = resolve_data_root(data_root);
    let name = resolved
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let code = name.strip_prefix(&format!("{DATA_ROOT_PREFIX}-")).ok_or_else(|| {
        RunError::new(
            "OperationFailed",
            format!(
                "invalid daemon data root \"{}\" (expected directory named {DATA_ROOT_PREFIX}-<deployment>)",
                data_root.display()
            ),
        )
    })?;
    if !valid_deployment_code(code) {
        return Err(RunError::new(
            "OperationFailed",
            format!(
                "invalid deployment code \"{code}\" derived from data root \"{}\"",
                data_root.display()
            ),
        ));
    }
    Ok(code.to_owned())
}

fn resolve_data_root(data_root: &Path) -> PathBuf {
    if data_root.is_absolute() {
        data_root.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(data_root)
    }
}

pub fn resolve_desktop_paths(data_root: &Path) -> Result<DesktopPaths, RunError> {
    let resolved = resolve_data_root(data_root);
    let deployment = deployment_from_data_root(&resolved)?;
    Ok(DesktopPaths {
        user_config_path: resolved.join("daemon-config.json"),
        daemon_binary_path: resolved.join("bin").join("beecodeai"),
        data_root: resolved,
        deployment,
    })
}

pub struct ResolvedConnection {
    pub connection: DesktopConnection,
    pub config_path: PathBuf,
    pub source: &'static str,
}

/// 读连接事实：root 副本优先；ENOENT 才回落用户 config；其余错误明确失败、不回落。
pub fn resolve_connection(paths: &DesktopPaths) -> Result<ResolvedConnection, RunError> {
    resolve_connection_from(paths, Path::new(HOST_CONFIG_DIR))
}

/// 与 resolve_connection 相同，但 root 副本目录可注入（单测用临时目录，生产固定 /etc/beecodeai）。
pub fn resolve_connection_from(
    paths: &DesktopPaths,
    root_dir: &Path,
) -> Result<ResolvedConnection, RunError> {
    let root_path = root_dir.join(format!("beecodeai-desktop-{}.json", paths.deployment));
    match std::fs::read_to_string(&root_path) {
        Ok(text) => {
            let root = parse_root_config(&text, &root_path)?;
            if root.deployment != paths.deployment
                || resolve_data_root(Path::new(&root.data_root)) != paths.data_root
            {
                return Err(RunError::new(
                    "DesktopConfigUnavailable",
                    format!(
                        "host connection config does not match data root: {}",
                        root_path.display()
                    ),
                ));
            }
            return Ok(ResolvedConnection {
                connection: root.connection,
                config_path: root_path,
                source: "root",
            });
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(RunError::new(
                "DesktopConfigUnavailable",
                format!("read {} failed: {error}", root_path.display()),
            ));
        }
    }
    let text = std::fs::read_to_string(&paths.user_config_path).map_err(|error| {
        RunError::new(
            "DesktopConfigUnavailable",
            format!(
                "host connection config unavailable: {} (missing) and {} ({error})",
                root_path.display(),
                paths.user_config_path.display()
            ),
        )
    })?;
    let connection = parse_computer_config(&text).map_err(|error| {
        RunError::new(
            "DesktopConfigUnavailable",
            format!(
                "host user config is invalid: {}: {}",
                paths.user_config_path.display(),
                error.message
            ),
        )
    })?;
    Ok(ResolvedConnection {
        connection,
        config_path: paths.user_config_path.clone(),
        source: "user",
    })
}

struct RootConfig {
    connection: DesktopConnection,
    deployment: String,
    data_root: String,
}

/// root 副本是 5 字段：先取 3 字段子集走唯一严格校验，再校验 deployment/dataRoot。
fn parse_root_config(text: &str, path: &Path) -> Result<RootConfig, RunError> {
    let value: serde_json::Value = serde_json::from_str(text).map_err(|error| {
        RunError::new(
            "DesktopConfigUnavailable",
            format!("invalid host config JSON: {error}: {}", path.display()),
        )
    })?;
    let record = value.as_object().ok_or_else(|| {
        RunError::new(
            "DesktopConfigUnavailable",
            format!("host config must be an object: {}", path.display()),
        )
    })?;
    let subset = serde_json::json!({
        "serverUrl": record.get("serverUrl").cloned().unwrap_or(serde_json::Value::Null),
        "computerId": record.get("computerId").cloned().unwrap_or(serde_json::Value::Null),
        "computerToken": record.get("computerToken").cloned().unwrap_or(serde_json::Value::Null),
    });
    let connection = parse_computer_config_value(&subset).map_err(|error| {
        RunError::new(
            "DesktopConfigUnavailable",
            format!(
                "host config is invalid: {}: {}",
                path.display(),
                error.message
            ),
        )
    })?;
    let deployment = record
        .get("deployment")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            RunError::new(
                "DesktopConfigUnavailable",
                format!(
                    "host config deployment must be a non-empty string: {}",
                    path.display()
                ),
            )
        })?;
    let data_root = record
        .get("dataRoot")
        .and_then(serde_json::Value::as_str)
        .filter(|value| Path::new(value).is_absolute())
        .ok_or_else(|| {
            RunError::new(
                "DesktopConfigUnavailable",
                format!(
                    "host config dataRoot must be an absolute path: {}",
                    path.display()
                ),
            )
        })?;
    Ok(RootConfig {
        connection,
        deployment: deployment.to_owned(),
        data_root: data_root.to_owned(),
    })
}

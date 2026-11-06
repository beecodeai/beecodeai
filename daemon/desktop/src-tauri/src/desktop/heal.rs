//! 连接配置自愈：root 副本有效、用户 config 缺失/损坏时，用 root 事实原子重写用户 config。
//! 无 root 源不改用户配置（对齐 TS host.ts:749-773 与 config-contract.mjs:143）。

use std::os::unix::fs::MetadataExt;
use std::path::Path;

use beecodeai_desktop_protocol::DesktopConnection;
use serde::Serialize;

use super::connection::{DesktopPaths, ResolvedConnection};
use super::fsops;
use super::RunError;

#[derive(Debug, Clone)]
pub struct InstallAccount {
    pub user: String,
    pub uid: u32,
    pub gid: u32,
    pub home: String,
}

/// 校验 data-root：symlink 明确失败、必须是目录（对齐 TS lstatSync）。
fn data_root_metadata(data_root: &Path) -> Result<std::fs::Metadata, RunError> {
    let metadata = std::fs::symlink_metadata(data_root).map_err(|error| {
        RunError::new(
            "OperationFailed",
            format!("stat {} failed: {error}", data_root.display()),
        )
    })?;
    if metadata.file_type().is_symlink() {
        return Err(RunError::new(
            "OperationFailed",
            format!(
                "daemon data root must not be a symlink: {}",
                data_root.display()
            ),
        ));
    }
    if !metadata.is_dir() {
        return Err(RunError::new(
            "OperationFailed",
            format!(
                "daemon data root is not a directory: {}",
                data_root.display()
            ),
        ));
    }
    Ok(metadata)
}

/// 由 data-root owner 解析安装账号（Linux：getent passwd/group）。
#[cfg(target_os = "linux")]
pub fn resolve_account(data_root: &Path) -> Result<InstallAccount, RunError> {
    let metadata = data_root_metadata(data_root)?;
    let uid = metadata.uid();
    let gid = metadata.gid();
    let passwd = getent(&["passwd", &uid.to_string()])?;
    let fields: Vec<&str> = passwd.trim().split(':').collect();
    if fields.len() < 7 {
        return Err(RunError::new(
            "OperationFailed",
            format!("invalid passwd entry for uid {uid}"),
        ));
    }
    let user = fields[0].to_owned();
    let home = fields[5].to_owned();
    if user.is_empty() || !Path::new(&home).is_absolute() {
        return Err(RunError::new(
            "OperationFailed",
            format!("invalid passwd entry for uid {uid}"),
        ));
    }
    Ok(InstallAccount {
        user,
        uid,
        gid,
        home,
    })
}

#[cfg(target_os = "linux")]
fn getent(args: &[&str]) -> Result<String, RunError> {
    let output = std::process::Command::new("getent")
        .args(args)
        .output()
        .map_err(|error| {
            RunError::new("OperationFailed", format!("spawn getent failed: {error}"))
        })?;
    if !output.status.success() {
        return Err(RunError::new(
            "OperationFailed",
            format!("getent {} failed", args.join(" ")),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// 由 data-root owner 解析安装账号（macOS：id -nu <uid> + id -u/-g + dscl NFSHomeDirectory）。
/// 对齐 TS `resolveMacOSAccountByUid`。
#[cfg(target_os = "macos")]
pub fn resolve_account(data_root: &Path) -> Result<InstallAccount, RunError> {
    let metadata = data_root_metadata(data_root)?;
    let uid = metadata.uid();
    let user = run_command("id", &["-nu", &uid.to_string()])?
        .trim()
        .to_owned();
    if user.is_empty() || user == "root" || has_control_characters(&user) {
        return Err(RunError::new(
            "OperationFailed",
            format!("invalid macOS user for uid {uid}"),
        ));
    }
    let account_uid = parse_u32(&run_command("id", &["-u", &user])?)?;
    let account_gid = parse_u32(&run_command("id", &["-g", &user])?)?;
    if account_uid != uid {
        return Err(RunError::new(
            "OperationFailed",
            format!("macOS account database returned uid {account_uid} for uid {uid}"),
        ));
    }
    let details = run_command(
        "dscl",
        &[
            ".",
            "-read",
            &format!("/Users/{user}"),
            "NFSHomeDirectory",
            "UserShell",
        ],
    )?;
    let home = parse_dscl_value(&details, "NFSHomeDirectory").ok_or_else(|| {
        RunError::new(
            "OperationFailed",
            format!("account database is missing NFSHomeDirectory for {user}"),
        )
    })?;
    if home.is_empty() || !Path::new(&home).is_absolute() || has_control_characters(&home) {
        return Err(RunError::new(
            "OperationFailed",
            format!("invalid macOS home for uid {uid}"),
        ));
    }
    Ok(InstallAccount {
        user,
        uid,
        gid: account_gid,
        home,
    })
}

#[cfg(target_os = "macos")]
fn run_command(program: &str, args: &[&str]) -> Result<String, RunError> {
    let output = std::process::Command::new(program)
        .args(args)
        .output()
        .map_err(|error| {
            RunError::new(
                "OperationFailed",
                format!("spawn {program} failed: {error}"),
            )
        })?;
    if !output.status.success() {
        return Err(RunError::new(
            "OperationFailed",
            format!("{program} {} failed", args.join(" ")),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// `dscl . -read /Users/<user> <field>` 输出中取字段值（首行 `Field: value`）。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_dscl_value(output: &str, field: &str) -> Option<String> {
    let prefix = format!("{field}:");
    output
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_u32(text: &str) -> Result<u32, RunError> {
    text.trim()
        .parse::<u32>()
        .map_err(|_| RunError::new("OperationFailed", format!("invalid numeric value: {text}")))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn has_control_characters(value: &str) -> bool {
    value
        .chars()
        .any(|character| character < ' ' || character == '\u{7f}')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UserConfigState {
    Valid,
    Missing,
    Invalid,
}

fn user_config_state(path: &Path) -> UserConfigState {
    match std::fs::read_to_string(path) {
        Err(_) => UserConfigState::Missing,
        Ok(text) => match beecodeai_desktop_protocol::parse_computer_config(&text) {
            Ok(_) => UserConfigState::Valid,
            Err(_) => UserConfigState::Invalid,
        },
    }
}

#[derive(Debug)]
pub struct HealResult {
    pub healed: bool,
    pub reason: String,
}

pub fn heal_user_config(
    paths: &DesktopPaths,
    resolved: &ResolvedConnection,
    account: Option<&InstallAccount>,
) -> Result<HealResult, RunError> {
    let state = user_config_state(&paths.user_config_path);
    if state == UserConfigState::Valid {
        return Ok(HealResult {
            healed: false,
            reason: "user config valid".to_owned(),
        });
    }
    if resolved.source != "root" {
        return Ok(HealResult {
            healed: false,
            reason: "no root connection copy available".to_owned(),
        });
    }
    let Some(account) = account else {
        return Ok(HealResult {
            healed: false,
            reason: "install account unavailable".to_owned(),
        });
    };
    ensure_owned_data_root(&paths.data_root, account.uid, account.gid)?;
    write_canonical_config(
        &paths.user_config_path,
        &resolved.connection,
        account.uid,
        account.gid,
    )?;
    let reason = if state == UserConfigState::Missing {
        "user config was missing"
    } else {
        "user config was invalid"
    };
    Ok(HealResult {
        healed: true,
        reason: reason.to_owned(),
    })
}

/// 对齐 ensureOwnedDataRoot：不能是 symlink、必须是目录、chown 安装用户。
fn ensure_owned_data_root(root: &Path, uid: u32, gid: u32) -> Result<(), RunError> {
    let metadata = match std::fs::symlink_metadata(root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(root).map_err(|error| {
                RunError::new(
                    "ConfigHealFailed",
                    format!("create {} failed: {error}", root.display()),
                )
            })?;
            std::fs::symlink_metadata(root).map_err(|error| {
                RunError::new(
                    "ConfigHealFailed",
                    format!("stat {} failed: {error}", root.display()),
                )
            })?
        }
        Err(error) => {
            return Err(RunError::new(
                "ConfigHealFailed",
                format!("stat {} failed: {error}", root.display()),
            ))
        }
    };
    if metadata.file_type().is_symlink() {
        return Err(RunError::new(
            "ConfigHealFailed",
            "data root must not be a symbolic link",
        ));
    }
    if !metadata.is_dir() {
        return Err(RunError::new(
            "ConfigHealFailed",
            "data root must be a directory",
        ));
    }
    fsops::chown_if_privileged(root, uid, gid)?;
    Ok(())
}

/// 字段顺序与 TS `parseBaseConfig` 一致：computerId / serverUrl / computerToken。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalConfig<'a> {
    computer_id: u64,
    server_url: &'a str,
    computer_token: &'a str,
}

fn write_canonical_config(
    path: &Path,
    connection: &DesktopConnection,
    uid: u32,
    gid: u32,
) -> Result<(), RunError> {
    let config = CanonicalConfig {
        computer_id: connection.computer_id,
        server_url: &connection.server_url,
        computer_token: &connection.computer_token,
    };
    let mut content = serde_json::to_string(&config).map_err(|error| {
        RunError::new(
            "ConfigHealFailed",
            format!("serialize config failed: {error}"),
        )
    })?;
    content.push('\n');
    fsops::write_file_atomic(path, content.as_bytes(), 0o600, Some((uid, gid)))
        .map_err(|error| RunError::new("ConfigHealFailed", error.message))
}
#[cfg(test)]
mod tests {
    use super::{has_control_characters, parse_dscl_value, parse_u32};

    #[test]
    fn parse_dscl_value_reads_named_field() {
        let output = "NFSHomeDirectory: /Users/user\nUserShell: /bin/zsh\n";
        assert_eq!(
            parse_dscl_value(output, "NFSHomeDirectory").as_deref(),
            Some("/Users/user")
        );
        assert_eq!(
            parse_dscl_value(output, "UserShell").as_deref(),
            Some("/bin/zsh")
        );
        assert_eq!(parse_dscl_value(output, "Missing"), None);
    }

    #[test]
    fn parse_dscl_value_rejects_empty_marker() {
        assert_eq!(
            parse_dscl_value("NFSHomeDirectory:\n", "NFSHomeDirectory"),
            None
        );
    }

    #[test]
    fn parse_u32_trims_and_rejects_garbage() {
        assert_eq!(parse_u32(" 501\n").unwrap(), 501);
        assert!(parse_u32("root").is_err());
    }

    #[test]
    fn control_characters_are_rejected() {
        assert!(has_control_characters("a\nb"));
        assert!(has_control_characters("a\u{7f}b"));
        assert!(!has_control_characters("/Users/user"));
    }
}

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Windows 安装目录名前缀：%LOCALAPPDATA%/BeeCodeAI-<代号>。
const WINDOWS_INSTALL_DIR_PREFIX: &str = "BeeCodeAI-";
/// Velopack 桌面目录名前缀：%LOCALAPPDATA%/BeeCodeAI-Desktop-<代号>。
#[allow(dead_code)]
const WINDOWS_DESKTOP_DIR_PREFIX: &str = "BeeCodeAI-Desktop-";

/// 编译期烧入的部署代号（build-windows.mjs 注入 BEECODEAI_DEPLOYMENT）。
/// Windows 桌面以它为主要身份，避免被陈旧机器级 BEECODEAI_ENV 误导（父提案 §4.5）。
#[allow(dead_code)]
const BURNED_DEPLOYMENT: Option<&str> = option_env!("BEECODEAI_DEPLOYMENT");

/// --deployment <code> 显式覆盖（仅 dev/test；release 打包不传）。
static DEPLOYMENT_OVERRIDE: OnceLock<String> = OnceLock::new();

pub fn set_deployment_override(code: &str) {
    let _ = DEPLOYMENT_OVERRIDE.set(code.to_owned());
}

/// 当前部署代号；解析失败时按 prod 处理（与桌面控制面现有兜底一致）。
///
/// 正常启动时 `main` 会先校验部署代号；这里的兜底只服务测试/开发环境的调用。
pub fn deployment_or_prod() -> String {
    deployment().unwrap_or_else(|_| "prod".to_owned())
}

pub fn app_root() -> PathBuf {
    env::current_exe()
        .expect("desktop executable path is available")
        .parent()
        .expect("desktop executable has a parent directory")
        .to_path_buf()
}

fn local_app_data() -> Option<PathBuf> {
    env::var_os("LOCALAPPDATA").map(PathBuf::from)
}

#[allow(dead_code)]
fn windows_daemon_dir_in(base: &Path, deployment: &str) -> PathBuf {
    base.join(format!("{WINDOWS_INSTALL_DIR_PREFIX}{deployment}"))
}

#[allow(dead_code)]
fn windows_desktop_dir_in(base: &Path, deployment: &str) -> PathBuf {
    base.join(format!("{WINDOWS_DESKTOP_DIR_PREFIX}{deployment}"))
}

/// Windows daemon 安装目录：%LOCALAPPDATA%\\BeeCodeAI-<代号>（稳定，desktop/sync 升级）。
pub fn windows_daemon_dir(deployment: &str) -> PathBuf {
    windows_daemon_dir_in(&local_app_data().unwrap_or_else(app_root), deployment)
}

/// Windows Velopack 桌面目录：%LOCALAPPDATA%\\BeeCodeAI-Desktop-<代号>。
#[allow(dead_code)]
pub fn windows_desktop_dir(deployment: &str) -> PathBuf {
    windows_desktop_dir_in(&local_app_data().unwrap_or_else(app_root), deployment)
}

/// Windows daemon 可执行文件（固定路径，不随桌面更新变化）。
#[allow(dead_code)]
pub fn windows_daemon_executable(deployment: &str) -> PathBuf {
    windows_daemon_dir(deployment).join("beecodeai.exe")
}

/// Windows 桌面 host 可执行文件（Velopack current 内）。
#[allow(dead_code)]
pub fn windows_desktop_executable(deployment: &str) -> PathBuf {
    windows_desktop_executable_in(&local_app_data().unwrap_or_else(app_root), deployment)
}

#[allow(dead_code)]
fn windows_desktop_executable_in(base: &Path, deployment: &str) -> PathBuf {
    windows_desktop_dir_in(base, deployment)
        .join("current")
        .join("beecodeai-desktop.exe")
}

/// 由 Windows host / GUI 使用；Linux/macOS headless 下未被引用。
#[allow(dead_code)]
pub fn quit_marker_path() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(code) = deployment() {
            return windows_daemon_dir(&code).join(".quit");
        }
    }
    app_root().join(".quit")
}

/// 由 Windows host / GUI 使用；Linux/macOS headless 下未被引用。
#[allow(dead_code)]
pub fn adjacent_daemon() -> PathBuf {
    // 与 daemon 发布产物同名：Windows 是 beecodeai.exe，其他平台是 beecodeai。
    let name = if cfg!(windows) {
        "beecodeai.exe"
    } else {
        "beecodeai"
    };
    #[cfg(windows)]
    if let Ok(code) = deployment() {
        // Velopack 下桌面与 daemon 不同目录：固定 daemon 路径（父提案 §4.5）。
        return windows_daemon_executable(&code);
    }
    // Linux/macOS 安装后 daemon 位于本部署数据根 bin/ 下（桌面不一定与它同目录）；
    // 优先用已安装的部署二进制，找不到再回退到与桌面同目录的发布布局。
    #[cfg(not(windows))]
    if let Ok(code) = deployment() {
        if let Some(installed) = data_root_for(&code).map(|root| root.join("bin").join(name)) {
            if installed.is_file() {
                return installed;
            }
        }
    }
    env::current_exe()
        .expect("desktop executable path is available")
        .with_file_name(name)
}

/// 校验部署代号：小写字母/数字/连字符，首字符为字母或数字，长度 1..=31。
pub fn valid_deployment_code(code: &str) -> bool {
    let bytes = code.as_bytes();
    if bytes.is_empty() || bytes.len() > 31 {
        return false;
    }
    let first = bytes[0] as char;
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|byte| matches!(*byte as char, 'a'..='z' | '0'..='9' | '-'))
}

fn normalize_deployment(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let code = raw.to_ascii_lowercase();
    if valid_deployment_code(&code) {
        Ok(Some(code))
    } else {
        Err(format!(
            "非法部署代号 \"{raw}\"：仅允许小写字母/数字/连字符，首字符为字母或数字，长度 1..=31"
        ))
    }
}

/// 从安装目录名 BeeCodeAI-<代号> 推导部署代号；不是该形态或代号非法时返回 None。
pub fn deployment_from_install_dir_name(name: Option<&str>) -> Option<String> {
    let code = name?
        .strip_prefix(WINDOWS_INSTALL_DIR_PREFIX)?
        .trim()
        .to_ascii_lowercase();
    valid_deployment_code(&code).then_some(code)
}

/// 解析本部署代号（旧逻辑：安装目录 marker → 显式 BEECODEAI_ENV → 安装目录名）。
pub fn hosted_deployment(
    marker: Option<&str>,
    env: Option<&str>,
    install_dir_name: Option<&str>,
) -> Result<String, String> {
    let from_marker = normalize_deployment(marker)?;
    let from_env = normalize_deployment(env)?;
    let from_dir = deployment_from_install_dir_name(install_dir_name);
    if let (Some(marker_code), Some(dir_code)) = (&from_marker, &from_dir) {
        if marker_code != dir_code {
            return Err(format!(
                "安装目录的 deployment 标记({marker_code})与目录名({dir_code})不一致，可能是手工改名或陈旧残留；请修正后重试"
            ));
        }
    }
    from_marker.or(from_env).or(from_dir).ok_or_else(|| {
        "部署代号不可用：安装目录缺少 deployment 标记、未设置 BEECODEAI_ENV，且目录名不是 BeeCodeAI-<代号>".to_owned()
    })
}

/// 解析本部署代号。
///
/// Windows（桌面/host）：--deployment 显式覆盖 → 编译期烧入；机器级
/// BEECODEAI_ENV 只用于 dev/test，且与编译期不一致时明确报错，绝不静默读错数据根。
///
/// 非 Windows（headless host）：保持 marker → env → 目录名 的既有行为。
pub fn deployment() -> Result<String, String> {
    let override_code = DEPLOYMENT_OVERRIDE.get().map(String::as_str);
    #[cfg(windows)]
    {
        windows_deployment(
            BURNED_DEPLOYMENT,
            env::var("BEECODEAI_ENV").ok().as_deref(),
            override_code,
        )
    }
    #[cfg(not(windows))]
    {
        if let Some(code) = override_code {
            return normalize_deployment(Some(code))?.ok_or_else(|| "部署代号覆盖为空".to_owned());
        }
        let root = app_root();
        let marker = fs::read_to_string(root.join("deployment")).ok();
        let env = env::var("BEECODEAI_ENV").ok();
        let dir_name = root.file_name().and_then(|name| name.to_str());
        hosted_deployment(marker.as_deref(), env.as_deref(), dir_name)
    }
}

/// Windows 部署代号解析（纯函数，跨平台可测）：--deployment 覆盖 → 编译期烧入；
/// BEECODEAI_ENV 仅兼容，且与编译期不一致时明确报错。
pub fn windows_deployment(
    burned: Option<&str>,
    env: Option<&str>,
    override_code: Option<&str>,
) -> Result<String, String> {
    if let Some(code) = override_code {
        return normalize_deployment(Some(code))?.ok_or_else(|| "部署代号覆盖为空".to_owned());
    }
    let burned = normalize_deployment(burned)?;
    let from_env = normalize_deployment(env)?;
    match (burned, from_env) {
        (Some(burned_code), Some(env_code)) if burned_code != env_code => Err(format!(
            "BEECODEAI_ENV({env_code}) 与编译期部署代号({burned_code}) 不一致：拒绝启动，避免读错数据根（请清理环境变量或使用匹配的构建）"
        )),
        (Some(burned_code), _) => Ok(burned_code),
        (None, Some(env_code)) => Ok(env_code),
        (None, None) => Err(
            "部署代号不可用：编译期未烧入 BEECODEAI_DEPLOYMENT，且未设置 BEECODEAI_ENV 或 --deployment"
                .to_owned(),
        ),
    }
}

/// 本部署数据根：~/.beecodeai-<代号>（USERPROFILE 优先，兼容 HOME）。
pub fn data_root_for(deployment: &str) -> Option<PathBuf> {
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(format!(".beecodeai-{deployment}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_paths_are_derived_from_base() {
        let base = Path::new("/base");
        assert_eq!(windows_daemon_dir_in(base, "v6"), base.join("BeeCodeAI-v6"));
        assert_eq!(
            windows_desktop_dir_in(base, "v6"),
            base.join("BeeCodeAI-Desktop-v6")
        );
        assert_eq!(
            windows_desktop_executable_in(base, "v6"),
            base.join("BeeCodeAI-Desktop-v6")
                .join("current")
                .join("beecodeai-desktop.exe")
        );
    }

    #[test]
    fn windows_deployment_prefers_override_then_burned() {
        assert_eq!(
            windows_deployment(Some("v6"), Some("v6"), Some("v7")).unwrap(),
            "v7"
        );
        assert_eq!(
            windows_deployment(Some("v6"), Some("v6"), None).unwrap(),
            "v6"
        );
        assert_eq!(windows_deployment(Some("v6"), None, None).unwrap(), "v6");
        assert_eq!(windows_deployment(None, Some("v7"), None).unwrap(), "v7");
        assert!(windows_deployment(Some("v6"), Some("v7"), None).is_err());
        assert!(windows_deployment(None, None, None).is_err());
        assert!(windows_deployment(None, None, Some("Bad Code")).is_err());
    }

    #[test]
    fn deployment_code_validation() {
        assert!(valid_deployment_code("v6"));
        assert!(valid_deployment_code("v6-test1"));
        assert!(!valid_deployment_code("-v6"));
        assert!(!valid_deployment_code("V6"));
        assert!(!valid_deployment_code(""));
        assert!(!valid_deployment_code("a".repeat(32).as_str()));
    }

    #[test]
    fn hosted_deployment_priority_and_conflict() {
        assert_eq!(
            hosted_deployment(Some("v6"), Some("v7"), Some("BeeCodeAI-v6")).unwrap(),
            "v6"
        );
        assert_eq!(
            hosted_deployment(None, Some("v7"), Some("BeeCodeAI-v7")).unwrap(),
            "v7"
        );
        assert_eq!(
            hosted_deployment(None, None, Some("BeeCodeAI-v8")).unwrap(),
            "v8"
        );
        assert!(hosted_deployment(Some("v6"), None, Some("BeeCodeAI-v7")).is_err());
        assert!(hosted_deployment(None, None, None).is_err());
    }

    #[test]
    fn deployment_from_dir_name() {
        assert_eq!(
            deployment_from_install_dir_name(Some("BeeCodeAI-v6")).as_deref(),
            Some("v6")
        );
        assert_eq!(deployment_from_install_dir_name(Some("Other-v6")), None);
    }
}

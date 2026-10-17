use std::env;
use std::fs;
use std::path::PathBuf;

/// Windows 安装目录名前缀：%LOCALAPPDATA%/BeeCodeAI-<代号>。
const WINDOWS_INSTALL_DIR_PREFIX: &str = "BeeCodeAI-";

pub fn app_root() -> PathBuf {
    env::current_exe()
        .expect("desktop executable path is available")
        .parent()
        .expect("desktop executable has a parent directory")
        .to_path_buf()
}

/// 由 Windows host / GUI 使用；Linux/macOS headless 下未被引用。
#[allow(dead_code)]
pub fn quit_marker_path() -> PathBuf {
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

/// 从安装目录名 BeeCodeAI-<代号> 推导部署代号；不是该形态或代号非法时返回 None。
pub fn deployment_from_install_dir_name(name: Option<&str>) -> Option<String> {
    let code = name?
        .strip_prefix(WINDOWS_INSTALL_DIR_PREFIX)?
        .trim()
        .to_ascii_lowercase();
    valid_deployment_code(&code).then_some(code)
}

/// 解析本部署代号：安装目录 marker 优先，其次显式 BEECODEAI_ENV，最后安装目录名。
pub fn hosted_deployment(
    marker: Option<&str>,
    env: Option<&str>,
    install_dir_name: Option<&str>,
) -> Result<String, String> {
    fn normalize(value: Option<&str>) -> Result<Option<String>, String> {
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
    let from_marker = normalize(marker)?;
    let from_env = normalize(env)?;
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

pub fn deployment() -> Result<String, String> {
    let root = app_root();
    let marker = fs::read_to_string(root.join("deployment")).ok();
    let env = env::var("BEECODEAI_ENV").ok();
    let dir_name = root.file_name().and_then(|name| name.to_str());
    hosted_deployment(marker.as_deref(), env.as_deref(), dir_name)
}

/// 本部署数据根：~/.beecodeai-<代号>（USERPROFILE 优先，兼容 HOME）。
pub fn data_root_for(deployment: &str) -> Option<PathBuf> {
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(format!(".beecodeai-{deployment}")))
}

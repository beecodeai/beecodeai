//! Windows 桌面端设置文件（与 daemon TS 侧 `windows-desktop-settings.ts` 共用 schema）。
//!
//! `keepAwake` 由 Windows 桌面端读取并持有/释放电源请求；`runAsAdmin` 由 daemon
//! install/inspect 读取以决定任务 RunLevel。读路径不得写文件：设置缺失时由调用方
//! 按当前任务 RunLevel 推导，迁移落盘只发生在 daemon install 或用户显式切换。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    #[serde(default = "default_true")]
    pub keep_awake: bool,
    #[serde(default)]
    pub run_as_admin: bool,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            keep_awake: true,
            run_as_admin: false,
        }
    }
}

/// 磁盘上的原始形状：两个字段都是 Option，用来区分「没写」与「写了 false」。
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDesktopSettings {
    pub keep_awake: Option<bool>,
    pub run_as_admin: Option<bool>,
}

fn default_true() -> bool {
    true
}

pub fn settings_path(data_root: &Path) -> PathBuf {
    data_root.join("desktop-settings.json")
}

/// 缺失/损坏返回 None；存在但没写 runAsAdmin 时返回对象，由调用方按任务推导。
pub fn read_stored(data_root: &Path) -> Option<StoredDesktopSettings> {
    let text = fs::read_to_string(settings_path(data_root)).ok()?;
    serde_json::from_str::<StoredDesktopSettings>(&text).ok()
}

pub fn read(data_root: &Path) -> DesktopSettings {
    let stored = read_stored(data_root);
    DesktopSettings {
        keep_awake: stored
            .as_ref()
            .and_then(|settings| settings.keep_awake)
            .unwrap_or(true),
        run_as_admin: stored
            .as_ref()
            .and_then(|settings| settings.run_as_admin)
            .unwrap_or(false),
    }
}

/// 原子替换；只在 daemon install 迁移或用户显式切换时调用。
pub fn write(data_root: &Path, settings: DesktopSettings) -> Result<(), String> {
    let path = settings_path(data_root);
    let parent = path
        .parent()
        .ok_or_else(|| "host settings path has no parent".to_owned())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let text = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
    let result = (|| -> std::io::Result<()> {
        fs::write(&temp, text)?;
        #[cfg(windows)]
        if path.exists() {
            // Windows rename 不覆盖已存在目标；删除窗口内读方会按默认值处理（安全方向）。
            let _ = fs::remove_file(&path);
        }
        fs::rename(&temp, &path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|error| format!("write {} failed: {error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::{read, read_stored, settings_path, write, DesktopSettings};
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "beecodeai-desktop-settings-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn missing_file_defaults_to_keep_awake_and_no_admin() {
        let root = temp_root();
        assert_eq!(read(&root), DesktopSettings::default());
        assert!(read(&root).keep_awake);
        assert!(!read(&root).run_as_admin);
        assert_eq!(read_stored(&root), None);
    }

    #[test]
    fn round_trips_both_fields() {
        let root = temp_root();
        write(
            &root,
            DesktopSettings {
                keep_awake: false,
                run_as_admin: true,
            },
        )
        .expect("write");
        assert_eq!(
            read(&root),
            DesktopSettings {
                keep_awake: false,
                run_as_admin: true
            }
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn invalid_json_defaults_safely() {
        let root = temp_root();
        fs::create_dir_all(&root).expect("mkdir");
        fs::write(settings_path(&root), "{not json").expect("write");
        assert!(read(&root).keep_awake);
        assert!(!read(&root).run_as_admin);
        let _ = fs::remove_dir_all(&root);
    }
}

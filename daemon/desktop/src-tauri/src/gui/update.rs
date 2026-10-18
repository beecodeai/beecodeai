//! 控制面「桌面更新」：Velopack 官方 SDK 的手动检查/下载/安装封装。
//!
//! 设计要点（父提案 §3.2/§3.9）：
//! - 不做自动升级：启动时 set_auto_apply_on_startup(false)（见 main.rs），这里只响应用户点击。
//! - 下载与安装分离，便于验收「下载后不安装、重启不自动应用」。
//! - update_apply 先停 daemon 并确认停止，再 apply（不依赖更新器杀 current 内进程）。

use std::time::{Duration, Instant};

use velopack::{sources, UpdateCheck, UpdateManager};

use crate::host::paths::deployment;

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub current_version: String,
    pub pending_version: Option<String>,
    pub supported: bool,
    pub reason: Option<String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available_version: Option<String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadResult {
    pub version: String,
}

fn open_local_manager() -> Result<UpdateManager, String> {
    UpdateManager::new(sources::NoneSource {}, None, None).map_err(|error| error.to_string())
}

fn validate_feed_url(url: &str) -> Result<(), String> {
    let lowered = url.trim().to_ascii_lowercase();
    if lowered.starts_with("http://") || lowered.starts_with("https://") {
        Ok(())
    } else {
        Err("更新源仅支持 http/https".to_owned())
    }
}

/// 解析 update feed base：env 覆盖 → daemon 已配置的 Server URL + 稳定目录。
fn feed_url() -> Result<String, String> {
    if let Ok(value) = std::env::var("BEECODEAI_DESKTOP_UPDATE_URL") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            validate_feed_url(trimmed)?;
            return Ok(trimmed.trim_end_matches('/').to_owned());
        }
    }
    let probe = super::current_probe();
    let server = probe
        .server_url
        .ok_or_else(|| "未配置 Server，无法检查更新".to_owned())?;
    let deployment_code = deployment()?;
    let url = format!(
        "{}/dl/desktop/{}",
        server.trim_end_matches('/'),
        deployment_code
    );
    validate_feed_url(&url)?;
    Ok(url)
}

fn open_http_manager() -> Result<UpdateManager, String> {
    let url = feed_url()?;
    UpdateManager::new(sources::HttpSource::new(url), None, None).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn update_status() -> Result<UpdateStatus, String> {
    tauri::async_runtime::spawn_blocking(|| match open_local_manager() {
        Ok(manager) => Ok(UpdateStatus {
            current_version: manager.get_current_version_as_string(),
            pending_version: manager
                .get_update_pending_restart()
                .map(|asset| asset.Version),
            supported: true,
            reason: None,
        }),
        Err(error) => Ok(UpdateStatus {
            current_version: String::new(),
            pending_version: None,
            supported: false,
            reason: Some(format!("当前为开发构建，不支持检查更新（{error}）")),
        }),
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn update_check() -> Result<UpdateCheckResult, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let manager = open_http_manager()?;
        match manager
            .check_for_updates()
            .map_err(|error| error.to_string())?
        {
            UpdateCheck::UpdateAvailable(update) => Ok(UpdateCheckResult {
                available_version: Some(update.TargetFullRelease.Version),
            }),
            _ => Ok(UpdateCheckResult {
                available_version: None,
            }),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn update_download() -> Result<UpdateDownloadResult, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let manager = open_http_manager()?;
        let update = match manager
            .check_for_updates()
            .map_err(|error| error.to_string())?
        {
            UpdateCheck::UpdateAvailable(update) => update,
            _ => return Err("已是最新版本".to_owned()),
        };
        let version = update.TargetFullRelease.Version.clone();
        manager
            .download_updates(&update, None)
            .map_err(|error| error.to_string())?;
        Ok(UpdateDownloadResult { version })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn update_apply() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        // 1) 停 daemon（CLI 内部 schtasks /End + 等健康 false）。
        super::stop_daemon()?;
        // 2) 有界确认 daemon 已停，给 host 进程退出/文件锁释放留时间。
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if !super::current_probe().healthy {
                break;
            }
            if Instant::now() >= deadline {
                return Err("Daemon 未在 15 秒内停止，已取消安装".to_owned());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        std::thread::sleep(Duration::from_millis(1500));
        // 3) 应用已下载更新；成功后进程退出，不会返回。
        let manager = open_local_manager()?;
        let asset = manager
            .get_update_pending_restart()
            .ok_or_else(|| "没有已下载的更新，请先下载更新".to_owned())?;
        manager
            .apply_updates_and_restart(&asset)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

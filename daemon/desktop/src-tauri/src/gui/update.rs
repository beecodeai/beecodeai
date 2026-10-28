//! 控制面「桌面更新」：Velopack 官方 SDK 的手动检查/下载/安装封装。
//!
//! 设计要点（父提案 §3.2/§3.9）：
//! - 不做自动升级：启动时 set_auto_apply_on_startup(false)（见 main.rs），这里只响应用户点击。
//! - 下载与安装分离，便于验收「下载后不安装、重启不自动应用」。
//! - update_apply 仅在已配置时停 daemon，并确认健康 false 且任务非 Running 后再 apply。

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
    /// feed 是否可用（env 覆盖或 Server URL 已配置）；UI 据此决定是否渲染按钮。
    pub feed_configured: bool,
    pub feed_reason: Option<String>,
    /// 更新源不可用的原因类别：missing（没配 Server）/ invalid（地址不合法）。
    pub feed_error_kind: Option<String>,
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

/// 更新源不可用：`kind` 供界面选文案（missing / invalid），`message` 只给日志。
#[derive(Debug)]
struct FeedError {
    kind: &'static str,
    message: &'static str,
}

impl FeedError {
    fn missing() -> Self {
        Self {
            kind: "missing",
            message: "没有读到服务器地址，暂时无法检查更新",
        }
    }

    fn invalid() -> Self {
        Self {
            kind: "invalid",
            message: "更新源地址无效，无法检查更新",
        }
    }
}

fn validate_feed_url(url: &str) -> Result<(), FeedError> {
    let lowered = url.trim().to_ascii_lowercase();
    if lowered.starts_with("http://") || lowered.starts_with("https://") {
        Ok(())
    } else {
        Err(FeedError::invalid())
    }
}

fn compose_feed_url(server_url: &str, build_id: &str) -> String {
    format!("{}/dl/{}", server_url.trim_end_matches('/'), build_id)
}

/// 纯解析：env 覆盖 → Server URL + 稳定目录；缺 Server 明确失败（UI 据此不渲染按钮）。
fn resolve_feed_url(
    env_value: Option<&str>,
    server_url: Option<&str>,
    build_id: Option<&str>,
) -> Result<String, FeedError> {
    if let Some(value) = env_value.map(str::trim).filter(|value| !value.is_empty()) {
        validate_feed_url(value)?;
        return Ok(value.trim_end_matches('/').to_owned());
    }
    let server = server_url
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(FeedError::missing)?;
    let build_id = build_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(FeedError::missing)?;
    let url = compose_feed_url(server, build_id);
    validate_feed_url(&url)?;
    Ok(url)
}

fn feed_url() -> Result<String, FeedError> {
    let env_value = std::env::var("BEECODEAI_DESKTOP_UPDATE_URL").ok();
    let server_url = super::current_probe().server_url;
    let build_id = super::current_probe().build_id;
    resolve_feed_url(env_value.as_deref(), server_url.as_deref(), build_id.as_deref())
}

fn feed_status() -> Result<(), FeedError> {
    feed_url().map(|_| ())
}

fn open_http_manager() -> Result<UpdateManager, String> {
    let url = feed_url().map_err(|error| error.message.to_owned())?;
    UpdateManager::new(sources::HttpSource::new(url), None, None).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn update_status() -> Result<UpdateStatus, String> {
    tauri::async_runtime::spawn_blocking(|| match open_local_manager() {
        Ok(manager) => {
            let feed = feed_status();
            let feed_error = feed.as_ref().err();
            Ok(UpdateStatus {
                current_version: manager.get_current_version_as_string(),
                pending_version: manager
                    .get_update_pending_restart()
                    .map(|asset| asset.Version),
                supported: true,
                reason: None,
                feed_configured: feed.is_ok(),
                feed_reason: feed_error.map(|error| error.message.to_owned()),
                feed_error_kind: feed_error.map(|error| error.kind.to_owned()),
            })
        }
        Err(_error) => Ok(UpdateStatus {
            current_version: String::new(),
            pending_version: None,
            supported: false,
            reason: Some("当前是开发构建，不能自动更新".to_owned()),
            feed_configured: false,
            feed_reason: None,
            feed_error_kind: None,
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
        // 0) 先确认有已下载更新，避免没有包时也去停 Daemon。
        let manager = open_local_manager()?;
        let asset = manager
            .get_update_pending_restart()
            .ok_or_else(|| "还没有下载更新，请先下载".to_owned())?;
        // 持 lifecycle_lock 覆盖 stop→确认→apply，避免另一个 start 插进来。
        let _guard = super::lifecycle_lock()
            .lock()
            .map_err(|_| "lifecycle lock poisoned".to_owned())?;
        // 1) 已配置才停 daemon：未配置/配置被清掉时 CLI 会失败，不该阻断安装（v3.1 §3.2）。
        if super::current_probe().configured {
            super::stop_daemon_locked()?;
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                let healthy = super::current_probe().healthy;
                // None = 未确认，继续轮询到超时；不能当非 Running 直接放行。
                let running = match super::daemon_task_state() {
                    Some(state) => state == "Running",
                    None => true,
                };
                if !healthy && !running {
                    break;
                }
                if Instant::now() >= deadline {
                    return Err("守护进程没有在 15 秒内停止，安装已取消".to_owned());
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            // 给 host 进程退出/文件锁释放留时间。
            std::thread::sleep(Duration::from_millis(1500));
        }
        // 2) 应用已下载更新；成功后进程退出，不会返回。
        manager
            .apply_updates_and_restart(&asset)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{compose_feed_url, resolve_feed_url, validate_feed_url};

    #[test]
    fn feed_url_prefers_env_and_trims_slash() {
        assert_eq!(
            resolve_feed_url(Some("http://h/dl/v6/"), None, None).unwrap(),
            "http://h/dl/v6"
        );
    }

    #[test]
    fn feed_url_composes_from_server() {
        assert_eq!(
            compose_feed_url("http://h:9630/", "v6"),
            "http://h:9630/dl/v6"
        );
        assert_eq!(
            resolve_feed_url(None, Some("http://h:9630/"), Some("v6")).unwrap(),
            "http://h:9630/dl/v6"
        );
    }

    #[test]
    fn feed_url_requires_server() {
        assert!(resolve_feed_url(None, None, Some("v6")).is_err());
        assert!(resolve_feed_url(Some("  "), Some("  "), Some("v6")).is_err());
    }

    #[test]
    fn feed_url_rejects_non_http() {
        assert!(validate_feed_url("file:///tmp/feed").is_err());
        assert!(validate_feed_url("https://h/dl").is_ok());
    }
}

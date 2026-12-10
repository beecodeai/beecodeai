//! Tauri 命令：daemon 状态、安装配置、桌面设置与服务生命周期。
//!
//! 来源：拆分前的 `gui/mod.rs` 第 495–813 行，逐行搬移，未改行为。

use std::path::Path;
use std::time::Duration;

use crate::desktop::paths::{data_root_for, deployment};
#[cfg(windows)]
use crate::desktop::settings;

use super::*;
use super::daemon_cli::{
    installed_daemon_build_id, resolved_run_as_admin, run_daemon_cli_with_timeout,
    run_daemon_lifecycle, DAEMON_ACTION_TIMEOUT,
};
// macOS 的 save_config 也走系统授权安装（run_daemon_install_elevated），导入不能只看 windows。
#[cfg(any(windows, target_os = "macos"))]
use super::daemon_cli::run_daemon_install_elevated;
#[cfg(windows)]
use super::daemon_cli::{current_data_root, ensure_daemon_build_matches, run_daemon_cli_elevated};
#[tauri::command(async)]
pub(crate) fn status() -> Result<UiStatus, String> {
    let probe = current_probe();
    // 运行中的接入器上报优先；未运行时读已安装二进制的版本，未配置态也能显示。
    let daemon_build_id = probe.build_id.clone().or_else(installed_daemon_build_id);
    let output = serde_json::json!({
        "health": probe.healthy,
        "taskState": if probe.healthy || probe.runtime_present { "Running" } else { "Ready" },
        "instanceId": probe.instance_id,
        "buildId": probe.build_id,
    })
    .to_string();
    Ok(UiStatus {
        configured: probe.configured,
        server_url: probe.server_url,
        computer_id: probe.computer_id,
        output,
        register_state: probe.register_state,
        startup_error: startup_error().lock().ok().and_then(|value| value.clone()),
        elevated: probe.elevated,
        daemon_build_id,
    })
}

#[tauri::command(async)]
pub(crate) fn save_config(daemon_install_config: String) -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    let daemon_install_config = daemon_install_config.trim();
    if daemon_install_config.is_empty() {
        return Err("配置码不能为空".to_owned());
    }
    // macOS 一律走系统授权弹窗：安装要写 /Library/LaunchDaemons 与 system 域 launchctl，
    // 参数由 run_daemon_install_elevated 统一组装，这里不再重复解析。
    #[cfg(not(target_os = "macos"))]
    let deployment = deployment()?;
    // --desktop-executable 显式指定桌面端来源，避免无 Velopack current 时取不到/装错。
    #[cfg(not(target_os = "macos"))]
    let host_executable = std::env::current_exe().map_err(|error| error.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let host_executable = host_executable.to_string_lossy().into_owned();
    #[cfg(not(target_os = "macos"))]
    let run_as_admin = resolved_run_as_admin()?;
    #[cfg(windows)]
    if run_as_admin {
        if !crate::windows_desktop::current_user_is_admin() {
            return Err(ADMIN_TASK_REQUIRES_ADMIN_MESSAGE.to_owned());
        }
        ensure_daemon_build_matches()?;
    }
    #[cfg(windows)]
    let result = if run_as_admin {
        run_daemon_install_elevated(Some(daemon_install_config))?
    } else {
        run_daemon_cli_with_timeout(
            &[
                "daemon",
                "install",
                "--config",
                daemon_install_config,
                "--deployment",
                deployment.as_str(),
                "--desktop-executable",
                host_executable.as_str(),
            ],
            DAEMON_ACTION_TIMEOUT,
        )?
    };
    #[cfg(target_os = "macos")]
    let result = run_daemon_install_elevated(Some(daemon_install_config))?;
    #[cfg(not(any(windows, target_os = "macos")))]
    let result = {
        let _ = run_as_admin;
        run_daemon_cli_with_timeout(
            &[
                "daemon",
                "install",
                "--config",
                daemon_install_config,
                "--deployment",
                deployment.as_str(),
                "--desktop-executable",
                host_executable.as_str(),
            ],
            DAEMON_ACTION_TIMEOUT,
        )?
    };
    wait_for_health()?;
    if let Ok(mut error) = startup_error().lock() {
        *error = None;
    }
    Ok(result)
}

const ADMIN_REQUIRED_MESSAGE: &str =
    "这个 Windows 账号不是管理员，无法切换管理员模式。请让管理员把这个账号加入管理员组。";
const ADMIN_TASK_REQUIRES_ADMIN_MESSAGE: &str =
    "接入器需要管理员权限，但这个 Windows 账号不是管理员。请让管理员把这个账号加入管理员组。";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopSettingsView {
    supported: bool,
    keep_awake: bool,
    run_as_admin: bool,
    can_run_as_admin: bool,
}

/// 读路径：设置缺失时由当前任务 RunLevel 推导管理员模式，不写文件。
#[tauri::command(async)]
pub(crate) fn desktop_settings() -> Result<DesktopSettingsView, String> {
    #[cfg(windows)]
    {
        let root = current_data_root()?;
        let current = settings::read(&root);
        return Ok(DesktopSettingsView {
            supported: true,
            keep_awake: current.keep_awake,
            run_as_admin: resolved_run_as_admin()?,
            can_run_as_admin: crate::windows_desktop::current_user_is_admin(),
        });
    }
    #[cfg(not(windows))]
    {
        Ok(DesktopSettingsView {
            supported: false,
            keep_awake: true,
            run_as_admin: false,
            can_run_as_admin: false,
        })
    }
}

#[tauri::command(async)]
pub(crate) fn set_keep_awake(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let root = current_data_root()?;
        let mut current = settings::read(&root);
        current.keep_awake = enabled;
        // 保留有效的管理员模式，避免只改 keepAwake 时把已有 Highest 部署写成 false。
        current.run_as_admin = resolved_run_as_admin()?;
        return settings::write(&root, current);
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("仅 Windows 支持保持系统唤醒".to_owned())
    }
}

#[tauri::command(async)]
pub(crate) fn set_run_as_admin(enabled: bool) -> Result<String, String> {
    #[cfg(windows)]
    {
        let _guard = lifecycle_lock()
            .lock()
            .map_err(|_| "lifecycle lock poisoned".to_owned())?;
        if !crate::windows_desktop::current_user_is_admin() {
            return Err(ADMIN_REQUIRED_MESSAGE.to_owned());
        }
        let root = current_data_root()?;
        let mut previous = settings::read(&root);
        previous.run_as_admin = resolved_run_as_admin()?;
        if previous.run_as_admin == enabled {
            return Ok("管理员模式未变化".to_owned());
        }
        settings::write(
            &root,
            settings::DesktopSettings {
                run_as_admin: enabled,
                ..previous
            },
        )?;
        if let Err(error) = ensure_daemon_build_matches() {
            let _ = settings::write(&root, previous);
            return Err(error);
        }
        match run_daemon_install_elevated(None) {
            Ok(result) => {
                wait_for_health()?;
                if let Ok(mut error) = startup_error().lock() {
                    *error = None;
                }
                Ok(result)
            }
            Err(error) => {
                let _ = settings::write(&root, previous);
                Err(error)
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("仅 Windows 支持管理员模式".to_owned())
    }
}

#[tauri::command(async)]
pub(crate) fn restart_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    let result = run_daemon_lifecycle(&["daemon", "restart"], "重启")?;
    wait_for_health()?;
    if let Ok(mut error) = startup_error().lock() {
        *error = None;
    }
    Ok(result)
}

#[tauri::command(async)]
pub(crate) fn start_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    run_daemon_lifecycle(&["daemon", "start"], "启动")
}

#[tauri::command(async)]
pub(crate) fn stop_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    stop_daemon_locked()
}

/// 已持有 lifecycle_lock 时的停止入口（update_apply 覆盖 stop→确认→apply 窗口）。
pub(crate) fn stop_daemon_locked() -> Result<String, String> {
    run_daemon_lifecycle(&["daemon", "stop"], "停止")
}

/// 卸载接入器：删除计划任务/服务，并清掉配置与运行状态，让 configured 回到 false。
///
/// 先走非提权：同用户注册的任务和进程通常能直接删（win24-test 的 Highest 任务实测成功）；
/// 只有被拒绝时才走 runas。两条都失败时由调用方停在本页，不假装已卸载。
#[tauri::command(async)]
pub(crate) fn uninstall_daemon() -> Result<(), String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    #[cfg(windows)]
    {
        match run_daemon_cli_with_timeout(&["daemon", "uninstall"], DAEMON_ACTION_TIMEOUT) {
            Ok(_) => {}
            Err(plain) => {
                run_daemon_cli_elevated(&["daemon".to_owned(), "uninstall".to_owned()], "卸载")
                    .map_err(|elevated| format!("{plain}；提权卸载失败：{elevated}"))?;
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        // macOS 卸载要 bootout system 域并删 root-owned plist，必须提权。
        run_daemon_lifecycle(&["daemon", "uninstall"], "卸载")?;
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        run_daemon_cli_with_timeout(&["daemon", "uninstall"], DAEMON_ACTION_TIMEOUT)?;
    }
    clear_daemon_state()?;
    Ok(())
}

/// 删除接入器配置与运行状态；文件不存在视为已清理（幂等）。
fn clear_daemon_state() -> Result<(), String> {
    let Some(data_root) = deployment().ok().and_then(|value| data_root_for(&value)) else {
        return Ok(());
    };
    clear_daemon_state_in(&data_root)
}

fn clear_daemon_state_in(data_root: &Path) -> Result<(), String> {
    for name in ["daemon-config.json", "daemon.runtime.json"] {
        let path = data_root.join(name);
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("清理 {} 失败：{error}", path.display())),
        }
    }
    Ok(())
}

fn wait_for_health() -> Result<(), String> {
    for _ in 0..120 {
        if current_probe().healthy {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err("Daemon health did not become ready within 30 seconds".to_owned())
}

pub(crate) fn start_configured_daemon() -> Result<(), String> {
    if !should_start_configured_daemon(false, quit_requested()) {
        return Ok(());
    }
    // macOS 由 launchd（RunAtLoad + KeepAlive）负责生命周期：这里再跑一次 start 会变成
    // 「一打开 APP 就弹管理员授权框」。停掉的接入器由用户点「启动」显式拉起。
    #[cfg(target_os = "macos")]
    {
        return Ok(());
    }
    // systemd 已在 install 时拉起 daemon 时 healthy 为 true，不要再跑无 TTY 的
    // daemon start（拿不到特权会写 startup_error，UI 会同时显示「运行中」和错误）。
    #[cfg(not(target_os = "macos"))]
    {
        let probe = current_probe();
        if probe.configured && !probe.healthy {
            // 已 active 的 unit 上 daemon start 需幂等；只在非 healthy 时调用。
            run_daemon_cli_with_timeout(&["daemon", "start"], DAEMON_ACTION_TIMEOUT)?;
        }
        Ok(())
    }
}


#[cfg(test)]
mod tests {
    use std::fs;

    #[test]
    fn clear_daemon_state_removes_config_and_runtime_idempotently() {
        let dir = std::env::temp_dir().join(format!(
            "beecodeai-daemon-state-{}-clear",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("daemon-config.json"), "{}").unwrap();
        fs::write(dir.join("daemon.runtime.json"), "{}").unwrap();

        super::clear_daemon_state_in(&dir).unwrap();
        assert!(!dir.join("daemon-config.json").exists());
        assert!(!dir.join("daemon.runtime.json").exists());

        // 文件已不存在时再调一次也应当成功。
        super::clear_daemon_state_in(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }
}

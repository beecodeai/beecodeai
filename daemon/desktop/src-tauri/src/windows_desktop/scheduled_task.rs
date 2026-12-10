// Windows 计划任务：schtasks 原生读写任务定义、启动修复与安装/更新 hook 对齐。

use crate::desktop::paths::quit_marker_path;
use crate::platform::hidden_command;
use beecodeai_desktop_protocol::{
    decode_scheduled_task_output, parse_task_definition, same_task_definition, TaskDefinition,
};
use std::ffi::OsStr;
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use super::candidate::{
    inspect_candidate, package_daemon_path, INSPECT_TIMEOUT, INSPECT_TIMEOUT_HOOK,
};
use super::daemon_sync::read_runtime_state;
use super::paths::{desktop_log, unique_suffix, DesktopPaths};
use super::process::{is_process_elevated, process_alive, same_build_commit};

/// 安装/更新 hook：/End 后等旧 daemon 退出（不 /Run，由 APP/登录拉起 Host）。
pub(super) const HOOK_STOP_WAIT: Duration = Duration::from_secs(2);

// Task 定义读取/恢复（schtasks 原生，零 PowerShell）

/// `schtasks /Query /TN <n> /XML` 的原始输出；任务不存在（非零退出）返回 None。
fn query_task_xml(task_name: &str) -> Result<Option<Vec<u8>>, String> {
    let output = hidden_command(OsStr::new("schtasks"))
        .args(["/Query", "/TN", task_name, "/XML"])
        .output()
        .map_err(|error| format!("schtasks spawn failed: {error}"))?;
    if !output.status.success() {
        return Ok(None);
    }
    Ok(Some(output.stdout))
}

pub(super) fn export_task_definition(task_name: &str) -> Result<Option<TaskDefinition>, String> {
    match query_task_xml(task_name)? {
        Some(output) => parse_task_definition(&output).map_err(|error| error.message),
        None => Ok(None),
    }
}

/// 只读当前任务 RunLevel；GUI 的 desktop_settings 读路径用它推导管理员开关，不写设置。
#[cfg(windows)]
pub(crate) fn task_run_level(task_name: &str) -> Option<String> {
    export_task_definition(task_name)
        .ok()
        .flatten()
        .map(|definition| definition.run_level)
}

/// 把当前任务定义原样备份到文件（恢复时按 BOM 自适应解码）；任务不存在返回 false。
pub(super) fn export_task_xml(task_name: &str, path: &Path) -> Result<bool, String> {
    let Some(output) = query_task_xml(task_name)? else {
        return Ok(false);
    };
    if parse_task_definition(&output)
        .map_err(|error| error.message)?
        .is_none()
    {
        return Ok(false);
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("no parent for {}", path.display()))?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = parent.join(format!(".{}.tmp", unique_suffix()));
    fs::write(&temporary, &output).map_err(|error| error.to_string())?;
    fs::rename(&temporary, path).map_err(|error| error.to_string())?;
    Ok(true)
}

/// 用 schtasks /Create /XML 恢复备份的任务定义（复用 register_task 的写文件/调用路径）。
pub(super) fn restore_task_xml(task_name: &str, path: &Path) -> Result<(), String> {
    let bytes =
        fs::read(path).map_err(|error| format!("read {} failed: {error}", path.display()))?;
    let content = decode_scheduled_task_output(&bytes);
    register_task(task_name, &content)
}

/// host 启动修复：用已安装 daemon 的 inspect 定义比较当前任务，不一致时重注册。
/// 只改任务定义（IdleSettings/RunLevel 等），不写 desktop-settings.json；版本门保证
/// 旧 daemon 不会把新定义写回旧值。
pub(super) fn repair_task_definition(paths: &DesktopPaths) -> Result<(), String> {
    let host_executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let inspect = inspect_candidate(
        &paths.daemon_path,
        &paths.data_root,
        &paths.bin_dir,
        &host_executable,
        INSPECT_TIMEOUT,
    )?;
    if !same_build_commit(&inspect.build_id, crate::desktop::BUILD_ID) {
        return Ok(());
    }
    let Some(expected) = inspect.service.task_definition.as_ref() else {
        return Ok(());
    };
    let Some(current) = export_task_definition(&inspect.service.name)? else {
        return Ok(());
    };
    if expected.run_level.eq_ignore_ascii_case("Highest") && !is_process_elevated() {
        return Ok(());
    }
    let user = std::env::var("USERNAME").unwrap_or_default();
    if same_task_definition(expected, &current, &user) {
        return Ok(());
    }
    register_task(&inspect.service.name, &inspect.service.content)
}

pub(super) fn register_task(task_name: &str, content: &str) -> Result<(), String> {
    // inspect content 现在是 Task Scheduler XML（UTF-16LE 带 BOM）；写临时文件后交给 schtasks /Create /XML。
    let path = std::env::temp_dir().join(format!("beecodeai-task-{}.xml", unique_suffix()));
    let mut bytes = vec![0xFFu8, 0xFEu8];
    for unit in content.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(&path, &bytes).map_err(|error| format!("write task xml failed: {error}"))?;
    let result = (|| {
        let output = hidden_command(OsStr::new("schtasks"))
            .args(["/Create", "/TN", task_name, "/XML"])
            .arg(&path)
            .arg("/F")
            .output()
            .map_err(|error| format!("schtasks spawn failed: {error}"))?;
        if !output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "schtasks /Create exited {}: {}{}",
                output
                    .status
                    .code()
                    .map_or_else(|| "?".to_owned(), |code| code.to_string()),
                stdout.trim(),
                stderr.trim()
            ));
        }
        Ok(())
    })();
    let _ = fs::remove_file(&path);
    result
}

fn schtasks(args: &[&str]) -> bool {
    hidden_command(OsStr::new("schtasks"))
        .args(args)
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// 结束旧实例并等旧 daemon 退出（≤2s），给下一次由 APP/登录启动的 Host 留干净状态。
/// 这里**不 /Run**：Velopack 安装器退出时会杀掉应用进程（实测），hook 期间起的 Host 活不到对齐完成。
fn stop_task(task: &str, data_root: &Path) {
    let previous = read_runtime_state(data_root).ok().flatten();
    let _ = schtasks(&["/End", "/TN", task]);
    if let Some(pid) = previous.and_then(|state| state.pid) {
        let deadline = Instant::now() + HOOK_STOP_WAIT;
        while process_alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

/// 安装/更新 hook：用包内 daemon 生成的任务定义把计划任务指回当前 Host，并停掉旧实例。
/// **不 /Run**：Velopack 安装器退出时会杀掉应用进程（实测），hook 期间起的 Host 活不到对齐完成；
/// 与 `--no-start` 语义一致，Host 由打开 APP（GUI daemon start）或下次登录启动，self-heal 在启动时对齐。
/// 预算（update hook 硬限 15s）：inspect ≤4s + 重注册 ~0.5s + /End ~0.1s + 等旧 daemon ≤2s ≈ 6.7s。
pub(crate) fn align_desktop_task() -> Result<String, String> {
    let paths = DesktopPaths::discover()?;
    let package = package_daemon_path();
    if !package.is_file() {
        return Err(format!("package daemon is missing: {}", package.display()));
    }
    let host = std::env::current_exe().map_err(|error| error.to_string())?;
    let inspect = inspect_candidate(
        &package,
        &paths.data_root,
        &paths.bin_dir,
        &host,
        INSPECT_TIMEOUT_HOOK,
    )?;
    let task = inspect.service.name.clone();
    let expected = inspect.service.task_definition.as_ref();
    let current = export_task_definition(&task).ok().flatten();
    let user = std::env::var("USERNAME").unwrap_or_default();
    let matches = matches!(
        (expected, &current),
        (Some(expected), Some(current)) if same_task_definition(expected, current, &user)
    );
    let highest = expected
        .map(|definition| definition.run_level.eq_ignore_ascii_case("Highest"))
        .unwrap_or(false);
    // Highest 任务由 High Host 注册/重启；Medium 上下文既不重注册，也不去停它
    // （停掉后 /Run 起不来会直接中断服务）。
    if highest && !is_process_elevated() {
        let summary = format!("align task={task} skipped reason=highest-task-needs-elevation");
        desktop_log(&paths, &summary);
        return Ok(summary);
    }
    // 先重注册：对 Running 任务覆盖定义是允许的、运行实例不受影响；失败则原样返回、服务不中断。
    // 注册在停止之前，即使后面被 hook 超时杀掉，任务定义也已是 current，下次登录/打开 APP 能拉起。
    let registered = if matches {
        false
    } else {
        register_task(&task, &inspect.service.content)?;
        true
    };
    if !paths.config_path.is_file() {
        schtasks(&["/Change", "/TN", &task, "/DISABLE"]);
        let summary = format!("align task={task} configured=false registered={registered}");
        desktop_log(&paths, &summary);
        return Ok(summary);
    }
    if quit_marker_path().is_file() {
        let summary =
            format!("align task={task} registered={registered} started=false reason=quit");
        desktop_log(&paths, &summary);
        return Ok(summary);
    }
    stop_task(&task, &paths.data_root);
    let summary =
        format!("align task={task} registered={registered} started=false reason=await-app");
    desktop_log(&paths, &summary);
    Ok(summary)
}

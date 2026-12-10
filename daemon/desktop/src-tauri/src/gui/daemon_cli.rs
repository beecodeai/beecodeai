//! Windows daemon 子命令编排：调用 `beecodeai daemon …`、提权、自启动注册与钩子。
//!
//! 来源：拆分前的 `gui/mod.rs` 第 120–494 行，逐行搬移，未改行为。

use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

#[cfg(windows)]
use crate::desktop::paths::windows_daemon_dir;
use crate::desktop::paths::{adjacent_daemon, app_root, deployment};
#[cfg(windows)]
use crate::desktop::settings;
use crate::platform::hidden_command;

use super::*;
pub(crate) const DAEMON_ACTION_TIMEOUT: Duration = Duration::from_secs(180);

/// daemon status 的 taskState（Windows 任务非 Running 判定）；失败返回 None。
pub(crate) fn daemon_task_state() -> Option<String> {
    let output =
        run_daemon_cli_with_timeout(&["daemon", "status", "--json"], Duration::from_secs(10))
            .ok()?;
    let value: serde_json::Value = serde_json::from_str(output.trim()).ok()?;
    value
        .get("taskState")
        .and_then(|value| value.as_str())
        .map(str::to_owned)
}

/// daemon CLI 的工作目录：Windows 用稳定 daemon 目录（Velopack current 不可推导），
/// 其他平台保持发布布局（app_root）——windows_daemon_dir 在非 Windows 会拼出不存在的路径。
pub(crate) fn daemon_cli_working_directory() -> std::path::PathBuf {
    #[cfg(windows)]
    {
        return deployment()
            .ok()
            .map(|code| windows_daemon_dir(&code))
            .unwrap_or_else(app_root);
    }
    #[cfg(not(windows))]
    {
        app_root()
    }
}

#[cfg(windows)]
pub(crate) fn current_data_root() -> Result<std::path::PathBuf, String> {
    let code = deployment()?;
    data_root_for(&code).ok_or_else(|| format!("找不到部署 {code} 的数据目录"))
}

/// 有效管理员模式：设置里有 boolean 用它；缺失时由当前任务 RunLevel 推导。读路径不写文件。
pub(crate) fn resolved_run_as_admin() -> Result<bool, String> {
    #[cfg(windows)]
    {
        let code = deployment()?;
        let root = current_data_root()?;
        if let Some(value) = settings::read_stored(&root).and_then(|stored| stored.run_as_admin) {
            return Ok(value);
        }
        return Ok(
            crate::windows_desktop::task_run_level(&format!("BeeCodeAI Daemon {code}"))
                .is_some_and(|level| level.eq_ignore_ascii_case("Highest")),
        );
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// 管理员切换/修复前确认已安装 daemon 与桌面端同一 commit，避免旧 daemon 写回旧任务定义。
#[cfg(windows)]
pub(crate) fn ensure_daemon_build_matches() -> Result<(), String> {
    let version = run_daemon_cli_with_timeout(&["--version"], Duration::from_secs(10))?;
    if !crate::windows_desktop::same_build_commit(version.trim(), crate::desktop::BUILD_ID) {
        return Err("接入器正在升级，请稍后再试".to_owned());
    }
    Ok(())
}

/// macOS 的 daemon 生命周期必须提权：system 域的 `launchctl` 操作和 root-owned plist 都要 root。
#[cfg(target_os = "macos")]
fn lifecycle_needs_elevation() -> bool {
    true
}

/// Windows 只在管理员模式（任务 RunLevel=Highest）时提权：Highest 任务普通权限改不动，
/// `schtasks /Change /ENABLE` 会被系统直接拒绝（实测「错误: 拒绝访问」），点「启动」就成了失败。
/// 非管理员模式不提权，不把每次启停都拖进 UAC。
#[cfg(windows)]
fn lifecycle_needs_elevation() -> bool {
    !crate::platform::elevate::is_elevated() && resolved_run_as_admin().unwrap_or(false)
}

/// 需要特权的 daemon 生命周期命令。Linux 没有 GUI 发布包，仍由 CLI 自己在终端 sudo。
pub(crate) fn run_daemon_lifecycle(arguments: &[&str], action: &str) -> Result<String, String> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        if lifecycle_needs_elevation() {
            let arguments: Vec<String> =
                arguments.iter().map(|value| (*value).to_owned()).collect();
            return run_daemon_cli_elevated(&arguments, action);
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = action;
    run_daemon_cli_with_timeout(arguments, DAEMON_ACTION_TIMEOUT)
}

/// 以 runas / 系统授权执行 daemon 命令：提权后的进程无法回传 stdout，用结果文件拿结果。
#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn run_daemon_cli_elevated(
    arguments: &[String],
    action: &str,
) -> Result<String, String> {
    let output = crate::platform::elevate::run_elevated(
        &adjacent_daemon(),
        arguments,
        Some(&daemon_cli_working_directory()),
        DAEMON_ACTION_TIMEOUT,
        action,
    )?;
    if output.exit_code != 0 {
        return Err(output.error_message(&format!("管理员{action}失败")));
    }
    Ok(output.stdout)
}

/// 以 runas / 系统授权执行 daemon install：提权后的进程无法回传 stdout，用 --result-file 拿结果。
#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn run_daemon_install_elevated(config: Option<&str>) -> Result<String, String> {
    let code = deployment()?;
    let host_executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut args = vec![
        "daemon".to_owned(),
        "install".to_owned(),
        "--deployment".to_owned(),
        code,
        "--desktop-executable".to_owned(),
        host_executable.to_string_lossy().into_owned(),
    ];
    if let Some(config) = config {
        args.push("--config".to_owned());
        args.push(config.to_owned());
    }
    run_daemon_cli_elevated(&args, "安装")
}

/// 安装/重启/停止等动作类命令内部会等健康，需要较长的窗口。
pub(crate) fn run_daemon_cli_with_timeout(
    arguments: &[&str],
    timeout: Duration,
) -> Result<String, String> {
    // 注入 host 自身路径供 daemon install 注册/比较任务（父提案 §5.5）。
    let mut command = hidden_command(adjacent_daemon().as_os_str());
    command.args(arguments);
    command.current_dir(daemon_cli_working_directory());
    if let Ok(code) = deployment() {
        command.env("BEECODEAI_ENV", &code);
    }
    if let Ok(self_executable) = std::env::current_exe() {
        command.env("BEECODEAI_DESKTOP_BINARY", self_executable);
    }
    // 输出落临时文件而不是管道：Windows 下 daemon install 会拉起常驻接入器，
    // 子进程继承管道句柄后不关闭，读线程会一直等 EOF（界面「保存配置码」卡死）。
    // 用文件没有这个共享句柄问题，也不会有留下阻塞线程的泄漏。
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or_default();
    let stdout_path = std::env::temp_dir().join(format!(
        "beecodeai-daemon-{}-{stamp}.out",
        std::process::id()
    ));
    let stderr_path = std::env::temp_dir().join(format!(
        "beecodeai-daemon-{}-{stamp}.err",
        std::process::id()
    ));
    let cleanup = |paths: [&PathBuf; 2]| {
        for path in paths {
            let _ = fs::remove_file(path);
        }
    };
    let stdout_file = match fs::File::create(&stdout_path) {
        Ok(file) => file,
        Err(error) => return Err(error.to_string()),
    };
    let stderr_file = match fs::File::create(&stderr_path) {
        Ok(file) => file,
        Err(error) => {
            cleanup([&stdout_path, &stderr_path]);
            return Err(error.to_string());
        }
    };
    command
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            cleanup([&stdout_path, &stderr_path]);
            return Err(error.to_string());
        }
    };
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Err(error) => {
                cleanup([&stdout_path, &stderr_path]);
                return Err(error.to_string());
            }
        }
    };
    let stdout = fs::read_to_string(&stdout_path).unwrap_or_default();
    let stderr = fs::read_to_string(&stderr_path).unwrap_or_default();
    cleanup([&stdout_path, &stderr_path]);
    match status {
        None => Err(if stderr.is_empty() {
            "daemon command timed out".to_owned()
        } else {
            format!("daemon command timed out: {}", stderr.trim())
        }),
        Some(status) if status.success() => Ok(stdout),
        Some(_) => Err(if stderr.is_empty() { stdout } else { stderr }),
    }
}

/// 首装把 current\daemon\beecodeai.exe 复制到稳定 daemon 目录（仅缺失时），并写 deployment 标记。
/// 已存在则保留：desktop/sync 独占 daemon 升级，桌面升级不得降级 daemon（父提案 §4.5/R5）。
#[cfg(windows)]
pub(crate) fn ensure_daemon_seed() -> Result<(), String> {
    let code = deployment()?;
    let daemon_dir = windows_daemon_dir(&code);
    fs::create_dir_all(&daemon_dir)
        .map_err(|error| format!("create {} failed: {error}", daemon_dir.display()))?;
    let target = daemon_dir.join("beecodeai.exe");
    if !target.is_file() {
        let seed = app_root().join("daemon").join("beecodeai.exe");
        if !seed.is_file() {
            return Err(format!("daemon seed is missing: {}", seed.display()));
        }
        let temporary = daemon_dir.join(format!(".beecodeai-seed-{}", std::process::id()));
        fs::copy(&seed, &temporary).map_err(|error| format!("copy seed failed: {error}"))?;
        fs::rename(&temporary, &target).map_err(|error| format!("place seed failed: {error}"))?;
    }
    // 标记总是按当前部署代号重写：陈旧 marker（例如上一次装的别的代号）不能保留。
    let marker = daemon_dir.join("deployment");
    fs::write(&marker, code.as_bytes()).map_err(|error| format!("write marker failed: {error}"))?;
    Ok(())
}

/// 写 HKCU Run 自启动（GUI 启动与 install hook 共用；「停止服务并退出」会删除它）。
#[cfg(windows)]
pub(crate) fn write_autostart_registry() {
    if let Ok(executable) = std::env::current_exe() {
        let value = format!("\"{}\" --autostart", executable.display());
        match deployment() {
            Ok(code) => {
                let run_name = format!("BeeCodeAI {code}");
                let _ = hidden_command(OsStr::new("reg.exe"))
                    .args([
                        "add",
                        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                        "/v",
                        run_name.as_str(),
                        "/t",
                        "REG_SZ",
                        "/d",
                        &value,
                        "/f",
                    ])
                    .status();
            }
            Err(error) => eprintln!("BeeCodeAI desktop: {error}; 跳过开机自启注册"),
        }
    }
}

#[cfg(all(windows, feature = "gui"))]
fn hook_log(message: &str) {
    if let Ok(code) = deployment() {
        let dir = windows_daemon_dir(&code).join("logs");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("install-hook.log");
        if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
            use std::io::Write;
            let _ = writeln!(file, "{message}");
        }
    }
    eprintln!("BeeCodeAI desktop hook: {message}");
}

/// --veloapp-install：种子 + marker + HKCU Run + 计划任务指回当前 Host。
#[cfg(all(windows, feature = "gui"))]
pub fn install_hook() {
    let mut ok = true;
    if let Err(error) = ensure_daemon_seed() {
        hook_log(&format!("seed failed: {error}"));
        ok = false;
    }
    write_autostart_registry();
    match crate::windows_desktop::align_desktop_task() {
        Ok(summary) => hook_log(&summary),
        Err(error) => {
            hook_log(&format!("align host task failed: {error}"));
            ok = false;
        }
    }
    // 成功也写一行终态，A2 据此断言 hook 确实执行（失败看上一行原因）。
    hook_log(if ok {
        "install hook ok"
    } else {
        "install hook finished with errors"
    });
}

/// --veloapp-updated：更新后同样把计划任务指回当前 Host 并重启；
/// daemon 二进制与包内版本的对齐由新 Host 启动自愈完成（带 .bak + 健康门 + 回滚）。
#[cfg(all(windows, feature = "gui"))]
pub fn update_hook() {
    match crate::windows_desktop::align_desktop_task() {
        Ok(summary) => hook_log(&summary),
        Err(error) => hook_log(&format!("align host task failed: {error}")),
    }
}

/// --veloapp-uninstall：删 HKCU Run → daemon uninstall（缺失 fallback schtasks），保留数据目录。
#[cfg(all(windows, feature = "gui"))]
pub fn uninstall_hook() {
    let Ok(code) = deployment() else {
        return;
    };
    let run_name = format!("BeeCodeAI {code}");
    let _ = hidden_command(OsStr::new("reg.exe"))
        .args([
            "delete",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            "/v",
            run_name.as_str(),
            "/f",
        ])
        .status();
    // 卸载时清掉局域网共享规则（提权执行），否则这台机器会继续对外开着端口。
    #[cfg(windows)]
    match sharing::purge_elevated() {
        Ok(()) => hook_log("sharing rules cleaned"),
        Err(error) => hook_log(&format!("sharing cleanup failed: {error}")),
    }
    let daemon = windows_daemon_dir(&code).join("beecodeai.exe");
    if daemon.is_file() {
        let _ = hidden_command(daemon.as_os_str())
            .args(["daemon", "uninstall"])
            .status();
    } else {
        let task = format!("BeeCodeAI Daemon {code}");
        let _ = hidden_command(OsStr::new("schtasks"))
            .args(["/Delete", "/TN", task.as_str(), "/F"])
            .status();
    }
}

/// 已安装接入器二进制的构建号；按路径 + mtime 缓存，避免每次状态轮询都起子进程。
pub(crate) fn installed_daemon_build_id() -> Option<String> {
    type Cached = (PathBuf, Option<std::time::SystemTime>, Option<String>);
    static CACHE: OnceLock<Mutex<Option<Cached>>> = OnceLock::new();
    let path = adjacent_daemon();
    let mtime = fs::metadata(&path)
        .ok()
        .and_then(|meta| meta.modified().ok());
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((cached_path, cached_mtime, value)) = guard.as_ref() {
            if *cached_path == path && *cached_mtime == mtime {
                return value.clone();
            }
        }
    }
    let value = run_daemon_cli_with_timeout(&["--version"], Duration::from_secs(10))
        .ok()
        .map(|output| output.trim().to_owned())
        .filter(|value| !value.is_empty());
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((path, mtime, value.clone()));
    }
    value
}

#[cfg(test)]
mod tests {
    #[test]
    fn daemon_cli_working_directory_exists() {
        assert!(super::daemon_cli_working_directory().is_dir());
    }
}

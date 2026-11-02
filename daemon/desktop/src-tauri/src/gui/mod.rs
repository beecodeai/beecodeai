use std::ffi::OsStr;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::Manager;

use crate::host::http::{Transport, UreqTransport};
#[cfg(windows)]
use crate::host::paths::windows_daemon_dir;
use crate::host::paths::{adjacent_daemon, app_root, data_root_for, deployment, quit_marker_path};
use crate::host::probe::{probe_local_daemon, LocalDaemonStatus};
#[cfg(windows)]
use crate::host::settings;
use crate::platform::download::{download_to_path, sanitize_filename};
use crate::platform::hidden_command;

mod local_server;
mod sharing;
mod update;

static STARTUP_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LIFECYCLE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 打印窗口把「内容就绪 + 打印调度」的结果回传给 print_export_html，让前端能报错。
#[derive(Default)]
struct PrintState(Mutex<Option<std::sync::mpsc::Sender<Result<(), String>>>>);

fn startup_error() -> &'static Mutex<Option<String>> {
    STARTUP_ERROR.get_or_init(|| Mutex::new(None))
}

fn lifecycle_lock() -> &'static Mutex<()> {
    LIFECYCLE_LOCK.get_or_init(|| Mutex::new(()))
}

fn transport() -> Arc<dyn Transport> {
    Arc::new(UreqTransport)
}

fn quit_requested() -> bool {
    quit_marker_path().is_file()
}

pub fn should_start_configured_daemon(start_hidden: bool, quit_requested: bool) -> bool {
    !start_hidden && !quit_requested
}

pub fn manual_open_clears_quit_marker(start_hidden: bool) -> bool {
    !start_hidden
}

#[derive(Debug, serde::Serialize)]
struct UiStatus {
    configured: bool,
    server_url: Option<String>,
    computer_id: Option<u64>,
    output: String,
    register_state: Option<String>,
    startup_error: Option<String>,
    elevated: Option<bool>,
    daemon_build_id: Option<String>,
}

fn current_probe() -> LocalDaemonStatus {
    match deployment().ok().and_then(|value| data_root_for(&value)) {
        Some(data_root) => probe_local_daemon(&data_root, transport()),
        None => LocalDaemonStatus::default(),
    }
}

const DAEMON_ACTION_TIMEOUT: Duration = Duration::from_secs(180);

/// daemon status 的 taskState（Windows 任务非 Running 判定）；失败返回 None。
fn daemon_task_state() -> Option<String> {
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
fn daemon_cli_working_directory() -> std::path::PathBuf {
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
fn current_data_root() -> Result<std::path::PathBuf, String> {
    let code = deployment()?;
    data_root_for(&code).ok_or_else(|| format!("找不到部署 {code} 的数据目录"))
}

/// 有效管理员模式：设置里有 boolean 用它；缺失时由当前任务 RunLevel 推导。读路径不写文件。
fn resolved_run_as_admin() -> Result<bool, String> {
    #[cfg(windows)]
    {
        let code = deployment()?;
        let root = current_data_root()?;
        if let Some(value) = settings::read_stored(&root).and_then(|stored| stored.run_as_admin) {
            return Ok(value);
        }
        return Ok(
            crate::windows_host::task_run_level(&format!("BeeCodeAI Daemon {code}"))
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
fn ensure_daemon_build_matches() -> Result<(), String> {
    let version = run_daemon_cli_with_timeout(&["--version"], Duration::from_secs(10))?;
    if !crate::windows_host::same_build_commit(version.trim(), crate::host::BUILD_ID) {
        return Err("守护进程正在升级，请稍后再试".to_owned());
    }
    Ok(())
}

/// 以 runas 执行 daemon 命令：UAC 提升后的进程无法回传 stdout，用 --result-file 拿结果。
#[cfg(windows)]
fn run_daemon_cli_elevated(arguments: &[String], action: &str) -> Result<String, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_CANCELLED, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let result_path = std::env::temp_dir().join(format!(
        "beecodeai-elevated-{}-{nanos}.json",
        std::process::id()
    ));
    let mut args = arguments.to_vec();
    args.push("--result-file".to_owned());
    args.push(result_path.to_string_lossy().into_owned());
    let parameters = args
        .iter()
        .map(|argument| crate::windows_host::quote_arg(argument))
        .collect::<Vec<_>>()
        .join(" ");

    let verb = wide(OsStr::new("runas"));
    let file = wide(adjacent_daemon().as_os_str());
    let parameters = wide(OsStr::new(&parameters));
    let directory = wide(daemon_cli_working_directory().as_os_str());
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = parameters.as_ptr();
    info.lpDirectory = directory.as_ptr();
    info.nShow = SW_HIDE;
    let started = unsafe { ShellExecuteExW(&mut info) };
    if started == 0 {
        let error = unsafe { GetLastError() };
        if error == ERROR_CANCELLED {
            return Err("已取消管理员授权".to_owned());
        }
        return Err(format!("启动管理员{action}失败（Win32 {error}）"));
    }
    let process = info.hProcess;
    if process.is_null() {
        return Err(format!("管理员{action}进程未启动"));
    }
    let waited = unsafe { WaitForSingleObject(process, 180_000) };
    let mut exit_code = 0u32;
    unsafe {
        GetExitCodeProcess(process, &mut exit_code);
        CloseHandle(process);
    }
    if waited != WAIT_OBJECT_0 {
        return Err(format!("管理员{action}超时"));
    }

    let text = std::fs::read_to_string(&result_path)
        .map_err(|error| format!("管理员{action}未返回结果（exit {exit_code}）: {error}"));
    let _ = std::fs::remove_file(&result_path);
    let value: serde_json::Value = serde_json::from_str(&text?)
        .map_err(|error| format!("管理员{action}结果无法解析: {error}"))?;
    let code = value
        .get("exitCode")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(exit_code as i64);
    let stdout = value
        .get("stdout")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let stderr = value
        .get("stderr")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if code != 0 {
        return Err(if stderr.is_empty() { stdout } else { stderr });
    }
    Ok(stdout)
}

/// 以 runas 执行 daemon install：UAC 提升后的进程无法回传 stdout，用 --result-file 拿结果。
#[cfg(windows)]
fn run_daemon_install_elevated(config: Option<&str>) -> Result<String, String> {
    let code = deployment()?;
    let host_executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut args = vec![
        "daemon".to_owned(),
        "install".to_owned(),
        "--deployment".to_owned(),
        code,
        "--host-executable".to_owned(),
        host_executable.to_string_lossy().into_owned(),
    ];
    if let Some(config) = config {
        args.push("--config".to_owned());
        args.push(config.to_owned());
    }
    run_daemon_cli_elevated(&args, "安装")
}

/// 安装/重启/停止等动作类命令内部会等健康，需要较长的窗口。
fn run_daemon_cli_with_timeout(arguments: &[&str], timeout: Duration) -> Result<String, String> {
    // 注入 host 自身路径供 daemon install 注册/比较任务（父提案 §5.5）。
    let mut command = hidden_command(adjacent_daemon().as_os_str());
    command.args(arguments);
    command.current_dir(daemon_cli_working_directory());
    if let Ok(code) = deployment() {
        command.env("BEECODEAI_ENV", &code);
    }
    if let Ok(self_executable) = std::env::current_exe() {
        command.env("BEECODEAI_HOST_BINARY", self_executable);
    }
    // 输出落临时文件而不是管道：Windows 下 daemon install 会拉起常驻守护进程，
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
/// 已存在则保留：hostSync 独占 daemon 升级，桌面升级不得降级 daemon（父提案 §4.5/R5）。
#[cfg(windows)]
fn ensure_daemon_seed() -> Result<(), String> {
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
fn write_autostart_registry() {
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
    match crate::windows_host::align_host_task() {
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
    match crate::windows_host::align_host_task() {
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

/// 已安装守护进程二进制的构建号；按路径 + mtime 缓存，避免每次状态轮询都起子进程。
fn installed_daemon_build_id() -> Option<String> {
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

#[tauri::command(async)]
fn status() -> Result<UiStatus, String> {
    let probe = current_probe();
    // 运行中的守护进程上报优先；未运行时读已安装二进制的版本，未配置态也能显示。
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
fn save_config(daemon_install_config: String) -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    let daemon_install_config = daemon_install_config.trim();
    if daemon_install_config.is_empty() {
        return Err("配置码不能为空".to_owned());
    }
    // 非 win32 的 daemon install 必须显式 --deployment（否则 invalidParams）；
    // --host-executable 显式指定 host 来源，避免无 Velopack current 时取不到/装错（父提案 §5.5）。
    let deployment = deployment()?;
    let host_executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let host_executable = host_executable.to_string_lossy().into_owned();
    let run_as_admin = resolved_run_as_admin()?;
    #[cfg(windows)]
    if run_as_admin {
        if !crate::windows_host::current_user_is_admin() {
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
                "--host-executable",
                host_executable.as_str(),
            ],
            DAEMON_ACTION_TIMEOUT,
        )?
    };
    #[cfg(not(windows))]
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
                "--host-executable",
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
    "守护进程需要管理员权限，但这个 Windows 账号不是管理员。请让管理员把这个账号加入管理员组。";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HostSettingsView {
    supported: bool,
    keep_awake: bool,
    run_as_admin: bool,
    can_run_as_admin: bool,
}

/// 读路径：设置缺失时由当前任务 RunLevel 推导管理员模式，不写文件。
#[tauri::command(async)]
fn host_settings() -> Result<HostSettingsView, String> {
    #[cfg(windows)]
    {
        let root = current_data_root()?;
        let current = settings::read(&root);
        return Ok(HostSettingsView {
            supported: true,
            keep_awake: current.keep_awake,
            run_as_admin: resolved_run_as_admin()?,
            can_run_as_admin: crate::windows_host::current_user_is_admin(),
        });
    }
    #[cfg(not(windows))]
    {
        Ok(HostSettingsView {
            supported: false,
            keep_awake: true,
            run_as_admin: false,
            can_run_as_admin: false,
        })
    }
}

#[tauri::command(async)]
fn set_keep_awake(enabled: bool) -> Result<(), String> {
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
fn set_run_as_admin(enabled: bool) -> Result<String, String> {
    #[cfg(windows)]
    {
        let _guard = lifecycle_lock()
            .lock()
            .map_err(|_| "lifecycle lock poisoned".to_owned())?;
        if !crate::windows_host::current_user_is_admin() {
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
            settings::HostSettings {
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
fn restart_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    let result = run_daemon_cli_with_timeout(&["daemon", "restart"], DAEMON_ACTION_TIMEOUT)?;
    wait_for_health()?;
    if let Ok(mut error) = startup_error().lock() {
        *error = None;
    }
    Ok(result)
}

#[tauri::command(async)]
fn start_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    run_daemon_cli_with_timeout(&["daemon", "start"], DAEMON_ACTION_TIMEOUT)
}

#[tauri::command(async)]
fn stop_daemon() -> Result<String, String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    stop_daemon_locked()
}

/// 已持有 lifecycle_lock 时的停止入口（update_apply 覆盖 stop→确认→apply 窗口）。
fn stop_daemon_locked() -> Result<String, String> {
    run_daemon_cli_with_timeout(&["daemon", "stop"], DAEMON_ACTION_TIMEOUT)
}

/// 卸载守护进程：删除计划任务/服务，并清掉配置与运行状态，让 configured 回到 false。
///
/// 先走非提权：同用户注册的任务和进程通常能直接删（win24-test 的 Highest 任务实测成功）；
/// 只有被拒绝时才走 runas。两条都失败时由调用方停在本页，不假装已卸载。
#[tauri::command(async)]
fn uninstall_daemon() -> Result<(), String> {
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
    #[cfg(not(windows))]
    {
        run_daemon_cli_with_timeout(&["daemon", "uninstall"], DAEMON_ACTION_TIMEOUT)?;
    }
    clear_daemon_state()?;
    Ok(())
}

/// 删除守护进程配置与运行状态；文件不存在视为已清理（幂等）。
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

fn start_configured_daemon() -> Result<(), String> {
    if !should_start_configured_daemon(false, quit_requested()) {
        return Ok(());
    }
    // systemd 已在 install 时拉起 daemon 时 healthy 为 true，不要再跑无 TTY 的
    // daemon start（拿不到特权会写 startup_error，UI 会同时显示「运行中」和错误）。
    let probe = current_probe();
    if probe.configured && !probe.healthy {
        // 已 active 的 unit 上 daemon start 需幂等；只在非 healthy 时调用。
        run_daemon_cli_with_timeout(&["daemon", "start"], DAEMON_ACTION_TIMEOUT)?;
    }
    Ok(())
}

/// 主窗口最小内尺寸（逻辑像素）。宽 1024 保证 webapp 命中 lg 断点的桌面三列布局。
const MIN_INNER_WIDTH: f64 = 1024.0;
const MIN_INNER_HEIGHT: f64 = 640.0;
const DEFAULT_WIDTH: f64 = 1280.0;
const DEFAULT_HEIGHT: f64 = 800.0;

/// 窗口外框相对内区的保守开销（逻辑像素，标题栏 + 边框）。
/// Windows 100% 实测 16×39（AdjustWindowRect），per-monitor DPI 下逻辑值不变；高度取 48 留余量，
/// 覆盖 Linux/macOS 的 WM 装饰。用它替代运行期测量 frame：tao Linux 的 outer_size 在 setup 时
/// 是 configure 缓存，可能为 0/stale，0 不能当「没有边框」。
const FRAME_WIDTH_BUDGET: f64 = 16.0;
const FRAME_HEIGHT_BUDGET: f64 = 48.0;

/// --autostart 起隐藏窗口时暂存「首次显示要最大化」：maximize() 会 ShowWindow(SW_MAXIMIZE)
/// 把窗口弹出来，破坏「自启只进托盘」。
static AUTO_MAXIMIZE_PENDING: AtomicBool = AtomicBool::new(false);

/// 由工作区（逻辑像素）推导出的窗口放置方案；纯函数，边界可单测。
#[derive(Debug, PartialEq, Clone)]
struct WindowPlacement {
    min_width: f64,
    min_height: f64,
    /// 仅当需要收敛 min 时才 set_min_size。
    relax_min: bool,
    width: f64,
    height: f64,
    x: f64,
    y: f64,
    /// 立即最大化。
    maximize: bool,
    /// 隐藏启动时挂起，首次显示再最大化。
    maximize_pending: bool,
}

/// 默认 1280×800 按显示器工作区 clamp。三个分支：
/// - `work_width < 1024`：收敛 min 到 `work_width - 16`，正常放置；
/// - `1024 <= work_width < 1040`：装不下 `1024 + 16`，最大化（隐藏启动则挂起哨兵）；
/// - `work_width >= 1040`：min 保持 1024，正常放置 `width = min(1280, work_width - 16)`。
fn compute_placement(
    work_x: f64,
    work_y: f64,
    work_width: f64,
    work_height: f64,
    allow_maximize: bool,
) -> WindowPlacement {
    let max_inner_width = (work_width - FRAME_WIDTH_BUDGET).max(1.0);
    let max_inner_height = (work_height - FRAME_HEIGHT_BUDGET).max(1.0);

    // 工作区装不下 min：把 min 收敛下来，否则 WM 会把 set_size 顶回 min，窗口反而超出工作区。
    // min 是下界：宽度只有工作区物理宽 <1024 时才收敛（否则会放掉 lg 断点）；高度收敛不影响断点。
    let min_width = if work_width >= MIN_INNER_WIDTH {
        MIN_INNER_WIDTH
    } else {
        max_inner_width
    };
    let min_height = MIN_INNER_HEIGHT.min(max_inner_height);
    let relax_min = min_width < MIN_INNER_WIDTH || min_height < MIN_INNER_HEIGHT;

    // 工作区物理宽 >= 1024、但减去边框后装不下 1024：正常放置必然裁边框，直接最大化。
    // 先设好还原用的 size/position（否则「还原」会回到创建时按 1280×800 算的屏外位置）。
    if work_width >= MIN_INNER_WIDTH && max_inner_width < MIN_INNER_WIDTH {
        let restore_height = DEFAULT_HEIGHT.min(max_inner_height);
        return WindowPlacement {
            min_width,
            min_height,
            relax_min,
            width: MIN_INNER_WIDTH,
            height: restore_height,
            x: work_x + (work_width - (MIN_INNER_WIDTH + FRAME_WIDTH_BUDGET)) / 2.0,
            y: work_y + (work_height - (restore_height + FRAME_HEIGHT_BUDGET)) / 2.0,
            maximize: allow_maximize,
            maximize_pending: !allow_maximize,
        };
    }

    let width = DEFAULT_WIDTH.min(max_inner_width);
    let height = DEFAULT_HEIGHT.min(max_inner_height);
    WindowPlacement {
        min_width,
        min_height,
        relax_min,
        width,
        height,
        // 显式定位，不用 center()：tao Linux 的 outer_size 是 configure 缓存，set_size 后可能读到旧值。
        x: work_x + (work_width - (width + FRAME_WIDTH_BUDGET)) / 2.0,
        y: work_y + (work_height - (height + FRAME_HEIGHT_BUDGET)) / 2.0,
        maximize: false,
        maximize_pending: false,
    }
}

/// 把 `compute_placement` 作用到窗口。只在 Rust 侧设置，不走 @tauri-apps/api/window（零权限 ACL 下会被拒）。
fn clamp_window_to_work_area(window: &tauri::WebviewWindow, allow_maximize: bool) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    if scale <= 0.0 {
        return;
    }
    let placement = compute_placement(
        f64::from(work.position.x) / scale,
        f64::from(work.position.y) / scale,
        f64::from(work.size.width) / scale,
        f64::from(work.size.height) / scale,
        allow_maximize,
    );
    if placement.relax_min {
        let _ = window.set_min_size(Some(tauri::LogicalSize::new(
            placement.min_width,
            placement.min_height,
        )));
    }
    let _ = window.set_size(tauri::LogicalSize::new(placement.width, placement.height));
    let _ = window.set_position(tauri::LogicalPosition::new(placement.x, placement.y));
    if placement.maximize {
        let _ = window.maximize();
    } else if placement.maximize_pending {
        AUTO_MAXIMIZE_PENDING.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod placement_tests {
    use super::*;

    fn p(work_width: f64, work_height: f64, allow_maximize: bool) -> WindowPlacement {
        compute_placement(0.0, 0.0, work_width, work_height, allow_maximize)
    }

    #[test]
    fn converges_min_below_1024() {
        let pl = p(911.0, 480.0, true);
        assert_eq!(pl.min_width, 895.0);
        assert_eq!(pl.min_height, 432.0);
        assert!(pl.relax_min);
        assert_eq!((pl.width, pl.height), (895.0, 432.0));
        assert!(!pl.maximize && !pl.maximize_pending);
    }

    #[test]
    fn maximizes_in_1024_to_1039_band() {
        for work_width in [1024.0, 1030.0, 1039.0] {
            let pl = p(work_width, 768.0, true);
            assert_eq!(pl.min_width, 1024.0, "w={work_width}");
            assert!(!pl.relax_min, "w={work_width}");
            assert_eq!(pl.width, 1024.0, "w={work_width}");
            assert_eq!(pl.height, 720.0, "w={work_width}");
            assert!(pl.maximize, "w={work_width}");
            assert!(!pl.maximize_pending, "w={work_width}");
            // restore 水平居中：-(1024 + 16 - work_width) / 2
            assert_eq!(pl.x, (work_width - 1040.0) / 2.0, "w={work_width}");
        }
    }

    #[test]
    fn maximize_pending_when_hidden_in_band() {
        let pl = p(1024.0, 768.0, false);
        assert!(pl.maximize_pending);
        assert!(!pl.maximize);
    }

    #[test]
    fn normal_placement_at_or_above_1040() {
        let boundary = p(1040.0, 768.0, true);
        assert_eq!(boundary.min_width, 1024.0);
        assert!(!boundary.relax_min);
        assert_eq!((boundary.width, boundary.height), (1024.0, 720.0));
        assert!(!boundary.maximize && !boundary.maximize_pending);

        let wide = p(1280.0, 1024.0, true);
        assert_eq!((wide.width, wide.height), (1264.0, 800.0));
        assert!(!wide.maximize);
    }

    #[test]
    fn height_converges_on_short_work_area() {
        let pl = p(1093.0, 614.0, true);
        assert_eq!(pl.min_height, 566.0);
        assert!(pl.relax_min);
        assert_eq!(pl.height, 566.0);
        assert_eq!(pl.width, 1077.0);
    }
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        // --autostart 起隐藏窗口时 clamp 没做最大化；首次真正显示时补上。
        if AUTO_MAXIMIZE_PENDING.swap(false, Ordering::SeqCst) {
            let _ = window.maximize();
        }
    }
}

#[tauri::command(async)]
fn quit_daemon(app: tauri::AppHandle) -> Result<(), String> {
    let _guard = lifecycle_lock()
        .lock()
        .map_err(|_| "lifecycle lock poisoned".to_owned())?;
    fs::write(quit_marker_path(), b"quit\n").map_err(|error| error.to_string())?;
    run_daemon_cli_with_timeout(&["daemon", "stop"], DAEMON_ACTION_TIMEOUT)?;
    let run_name = format!("BeeCodeAI {}", deployment()?);
    // 自启动项可能本就不存在；reg delete 对缺失值返回非零，按 best-effort 忽略。
    let _ = hidden_command(OsStr::new("reg.exe"))
        .args([
            "delete",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            "/v",
            run_name.as_str(),
            "/f",
        ])
        .status();
    app.exit(0);
    Ok(())
}

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

/// 仅 devtools/debug 构建：GUI harness 用固定目录跳过保存对话框。
fn harness_save_dir() -> Option<std::path::PathBuf> {
    #[cfg(any(debug_assertions, feature = "devtools"))]
    {
        if let Ok(dir) = std::env::var("BEECODEAI_DESKTOP_HARNESS_SAVE_DIR") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                return Some(std::path::PathBuf::from(trimmed));
            }
        }
    }
    None
}

/// Windows 打印 PDF harness 目录：独立于 `harness_save_dir` 的 devtools cfg，
/// release `--features gui` 包也读该 env（winops 用 `PrintToPdf` 落盘断言）。
/// 生产不设该 env，行为不变。
#[cfg(windows)]
fn print_pdf_dir() -> Option<std::path::PathBuf> {
    let dir = std::env::var("BEECODEAI_DESKTOP_HARNESS_SAVE_DIR").ok()?;
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(std::path::PathBuf::from(trimmed))
    }
}

/// 选择保存路径：harness 缝隙写固定目录；生产弹原生保存对话框。None=用户取消。
fn pick_save_path(filename: &str) -> Option<std::path::PathBuf> {
    let safe_name = sanitize_filename(filename);
    if let Some(dir) = harness_save_dir() {
        let _ = fs::create_dir_all(&dir);
        return Some(dir.join(safe_name));
    }
    rfd::FileDialog::new().set_file_name(&safe_name).save_file()
}

/// 只接受 http(s)，避免用系统能力打开任意 scheme。
fn validate_http_url(url: &str) -> Result<(), String> {
    let lowered = url.trim().to_ascii_lowercase();
    if lowered.starts_with("http://") || lowered.starts_with("https://") {
        Ok(())
    } else {
        Err("仅支持 http/https 链接".to_owned())
    }
}

/// Windows WebView2 要求共享同一 data directory 的实例使用完全相同的浏览器参数。
/// 主窗口与后续窗口必须应用同一份 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS，否则后建窗口
/// 的 WebView2 环境创建会失败；而 Tauri 的建窗错误不会回传给命令调用方（build 先返回 Ok），
/// 表现为「窗口静默不出现」或「print 一直等 print_ready」。非 Windows 不定义也不调用。
///
/// 桌面默认不追加 `--allow-running-insecure-content`。依据（2026-10，任务 44210）：
/// - Chromium 只对 https 源做 mixed content 检查（Blink SchemeRegistry::
///   ShouldTreatURLSchemeAsRestrictingMixedContent 只认 "https"，scheme_registry.cc:159-163）。
///   当前桌面源是 http://tauri.localhost，不在检查范围，故本参数对主窗口无作用
///   （既不修复内网 http 直连，也不改变安全面）。
/// - Windows WebView2 155 实测：私网 LAN 192.168.x 与 Tailscale 100.x 的 http Server 可直连
///   并进入登录页，未加本参数。
/// - Linux WebKitGTK 2.52 实测同样可直连私网 http（daemon/desktop/tests/gui/run.mjs 到达登录/业务态），
///   无需对应开关。
/// - main/link/print 共用同一 WebView2 环境：link 窗口加载 https 外部页面时，本参数会有
///   其本来的 mixed content 放宽效果。
/// 若桌面源改为 https、或注册为 restricting-mixed-content 的 scheme，再评估本函数。
#[cfg(windows)]
fn additional_browser_args() -> Option<String> {
    std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// 单个日志文件最多导出尾部 2MB；已知文件按固定顺序，其余 .log 按文件名追加。
const LOG_TAIL_CAP_BYTES: u64 = 2 * 1024 * 1024;
const LOG_FILE_ORDER: [&str; 3] = ["daemon.log", "host.log", "install-hook.log"];

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LogFileView {
    name: String,
    size: u64,
    truncated: bool,
    text: String,
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LogExportView {
    dir: String,
    files: Vec<LogFileView>,
}

fn read_log_export(logs_dir: &Path) -> LogExportView {
    let mut names: Vec<String> = LOG_FILE_ORDER
        .iter()
        .filter(|name| logs_dir.join(name).is_file())
        .map(|name| (*name).to_owned())
        .collect();
    if let Ok(entries) = fs::read_dir(logs_dir) {
        let mut extra: Vec<String> = entries
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| {
                let path = entry.path();
                if !path.is_file()
                    || path.extension().and_then(|value| value.to_str()) != Some("log")
                {
                    return None;
                }
                entry.file_name().to_str().map(str::to_owned)
            })
            .filter(|name| !LOG_FILE_ORDER.contains(&name.as_str()))
            .collect();
        extra.sort();
        names.extend(extra);
    }
    let mut files = Vec::new();
    for name in names {
        let path = logs_dir.join(&name);
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        let size = metadata.len();
        let Ok(text) = read_log_tail(&path, size) else {
            continue;
        };
        files.push(LogFileView {
            name,
            size,
            truncated: size > LOG_TAIL_CAP_BYTES,
            text,
        });
    }
    LogExportView {
        dir: logs_dir.to_string_lossy().into_owned(),
        files,
    }
}

fn read_log_tail(path: &Path, size: u64) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let truncated = size > LOG_TAIL_CAP_BYTES;
    if truncated {
        file.seek(SeekFrom::Start(size - LOG_TAIL_CAP_BYTES))?;
    }
    let mut buffer = Vec::new();
    file.read_to_end(&mut buffer)?;
    let text = String::from_utf8_lossy(&buffer).into_owned();
    if !truncated {
        return Ok(text);
    }
    // 从字节中间切开时丢掉第一行残余，保证导出内容按行完整。
    Ok(match text.find('\n') {
        Some(index) => text[index + 1..].to_owned(),
        None => text,
    })
}

#[tauri::command(async)]
fn read_logs() -> Result<LogExportView, String> {
    let code = deployment()?;
    // Windows 下 daemon.log / install-hook.log 落在「二进制目录/logs」（与 hook_log 同源），
    // 不在数据根；Linux/macOS 的守护进程日志走 journald/launchd，这里通常为空。
    #[cfg(windows)]
    let logs_dir = windows_daemon_dir(&code).join("logs");
    #[cfg(not(windows))]
    let logs_dir = data_root_for(&code)
        .ok_or_else(|| format!("找不到部署 {code} 的数据目录"))?
        .join("logs");
    Ok(read_log_export(&logs_dir))
}

#[tauri::command(async)]
fn save_file(filename: String, text: String) -> Result<Option<String>, String> {
    let Some(path) = pick_save_path(&filename) else {
        return Ok(None);
    };
    fs::write(&path, text.as_bytes()).map_err(|error| format!("保存失败：{error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command(async)]
fn download_file(url: String, filename: String) -> Result<Option<String>, String> {
    validate_http_url(&url)?;
    let Some(path) = pick_save_path(&filename) else {
        return Ok(None);
    };
    download_to_path(&url, &path, DOWNLOAD_TIMEOUT)
        .map_err(|error| format!("下载失败：{error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

static SHARING_BUSY: AtomicBool = AtomicBool::new(false);

#[tauri::command(async)]
fn local_server_sharing_status() -> Result<sharing::SharingStatus, String> {
    Ok(sharing::status())
}

#[tauri::command]
async fn local_server_sharing_enable() -> Result<sharing::SharingStatus, String> {
    if SHARING_BUSY.swap(true, Ordering::SeqCst) {
        return Err("正在切换共享状态，请稍候".to_owned());
    }
    let joined = tauri::async_runtime::spawn_blocking(sharing::enable)
        .await
        .map_err(|error| error.to_string());
    SHARING_BUSY.store(false, Ordering::SeqCst);
    joined?
}

#[tauri::command]
async fn local_server_sharing_disable() -> Result<sharing::SharingStatus, String> {
    if SHARING_BUSY.swap(true, Ordering::SeqCst) {
        return Err("正在切换共享状态，请稍候".to_owned());
    }
    let joined = tauri::async_runtime::spawn_blocking(sharing::disable)
        .await
        .map_err(|error| error.to_string());
    SHARING_BUSY.store(false, Ordering::SeqCst);
    joined?
}

#[tauri::command]
async fn local_server_sharing_start_iphlpsvc() -> Result<sharing::SharingStatus, String> {
    if SHARING_BUSY.swap(true, Ordering::SeqCst) {
        return Err("正在切换共享状态，请稍候".to_owned());
    }
    let joined = tauri::async_runtime::spawn_blocking(sharing::start_iphlpsvc)
        .await
        .map_err(|error| error.to_string());
    SHARING_BUSY.store(false, Ordering::SeqCst);
    joined?
}

#[tauri::command(async)]
fn open_webview(app: tauri::AppHandle, url: String) -> Result<(), String> {
    validate_http_url(&url)?;
    let parsed: tauri::Url = url
        .parse()
        .map_err(|error| format!("链接格式无效：{error}"))?;
    if let Some(window) = app.get_webview_window("link") {
        window.navigate(parsed).map_err(|error| error.to_string())?;
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let title = parsed.host_str().unwrap_or("链接").to_owned();
    #[allow(unused_mut)]
    let mut builder =
        tauri::WebviewWindowBuilder::new(&app, "link", tauri::WebviewUrl::External(parsed))
            .title(title)
            .inner_size(1024.0, 768.0)
            .resizable(true);
    #[cfg(windows)]
    if let Some(extra) = additional_browser_args() {
        builder = builder.additional_browser_args(&extra);
    }
    builder.build().map_err(|error| error.to_string())?;
    Ok(())
}

/// 应用内打开本机服务端的管理界面。
///
/// 服务端页面是同一个 webapp，但它的 origin 是服务端地址：Tauri 里 `isTauri()` 为真，
/// 页面不会像浏览器那样自动用 `location.origin`，会停在「连接服务器」。在窗口创建时注入
/// 一次 localStorage，页面启动就能直接连到这个服务端；不依赖服务端镜像里的前端版本。
#[tauri::command(async)]
fn open_local_server_webview(app: tauri::AppHandle, url: String) -> Result<(), String> {
    validate_http_url(&url)?;
    let parsed: tauri::Url = url
        .parse()
        .map_err(|error| format!("链接格式无效：{error}"))?;
    let origin = parsed.origin().ascii_serialization();
    let script = format!(
        "try {{ localStorage.setItem('beecodeai_server_url', {origin:?}); }} catch (error) {{}}"
    );
    if let Some(window) = app.get_webview_window("local-server") {
        window.navigate(parsed).map_err(|error| error.to_string())?;
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let title = parsed.host_str().unwrap_or("本机服务端").to_owned();
    #[allow(unused_mut)]
    let mut builder =
        tauri::WebviewWindowBuilder::new(&app, "local-server", tauri::WebviewUrl::External(parsed))
            .title(title)
            .inner_size(1200.0, 900.0)
            .resizable(true)
            .initialization_script(script);
    #[cfg(windows)]
    if let Some(extra) = additional_browser_args() {
        builder = builder.additional_browser_args(&extra);
    }
    builder.build().map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command(async)]
fn open_external(url: String) -> Result<(), String> {
    validate_http_url(&url)?;
    open::that_detached(&url).map_err(|error| format!("打开失败：{error}"))
}

/// 在独立 webview 中打印导出 HTML。
///
/// wry 只暴露 `Webview::print()`（内部走 `PrintOperation::run_dialog`），并没有连接
/// WebKitGTK 的 `print` 信号，因此渲染进程里的 `window.print()` 不会弹原生对话框。
/// 这里先让窗口加载完成，再在 `on_page_load(Finished)` 之后把 HTML 注入当前 document
/// （注入在加载之后，不会被 index.html 覆盖），DOM 稳定后由 `print_ready` 调 wry 打印；
/// 内容为空或调度失败会把错误回传前端。
#[tauri::command]
async fn print_export_html(
    app: tauri::AppHandle,
    state: tauri::State<'_, PrintState>,
    html: String,
    file_name: String,
) -> Result<(), String> {
    if html.trim().is_empty() {
        return Err("导出内容为空".to_owned());
    }
    // 参数名不可信：统一 sanitize（与下载 harness 同口径），只留单一路径组件。
    let safe_name = sanitize_filename(&file_name);
    if let Some(existing) = app.get_webview_window("print") {
        let _ = existing.close();
    }
    let (sender, receiver) = std::sync::mpsc::channel();
    *state.0.lock().map_err(|_| "打印状态不可用".to_owned())? = Some(sender);
    let encoded = serde_json::to_string(&html).map_err(|error| error.to_string())?;
    let encoded_name = serde_json::to_string(&safe_name).map_err(|error| error.to_string())?;
    let injected = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let injected_in_callback = injected.clone();
    #[allow(unused_mut)]
    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        "print",
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("打印导出")
    .visible(true)
    .inner_size(900.0, 700.0)
    .on_page_load(move |window, payload| {
        if payload.event() != tauri::webview::PageLoadEvent::Finished {
            return;
        }
        if injected_in_callback.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let script = format!(
            "document.open();document.write({encoded});document.close();\
                 (function wait() {{ \
                    if (document.readyState === 'complete') {{ \
                      var text = document.body ? (document.body.innerText || '') : ''; \
                      window.__TAURI_INTERNALS__.invoke('print_ready', \
                        {{ contentLength: text.trim().length, fileName: {encoded_name} }}); \
                    }} else {{ setTimeout(wait, 100); }} \
                 }})();"
        );
        let _ = window.eval(script);
    });
    #[cfg(windows)]
    if let Some(extra) = additional_browser_args() {
        builder = builder.additional_browser_args(&extra);
    }
    builder
        .build()
        .map_err(|error| format!("创建打印窗口失败：{error}"))?;
    // 打印对话框可能停留任意久（选打印机 / 打印到文件 / 选保存位置），不能用短超时在用户
    // 还停留时提前报错；与原有 web 打印路径一致，用 10 分钟兜底，且超时/失败时关掉打印窗口。
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv_timeout(Duration::from_secs(600))
            .map_err(|_| "打印窗口长时间未就绪，已取消".to_owned())?
    })
    .await
    .map_err(|error| error.to_string())?;
    if outcome.is_err() {
        if let Some(window) = app.get_webview_window("print") {
            let _ = window.close();
        }
    }
    outcome
}

#[tauri::command(async)]
fn print_ready(
    app: tauri::AppHandle,
    state: tauri::State<'_, PrintState>,
    content_length: usize,
    file_name: String,
) -> Result<(), String> {
    #[cfg(not(windows))]
    let _ = &file_name;
    // 显式按 label 找打印窗口：不能依赖命令注入的 window，避免误操作用户主窗口。
    let Some(window) = app.get_webview_window("print") else {
        return Err("打印窗口不存在".to_owned());
    };
    if content_length == 0 {
        let result = Err("打印内容为空".to_owned());
        if let Some(sender) = state.0.lock().ok().and_then(|mut guard| guard.take()) {
            let _ = sender.send(result.clone());
        }
        return result;
    }
    // 仅 Windows + GUI harness：BEECODEAI_DESKTOP_HARNESS_SAVE_DIR 存在时用 WebView2
    // PrintToPdf 按 file_name 经 sanitize_filename 派生的文件名写盘（与下载 harness
    // 同口径），供 winops 落盘断言，跳过打印预览对话框。生产不设该 env，不走此分支。
    #[cfg(windows)]
    if let Some(dir) = print_pdf_dir() {
        return harness_print_to_pdf(&window, &state, dir, file_name);
    }
    let result = window.print().map_err(|error| format!("打印失败：{error}"));
    if let Some(sender) = state.0.lock().ok().and_then(|mut guard| guard.take()) {
        let _ = sender.send(result.clone());
    }
    // 关窗时机：
    // - 非 Windows：wry 的原生打印对话框阻塞主线程，3s 后关掉打印窗口。
    // - Windows：WebView2 打印预览首帧渲染就要 1-2s，用户还要选打印机/另存为 PDF；
    //   3s 硬关会赶在用户点「打印」前取消打印，所以不自动关，由用户点预览的关闭
    //   按钮；失败/10 分钟超时时仍由 print_export_html 关窗。
    #[cfg(not(windows))]
    {
        let window_for_close = window.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            let _ = window_for_close.close();
        });
    }
    result
}

/// 仅 Windows + GUI harness：用 WebView2 `PrintToPdf` 把打印窗口内容写成
/// `<harness_save_dir>/<file_name 经 sanitize_filename 派生>`（winops PDF step 断言该文件），完成回调
/// 经 `PrintState` 把结果回传给 `print_export_html`。生产不启用。
#[cfg(windows)]
fn harness_print_to_pdf(
    window: &tauri::WebviewWindow,
    state: &tauri::State<'_, PrintState>,
    dir: std::path::PathBuf,
    file_name: String,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2PrintSettings, ICoreWebView2_7,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows::core::{Interface, HSTRING};

    let sender = state
        .0
        .lock()
        .map_err(|_| "打印状态不可用".to_owned())?
        .take();
    let path = dir.join(sanitize_filename(&file_name));
    // PrintToPdf 对不存在的目录或已存在的文件会失败：先建目录并删掉旧文件。
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建打印保存目录失败：{error}"))?;
    let _ = std::fs::remove_file(&path);
    let path_h = HSTRING::from(path.as_os_str());
    window
        .with_webview(move |platform| {
            let fail = |result: Result<(), String>| {
                if let Some(sender) = sender.as_ref() {
                    let _ = sender.send(result);
                }
            };
            let controller = platform.controller();
            let core = match unsafe { controller.CoreWebView2() } {
                Ok(core) => core,
                Err(error) => {
                    fail(Err(format!("PrintToPdf 获取 WebView2 失败：{error}")));
                    return;
                }
            };
            let core: ICoreWebView2_7 = match core.cast() {
                Ok(core) => core,
                Err(error) => {
                    fail(Err(format!("PrintToPdf 不受支持：{error}")));
                    return;
                }
            };
            let sender_for_handler = sender.clone();
            let handler = PrintToPdfCompletedHandler::create(Box::new(move |error_code, ok| {
                if let Some(sender) = sender_for_handler.as_ref() {
                    let result = if error_code.is_ok() && ok {
                        Ok(())
                    } else {
                        Err(format!("PrintToPdf 失败：{error_code:?}"))
                    };
                    let _ = sender.send(result);
                }
                Ok(())
            }));
            // A4 8.27×11.69 in + 20mm margin（v3 契约）；WebView2 单位是英寸。
            let environment =
                match unsafe { platform.environment().cast::<ICoreWebView2Environment6>() } {
                    Ok(environment) => environment,
                    Err(error) => {
                        fail(Err(format!("PrintToPdf 打印设置不受支持：{error}")));
                        return;
                    }
                };
            let settings = match unsafe { environment.CreatePrintSettings() } {
                Ok(settings) => settings,
                Err(error) => {
                    fail(Err(format!("PrintToPdf 创建打印设置失败：{error}")));
                    return;
                }
            };
            let margin_inches = 20.0 / 25.4;
            if let Err(error) = unsafe {
                settings
                    .SetPageWidth(8.27)
                    .and_then(|_| settings.SetPageHeight(11.69))
                    .and_then(|_| settings.SetMarginTop(margin_inches))
                    .and_then(|_| settings.SetMarginBottom(margin_inches))
                    .and_then(|_| settings.SetMarginLeft(margin_inches))
                    .and_then(|_| settings.SetMarginRight(margin_inches))
            } {
                fail(Err(format!("PrintToPdf 设置 A4 版式失败：{error}")));
                return;
            }
            if let Err(error) = unsafe { core.PrintToPdf(&path_h, &settings, &handler) } {
                if let Some(sender) = sender.as_ref() {
                    let _ = sender.send(Err(format!("PrintToPdf 调用失败：{error}")));
                }
            }
        })
        .map_err(|error| format!("PrintToPdf 调度失败：{error}"))?;
    Ok(())
}

/// 提权助手入口：--sharing-* 子命令在这里执行，结果写 --result-file。
pub fn run_sharing_helper(args: &[String]) {
    sharing::run_helper(args);
}

pub fn run(start_hidden: bool) {
    if manual_open_clears_quit_marker(start_hidden) {
        let _ = fs::remove_file(quit_marker_path());
    }
    #[cfg(windows)]
    write_autostart_registry();
    tauri::Builder::default()
        .manage(PrintState::default())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .setup(move |app| {
            // 窗口在 Rust 侧创建（config windows 为空）。WebView2 要求共享同一 data directory
            // 的实例使用相同浏览器参数，所以 main/link/print 统一经 additional_browser_args()
            // 应用 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS；生产不设该 env，行为与默认一致。
            let app_name = app.package_info().name.clone();
            #[allow(unused_mut)]
            let mut window_builder =
                tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                    .title(&app_name)
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(MIN_INNER_WIDTH, MIN_INNER_HEIGHT)
                    .resizable(true)
                    .visible(!start_hidden)
                    .center();
            #[cfg(windows)]
            if let Some(extra) = additional_browser_args() {
                window_builder = window_builder.additional_browser_args(&extra);
            }
            // 仅 devtools/harness 构建：注入初始路由便于真机截图；
            // 生产构建该分支不编译（且生产不设该 env），绝不注入。
            #[cfg(any(debug_assertions, feature = "devtools"))]
            if let Ok(route) = std::env::var("BEECODEAI_DESKTOP_INITIAL_ROUTE") {
                if route.starts_with('/') {
                    let script = format!(
                        "window.__BEECODEAI_INITIAL_ROUTE__ = {}",
                        serde_json::to_string(&route).unwrap_or_else(|_| "\"/home\"".to_owned())
                    );
                    window_builder = window_builder.initialization_script(&script);
                }
            }
            let _ = window_builder.build()?;
            if let Some(window) = app.get_webview_window("main") {
                clamp_window_to_work_area(&window, !start_hidden);
            }
            if !start_hidden {
                std::thread::spawn(|| {
                    #[cfg(windows)]
                    if let Err(error) = ensure_daemon_seed() {
                        if let Ok(mut startup) = startup_error().lock() {
                            *startup = Some(error);
                        }
                        return;
                    }
                    if let Err(error) = start_configured_daemon() {
                        if let Ok(mut startup) = startup_error().lock() {
                            *startup = Some(error);
                        }
                    }
                });
            }
            let open = tauri::menu::MenuItem::with_id(app, "open", "打开", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&open])?;
            let mut tray = tauri::tray::TrayIconBuilder::new()
                .menu(&menu)
                .tooltip(&app_name);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, event| {
                if event.id.as_ref() == "open" {
                    show_main_window(app);
                }
            })
            .on_tray_icon_event(|tray, event| {
                if let tauri::tray::TrayIconEvent::Click {
                    button,
                    button_state,
                    ..
                } = event
                {
                    if button == tauri::tray::MouseButton::Left
                        && button_state == tauri::tray::MouseButtonState::Up
                    {
                        show_main_window(&tray.app_handle());
                    }
                }
            })
            .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // 只有主窗口的「关闭」= 最小化到托盘；link 等辅助窗口按普通窗口关闭。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            status,
            save_config,
            host_settings,
            set_keep_awake,
            set_run_as_admin,
            start_daemon,
            stop_daemon,
            uninstall_daemon,
            restart_daemon,
            quit_daemon,
            update::update_status,
            update::update_check,
            update::update_download,
            update::update_apply,
            read_logs,
            save_file,
            download_file,
            open_webview,
            open_local_server_webview,
            open_external,
            print_export_html,
            print_ready,
            local_server::local_server_status,
            local_server::local_server_install,
            local_server::local_server_stop,
            local_server::local_server_start,
            local_server_sharing_status,
            local_server_sharing_enable,
            local_server_sharing_disable,
            local_server_sharing_start_iphlpsvc
        ])
        .run(tauri::generate_context!())
        .expect("error while running BeeCodeAI desktop");
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn daemon_cli_working_directory_exists() {
        assert!(super::daemon_cli_working_directory().is_dir());
    }

    fn temp_log_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("beecodeai-log-export-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp log dir");
        dir
    }

    #[test]
    fn log_export_keeps_known_order_and_appends_extra() {
        let dir = temp_log_dir("order");
        fs::write(dir.join("install-hook.log"), "hook").unwrap();
        fs::write(dir.join("daemon.log"), "daemon").unwrap();
        fs::write(dir.join("extra.log"), "extra").unwrap();
        let view = super::read_log_export(&dir);
        let names: Vec<&str> = view.files.iter().map(|file| file.name.as_str()).collect();
        assert_eq!(names, vec!["daemon.log", "install-hook.log", "extra.log"]);
        assert_eq!(view.files[0].text, "daemon");
        assert!(!view.files[0].truncated);
        assert!(!view.dir.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn log_export_truncates_to_last_two_megabytes_on_line_boundary() {
        let dir = temp_log_dir("truncate");
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n";
        let lines = (super::LOG_TAIL_CAP_BYTES as usize / line.len()) + 100;
        fs::write(dir.join("daemon.log"), line.repeat(lines)).unwrap();
        let view = super::read_log_export(&dir);
        let file = &view.files[0];
        assert!(file.truncated);
        assert!(file.size > super::LOG_TAIL_CAP_BYTES);
        assert!(file.text.len() <= super::LOG_TAIL_CAP_BYTES as usize);
        assert!(file.text.starts_with(line));
        assert!(file.text.ends_with('\n'));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn log_export_skips_missing_files() {
        let dir = temp_log_dir("missing");
        let view = super::read_log_export(&dir);
        assert!(view.files.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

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

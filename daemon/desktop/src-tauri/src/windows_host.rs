use crate::host::env_block::environment_block_from;
use crate::host::paths::{
    adjacent_daemon, app_root, deployment, quit_marker_path, windows_daemon_dir,
};
use crate::host::{child_exit_result, should_restart_daemon_host};
use crate::platform::hidden_command;
use beecodeai_host_protocol::{
    decide_package_daemon_refresh, decide_recovery, decode_scheduled_task_output, healthy_build_id,
    is_stale_upgrade_entry, parse_computer_config, parse_inspect, parse_local_status,
    parse_runtime_state, parse_sync_response, parse_task_definition, same_task_definition,
    sync_endpoint, HealthGate, HostConnection, HostSyncRequest, InspectResult,
    PackageDaemonDecision, RuntimeState, StableHealth, SyncOutcome, SyncStatus, TaskDefinition,
    HEALTH_STABLE_MS, HEALTH_TIMEOUT_MS,
};
use sha2::{Digest, Sha256};
use std::ffi::{c_void, OsStr};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, SYSTEMTIME,
    WAIT_OBJECT_0,
};
use windows_sys::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_FLAG_SECURE,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Power::SetThreadExecutionState;
use windows_sys::Win32::System::SystemInformation::GetLocalTime;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken,
    ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, INFINITE, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTF_USESTDHANDLES, STARTUPINFOW,
};

const STILL_ACTIVE: u32 = 259;
const MAX_LOG_BYTES: u64 = 10 * 1024 * 1024;
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const INSPECT_TIMEOUT: Duration = Duration::from_secs(10);
const INSPECT_TIMEOUT_HOOK: Duration = Duration::from_secs(4);
/// 安装/更新 hook：/End 后等旧 daemon 退出（不 /Run，由 APP/登录拉起 Host）。
const HOOK_STOP_WAIT: Duration = Duration::from_secs(2);
const SYNC_WAIT_MS: u32 = 10_000;
const SYNC_MAX_RUN_MS: u64 = 8_000;
const SYNC_REQUEST_TIMEOUT_MS: i32 = 2_500;
const DOWNLOAD_RECEIVE_TIMEOUT_MS: i32 = 30_000;
const STOP_TIMEOUT: Duration = Duration::from_secs(30);
const RESTART_DELAY: Duration = Duration::from_secs(5);

/// 健康门窗口（StableHealth：连续稳定 stable_ms，硬超时 timeout_ms）。
#[derive(Clone, Copy)]
struct HealthWindow {
    stable_ms: u64,
    timeout_ms: u64,
}

/// 包内 daemon 与 Host 是同一份构建产物，可信度高于下载候选：稳定 5s / 超时 20s。
const PACKAGE_HEALTH: HealthWindow = HealthWindow {
    stable_ms: 5_000,
    timeout_ms: 20_000,
};

/// Server 下发的下载候选沿用既有口径。
const UPGRADE_HEALTH: HealthWindow = HealthWindow {
    stable_ms: HEALTH_STABLE_MS,
    timeout_ms: HEALTH_TIMEOUT_MS,
};

const ES_CONTINUOUS: u32 = 0x8000_0000;
const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

/// 只置 SYSTEM_REQUIRED，不置 DISPLAY_REQUIRED：屏幕照常熄灭，系统不进入空闲待机。
fn power_flags(enabled: bool) -> u32 {
    if enabled {
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    } else {
        ES_CONTINUOUS
    }
}

/// 线程级电源请求：必须在同一个线程置位/清除；由 `run_daemon_host` 主循环持有。
struct PowerRequest {
    active: bool,
}

impl Default for PowerRequest {
    fn default() -> Self {
        Self { active: false }
    }
}

impl PowerRequest {
    fn set(&mut self, enabled: bool) {
        if self.active == enabled {
            return;
        }
        // 首次调用成功时“前一个状态”可能就是 0，不能仅凭返回值判失败；
        // 真正的判据是 powercfg /requests 里 [PROCESS] 条目的出现/消失。
        unsafe { SetThreadExecutionState(power_flags(enabled)) };
        self.active = enabled;
    }
}

impl Drop for PowerRequest {
    fn drop(&mut self) {
        if self.active {
            unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
            self.active = false;
        }
    }
}

/// 当前进程令牌是否已提权（High）。只用于上报；不改变任何权限。
pub(crate) fn is_process_elevated() -> bool {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut elevation: TOKEN_ELEVATION = std::mem::zeroed();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            &mut elevation as *mut TOKEN_ELEVATION as *mut c_void,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        CloseHandle(token);
        ok != 0 && elevation.TokenIsElevated != 0
    }
}

/// whoami /groups 输出里是否包含 BUILTIN\Administrators 的 SID。
/// split token（UAC 过滤）中该组以 deny-only 出现，但 SID 仍在；标准用户没有。
pub(crate) fn groups_include_administrators(text: &str) -> bool {
    text.to_ascii_lowercase().contains("s-1-5-32-544")
}

/// 当前 Windows 用户是否属于本机 Administrators 组。只用于管理员模式的前置判断。
pub(crate) fn current_user_is_admin() -> bool {
    match hidden_command(OsStr::new("whoami")).arg("/groups").output() {
        Ok(output) if output.status.success() => {
            groups_include_administrators(&String::from_utf8_lossy(&output.stdout))
        }
        _ => false,
    }
}

/// buildId 形如 `<14位时间>-<12位git sha>`；取 git 后缀做同版本判断。
fn build_commit(build_id: &str) -> Option<&str> {
    let (_, suffix) = build_id.rsplit_once('-')?;
    (suffix.len() == 12 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(suffix)
}

/// 开发构建/格式不认识时放行（由调用方决定是否执行）；两侧都有合法后缀时必须一致。
pub(crate) fn same_build_commit(left: &str, right: &str) -> bool {
    match (build_commit(left), build_commit(right)) {
        (Some(left), Some(right)) => left == right,
        _ => true,
    }
}

struct Job(HANDLE);

impl Drop for Job {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

struct Process {
    process: HANDLE,
    job: Job,
}

impl Drop for Process {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.process) };
    }
}

enum WaitResult {
    Signaled(u32),
    Timeout,
}

impl Process {
    fn wait(&self, timeout_ms: u32) -> WaitResult {
        let result = unsafe { WaitForSingleObject(self.process, timeout_ms) };
        if result == WAIT_OBJECT_0 {
            let mut code = STILL_ACTIVE;
            unsafe { GetExitCodeProcess(self.process, &mut code) };
            WaitResult::Signaled(code)
        } else {
            WaitResult::Timeout
        }
    }

    fn terminate_job(&self) -> Result<(), String> {
        let ok = unsafe { TerminateJobObject(self.job.0, 1) };
        if ok == 0 {
            return Err(format!(
                "TerminateJobObject failed: Win32 error {}",
                last_error()
            ));
        }
        Ok(())
    }

    fn active_processes(&self) -> Option<u32> {
        unsafe {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
            let ok = QueryInformationJobObject(
                self.job.0,
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of_val(&info) as u32,
                null_mut(),
            );
            if ok == 0 {
                None
            } else {
                Some(info.ActiveProcesses)
            }
        }
    }
}

fn last_error() -> u32 {
    unsafe { GetLastError() }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn command_line(executable: &Path, args: &[String]) -> Vec<u16> {
    let mut values = vec![quote_arg(&executable.to_string_lossy())];
    values.extend(args.iter().map(|arg| quote_arg(arg)));
    wide(&values.join(" "))
}

pub(crate) fn quote_arg(value: &str) -> String {
    if !value.is_empty() && !value.chars().any(char::is_whitespace) && !value.contains('"') {
        return value.to_owned();
    }
    let mut quoted = String::from("\"");
    let mut backslashes = 0;
    for character in value.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
                quoted.push('"');
                backslashes = 0;
            }
            _ => {
                quoted.push_str(&"\\".repeat(backslashes));
                quoted.push(character);
                backslashes = 0;
            }
        }
    }
    quoted.push_str(&"\\".repeat(backslashes * 2));
    quoted.push('"');
    quoted
}

fn environment_block(owner_pid: Option<u32>) -> Vec<u16> {
    let source = std::env::vars().collect::<Vec<_>>();
    let code = deployment().unwrap_or_default();
    let host_binary = std::env::current_exe()
        .ok()
        .map(|path| path.to_string_lossy().into_owned());
    environment_block_from(
        owner_pid,
        &source,
        &code,
        host_binary.as_deref(),
        Some(is_process_elevated()),
    )
}

/// Daemon host mode arguments：不传端口，由 Daemon 自己随机绑定并发布。
pub(super) fn daemon_host_args() -> Vec<String> {
    vec!["daemon".to_owned(), "run".to_owned()]
}

fn log_handles(path: &Path) -> Result<(File, File), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "log path has no parent".to_owned())?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    if let Ok(metadata) = std::fs::metadata(path) {
        if metadata.len() >= MAX_LOG_BYTES {
            let first_backup = path.with_extension("log.1");
            let second_backup = path.with_extension("log.2");
            let _ = std::fs::remove_file(&second_backup);
            if first_backup.exists() {
                std::fs::rename(&first_backup, &second_backup)
                    .map_err(|error| error.to_string())?;
            }
            std::fs::rename(path, &first_backup).map_err(|error| error.to_string())?;
        }
    }
    let stdout = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| error.to_string())?;
    let stderr = stdout.try_clone().map_err(|error| error.to_string())?;
    Ok((stdout, stderr))
}

fn create_job() -> Result<Job, String> {
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err(format!(
                "CreateJobObjectW failed: Win32 error {}",
                last_error()
            ));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            std::mem::size_of_val(&limits) as u32,
        ) == 0
        {
            CloseHandle(handle);
            return Err(format!(
                "SetInformationJobObject failed: Win32 error {}",
                last_error()
            ));
        }
        Ok(Job(handle))
    }
}

fn spawn_owned(
    executable: &Path,
    args: &[String],
    log_path: &Path,
    cwd: &Path,
    worker_owner: bool,
) -> Result<Process, String> {
    let job = create_job()?;
    let (stdout, stderr) = log_handles(log_path)?;
    let stdout_handle = stdout.as_raw_handle() as HANDLE;
    let stderr_handle = stderr.as_raw_handle() as HANDLE;
    if unsafe { SetHandleInformation(stdout_handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0
        || unsafe { SetHandleInformation(stderr_handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) }
            == 0
    {
        return Err(format!(
            "SetHandleInformation failed: Win32 error {}",
            last_error()
        ));
    }
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdOutput = stdout_handle;
    startup.hStdError = stderr_handle;
    let mut process_info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let mut command = command_line(executable, args);
    let mut environment = environment_block(worker_owner.then_some(std::process::id()));
    let current_directory = wide(&cwd.to_string_lossy());
    let created = unsafe {
        CreateProcessW(
            null(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
            environment.as_mut_ptr() as *mut c_void,
            current_directory.as_ptr(),
            &startup,
            &mut process_info,
        )
    };
    drop(stdout);
    drop(stderr);
    if created == 0 {
        return Err(format!(
            "CreateProcessW failed: Win32 error {}",
            last_error()
        ));
    }
    let assigned = unsafe { AssignProcessToJobObject(job.0, process_info.hProcess) };
    if assigned == 0 {
        let error = last_error();
        unsafe {
            TerminateProcess(process_info.hProcess, 1);
            CloseHandle(process_info.hThread);
            CloseHandle(process_info.hProcess);
        }
        return Err(format!(
            "AssignProcessToJobObject failed: Win32 error {error}"
        ));
    }
    if unsafe { ResumeThread(process_info.hThread) } == u32::MAX {
        let error = last_error();
        unsafe {
            TerminateProcess(process_info.hProcess, 1);
            CloseHandle(process_info.hThread);
            CloseHandle(process_info.hProcess);
        }
        return Err(format!("ResumeThread failed: Win32 error {error}"));
    }
    unsafe { CloseHandle(process_info.hThread) };
    Ok(Process {
        process: process_info.hProcess,
        job,
    })
}

fn wait(process: &Process) -> u32 {
    match process.wait(INFINITE) {
        WaitResult::Signaled(code) => code,
        WaitResult::Timeout => STILL_ACTIVE,
    }
}

// daemon supervisor（host 持有并重启自己的 daemon 子进程）

struct DaemonSupervisor {
    daemon_path: PathBuf,
    log_path: PathBuf,
    process: Option<Process>,
}

impl DaemonSupervisor {
    fn new(daemon_path: PathBuf, log_path: PathBuf) -> Self {
        Self {
            daemon_path,
            log_path,
            process: None,
        }
    }

    fn is_running(&self) -> bool {
        self.process.is_some()
    }

    fn spawn(&mut self) -> Result<(), String> {
        if self.process.is_some() {
            return Ok(());
        }
        let cwd = self
            .daemon_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let process = spawn_owned(
            &self.daemon_path,
            &daemon_host_args(),
            &self.log_path,
            &cwd,
            false,
        )?;
        self.process = Some(process);
        Ok(())
    }

    fn wait_timeout(&self, timeout_ms: u32) -> Option<WaitResult> {
        self.process
            .as_ref()
            .map(|process| process.wait(timeout_ms))
    }

    /// 终止 Job 并等到 Job 内进程全部退出、文件锁释放；超时也返回（替换走重试）。
    fn stop(&mut self) -> Result<(), String> {
        let Some(process) = self.process.take() else {
            return Ok(());
        };
        let terminate_result = process.terminate_job();
        let deadline = Instant::now() + STOP_TIMEOUT;
        loop {
            if process.active_processes() == Some(0) {
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        drop(process);
        terminate_result
    }
}

// 路径

struct HostPaths {
    data_root: PathBuf,
    bin_dir: PathBuf,
    daemon_path: PathBuf,
    backup_path: PathBuf,
    task_xml_backup: PathBuf,
    config_path: PathBuf,
}

impl HostPaths {
    fn discover() -> Result<Self, String> {
        let home = std::env::var("USERPROFILE")
            .map_err(|_| "USERPROFILE is required for the Windows host".to_owned())?;
        let deployment = deployment()?;
        let data_root = Path::new(&home).join(format!(".beecodeai-{deployment}"));
        let bin_dir = windows_daemon_dir(&deployment);
        let daemon_path = bin_dir.join("beecodeai.exe");
        Ok(Self {
            data_root: data_root.clone(),
            bin_dir: bin_dir.clone(),
            backup_path: PathBuf::from(format!("{}.bak", daemon_path.display())),
            task_xml_backup: bin_dir.join("beecodeai-task.xml.bak"),
            config_path: data_root.join("daemon-config.json"),
            daemon_path,
        })
    }
}

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("{}-{}", std::process::id(), nanos)
}

fn cleanup_stale_upgrade_entries(bin_dir: &Path) {
    let Ok(entries) = fs::read_dir(bin_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_stale_upgrade_entry(&name) {
            continue;
        }
        let path = entry.path();
        if fs::remove_dir_all(&path).is_err() {
            let _ = fs::remove_file(&path);
        }
    }
}

fn copy_atomic(source: &Path, destination: &Path) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| format!("no parent for {}", destination.display()))?;
    let temporary = parent.join(format!(".{}.tmp", unique_suffix()));
    let result = (|| -> std::io::Result<()> {
        fs::copy(source, &temporary)?;
        fs::rename(&temporary, destination)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|error| {
        format!(
            "copy {} -> {} failed: {error}",
            source.display(),
            destination.display()
        )
    })
}

/// 原子替换（Windows MoveFileEx REPLACE_EXISTING），释放文件锁有延迟时重试。
fn replace_file_with_retry(source: &Path, destination: &Path) -> Result<(), String> {
    let deadline = Instant::now() + STOP_TIMEOUT;
    loop {
        match fs::rename(source, destination) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if Instant::now() >= deadline {
                    return Err(format!("replace {} failed: {error}", destination.display()));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
}

// WinHTTP 传输

struct WinHttpHandle(*mut c_void);

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { WinHttpCloseHandle(self.0) };
        }
    }
}

struct HttpResponse {
    _connect: WinHttpHandle,
    request: WinHttpHandle,
}

struct HttpUrl {
    secure: bool,
    host: String,
    port: u16,
    path: String,
}

fn parse_http_url(url: &str) -> Result<HttpUrl, String> {
    let (scheme, rest) = url
        .split_once("://")
        .ok_or_else(|| format!("invalid URL: {url}"))?;
    let secure = match scheme.to_ascii_lowercase().as_str() {
        "http" => false,
        "https" => true,
        other => return Err(format!("unsupported URL scheme: {other}")),
    };
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], rest[index..].to_owned()),
        None => (rest, "/".to_owned()),
    };
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => (
            host.to_owned(),
            port.parse::<u16>()
                .map_err(|error| format!("invalid URL port: {error}"))?,
        ),
        _ => (authority.to_owned(), if secure { 443 } else { 80 }),
    };
    if host.is_empty() {
        return Err(format!("invalid URL host: {url}"));
    }
    Ok(HttpUrl {
        secure,
        host,
        port,
        path,
    })
}

struct WinHttpClient {
    session: WinHttpHandle,
}

impl WinHttpClient {
    fn new() -> Result<Self, String> {
        let session = unsafe {
            WinHttpOpen(
                wide("BeeCodeAI-Host").as_ptr(),
                WINHTTP_ACCESS_TYPE_NO_PROXY,
                null(),
                null(),
                0,
            )
        };
        if session.is_null() {
            return Err(format!("WinHttpOpen failed: Win32 error {}", last_error()));
        }
        let client = Self {
            session: WinHttpHandle(session),
        };
        client.set_receive_timeout(SYNC_REQUEST_TIMEOUT_MS);
        Ok(client)
    }

    fn set_receive_timeout(&self, receive_ms: i32) {
        unsafe {
            WinHttpSetTimeouts(self.session.0, 1_500, 1_500, 2_500, receive_ms);
        }
    }

    fn send(
        &self,
        method: &str,
        url: &str,
        headers: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<HttpResponse, String> {
        let parsed = parse_http_url(url)?;
        let host = wide(&parsed.host);
        let connect = unsafe { WinHttpConnect(self.session.0, host.as_ptr(), parsed.port, 0) };
        if connect.is_null() {
            return Err(format!(
                "WinHttpConnect failed: Win32 error {}",
                last_error()
            ));
        }
        let connect = WinHttpHandle(connect);
        let path = wide(&parsed.path);
        let method_wide = wide(method);
        let flags = if parsed.secure {
            WINHTTP_FLAG_SECURE
        } else {
            0
        };
        let request = unsafe {
            WinHttpOpenRequest(
                connect.0,
                method_wide.as_ptr(),
                path.as_ptr(),
                null(),
                null(),
                null(),
                flags,
            )
        };
        if request.is_null() {
            return Err(format!(
                "WinHttpOpenRequest failed: Win32 error {}",
                last_error()
            ));
        }
        let request = WinHttpHandle(request);
        let headers_wide = headers.map(wide);
        let (headers_ptr, headers_len) = match &headers_wide {
            Some(value) => (value.as_ptr(), u32::MAX),
            None => (null(), 0),
        };
        let (body_ptr, body_len) = match body {
            Some(value) => (value.as_ptr() as *const c_void, value.len() as u32),
            None => (null(), 0),
        };
        let sent = unsafe {
            WinHttpSendRequest(
                request.0,
                headers_ptr,
                headers_len,
                body_ptr,
                body_len,
                body_len,
                0,
            )
        };
        if sent == 0 {
            return Err(format!(
                "WinHttpSendRequest failed: Win32 error {}",
                last_error()
            ));
        }
        let received = unsafe { WinHttpReceiveResponse(request.0, null_mut()) };
        if received == 0 {
            return Err(format!(
                "WinHttpReceiveResponse failed: Win32 error {}",
                last_error()
            ));
        }
        Ok(HttpResponse {
            _connect: connect,
            request,
        })
    }

    fn status_code(response: &HttpResponse) -> Result<u16, String> {
        let mut status: u32 = 0;
        let mut length = std::mem::size_of::<u32>() as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                response.request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(),
                &mut status as *mut u32 as *mut c_void,
                &mut length,
                null_mut(),
            )
        };
        if ok == 0 {
            return Err(format!(
                "WinHttpQueryHeaders failed: Win32 error {}",
                last_error()
            ));
        }
        Ok(status as u16)
    }

    fn read_all(response: &HttpResponse) -> Result<Vec<u8>, String> {
        let mut output = Vec::new();
        loop {
            let mut available: u32 = 0;
            let ok = unsafe { WinHttpQueryDataAvailable(response.request.0, &mut available) };
            if ok == 0 {
                return Err(format!(
                    "WinHttpQueryDataAvailable failed: Win32 error {}",
                    last_error()
                ));
            }
            if available == 0 {
                break;
            }
            let mut buffer = vec![0u8; available as usize];
            let mut read: u32 = 0;
            let ok = unsafe {
                WinHttpReadData(
                    response.request.0,
                    buffer.as_mut_ptr() as *mut c_void,
                    available,
                    &mut read,
                )
            };
            if ok == 0 {
                return Err(format!(
                    "WinHttpReadData failed: Win32 error {}",
                    last_error()
                ));
            }
            if read == 0 {
                break;
            }
            output.extend_from_slice(&buffer[..read as usize]);
        }
        Ok(output)
    }

    fn get(&self, url: &str) -> Result<(u16, Vec<u8>), String> {
        let response = self.send("GET", url, None, None)?;
        let status = Self::status_code(&response)?;
        let body = Self::read_all(&response)?;
        Ok((status, body))
    }

    fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
    ) -> Result<(u16, Vec<u8>), String> {
        let headers =
            format!("Content-Type: application/json\r\nAuthorization: {authorization}\r\n");
        let response = self.send("POST", url, Some(&headers), Some(body.as_bytes()))?;
        let status = Self::status_code(&response)?;
        let received = Self::read_all(&response)?;
        Ok((status, received))
    }

    /// 下载到文件并流式计算 sha256，返回 hex 摘要。
    fn download_to_file(&self, url: &str, destination: &Path) -> Result<String, String> {
        self.set_receive_timeout(DOWNLOAD_RECEIVE_TIMEOUT_MS);
        let result = (|| -> Result<String, String> {
            let response = self.send("GET", url, None, None)?;
            let status = Self::status_code(&response)?;
            if !(200..300).contains(&status) {
                return Err(format!("download failed: HTTP {status}"));
            }
            let mut file = File::create(destination)
                .map_err(|error| format!("create {} failed: {error}", destination.display()))?;
            let mut hasher = Sha256::new();
            loop {
                let mut available: u32 = 0;
                let ok = unsafe { WinHttpQueryDataAvailable(response.request.0, &mut available) };
                if ok == 0 {
                    return Err(format!(
                        "WinHttpQueryDataAvailable failed: Win32 error {}",
                        last_error()
                    ));
                }
                if available == 0 {
                    break;
                }
                let mut buffer = vec![0u8; available as usize];
                let mut read: u32 = 0;
                let ok = unsafe {
                    WinHttpReadData(
                        response.request.0,
                        buffer.as_mut_ptr() as *mut c_void,
                        available,
                        &mut read,
                    )
                };
                if ok == 0 {
                    return Err(format!(
                        "WinHttpReadData failed: Win32 error {}",
                        last_error()
                    ));
                }
                if read == 0 {
                    break;
                }
                let chunk = &buffer[..read as usize];
                hasher.update(chunk);
                file.write_all(chunk)
                    .map_err(|error| format!("write {} failed: {error}", destination.display()))?;
            }
            Ok(hex_digest(hasher.finalize().as_slice()))
        })();
        self.set_receive_timeout(SYNC_REQUEST_TIMEOUT_MS);
        result
    }
}

fn hex_digest(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

// hostSync

fn post_host_sync(
    client: &WinHttpClient,
    connection: &HostConnection,
    installed_build_id: Option<String>,
    status: SyncStatus,
    last_error: Option<String>,
) -> Result<SyncOutcome, String> {
    let endpoint = sync_endpoint(&connection.server_url).map_err(|error| error.message)?;
    let body = HostSyncRequest::new(installed_build_id, status, last_error).to_body();
    let authorization = format!("Computer {}", connection.computer_token);
    let started = Instant::now();
    let mut attempts = 0;
    let mut last_message = String::from("hostSync was never attempted");
    while attempts < 2 {
        if attempts > 0 {
            if started.elapsed() >= Duration::from_millis(SYNC_MAX_RUN_MS) {
                break;
            }
            std::thread::sleep(Duration::from_millis(1_000));
        }
        attempts += 1;
        match client.post_json(&endpoint, &authorization, &body) {
            Ok((status_code, response)) => {
                if (200..300).contains(&status_code) {
                    return parse_sync_response(&response, &connection.server_url)
                        .map_err(|error| error.message);
                }
                let retriable = status_code >= 500 || status_code == 429;
                last_message = format!("hostSync HTTP {status_code}");
                if !retriable {
                    return Err(last_message);
                }
            }
            Err(error) => {
                last_message = error;
            }
        }
        if started.elapsed() >= Duration::from_millis(SYNC_MAX_RUN_MS) {
            break;
        }
    }
    Err(format!("hostSync failed: {last_message}"))
}

fn report_sync(
    client: &WinHttpClient,
    connection: &HostConnection,
    installed_build_id: Option<String>,
    status: SyncStatus,
    last_error: Option<String>,
) {
    if let Err(error) = post_host_sync(client, connection, installed_build_id, status, last_error) {
        eprintln!("BeeCodeAI host: result report failed: {error}");
    }
}

// 本机健康探测

fn read_runtime_state(data_root: &Path) -> Result<Option<RuntimeState>, String> {
    let path = data_root.join("daemon.runtime.json");
    match fs::read_to_string(&path) {
        Ok(text) => parse_runtime_state(&text)
            .map(Some)
            .map_err(|error| error.message),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("read {} failed: {error}", path.display())),
    }
}

fn probe_healthy_build_id(
    client: &WinHttpClient,
    data_root: &Path,
) -> Result<Option<String>, String> {
    let Some(state) = read_runtime_state(data_root)? else {
        return Ok(None);
    };
    let url = format!("http://127.0.0.1:{}/api/daemon/status", state.port);
    let Ok((status, body)) = client.get(&url) else {
        return Ok(None);
    };
    if !(200..300).contains(&status) {
        return Ok(None);
    }
    let parsed = parse_local_status(&body).map_err(|error| error.message)?;
    Ok(healthy_build_id(&parsed, &state))
}

fn monitor_health(
    client: &WinHttpClient,
    data_root: &Path,
    expected_build_id: Option<&str>,
    window: HealthWindow,
) -> bool {
    let mut gate = StableHealth::new(0, window.stable_ms, window.timeout_ms);
    let started = Instant::now();
    loop {
        let now = started.elapsed().as_millis() as u64;
        let healthy = match probe_healthy_build_id(client, data_root) {
            Ok(Some(build_id)) => expected_build_id.is_none_or(|expected| expected == build_id),
            _ => false,
        };
        match gate.observe(now, healthy) {
            HealthGate::Passed => return true,
            HealthGate::TimedOut => return false,
            HealthGate::Pending => std::thread::sleep(Duration::from_millis(1_000)),
        }
    }
}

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

fn export_task_definition(task_name: &str) -> Result<Option<TaskDefinition>, String> {
    match query_task_xml(task_name)? {
        Some(output) => parse_task_definition(&output).map_err(|error| error.message),
        None => Ok(None),
    }
}

/// 只读当前任务 RunLevel；GUI 的 host_settings 读路径用它推导管理员开关，不写设置。
#[cfg(windows)]
pub(crate) fn task_run_level(task_name: &str) -> Option<String> {
    export_task_definition(task_name)
        .ok()
        .flatten()
        .map(|definition| definition.run_level)
}

/// 把当前任务定义原样备份到文件（恢复时按 BOM 自适应解码）；任务不存在返回 false。
fn export_task_xml(task_name: &str, path: &Path) -> Result<bool, String> {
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
fn restore_task_xml(task_name: &str, path: &Path) -> Result<(), String> {
    let bytes =
        fs::read(path).map_err(|error| format!("read {} failed: {error}", path.display()))?;
    let content = decode_scheduled_task_output(&bytes);
    register_task(task_name, &content)
}

/// host 启动修复：用已安装 daemon 的 inspect 定义比较当前任务，不一致时重注册。
/// 只改任务定义（IdleSettings/RunLevel 等），不写 host-settings.json；版本门保证
/// 旧 daemon 不会把新定义写回旧值。
fn repair_task_definition(paths: &HostPaths) -> Result<(), String> {
    let host_executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let inspect = inspect_candidate(
        &paths.daemon_path,
        &paths.data_root,
        &paths.bin_dir,
        &host_executable,
        INSPECT_TIMEOUT,
    )?;
    if !same_build_commit(&inspect.build_id, crate::host::BUILD_ID) {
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

fn register_task(task_name: &str, content: &str) -> Result<(), String> {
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

// 候选二进制检查

/// 包内 daemon（Velopack current\daemon\beecodeai.exe），与安装 hook 的 seed 同源。
fn package_daemon_path() -> PathBuf {
    app_root().join("daemon").join("beecodeai.exe")
}

/// 运行子进程并等待，超时 kill；坏文件/挂起的候选不能把 Host 卡死。
/// stdout/stderr 由独立线程持续读取，避免 `daemon inspect --json` 这类输出（任务 XML +
/// taskDefinition，>4KB）填满匿名管道缓冲，让子进程写阻塞、父进程等不到退出。
fn run_program(program: &Path, args: &[&str], timeout: Duration) -> Result<Output, String> {
    let mut child = hidden_command(program.as_os_str())
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("run {} failed: {error}", program.display()))?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| -> Option<std::thread::JoinHandle<Vec<u8>>> {
        pipe.map(|mut pipe| {
            std::thread::spawn(move || {
                let mut buffer = Vec::new();
                let _ = pipe.read_to_end(&mut buffer);
                buffer
            })
        })
    };
    let mut stdout_handle = drain(
        child
            .stdout
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    );
    let mut stderr_handle = drain(
        child
            .stderr
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    );
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(handle) = stdout_handle.take() {
                    let _ = handle.join();
                }
                if let Some(handle) = stderr_handle.take() {
                    let _ = handle.join();
                }
                return Err(format!("{} timed out after {timeout:?}", program.display()));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("wait {} failed: {error}", program.display()));
            }
        }
    };
    let stdout = stdout_handle
        .take()
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .take()
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn run_version(program: &Path, timeout: Duration) -> Result<String, String> {
    let output = run_program(program, &["--version"], timeout)?;
    if !output.status.success() {
        return Err(format!(
            "{} --version exited {}",
            program.display(),
            output
                .status
                .code()
                .map_or_else(|| "?".to_owned(), |code| code.to_string())
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn probe_build_id(program: &Path) -> Result<String, String> {
    run_version(program, VERSION_PROBE_TIMEOUT)
}

/// 当前用户本地时间，用于 host.log 行首。
fn local_timestamp() -> String {
    let mut time: SYSTEMTIME = unsafe { std::mem::zeroed() };
    unsafe { GetLocalTime(&mut time) };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond
    )
}

/// Host 自己的日志：计划任务里没人收 stderr，host.log 是唯一落点。
fn host_log(paths: &HostPaths, message: &str) {
    let path = paths.bin_dir.join("logs").join("host.log");
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(metadata) = fs::metadata(&path) {
        if metadata.len() >= MAX_LOG_BYTES {
            let backup = path.with_extension("log.1");
            // Windows 的 rename 在目标已存在时失败，先删掉上一份备份。
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(&path, &backup);
        }
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{} {message}", local_timestamp());
    }
    eprintln!("BeeCodeAI host: {message}");
}

/// 进程是否仍存活；只用于等旧 daemon 退出（不做权限判断以外的动作）。
fn process_alive(pid: u32) -> bool {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE
    }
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
pub(crate) fn align_host_task() -> Result<String, String> {
    let paths = HostPaths::discover()?;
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
        host_log(&paths, &summary);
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
        host_log(&paths, &summary);
        return Ok(summary);
    }
    if quit_marker_path().is_file() {
        let summary =
            format!("align task={task} registered={registered} started=false reason=quit");
        host_log(&paths, &summary);
        return Ok(summary);
    }
    stop_task(&task, &paths.data_root);
    let summary =
        format!("align task={task} registered={registered} started=false reason=await-app");
    host_log(&paths, &summary);
    Ok(summary)
}

/// Host 启动自愈：包内 daemon 是默认真源，buildId 与稳定目录不同就对齐（升级、降级都覆盖）。
fn self_heal_daemon_from_package(
    client: &WinHttpClient,
    paths: &HostPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &HostConnection,
) {
    if paths.backup_path.exists() {
        host_log(paths, "package-refresh skipped reason=pending-backup");
        return;
    }
    if supervisor.is_running() {
        host_log(paths, "package-refresh skipped reason=daemon-running");
        return;
    }
    let package = package_daemon_path();
    let package_build = probe_build_id(&package);
    let installed_build = probe_build_id(&paths.daemon_path);
    if let Err(error) = &package_build {
        host_log(
            paths,
            &format!("package-refresh probe=package error={error}"),
        );
    }
    if let Err(error) = &installed_build {
        host_log(
            paths,
            &format!("package-refresh probe=installed error={error}"),
        );
    }
    let decision = decide_package_daemon_refresh(
        package_build.as_ref().ok().map(String::as_str),
        installed_build.as_ref().ok().map(String::as_str),
    );
    host_log(
        paths,
        &format!(
            "package-refresh package={} installed={} decision={}",
            package_build.as_deref().unwrap_or("unreadable"),
            installed_build.as_deref().unwrap_or("unreadable"),
            decision.as_str()
        ),
    );
    if decision != PackageDaemonDecision::Refresh {
        return;
    }
    let Ok(build_id) = package_build else {
        return;
    };
    let staging = paths
        .bin_dir
        .join(format!(".beecodeai-upgrade-package-{}", unique_suffix()));
    if let Err(error) = copy_atomic(&package, &staging) {
        host_log(paths, &format!("package-refresh stage failed: {error}"));
        return;
    }
    // 成功/失败都不上报 Server（避免 failed 清掉 daemonTargetBuildId）；结果行由 swap 统一写。
    let _ = swap_daemon_candidate(
        client,
        paths,
        supervisor,
        connection,
        &staging,
        &build_id,
        PACKAGE_HEALTH,
        "package",
        None,
        false,
    );
    let _ = fs::remove_file(&staging);
}

fn inspect_candidate(
    program: &Path,
    data_root: &Path,
    install_root: &Path,
    host_executable: &Path,
    timeout: Duration,
) -> Result<InspectResult, String> {
    let host_executable_text = host_executable.to_string_lossy().into_owned();
    let data_root_text = data_root.to_string_lossy().into_owned();
    let install_root_text = install_root.to_string_lossy().into_owned();
    let output = run_program(
        program,
        &[
            "daemon",
            "inspect",
            "--data-root",
            &data_root_text,
            "--install-root",
            &install_root_text,
            "--host-executable",
            &host_executable_text,
            "--json",
        ],
        timeout,
    )
    .map_err(|error| format!("run {} daemon inspect failed: {error}", program.display()))?;
    if !output.status.success() {
        return Err(format!(
            "{} daemon inspect exited {}",
            program.display(),
            output
                .status
                .code()
                .map_or_else(|| "?".to_owned(), |code| code.to_string())
        ));
    }
    parse_inspect(&output.stdout).map_err(|error| error.message)
}

// 升级事务

fn load_connection(paths: &HostPaths) -> Result<HostConnection, String> {
    let text = fs::read_to_string(&paths.config_path)
        .map_err(|error| format!("read {} failed: {error}", paths.config_path.display()))?;
    parse_computer_config(&text).map_err(|error| error.message)
}

fn report_failure(
    client: &WinHttpClient,
    connection: &HostConnection,
    paths: &HostPaths,
    message: String,
) -> Result<(), String> {
    let installed = probe_healthy_build_id(client, &paths.data_root)
        .ok()
        .flatten();
    report_sync(
        client,
        connection,
        installed,
        SyncStatus::Failed,
        Some(message.clone()),
    );
    Err(message)
}

fn perform_upgrade(
    client: &WinHttpClient,
    paths: &HostPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &HostConnection,
    plan: beecodeai_host_protocol::InstallPlan,
) -> Result<(), String> {
    let staging_dir = paths
        .bin_dir
        .join(format!(".beecodeai-upgrade-{}", unique_suffix()));
    if let Err(error) = fs::create_dir_all(&staging_dir) {
        return report_failure(
            client,
            connection,
            paths,
            format!("create staging dir failed: {error}"),
        );
    }
    let candidate = staging_dir.join("beecodeai-windows-x64.exe");
    let result = perform_upgrade_inner(client, paths, supervisor, connection, &plan, &candidate);
    let _ = fs::remove_dir_all(&staging_dir);
    result
}

struct TaskSync<'a> {
    name: &'a str,
    content: &'a str,
    expected: &'a TaskDefinition,
}

fn perform_upgrade_inner(
    client: &WinHttpClient,
    paths: &HostPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &HostConnection,
    plan: &beecodeai_host_protocol::InstallPlan,
    candidate: &Path,
) -> Result<(), String> {
    // 下载/sha256/前检查的任一失败（含 I/O）都收敛到二次 sync 报 failed，避免 Server 长期 installing。
    let preflight: Result<InspectResult, String> = (|| {
        let digest = client.download_to_file(&plan.url, candidate)?;
        if digest != plan.sha256 {
            return Err(format!(
                "checksum mismatch: expected {}, got {digest}",
                plan.sha256
            ));
        }
        let version = run_version(candidate, VERSION_PROBE_TIMEOUT)?;
        if version != plan.build_id {
            return Err(format!(
                "candidate --version {version} does not match target {}",
                plan.build_id
            ));
        }
        let host_executable =
            std::env::current_exe().unwrap_or_else(|_| app_root().join("beecodeai-desktop.exe"));
        let inspect = inspect_candidate(
            candidate,
            &paths.data_root,
            &paths.bin_dir,
            &host_executable,
            INSPECT_TIMEOUT,
        )?;
        if inspect.build_id != plan.build_id {
            return Err(format!(
                "candidate inspect buildId {} does not match target {}",
                inspect.build_id, plan.build_id
            ));
        }
        Ok(inspect)
    })();
    let inspect = match preflight {
        Ok(inspect) => inspect,
        Err(message) => return report_failure(client, connection, paths, message),
    };
    let task = inspect
        .service
        .task_definition
        .as_ref()
        .map(|expected| TaskSync {
            name: inspect.service.name.as_str(),
            content: inspect.service.content.as_str(),
            expected,
        });
    swap_daemon_candidate(
        client,
        paths,
        supervisor,
        connection,
        candidate,
        &plan.build_id,
        UPGRADE_HEALTH,
        "hostSync",
        task,
        true,
    )
}

/// 替换稳定目录 daemon 的共用事务（Server 升级与包内自愈共用）：
/// 停 daemon → .bak → 按需备份/重注册任务 → 原子替换 → 起 daemon → 健康门 →
/// 成功删 .bak（report 时上报 ok）/ 失败回滚（report 时上报 failed）。
fn swap_daemon_candidate(
    client: &WinHttpClient,
    paths: &HostPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &HostConnection,
    candidate: &Path,
    build_id: &str,
    window: HealthWindow,
    origin: &str,
    task: Option<TaskSync<'_>>,
    report: bool,
) -> Result<(), String> {
    if let Err(error) = supervisor.stop() {
        return abort_install(
            client,
            connection,
            paths,
            origin,
            build_id,
            format!("stop daemon failed: {error}"),
            report,
        );
    }
    if let Err(error) = copy_atomic(&paths.daemon_path, &paths.backup_path) {
        return abort_install(
            client,
            connection,
            paths,
            origin,
            build_id,
            format!("create .bak failed: {error}"),
            report,
        );
    }
    let mut task_name: Option<String> = None;
    if let Some(sync) = task {
        task_name = Some(sync.name.to_owned());
        // 覆盖生成器全部字段比较；任务缺失/导出失败/字段不可读一律保守重注册。
        let current_user = std::env::var("USERNAME").unwrap_or_default();
        let changed = match export_task_definition(sync.name).ok().flatten() {
            Some(current) => !same_task_definition(sync.expected, &current, &current_user),
            None => true,
        };
        if changed {
            // 旧定义备份 best-effort，仅用于失败回滚；失败不阻止重注册。
            if let Err(error) = export_task_xml(sync.name, &paths.task_xml_backup) {
                eprintln!("host: task xml backup failed: {error}");
            }
            // Task 定义同步只决定 desktop host 的启动方式，与本次 daemon 二进制升级无关。
            // host 可能在 Task 自身的非提权上下文运行，schtasks /Create 会被系统拒绝；
            // 因此这里 best-effort：失败只告警，不阻断 daemon 替换与健康门禁。
            if let Err(error) = register_task(sync.name, sync.content) {
                eprintln!("host: task re-registration failed, continuing daemon upgrade: {error}");
            }
        }
    }
    let outcome: Result<(), String> = (|| {
        replace_file_with_retry(candidate, &paths.daemon_path)?;
        supervisor.spawn()?;
        if !monitor_health(client, &paths.data_root, Some(build_id), window) {
            return Err(format!("health gate failed for buildId {build_id}"));
        }
        Ok(())
    })();
    match outcome {
        Ok(()) => {
            let _ = fs::remove_file(&paths.backup_path);
            let _ = fs::remove_file(&paths.task_xml_backup);
            host_log(
                paths,
                &format!("install result=ok origin={origin} build={build_id}"),
            );
            if report {
                report_sync(
                    client,
                    connection,
                    Some(build_id.to_owned()),
                    SyncStatus::Ok,
                    None,
                );
            }
            Ok(())
        }
        Err(message) => {
            host_log(
                paths,
                &format!(
                    "install result=rollback origin={origin} build={build_id} error={message}"
                ),
            );
            rollback(
                client,
                paths,
                supervisor,
                connection,
                task_name.as_deref(),
                &message,
                report,
            );
            Err(message)
        }
    }
}

/// 替换前的失败（未动二进制）：记一行结果；report 时按 failed 上报。
fn abort_install(
    client: &WinHttpClient,
    connection: &HostConnection,
    paths: &HostPaths,
    origin: &str,
    build_id: &str,
    message: String,
    report: bool,
) -> Result<(), String> {
    host_log(
        paths,
        &format!("install result=rollback origin={origin} build={build_id} error={message}"),
    );
    if report {
        let installed = probe_healthy_build_id(client, &paths.data_root)
            .ok()
            .flatten();
        report_sync(
            client,
            connection,
            installed,
            SyncStatus::Failed,
            Some(message.clone()),
        );
    }
    Err(message)
}

fn rollback(
    client: &WinHttpClient,
    paths: &HostPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &HostConnection,
    task_name: Option<&str>,
    message: &str,
    report: bool,
) {
    let _ = supervisor.stop();
    // 还原失败时保留 .bak（含任务 XML 备份），交给下一次启动的 recover() 继续处理。
    if copy_atomic(&paths.backup_path, &paths.daemon_path).is_ok() {
        if let Some(name) = task_name {
            if paths.task_xml_backup.exists() {
                let _ = restore_task_xml(name, &paths.task_xml_backup);
            }
        }
        let _ = fs::remove_file(&paths.backup_path);
        let _ = fs::remove_file(&paths.task_xml_backup);
    }
    let _ = supervisor.spawn();
    if report {
        let installed = probe_healthy_build_id(client, &paths.data_root)
            .ok()
            .flatten();
        report_sync(
            client,
            connection,
            installed,
            SyncStatus::Failed,
            Some(message.to_owned()),
        );
    }
}

/// 启动自愈：存在未提交 .bak 时，先健康检查当前二进制；健康则提交，否则回滚。
fn recover(
    client: &WinHttpClient,
    paths: &HostPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &HostConnection,
) {
    cleanup_stale_upgrade_entries(&paths.bin_dir);
    if !paths.backup_path.exists() {
        return;
    }
    let healthy = supervisor.spawn().is_ok()
        && monitor_health(client, &paths.data_root, None, UPGRADE_HEALTH);
    match decide_recovery(true, healthy) {
        beecodeai_host_protocol::RecoveryDecision::CommitStaleBackup => {
            let _ = fs::remove_file(&paths.backup_path);
            let _ = fs::remove_file(&paths.task_xml_backup);
            eprintln!("BeeCodeAI host: committed previous upgrade after successful health gate");
        }
        beecodeai_host_protocol::RecoveryDecision::RollbackPendingUpgrade => {
            let host_executable = std::env::current_exe()
                .unwrap_or_else(|_| app_root().join("beecodeai-desktop.exe"));
            let task_name = inspect_candidate(
                &paths.backup_path,
                &paths.data_root,
                &paths.bin_dir,
                &host_executable,
                INSPECT_TIMEOUT,
            )
            .ok()
            .map(|inspect| inspect.service.name);
            let _ = supervisor.stop();
            let _ = copy_atomic(&paths.backup_path, &paths.daemon_path);
            if let Some(name) = task_name.as_deref() {
                if paths.task_xml_backup.exists() {
                    let _ = restore_task_xml(name, &paths.task_xml_backup);
                }
            }
            let _ = supervisor.spawn();
            let _ = fs::remove_file(&paths.backup_path);
            let _ = fs::remove_file(&paths.task_xml_backup);
            let message = "previous upgrade did not become healthy; rolled back";
            eprintln!("BeeCodeAI host: {message}");
            let installed = probe_healthy_build_id(client, &paths.data_root)
                .ok()
                .flatten();
            report_sync(
                client,
                connection,
                installed,
                SyncStatus::Failed,
                Some(message.to_owned()),
            );
        }
        beecodeai_host_protocol::RecoveryDecision::NoPendingUpgrade => {}
    }
}

fn sync_cycle(
    client: &WinHttpClient,
    paths: &HostPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &HostConnection,
) -> Result<(), String> {
    let installed = probe_healthy_build_id(client, &paths.data_root)?;
    let outcome = post_host_sync(client, connection, installed.clone(), SyncStatus::Ok, None)?;
    match outcome {
        SyncOutcome::None => Ok(()),
        SyncOutcome::Install(plan) => {
            host_log(
                paths,
                &format!(
                    "host-sync action=install target={} installed={}",
                    plan.build_id,
                    installed.as_deref().unwrap_or("unknown")
                ),
            );
            perform_upgrade(client, paths, supervisor, connection, plan)
        }
    }
}

// 入口

fn run_worker_host(args: &[String]) -> Result<(), String> {
    let separator = args.iter().position(|arg| arg == "--");
    let mut worker_args = separator
        .map(|index| args[index + 1..].to_vec())
        .ok_or_else(|| "--worker-host requires -- and worker arguments".to_owned())?;
    if worker_args
        .first()
        .map(|arg| arg.ends_with("beecodeai.exe"))
        == Some(true)
    {
        worker_args.remove(0);
    }
    if worker_args.is_empty() {
        return Err("worker arguments are empty".to_owned());
    }
    let deployment = deployment()?;
    let bin_dir = windows_daemon_dir(&deployment);
    let process = spawn_owned(
        &adjacent_daemon(),
        &worker_args,
        &bin_dir.join("logs").join("daemon.log"),
        &bin_dir,
        true,
    )?;
    let code = wait(&process);
    child_exit_result(code)
}

fn run_daemon_host() -> Result<(), String> {
    let paths = HostPaths::discover()?;
    let client = WinHttpClient::new()?;
    let mut supervisor = DaemonSupervisor::new(
        paths.daemon_path.clone(),
        paths.bin_dir.join("logs").join("daemon.log"),
    );
    let connection = match load_connection(&paths) {
        Ok(connection) => connection,
        Err(error) => {
            host_log(&paths, &format!("connection config unavailable: {error}"));
            return Ok(());
        }
    };
    recover(&client, &paths, &mut supervisor, &connection);
    // 本地先处理完：包内 daemon 对齐（含降级），再修任务定义、再上报与处理 Server 下发。
    self_heal_daemon_from_package(&client, &paths, &mut supervisor, &connection);
    if let Err(error) = repair_task_definition(&paths) {
        host_log(&paths, &format!("task definition repair failed: {error}"));
    }
    // 电源请求必须与 run_daemon_host 主循环同线程：只在这里 set/clear，GUI 不跨线程调 API。
    let mut power = PowerRequest::default();
    loop {
        if std::fs::metadata(quit_marker_path()).is_ok() {
            power.set(false);
            let _ = supervisor.stop();
            host_log(&paths, "host-stop reason=quit-marker");
            return Ok(());
        }
        let keep_awake = crate::host::settings::read(&paths.data_root).keep_awake;
        power.set(keep_awake);
        if !supervisor.is_running() {
            if let Err(error) = supervisor.spawn() {
                eprintln!("BeeCodeAI host: failed to spawn daemon: {error}");
                std::thread::sleep(RESTART_DELAY);
                continue;
            }
        }
        match supervisor.wait_timeout(SYNC_WAIT_MS) {
            Some(WaitResult::Signaled(code)) => {
                let _ = supervisor.stop();
                if std::fs::metadata(quit_marker_path()).is_ok() {
                    host_log(&paths, "host-stop reason=quit-marker");
                    return Ok(());
                }
                if !should_restart_daemon_host(false, code, false) {
                    // 退出码 0 也记一条：否则 host 静默消失，事后只剩"日志没了"。
                    host_log(
                        &paths,
                        &format!("host-stop reason=daemon-exit code={code}"),
                    );
                    return child_exit_result(code);
                }
                std::thread::sleep(RESTART_DELAY);
            }
            Some(WaitResult::Timeout) => {
                if let Err(error) = sync_cycle(&client, &paths, &mut supervisor, &connection) {
                    eprintln!("BeeCodeAI host: {error}");
                }
            }
            None => std::thread::sleep(Duration::from_secs(1)),
        }
    }
}

pub fn run(args: &[String]) -> Result<(), String> {
    if std::fs::metadata(quit_marker_path()).is_ok() {
        // host 由计划任务直接拉起，没有重定向，eprintln 会丢；必须自己写到 host.log。
        // discover 失败（如 USERPROFILE 缺失）时退回 stderr，此时能留多少算多少。
        match HostPaths::discover() {
            Ok(paths) => host_log(&paths, "host-stop reason=quit-marker-at-startup"),
            Err(error) => eprintln!("BeeCodeAI host: exit reason=quit-marker-at-startup ({error})"),
        }
        return Ok(());
    }
    if args.get(1).map(String::as_str) == Some("--worker-host") {
        return run_worker_host(args);
    }
    run_daemon_host()
}

#[cfg(test)]
mod tests {
    use super::{
        groups_include_administrators, power_flags, same_build_commit, ES_CONTINUOUS,
        ES_SYSTEM_REQUIRED, HOOK_STOP_WAIT, INSPECT_TIMEOUT_HOOK,
    };
    use std::time::Duration;

    /// Velopack update hook 15s 硬限：留 ≥2s 余量给进程启动、schtasks 与日志。
    #[test]
    fn host_task_align_budget_fits_velopack_window() {
        // Velopack update hook 硬限 15s：inspect + register_task ~0.5s + /End ~0.1s（按 0.7s 计）
        // + 等旧 daemon ≤2s ≈ 6.7s；不 /Run，留 ≥8s 余量。
        let task_io = Duration::from_millis(700);
        let worst = INSPECT_TIMEOUT_HOOK + task_io + HOOK_STOP_WAIT;
        assert!(
            worst < Duration::from_secs(10),
            "align hook worst case {worst:?}"
        );
    }

    #[test]
    fn power_flags_hold_system_but_not_display() {
        assert_eq!(power_flags(true), ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        assert_eq!(power_flags(false), ES_CONTINUOUS);
        assert_eq!(
            power_flags(true) & 0x0000_0002,
            0,
            "must not request display"
        );
    }

    #[test]
    fn administrator_sid_is_detected_even_for_filtered_tokens() {
        assert!(groups_include_administrators(
            "BUILTIN\\Administrators  Alias  S-1-5-32-544  Group used for deny only"
        ));
        assert!(!groups_include_administrators(
            "BUILTIN\\Users  Alias  S-1-5-32-545"
        ));
    }

    #[test]
    fn build_commit_compares_only_the_git_suffix() {
        assert!(same_build_commit(
            "20261024000000-abcdef123456",
            "20261024999999-abcdef123456"
        ));
        assert!(!same_build_commit(
            "20261024000000-abcdef123456",
            "20261024999999-fedcba654321"
        ));
        // 开发构建/格式不认识时放行，由调用方决定是否执行。
        assert!(same_build_commit("开发构建", "20261024000000-abcdef123456"));
    }
}

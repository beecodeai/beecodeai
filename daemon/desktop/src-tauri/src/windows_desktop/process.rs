// Win32 进程/作业对象原语：创建、等待、终止；电源请求与管理员判定也在这里。

use crate::desktop::env_block::environment_block_from;
use crate::desktop::paths::deployment;
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Power::SetThreadExecutionState;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, OpenProcess, ResumeThread, TerminateProcess,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, INFINITE,
    PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
};

use super::paths::STOP_TIMEOUT;

const STILL_ACTIVE: u32 = 259;

pub(super) const ES_CONTINUOUS: u32 = 0x8000_0000;
pub(super) const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

/// 只置 SYSTEM_REQUIRED，不置 DISPLAY_REQUIRED：屏幕照常熄灭，系统不进入空闲待机。
pub(super) fn power_flags(enabled: bool) -> u32 {
    if enabled {
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    } else {
        ES_CONTINUOUS
    }
}

/// 线程级电源请求：必须在同一个线程置位/清除；由 `daemon_host_loop` 主循环持有。
pub(super) struct PowerRequest {
    active: bool,
}

impl Default for PowerRequest {
    fn default() -> Self {
        Self { active: false }
    }
}

impl PowerRequest {
    pub(super) fn set(&mut self, enabled: bool) {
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

/// 当前进程令牌是否已提权（High）。判定实现在 platform::elevate（唯一来源）。
pub(super) fn is_process_elevated() -> bool {
    crate::platform::elevate::is_elevated()
}

/// 当前 Windows 用户是否属于本机 Administrators 组。只用于管理员模式的前置判断。
///
/// 用 CheckTokenMembership 查令牌，不解析 `whoami /groups` 的文本输出：
/// 子进程失败、编码（中文系统）或 PATH 缺失都会把管理员误判成非管理员，
/// 而这里的误判会让「以管理员权限运行」永久不可用。
pub(crate) fn current_user_is_admin() -> bool {
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::Security::{
        AllocateAndInitializeSid, CheckTokenMembership, FreeSid, SECURITY_NT_AUTHORITY,
        SID_IDENTIFIER_AUTHORITY,
    };

    // BUILTIN\Administrators = S-1-5-32-544：NT authority(5) + SECURITY_BUILTIN_DOMAIN_RID(32)
    // + DOMAIN_ALIAS_RID_ADMINS(544)。
    const SECURITY_BUILTIN_DOMAIN_RID: u32 = 32;
    const DOMAIN_ALIAS_RID_ADMINS: u32 = 544;

    let authority = SID_IDENTIFIER_AUTHORITY {
        Value: SECURITY_NT_AUTHORITY.Value,
    };
    let mut sid = std::ptr::null_mut();
    let allocated = unsafe {
        AllocateAndInitializeSid(
            &authority,
            2,
            SECURITY_BUILTIN_DOMAIN_RID,
            DOMAIN_ALIAS_RID_ADMINS,
            0,
            0,
            0,
            0,
            0,
            0,
            &mut sid,
        )
    };
    if allocated == 0 {
        return false;
    }
    let mut is_member: BOOL = 0;
    let checked = unsafe { CheckTokenMembership(std::ptr::null_mut(), sid, &mut is_member) };
    unsafe { FreeSid(sid) };
    checked != 0 && is_member != 0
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

pub(super) struct Process {
    process: HANDLE,
    job: Job,
}

impl Drop for Process {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.process) };
    }
}

pub(super) enum WaitResult {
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

pub(super) fn last_error() -> u32 {
    unsafe { GetLastError() }
}

pub(super) fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn command_line(executable: &Path, args: &[String]) -> Vec<u16> {
    let mut values = vec![crate::platform::elevate::quote_arg(
        &executable.to_string_lossy(),
    )];
    values.extend(
        args.iter()
            .map(|arg| crate::platform::elevate::quote_arg(arg)),
    );
    wide(&values.join(" "))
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
pub(crate) fn daemon_host_args() -> Vec<String> {
    vec!["daemon".to_owned(), "run".to_owned()]
}

fn log_handles(path: &Path) -> Result<(File, File), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "log path has no parent".to_owned())?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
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

pub(super) fn spawn_owned(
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

pub(super) fn wait(process: &Process) -> u32 {
    match process.wait(INFINITE) {
        WaitResult::Signaled(code) => code,
        WaitResult::Timeout => STILL_ACTIVE,
    }
}

// daemon supervisor（host 持有并重启自己的 daemon 子进程）

pub(super) struct DaemonSupervisor {
    daemon_path: PathBuf,
    log_path: PathBuf,
    process: Option<Process>,
}

impl DaemonSupervisor {
    pub(super) fn new(daemon_path: PathBuf, log_path: PathBuf) -> Self {
        Self {
            daemon_path,
            log_path,
            process: None,
        }
    }

    pub(super) fn is_running(&self) -> bool {
        self.process.is_some()
    }

    pub(super) fn spawn(&mut self) -> Result<(), String> {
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

    pub(super) fn wait_timeout(&self, timeout_ms: u32) -> Option<WaitResult> {
        self.process
            .as_ref()
            .map(|process| process.wait(timeout_ms))
    }

    /// 终止 Job 并等到 Job 内进程全部退出、文件锁释放；超时也返回（替换走重试）。
    pub(super) fn stop(&mut self) -> Result<(), String> {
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

/// 进程是否仍存活；只用于等旧 daemon 退出（不做权限判断以外的动作）。
pub(super) fn process_alive(pid: u32) -> bool {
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

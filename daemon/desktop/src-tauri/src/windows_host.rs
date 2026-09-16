use super::{adjacent_daemon, app_root, hosted_beecodeai_env};
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::ptr::null;
use std::time::Duration;
use windows_sys::Win32::Foundation::{
    CloseHandle, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW,
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, INFINITE, PROCESS_INFORMATION,
    STARTF_USESTDHANDLES, STARTUPINFOW,
};

const STILL_ACTIVE: u32 = 259;
const MAX_LOG_BYTES: u64 = 10 * 1024 * 1024;

struct Job(HANDLE);

impl Drop for Job {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

struct Process {
    process: HANDLE,
    _job: Job,
}

impl Drop for Process {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.process) };
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn command_line(executable: &Path, args: &[String]) -> Vec<u16> {
    let mut values = vec![quote_arg(&executable.to_string_lossy())];
    values.extend(args.iter().map(|arg| quote_arg(arg)));
    wide(&values.join(" "))
}

pub(super) fn quote_arg(value: &str) -> String {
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
    environment_block_from(owner_pid, &source)
}

/// 从给定环境构造 child environment block：保留调用方 PATH 等，但过滤掉所有
/// 端口来源（`PORT`/`BEECODEAI_PORT`），使 Daemon 由 OS 随机分配端口。
pub(super) fn environment_block_from(
    owner_pid: Option<u32>,
    source: &[(String, String)],
) -> Vec<u16> {
    let beecodeai_env = source
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("BEECODEAI_ENV"))
        .map(|(_, value)| value.clone());
    let mut values: Vec<String> = source
        .iter()
        .filter(|(key, _)| {
            !key.eq_ignore_ascii_case("BEECODEAI_ENV")
                && !key.eq_ignore_ascii_case("PORT")
                && !key.eq_ignore_ascii_case("BEECODEAI_PORT")
                && !key.eq_ignore_ascii_case("BEECODEAI_WORKER_OWNER_PID")
        })
        .map(|(key, value)| format!("{key}={value}"))
        .collect();
    values.push(format!(
        "BEECODEAI_ENV={}",
        hosted_beecodeai_env(beecodeai_env.as_deref())
    ));
    if let Some(pid) = owner_pid {
        values.push(format!("BEECODEAI_WORKER_OWNER_PID={pid}"));
    }
    values
        .sort_unstable_by(|left, right| left.to_ascii_uppercase().cmp(&right.to_ascii_uppercase()));
    let mut result = values.join("\0").encode_utf16().collect::<Vec<_>>();
    result.extend([0, 0]);
    result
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
            let error = windows_sys::Win32::Foundation::GetLastError();
            return Err(format!("CreateJobObjectW failed: Win32 error {error}"));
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
            let error = windows_sys::Win32::Foundation::GetLastError();
            CloseHandle(handle);
            return Err(format!(
                "SetInformationJobObject failed: Win32 error {error}"
            ));
        }
        Ok(Job(handle))
    }
}

fn spawn_owned(
    executable: &Path,
    args: &[String],
    log_path: &Path,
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
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Err(format!("SetHandleInformation failed: Win32 error {error}"));
    }
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdOutput = stdout_handle;
    startup.hStdError = stderr_handle;
    let mut process_info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let mut command = command_line(executable, args);
    let mut environment = environment_block(worker_owner.then_some(std::process::id()));
    let current_directory = wide(&app_root().to_string_lossy());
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
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Err(format!("CreateProcessW failed: Win32 error {error}"));
    }
    let assigned = unsafe { AssignProcessToJobObject(job.0, process_info.hProcess) };
    if assigned == 0 {
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(process_info.hProcess, 1);
            CloseHandle(process_info.hThread);
            CloseHandle(process_info.hProcess);
        }
        return Err(format!(
            "AssignProcessToJobObject failed: Win32 error {error}"
        ));
    }
    if unsafe { ResumeThread(process_info.hThread) } == u32::MAX {
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(process_info.hProcess, 1);
            CloseHandle(process_info.hThread);
            CloseHandle(process_info.hProcess);
        }
        return Err(format!("ResumeThread failed: Win32 error {error}"));
    }
    unsafe { CloseHandle(process_info.hThread) };
    Ok(Process {
        process: process_info.hProcess,
        _job: job,
    })
}

fn wait(process: &Process) -> u32 {
    unsafe {
        WaitForSingleObject(process.process, INFINITE);
        let mut code = STILL_ACTIVE;
        let _ = GetExitCodeProcess(process.process, &mut code);
        code
    }
}

pub fn run(args: &[String]) -> Result<(), String> {
    if std::fs::metadata(super::quit_marker_path()).is_ok() {
        return Ok(());
    }
    let worker_host = args.get(1).map(String::as_str) == Some("--worker-host");
    let mode = if worker_host {
        let separator = args.iter().position(|arg| arg == "--");
        let worker_args = separator
            .map(|index| args[index + 1..].to_vec())
            .ok_or_else(|| "--worker-host requires -- and worker arguments".to_owned())?;
        let worker_args = if worker_args
            .first()
            .map(|arg| arg.ends_with("beecodeai.exe"))
            == Some(true)
        {
            worker_args[1..].to_vec()
        } else {
            worker_args
        };
        worker_args
    } else {
        daemon_host_args()
    };
    if mode.is_empty() {
        return Err("worker arguments are empty".to_owned());
    }
    loop {
        let process = spawn_owned(
            &adjacent_daemon(),
            &mode,
            &app_root().join("logs").join("daemon.log"),
            worker_host,
        )?;
        let code = wait(&process);
        drop(process);
        let quit_requested = std::fs::metadata(super::quit_marker_path()).is_ok();
        if quit_requested {
            return Ok(());
        }
        if !super::should_restart_daemon_host(worker_host, code, quit_requested) {
            return super::child_exit_result(code);
        }
        std::thread::sleep(Duration::from_secs(5));
        if std::fs::metadata(super::quit_marker_path()).is_ok() {
            return Ok(());
        }
    }
}

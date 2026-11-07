use std::ffi::OsStr;
use std::process::Command;

pub mod download;
pub mod elevate;
pub mod sharing;

/// 平台命令构造：Windows 下不弹控制台窗口。由 Windows host / GUI 使用。
#[allow(dead_code)]
pub fn hidden_command(program: &OsStr) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;

        let mut command = Command::new(program);
        command.creation_flags(0x08000000);
        command
    }

    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

/// 进程存活判定（唯一实现，GUI 探针与 host 共用）。
#[cfg(unix)]
pub fn process_alive(pid: u32) -> bool {
    // pid 0 / 超出 i32 正数范围是 kill 的特殊语义（0=进程组，-1=所有进程），不当作存活。
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let result = unsafe { kill(pid as i32, 0) };
    if result == 0 {
        return true;
    }
    // EPERM(1)：进程存在但无权限；ESRCH(3)：进程不存在。
    std::io::Error::last_os_error().raw_os_error() == Some(1)
}

/// Windows：OpenProcess + GetExitCodeProcess，纯原生、零子进程。
#[cfg(windows)]
pub fn process_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const STILL_ACTIVE: u32 = 259;
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        // 拒绝访问说明进程存在：管理员模式下的 daemon 是高完整性进程，普通权限的 APP 打不开它。
        // 把「查不到」当成「不存在」会让 APP 误判守护进程已停止。pid 不存在时 OpenProcess
        // 返回的是 ERROR_INVALID_PARAMETER，不会被误判成存活。
        return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED as i32);
    }
    let mut exit_code: u32 = 0;
    let queried = unsafe { GetExitCodeProcess(handle, &mut exit_code) };
    unsafe { CloseHandle(handle) };
    queried != 0 && exit_code == STILL_ACTIVE
}

// Windows 桌面 Host：计划任务拉起 supervise-daemon，Host 持有并重启 daemon；
// 其余职责拆在同目录模块里（进程原语 / 传输 / 计划任务 / 候选检查 / 升级事务）。

mod candidate;
mod daemon_sync;
mod http;
mod paths;
mod process;
mod scheduled_task;
mod upgrade;

#[cfg(test)]
pub(crate) use process::daemon_host_args;
#[cfg(feature = "gui")]
pub(crate) use process::{current_user_is_admin, same_build_commit};
#[cfg(feature = "gui")]
pub(crate) use scheduled_task::{align_desktop_task, task_run_level};

use crate::desktop::paths::{adjacent_daemon, deployment, quit_marker_path, windows_daemon_dir};
use crate::desktop::{child_exit_result, should_restart_daemon};
use beecodeai_desktop_protocol::{DesktopConnection, SyncOutcome, SyncStatus};
use std::time::Duration;

use daemon_sync::{load_connection, post_desktop_sync, probe_healthy_build_id};
use http::WinHttpClient;
use paths::{desktop_log, DesktopPaths};
use process::{spawn_owned, wait, DaemonSupervisor, PowerRequest, WaitResult};
use scheduled_task::repair_task_definition;
use upgrade::{perform_upgrade, recover, self_heal_daemon_from_package};

/// host 轮询周期：等 daemon 子进程最多这么久，到点跑一轮 `desktop/sync`。
///
/// 与 Linux/macOS 的 host tick 周期保持一致（`daemon/src/cli/desktop.ts` 的
/// `DESKTOP_TICK_INTERVAL_SECONDS`）。daemon 退出时 `wait_timeout` 立即返回，不拖慢重启；
/// 但主循环每轮才读一次 `.quit` 标记与 keep_awake 设置，这个周期也是它们的最迟生效时间。
const SYNC_WAIT_MS: u32 = 60_000;
const RESTART_DELAY: Duration = Duration::from_secs(5);

fn sync_cycle(
    client: &WinHttpClient,
    paths: &DesktopPaths,
    supervisor: &mut DaemonSupervisor,
    connection: &DesktopConnection,
) -> Result<(), String> {
    let installed = probe_healthy_build_id(client, &paths.data_root)?;
    let outcome = post_desktop_sync(client, connection, installed.clone(), SyncStatus::Ok, None)?;
    match outcome {
        SyncOutcome::None => Ok(()),
        SyncOutcome::Install(plan) => {
            desktop_log(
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

fn hold_worker_spawn(args: &[String]) -> Result<(), String> {
    // clap 的尾参已经剥掉分隔符，这里拿到的就是 -- 之后的参数。
    let mut worker_args = args.to_vec();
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

fn daemon_host_loop() -> Result<(), String> {
    let paths = DesktopPaths::discover()?;
    let client = WinHttpClient::new()?;
    let mut supervisor = DaemonSupervisor::new(
        paths.daemon_path.clone(),
        paths.bin_dir.join("logs").join("daemon.log"),
    );
    let connection = match load_connection(&paths) {
        Ok(connection) => connection,
        Err(error) => {
            // 这条早退会把下面整段都跳过：recover、包内 daemon 对齐、repair_task_definition、上报与 sync。
            // 验收注意：只用「任务 XML 哈希不变」证明不了重注册判据——无配置时进程启动即退出，
            // 修复逻辑压根没执行；要验它必须给一份可用连接配置，让进程活过启动阶段。
            desktop_log(&paths, &format!("connection config unavailable: {error}"));
            return Ok(());
        }
    };
    recover(&client, &paths, &mut supervisor, &connection);
    // 本地先处理完：包内 daemon 对齐（含降级），再修任务定义、再上报与处理 Server 下发。
    self_heal_daemon_from_package(&client, &paths, &mut supervisor, &connection);
    if let Err(error) = repair_task_definition(&paths) {
        desktop_log(&paths, &format!("task definition repair failed: {error}"));
    }
    // 电源请求必须与 daemon_host_loop 主循环同线程：只在这里 set/clear，GUI 不跨线程调 API。
    let mut power = PowerRequest::default();
    loop {
        // 日志滚动：复用 host 守护循环的 10 秒节拍，不新增定时器。
        for warning in crate::desktop::logs::trim_logs(&paths.bin_dir.join("logs")) {
            desktop_log(&paths, &warning);
        }
        if std::fs::metadata(quit_marker_path()).is_ok() {
            power.set(false);
            let _ = supervisor.stop();
            desktop_log(&paths, "host-stop reason=quit-marker");
            return Ok(());
        }
        let keep_awake = crate::desktop::settings::read(&paths.data_root).keep_awake;
        power.set(keep_awake);
        if !supervisor.is_running() {
            if let Err(error) = supervisor.spawn() {
                eprintln!("BeeCodeAI desktop: failed to spawn daemon: {error}");
                std::thread::sleep(RESTART_DELAY);
                continue;
            }
        }
        match supervisor.wait_timeout(SYNC_WAIT_MS) {
            Some(WaitResult::Signaled(code)) => {
                let _ = supervisor.stop();
                if std::fs::metadata(quit_marker_path()).is_ok() {
                    desktop_log(&paths, "host-stop reason=quit-marker");
                    return Ok(());
                }
                if !should_restart_daemon(false, code, false) {
                    // 退出码 0 也记一条：否则 host 静默消失，事后只剩"日志没了"。
                    desktop_log(&paths, &format!("host-stop reason=daemon-exit code={code}"));
                    return child_exit_result(code);
                }
                std::thread::sleep(RESTART_DELAY);
            }
            Some(WaitResult::Timeout) => {
                if let Err(error) = sync_cycle(&client, &paths, &mut supervisor, &connection) {
                    eprintln!("BeeCodeAI desktop: {error}");
                }
            }
            None => std::thread::sleep(Duration::from_secs(1)),
        }
    }
}

/// Host 守护入口（计划任务 / 服务调用）：退出标记存在时直接结束，否则进入守护循环。
pub fn run_supervise_daemon() -> Result<(), String> {
    if quit_marker_at_startup() {
        return Ok(());
    }
    daemon_host_loop()
}

/// Worker 包装入口：退出标记存在时同样不启动子进程。
pub fn run_hold_worker(args: &[String]) -> Result<(), String> {
    if quit_marker_at_startup() {
        return Ok(());
    }
    hold_worker_spawn(args)
}

fn quit_marker_at_startup() -> bool {
    if std::fs::metadata(quit_marker_path()).is_err() {
        return false;
    }
    // host 由计划任务直接拉起，没有重定向，eprintln 会丢；必须自己写到 desktop.log。
    // discover 失败（如 USERPROFILE 缺失）时退回 stderr，此时能留多少算多少。
    match DesktopPaths::discover() {
        Ok(paths) => desktop_log(&paths, "host-stop reason=quit-marker-at-startup"),
        Err(error) => eprintln!("BeeCodeAI desktop: exit reason=quit-marker-at-startup ({error})"),
    }
    true
}

#[cfg(test)]
mod tests {
    use super::candidate::INSPECT_TIMEOUT_HOOK;
    use super::process::{power_flags, same_build_commit, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
    use super::scheduled_task::HOOK_STOP_WAIT;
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

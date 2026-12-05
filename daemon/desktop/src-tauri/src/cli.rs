//! beecodeai-desktop 的命令行接口。
//!
//! 这个程序没有人类用户：所有调用都来自程序（systemd/launchd 单元、Windows 计划任务、
//! 接入器、安装器、验收脚本）。所以参数是一份**机器契约**：改名时先看调用方会不会读错。
//!
//! 两类入口，互斥：
//! - 运行模式 `tick` / `supervise-daemon` / `hold-worker`：进程入口，常驻或跑完一轮，退出码即结果。
//! - 命令 `version` / `status` / `sharing <verb>`：做一件事后退出，有输出。
//!
//! 无子命令 = 启动窗口壳（没有 gui feature 的构建会明确报错退出）。

use std::path::PathBuf;
#[cfg(all(windows, feature = "gui"))]
use std::time::Duration;

use clap::{error::ErrorKind, CommandFactory, Parser, Subcommand};

use crate::platform::sharing::SharingStatus;

/// 提权动作的等待上限：建规则/删规则都很快，留足 UAC 交互时间。
#[cfg(all(windows, feature = "gui"))]
const ELEVATED_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Parser, Debug)]
#[command(
    name = "beecodeai-desktop",
    about = "BeeCodeAI 桌面端（由程序调用：系统服务定义、接入器、安装器、验收脚本）",
    disable_version_flag = true
)]
pub struct Cli {
    /// 开机自启：窗口壳隐藏启动（由开机自启项调用）
    #[arg(long, help_heading = "窗口壳")]
    pub autostart: bool,

    /// 覆盖部署代号（仅开发/验收，勿在生产手工指定）
    #[arg(long, global = true, value_name = "CODE", help_heading = "高级")]
    pub deployment: Option<String>,

    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Subcommand, Debug, PartialEq, Eq)]
pub enum Command {
    /// 运行模式：跑一轮维护后退出（Linux/macOS，root，由 timer 拉起）
    Tick {
        /// 本部署数据根（~/.beecodeai-<代号>）
        #[arg(long, value_name = "DIR")]
        data_root: PathBuf,
    },

    /// 运行模式：常驻持有并重启接入器（仅 Windows，登录用户，由计划任务拉起）
    #[command(name = "supervise-daemon")]
    SuperviseDaemon,

    /// 运行模式：持有 worker 进程树，不监控、不重启（仅 Windows，由接入器拉起）
    #[command(name = "hold-worker")]
    HoldWorker {
        /// worker 命令与参数（写在 `--` 之后，原样传入）
        #[arg(last = true, required = true, value_name = "ARGV")]
        argv: Vec<String>,
    },

    /// 命令：输出构建号
    Version,

    /// 命令：输出本机状态 JSON
    Status,

    /// 命令：局域网共享（内部/运维，提权动作由窗口壳或管理员调用）
    Sharing {
        /// 提权进程结果回传文件（内部使用，普通调用不需要）
        #[arg(long, global = true, hide = true, value_name = "PATH")]
        result_file: Option<PathBuf>,
        #[command(subcommand)]
        action: SharingAction,
    },
}

#[derive(Subcommand, Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharingAction {
    /// 开启共享：portproxy + 防火墙规则（需管理员权限）
    Enable {
        /// 监听端口；省略时按本部署的共享段自动选（已选过就沿用）
        #[arg(long, value_name = "PORT")]
        port: Option<u16>,
    },
    /// 关闭共享：删除规则（需管理员权限）
    Disable {
        /// 监听端口；省略时按记录或本部署的防火墙规则清理
        #[arg(long, value_name = "PORT")]
        port: Option<u16>,
    },
    /// 启动 IP Helper 服务（需管理员权限）
    StartIphlpsvc,
    /// 清理共享规则（卸载时用，需管理员权限）
    Purge,
    /// 打印共享状态 JSON（无需提权）
    Status,
}

/// 解析并按契约做 clap 表达不了的校验；用法错误由 clap 直接退出（码 2）。
pub fn parse_args() -> Cli {
    let cli = Cli::parse();
    // clap 不能让顶层参数与子命令互斥（conflicts_with 指不到子命令），这一条显式校验。
    if cli.autostart && cli.command.is_some() {
        Cli::command()
            .error(
                ErrorKind::ArgumentConflict,
                "--autostart 只用于启动窗口壳，不能与子命令同时使用",
            )
            .exit();
    }
    cli
}

/// 执行 sharing 子命令；本函数不返回（按结果设置退出码）。
pub fn run_sharing(action: SharingAction, result_file: Option<PathBuf>, raw_args: &[String]) -> ! {
    if action == SharingAction::Status {
        let status = sharing_status();
        println!(
            "{}",
            serde_json::to_string(&status).unwrap_or_else(|_| "{}".to_owned())
        );
        std::process::exit(0);
    }
    run_sharing_action(action, result_file, raw_args)
}

fn sharing_status() -> SharingStatus {
    #[cfg(all(windows, feature = "gui"))]
    {
        crate::gui::sharing::status()
    }
    #[cfg(not(all(windows, feature = "gui")))]
    {
        SharingStatus::unsupported()
    }
}

/// 已提权：直接执行；未提权：以管理员重启自身（同一组参数），父进程等结果。
///
/// --result-file 只是结果通道，不参与「是否提权/是否助手」的判定。
#[cfg(all(windows, feature = "gui"))]
fn run_sharing_action(
    action: SharingAction,
    result_file: Option<PathBuf>,
    raw_args: &[String],
) -> ! {
    let elevated = crate::platform::elevate::is_elevated();
    // 共享只建转发规则、不等服务端：服务端起没起来由服务端状态表达，CLI 与窗口壳语义一致。
    if elevated {
        std::process::exit(crate::gui::sharing::run_helper(action, result_file));
    }
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(error) => {
            eprintln!("找不到自身可执行文件：{error}");
            std::process::exit(1);
        }
    };
    let args = strip_result_file(raw_args);
    match crate::platform::elevate::run_elevated(&exe, &args, None, ELEVATED_TIMEOUT, "共享设置")
    {
        Ok(output) => {
            if !output.stdout.is_empty() {
                print!("{}", output.stdout);
            }
            if !output.stderr.is_empty() {
                eprint!("{}", output.stderr);
            }
            std::process::exit(output.exit_code);
        }
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}

/// 非 Windows（以及无 GUI 的 Windows 构建）没有共享实现。
#[cfg(not(all(windows, feature = "gui")))]
fn run_sharing_action(
    _action: SharingAction,
    _result_file: Option<PathBuf>,
    _raw_args: &[String],
) -> ! {
    eprintln!("仅 Windows 支持局域网共享");
    std::process::exit(1);
}

/// 自提权重入时去掉调用方给的结果文件：父进程自己生成临时文件并经 run_elevated 传下去。
#[cfg(any(all(windows, feature = "gui"), test))]
fn strip_result_file(raw_args: &[String]) -> Vec<String> {
    let mut args = Vec::new();
    let mut skip_next = false;
    for arg in raw_args.iter().skip(1) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--result-file" {
            skip_next = true;
            continue;
        }
        if arg.starts_with("--result-file=") {
            continue;
        }
        args.push(arg.clone());
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
        Cli::try_parse_from(std::iter::once("beecodeai-desktop").chain(args.iter().copied()))
    }

    #[test]
    fn no_args_starts_the_window_shell() {
        let cli = parse(&[]).expect("parse");
        assert!(cli.command.is_none());
        assert!(!cli.autostart);
    }

    #[test]
    fn run_modes_parse() {
        assert_eq!(
            parse(&["tick", "--data-root", "/tmp/x"])
                .expect("parse")
                .command,
            Some(Command::Tick {
                data_root: PathBuf::from("/tmp/x")
            })
        );
        assert_eq!(
            parse(&["supervise-daemon"]).expect("parse").command,
            Some(Command::SuperviseDaemon)
        );
        assert_eq!(
            parse(&[
                "hold-worker",
                "--",
                "beecodeai.exe",
                "__internal",
                "worker-gate"
            ])
            .expect("parse")
            .command,
            Some(Command::HoldWorker {
                argv: vec![
                    "beecodeai.exe".to_owned(),
                    "__internal".to_owned(),
                    "worker-gate".to_owned()
                ]
            })
        );
    }

    #[test]
    fn run_modes_require_their_arguments() {
        assert!(parse(&["tick"]).is_err(), "tick 必须带 --data-root");
        assert!(
            parse(&["hold-worker"]).is_err(),
            "hold-worker 必须带 -- 与参数"
        );
        assert!(parse(&["hold-worker", "--"]).is_err());
    }

    #[test]
    fn commands_parse() {
        assert_eq!(
            parse(&["version"]).expect("parse").command,
            Some(Command::Version)
        );
        assert_eq!(
            parse(&["status"]).expect("parse").command,
            Some(Command::Status)
        );
    }

    #[test]
    fn old_entry_points_are_rejected() {
        for args in [
            vec!["--daemon-host", "--data-root", "/tmp/x"],
            vec!["--worker-host", "--", "x"],
            vec!["--version"],
            vec!["--build-id"],
            vec!["--internal-status"],
        ] {
            assert!(parse(&args).is_err(), "旧入口必须失败：{args:?}");
        }
    }

    #[test]
    fn autostart_only_applies_to_the_window_shell() {
        let cli = parse(&["--autostart"]).expect("parse");
        assert!(cli.autostart);
        // 与子命令同时出现时 clap 不报错，parse_args 会按契约拒绝。
        assert!(parse(&["--autostart", "status"])
            .expect("parse")
            .command
            .is_some());
    }

    #[test]
    fn deployment_is_order_independent() {
        let cli = parse(&["--deployment", "v6", "tick", "--data-root", "/tmp/x"]).expect("parse");
        assert_eq!(cli.deployment.as_deref(), Some("v6"));
        let cli = parse(&["tick", "--data-root", "/tmp/x", "--deployment=v7"]).expect("parse");
        assert_eq!(cli.deployment.as_deref(), Some("v7"));
    }

    #[test]
    fn sharing_verbs_parse() {
        let cli = parse(&["sharing", "status"]).expect("parse");
        match cli.command {
            Some(Command::Sharing { action, .. }) => assert_eq!(action, SharingAction::Status),
            other => panic!("unexpected command: {other:?}"),
        }

        let cli =
            parse(&["--deployment", "v6", "sharing", "enable", "--port", "9630"]).expect("parse");
        match cli.command {
            Some(Command::Sharing { action, .. }) => {
                assert_eq!(action, SharingAction::Enable { port: Some(9630) })
            }
            other => panic!("unexpected command: {other:?}"),
        }
        assert!(parse(&["sharing", "enable", "--port", "abc"]).is_err());
        assert!(parse(&["sharing", "bogus"]).is_err());
    }

    #[test]
    fn result_file_is_stripped_for_self_elevation() {
        let raw: Vec<String> = [
            "beecodeai-desktop",
            "sharing",
            "enable",
            "--result-file",
            "/tmp/r.json",
        ]
        .iter()
        .map(|value| (*value).to_owned())
        .collect();
        assert_eq!(
            strip_result_file(&raw),
            vec!["sharing".to_owned(), "enable".to_owned()]
        );

        let raw: Vec<String> = ["app", "sharing", "status", "--result-file=/tmp/r.json"]
            .iter()
            .map(|value| (*value).to_owned())
            .collect();
        assert_eq!(
            strip_result_file(&raw),
            vec!["sharing".to_owned(), "status".to_owned()]
        );
    }
}

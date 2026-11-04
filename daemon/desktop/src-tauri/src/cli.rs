//! beecodeai-desktop 的命令行接口。
//!
//! 入口名保持不变：--daemon-host / --worker-host / --build-id / --autostart / --deployment
//! 已经写进机器上的持久化定义（计划任务 XML、systemd/launchd unit、HKCU Run），也被旧 daemon
//! 进程和版本探测使用。改名与存量迁移见任务 44637；本模块只换解析方式，不碰这些名字，
//! 也不写兼容分支。
//!
//! 版本锁定的只有 sharing <verb>：它由同一个 exe 的 GUI 或管理员调用，可以插拔。

use std::path::PathBuf;
#[cfg(all(windows, feature = "gui"))]
use std::time::Duration;

use clap::{error::ErrorKind, ArgAction, CommandFactory, Parser, Subcommand};

use crate::platform::sharing::SharingStatus;
#[cfg(all(windows, feature = "gui"))]
use crate::platform::sharing::DEFAULT_PORT;

/// 提权动作的等待上限：建规则/删规则都很快，留足 UAC 交互时间。
#[cfg(all(windows, feature = "gui"))]
const ELEVATED_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Parser, Debug)]
#[command(
    name = "beecodeai-desktop",
    about = "BeeCodeAI 桌面端：默认启动 GUI；带参数时进入 host 模式或执行内部命令",
    disable_version_flag = true
)]
pub struct Cli {
    /// Host 守护模式：由系统服务/计划任务调用，长期运行
    #[arg(
        long,
        action = ArgAction::SetTrue,
        help_heading = "运行模式",
        conflicts_with = "worker_host"
    )]
    pub daemon_host: bool,

    /// Worker 包装模式（Windows）：--worker-host -- <程序> [参数...]
    #[arg(
        long,
        action = ArgAction::SetTrue,
        help_heading = "运行模式",
        conflicts_with = "daemon_host"
    )]
    pub worker_host: bool,

    /// Host 数据根目录（非 Windows 必填，需配合 --daemon-host）
    #[cfg(not(windows))]
    #[arg(
        long,
        value_name = "DIR",
        help_heading = "运行模式",
        requires = "daemon_host",
        required_if_eq("daemon_host", "true")
    )]
    pub data_root: Option<PathBuf>,

    /// 开机自启：隐藏窗口启动 GUI
    #[arg(
        long,
        action = ArgAction::SetTrue,
        help_heading = "运行模式",
        conflicts_with_all = ["daemon_host", "worker_host", "internal_status"]
    )]
    pub autostart: bool,

    /// 打印本机状态 JSON（供验收脚本读取）
    #[arg(
        long = "internal-status",
        action = ArgAction::SetTrue,
        help_heading = "诊断",
        conflicts_with_all = ["daemon_host", "worker_host", "autostart"]
    )]
    pub internal_status: bool,

    /// 打印构建号
    #[arg(
        long,
        action = ArgAction::SetTrue,
        help_heading = "诊断",
        conflicts_with_all = ["daemon_host", "worker_host", "autostart", "internal_status"]
    )]
    pub version: bool,

    /// 打印构建号（机器契约，等同 --version）
    #[arg(
        long,
        action = ArgAction::SetTrue,
        help_heading = "诊断",
        conflicts_with_all = ["daemon_host", "worker_host", "autostart", "internal_status"]
    )]
    pub build_id: bool,

    /// 覆盖部署代号（仅开发/验收，勿在生产手工指定）
    #[arg(long, global = true, value_name = "CODE", help_heading = "高级")]
    pub deployment: Option<String>,

    /// worker 参数：--worker-host -- <程序> [参数...]
    #[arg(
        last = true,
        requires = "worker_host",
        required_if_eq("worker_host", "true"),
        hide = true
    )]
    pub worker_args: Vec<String>,

    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// 局域网共享（内部/运维，提权动作由 GUI 或管理员调用）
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
        /// 监听端口；省略用默认 9630
        #[arg(long, value_name = "PORT")]
        port: Option<u16>,
    },
    /// 关闭共享：删除规则（需管理员权限）
    Disable {
        /// 监听端口；省略用记录值，无记录用 9630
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

/// 运行模式：GUI 是默认，其余由命令行显式进入。
#[derive(Debug, PartialEq, Eq)]
pub enum HostMode {
    Gui,
    Daemon,
    Worker(Vec<String>),
}

impl Cli {
    pub fn host_mode(&self) -> HostMode {
        if self.worker_host {
            HostMode::Worker(self.worker_args.clone())
        } else if self.daemon_host {
            HostMode::Daemon
        } else {
            HostMode::Gui
        }
    }

    /// 数据根：只有非 Windows 的 host 模式需要它（Windows 由安装布局推导）。
    #[cfg(not(windows))]
    pub fn data_root(&self) -> Option<&std::path::Path> {
        self.data_root.as_deref()
    }

    #[cfg(windows)]
    pub fn data_root(&self) -> Option<&std::path::Path> {
        None
    }
}

/// 解析并做 clap 表达不了的互斥校验；用法错误由 clap 直接退出（码 2）。
pub fn parse_args() -> Cli {
    let cli = Cli::parse();
    // clap 的 conflicts_with 不能指向子命令（实测无效），args_conflicts_with_subcommands
    // 又会把全局的 --deployment 一起拒掉，所以这一条在这里显式校验。
    if has_top_level_action(&cli) && cli.command.is_some() {
        Cli::command()
            .error(
                ErrorKind::ArgumentConflict,
                "运行模式/诊断参数不能与 sharing 子命令同时使用",
            )
            .exit();
    }
    cli
}

/// 是否带了顶层动作参数（运行模式/诊断）。与 sharing 子命令互斥。
fn has_top_level_action(cli: &Cli) -> bool {
    cli.daemon_host
        || cli.worker_host
        || cli.autostart
        || cli.internal_status
        || cli.version
        || cli.build_id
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
    // 与服务端启动竞争时先等环回就绪（最多 30s），等待放在提权之前：
    // 服务端没起来就不该白弹一次 UAC。助手进程内还会再确认一次（覆盖直接提权调用）。
    if !elevated {
        if let SharingAction::Enable { port } = action {
            let port = port.unwrap_or(DEFAULT_PORT);
            // 端口 0 由助手直接报「端口无效」，不值得为它干等 30 秒。
            if port != 0 {
                if let Err(error) = crate::gui::sharing::wait_relay_ready(port) {
                    eprintln!("{error}");
                    std::process::exit(1);
                }
            }
        }
    }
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

    // Unix 上 --daemon-host 必须带 --data-root（Windows 由安装布局推导，不声明该参数）。
    #[cfg(not(windows))]
    const DATA_ROOT_ARGS: &[&str] = &["--data-root", "/tmp/x"];
    #[cfg(windows)]
    const DATA_ROOT_ARGS: &[&str] = &[];

    fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
        Cli::try_parse_from(std::iter::once("beecodeai-desktop").chain(args.iter().copied()))
    }

    fn daemon_args() -> Vec<&'static str> {
        let mut args = vec!["--daemon-host"];
        args.extend_from_slice(DATA_ROOT_ARGS);
        args
    }

    fn daemon_then(tail: &[&'static str]) -> Vec<&'static str> {
        let mut args = daemon_args();
        args.extend_from_slice(tail);
        args
    }

    #[test]
    fn default_is_gui() {
        let cli = parse(&[]).expect("parse");
        assert_eq!(cli.host_mode(), HostMode::Gui);
        assert!(!cli.autostart);
    }

    #[test]
    fn entry_names_stay_working() {
        assert_eq!(
            parse(&daemon_args()).expect("parse").host_mode(),
            HostMode::Daemon
        );
        assert_eq!(
            parse(&[
                "--worker-host",
                "--",
                "beecodeai.exe",
                "__internal",
                "worker-gate"
            ])
            .expect("parse")
            .host_mode(),
            HostMode::Worker(vec![
                "beecodeai.exe".to_owned(),
                "__internal".to_owned(),
                "worker-gate".to_owned()
            ])
        );
        assert!(parse(&["--autostart"]).expect("parse").autostart);
        assert!(
            parse(&["--internal-status"])
                .expect("parse")
                .internal_status
        );
        assert!(parse(&["--version"]).expect("parse").version);
        assert!(parse(&["--build-id"]).expect("parse").build_id);
    }

    #[test]
    fn deployment_is_order_independent() {
        let mut args = vec!["--deployment", "v6"];
        args.extend_from_slice(&daemon_args());
        let cli = parse(&args).expect("parse");
        assert_eq!(cli.deployment.as_deref(), Some("v6"));
        assert_eq!(cli.host_mode(), HostMode::Daemon);

        let mut args = vec!["--deployment=v7"];
        args.extend_from_slice(&daemon_args());
        let cli = parse(&args).expect("parse");
        assert_eq!(cli.deployment.as_deref(), Some("v7"));
    }

    #[cfg(not(windows))]
    #[test]
    fn data_root_is_required_for_daemon_host_on_unix() {
        assert!(parse(&["--daemon-host"]).is_err());
        assert!(parse(&["--data-root", "/tmp/x"]).is_err());
        let cli = parse(&["--daemon-host", "--data-root", "/tmp/x"]).expect("parse");
        assert_eq!(cli.host_mode(), HostMode::Daemon);
    }

    #[test]
    fn worker_host_requires_trailing_arguments() {
        assert!(parse(&["--worker-host"]).is_err());
    }

    #[test]
    fn modes_conflict() {
        assert!(parse(&["--daemon-host", "--worker-host"]).is_err());
        assert!(parse(&["--autostart", "--daemon-host"]).is_err());
        assert!(parse(&["--internal-status", "--autostart"]).is_err());
        assert!(parse(&["--version", "--daemon-host"]).is_err());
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
    fn top_level_actions_conflict_with_sharing() {
        for args in [
            daemon_then(&["sharing", "status"]),
            vec!["--internal-status", "sharing", "status"],
            vec!["--autostart", "sharing", "status"],
            vec!["--version", "sharing", "status"],
            vec!["--build-id", "sharing", "status"],
        ] {
            let cli = parse(&args).expect("clap 本身不报错");
            assert!(
                has_top_level_action(&cli) && cli.command.is_some(),
                "should be rejected: {args:?}"
            );
        }
        // --deployment 是全局参数，允许与 sharing 同时出现。
        let cli = parse(&["--deployment", "v6", "sharing", "status"]).expect("parse");
        assert!(cli.command.is_some());
        assert!(!has_top_level_action(&cli));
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
